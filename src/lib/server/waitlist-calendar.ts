import 'server-only';
import { z } from 'zod';
import { ownerRescheduleAppointmentSchema } from '@/lib/owner-rescheduling';
import { waitlistOfferDocumentIdSchema, waitlistOfferTimestampSchema } from '@/lib/waitlist-offers';
import type { Database } from '@/lib/storage/types';
import type { ChatActor } from '@/types/chat';
import { stableDocumentId } from './businesses';
import { HttpError } from './http';
import { parseCanonicalWaitlistOffer } from './waitlist-offers';
import { requireWaitlistOwner } from './waitlist-priority';

const opaque = z.string().regex(/^[a-f0-9]{64}$/);
const changeSchema = z.object({
  key: opaque, revision: z.number().int().nonnegative().safe(),
  busy: z.object({
    resource: opaque, startAt: waitlistOfferTimestampSchema, endAt: waitlistOfferTimestampSchema,
  }).strict().refine(interval => interval.startAt < interval.endAt).nullable(),
}).strict();
type CalendarChange = z.infer<typeof changeSchema>;

/** Local, one-way mirror. A cancellation leaves a tombstone for late deliveries. */
export class SimulatedWaitlistCalendar {
  readonly #events = new Map<string, CalendarChange>();

  apply(input: CalendarChange): { outcome: 'applied' | 'stale' | 'replayed' } {
    const change = changeSchema.parse(input);
    const previous = this.#events.get(change.key);
    if (previous) {
      if (change.revision < previous.revision || (!previous.busy && change.busy)) return { outcome: 'stale' };
      if (change.revision === previous.revision && Boolean(previous.busy) === Boolean(change.busy)) {
        if (previous.busy?.startAt !== change.busy?.startAt || previous.busy?.endAt !== change.busy?.endAt ||
          previous.busy?.resource !== change.busy?.resource) {
          throw new HttpError(409, 'El intervalo no coincide con su revisión.', 'CALENDAR_REVISION_CONFLICT');
        }
        return { outcome: 'replayed' };
      }
    }
    this.#events.set(change.key, change);
    return { outcome: 'applied' };
  }
}

const invalid = () => new HttpError(503, 'No pudimos verificar la cita de la oferta.', 'CALENDAR_UNVERIFIABLE');

/**
 * Explicit, server-only simulation. No calls during a retriable transaction,
 * no invitations or customer details and no writes back to the agenda.
 */
export async function syncOwnerWaitlistCalendar(
  owner: ChatActor, businessId: string, offerId: string, calendar: SimulatedWaitlistCalendar, db: Database,
) {
  waitlistOfferDocumentIdSchema.parse(offerId);
  const change = await db.runTransaction(async tx => {
    const ref = await requireWaitlistOwner(tx, owner, businessId, db);
    const doc = await tx.get(ref.collection('waitlistOffers').doc(offerId));
    if (!doc.exists) throw new HttpError(404, 'La oferta no está disponible.');
    let offer;
    try { offer = parseCanonicalWaitlistOffer(offerId, doc.data(), businessId); }
    catch { throw invalid(); }
    if (offer.state !== 'booked') return null;
    const { appointmentId, proposalId, source } = offer.booking;
    if (appointmentId !== stableDocumentId(offer.clientUid, 'waitlist-offer-' + proposalId, 'appointment')) throw invalid();
    const appointment = await tx.get(ref.collection('appointments').doc(appointmentId));
    const result = ownerRescheduleAppointmentSchema.safeParse(appointment.data());
    if (!result.success) throw invalid();
    const current = result.data, revision = current.rescheduleRevision ?? 0;
    if (current.id !== appointmentId || current.tenantId !== businessId || current.type !== 'appointment' ||
      current.client?.uid !== offer.clientUid || current.serviceId !== source.serviceId ||
      (!revision && (current.startAt !== source.startAt || current.endAt !== source.endAt ||
        current.reservedUntilAt !== source.reservedUntilAt || current.resourceId !== source.resourceId))) throw invalid();
    const cancelled = current.status === 'cancelled_by_client' || current.status === 'cancelled_by_owner';
    return {
      key: stableDocumentId('waitlist-calendar', businessId, appointmentId), revision,
      busy: cancelled ? null : {
        resource: stableDocumentId('waitlist-resource', businessId, current.resourceId),
        startAt: current.startAt, endAt: current.reservedUntilAt,
      },
    };
  });
  return change ? calendar.apply(change) : { outcome: 'ignored' as const };
}
