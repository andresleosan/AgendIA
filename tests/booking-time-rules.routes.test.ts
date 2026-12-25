import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Business } from '@/types/firestore';
import type { Database } from '@/lib/storage/types';
import { GET, PUT } from '@/app/api/businesses/[id]/booking-time-rules/route';
import { GET as GET_SUMMARY } from '@/app/api/businesses/[id]/booking-time-rules/summary/route';
import { HttpError } from '@/lib/server/http';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { memoryFirestore } from './memoryFirestore';
import { acceptSyntheticConsent } from './consent-fixtures';

const routeNow = Date.parse('2030-01-01T15:00:00Z');
const state = vi.hoisted(() => ({
  db: null as unknown as Database,
  uid: 'demo-s08-owner' as string | null,
}));

vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => state.db }));
vi.mock('@/lib/server/auth', () => ({
  requireUser: async () => {
    if (!state.uid) throw new HttpError(401, 'Inicia sesión para continuar.');
    return { uid: state.uid };
  },
}));

const context = { params: Promise.resolve({ id: 'demo-s08-route' }) };
const rulesUrl = 'http://localhost/api/businesses/demo-s08-route/booking-time-rules';
const summaryUrl = 'http://localhost/api/businesses/demo-s08-route/booking-time-rules/summary';

const validCommand = {
  requestId: 'demo-s08-route-req-1',
  expectedRevision: 0,
  expectedBookingDataRevision: 0,
  rules: {
    minAdvanceMinutes: 60,
    maxHorizonDays: 7,
    rescheduleCutoffMinutes: 1440,
    cancelCutoffMinutes: 120,
  },
  reviewed: true as const,
};

async function seedRouteBusiness(configured = true) {
  const memory = memoryFirestore();
  state.db = memory.db as unknown as Database;
  const business: Business = {
    ...privateBusinessDraft({ uid: 'demo-s08-owner' }, routeNow - 86_400_000),
    id: 'demo-s08-route',
    name: 'Route Demo Biz',
    slug: configured ? 'demo-s08-route' : '',
    category: 'Servicios',
    phoneWhatsApp: '573001234567',
    subscription: { status: 'active', trialEndsAt: 0, currentPeriodEndsAt: routeNow + 86_400_000 },
    sarinConfig: { onboardingCompleted: configured, tone: '', customRules: '', intakeFields: [] },
    resources: [{ id: 'res-1', name: 'A', active: true }],
    services: [{ id: 'svc-1', name: 'S', durationMinutes: 30, bufferMinutes: 0, price: 0, resourceIds: ['res-1'] }],
    weeklySchedule: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, { isOpen: false, intervals: [] }])),
  };
  await state.db.collection('businesses').doc(business.id).set(business);
  if (configured) await state.db.collection('publicBusinesses').doc(business.slug).set(publicBusiness(business));
  await acceptSyntheticConsent(state.db, 'demo-s08-owner');
}

const put = (body: unknown = validCommand, target = rulesUrl, contentType = 'application/json') =>
  PUT(
    new Request(target, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    context,
  );

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(routeNow);
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
  state.uid = 'demo-s08-owner';
  await seedRouteBusiness(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('booking-time-rules HTTP routes', () => {
  it('owner GET/PUT require auth and current owner without superadmin bypass', async () => {
    state.uid = null;
    expect((await GET(new Request(rulesUrl), context)).status).toBe(401);
    expect((await put()).status).toBe(401);

    state.uid = 'demo-superadmin';
    const forbiddenGet = await GET(new Request(rulesUrl), context);
    expect(forbiddenGet.status).toBe(403);
    expect(forbiddenGet.headers.get('Cache-Control')).toBe('no-store');
    const forbiddenPut = await put();
    expect(forbiddenPut.status).toBe(403);
    expect(forbiddenPut.headers.get('Cache-Control')).toBe('no-store');
  });

  it('rejects strict query, ID, JSON, body limit (4096 bytes), and unreviewed writes with no-store', async () => {
    for (const q of ['?x=1', '?requestId=a', '?requestId=demo-req-1&requestId=demo-req-1']) {
      const res = await GET(new Request(rulesUrl + q), context);
      expect(res.status).toBe(400);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
    expect((await GET(new Request(rulesUrl), { params: Promise.resolve({ id: '__proto__' }) })).status).toBe(400);
    expect((await put(validCommand, rulesUrl + '?x=1')).status).toBe(400);
    expect((await put(validCommand, rulesUrl, 'text/plain')).status).toBe(415);
    expect((await put('{')).status).toBe(400);
    expect((await put({ ...validCommand, reviewed: false })).status).toBe(400);
    expect((await put({ ...validCommand, extra: 'nope' })).status).toBe(400);
    expect((await put(JSON.stringify({ ...validCommand, requestId: 'x'.repeat(4097) }))).status).toBe(413);
  });

  it('enforces write flag false on PUT without blocking GET, and returns no-store on success/replay/conflict', async () => {
    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'false');
    const getOff = await GET(new Request(rulesUrl), context);
    expect(getOff.status).toBe(200);
    expect(getOff.headers.get('Cache-Control')).toBe('no-store');
    expect((await getOff.json()).writesEnabled).toBe(false);

    const putOff = await put();
    expect(putOff.status).toBe(503);
    expect(putOff.headers.get('Cache-Control')).toBe('no-store');
    expect((await putOff.json()).code).toBe('BOOKING_TIME_RULES_WRITES_DISABLED');

    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
    const saved = await put();
    expect(saved.status).toBe(200);
    expect(saved.headers.get('Cache-Control')).toBe('no-store');
    expect(await saved.json()).toMatchObject({
      businessId: 'demo-s08-route',
      replayed: false,
      policy: { version: 1, revision: 1 },
    });

    const replay = await put();
    expect(replay.status).toBe(200);
    expect((await replay.json()).replayed).toBe(true);

    const conflict = await put({ ...validCommand, requestId: 'demo-s08-route-conflict' });
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('Cache-Control')).toBe('no-store');
  });

  it('summary GET requires authentication, rejects queries/bad IDs, and omits ownerUid/receipts/appointments', async () => {
    state.uid = null;
    const unauth = await GET_SUMMARY(new Request(summaryUrl), context);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('Cache-Control')).toBe('no-store');

    state.uid = 'demo-client-1';
    expect((await GET_SUMMARY(new Request(summaryUrl + '?x=1'), context)).status).toBe(400);
    expect((await GET_SUMMARY(new Request(summaryUrl), { params: Promise.resolve({ id: '__proto__' }) })).status).toBe(400);

    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'false');
    const ok = await GET_SUMMARY(new Request(summaryUrl), context);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');
    const body = await ok.json();
    expect(Object.keys(body).sort()).toEqual(['businessId', 'policy', 'policyFingerprint', 'serverNow']);
    expect(body).not.toHaveProperty('ownerUid');
    expect(body).not.toHaveProperty('operation');
    expect(body).not.toHaveProperty('appointments');

    await seedRouteBusiness(false);
    expect((await GET_SUMMARY(new Request(summaryUrl), context)).status).toBe(404);
  });
});
