import 'server-only';
import { getAdminDb } from '@/lib/firebase/admin';
import {
  clientCancelCommandSchema, ownerCancelCommandSchema, ownerCancelReceiptSchema,
  type ClientCancelCommand, type OwnerCancelCommand, type OwnerCancelReceipt,
} from '@/lib/appointment-cancellation';
import type { Database, Transaction } from '@/lib/storage/types';
import type { Appointment, Business } from '@/types/firestore';
import type { ChatActor } from '@/types/chat';
import { z } from 'zod';
import { readVerifiedAttendanceHead } from './appointment-attendance';
import { appointmentRescheduleRevision } from './appointment-rescheduling';
import { assertClientDeadline } from './booking-time-terms';
import { assertOwner, stableDocumentId } from './businesses';
import { clientPolicyKey, clientUidSchema } from './client-policy';
import { prepareExternalReminderInvalidation } from './external-reminder-jobs';
import { HttpError } from './http';
import { documentIdSchema, requestIdSchema } from './schemas';

const eventSchema = ownerCancelReceiptSchema.extend({ version: z.literal(1), actorUid: clientUidSchema }).strict();
const changed = () => new HttpError(409, 'La cita cambió. Actualiza la agenda y vuelve a revisarla.', 'CANCEL_SOURCE_CHANGED');
const reused = () => new HttpError(409, 'Este identificador ya corresponde a otra cancelación.', 'CANCEL_REQUEST_REUSED');
const invalid = () => new HttpError(503, 'No pudimos comprobar la cancelación.', 'CANCEL_UNVERIFIABLE');
const forbidden = () => new HttpError(403, 'No tienes acceso a esta cita.');
const eventId = (businessId: string, actorUid: string, requestId: string) =>
  stableDocumentId('owner-cancellation', businessId, actorUid, requestId);

function verifiedReceipt(data: unknown, businessId: string, actorUid: string, appointmentId: string, requestId: string) {
  const parsed = eventSchema.safeParse(data);
  if (!parsed.success) throw invalid();
  const { version: _version, actorUid: author, ...receipt } = parsed.data;
  if (receipt.businessId !== businessId || author !== actorUid || receipt.requestId !== requestId) throw invalid();
  if (receipt.appointmentId !== appointmentId) throw reused();
  return receipt;
}

async function businessFor(tx: Transaction, db: Database, businessId: string, user: ChatActor, ownerOnly: boolean) {
  const ref = db.collection('businesses').doc(businessId);
  const business = (await tx.get(ref)).data() as Business | undefined;
  if (!business) throw new HttpError(404, 'El negocio no existe.');
  if (business.id !== businessId) throw invalid();
  if (!clientUidSchema.safeParse(user.uid).success) throw forbidden();
  if (ownerOnly) assertOwner(business, user.uid);
  return { ref, owner: business.ownerUid === user.uid };
}

/** Only the author, while still the owner, can recover their receipt. No event listing. */
export async function readOwnerCancellation(
  user: ChatActor, businessId: string, appointmentId: string, requestId: string, db: Database = getAdminDb(),
): Promise<{ receipt: OwnerCancelReceipt | null }> {
  documentIdSchema.parse(businessId);
  documentIdSchema.parse(appointmentId);
  requestIdSchema.parse(requestId);
  return db.runTransaction(async tx => {
    const { ref } = await businessFor(tx, db, businessId, user, true);
    const event = await tx.get(ref.collection('cancellationEvents').doc(eventId(businessId, user.uid, requestId)));
    return { receipt: event.exists ? verifiedReceipt(event.data(), businessId, user.uid, appointmentId, requestId) : null };
  });
}

function nextVersion(version: unknown) {
  if (version === undefined) return 1;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) throw invalid();
  return version + 1;
}

