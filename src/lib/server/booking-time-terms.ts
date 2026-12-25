import 'server-only';
import { z } from 'zod';
import type { Appointment } from '@/types/firestore';
import {
  appointmentTimeTerms, appointmentTimeTermsSchema, assertBookingTimeTarget, assertClientAppointmentDeadline,
  bookingTimeFingerprintSchema, DEFAULT_BOOKING_TIME_POLICY,
  type AppointmentTimeTerms, type BookingTimeMode, type BookingTimePolicy, type ClientAppointmentAction,
} from '@/lib/booking-time-rules';
import { mapBookingTimeRulesError, serverBookingTimePolicyFingerprint } from './booking-time-rules';
import { HttpError } from './http';

// Private proposal metadata. The policy revision for data consent is unrelated.
export const bookingTimeBindingSchema = z.object({
  version: z.literal(1),
  policyRevision: appointmentTimeTermsSchema.shape.policyRevision,
  policyFingerprint: bookingTimeFingerprintSchema,
}).strict();
export type BookingTimeBinding = z.infer<typeof bookingTimeBindingSchema>;

export function bookingTimeBinding(policy: BookingTimePolicy): BookingTimeBinding {
  return { version: 1, policyRevision: policy.revision, policyFingerprint: serverBookingTimePolicyFingerprint(policy) };
}

export function assertBookingTimeBinding(binding: BookingTimeBinding | undefined, policy: BookingTimePolicy): void {
  // Proposals written before this field existed could only promise the original defaults.
  const expected = binding ?? bookingTimeBinding(DEFAULT_BOOKING_TIME_POLICY);
  if (expected.policyRevision !== policy.revision || expected.policyFingerprint !== serverBookingTimePolicyFingerprint(policy)) {
    throw new HttpError(409, 'Los plazos cambiaron. Consulta los horarios y solicita una nueva propuesta.', 'BOOKING_TIME_POLICY_CHANGED');
  }
}

export function termsForNewAppointment(policy: BookingTimePolicy): AppointmentTimeTerms {
  const { rescheduleCutoffMinutes, cancelCutoffMinutes } = policy.rules;
  return { version: 1, policyRevision: policy.revision, rescheduleCutoffMinutes, cancelCutoffMinutes };
}

export function readAppointmentTerms(appointment: Appointment): AppointmentTimeTerms {
  try { return appointmentTimeTerms(appointment); }
  catch (error) { throw mapBookingTimeRulesError(error); }
}

export function assertClientDeadline(appointment: Appointment, action: ClientAppointmentAction, now: number): void {
  try { assertClientAppointmentDeadline(appointment, action, now); }
  catch (error) { throw mapBookingTimeRulesError(error); }
}

export function assertTimeTarget(policy: BookingTimePolicy, target: Pick<Appointment, 'dateKey' | 'startAt'>, now: number, mode: BookingTimeMode = 'client_booking'): void {
  try { assertBookingTimeTarget({ policy, dateKey: target.dateKey, startAt: target.startAt, now, mode }); }
  catch (error) { throw mapBookingTimeRulesError(error); }
}
