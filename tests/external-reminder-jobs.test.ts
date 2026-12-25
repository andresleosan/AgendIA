import { createHash } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Appointment, Business } from '@/types/firestore';
import type { BookingDataPolicy } from '@/lib/booking-subject';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';
import type { Database } from '@/lib/storage/types';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { saveExternalReminderPreference, externalReminderPreferenceDocId } from '@/lib/server/external-reminder-preferences';
import { consentedFirestore } from './consent-fixtures';
import {
  EXTERNAL_REMINDER_LEAD_MS,
  EXTERNAL_REMINDER_NOTICE_VERSION,
  EXTERNAL_REMINDER_OFFSET_MINUTES,
  EXTERNAL_REMINDER_WINDOW_MS,
  type ExternalReminderJob,
  type ExternalReminderPreferenceRecord,
} from '../shared/external-appointment-reminders';

const externalReminderNow = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY = Buffer.alloc(32, 7).toString('base64');

const authState = vi.hoisted(() => ({
  db: undefined as unknown as Database,
  actorUid: 'demo-client' as string | null,
  users: new Map<string, { uid: string; email?: string; emailVerified: boolean; disabled: boolean; tokensValidAfterTime?: string }>(),
}));

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => authState.db,
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = authState.users.get(uid);
      if (!user) {
        const err = new Error('not found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { ...user };
    },
  }),
}));

vi.mock('@/lib/server/auth', () => ({
  requireUser: async (request: Request) => {
    if (!authState.actorUid || request.headers.get('Authorization') !== 'Bearer synthetic') {
      const { HttpError } = await import('@/lib/server/http');
      throw new HttpError(401, 'Inicia sesión para continuar.');
    }
    const uid = authState.actorUid;
    return {
      uid,
      email: uid === 'demo-owner' ? 'owner@Demo.Test' : 'client@Demo.Test',
      email_verified: true,
      auth_time: Math.floor((externalReminderNow - 60_000) / 1000),
    } as DecodedIdToken;
  },
}));

const demoBusiness: Business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner@demo.test' }, externalReminderNow - 86_400_000),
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
  weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] } },
};

const generalCapability: BookingAdmissionCapability = {
  dataMode: 'general',
  representedMinorsEnabled: false,
  revision: 1,
  configured: true,
  admission: 'active',
  canStartBooking: true,
  canUseInference: true,
};

const generalPolicyDoc: BookingDataPolicy = {
  version: 1,
  revision: 1,
  dataMode: 'general',
  representedMinorsEnabled: false,
  reason: 'general_booking',
  updatedAt: externalReminderNow - 1000,
  updatedBy: 'demo-admin',
};

function makeAppointment(overrides: Partial<Appointment> = {}): Appointment {
  const startAt = externalReminderNow + 48 * 3_600_000;
  return {
    id: 'demo-appt-1',
    tenantId: demoBusiness.id,
    dateKey: '2030-01-03',
    startAt,
    endAt: startAt + 1_800_000,
    reservedUntilAt: startAt + 2_700_000,
    startTimeStr: '12:00',
    endTimeStr: '12:30',
    type: 'appointment',
    resourceId: 'demo-chair',
    serviceId: 'demo-cut',
    serviceName: 'Corte sensible privado',
    price: 30000,
    client: {
      uid: 'demo-client',
      name: 'Nombre Privado',
      email: 'client@demo.test',
      phone: '+573009998877',
      intakeAnswers: { motivo: 'dato privado no copiable' },
    },
    status: 'confirmed',
    createdBy: 'sarin_client',
    createdAt: externalReminderNow - 10_000,
    ...overrides,
  };
}

