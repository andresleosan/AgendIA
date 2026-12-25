import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addColombiaDays,
  appointmentTimeTerms,
  appointmentTimeTermsSchema,
  assertBookingTimeTarget,
  assertClientAppointmentDeadline,
  BOOKING_CANCEL_CUTOFF_MINUTES,
  BOOKING_HARD_MAX_HORIZON_DAYS,
  BOOKING_MAX_HORIZON_DAYS,
  BOOKING_MIN_ADVANCE_MINUTES,
  BOOKING_RESCHEDULE_CUTOFF_MINUTES,
  BOOKING_TIME_POLICY_MAX_REVISION,
  bookingTargetAllowed,
  bookingTimePolicyCanonicalString,
  bookingTimePolicyFingerprint,
  bookingTimePolicySchema,
  bookingTimeRulesSchema,
  BookingTimeRulesError,
  clientAppointmentDeadlineAt,
  colombiaDateKey,
  DEFAULT_BOOKING_TIME_POLICY,
  DEFAULT_BOOKING_TIME_RULES,
  isBookingTimePolicyFingerprint,
  isLegacyAppointmentTimeTerms,
  LEGACY_APPOINTMENT_TIME_TERMS,
  type AppointmentTimeTerms,
  type BookingTimePolicy,
  type BookingTimeRules,
} from '@/lib/booking-time-rules';
import { toColombiaTimestamp } from '@/lib/sarin/calendar-time';
import type { Appointment } from '@/types/firestore';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// 2030-01-01 10:00 America/Bogota
const timeRulesNow = Date.parse('2030-01-01T15:00:00Z');

const defaultPolicy = (): BookingTimePolicy => ({
  version: 1,
  revision: 0,
  rules: { ...DEFAULT_BOOKING_TIME_RULES },
});

const limitedRules = (): BookingTimeRules => ({
  minAdvanceMinutes: 60,
  maxHorizonDays: 7,
  rescheduleCutoffMinutes: 1440,
  cancelCutoffMinutes: 120,
});

const limitedPolicy = (): BookingTimePolicy => ({
  version: 1,
  revision: 3,
  rules: limitedRules(),
});

function makeAppointment(overrides: Partial<Appointment> = {}): Appointment {
  return {
    id: 'demo-apt-1',
    tenantId: 'demo-biz-1',
    dateKey: '2030-01-03',
    startAt: toColombiaTimestamp('2030-01-03', '10:00'),
    endAt: toColombiaTimestamp('2030-01-03', '10:30'),
    reservedUntilAt: toColombiaTimestamp('2030-01-03', '10:45'),
    startTimeStr: '10:00',
    endTimeStr: '10:30',
    type: 'appointment',
    resourceId: 'demo-res-1',
    serviceId: 'demo-svc-1',
    serviceName: 'Corte general',
    price: 35000,
    client: {
      uid: 'demo-client-1',
      name: 'Cliente Demo',
      email: 'cliente-demo@example.test',
      intakeAnswers: {},
    },
    status: 'confirmed',
    createdBy: 'sarin_client',
    createdAt: timeRulesNow - HOUR_MS,
    ...overrides,
  };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

describe('booking-time-rules schemas and enums', () => {
  it('exposes exact catalog enums and defaults matching legacy 463 behavior', () => {
    expect(BOOKING_MIN_ADVANCE_MINUTES).toEqual([0, 30, 60, 120, 240, 720, 1440, 2880]);
    expect(BOOKING_MAX_HORIZON_DAYS).toEqual([7, 14, 30, 60, 90, 180, 366]);
    expect(BOOKING_RESCHEDULE_CUTOFF_MINUTES).toEqual([0, 60, 120, 240, 720, 1440, 2880, 10080]);
    expect(BOOKING_CANCEL_CUTOFF_MINUTES).toEqual([0, 60, 120, 240, 720, 1440, 2880, 10080]);
    expect(BOOKING_HARD_MAX_HORIZON_DAYS).toBe(366);
    expect(BOOKING_TIME_POLICY_MAX_REVISION).toBe(Number.MAX_SAFE_INTEGER - 1);
    expect(DEFAULT_BOOKING_TIME_RULES).toEqual({
      minAdvanceMinutes: 0,
      maxHorizonDays: 366,
      rescheduleCutoffMinutes: 0,
      cancelCutoffMinutes: 0,
    });
    expect(DEFAULT_BOOKING_TIME_POLICY).toEqual({
      version: 1,
      revision: 0,
      rules: DEFAULT_BOOKING_TIME_RULES,
    });
    expect(LEGACY_APPOINTMENT_TIME_TERMS).toEqual({
      version: 1,
      policyRevision: 0,
      rescheduleCutoffMinutes: 0,
      cancelCutoffMinutes: 0,
    });
  });

  it('rejects fractional, unknown, coerced, extra-key, and overflow values strictly', () => {
    expect(bookingTimeRulesSchema.safeParse(limitedRules()).success).toBe(true);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), minAdvanceMinutes: 60.5 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), minAdvanceMinutes: 15 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), minAdvanceMinutes: 45 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), minAdvanceMinutes: '60' }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), maxHorizonDays: 365 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), maxHorizonDays: 367 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), rescheduleCutoffMinutes: 30 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), cancelCutoffMinutes: 30 }).success).toBe(false);
    expect(bookingTimeRulesSchema.safeParse({ ...limitedRules(), extra: true }).success).toBe(false);

    expect(bookingTimePolicySchema.safeParse(limitedPolicy()).success).toBe(true);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), version: 2 }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), revision: -1 }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), revision: 1.5 }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), revision: Number.MAX_SAFE_INTEGER }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), revision: Number.NaN }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), revision: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(bookingTimePolicySchema.safeParse({ ...limitedPolicy(), extra: 1 }).success).toBe(false);

    expect(
      appointmentTimeTermsSchema.safeParse({
        version: 1,
        policyRevision: Number.MAX_SAFE_INTEGER,
        rescheduleCutoffMinutes: 0,
        cancelCutoffMinutes: 0,
      }).success
    ).toBe(false);
  });
});

