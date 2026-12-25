import { z } from 'zod';
import type { Appointment } from '@/types/firestore';
import { isDateKey, toColombiaTimestamp } from '@/lib/sarin/calendar-time';

const COLOMBIA_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;

export const BOOKING_MIN_ADVANCE_MINUTES = [0, 30, 60, 120, 240, 720, 1440, 2880] as const;
export const BOOKING_MAX_HORIZON_DAYS = [7, 14, 30, 60, 90, 180, 366] as const;
export const BOOKING_RESCHEDULE_CUTOFF_MINUTES = [0, 60, 120, 240, 720, 1440, 2880, 10080] as const;
export const BOOKING_CANCEL_CUTOFF_MINUTES = [0, 60, 120, 240, 720, 1440, 2880, 10080] as const;
export const BOOKING_HARD_MAX_HORIZON_DAYS = 366 as const;
export const BOOKING_TIME_POLICY_MAX_REVISION = Number.MAX_SAFE_INTEGER - 1;

export type BookingMinAdvanceMinutes = (typeof BOOKING_MIN_ADVANCE_MINUTES)[number];
export type BookingMaxHorizonDays = (typeof BOOKING_MAX_HORIZON_DAYS)[number];
export type BookingRescheduleCutoffMinutes = (typeof BOOKING_RESCHEDULE_CUTOFF_MINUTES)[number];
export type BookingCancelCutoffMinutes = (typeof BOOKING_CANCEL_CUTOFF_MINUTES)[number];
export type BookingTimeMode = 'client_booking' | 'owner_reschedule';
export type ClientAppointmentAction = 'cancel' | 'reschedule';

export type BookingTimeRules = {
  minAdvanceMinutes: BookingMinAdvanceMinutes;
  maxHorizonDays: BookingMaxHorizonDays;
  rescheduleCutoffMinutes: BookingRescheduleCutoffMinutes;
  cancelCutoffMinutes: BookingCancelCutoffMinutes;
};

export type BookingTimePolicy = {
  version: 1;
  revision: number;
  rules: BookingTimeRules;
};

export type AppointmentTimeTerms = {
  version: 1;
  policyRevision: number;
  rescheduleCutoffMinutes: BookingRescheduleCutoffMinutes;
  cancelCutoffMinutes: BookingCancelCutoffMinutes;
};

export type BookingTimeRulesErrorCode =
  | 'CLIENT_CANCEL_DEADLINE_PASSED'
  | 'CLIENT_RESCHEDULE_DEADLINE_PASSED'
  | 'BOOKING_TIME_TERMS_UNAVAILABLE'
  | 'BOOKING_ADVANCE_REQUIRED'
  | 'BOOKING_HORIZON_EXCEEDED'
  | 'BOOKING_TIME_RULES_UNAVAILABLE';

export class BookingTimeRulesError extends Error {
  readonly code: BookingTimeRulesErrorCode;

  constructor(code: BookingTimeRulesErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'BookingTimeRulesError';
    this.code = code;
  }
}

function numericLiteralUnion<const T extends readonly number[]>(values: T) {
  return z.union(
    values.map((value) => z.literal(value)) as [z.ZodLiteral<T[number]>, z.ZodLiteral<T[number]>, ...z.ZodLiteral<T[number]>[]]
  );
}

const revisionSchema = z.number().int().nonnegative().max(BOOKING_TIME_POLICY_MAX_REVISION);

export const bookingTimeRulesSchema = z.object({
  minAdvanceMinutes: numericLiteralUnion(BOOKING_MIN_ADVANCE_MINUTES),
  maxHorizonDays: numericLiteralUnion(BOOKING_MAX_HORIZON_DAYS),
  rescheduleCutoffMinutes: numericLiteralUnion(BOOKING_RESCHEDULE_CUTOFF_MINUTES),
  cancelCutoffMinutes: numericLiteralUnion(BOOKING_CANCEL_CUTOFF_MINUTES),
}).strict();

export const bookingTimePolicySchema = z.object({
  version: z.literal(1),
  revision: revisionSchema,
  rules: bookingTimeRulesSchema,
}).strict();

export const appointmentTimeTermsSchema = z.object({
  version: z.literal(1),
  policyRevision: revisionSchema,
  rescheduleCutoffMinutes: numericLiteralUnion(BOOKING_RESCHEDULE_CUTOFF_MINUTES),
  cancelCutoffMinutes: numericLiteralUnion(BOOKING_CANCEL_CUTOFF_MINUTES),
}).strict();

export const bookingTimeModeSchema = z.enum(['client_booking', 'owner_reschedule']);
export const bookingTimeFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const DEFAULT_BOOKING_TIME_RULES: BookingTimeRules = Object.freeze({
  minAdvanceMinutes: 0,
  maxHorizonDays: 366,
  rescheduleCutoffMinutes: 0,
  cancelCutoffMinutes: 0,
});

