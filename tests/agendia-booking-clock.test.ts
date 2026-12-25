import { afterEach, expect, it, vi } from 'vitest';
import { createBookingClock, bookingNow } from '@/lib/client/booking-clock';
import { bookingTimePolicyCommandCanonicalString, DEFAULT_BOOKING_TIME_RULES } from '@/lib/booking-time-rules';
import { bookingTimePolicyCommandCanonicalString as checkedCommand } from '@/lib/server/booking-time-rules';

afterEach(() => { vi.restoreAllMocks(); });

it('uses elapsed monotonic time since reception and rejects impossible readings', () => {
  const mono = vi.spyOn(performance, 'now').mockReturnValue(11.5);
  const serverNow = Date.UTC(2026, 9, 30, 23);
  const clock = createBookingClock(serverNow);
  vi.spyOn(Date, 'now').mockReturnValue(1);
  mono.mockReturnValue(111.75);
  expect(bookingNow(clock)).toBe(serverNow + 100);
  mono.mockReturnValue(8);
  expect(bookingNow(clock)).toBeNull();
  mono.mockReturnValue(NaN);
  expect(createBookingClock(serverNow)).toBeNull();
  expect(bookingNow(clock)).toBeNull();
});

it('never supplies a local replacement for a missing or malformed server time', () => {
  expect(bookingNow(null)).toBeNull();
  for (const value of [undefined, null, '123', 0, 1.1, -1, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    expect(createBookingClock(value)).toBeNull();
  }
});

it('uses the same canonical order in the browser and the authorized server write', () => {
  const command = { reviewed: true as const, rules: DEFAULT_BOOKING_TIME_RULES, expectedRevision: 2,
    requestId: 'demo-policy-111', expectedBookingDataRevision: 3 };
  expect(bookingTimePolicyCommandCanonicalString(command)).toBe(checkedCommand(command));
  expect(() => checkedCommand({ ...command, extra: 1 } as typeof command)).toThrow();
});
