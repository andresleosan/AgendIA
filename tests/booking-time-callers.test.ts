import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAvailableSlots } from '@/lib/sarin/availability';
import { emptyResourceSchedulePolicy, type ResourceSchedulePolicy } from '@/lib/resource-schedules';
import {
  BookingTimeRulesError,
  DEFAULT_BOOKING_TIME_POLICY,
  type BookingTimePolicy,
} from '@/lib/booking-time-rules';
import { appointmentRescheduleAvailabilitySchema } from '@/lib/appointment-reschedule';
import { ownerRescheduleAvailabilitySchema } from '@/lib/owner-rescheduling';
import {
  availabilitySchema,
  nextStructuredAvailabilitySchema,
  structuredAvailabilitySchema,
} from '@/lib/server/schemas';
import { waitlistJoinInputSchema } from '@/lib/server/waitlist';
import { ownerWaitlistOfferCommandSchema } from '@/lib/waitlist-offers';
import type { Appointment, DaySchedule, Tenant } from '@/types/firestore';

const baseNow = Date.parse('2030-01-01T15:00:00Z'); // 10:00 Colombia
const closed = (): DaySchedule => ({ isOpen: false, intervals: [] });
const open = (start = '09:00', end = '12:00'): DaySchedule => ({ isOpen: true, intervals: [{ start, end }] });

function makeTenant(): Tenant {
  const weeklySchedule = Object.fromEntries(
    Array.from({ length: 7 }, (_, day) => [day, day === 2 || day === 3 ? open('09:00', '17:00') : closed()]),
  );
  return {
    id: 'demo-s08-callers',
    resources: [
      { id: 'r1', name: 'Uno', active: true },
      { id: 'r-inactive', name: 'Inactivo', active: false },
    ],
    services: [
      {
        id: 'svc',
        name: 'Corte demo',
        durationMinutes: 30,
        bufferMinutes: 15,
        price: 25000,
        resourceIds: ['r1', 'r-inactive'],
      },
    ],
    weeklySchedule,
  } as unknown as Tenant;
}

const limitedPolicy: BookingTimePolicy = {
  version: 1,
  revision: 1,
  rules: {
    minAdvanceMinutes: 60,
    maxHorizonDays: 7,
    rescheduleCutoffMinutes: 1440,
    cancelCutoffMinutes: 120,
  },
};

function collectSrcFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSrcFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractCallSites(source: string): string[] {
  const calls: string[] = [];
  let cursor = 0;
  while (true) {
    const index = source.indexOf('getAvailableSlots(', cursor);
    if (index === -1) break;
    const prefix = source.slice(Math.max(0, index - 32), index);
    if (prefix.includes('function ') || prefix.includes('typeof ')) {
      cursor = index + 'getAvailableSlots('.length;
      continue;
    }
    let depth = 1;
    let i = index + 'getAvailableSlots('.length;
    while (i < source.length && depth > 0) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')') depth--;
      i++;
    }
    calls.push(source.slice(index, i));
    cursor = i;
  }
  return calls;
}

