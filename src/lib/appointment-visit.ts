import { z } from 'zod';
import type { Appointment } from '@/types/firestore';
import { colombiaDateKey } from '@/lib/booking-time-rules';
import { isDateKey, isTimeString, toColombiaTimestamp } from '@/lib/sarin/calendar-time';

const state = z.enum(['confirmed', 'arrived']);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
export const appointmentVisitSchema = z.object({
  state, revision: revision.positive(), recordedAt: timestamp, rescheduleRevision: revision,
}).strict().refine(value => value.revision === (value.state === 'confirmed' ? 1 : 2));
export const visitCommandSchema = z.object({
  state, expectedRevision: revision, expectedRescheduleRevision: revision, expectedStartAt: timestamp,
}).strict();
export type AppointmentVisit = z.infer<typeof appointmentVisitSchema>;
export type VisitCommand = z.infer<typeof visitCommandSchema>;

export class VisitModelError extends Error {
  constructor(readonly status: 409 | 503, readonly code: string, message: string) { super(message); }
}
const invalid = () => new VisitModelError(503, 'VISIT_UNVERIFIABLE', 'No pudimos verificar la visita.');
const transition = () => new VisitModelError(409, 'VISIT_TRANSITION_INVALID', 'Revisa el estado de la cita antes de continuar.');

function localDate(value: number) {
  try { return colombiaDateKey(value); } catch { throw invalid(); }
}
function allowed(appointment: Appointment, target: VisitCommand['state'], time: number) {
  return time < appointment.reservedUntilAt &&
    ((target === 'confirmed' && time < appointment.startAt) || localDate(time) === appointment.dateKey);
}

/** A visit belongs to one scheduled occurrence only. Malformed data must never act as an absent visit. */
export function readAppointmentVisit(appointment: Appointment): AppointmentVisit | null {
  if (!Object.hasOwn(appointment, 'visit')) return null;
  const result = appointmentVisitSchema.safeParse(appointment.visit);
  if (!result.success || appointment.type !== 'appointment' || result.data.rescheduleRevision !== (appointment.rescheduleRevision ?? 0)
    || !allowed(appointment, result.data.state, result.data.recordedAt)) throw invalid();
  return result.data;
}

export function assertVisitTransition(appointment: Appointment, command: VisitCommand, now: number): 'apply' | 'replay' {
  if (appointment.type !== 'appointment' || appointment.status !== 'confirmed' || Object.hasOwn(appointment, 'attendance')) throw transition();
  if (!isDateKey(appointment.dateKey) || !isTimeString(appointment.startTimeStr)
    || appointment.startAt !== toColombiaTimestamp(appointment.dateKey, appointment.startTimeStr)
    || ![now, appointment.startAt, appointment.endAt, appointment.reservedUntilAt].every(t => timestamp.safeParse(t).success)
    || appointment.startAt >= appointment.endAt || appointment.endAt > appointment.reservedUntilAt
    || (Object.hasOwn(appointment, 'rescheduleRevision') && !revision.safeParse(appointment.rescheduleRevision).success)) throw invalid();
  const existing = readAppointmentVisit(appointment);
  if (!visitCommandSchema.safeParse(command).success) throw transition();
  const occurrenceMatches = command.expectedStartAt === appointment.startAt
    && command.expectedRescheduleRevision === (appointment.rescheduleRevision ?? 0);
  if (occurrenceMatches && existing?.state === command.state && existing.revision === command.expectedRevision + 1) return 'replay';
  if (!occurrenceMatches || (existing?.revision ?? 0) !== command.expectedRevision) {
    throw new VisitModelError(409, 'VISIT_SOURCE_CHANGED', 'La cita cambió. Actualiza la agenda antes de continuar.');
  }
  if (command.state === 'confirmed' ? existing !== null : existing?.state !== 'confirmed') throw transition();
  if (!allowed(appointment, command.state, now) || (existing && existing.recordedAt > now)) {
    throw new VisitModelError(409, 'VISIT_WINDOW_CLOSED', 'Verifica la fecha de la cita y la hora de finalización.');
  }
  return 'apply';
}