function makePreference(overrides: Partial<ExternalReminderPreferenceRecord> = {}): ExternalReminderPreferenceRecord {
  return {
    version: 1,
    businessId: demoBusiness.id,
    uid: 'demo-client',
    revision: 1,
    enabled: true,
    channel: 'email',
    purpose: 'appointment_reminder',
    offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES,
    emailFingerprint: 'a'.repeat(64),
    authCutoff: externalReminderNow - 3_600_000,
    anchors: {
      account: { revision: 1, fingerprint: 'b'.repeat(64), receiptId: 'consent_acc' },
      business: { revision: 1, fingerprint: 'c'.repeat(64), receiptId: 'consent_biz' },
    },
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    acceptedAt: externalReminderNow - 5000,
    updatedAt: externalReminderNow - 5000,
    ...overrides,
  };
}

function makeActor(uid = 'demo-client'): DecodedIdToken {
  return {
    uid,
    aud: 'demo-project',
    auth_time: Math.floor((externalReminderNow - 60_000) / 1000),
    exp: Math.floor((externalReminderNow + 3_600_000) / 1000),
    iat: Math.floor((externalReminderNow - 60_000) / 1000),
    iss: 'https://securetoken.google.com/demo-project',
    sub: uid,
    firebase: { identities: {}, sign_in_provider: 'password' },
    email: uid === 'demo-owner' ? 'owner@Demo.Test' : 'client@Demo.Test',
    email_verified: true,
  } as DecodedIdToken;
}