describe('Colombia calendar dates and target boundaries', () => {
  it('computes Colombia date keys around UTC midnight and handles leap years stably', () => {
    expect(colombiaDateKey(Date.parse('2030-01-02T00:00:00.000Z'))).toBe('2030-01-01');
    expect(colombiaDateKey(Date.parse('2030-01-02T04:59:59.999Z'))).toBe('2030-01-01');
    expect(colombiaDateKey(Date.parse('2030-01-02T05:00:00.000Z'))).toBe('2030-01-02');

    expect(addColombiaDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addColombiaDays('2028-02-28', 2)).toBe('2028-03-01');
    expect(addColombiaDays('2028-01-01', 366)).toBe('2029-01-01');
    expect(addColombiaDays('2029-02-28', 1)).toBe('2029-03-01');
    expect(addColombiaDays('2030-01-01', 7)).toBe('2030-01-08');
  });

  it('rejects invalid dates, unsafe timestamps, mismatched dateKey/startAt, and corrupt policies as 503-mapped errors', () => {
    for (const badTs of [Number.NaN, 0, -1, 1.5, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER]) {
      const err = captureError(() => colombiaDateKey(badTs));
      expect(err).toBeInstanceOf(BookingTimeRulesError);
      expect((err as BookingTimeRulesError).code).toBe('BOOKING_TIME_RULES_UNAVAILABLE');
    }

    for (const badDate of ['2029-02-29', '2030-13-01', '2030-01-1', 'bad']) {
      const err = captureError(() => addColombiaDays(badDate, 1));
      expect(err).toBeInstanceOf(BookingTimeRulesError);
      expect((err as BookingTimeRulesError).code).toBe('BOOKING_TIME_RULES_UNAVAILABLE');
    }

    const mismatchErr = captureError(() =>
      bookingTargetAllowed({
        policy: defaultPolicy(),
        dateKey: '2030-01-02',
        startAt: toColombiaTimestamp('2030-01-01', '12:00'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    );
    expect(mismatchErr).toBeInstanceOf(BookingTimeRulesError);
    expect((mismatchErr as BookingTimeRulesError).code).toBe('BOOKING_TIME_RULES_UNAVAILABLE');

    const corruptPolicyErr = captureError(() =>
      bookingTargetAllowed({
        policy: { version: 1, revision: -1, rules: DEFAULT_BOOKING_TIME_RULES } as unknown as BookingTimePolicy,
        dateKey: '2030-01-02',
        startAt: toColombiaTimestamp('2030-01-02', '10:00'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    );
    expect(corruptPolicyErr).toBeInstanceOf(BookingTimeRulesError);
    expect((corruptPolicyErr as BookingTimeRulesError).code).toBe('BOOKING_TIME_RULES_UNAVAILABLE');
  });

  it('enforces exact 60-min lead time, strict future for min0, and inclusive day 8 horizon in Colombia', () => {
    const policy = limitedPolicy();
    const exact60 = timeRulesNow + 60 * MINUTE_MS;
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-01',
        startAt: exact60,
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(true);

    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-01',
        startAt: exact60 - 1,
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(false);
    const leadErr = captureError(() =>
      assertBookingTimeTarget({
        policy,
        dateKey: '2030-01-01',
        startAt: exact60 - 1,
        now: timeRulesNow,
        mode: 'client_booking',
      })
    );
    expect((leadErr as BookingTimeRulesError).code).toBe('BOOKING_ADVANCE_REQUIRED');

    // minAdvanceMinutes=0 still forbids startAt === now
    expect(
      bookingTargetAllowed({
        policy: defaultPolicy(),
        dateKey: '2030-01-01',
        startAt: timeRulesNow,
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(false);
    expect(
      bookingTargetAllowed({
        policy: defaultPolicy(),
        dateKey: '2030-01-01',
        startAt: timeRulesNow + 1,
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(true);

    // Horizon 7 from 2030-01-01 includes 2030-01-08 00:00 through 23:59:59.999 COT and excludes 2030-01-09 00:00 COT
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-08',
        startAt: Date.parse('2030-01-08T05:00:00.000Z'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(true);
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-08',
        startAt: Date.parse('2030-01-09T04:59:59.999Z'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(true);
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-09',
        startAt: Date.parse('2030-01-09T05:00:00.000Z'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(false);
    const horizonErr = captureError(() =>
      assertBookingTimeTarget({
        policy,
        dateKey: '2030-01-09',
        startAt: Date.parse('2030-01-09T05:00:00.000Z'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    );
    expect((horizonErr as BookingTimeRulesError).code).toBe('BOOKING_HORIZON_EXCEEDED');

    // Default 366d matches 2031-01-02 (2030 has 365 days)
    expect(
      bookingTargetAllowed({
        policy: defaultPolicy(),
        dateKey: '2031-01-02',
        startAt: toColombiaTimestamp('2031-01-02', '12:00'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(true);
    expect(
      bookingTargetAllowed({
        policy: defaultPolicy(),
        dateKey: '2031-01-03',
        startAt: toColombiaTimestamp('2031-01-03', '09:00'),
        now: timeRulesNow,
        mode: 'client_booking',
      })
    ).toBe(false);
  });

  it('allows owner_reschedule with min0 and hard366 while keeping strict future and 366-day cap', () => {
    const policy = limitedPolicy();
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-01',
        startAt: timeRulesNow + 1,
        now: timeRulesNow,
        mode: 'owner_reschedule',
      })
    ).toBe(true);
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2030-01-01',
        startAt: timeRulesNow,
        now: timeRulesNow,
        mode: 'owner_reschedule',
      })
    ).toBe(false);
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2031-01-02',
        startAt: toColombiaTimestamp('2031-01-02', '15:00'),
        now: timeRulesNow,
        mode: 'owner_reschedule',
      })
    ).toBe(true);
    expect(
      bookingTargetAllowed({
        policy,
        dateKey: '2031-01-03',
        startAt: toColombiaTimestamp('2031-01-03', '08:00'),
        now: timeRulesNow,
        mode: 'owner_reschedule',
      })
    ).toBe(false);
  });
});

describe('appointment snapshots and client deadlines', () => {
  it('absentTermsUseLegacyZeroWithoutCurrentPolicy', () => {
    const apt = makeAppointment();
    expect(Object.hasOwn(apt, 'bookingTimeTerms')).toBe(false);
    expect(isLegacyAppointmentTimeTerms(apt)).toBe(true);
    expect(appointmentTimeTerms(apt)).toEqual({
      version: 1,
      policyRevision: 0,
      rescheduleCutoffMinutes: 0,
      cancelCutoffMinutes: 0,
    });
    expect(() => assertClientAppointmentDeadline(apt, 'cancel', apt.startAt - 1)).not.toThrow();
    const err = captureError(() => assertClientAppointmentDeadline(apt, 'cancel', apt.startAt));
    expect((err as BookingTimeRulesError).code).toBe('CLIENT_CANCEL_DEADLINE_PASSED');
  });

  it('presentNullUndefinedOrMalformedTermsFailClosed', () => {
    const cases: Appointment[] = [
      makeAppointment({ bookingTimeTerms: undefined }),
      makeAppointment({ bookingTimeTerms: null as unknown as AppointmentTimeTerms }),
      makeAppointment({ bookingTimeTerms: { version: 2, policyRevision: 1, rescheduleCutoffMinutes: 0, cancelCutoffMinutes: 0 } as unknown as AppointmentTimeTerms }),
      makeAppointment({ bookingTimeTerms: { version: 1, policyRevision: 1, rescheduleCutoffMinutes: 45, cancelCutoffMinutes: 0 } as unknown as AppointmentTimeTerms }),
      makeAppointment({ bookingTimeTerms: { version: 1, policyRevision: 1, rescheduleCutoffMinutes: 0, cancelCutoffMinutes: 0, extra: 1 } as unknown as AppointmentTimeTerms }),
    ];

    for (const corrupt of cases) {
      expect(Object.hasOwn(corrupt, 'bookingTimeTerms')).toBe(true);
      const err1 = captureError(() => appointmentTimeTerms(corrupt));
      expect((err1 as BookingTimeRulesError).code).toBe('BOOKING_TIME_TERMS_UNAVAILABLE');
      const err2 = captureError(() => isLegacyAppointmentTimeTerms(corrupt));
      expect((err2 as BookingTimeRulesError).code).toBe('BOOKING_TIME_TERMS_UNAVAILABLE');
      const err3 = captureError(() => assertClientAppointmentDeadline(corrupt, 'cancel', timeRulesNow));
      expect((err3 as BookingTimeRulesError).code).toBe('BOOKING_TIME_TERMS_UNAVAILABLE');
    }
  });

  it('sameRevisionZeroSnapshotIsNotLegacy', () => {
    const apt = makeAppointment({
      bookingTimeTerms: {
        version: 1,
        policyRevision: 0,
        rescheduleCutoffMinutes: 0,
        cancelCutoffMinutes: 0,
      },
    });
    expect(Object.hasOwn(apt, 'bookingTimeTerms')).toBe(true);
    expect(isLegacyAppointmentTimeTerms(apt)).toBe(false);
    expect(appointmentTimeTerms(apt)).toEqual({
      version: 1,
      policyRevision: 0,
      rescheduleCutoffMinutes: 0,
      cancelCutoffMinutes: 0,
    });
  });

  it('deadlineExactMillisecondIsClosed', () => {
    const apt = makeAppointment({
      bookingTimeTerms: {
        version: 1,
        policyRevision: 4,
        rescheduleCutoffMinutes: 1440,
        cancelCutoffMinutes: 120,
      },
    });
    const cancelDeadline = apt.startAt - 120 * MINUTE_MS;
    const rescheduleDeadline = apt.startAt - 1440 * MINUTE_MS;

    expect(clientAppointmentDeadlineAt(apt, 'cancel')).toBe(cancelDeadline);
    expect(clientAppointmentDeadlineAt(apt, 'reschedule')).toBe(rescheduleDeadline);

    expect(() => assertClientAppointmentDeadline(apt, 'cancel', cancelDeadline - 1)).not.toThrow();
    const cancelClosed = captureError(() => assertClientAppointmentDeadline(apt, 'cancel', cancelDeadline));
    expect((cancelClosed as BookingTimeRulesError).code).toBe('CLIENT_CANCEL_DEADLINE_PASSED');

    expect(() => assertClientAppointmentDeadline(apt, 'reschedule', rescheduleDeadline - 1)).not.toThrow();
    const rescheduleClosed = captureError(() => assertClientAppointmentDeadline(apt, 'reschedule', rescheduleDeadline));
    expect((rescheduleClosed as BookingTimeRulesError).code).toBe('CLIENT_RESCHEDULE_DEADLINE_PASSED');
  });

  it('cancelAndRescheduleUseDifferentCutoffs', () => {
    const apt = makeAppointment({
      bookingTimeTerms: {
        version: 1,
        policyRevision: 2,
        rescheduleCutoffMinutes: 1440,
        cancelCutoffMinutes: 120,
      },
    });
    const sixHoursBefore = apt.startAt - 6 * HOUR_MS;
    expect(() => assertClientAppointmentDeadline(apt, 'cancel', sixHoursBefore)).not.toThrow();
    const err = captureError(() => assertClientAppointmentDeadline(apt, 'reschedule', sixHoursBefore));
    expect((err as BookingTimeRulesError).code).toBe('CLIENT_RESCHEDULE_DEADLINE_PASSED');
  });

  it('rescheduleRetainsMinutesWithNewStart', () => {
    const originalTerms: AppointmentTimeTerms = {
      version: 1,
      policyRevision: 5,
      rescheduleCutoffMinutes: 1440,
      cancelCutoffMinutes: 120,
    };
    const moved = makeAppointment({
      dateKey: '2030-01-04',
      startAt: toColombiaTimestamp('2030-01-04', '10:00'),
      endAt: toColombiaTimestamp('2030-01-04', '10:30'),
      reservedUntilAt: toColombiaTimestamp('2030-01-04', '10:45'),
      bookingTimeTerms: originalTerms,
    });
    const newCancelDeadline = moved.startAt - 120 * MINUTE_MS;
    expect(appointmentTimeTerms(moved)).toEqual(originalTerms);
    expect(() => assertClientAppointmentDeadline(moved, 'cancel', newCancelDeadline - 1)).not.toThrow();
    const err = captureError(() => assertClientAppointmentDeadline(moved, 'cancel', newCancelDeadline));
    expect((err as BookingTimeRulesError).code).toBe('CLIENT_CANCEL_DEADLINE_PASSED');
  });

  it('pastConfirmedAfterClearStillFailsClientDeadline', () => {
    const clearedPast = makeAppointment({
      dateKey: '2029-12-31',
      startAt: toColombiaTimestamp('2029-12-31', '10:00'),
      endAt: toColombiaTimestamp('2029-12-31', '10:30'),
      reservedUntilAt: toColombiaTimestamp('2029-12-31', '10:45'),
      status: 'confirmed',
      attendance: { revision: 2, lastEventId: 'evt-clear-1' },
    });
    expect((captureError(() => assertClientAppointmentDeadline(clearedPast, 'cancel', timeRulesNow)) as BookingTimeRulesError).code).toBe('CLIENT_CANCEL_DEADLINE_PASSED');
    expect((captureError(() => assertClientAppointmentDeadline(clearedPast, 'reschedule', timeRulesNow)) as BookingTimeRulesError).code).toBe('CLIENT_RESCHEDULE_DEADLINE_PASSED');
  });

  it('ownerDoesNotAcquireClientAuthorityFromHelper', () => {
    const ownerApt = makeAppointment({
      createdBy: 'sarin_owner',
      bookingTimeTerms: {
        version: 1,
        policyRevision: 1,
        rescheduleCutoffMinutes: 1440,
        cancelCutoffMinutes: 1440,
      },
    });
    const tooLate = ownerApt.startAt - 60 * MINUTE_MS;
    expect((captureError(() => assertClientAppointmentDeadline(ownerApt, 'cancel', tooLate)) as BookingTimeRulesError).code).toBe('CLIENT_CANCEL_DEADLINE_PASSED');
  });
});

describe('canonical fingerprint and module purity', () => {
  it('produces identical SHA-256 fingerprints across Node crypto and WebCrypto regardless of key order', async () => {
    const policyA: BookingTimePolicy = {
      rules: {
        cancelCutoffMinutes: 120,
        rescheduleCutoffMinutes: 1440,
        maxHorizonDays: 7,
        minAdvanceMinutes: 60,
      },
      revision: 3,
      version: 1,
    };
    const policyB = limitedPolicy();

    const canonicalA = bookingTimePolicyCanonicalString(policyA);
    const canonicalB = bookingTimePolicyCanonicalString(policyB);
    expect(canonicalA).toBe(canonicalB);
    expect(canonicalA).toBe(
      '{"v":1,"revision":3,"rules":{"minAdvanceMinutes":60,"maxHorizonDays":7,"rescheduleCutoffMinutes":1440,"cancelCutoffMinutes":120}}'
    );

    const nodeHex = bookingTimePolicyFingerprint(policyA, (text) => createHash('sha256').update(text).digest('hex'));
    const subtleDigest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalB));
    const webHex = Array.from(new Uint8Array(subtleDigest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const webResult = bookingTimePolicyFingerprint(policyB, () => webHex);

    expect(isBookingTimePolicyFingerprint(nodeHex)).toBe(true);
    expect(nodeHex).toBe(webResult);

    for (const badDigest of [nodeHex.toUpperCase(), nodeHex.slice(0, 63), `${nodeHex}a`, `${nodeHex}\n`, 'z'.repeat(64)]) {
      const err = captureError(() => bookingTimePolicyFingerprint(policyA, () => badDigest));
      expect((err as BookingTimeRulesError).code).toBe('BOOKING_TIME_RULES_UNAVAILABLE');
    }
  });

  it('keeps src/lib/booking-time-rules.ts pure without server-only, crypto, firebase, or availability imports', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/lib/booking-time-rules.ts'), 'utf8');
    expect(source).not.toMatch(/server-only/);
    expect(source).not.toMatch(/node:crypto/);
    expect(source).not.toMatch(/firebase/);
    expect(source).not.toMatch(/availability/);
  });
});
