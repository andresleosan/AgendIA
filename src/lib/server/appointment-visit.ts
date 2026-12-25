import 'server-only';
import { getAdminDb } from '@/lib/firebase/admin';
import {
  VisitModelError, assertVisitTransition, readAppointmentVisit, visitCommandSchema, type VisitCommand,
} from '@/lib/appointment-visit';
import type { ChatActor } from '@/types/chat';
import type { Appointment, Business } from '@/types/firestore';
import type { Database } from '@/lib/storage/types';
import { assertOwner } from './businesses';
import { assertConsent } from './consent';
import { HttpError } from './http';
import { documentIdSchema } from './schemas';

function checked<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof VisitModelError) throw new HttpError(error.status, error.message, error.code);
    throw error;
  }
}

export function hasArrived(appointment: Appointment) {
  return checked(() => readAppointmentVisit(appointment))?.state === 'arrived';
}

export function assertVisitCanReschedule(appointment: Appointment) {
  if (hasArrived(appointment)) throw new HttpError(409, 'La llegada ya se registró. No puedes mover esta cita.', 'VISIT_ALREADY_ARRIVED');
}

export async function updateVisit(
  actor: ChatActor, businessId: string, appointmentId: string, input: VisitCommand, db: Database = getAdminDb(),
): Promise<{ appointment: Appointment }> {
  documentIdSchema.parse(businessId);
  documentIdSchema.parse(appointmentId);
  const command = visitCommandSchema.parse(input);
  const ref = db.collection('businesses').doc(businessId);
  const target = ref.collection('appointments').doc(appointmentId);
  return db.runTransaction(async tx => {
    const business = (await tx.get(ref)).data() as Business | undefined;
    if (!business) throw new HttpError(404, 'El negocio no existe.');
    assertOwner(business, actor.uid);
    const source = (await tx.get(target)).data() as Appointment | undefined;
    if (!source) throw new HttpError(404, 'La cita no existe.');
    if (business.id !== businessId || source.id !== appointmentId || source.tenantId !== businessId) {
      throw new HttpError(503, 'No pudimos verificar la cita.', 'VISIT_UNVERIFIABLE');
    }
    await assertConsent(actor.uid, 'account', undefined, db, tx);
    const recordedAt = Date.now();
    if (checked(() => assertVisitTransition(source, command, recordedAt)) === 'replay') return { appointment: source };
    const appointment: Appointment = {
      ...source,
      visit: { state: command.state, revision: command.expectedRevision + 1, recordedAt, rescheduleRevision: command.expectedRescheduleRevision },
    };
    tx.set(target, appointment);
    return { appointment };
  });
}