export const DEFAULT_BOOKING_TIME_POLICY: BookingTimePolicy = Object.freeze({
  version: 1,
  revision: 0,
  rules: DEFAULT_BOOKING_TIME_RULES,
});

export const LEGACY_APPOINTMENT_TIME_TERMS: AppointmentTimeTerms = Object.freeze({
  version: 1,
  policyRevision: 0,
  rescheduleCutoffMinutes: 0,
  cancelCutoffMinutes: 0,
});

function parseColombiaDateKey(timestamp: number, errorCode: BookingTimeRulesErrorCode): string {
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > MAX_DATE_MS) {
    throw new BookingTimeRulesError(errorCode);
  }
  const shifted = new Date(timestamp - COLOMBIA_OFFSET_MS);
  if (!Number.isFinite(shifted.getTime())) {
    throw new BookingTimeRulesError(errorCode);
  }
  const iso = shifted.toISOString();
  const key = iso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(iso) || !isDateKey(key)) {
    throw new BookingTimeRulesError(errorCode);
  }
  return key;
}

/** Converts a positive safe-integer UTC epoch ms to its YYYY-MM-DD date in America/Bogota. */
export function colombiaDateKey(timestamp: number): string {
  return parseColombiaDateKey(timestamp, 'BOOKING_TIME_RULES_UNAVAILABLE');
}

/** Shifts a valid Colombia YYYY-MM-DD date key by an integer number of calendar days. */
export function addColombiaDays(dateKey: string, days: number): string {
  if (typeof dateKey !== 'string' || !isDateKey(dateKey) || typeof days !== 'number' || !Number.isSafeInteger(days)) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const baseMs = Date.parse(`${dateKey}T12:00:00Z`);
  const deltaMs = days * DAY_MS;
  if (!Number.isFinite(baseMs) || !Number.isSafeInteger(deltaMs)) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const nextMs = baseMs + deltaMs;
  if (!Number.isSafeInteger(nextMs) || Math.abs(nextMs) > MAX_DATE_MS) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const nextIso = new Date(nextMs).toISOString();
  const nextKey = nextIso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(nextIso) || !isDateKey(nextKey)) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  return nextKey;
}

function assertOccurrenceDateMatches(
  dateKey: string,
  startAt: number,
  errorCode: BookingTimeRulesErrorCode
): void {
  if (typeof dateKey !== 'string' || !isDateKey(dateKey)) {
    throw new BookingTimeRulesError(errorCode);
  }
  const actualKey = parseColombiaDateKey(startAt, errorCode);
  if (actualKey !== dateKey || startAt < toColombiaTimestamp(dateKey, '00:00')) {
    throw new BookingTimeRulesError(errorCode);
  }
}

/**
 * Resolves the saved management terms for an appointment.
 * Absence of the own property means legacy 0/0; an explicit undefined, null, or malformed value fails closed.
 */
export function appointmentTimeTerms(source: Pick<Appointment, 'bookingTimeTerms'>): AppointmentTimeTerms {
  if (!source || typeof source !== 'object') {
    throw new BookingTimeRulesError('BOOKING_TIME_TERMS_UNAVAILABLE');
  }
  if (!Object.hasOwn(source, 'bookingTimeTerms')) {
    return { ...LEGACY_APPOINTMENT_TIME_TERMS };
  }
  const parsed = appointmentTimeTermsSchema.safeParse(source.bookingTimeTerms);
  if (!parsed.success) {
    throw new BookingTimeRulesError('BOOKING_TIME_TERMS_UNAVAILABLE');
  }
  return { ...parsed.data };
}

/** True only when the appointment omits `bookingTimeTerms`; fails closed on corrupt snapshots. */
export function isLegacyAppointmentTimeTerms(source: Appointment): boolean {
  appointmentTimeTerms(source);
  return !Object.hasOwn(source, 'bookingTimeTerms');
}

/** Computes the exact epoch ms at which client self-service closes for the appointment action. */
export function clientAppointmentDeadlineAt(source: Pick<Appointment, 'bookingTimeTerms' | 'dateKey' | 'startAt'>, action: ClientAppointmentAction): number {
  if (action !== 'cancel' && action !== 'reschedule') {
    throw new BookingTimeRulesError('BOOKING_TIME_TERMS_UNAVAILABLE');
  }
  const terms = appointmentTimeTerms(source);
  assertOccurrenceDateMatches(source.dateKey, source.startAt, 'BOOKING_TIME_TERMS_UNAVAILABLE');
  const cutoffMinutes = action === 'cancel' ? terms.cancelCutoffMinutes : terms.rescheduleCutoffMinutes;
  const deadlineAt = source.startAt - cutoffMinutes * MINUTE_MS;
  if (!Number.isSafeInteger(deadlineAt)) {
    throw new BookingTimeRulesError('BOOKING_TIME_TERMS_UNAVAILABLE');
  }
  return deadlineAt;
}

