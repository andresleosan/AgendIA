import { act, createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBookingTimeSummary } from '@/hooks/useBookingTimeSummary';
import { apiFetch } from '@/lib/client/api';
import { DEFAULT_BOOKING_TIME_POLICY } from '@/lib/booking-time-rules';

vi.mock('@/lib/client/api', () => ({ apiFetch: vi.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const data = { businessId: 'demo-business', serverNow: 1894000000000, policy: DEFAULT_BOOKING_TIME_POLICY, policyFingerprint: 'a'.repeat(64) };
let renderer: ReactTestRenderer | undefined, latest: ReturnType<typeof useBookingTimeSummary>;
function Probe({ uid, businessId }: { uid: string; businessId: string }) {
  latest = useBookingTimeSummary(uid, businessId);
  return null;
}
const mount = async (uid = 'demo-client', businessId = data.businessId) => {
  const node = createElement(Probe, { uid, businessId });
  await act(async () => { if (renderer) renderer.update(node); else renderer = create(node); });
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.mocked(apiFetch).mockReset();
  vi.useRealTimers();
});

it('loads an authenticated, read-only summary once and anchors it to server time', async () => {
  vi.mocked(apiFetch).mockResolvedValue(data);
  await mount();
  await mount();
  expect(apiFetch).toHaveBeenCalledOnce();
  expect(apiFetch).toHaveBeenCalledWith('/api/businesses/demo-business/booking-time-rules/summary', expect.objectContaining({ method: 'GET', cache: 'no-store' }), 'demo-client', expect.any(Function));
  expect(latest.summary).toMatchObject({ policy: data.policy, clock: { serverNow: data.serverNow } });
});
it.each([['demo-other', data.businessId], ['demo-client', 'demo-shop']])('discards late responses when identity changes to %s / %s', async (uid, businessId) => {
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(apiFetch).mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...data, businessId, serverNow: data.serverNow + 5000 });
  await mount();
  const init = vi.mocked(apiFetch).mock.calls[0][1]!;
  await mount(uid, businessId);
  expect(init.signal?.aborted).toBe(true);
  await act(async () => { pending.resolve(data); });
  expect(latest.summary?.clock.serverNow).toBe(data.serverNow + 5000);
});
it('stops waiting for token or body at ten seconds without allowing late data', async () => {
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(apiFetch).mockReturnValueOnce(pending.promise);
  await mount();
  await act(async () => { vi.advanceTimersByTime(10000); });
  expect(latest.loading).toBe(false);
  expect(latest.error).toBeTruthy();
  expect(vi.mocked(apiFetch).mock.calls[0][1]!.signal?.aborted).toBe(true);
  await act(async () => { pending.resolve(data); });
  expect(latest.summary).toBeNull();
});
it.each([{ serverNow: null }, { businessId: 'demo-other' }, { policy: {} }])('rejects an unverified summary envelope %o', async patch => {
  vi.mocked(apiFetch).mockResolvedValue({ ...data, ...patch });
  await mount();
  expect(latest.error).toBeTruthy();
  expect(latest.summary).toBeNull();
});
