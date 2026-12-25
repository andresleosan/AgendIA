import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/lib/storage/types';
import { HttpError } from '@/lib/server/http';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { isDataPath } from '../shared/data-protocol';
import { consentedFirestore } from './consent-fixtures';

const now = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY = Buffer.alloc(32, 5).toString('base64');
const NOTICE_VERSION = 'external_email_service_v1';

const state = vi.hoisted(() => ({
  db: undefined as unknown as Database,
  actorUid: 'demo-owner' as string | null,
  users: new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean; tokensValidAfterTime?: string }>(),
}));

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => state.db,
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = state.users.get(uid);
      if (!user) throw new Error('missing user');
      return { ...user };
    },
  }),
}));

vi.mock('@/lib/server/auth', () => ({
  requireUser: async (request: Request) => {
    if (!state.actorUid || request.headers.get('Authorization') !== 'Bearer synthetic') {
      throw new HttpError(401, 'Inicia sesión para continuar.');
    }
    const uid = state.actorUid;
    return {
      uid,
      email: uid === 'demo-owner' ? 'owner@Demo.Test' : 'client@Demo.Test',
      email_verified: true,
      auth_time: Math.floor((now - 60_000) / 1000),
    };
  },
}));

const business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner@demo.test' }, now - 86_400_000),
  id: 'demo-business',
  slug: 'demo-business',
  name: 'Negocio Demo',
  category: 'Belleza',
  phoneWhatsApp: '+573001112233',
  subscription: { status: 'active' as const, trialEndsAt: 0, currentPeriodEndsAt: now + 30 * 86_400_000 },
  sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] },
  resources: [{ id: 'demo-chair', name: 'Silla', active: true }],
  services: [{ id: 'demo-cut', name: 'Corte', durationMinutes: 30, bufferMinutes: 15, price: 25000, resourceIds: ['demo-chair'] }],
  weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] } },
};

const ctx = { params: Promise.resolve({ id: business.id }) };
const settingsUrl = `http://localhost/api/businesses/${business.id}/external-reminders/settings`;
const prefUrl = `http://localhost/api/businesses/${business.id}/external-reminders/preference`;

async function routes() {
  const settingsPath = '../src/app/api/businesses/[id]/external-reminders/settings/route.ts';
  const prefPath = '../src/app/api/businesses/[id]/external-reminders/preference/route.ts';
  const [settingsMod, prefMod] = await Promise.all([
    import(settingsPath).catch(() => null),
    import(prefPath).catch(() => null),
  ]);
  expect(settingsMod, 'settings route must exist').not.toBeNull();
  expect(prefMod, 'preference route must exist').not.toBeNull();
  return {
    settingsGet: settingsMod!.GET as (req: Request, context: typeof ctx) => Promise<Response>,
    settingsPatch: settingsMod!.PATCH as (req: Request, context: typeof ctx) => Promise<Response>,
    prefGet: prefMod!.GET as (req: Request, context: typeof ctx) => Promise<Response>,
    prefPut: prefMod!.PUT as (req: Request, context: typeof ctx) => Promise<Response>,
  };
}