async function cancel(
  user: ChatActor, businessId: string, appointmentId: string, db: Database,
  intent: 'legacy' | 'internal' | OwnerCancelCommand | ClientCancelCommand,
): Promise<{ appointment: Appointment; receipt: OwnerCancelReceipt | null }> {
  documentIdSchema.parse(businessId);
  documentIdSchema.parse(appointmentId);
  const command = typeof intent === 'object' && 'reviewed' in intent ? intent : null;
  const client = typeof intent === 'object' && !('reviewed' in intent) ? intent : null;
  return db.runTransaction(async tx => {
    const { ref, owner } = await businessFor(tx, db, businessId, user, !!command);
    const appointmentRef = ref.collection('appointments').doc(appointmentId);
    const eventRef = command ? ref.collection('cancellationEvents').doc(eventId(businessId, user.uid, command.requestId)) : null;
    const [doc, event] = await Promise.all([tx.get(appointmentRef), eventRef ? tx.get(eventRef) : null]);
    const receipt = command && event?.exists
      ? verifiedReceipt(event.data(), businessId, user.uid, appointmentId, command.requestId) : null;
    if (receipt && command && (Object.keys(command) as (keyof OwnerCancelCommand)[]).some(key => command[key] !== receipt[key])) throw reused();
    if (!doc.exists) throw new HttpError(404, 'La cita no existe.');
    const appointment = doc.data() as Appointment;
    if (appointment.id !== appointmentId || appointment.tenantId !== businessId) throw invalid();
    if (!owner && (appointment.type !== 'appointment' || appointment.client?.uid !== user.uid)) throw forbidden();
    if (owner && (intent === 'legacy' || client) && appointment.type !== 'manual_block') {
      throw new HttpError(409, 'Revisa la cita y selecciona un motivo antes de cancelar.', 'CANCEL_REVIEW_REQUIRED');
    }
    // Re-read the exact occurrence on every transaction attempt, before touching the current reminder.
    if (client && (owner || appointment.startAt !== client.expectedStartAt
      || appointmentRescheduleRevision(appointment) !== client.expectedRescheduleRevision)) throw changed();
    if (command) {
      if (receipt) {
        if (appointment.type !== 'appointment' || appointment.status !== 'cancelled_by_owner'
          || appointment.startAt !== receipt.expectedStartAt || appointmentRescheduleRevision(appointment) !== receipt.expectedRescheduleRevision
          || (appointment.attendance?.revision ?? 0) !== receipt.expectedAttendanceRevision) throw invalid();
        return { appointment, receipt };
      }
      if (appointment.type !== 'appointment' || appointment.status !== 'confirmed'
        || appointment.startAt !== command.expectedStartAt
        || appointmentRescheduleRevision(appointment) !== command.expectedRescheduleRevision) throw changed();
      const head = await readVerifiedAttendanceHead(tx, db, businessId, appointment);
      if ((head?.sequence ?? 0) !== command.expectedAttendanceRevision) throw changed();
    } else if (appointment.status !== 'confirmed') {
      return { appointment, receipt: null };
    }

    if (!documentIdSchema.safeParse(appointment.resourceId).success || !/^\d{4}-\d{2}-\d{2}$/.test(appointment.dateKey)) throw invalid();
    const keys = [appointment.dateKey + '_' + appointment.resourceId];
    if (appointment.type === 'appointment' && appointment.client) {
      if (!clientUidSchema.safeParse(appointment.client.uid).success) throw invalid();
      keys.push('client_' + clientPolicyKey(appointment.client.uid));
    }
    const lockRefs = keys.map(key => ref.collection('bookingLocks').doc(key));
    const locks = await Promise.all(lockRefs.map(lock => tx.get(lock)));
    const versions = locks.map(lock => nextVersion(lock.data()?.version));
    const now = Date.now();
    if (!owner && (!Number.isSafeInteger(appointment.startAt) || appointment.startAt <= now)) {
      throw new HttpError(409, 'Solo puedes cancelar citas que aún no han comenzado.');
    }
    const invalidation = await prepareExternalReminderInvalidation(tx, db, {
      businessId, appointment, now, reason: 'appointment_cancelled',
    });
    // Do not move this check before the last read. A client's deadline may pass during preparation.
    const recordedAt = Date.now();
    if (!owner) assertClientDeadline(appointment, 'cancel', recordedAt);
    const cancelled: Appointment = { ...appointment, status: owner ? 'cancelled_by_owner' : 'cancelled_by_client' };
    const applied = command ? { ...command, businessId, recordedAt } : null;
    if (eventRef && applied) tx.create(eventRef, { version: 1, actorUid: user.uid, ...applied });
    tx.set(appointmentRef, cancelled);
    lockRefs.forEach((lock, i) => tx.set(lock, { version: versions[i], updatedAt: recordedAt }));
    invalidation.apply();
    return { appointment: cancelled, receipt: applied };
  });
}

export async function cancelOwnerAppointment(user: ChatActor, businessId: string, input: OwnerCancelCommand, db: Database = getAdminDb()) {
  const command = ownerCancelCommandSchema.parse(input);
  const { appointment, receipt } = await cancel(user, businessId, command.appointmentId, db, command);
  if (!receipt) throw invalid();
  return { appointment, receipt };
}

export async function cancelClientAppointment(user: ChatActor, businessId: string, input: ClientCancelCommand, db: Database = getAdminDb()) {
  const command = clientCancelCommandSchema.parse(input);
  return (await cancel(user, businessId, command.appointmentId, db, command)).appointment;
}

export async function cancelLegacyAppointment(user: ChatActor, businessId: string, appointmentId: string, db: Database = getAdminDb()) {
  return (await cancel(user, businessId, appointmentId, db, 'legacy')).appointment;
}

/** Domain compatibility for trusted internal callers. The public route must use the scoped handlers above. */
export async function cancelAppointment(user: ChatActor, businessId: string, appointmentId: string, db: Database = getAdminDb()) {
  return (await cancel(user, businessId, appointmentId, db, 'internal')).appointment;
}
