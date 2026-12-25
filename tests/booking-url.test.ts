import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCanonicalBookingUrl } from '@/lib/server/booking-url';
afterEach(() => vi.unstubAllEnvs());
describe('canonical printed booking URL', () => {
  it('rejects_missing_or_non_origin_config', () => {
    vi.stubEnv('NODE_ENV', 'production'); vi.stubEnv('SARIN_PUBLIC_BOOKING_ORIGIN', '');
    for (const origin of [undefined, 'http://sarinbotsaas.pages.dev', 'https://user:password@sarinbotsaas.pages.dev', 'https://sarinbotsaas.pages.dev:443', 'https://sarinbotsaas.pages.dev/b/other', 'https://sarinbotsaas.pages.dev?x=1', 'https://sarinbotsaas.pages.dev#x', 'https://127.0.0.1', 'https://localhost', 'https://demo.example.com', 'https://preview.sarinbotsaas.pages.dev', 'https://temporary.workers.dev']) expect(() => getCanonicalBookingUrl('barberia-norte', origin)).toThrow(expect.objectContaining({ status: 503, code: 'BOOKING_ORIGIN_UNAVAILABLE' }));
  });
  it('allows_only_demo_loopback and keeps the permanent slug path', () => {
    vi.stubEnv('NODE_ENV', 'development'); vi.stubEnv('FIREBASE_ADMIN_PROJECT_ID', 'demo-sarin-bot');
    expect(getCanonicalBookingUrl('barberia-norte', 'http://127.0.0.1:3040')).toBe('http://127.0.0.1:3040/b/barberia-norte');
    vi.stubEnv('FIREBASE_ADMIN_PROJECT_ID', 'sarinbotsaas');
    expect(() => getCanonicalBookingUrl('barberia-norte', 'http://127.0.0.1:3040')).toThrow();
    expect(() => getCanonicalBookingUrl('../other', 'https://sarinbotsaas.pages.dev')).toThrow();
  });
  it('does not depend on branding, browser origin or Host headers', () => {
    vi.stubEnv('NODE_ENV', 'production'); vi.stubEnv('SARIN_PUBLIC_BOOKING_ORIGIN', 'https://sarinbotsaas.pages.dev');
    expect(getCanonicalBookingUrl('barberia-norte')).toBe('https://sarinbotsaas.pages.dev/b/barberia-norte');
  });
  it('allows the independent AgendIA domain but not its previews or lookalikes', () => {
    expect(getCanonicalBookingUrl('barberia-norte', 'https://agendia-app.pages.dev')).toBe('https://agendia-app.pages.dev/b/barberia-norte');
    for (const origin of ['https://agendia.pages.dev', 'https://agendia-l75.pages.dev', 'https://preview.agendia-app.pages.dev', 'https://agendia-other.pages.dev', 'https://agendia-app.pages.dev:443']) {
      expect(() => getCanonicalBookingUrl('barberia-norte', origin)).toThrow();
    }
  });
});

it('pins the independent QR and booking URL to the dedicated Pages project', async () => {
  vi.stubEnv('AGENDIA_FIREBASE_PROJECT_ID', 'agendia-als');
  vi.resetModules();
  const booking = await import('@/lib/server/booking-url');
  expect(booking.AGENDIA_PUBLIC_ORIGIN).toEqual('https://agendia-als.pages.dev');
  expect(booking.getCanonicalBookingUrl('barberia-norte', booking.AGENDIA_PUBLIC_ORIGIN)).toBe('https://agendia-als.pages.dev/b/barberia-norte');
  for (const origin of ['https://agendia-app.pages.dev', 'https://sarinbotsaas.pages.dev', 'https://preview.agendia-als.pages.dev']) {
    expect(() => booking.getCanonicalBookingUrl('barberia-norte', origin)).toThrow();
  }
  vi.resetModules();
});
