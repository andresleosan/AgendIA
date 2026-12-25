import { createHash, createHmac, hkdfSync } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Business } from '@/types/firestore';
import type { Database } from '@/lib/storage/types';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { createAppointment } from '@/lib/server/bookings';
import { saveReminderPreference } from '@/lib/server/appointment-reminders';
import { readConsent, updateConsent } from '@/lib/server/consent';
import { consentedFirestore } from './consent-fixtures';

const externalReminderNow = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
const CONTENT_KEY_V2 = Buffer.alloc(32, 9).toString('base64');
const NOTICE_VERSION = 'external_email_service_v1';

type FakeAuthUser = {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  tokensValidAfterTime?: string;
};

const authState = vi.hoisted(() => ({
  users: new Map<string, FakeAuthUser>(),
  errorForUid: new Map<string, Error & { code?: string }>(),
  onGetUser: null as ((uid: string, callCount: number) => void) | null,
  calls: new Map<string, number>(),
}));

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => {
    throw new Error('Default DB must not be used in unit tests');
  },
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const nextCall = (authState.calls.get(uid) ?? 0) + 1;
      authState.calls.set(uid, nextCall);
      authState.onGetUser?.(uid, nextCall);
      const err = authState.errorForUid.get(uid);
      if (err) throw err;
      const user = authState.users.get(uid);
      if (!user) {
        const missing = new Error('User not found') as Error & { code?: string };
        missing.code = 'auth/user-not-found';
        throw missing;
      }
      return { ...user };
    },
  }),
}));

const demoBusiness: Business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner-stale@example.test' }, externalReminderNow - 86_400_000),
  id: 'demo-general',
  slug: 'demo-general',
  name: 'Salon Demo',
  category: 'Estetica',
  phoneWhatsApp: '+573001112233',
  subscription: {
    status: 'active',
    trialEndsAt: 0,
    currentPeriodEndsAt: externalReminderNow + 30 * 86_400_000,
  },
  sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] },
  resources: [{ id: 'demo-chair', name: 'Silla Demo', active: true }],
  services: [{ id: 'demo-cut', name: 'Corte Demo', durationMinutes: 30, bufferMinutes: 15, price: 30000, resourceIds: ['demo-chair'] }],
  weeklySchedule: {
    0: { isOpen: false, intervals: [] },
    1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    2: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    3: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    4: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    5: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    6: { isOpen: false, intervals: [] },
  },
};

const otherBusiness: Business = {
  ...demoBusiness,
  id: 'demo-other-tenant',
  slug: 'demo-other-tenant',
  ownerUid: 'demo-other-owner',
};

function makeActor(uid: string, overrides: Partial<DecodedIdToken> = {}): DecodedIdToken {
  return {
    uid,
    aud: 'demo-project',
    auth_time: Math.floor((externalReminderNow - 60_000) / 1000),
    exp: Math.floor((externalReminderNow + 3_600_000) / 1000),
    iat: Math.floor((externalReminderNow - 60_000) / 1000),
    iss: 'https://securetoken.google.com/demo-project',
    sub: uid,
    firebase: { identities: {}, sign_in_provider: 'password' },
    email: uid === 'demo-owner' ? 'owner@Demo.Test' : uid === 'demo-new-owner' ? 'new-owner@Demo.Test' : 'Client.One+tag@Demo.Test',
    email_verified: true,
    ...overrides,
  } as DecodedIdToken;
}

function generalPolicy(businessId = demoBusiness.id, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    businessId,
    revision: 1,
    dataMode: 'general',
    representedMinorsEnabled: false,
    reason: 'general_booking',
    updatedAt: externalReminderNow - 1000,
    updatedBy: 'demo-admin',
    ...overrides,
  };
}