function setupDb(extra: Record<string, Record<string, unknown>> = {}) {
  return consentedFirestore({
    [`businesses/${demoBusiness.id}`]: demoBusiness as unknown as Record<string, unknown>,
    [`publicBusinesses/${demoBusiness.slug}`]: publicBusiness(demoBusiness) as unknown as Record<string, unknown>,
    [`serverSettings/${bookingDataPolicyKey(demoBusiness.id)}`]: {
      ...generalPolicyDoc,
      businessId: demoBusiness.id,
    },
    [`businesses/${demoBusiness.id}/externalReminderSettings/current`]: {
      version: 1,
      businessId: demoBusiness.id,
      revision: 1,
      enabled: true,
      updatedAt: externalReminderNow - 20_000,
      ownerUid: demoBusiness.ownerUid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    },
    ...extra,
  }, ['demo-owner', 'demo-client']);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(externalReminderNow);
  vi.unstubAllEnvs();
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);
  authState.actorUid = 'demo-client';
  authState.users.clear();
  authState.users.set('demo-owner', {
    uid: 'demo-owner',
    email: 'owner@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
  authState.users.set('demo-client', {
    uid: 'demo-client',
    email: 'client@Demo.Test',
    emailVerified: true,
    disabled: false,
    tokensValidAfterTime: new Date(externalReminderNow - 3_600_000).toUTCString(),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('external reminder jobs and transactional preparation', () => {
  it('derives deterministic job IDs without email/beneficiary/intake and changes on revision or startAt', async () => {
    const { externalReminderJobId, externalReminderOccurrenceForAppointment } = await import('@/lib/server/external-reminder-jobs');
    const appt = makeAppointment();
    const occ1 = externalReminderOccurrenceForAppointment(appt);
    const id1 = externalReminderJobId(demoBusiness.id, occ1);
    const id1Repeat = externalReminderJobId(demoBusiness.id, { ...occ1 });
    const idRev = externalReminderJobId(demoBusiness.id, { ...occ1, sourceRevision: 1 });
    const idStart = externalReminderJobId(demoBusiness.id, { ...occ1, sourceStartAt: occ1.sourceStartAt + 1_800_000 });

    expect(id1).toMatch(/^[a-f0-9]{64}$/);
    expect(id1Repeat).toBe(id1);
    expect(idRev).not.toBe(id1);
    expect(idStart).not.toBe(id1);

    const { db, rows } = setupDb();
    authState.db = db;
    const pref = makePreference();
    await db.runTransaction(async tx => {
      const { prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
      const prepared = await prepareExternalReminderJob(tx, db, {
        business: demoBusiness,
        appointment: appt,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
        now: externalReminderNow,
      });
      prepared.apply();
    });

    const job = rows.get(`externalReminderJobs/${id1}`)?.data as ExternalReminderJob;
    expect(job).toBeDefined();
    expect(job.state).toBe('pending');
    expect(job.dueAt).toBe(appt.startAt - EXTERNAL_REMINDER_LEAD_MS);
    expect(job.expiresAt).toBe(job.dueAt + EXTERNAL_REMINDER_WINDOW_MS);
    expect(job.nextAttemptAt).toBe(job.dueAt);
    expect(job.purgeAt).toBe(appt.startAt + 30 * 86_400_000);
    expect(job.payloadPurgeAt).toBeNull();
    expect(JSON.stringify(job)).not.toMatch(/client@demo\.test|Nombre Privado|dato privado|Corte sensible|self|beneficiary/i);
    expect([...rows.keys()].filter(p => p.startsWith('externalReminderControl/'))).toHaveLength(0);
  });

  it('respects prepare flag, policy, beneficiary, manual/walk-in, window, tombstones, and fails closed on corrupt JSON', async () => {
    const { externalReminderJobId, externalReminderOccurrenceForAppointment, prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
    const pref = makePreference();
    const appt = makeAppointment();

    // Flag false -> no-op
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    {
      const { db, rows } = setupDb();
      await db.runTransaction(async tx => {
        const prepared = await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: appt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: externalReminderNow,
        });
        prepared.apply();
      });
      expect([...rows.keys()].filter(p => p.startsWith('externalReminderJobs/'))).toHaveLength(0);
    }

    // Invalid flag -> 503
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'yes');
    {
      const { db } = setupDb();
      await expect(db.runTransaction(async tx => {
        await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: appt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: externalReminderNow,
        });
      })).rejects.toMatchObject({ status: 503 });
    }

    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');

    // Legacy general (no beneficiary) and explicit beneficiary.kind='self' are eligible
    for (const beneficiary of [undefined, { kind: 'self' as const }]) {
      const { db, rows } = setupDb();
      const targetAppt = makeAppointment(beneficiary ? { beneficiary } : {});
      await db.runTransaction(async tx => {
        const prepared = await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: targetAppt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: externalReminderNow,
        });
        prepared.apply();
      });
      const id = externalReminderJobId(demoBusiness.id, externalReminderOccurrenceForAppointment(targetAppt));
      expect(rows.has(`externalReminderJobs/${id}`)).toBe(true);
    }

    // Inside 24h but still inside 30m window -> eligible
    {
      const { db, rows } = setupDb();
      const nearStart = externalReminderNow + EXTERNAL_REMINDER_LEAD_MS - 600_000;
      const nearAppt = makeAppointment({ id: 'demo-near', startAt: nearStart, endAt: nearStart + 1_800_000, reservedUntilAt: nearStart + 2_700_000 });
      await db.runTransaction(async tx => {
        const prepared = await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: nearAppt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: externalReminderNow,
        });
        prepared.apply();
      });
      const id = externalReminderJobId(demoBusiness.id, externalReminderOccurrenceForAppointment(nearAppt));
      expect(rows.has(`externalReminderJobs/${id}`)).toBe(true);
    }

    // Ineligible cases produce 0 jobs
    const ineligibleScenarios: Array<{
      label: string;
      appointment: Appointment;
      bookingPolicy: { policy: BookingDataPolicy | null; capability: BookingAdmissionCapability };
      preference: ExternalReminderPreferenceRecord | null;
    }> = [
      {
        label: 'policy null',
        appointment: appt,
        bookingPolicy: { policy: null, capability: { ...generalCapability, configured: false } },
        preference: pref,
      },
      {
        label: 'capability configured=false',
        appointment: appt,
        bookingPolicy: { policy: generalPolicyDoc, capability: { ...generalCapability, configured: false } },
        preference: pref,
      },
      {
        label: 'health policy',
        appointment: appt,
        bookingPolicy: { policy: { ...generalPolicyDoc, dataMode: 'health' }, capability: { ...generalCapability, dataMode: 'health' } },
        preference: pref,
      },
      {
        label: 'minors enabled policy',
        appointment: appt,
        bookingPolicy: { policy: { ...generalPolicyDoc, representedMinorsEnabled: true }, capability: { ...generalCapability, representedMinorsEnabled: true } },
        preference: pref,
      },
      {
        label: 'represented minor beneficiary',
        appointment: makeAppointment({ beneficiary: { kind: 'represented_minor', displayName: 'Menor', representativeRole: 'parent' } }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'subjectAuthorization present',
        appointment: makeAppointment({ subjectAuthorization: { receiptId: 'r1', bookingRequestId: 'req1', policyRevision: 1 } }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'representationReview present',
        appointment: makeAppointment({ representationReview: { revision: 0, status: 'declared', reviewedBy: null, reviewedAt: null } }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'manual_block',
        appointment: makeAppointment({ type: 'manual_block', client: undefined }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'walk-in without UID',
        appointment: makeAppointment({ client: undefined }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'invalid control UID',
        appointment: makeAppointment({ client: { uid: 'bad\nuid', name: 'X', email: 'x@demo.test', intakeAnswers: {} } }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'expired window',
        appointment: makeAppointment({ startAt: externalReminderNow + EXTERNAL_REMINDER_LEAD_MS - EXTERNAL_REMINDER_WINDOW_MS }),
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
      },
      {
        label: 'preference disabled',
        appointment: appt,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: makePreference({ enabled: false, emailFingerprint: null, authCutoff: null, anchors: null, noticeVersion: null, acceptedAt: null }),
      },
    ];

    for (const scenario of ineligibleScenarios) {
      const { db, rows } = setupDb();
      await db.runTransaction(async tx => {
        const prepared = await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: scenario.appointment,
          bookingPolicy: scenario.bookingPolicy,
          preference: scenario.preference,
          now: externalReminderNow,
        });
        prepared.apply();
      });
      expect([...rows.keys()].filter(p => p.startsWith('externalReminderJobs/')), scenario.label).toHaveLength(0);
    }

    // Corrupt stored job fails closed (503) without overwriting
    {
      const jobId = externalReminderJobId(demoBusiness.id, externalReminderOccurrenceForAppointment(appt));
      const { db } = setupDb({ [`externalReminderJobs/${jobId}`]: { broken: true } });
      await expect(db.runTransaction(async tx => {
        await prepareExternalReminderJob(tx, db, {
          business: demoBusiness,
          appointment: appt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: externalReminderNow,
        });
      })).rejects.toMatchObject({ status: 503 });
    }
  });

  it('backfills up to 50 own future confirmed appointments in <=100 writes, rejects 51 with 413 atomically, and never re-arms tombstones', async () => {
    const { externalReminderJobId, externalReminderOccurrenceForAppointment } = await import('@/lib/server/external-reminder-jobs');

    // 50 eligible + past + other-user + already-suppressed tombstone
    const extra50: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 50; i++) {
      const startAt = externalReminderNow + (48 + i) * 3_600_000;
      const a = makeAppointment({ id: `demo-future-${i}`, startAt, endAt: startAt + 1_800_000, reservedUntilAt: startAt + 2_700_000 });
      extra50[`businesses/${demoBusiness.id}/appointments/${a.id}`] = a as unknown as Record<string, unknown>;
    }
    // Past own appointment (must be ignored)
    const pastAppt = makeAppointment({ id: 'demo-past', startAt: externalReminderNow - 3_600_000 });
    extra50[`businesses/${demoBusiness.id}/appointments/${pastAppt.id}`] = pastAppt as unknown as Record<string, unknown>;
    // Other user's future appointment (must be ignored)
    const otherUserAppt = makeAppointment({
      id: 'demo-other-user',
      client: { uid: 'demo-other-client', name: 'Otro', email: 'other@demo.test', intakeAnswers: {} },
    });
    extra50[`businesses/${demoBusiness.id}/appointments/${otherUserAppt.id}`] = otherUserAppt as unknown as Record<string, unknown>;
    // Existing accepted/suppressed tombstone for demo-future-0 (must NOT be re-armed)
    const zeroAppt = extra50[`businesses/${demoBusiness.id}/appointments/demo-future-0`] as unknown as Appointment;
    const zeroJobId = externalReminderJobId(demoBusiness.id, externalReminderOccurrenceForAppointment(zeroAppt));
    const existingTombstone: ExternalReminderJob = {
      version: 1,
      businessId: demoBusiness.id,
      appointmentId: zeroAppt.id,
      uid: 'demo-client',
      occurrence: externalReminderOccurrenceForAppointment(zeroAppt),
      dueAt: zeroAppt.startAt - EXTERNAL_REMINDER_LEAD_MS,
      expiresAt: zeroAppt.startAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      state: 'accepted',
      createdAt: externalReminderNow - 5000,
      updatedAt: externalReminderNow - 4000,
      nextAttemptAt: null,
      attempts: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      invalidatedAt: null,
      firstAttemptAt: externalReminderNow - 4500,
      authorityFingerprint: 'd'.repeat(64),
      encryptedPayload: null,
      payloadHash: 'e'.repeat(64),
      providerId: 're_demo_1',
      acceptedAt: externalReminderNow - 4000,
      checkAttempts: 0,
      nextCheckAt: externalReminderNow + 900_000,
      reason: null,
      deliveryState: 'unverified',
      deliveryUpdatedAt: null,
      hadAmbiguousAttempt: false,
      payloadPurgeAt: null,
      purgeAt: zeroAppt.startAt + 30 * 86_400_000,
    };
    extra50[`externalReminderJobs/${zeroJobId}`] = existingTombstone as unknown as Record<string, unknown>;

    const { db: db50, rows: rows50 } = setupDb(extra50);
    const txWriteCounts: number[] = [];
    const countingDb: Database = {
      collection: name => db50.collection(name),
      runTransaction: handler => db50.runTransaction(async tx => {
        let writes = 0;
        const proxy = new Proxy(tx, {
          get(target, prop) {
            if (prop === 'set' || prop === 'create' || prop === 'update' || prop === 'delete') {
              return (...args: unknown[]) => {
                writes++;
                return Reflect.apply(Reflect.get(target, prop) as (...a: unknown[]) => unknown, target, args);
              };
            }
            return Reflect.get(target, prop);
          },
        });
        const res = await handler(proxy);
        txWriteCounts.push(writes);
        return res;
      }),
    };

    const actor = makeActor('demo-client');
    const saved = await saveExternalReminderPreference(actor, demoBusiness.id, {
      requestId: 'demo-backfill-50',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, countingDb);
    expect(saved.current.enabled).toBe(true);
    expect(txWriteCounts.at(-1)!).toBeLessThanOrEqual(100);
    // 49 newly created + 1 existing tombstone = 50 jobs total; tombstone preserved
    const jobs50 = [...rows50.entries()].filter(([p]) => p.startsWith('externalReminderJobs/'));
    expect(jobs50).toHaveLength(50);
    expect(rows50.get(`externalReminderJobs/${zeroJobId}`)?.data).toEqual(existingTombstone);

    // 51 future confirmed appointments -> 413 with zero partial writes
    const extra51 = { ...extra50 };
    const start51 = externalReminderNow + 120 * 3_600_000;
    const appt51 = makeAppointment({ id: 'demo-future-50', startAt: start51, endAt: start51 + 1_800_000, reservedUntilAt: start51 + 2_700_000 });
    extra51[`businesses/${demoBusiness.id}/appointments/${appt51.id}`] = appt51 as unknown as Record<string, unknown>;
    delete extra51[`externalReminderJobs/${zeroJobId}`];

    const { db: db51, rows: rows51 } = setupDb(extra51);
    await expect(saveExternalReminderPreference(actor, demoBusiness.id, {
      requestId: 'demo-backfill-51',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, db51)).rejects.toMatchObject({ status: 413 });

    const prefPath = `businesses/${demoBusiness.id}/externalReminderPreferences/${externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')}`;
    expect(rows51.has(prefPath)).toBe(false);
    expect([...rows51.keys()].filter(p => p.startsWith('externalReminderJobs/'))).toHaveLength(0);
    expect([...rows51.keys()].filter(p => p.startsWith('externalReminderControl/'))).toHaveLength(0);
  });

  it('invalidates jobs atomically with monotonic invalidatedAt, preserves sending lease, and characterizes S05 clear without enabling clear', async () => {
    const {
      externalReminderJobId,
      externalReminderOccurrenceForAppointment,
      finalizeAcceptedExternalReminderJob,
      prepareExternalReminderInvalidation,
      prepareExternalReminderJob,
    } = await import('@/lib/server/external-reminder-jobs');

    const appt = makeAppointment();
    const occ = externalReminderOccurrenceForAppointment(appt);
    const jobId = externalReminderJobId(demoBusiness.id, occ);

    // 1) sending job keeps lease & payload on invalidation; invalidatedAt is monotonic
    const sendingJob: ExternalReminderJob = {
      version: 1,
      businessId: demoBusiness.id,
      appointmentId: appt.id,
      uid: 'demo-client',
      occurrence: occ,
      dueAt: appt.startAt - EXTERNAL_REMINDER_LEAD_MS,
      expiresAt: appt.startAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      state: 'sending',
      createdAt: externalReminderNow - 10_000,
      updatedAt: externalReminderNow - 5000,
      nextAttemptAt: null,
      attempts: 1,
      leaseToken: 'lease-1',
      leaseExpiresAt: externalReminderNow + 90_000,
      invalidatedAt: null,
      firstAttemptAt: externalReminderNow - 5000,
      authorityFingerprint: 'f'.repeat(64),
      encryptedPayload: { version: 1, iv: 'A'.repeat(16), tag: 'B'.repeat(22), data: 'CIPHERTEXT' },
      payloadHash: 'a'.repeat(64),
      providerId: null,
      acceptedAt: null,
      checkAttempts: 0,
      nextCheckAt: null,
      reason: null,
      deliveryState: 'unverified',
      deliveryUpdatedAt: null,
      hadAmbiguousAttempt: false,
      payloadPurgeAt: appt.startAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      purgeAt: appt.startAt + 30 * 86_400_000,
    };

    const { db, rows } = setupDb({ [`externalReminderJobs/${jobId}`]: sendingJob as unknown as Record<string, unknown> });
    await db.runTransaction(async tx => {
      const inv = await prepareExternalReminderInvalidation(tx, db, {
        businessId: demoBusiness.id,
        appointment: appt,
        now: externalReminderNow,
        reason: 'appointment_completed',
      });
      inv.apply();
    });

    const afterFirstInv = rows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob;
    expect(afterFirstInv.state).toBe('sending');
    expect(afterFirstInv.leaseToken).toBe('lease-1');
    expect(afterFirstInv.invalidatedAt).toBe(externalReminderNow);

    // Second invalidation preserves original invalidatedAt (monotonic)
    await db.runTransaction(async tx => {
      const inv = await prepareExternalReminderInvalidation(tx, db, {
        businessId: demoBusiness.id,
        appointment: appt,
        now: externalReminderNow + 5000,
        reason: 'appointment_cancelled',
      });
      inv.apply();
    });
    expect((rows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob).invalidatedAt).toBe(externalReminderNow);

    // Characterization: lateProvider200AfterClearStaysAcceptedObsolete
    const finalized = finalizeAcceptedExternalReminderJob(afterFirstInv, 're_late_200', externalReminderNow + 6000, {
      sourceCurrent: true,
      authorityCurrent: true,
      verifiable: true,
    });
    expect(finalized.state).toBe('accepted_obsolete');
    expect(finalized.providerId).toBe('re_late_200');
    expect(finalized.encryptedPayload).toBeNull();
    expect(finalized.payloadPurgeAt).toBeNull();

    // Characterization: clearAfterNoShowDoesNotCreateReminder & clearAttendancePreservesInvalidatedJobAndBudget
    const clearedApptFixture = makeAppointment({ status: 'confirmed' });
    const noShowJob: ExternalReminderJob = {
      ...sendingJob,
      state: 'suppressed',
      leaseToken: null,
      leaseExpiresAt: null,
      encryptedPayload: null,
      payloadPurgeAt: null,
      invalidatedAt: externalReminderNow - 1000,
      reason: 'appointment_no_show',
    };
    const { db: clearDb, rows: clearRows } = setupDb({
      [`externalReminderJobs/${jobId}`]: noShowJob as unknown as Record<string, unknown>,
    });
    await clearDb.runTransaction(async tx => {
      const prep = await prepareExternalReminderJob(tx, clearDb, {
        business: demoBusiness,
        appointment: clearedApptFixture,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: makePreference(),
        now: externalReminderNow,
      });
      prep.apply();
    });
    expect(clearRows.get(`externalReminderJobs/${jobId}`)?.data).toEqual(noShowJob);
    expect([...clearRows.keys()].filter(p => p.startsWith('externalReminderControl/'))).toHaveLength(0);

    // retry_wait ambiguous -> unknown on invalidation
    const retryAmbiguous: ExternalReminderJob = {
      ...sendingJob,
      state: 'retry_wait',
      nextAttemptAt: externalReminderNow + 60_000,
      leaseToken: null,
      leaseExpiresAt: null,
      hadAmbiguousAttempt: true,
    };
    const { db: retryDb, rows: retryRows } = setupDb({
      [`externalReminderJobs/${jobId}`]: retryAmbiguous as unknown as Record<string, unknown>,
    });
    await retryDb.runTransaction(async tx => {
      const inv = await prepareExternalReminderInvalidation(tx, retryDb, {
        businessId: demoBusiness.id,
        appointment: appt,
        now: externalReminderNow,
        reason: 'appointment_cancelled',
      });
      inv.apply();
    });
    const afterRetryInv = retryRows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob;
    expect(afterRetryInv.state).toBe('unknown');
    expect(afterRetryInv.encryptedPayload).toBeNull();
    expect(afterRetryInv.nextAttemptAt).toBeNull();
  });

  it('serves private GET status without mutating/purging and runs bounded cleanupExpiredExternalReminderData', async () => {
    const {
      cleanupExpiredExternalReminderData,
      externalReminderJobId,
      externalReminderOccurrenceForAppointment,
      readExternalReminderStatus,
    } = await import('@/lib/server/external-reminder-jobs');
    const statusRoute = await import('../src/app/api/businesses/[id]/external-reminders/status/route');

    const appt = makeAppointment();
    const occ = externalReminderOccurrenceForAppointment(appt);
    const jobId = externalReminderJobId(demoBusiness.id, occ);
    const expiredJob: ExternalReminderJob = {
      version: 1,
      businessId: demoBusiness.id,
      appointmentId: appt.id,
      uid: 'demo-client',
      occurrence: occ,
      dueAt: appt.startAt - EXTERNAL_REMINDER_LEAD_MS,
      expiresAt: appt.startAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      state: 'accepted',
      createdAt: externalReminderNow - 10_000,
      updatedAt: externalReminderNow - 5000,
      nextAttemptAt: null,
      attempts: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      invalidatedAt: null,
      firstAttemptAt: externalReminderNow - 5000,
      authorityFingerprint: 'f'.repeat(64),
      encryptedPayload: { version: 1, iv: 'A'.repeat(16), tag: 'B'.repeat(22), data: 'CIPHERTEXT' },
      payloadHash: 'a'.repeat(64),
      providerId: 're_secret_id',
      acceptedAt: externalReminderNow - 5000,
      checkAttempts: 1,
      nextCheckAt: null,
      reason: null,
      deliveryState: 'delivered',
      deliveryUpdatedAt: externalReminderNow - 2000,
      hadAmbiguousAttempt: false,
      payloadPurgeAt: externalReminderNow - 1,
      purgeAt: externalReminderNow + 86_400_000,
    };

    const { db, rows } = setupDb({
      [`businesses/${demoBusiness.id}/appointments/${appt.id}`]: appt as unknown as Record<string, unknown>,
      [`externalReminderJobs/${jobId}`]: expiredJob as unknown as Record<string, unknown>,
    });
    authState.db = db;

    const status = await readExternalReminderStatus(makeActor('demo-client'), demoBusiness.id, appt.id, db);
    expect(status).toEqual({
      state: 'delivered',
      currentness: 'current',
      updatedAt: externalReminderNow - 2000,
    });
    // GET never purges payload even when payloadPurgeAt <= now
    expect((rows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob).encryptedPayload).not.toBeNull();

    // Route checks: auth, strict query, 404 cross-user, no-store, no leaks
    const ctx = { params: Promise.resolve({ id: demoBusiness.id }) };
    const base = `http://localhost/api/businesses/${demoBusiness.id}/external-reminders/status`;
    const okRes = await statusRoute.GET(new Request(`${base}?appointmentId=${appt.id}`, { headers: { Authorization: 'Bearer synthetic' } }), ctx);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Cache-Control')).toBe('no-store');
    const okText = await okRes.text();
    expect(JSON.parse(okText)).toEqual(status);
    expect(okText).not.toMatch(/re_secret_id|CIPHERTEXT|demo-client|client@demo\.test|jobId/i);

    for (const badUrl of [base, `${base}?jobId=${jobId}`, `${base}?appointmentId=${appt.id}&extra=1`, `${base}?appointmentId=${appt.id}&appointmentId=${appt.id}`]) {
      const badRes = await statusRoute.GET(new Request(badUrl, { headers: { Authorization: 'Bearer synthetic' } }), ctx);
      expect(badRes.status).toBe(400);
    }

    authState.actorUid = 'demo-other-client';
    expect((await statusRoute.GET(new Request(`${base}?appointmentId=${appt.id}`, { headers: { Authorization: 'Bearer synthetic' } }), ctx)).status).toBe(404);

    authState.actorUid = null;
    expect((await statusRoute.GET(new Request(`${base}?appointmentId=${appt.id}`), ctx)).status).toBe(401);

    // Bounded cleanup runs even with send=false and prepare=false, capped at 20, preserves command_receipt
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');

    const receiptKey = `externalReminderControl/${createHash('sha256').update('receipt').digest('hex')}`;
    const oldBudgetKey = `externalReminderControl/${createHash('sha256').update('budget').digest('hex')}`;
    rows.set(receiptKey, {
      version: 1,
      data: {
        version: 1,
        kind: 'command_receipt',
        purpose: 'preference',
        businessId: demoBusiness.id,
        actorUid: 'demo-client',
        requestId: 'demo-keep-receipt',
        commandFingerprint: 'a'.repeat(64),
        applied: { requestId: 'demo-keep-receipt', revision: 1, commandFingerprint: 'a'.repeat(64) },
        createdAt: externalReminderNow - 90 * 86_400_000,
      },
    });
    rows.set(oldBudgetKey, {
      version: 1,
      data: {
        version: 1,
        kind: 'daily_budget',
        dayUtc: '2029-11-01',
        scope: 'global',
        businessId: null,
        count: 5,
        limit: 100,
        updatedAt: externalReminderNow - 31 * 86_400_000,
      },
    });

    const cleanup = await cleanupExpiredExternalReminderData(db, externalReminderNow, 20);
    expect(cleanup.payloadsPurged).toBe(1);
    expect(cleanup.budgetsPurged).toBe(1);
    expect((rows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob).encryptedPayload).toBeNull();
    expect((rows.get(`externalReminderJobs/${jobId}`)?.data as ExternalReminderJob).payloadPurgeAt).toBeNull();
    expect(rows.has(receiptKey)).toBe(true);
    expect(rows.has(oldBudgetKey)).toBe(false);
  });
});