describe('getAvailableSlots S08 contract & static callers', () => {
  it('requires bookingTimePolicy and bookingTimeMode at compile time and runtime', () => {
    const tenant = makeTenant();
    const resourceSchedulePolicy = emptyResourceSchedulePolicy(tenant.id);

    // Compile-time enforcement check (never executed)
    const _typeCheck = () => {
      // @ts-expect-error bookingTimePolicy is required
      getAvailableSlots({
        tenant,
        resourceSchedulePolicy,
        bookingTimeMode: 'client_booking',
        dateKey: '2030-01-01',
        serviceId: 'svc',
        existingAppointments: [],
        now: baseNow,
      });
      // @ts-expect-error bookingTimeMode is required
      getAvailableSlots({
        tenant,
        resourceSchedulePolicy,
        bookingTimePolicy: DEFAULT_BOOKING_TIME_POLICY,
        dateKey: '2030-01-01',
        serviceId: 'svc',
        existingAppointments: [],
        now: baseNow,
      });
    };
    expect(typeof _typeCheck).toBe('function');

    // Runtime closed failure even on a closed weekday (Monday 2030-01-07)
    expect(() =>
      getAvailableSlots({
        tenant,
        resourceSchedulePolicy,
        dateKey: '2030-01-07',
        serviceId: 'svc',
        existingAppointments: [],
        now: baseNow,
      } as unknown as Parameters<typeof getAvailableSlots>[0]),
    ).toThrow(BookingTimeRulesError);

    expect(() =>
      getAvailableSlots({
        tenant,
        resourceSchedulePolicy,
        bookingTimePolicy: { ...limitedPolicy, rules: { ...limitedPolicy.rules, minAdvanceMinutes: 45 as never } },
        bookingTimeMode: 'client_booking',
        dateKey: '2030-01-07',
        serviceId: 'svc',
        existingAppointments: [],
        now: baseNow,
      }),
    ).toThrowError(expect.objectContaining({ code: 'BOOKING_TIME_RULES_UNAVAILABLE' }));

    expect(() =>
      getAvailableSlots({
        tenant,
        resourceSchedulePolicy,
        bookingTimePolicy: limitedPolicy,
        bookingTimeMode: 'client_booking',
        dateKey: '2030-01-07',
        serviceId: 'svc',
        existingAppointments: [],
        now: 0,
      }),
    ).toThrowError(expect.objectContaining({ code: 'BOOKING_TIME_RULES_UNAVAILABLE' }));
  });

  it('passes bookingTimePolicy and server-fixed bookingTimeMode at every src/ call site', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const foundByFile = new Map<string, string[]>();

    for (const file of collectSrcFiles(srcRoot)) {
      const content = readFileSync(file, 'utf8');
      const calls = extractCallSites(content);
      if (calls.length > 0) {
        const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
        foundByFile.set(rel, calls);
      }
    }

    const expectedCounts: Record<string, number> = {
      'src/lib/server/bookings.ts': 2,
      'src/lib/server/manual-appointment.ts': 1,
      'src/lib/server/structured-booking.ts': 2,
      'src/lib/server/booking-proposals.ts': 1,
      'src/lib/server/appointment-rescheduling.ts': 2,
      'src/lib/server/owner-rescheduling.ts': 3,
      'src/lib/server/waitlist.ts': 2,
      'src/lib/server/waitlist-offers.ts': 1,
    };

    expect(Object.fromEntries([...foundByFile.entries()].map(([k, v]) => [k, v.length]))).toEqual(expectedCounts);

    for (const [file, calls] of foundByFile.entries()) {
      for (const call of calls) {
        expect(call, `${file} missing bookingTimePolicy`).toMatch(/bookingTimePolicy/);
        expect(call, `${file} missing bookingTimeMode`).toMatch(/bookingTimeMode/);
        if (file === 'src/lib/server/owner-rescheduling.ts') {
          expect(call, `${file} must use owner_reschedule`).toMatch(/bookingTimeMode\s*:\s*'owner_reschedule'/);
        } else {
          expect(call, `${file} must use client_booking`).toMatch(/bookingTimeMode\s*:\s*'client_booking'/);
        }
      }
    }
  });

  it('rejects client-supplied bookingTimeMode or bookingTimePolicy in request schemas', () => {
    const baseCase = { bookingRequestId: 'demo-req-1234', subjectKind: 'self' as const };
    const samples: Array<{ parse: (v: unknown) => { success: boolean }; valid: Record<string, unknown> }> = [
      { parse: v => availabilitySchema.safeParse(v), valid: { dateKey: '2030-01-01', serviceId: 'svc' } },
      { parse: v => structuredAvailabilitySchema.safeParse(v), valid: { case: baseCase, dateKey: '2030-01-01', serviceId: 'svc' } },
      { parse: v => nextStructuredAvailabilitySchema.safeParse(v), valid: { case: baseCase, afterDateKey: '2030-01-01', serviceId: 'svc' } },
      {
        parse: v => appointmentRescheduleAvailabilitySchema.safeParse(v),
        valid: { appointmentId: 'apt-1', sourceRevision: 0, dateKey: '2030-01-01' },
      },
      {
        parse: v => ownerRescheduleAvailabilitySchema.safeParse(v),
        valid: { sourceRevision: 0, sourceFingerprint: 'a'.repeat(64), dateKey: '2030-01-01' },
      },
      {
        parse: v => waitlistJoinInputSchema.safeParse(v),
        valid: { requestId: 'demo-wait-1234', expectedRevision: 0, case: baseCase, serviceId: 'svc', dateKey: '2030-01-01' },
      },
      {
        parse: v => ownerWaitlistOfferCommandSchema.safeParse(v),
        valid: {
          requestId: 'demo-offer-1234',
          entryId: 'entry-1',
          expectedWaitlistRevision: 1,
          expectedHeadRevision: 0,
          selection: { resourceId: 'r1', startTimeStr: '09:00' },
        },
      },
    ];

    for (const sample of samples) {
      expect(sample.parse(sample.valid).success).toBe(true);
      expect(sample.parse({ ...sample.valid, bookingTimeMode: 'owner_reschedule' }).success).toBe(false);
      expect(sample.parse({ ...sample.valid, bookingTimePolicy: DEFAULT_BOOKING_TIME_POLICY }).success).toBe(false);
    }
  });

  it('enforces exact minAdvanceMinutes, horizon, out-of-window empty array, and S09 closures', () => {
    const tenant = makeTenant();
    const openAllWeek = Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, open('09:00', '17:00')]));
    tenant.weeklySchedule = openAllWeek as unknown as Tenant['weeklySchedule'];

    const closurePolicy: ResourceSchedulePolicy = {
      ...emptyResourceSchedulePolicy(tenant.id),
      revision: 1,
      updatedAt: baseNow,
      rules: {
        weekly: [],
        exceptions: [],
        closures: [
          {
            id: 'lunch',
            scope: 'business',
            fromDateKey: '2030-01-01',
            throughDateKey: '2030-01-01',
            interval: { start: '12:00', end: '13:00' },
            label: '',
          },
        ],
      },
    };

    // Exactly 60 min before 11:00 Colombia (16:00Z): 11:00 allowed, 1ms later excludes 11:00
    const exact = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'client_booking',
      dateKey: '2030-01-01',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow, // 10:00 Colombia
    });
    expect(exact).toHaveLength(1);
    expect(exact[0].resourceId).toBe('r1');
    expect(exact[0].slots[0]).toBe('11:00');
    expect(exact[0].slots).not.toContain('11:30'); // 11:30 + 30m + 15m buffer = 12:15 crosses 12:00-13:00 S09 closure
    expect(exact[0].slots).toContain('13:00');

    const oneMsLate = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'client_booking',
      dateKey: '2030-01-01',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow + 1,
    });
    expect(oneMsLate[0].slots).not.toContain('11:00');
    expect(oneMsLate[0].slots[0]).toBe('11:15');

    // Day 7 (2030-01-08) is fully included; Day 8 (2030-01-09) gives 0 slots without removing resource
    const day8 = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'client_booking',
      dateKey: '2030-01-08',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow,
    });
    expect(day8[0].slots.length).toBeGreaterThan(0);

    const day9 = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'client_booking',
      dateKey: '2030-01-09',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow,
    });
    expect(day9).toEqual([{ resourceId: 'r1', resourceName: 'Uno', slots: [] }]);

    // owner_reschedule ignores commercial minAdvance (60) and horizon (7d) while keeping start>now, S09 closure, and buffer/overlap
    const existingApt = {
      id: 'apt-1',
      tenantId: tenant.id,
      dateKey: '2030-01-01',
      resourceId: 'r1',
      serviceId: 'svc',
      startTimeStr: '10:15',
      endTimeStr: '10:45',
      startAt: Date.parse('2030-01-01T15:15:00Z'),
      endAt: Date.parse('2030-01-01T15:45:00Z'),
      reservedUntilAt: Date.parse('2030-01-01T16:00:00Z'),
      status: 'confirmed',
    } as Appointment;

    const ownerSameDay = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'owner_reschedule',
      dateKey: '2030-01-01',
      serviceId: 'svc',
      existingAppointments: [existingApt],
      now: baseNow, // 10:00 Colombia
    });
    expect(ownerSameDay[0].slots).not.toContain('10:00'); // start === now excluded
    expect(ownerSameDay[0].slots).not.toContain('10:15'); // conflict
    expect(ownerSameDay[0].slots).toContain('11:00'); // allowed after buffer
    expect(ownerSameDay[0].slots).not.toContain('11:30'); // S09 closure still applies

    const ownerDay20 = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'owner_reschedule',
      dateKey: '2030-01-21',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow,
    });
    expect(ownerDay20[0].slots.length).toBeGreaterThan(0);

    const ownerDay367 = getAvailableSlots({
      tenant,
      resourceSchedulePolicy: closurePolicy,
      bookingTimePolicy: limitedPolicy,
      bookingTimeMode: 'owner_reschedule',
      dateKey: '2031-01-03',
      serviceId: 'svc',
      existingAppointments: [],
      now: baseNow,
    });
    expect(ownerDay367).toEqual([{ resourceId: 'r1', resourceName: 'Uno', slots: [] }]);
  });
});