function setupScenario(options: {
  extra?: Record<string, Record<string, unknown>>;
  omitPolicy?: boolean;
  policyOverrides?: Record<string, unknown>;
  consentActors?: string[];
} = {}) {
  const base: Record<string, Record<string, unknown>> = {
    [`businesses/${demoBusiness.id}`]: demoBusiness as unknown as Record<string, unknown>,
    [`publicBusinesses/${demoBusiness.slug}`]: publicBusiness(demoBusiness) as unknown as Record<string, unknown>,
    [`businesses/${otherBusiness.id}`]: otherBusiness as unknown as Record<string, unknown>,
    ...(options.omitPolicy ? {} : {
      [`serverSettings/${bookingDataPolicyKey(demoBusiness.id)}`]: generalPolicy(demoBusiness.id, options.policyOverrides),
    }),
    'users/demo-client': {
      uid: 'demo-client',
      email: 'fallback-profile@example.test',
      createdAt: externalReminderNow - 86_400_000,
    },
    ...(options.extra ?? {}),
  };
  return consentedFirestore(base, options.consentActors ?? ['demo-owner', 'demo-new-owner', 'demo-client', 'demo-other-client']);
}

async function loadModules() {
  const sharedPath = '../shared/external-appointment-reminders.ts';
  const serverPath = '../src/lib/server/external-reminder-preferences.ts';
  const [shared, server] = await Promise.all([
    import(sharedPath).catch(() => null),
    import(serverPath).catch(() => null),
  ]);
  expect(shared, 'shared/external-appointment-reminders.ts must exist').not.toBeNull();
  expect(server, 'src/lib/server/external-reminder-preferences.ts must exist').not.toBeNull();
  return {
    shared: shared as typeof import('../shared/external-appointment-reminders'),
    server: server as typeof import('@/lib/server/external-reminder-preferences'),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(externalReminderNow);
  vi.unstubAllEnvs();
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY_V1);

  authState.users.clear();
  authState.errorForUid.clear();
  authState.calls.clear();
  authState.onGetUser = null;

  authState.users.set('demo-owner', {
    uid: 'demo-owner',
    email: 'owner@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
  authState.users.set('demo-new-owner', {
    uid: 'demo-new-owner',
    email: 'new-owner@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
  authState.users.set('demo-client', {
    uid: 'demo-client',
    email: 'Client.One+tag@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
  authState.users.set('demo-other-client', {
    uid: 'demo-other-client',
    email: 'other-client@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('external appointment reminder preferences and private receipts', () => {
  it('starts disabled at revision 0 with zero writes on GET', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    const before = structuredClone([...rows]);

    const settings = await server.readOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, undefined, db);
    const pref = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);

    expect(settings).toMatchObject({
      applied: null,
      replayed: false,
      current: { businessId: demoBusiness.id, enabled: false, revision: 0, status: 'disabled', canEnable: true },
    });
    expect(pref).toMatchObject({
      applied: null,
      replayed: false,
      current: {
        businessId: demoBusiness.id,
        enabled: false,
        revision: 0,
        status: 'disabled',
        channel: 'email',
        purpose: 'appointment_reminder',
        offsetMinutes: 1440,
        ownerOfferEnabled: false,
        canEnable: false,
      },
    });
    expect([...rows]).toEqual(before);
  });

  it('ownerCannotSubscribeClient', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    const owner = makeActor('demo-owner');
    const client = makeActor('demo-client');

    const saved = await server.saveOwnerExternalReminderSettings(owner, demoBusiness.id, {
      requestId: 'demo-owner-enable-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    expect(saved.replayed).toBe(false);
    expect(saved.applied).toMatchObject({ requestId: 'demo-owner-enable-1', revision: 1 });
    expect(saved.current).toMatchObject({ enabled: true, revision: 1, status: 'active' });

    const prefDocs = [...rows.keys()].filter(path => path.includes('/externalReminderPreferences/'));
    expect(prefDocs).toHaveLength(0);

    const clientPref = await server.readExternalReminderPreference(client, demoBusiness.id, undefined, db);
    expect(clientPref.current).toMatchObject({
      enabled: false,
      revision: 0,
      status: 'disabled',
      ownerOfferEnabled: true,
      canEnable: true,
    });
  });

  it('inAppEnabledDoesNotEnableEmail', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    const owner = makeActor('demo-owner');
    const client = makeActor('demo-client');

    await server.saveOwnerExternalReminderSettings(owner, demoBusiness.id, {
      requestId: 'demo-owner-offer-inapp',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    await saveReminderPreference({ uid: 'demo-client' }, demoBusiness.id, { enabled: true, expectedRevision: 0 }, db);

    const externalPref = await server.readExternalReminderPreference(client, demoBusiness.id, undefined, db);
    expect(externalPref.current).toMatchObject({ enabled: false, revision: 0, status: 'disabled' });
    expect([...rows.keys()].filter(path => path.includes('/externalReminderPreferences/'))).toHaveLength(0);
  });

  it('bookingDoesNotSubscribe', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-offer-book',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    await createAppointment({ uid: 'demo-client', email: 'Client.One+tag@Demo.Test', name: 'Demo Client' }, demoBusiness.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '+573001234567',
      intakeAnswers: {},
    }, 'demo-book-appt-1', db);

    const externalPref = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(externalPref.current).toMatchObject({ enabled: false, revision: 0, status: 'disabled' });
    expect([...rows.keys()].filter(path => path.includes('/externalReminderPreferences/'))).toHaveLength(0);
  });

  it('verifiedEmailMustComeFromCurrentAuth', async () => {
    const { shared, server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-offer-auth',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    // Unverified in Firebase Auth even though users/{uid}.email exists
    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One+tag@Demo.Test',
      emailVerified: false,
      disabled: false,
    });
    await expect(server.saveExternalReminderPreference(makeActor('demo-client', { email_verified: false }), demoBusiness.id, {
      requestId: 'demo-client-unverified',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 428 });

    // Verified email preserves localpart case/dots/+alias and lowercases domain only
    expect(shared.canonicalizeVerifiedEmail('Client.One+tag@Demo.Test')).toBe('Client.One+tag@demo.test');
    expect(shared.canonicalizeVerifiedEmail('Client.One+tag@Demo.Test')).not.toBe('clientone@demo.test');

    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One+tag@Demo.Test',
      emailVerified: true,
      disabled: false,
    });
    const enabled = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-verified',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    expect(enabled.current.enabled).toBe(true);
    expect(enabled.current.maskedEmail).toMatch(/@demo\.test$/);
    expect(enabled.current.maskedEmail).not.toContain('Client.One+tag');
  });

  it('tokenEmailMismatchFails', async () => {
    const { server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-offer-mismatch',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    for (const badToken of [
      makeActor('demo-client', { email: 'client.one+tag@Demo.Test' }), // localpart case differs
      makeActor('demo-client', { email: 'ClientOne+tag@Demo.Test' }), // dot alias differs
      makeActor('demo-client', { email: 'Client.One@Demo.Test' }), // +alias differs
      makeActor('demo-client', { email_verified: false }),
    ]) {
      await expect(server.saveExternalReminderPreference(badToken, demoBusiness.id, {
        requestId: 'demo-client-mismatch-' + Math.random().toString(16).slice(2, 10),
        expectedRevision: 0,
        enabled: true,
        noticeVersion: NOTICE_VERSION,
        reviewed: true,
      }, db)).rejects.toMatchObject({ status: 401 });
    }
  });

  it('changedCutoffSuspends and rejects stale token or pre-commit cutoff drift', async () => {
    const { server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-offer-cutoff',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    // Pre-commit drift between Auth observation #1 and Auth observation #2 writes nothing
    authState.onGetUser = (uid, count) => {
      if (uid === 'demo-client' && count === 2) {
        authState.users.set('demo-client', {
          ...authState.users.get('demo-client')!,
          tokensValidAfterTime: new Date(externalReminderNow - 10_000).toUTCString(),
        });
      }
    };
    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-cutoff-race',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 401 });

    // Clean enable
    authState.onGetUser = null;
    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One+tag@Demo.Test',
      emailVerified: true,
      disabled: false,
      tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
    });
    await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-cutoff-ok',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    // Cutoff advances -> stale token rejected (401); fresh token sees suspended preference
    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One+tag@Demo.Test',
      emailVerified: true,
      disabled: false,
      tokensValidAfterTime: new Date(externalReminderNow + 1000).toUTCString(),
    });
    await expect(server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db)).rejects.toMatchObject({ status: 401 });

    const freshActor = makeActor('demo-client', { auth_time: Math.floor((externalReminderNow + 2000) / 1000) });
    vi.setSystemTime(externalReminderNow + 3000);
    const afterCutoff = await server.readExternalReminderPreference(freshActor, demoBusiness.id, undefined, db);
    expect(afterCutoff.current).toMatchObject({
      enabled: true,
      status: 'suspended',
      suspendReason: 'auth_cutoff_changed',
    });
  });

  it('terminalNewlineUidOrEmailFails', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    const before = structuredClone([...rows]);

    await expect(server.readExternalReminderPreference(makeActor('demo-client\n'), demoBusiness.id, undefined, db)).rejects.toMatchObject({ status: 400 });

    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One@Demo.Test\n',
      emailVerified: true,
      disabled: false,
    });
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-newline-check',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    await expect(server.saveExternalReminderPreference(makeActor('demo-client', { email: 'Client.One@Demo.Test\n' }), demoBusiness.id, {
      requestId: 'demo-client-newline-email',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 428 });

    expect([...rows.keys()].filter(path => path.includes('/externalReminderPreferences/'))).toHaveLength(0);
    expect(rows.has(`businesses/${demoBusiness.id}/externalReminderSettings/current`)).toBe(true);
    void before;
  });

  it('disabledUserAndAuthFailureCloseOptIn', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-auth-fail',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    authState.users.set('demo-client', {
      uid: 'demo-client',
      email: 'Client.One+tag@Demo.Test',
      emailVerified: true,
      disabled: true,
    });
    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-disabled-user',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 401 });

    authState.errorForUid.set('demo-client', new Error('Firebase Auth unavailable'));
    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-auth-503',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 503 });

    expect([...rows.keys()].filter(path => path.includes('/externalReminderPreferences/'))).toHaveLength(0);
  });

  it('oldNoticeOrChangedAnchorNeedsReview', async () => {
    const { server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-notice-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-old-notice',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: 'external_email_service_v0',
      reviewed: true,
    }, db)).rejects.toMatchObject({ status: 428 });

    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-unreviewed',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: false,
    }, db)).rejects.toMatchObject({ status: 428 });

    await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-enable-ok',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    // Revoke and re-accept business_client consent -> stored anchor is stale -> suspended
    const current = await readConsent('demo-client', 'business_client', demoBusiness, db);
    await updateConsent({ uid: 'demo-client' }, {
      scope: 'business_client',
      businessId: demoBusiness.id,
      action: 'revoke',
      expectedRevision: current.revision,
      requestId: 'demo-revoke-client-consent',
    }, db);
    const { acceptSyntheticConsent } = await import('./consent-fixtures');
    await acceptSyntheticConsent(db, 'demo-client', demoBusiness);

    const suspended = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(suspended.current).toMatchObject({ enabled: true, status: 'suspended', suspendReason: 'consent_changed' });

    const reEnabled = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-reconfirm',
      expectedRevision: 1,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    expect(reEnabled.current).toMatchObject({ enabled: true, revision: 2, status: 'active' });
  });

  it('noEmailStoredInPreferenceOrReceipt and uses HKDF contact subkey', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-hmac-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    const saved = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-hmac-1',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    const expectedSubkey = Buffer.from(hkdfSync('sha256', Buffer.from(CONTENT_KEY_V1, 'base64'), Buffer.alloc(0), Buffer.from('external-email-contact-v1', 'utf8'), 32));
    const expectedHmac = createHmac('sha256', expectedSubkey).update('Client.One+tag@demo.test').digest('hex');
    const plainSha = createHash('sha256').update('Client.One+tag@demo.test').digest('hex');
    expect(expectedHmac).not.toBe(plainSha);

    const prefEntries = [...rows.entries()].filter(([path]) => path.includes('/externalReminderPreferences/'));
    const controlEntries = [...rows.entries()].filter(([path]) => path.startsWith('externalReminderControl/'));
    const settingsEntries = [...rows.entries()].filter(([path]) => path.includes('/externalReminderSettings/'));
    expect(prefEntries).toHaveLength(1);
    expect(controlEntries).toHaveLength(2);
    expect(prefEntries[0][1].data.emailFingerprint).toBe(expectedHmac);

    const serializedStorage = JSON.stringify([...prefEntries, ...controlEntries, ...settingsEntries]);
    const serializedDto = JSON.stringify(saved);
    for (const forbidden of ['Client.One+tag', 'owner@Demo.Test', CONTENT_KEY_V1, 'receiptId']) {
      expect(serializedDto).not.toContain(forbidden);
    }
    expect(serializedStorage).not.toMatch(/Client\.One\+tag|owner@Demo\.Test|demo\.test/i);

    // Key rotation invalidates old fingerprint anchor without breaking unsubscribe
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY_V2);
    const rotated = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(rotated.current).toMatchObject({ enabled: true, status: 'suspended', suspendReason: 'email_changed', canDisable: true });

    // Missing content key also suspends without breaking unsubscribe
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', '');
    const missingKey = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(missingKey.current).toMatchObject({ enabled: true, status: 'suspended', suspendReason: 'key_changed', canDisable: true });
  });

  it('ownerTransferRequiresNewEnable', async () => {
    const { server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-transfer-enable',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-before-transfer',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    await db.collection('businesses').doc(demoBusiness.id).set({ ...demoBusiness, ownerUid: 'demo-new-owner' });

    await expect(server.readOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, undefined, db)).rejects.toMatchObject({ status: 403 });
    const newOwnerSettings = await server.readOwnerExternalReminderSettings(makeActor('demo-new-owner'), demoBusiness.id, undefined, db);
    expect(newOwnerSettings.current).toMatchObject({ enabled: true, status: 'suspended', suspendReason: 'owner_changed' });

    const clientAfterTransfer = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(clientAfterTransfer.current).toMatchObject({
      enabled: true,
      status: 'suspended',
      suspendReason: 'owner_changed',
      ownerOfferEnabled: false,
    });

    const newOwnerSaved = await server.saveOwnerExternalReminderSettings(makeActor('demo-new-owner'), demoBusiness.id, {
      requestId: 'demo-new-owner-reenable',
      expectedRevision: 1,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    expect(newOwnerSaved.current).toMatchObject({ enabled: true, revision: 2, status: 'active' });
  });

  it('clientCanDisableWithoutRenewedConsentOrActivePlan', async () => {
    const { server } = await loadModules();
    const { db, rows } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-before-expire',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-before-revoke',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    // Revoke consents, expire subscription, turn off infraReady and remove content key
    for (const scope of ['business_client', 'account'] as const) {
      const current = await readConsent('demo-client', scope, scope === 'business_client' ? demoBusiness : undefined, db);
      await updateConsent({ uid: 'demo-client' }, {
        scope,
        ...(scope === 'business_client' ? { businessId: demoBusiness.id } : {}),
        action: 'revoke',
        expectedRevision: current.revision,
        requestId: `demo-revoke-all-${scope}`,
      }, db);
    }
    await db.collection('businesses').doc(demoBusiness.id).set({
      ...demoBusiness,
      subscription: { status: 'past_due', trialEndsAt: 0, currentPeriodEndsAt: externalReminderNow - 1000 },
    });
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', '');

    const beforeDisable = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, db);
    expect(beforeDisable.current).toMatchObject({ enabled: true, canDisable: true, canEnable: false });

    const disabled = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-disable-anyway',
      expectedRevision: 1,
      enabled: false,
      noticeVersion: NOTICE_VERSION,
      reviewed: false,
    }, db);
    expect(disabled.current).toMatchObject({ enabled: false, revision: 2, status: 'disabled' });

    const storedPref = [...rows.entries()].find(([path]) => path.includes('/externalReminderPreferences/'))![1].data;
    expect(storedPref).toMatchObject({
      enabled: false,
      revision: 2,
      emailFingerprint: null,
      authCutoff: null,
      anchors: null,
      noticeVersion: null,
      acceptedAt: null,
    });

    // Owner can also disable without active plan or consent
    const ownerDisabled = await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-disable-expired',
      expectedRevision: 1,
      enabled: false,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    expect(ownerDisabled.current).toMatchObject({ enabled: false, revision: 2, status: 'disabled' });
  });

  it('rejects absent/health/minors policy and fails closed on corrupt records or config', async () => {
    const { server } = await loadModules();

    // Absent policy (policy: null, configured: false)
    const noPolicy = setupScenario({ omitPolicy: true }).db;
    await expect(server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-no-policy',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, noPolicy)).rejects.toMatchObject({ status: 409 });

    // Health mode
    const healthDb = setupScenario({ policyOverrides: { dataMode: 'health' } }).db;
    await expect(server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-health',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, healthDb)).rejects.toMatchObject({ status: 409 });

    // Minors enabled
    const minorsDb = setupScenario({ policyOverrides: { representedMinorsEnabled: true } }).db;
    await expect(server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-minors',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, minorsDb)).rejects.toMatchObject({ status: 409 });

    // Corrupt stored settings -> 503
    const corruptDb = setupScenario({
      extra: { [`businesses/${demoBusiness.id}/externalReminderSettings/current`]: { version: 1, broken: true } },
    }).db;
    await expect(server.readOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, undefined, corruptDb)).rejects.toMatchObject({ status: 503 });

    // Corrupt policy on GET when disabled -> 503 (no fake empty state)
    const corruptPolicyDb = setupScenario({
      extra: { [`serverSettings/${bookingDataPolicyKey(demoBusiness.id)}`]: { version: 1, broken: true } },
    }).db;
    await expect(server.readOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, undefined, corruptPolicyDb)).rejects.toMatchObject({ status: 503 });
    await expect(server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, undefined, corruptPolicyDb)).rejects.toMatchObject({ status: 503 });

    // Invalid env flag -> 503
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'yes');
    await expect(server.readOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, undefined, setupScenario().db)).rejects.toMatchObject({ status: 503 });
  });

  it('preserves replay proof after later disable, rejects 409 on payload reuse, and scopes receipt GET', async () => {
    const { server } = await loadModules();
    const { db } = setupScenario();
    await server.saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
      requestId: 'demo-owner-replay-setup',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);

    const enableCmd = {
      requestId: 'demo-client-enable-replay',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    };
    const first = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, enableCmd, db);
    expect(first.replayed).toBe(false);
    expect(first.applied).toMatchObject({ requestId: 'demo-client-enable-replay', revision: 1 });

    // Simulate timeout after commit: exact retry must replay revision 1, not write revision 2
    const retryAfterTimeout = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, enableCmd, db);
    expect(retryAfterTimeout.replayed).toBe(true);
    expect(retryAfterTimeout.applied).toEqual(first.applied);
    expect(retryAfterTimeout.current.revision).toBe(1);

    // Same requestId with different body -> 409
    await expect(server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      ...enableCmd,
      enabled: false,
    }, db)).rejects.toMatchObject({ status: 409 });

    // Disable at revision 1 -> revision 2
    const disabled = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, {
      requestId: 'demo-client-disable-after',
      expectedRevision: 1,
      enabled: false,
      noticeVersion: NOTICE_VERSION,
      reviewed: true,
    }, db);
    expect(disabled.current).toMatchObject({ enabled: false, revision: 2, status: 'disabled' });

    // Replay of earlier enableCmd returns original applied proof (rev 1) + current disabled (rev 2), and does NOT re-enable
    const replayAfterDisable = await server.saveExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, enableCmd, db);
    expect(replayAfterDisable.replayed).toBe(true);
    expect(replayAfterDisable.applied).toEqual(first.applied);
    expect(replayAfterDisable.current).toMatchObject({ enabled: false, revision: 2, status: 'disabled' });

    // GET ?requestId returns receipt only to matching actor/business/purpose
    const ownReceiptGet = await server.readExternalReminderPreference(makeActor('demo-client'), demoBusiness.id, 'demo-client-enable-replay', db);
    expect(ownReceiptGet.applied).toEqual(first.applied);
    const foreignReceiptGet = await server.readExternalReminderPreference(makeActor('demo-other-client'), demoBusiness.id, 'demo-client-enable-replay', db);
    expect(foreignReceiptGet.applied).toBeNull();
    const wrongPurposeGet = await server.readExternalReminderPreference(makeActor('demo-owner'), demoBusiness.id, 'demo-owner-replay-setup', db);
    expect(wrongPurposeGet.applied).toBeNull();
  });
});