/** Enforces the client deadline using the appointment's saved snapshot (`now < deadlineAt`). */
export function assertClientAppointmentDeadline(
  source: Appointment,
  action: ClientAppointmentAction,
  now: number
): void {
  const deadlineAt = clientAppointmentDeadlineAt(source, action);
  parseColombiaDateKey(now, 'BOOKING_TIME_TERMS_UNAVAILABLE');
  if (now >= deadlineAt) {
    throw new BookingTimeRulesError(
      action === 'cancel' ? 'CLIENT_CANCEL_DEADLINE_PASSED' : 'CLIENT_RESCHEDULE_DEADLINE_PASSED'
    );
  }
}

/** Validates target booking time against policy lead time and Colombia calendar horizon. */
export function assertBookingTimeTarget(input: {
  policy: BookingTimePolicy;
  dateKey: string;
  startAt: number;
  now: number;
  mode: BookingTimeMode;
}): void {
  if (!input || typeof input !== 'object') {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const parsedPolicy = bookingTimePolicySchema.safeParse(input.policy);
  const parsedMode = bookingTimeModeSchema.safeParse(input.mode);
  if (!parsedPolicy.success || !parsedMode.success) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const todayKey = colombiaDateKey(input.now);
  assertOccurrenceDateMatches(input.dateKey, input.startAt, 'BOOKING_TIME_RULES_UNAVAILABLE');

  if (input.startAt <= input.now) {
    throw new BookingTimeRulesError('BOOKING_ADVANCE_REQUIRED');
  }
  if (parsedMode.data === 'client_booking') {
    const minAdvanceMs = parsedPolicy.data.rules.minAdvanceMinutes * MINUTE_MS;
    if (input.startAt - input.now < minAdvanceMs) {
      throw new BookingTimeRulesError('BOOKING_ADVANCE_REQUIRED');
    }
  }
  const horizonDays =
    parsedMode.data === 'owner_reschedule'
      ? BOOKING_HARD_MAX_HORIZON_DAYS
      : parsedPolicy.data.rules.maxHorizonDays;
  const maxDateKey = addColombiaDays(todayKey, horizonDays);
  if (input.dateKey > maxDateKey) {
    throw new BookingTimeRulesError('BOOKING_HORIZON_EXCEEDED');
  }
}

/** Returns false only for lead/horizon rejections; rethrows corrupt policy or date errors. */
export function bookingTargetAllowed(input: Parameters<typeof assertBookingTimeTarget>[0]): boolean {
  try {
    assertBookingTimeTarget(input);
    return true;
  } catch (error) {
    if (
      error instanceof BookingTimeRulesError &&
      (error.code === 'BOOKING_ADVANCE_REQUIRED' || error.code === 'BOOKING_HORIZON_EXCEEDED')
    ) {
      return false;
    }
    throw error;
  }
}

export function isBookingTimePolicyFingerprint(value: unknown): value is string {
  return bookingTimeFingerprintSchema.safeParse(value).success;
}

/** Produces deterministic JSON for cross-runtime SHA-256 policy fingerprinting. */
export function bookingTimePolicyCanonicalString(policy: BookingTimePolicy): string {
  const parsed = bookingTimePolicySchema.safeParse(policy);
  if (!parsed.success) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const { version, revision, rules } = parsed.data;
  return JSON.stringify({
    v: version,
    revision,
    rules: {
      minAdvanceMinutes: rules.minAdvanceMinutes,
      maxHorizonDays: rules.maxHorizonDays,
      rescheduleCutoffMinutes: rules.rescheduleCutoffMinutes,
      cancelCutoffMinutes: rules.cancelCutoffMinutes,
    },
  });
}

/** Computes and validates a 64-char lowercase hex fingerprint using an injected SHA-256 digest function. */
export function bookingTimePolicyFingerprint(
  policy: BookingTimePolicy,
  digest: (canonical: string) => string
): string {
  if (typeof digest !== 'function') {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  const canonical = bookingTimePolicyCanonicalString(policy);
  const fingerprint = digest(canonical);
  if (!isBookingTimePolicyFingerprint(fingerprint)) {
    throw new BookingTimeRulesError('BOOKING_TIME_RULES_UNAVAILABLE');
  }
  return fingerprint;
}

/** Browser and API serialize reviewed commands in the same order for receipt matching. */
export function bookingTimePolicyCommandCanonicalString(parsed: {
  requestId: string;
  expectedRevision: number;
  expectedBookingDataRevision: number;
  rules: BookingTimeRules;
  reviewed: true;
}): string {
  return JSON.stringify({
    v: 1,
    requestId: parsed.requestId,
    expectedRevision: parsed.expectedRevision,
    expectedBookingDataRevision: parsed.expectedBookingDataRevision,
    rules: {
      minAdvanceMinutes: parsed.rules.minAdvanceMinutes,
      maxHorizonDays: parsed.rules.maxHorizonDays,
      rescheduleCutoffMinutes: parsed.rules.rescheduleCutoffMinutes,
      cancelCutoffMinutes: parsed.rules.cancelCutoffMinutes,
    },
    reviewed: parsed.reviewed,
  });
}
