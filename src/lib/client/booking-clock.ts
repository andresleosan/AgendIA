/** UI-only estimate. The API rechecks eligibility in the write transaction. */
export type BookingClock = Readonly<{ serverNow: number; receivedMono: number }>;

function monotonicTime() {
  const value = globalThis.performance?.now?.();
  return Number.isFinite(value) && value >= 0 ? value : null;
}

const validEpoch = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;

export function createBookingClock(serverNow: unknown): BookingClock | null {
  const receivedMono = monotonicTime();
  return validEpoch(serverNow) && receivedMono !== null ? { serverNow, receivedMono } : null;
}

export function bookingNow(clock: BookingClock | null): number | null {
  const currentMono = monotonicTime();
  if (!clock || currentMono === null || currentMono < clock.receivedMono) return null;
  const estimate = clock.serverNow + Math.floor(currentMono - clock.receivedMono);
  return validEpoch(estimate) ? estimate : null;
}