function makeReq(url: string, method: string, body?: unknown, options: { auth?: boolean; contentType?: string } = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(options.auth === false ? {} : { Authorization: 'Bearer synthetic' }),
      ...(body !== undefined ? { 'Content-Type': options.contentType ?? 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.unstubAllEnvs();
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);

  state.actorUid = 'demo-owner';
  state.users.set('demo-owner', { uid: 'demo-owner', email: 'owner@Demo.Test', emailVerified: true, disabled: false });
  state.users.set('demo-client', { uid: 'demo-client', email: 'client@Demo.Test', emailVerified: true, disabled: false });

  state.db = consentedFirestore({
    [`businesses/${business.id}`]: business as unknown as Record<string, unknown>,
    [`publicBusinesses/${business.slug}`]: publicBusiness(business) as unknown as Record<string, unknown>,
    [`serverSettings/${bookingDataPolicyKey(business.id)}`]: {
      version: 1,
      businessId: business.id,
      revision: 1,
      dataMode: 'general',
      representedMinorsEnabled: false,
      reason: 'demo',
      updatedAt: now - 1000,
      updatedBy: 'demo-admin',
    },
  }, ['demo-owner', 'demo-client']).db;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('external appointment reminder routes and protocol', () => {
  it('authenticates every handler and rejects non-owners on settings routes', async () => {
    const r = await routes();
    const validCmd = { requestId: 'demo-route-auth', expectedRevision: 0, enabled: true, noticeVersion: NOTICE_VERSION, reviewed: true };

    for (const res of [
      await r.settingsGet(makeReq(settingsUrl, 'GET', undefined, { auth: false }), ctx),
      await r.settingsPatch(makeReq(settingsUrl, 'PATCH', validCmd, { auth: false }), ctx),
      await r.prefGet(makeReq(prefUrl, 'GET', undefined, { auth: false }), ctx),
      await r.prefPut(makeReq(prefUrl, 'PUT', validCmd, { auth: false }), ctx),
    ]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }

    state.actorUid = 'demo-client';
    expect((await r.settingsGet(makeReq(settingsUrl, 'GET'), ctx)).status).toBe(403);
    expect((await r.settingsPatch(makeReq(settingsUrl, 'PATCH', validCmd), ctx)).status).toBe(403);
  });

  it('enforces strict query params, 4096-byte JSON bounds, and rejects caller-supplied uid/email', async () => {
    const r = await routes();
    const validCmd = { requestId: 'demo-route-strict', expectedRevision: 0, enabled: true, noticeVersion: NOTICE_VERSION, reviewed: true };

    for (const badQuery of ['?x=1', '?requestId=short', '?requestId=demo-valid-1&requestId=demo-valid-1']) {
      expect((await r.settingsGet(makeReq(settingsUrl + badQuery, 'GET'), ctx)).status).toBe(400);
      expect((await r.prefGet(makeReq(prefUrl + badQuery, 'GET'), ctx)).status).toBe(400);
    }

    expect((await r.settingsPatch(makeReq(settingsUrl + '?x=1', 'PATCH', validCmd), ctx)).status).toBe(400);
    expect((await r.prefPut(makeReq(prefUrl + '?x=1', 'PUT', validCmd), ctx)).status).toBe(400);

    expect((await r.settingsPatch(makeReq(settingsUrl, 'PATCH', validCmd, { contentType: 'text/plain' }), ctx)).status).toBe(415);
    expect((await r.prefPut(makeReq(prefUrl, 'PUT', '{broken'), ctx)).status).toBe(400);
    expect((await r.settingsPatch(makeReq(settingsUrl, 'PATCH', { ...validCmd, extra: 'x'.repeat(4100) }), ctx)).status).toBe(413);
    expect((await r.prefPut(makeReq(prefUrl, 'PUT', { ...validCmd, extra: 'x'.repeat(4100) }), ctx)).status).toBe(413);

    for (const forbiddenBody of [
      { ...validCmd, uid: 'demo-other' },
      { ...validCmd, ownerUid: 'demo-other' },
      { ...validCmd, email: 'attacker@demo.test' },
      { ...validCmd, channel: 'sms' },
    ]) {
      expect((await r.settingsPatch(makeReq(settingsUrl, 'PATCH', forbiddenBody), ctx)).status).toBe(400);
      expect((await r.prefPut(makeReq(prefUrl, 'PUT', forbiddenBody), ctx)).status).toBe(400);
    }
  });

  it('serves private no-store DTOs, supports receipt recovery on GET, and sanitizes internal errors', async () => {
    const r = await routes();
    const ownerRes = await r.settingsPatch(makeReq(settingsUrl, 'PATCH', {
      requestId: 'demo-owner-wire-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }), ctx);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get('Cache-Control')).toBe('no-store');

    state.actorUid = 'demo-client';
    const prefRes = await r.prefPut(makeReq(prefUrl, 'PUT', {
      requestId: 'demo-client-wire-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }), ctx);
    expect(prefRes.status).toBe(200);
    expect(prefRes.headers.get('Cache-Control')).toBe('no-store');
    const prefJson = await prefRes.json();
    expect(prefJson).toMatchObject({
      replayed: false,
      applied: { requestId: 'demo-client-wire-1', revision: 1 },
      current: { enabled: true, revision: 1, status: 'active' },
    });
    expect(JSON.stringify(prefJson)).not.toMatch(/client@demo\.test|owner@demo\.test|anchors|emailFingerprint/i);

    const receiptRes = await r.prefGet(makeReq(prefUrl + '?requestId=demo-client-wire-1', 'GET'), ctx);
    expect(receiptRes.status).toBe(200);
    expect(receiptRes.headers.get('Cache-Control')).toBe('no-store');
    expect((await receiptRes.json()).applied).toEqual(prefJson.applied);

    // Unexpected Auth failure returns sanitized 503 without leaking secrets
    state.users.delete('demo-client');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', 'invalid-short-key');
    const errRes = await r.prefGet(makeReq(prefUrl, 'GET'), ctx);
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get('Cache-Control')).toBe('no-store');
    const errText = await errRes.text();
    expect(errText).not.toContain('invalid-short-key');
    expect(errText).not.toContain('missing user');
  });

  it('admits only the two new private roots and two business children in data-protocol', () => {
    expect(isDataPath('externalReminderJobs/job_1', true)).toBe(true);
    expect(isDataPath('externalReminderControl/receipt_1', true)).toBe(true);
    expect(isDataPath('businesses/demo-business/externalReminderSettings/current', true)).toBe(true);
    expect(isDataPath('businesses/demo-business/externalReminderPreferences/pref_1', true)).toBe(true);

    expect(isDataPath('externalReminderPublic/item_1', true)).toBe(false);
    expect(isDataPath('businesses/demo-business/externalReminderHistory/item_1', true)).toBe(false);
    expect(isDataPath('businesses/demo-business/appointments/appt_1', true)).toBe(true);
    expect(isDataPath('businesses/demo-business/reminderPreferences/pref_1', true)).toBe(true);
  });
});
