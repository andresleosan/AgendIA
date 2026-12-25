import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Appointment, Business } from '@/types/firestore';
import type { Database, DocumentReference, Transaction } from '@/lib/storage/types';
import { createDataTestRuntime } from '../cloudflare/tests/data-runtime.mjs';
import { createCloudflareDatabase, StorageError } from '@/lib/storage/database';
import type { DataCommitResult, DataReadResult } from '../shared/data-protocol';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { createAppointment, cancelAppointment } from '@/lib/server/bookings';
import { createAppointmentRescheduleProposal } from '@/lib/server/appointment-rescheduling';
import { createBookingProposal, confirmBookingProposalDetailed } from '@/lib/server/booking-proposals';
import { prepareOwnerReschedule, readOwnerRescheduleSource, confirmOwnerReschedule } from '@/lib/server/owner-rescheduling';
import { updateAppointmentAttendance } from '@/lib/server/appointment-attendance';
import { createOwnerWaitlistOffer, prepareClientWaitlistOffer, confirmClientWaitlistOffer } from '@/lib/server/waitlist-offers';
import { saveExternalReminderPreference, externalReminderPreferenceDocId, computeEmailFingerprint, deriveContactSubkey } from '@/lib/server/external-reminder-preferences';
import { saveReminderPreference, readAppointmentReminders, markAppointmentReminderSeen } from '@/lib/server/appointment-reminders';
import { externalReminderJobId, externalReminderOccurrenceForAppointment, parseExternalReminderJob } from '@/lib/server/external-reminder-jobs';
import { buildFrozenExternalEmail, deriveExternalEmailPayloadKey, encryptExternalReminderPayload, hashFrozenExternalEmail } from '@/lib/server/external-reminder-provider';
import { dailyBudgetDocId } from '@/lib/server/external-reminder-runner';
import { classifyBackupDocument, recoveryMigrationInventory, sanitizeBackupSql, verifySanitizedSql } from '../scripts/lib/recovery-backup.mjs';
import { verifyD1Backup } from '../scripts/verify-d1-backup.mjs';
import { recoveryManifest, recoveryMigrations, recoveryNow, recoverySha, recoverySql } from './recovery-backup-fixtures';
import { acceptSyntheticConsent } from './consent-fixtures';
import { subjectAdmin } from './represented-booking-contract';
import { waitlistOffersFixture } from './waitlist-offers-contract';
import { EXTERNAL_REMINDER_LEAD_MS, EXTERNAL_REMINDER_NOTICE_VERSION, EXTERNAL_REMINDER_OFFSET_MINUTES, EXTERNAL_REMINDER_WINDOW_MS, type ExternalReminderJob } from '../shared/external-appointment-reminders';

const now = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY = Buffer.alloc(32, 4).toString('base64');

const authUsers = vi.hoisted(() => new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean; tokensValidAfterTime?: string }>());

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => {
    throw new Error('Default DB must not be used in D1 integration tests');
  },
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = authUsers.get(uid);
      if (!user) throw new Error('missing user');
      return { ...user };
    },
  }),
}));

let runtime: Awaited<ReturnType<typeof createDataTestRuntime>>;
let primaryDb: Database;
let secondaryDb: Database;

function connect(instance: typeof runtime) {
  return createCloudflareDatabase(async command => {
    const response = await instance.fetch(command);
    const value = await response.json() as DataReadResult | DataCommitResult;
    if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
    return value;
  });
}

function pauseRead(handle: Database, matches: (path: string) => boolean) {
  let release!: () => void;
  let enter!: () => void;
  let used = false;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const db: Database = {
    collection: name => handle.collection(name),
    runTransaction: (callback, options) => handle.runTransaction(tx => callback(new Proxy(tx, {
      get(target, key) {
        if (key === 'get') {
          return async (ref: DocumentReference) => {
            const val = await target.get(ref);
            if (!used && matches(ref.path)) {
              used = true;
              enter();
              await resume;
            }
            return val;
          };
        }
        return Reflect.get(target, key);
      },
    }) as Transaction), options),
  };
  return { db, entered, release };
}

function makeActor(uid: string): DecodedIdToken {
  return {
    uid,
    aud: 'demo-project',
    auth_time: Math.floor((now - 60_000) / 1000),
    exp: Math.floor((now + 3_600_000) / 1000),
    iat: Math.floor((now - 60_000) / 1000),
    iss: 'https://securetoken.google.com/demo-project',
    sub: uid,
    firebase: { identities: {}, sign_in_provider: 'password' },
    email: uid === 'demo-owner' ? 'owner@Demo.Test' : `${uid}@Demo.Test`,
    email_verified: true,
  } as DecodedIdToken;
}

const demoBusiness: Business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner@demo.test' }, now - 86_400_000),
  id: 'demo-s11-d1',
  slug: 'demo-s11-d1',
  name: 'Salon D1',
  category: 'Estetica',
  phoneWhatsApp: '+573001112233',
  subscription: {
    status: 'trial',
    trialEndsAt: 0,
    currentPeriodEndsAt: 0,
    paidTrial: { paymentId: 'demo-pay', activatedAt: now - 86_400_000, appointmentLimit: 10, appointmentsUsed: 0 },
  },
  sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] },
  resources: [{ id: 'demo-chair', name: 'Silla', active: true }],
  services: [{ id: 'demo-cut', name: 'Corte', durationMinutes: 30, bufferMinutes: 15, price: 30000, resourceIds: ['demo-chair'] }],
  weeklySchedule: {
    1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    2: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
  },
};

async function seedD1Scenario(db: Database, businessOverrides: Partial<Business> = {}) {
  const business: Business = { ...demoBusiness, ...businessOverrides };
  await db.collection('businesses').doc(business.id).set(business);
  await db.collection('publicBusinesses').doc(business.slug).set(publicBusiness(business));
  await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
    version: 1,
    businessId: business.id,
    revision: 1,
    dataMode: 'general',
    representedMinorsEnabled: false,
    reason: 'general_booking',
    updatedAt: now - 1000,
    updatedBy: 'demo-admin',
  });
  await db.collection('businesses').doc(business.id).collection('externalReminderSettings').doc('current').set({
    version: 1,
    businessId: business.id,
    revision: 1,
    enabled: true,
    updatedAt: now - 1000,
    ownerUid: business.ownerUid,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
  });
  for (const uid of ['demo-owner', 'demo-client', 'demo-other-client']) {
    await acceptSyntheticConsent(db, uid, business);
  }
  await saveExternalReminderPreference(makeActor('demo-client'), business.id, {
    requestId: `pref-${business.id}-client`,
    expectedRevision: 0,
    enabled: true,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    reviewed: true,
  }, db);
  return business;
}

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);
  vi.stubEnv('SUPERADMIN_UID', subjectAdmin.uid);
  authUsers.clear();
  for (const uid of ['demo-owner', 'demo-client', 'demo-other-client']) {
    authUsers.set(uid, {
      uid,
      email: uid === 'demo-owner' ? 'owner@Demo.Test' : `${uid}@Demo.Test`,
      emailVerified: true,
      disabled: false,
      tokensValidAfterTime: new Date(now - 3_600_000).toUTCString(),
    });
  }
  runtime = await createDataTestRuntime();
  await runtime.db.exec(readFileSync('cloudflare/migrations/0012_external_appointment_reminders.sql', 'utf8').replace(/^--.*$/gm, '').replace(/\r?\n/g, ' '));
  primaryDb = connect(runtime);
  secondaryDb = connect(runtime);
}, 30000);

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await runtime?.dispose();
});

describe('external reminder booking D1 integration', () => {
  it('two handles: cancel before claim produces 0 POST, replay after cancel never re-arms', async () => {
    const business = await seedD1Scenario(primaryDb);
    const appt = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '573001112233',
      intakeAnswers: {},
    }, 'demo-req-cancel', primaryDb);

    const jobsBefore = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsBefore.size).toBe(1);
    const jobBefore = jobsBefore.docs[0].data() as ExternalReminderJob;
    expect(jobBefore.state).toBe('pending');

    // Cancel on secondary handle
    const cancelled = await cancelAppointment({ uid: 'demo-client' }, business.id, appt.id, secondaryDb);
    expect(cancelled.status).toBe('cancelled_by_client');

    // Claim attempt on primary handle observes suppressed job -> 0 POSTs
    let postCalls = 0;
    await primaryDb.runTransaction(async tx => {
      const doc = await tx.get(primaryDb.collection('externalReminderJobs').doc(jobsBefore.docs[0].id));
      const job = doc.data() as ExternalReminderJob;
      expect(job.state).toBe('suppressed');
      expect(job.invalidatedAt).toBe(now);
      if (job.state === 'pending') postCalls++;
    });
    expect(postCalls).toBe(0);

    // Replay of createAppointment returns cancelled appointment without re-arming job
    const replayed = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '573001112233',
      intakeAnswers: {},
    }, 'demo-req-cancel', primaryDb);
    expect(replayed.id).toBe(appt.id);
    const jobsAfterReplay = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterReplay.size).toBe(1);
    expect((jobsAfterReplay.docs[0].data() as ExternalReminderJob).state).toBe('suppressed');
  }, 60000);

  it('client and owner rescheduling invalidate old job, create new occurrence ID, and replay creates no duplicate job or quota', async () => {
    const business = await seedD1Scenario(primaryDb);
    const proposal = await createBookingProposal({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
    }, 'demo-prop-1', primaryDb);
    const { appointment } = await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, proposal.id, { clientPhone: '573001112233', intakeAnswers: {} }, primaryDb);
    const firstJobDocs = (await primaryDb.collection('externalReminderJobs').get()).docs;
    expect(firstJobDocs).toHaveLength(1);
    const firstJobId = firstJobDocs[0].id;

    // Client reschedule
    const resProp = await createAppointmentRescheduleProposal({ uid: 'demo-client' }, business.id, {
      appointmentId: appointment.id,
      sourceRevision: 0,
      requestId: 'demo-res-client',
      selection: { dateKey: '2030-01-07', startTimeStr: '10:00', resourceId: 'demo-chair' },
    }, secondaryDb);
    const resConfirm = await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, secondaryDb);
    expect(resConfirm.appointment.rescheduleRevision).toBe(1);

    // Replay client reschedule confirm creates no extra job/quota
    await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, primaryDb);
    const jobsAfterClient = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterClient.size).toBe(2);
    const oldAfterClient = jobsAfterClient.docs.find(d => d.id === firstJobId)!.data() as ExternalReminderJob;
    const secondJobDoc = jobsAfterClient.docs.find(d => d.id !== firstJobId)!;
    expect(oldAfterClient.state).toBe('suppressed');
    expect((secondJobDoc.data() as ExternalReminderJob).state).toBe('pending');
    expect((secondJobDoc.data() as ExternalReminderJob).occurrence.sourceRevision).toBe(1);
    expect(((await primaryDb.collection('businesses').doc(business.id).get()).data() as Business).subscription.paidTrial?.appointmentsUsed).toBe(1);

    // Owner reschedule
    const source = await readOwnerRescheduleSource({ uid: 'demo-owner' }, business.id, appointment.id, primaryDb);
    const ownerProp = (await prepareOwnerReschedule({ uid: 'demo-owner' }, business.id, appointment.id, {
      ...source.expectation,
      requestId: 'demo-res-owner',
      selection: { dateKey: '2030-01-07', startTimeStr: '11:00', resourceId: 'demo-chair' },
    }, primaryDb)).proposal;
    await confirmOwnerReschedule({ uid: 'demo-owner' }, business.id, ownerProp.id, secondaryDb);
    await confirmOwnerReschedule({ uid: 'demo-owner' }, business.id, ownerProp.id, primaryDb);

    const jobsAfterOwner = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterOwner.size).toBe(3);
    expect((jobsAfterOwner.docs.find(d => d.id === secondJobDoc.id)!.data() as ExternalReminderJob).state).toBe('suppressed');
    const thirdJob = jobsAfterOwner.docs.find(d => d.id !== firstJobId && d.id !== secondJobDoc.id)!.data() as ExternalReminderJob;
    expect(thirdJob.state).toBe('pending');
    expect(thirdJob.occurrence.sourceRevision).toBe(2);
    expect(((await primaryDb.collection('businesses').doc(business.id).get()).data() as Business).subscription.paidTrial?.appointmentsUsed).toBe(1);
  }, 60000);

  it('preserves previous appointment and job on rollback, enforces paid_trial quota=1 race, and invalidates on attendance', async () => {
    const raceBusiness = await seedD1Scenario(primaryDb, {
      id: 'demo-s11-d1-race',
      slug: 'demo-s11-d1-race',
      subscription: {
        status: 'trial',
        trialEndsAt: 0,
        currentPeriodEndsAt: 0,
        paidTrial: { paymentId: 'demo-pay-race', activatedAt: now - 86_400_000, appointmentLimit: 10, appointmentsUsed: 9 },
      },
    });

    // Two competing confirmations for the 10th/last paid_trial slot -> exactly 1 appointment + 1 job (if demo-client wins)
    const [r1, r2] = await Promise.allSettled([
      createAppointment({ uid: 'demo-client', name: 'C1', email: 'demo-client@demo.test' }, raceBusiness.id, {
        dateKey: '2030-01-07', startTimeStr: '09:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112233', intakeAnswers: {},
      }, 'demo-race-1', primaryDb),
      createAppointment({ uid: 'demo-other-client', name: 'C2', email: 'demo-other-client@demo.test' }, raceBusiness.id, {
        dateKey: '2030-01-07', startTimeStr: '10:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112244', intakeAnswers: {},
      }, 'demo-race-2', secondaryDb),
    ]);
    expect([r1, r2].filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await primaryDb.collection('businesses').doc(raceBusiness.id).collection('appointments').get()).size).toBe(1);

    // Deterministic rollback & attendance check on demo-s11-d1
    const business = await seedD1Scenario(primaryDb);
    const createdAppt = await createAppointment({ uid: 'demo-client', name: 'C1', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07', startTimeStr: '09:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112233', intakeAnswers: {},
    }, 'demo-appt-roll', primaryDb);
    const jobsForAppt = (await primaryDb.collection('externalReminderJobs').where('businessId', '==', business.id).get()).docs;
    expect(jobsForAppt).toHaveLength(1);
    const jobDoc = jobsForAppt[0];

    const pause = pauseRead(primaryDb, path => Boolean(path?.startsWith('externalReminderJobs/')));
    const resProp = await createAppointmentRescheduleProposal({ uid: 'demo-client' }, business.id, {
      appointmentId: createdAppt.id,
      sourceRevision: 0,
      requestId: 'demo-rollback-res',
      selection: { dateKey: '2030-01-07', startTimeStr: '12:00', resourceId: 'demo-chair' },
    }, secondaryDb);
    const pendingConfirm = confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, pause.db);
    await pause.entered;
    try {
      await secondaryDb.collection('externalReminderJobs').doc(jobDoc.id).set({ broken: true });
    } finally {
      pause.release();
    }
    await expect(pendingConfirm).rejects.toMatchObject({ status: 503 });
    expect((await secondaryDb.collection('businesses').doc(business.id).collection('appointments').doc(createdAppt.id).get()).data()?.startTimeStr).toBe('09:00');
    await secondaryDb.collection('externalReminderJobs').doc(jobDoc.id).set(jobDoc.data());

    // Attendance completion invalidates job in same transaction; correction does not re-arm
    vi.mocked(Date.now).mockReturnValue(createdAppt.reservedUntilAt);
    await updateAppointmentAttendance({ uid: 'demo-owner' }, business.id, createdAppt.id, {
      requestId: 'demo-att-1',
      expectedRevision: 0,
      expectedRescheduleRevision: 0,
      expectedStatus: 'confirmed',
      status: 'completed',
    }, secondaryDb);
    const afterAtt = (await primaryDb.collection('externalReminderJobs').doc(jobDoc.id).get()).data() as ExternalReminderJob;
    expect(afterAtt.state).toBe('suppressed');
    expect(afterAtt.reason).toBe('appointment_completed');

    await updateAppointmentAttendance({ uid: 'demo-owner' }, business.id, createdAppt.id, {
      requestId: 'demo-att-2',
      expectedRevision: 1,
      expectedRescheduleRevision: 0,
      expectedStatus: 'completed',
      status: 'no_show',
      correctionReason: 'recording_error',
    }, primaryDb);
    const afterCorr = (await primaryDb.collection('externalReminderJobs').doc(jobDoc.id).get()).data() as ExternalReminderJob;
    expect(afterCorr.state).toBe('suppressed');
    expect(afterCorr.invalidatedAt).toBe(createdAppt.reservedUntilAt);
  }, 60000);

  it('composes atomically with S10 waitlist offers and leaves storage untouched when prepare flag is false', async () => {
    const f = await waitlistOffersFixture(primaryDb);
    for (const uid of [f.owner.uid, f.actor.uid, f.secondClient.uid]) {
      authUsers.set(uid, {
        uid,
        email: `${uid}@Demo.Test`,
        emailVerified: true,
        disabled: false,
        tokensValidAfterTime: new Date(now - 3_600_000).toUTCString(),
      });
    }
    await primaryDb.collection('businesses').doc(f.business.id).collection('externalReminderSettings').doc('current').set({
      version: 1,
      businessId: f.business.id,
      revision: 1,
      enabled: true,
      updatedAt: now - 1000,
      ownerUid: f.owner.uid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    });
    await saveExternalReminderPreference(makeActor(f.actor.uid), f.business.id, {
      requestId: 'demo-offer-pref',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);

    vi.stubEnv('SARIN_WAITLIST_OFFERS_ENABLED', 'true');
    const created = await createOwnerWaitlistOffer(f.owner, f.business.id, f.recordId, {
      requestId: 'demo-offer-create',
      entryId: f.record.request!.id,
      expectedWaitlistRevision: f.record.revision,
      expectedHeadRevision: 0,
      selection: { resourceId: f.business.resources[0].id, startTimeStr: '09:00' },
    }, primaryDb);
    await prepareClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { requestId: 'demo-offer-prop' }, primaryDb);
    const confirmed = await confirmClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { clientPhone: '573001112233', intakeAnswers: {} }, secondaryDb);
    expect(confirmed.replayed).toBe(false);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);

    // Replay does not duplicate job
    const replay = await confirmClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { clientPhone: '573001112233', intakeAnswers: {} }, primaryDb);
    expect(replay.replayed).toBe(true);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);

    // Prepare flag false leaves externalReminderJobs untouched on new booking
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    await createAppointment({ uid: f.secondClient.uid, name: 'Other', email: 'other@demo.test' }, f.business.id, {
      dateKey: '2030-01-08',
      startTimeStr: '09:00',
      serviceId: f.business.services[0].id,
      resourceId: f.business.resources[0].id,
      clientPhone: '573001112244',
      intakeAnswers: {},
    }, 'demo-flag-off-booking', primaryDb);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);
  }, 60000);

  function assertReadBeforeWrite(handle: Database): Database {
    return {
      collection: name => handle.collection(name),
      runTransaction: (callback, options) => handle.runTransaction(tx => {
        let wrote = false;
        const guardedTx = new Proxy(tx, {
          get(target, key) {
            if (key === 'get') {
              return (...args: unknown[]) => {
                if (wrote) throw new Error('READ_AFTER_WRITE_VIOLATION');
                return Reflect.apply(Reflect.get(target, key) as (...a: unknown[]) => unknown, target, args);
              };
            }
            if (key === 'set' || key === 'create' || key === 'update' || key === 'delete') {
              return (...args: unknown[]) => {
                wrote = true;
                return Reflect.apply(Reflect.get(target, key) as (...a: unknown[]) => unknown, target, args);
              };
            }
            return Reflect.get(target, key);
          },
        }) as Transaction;
        return callback(guardedTx);
      }, options),
    };
  }

  it('enforces read-before-write across S11/S07/S09/S10/Attendance and preserves in-app reminders with flags false and 0 external HTTP calls', async () => {
    const guardedPrimary = assertReadBeforeWrite(primaryDb);
    const guardedSecondary = assertReadBeforeWrite(secondaryDb);

    // Probe self-check: write followed by read must trigger READ_AFTER_WRITE_VIOLATION
    await expect(guardedPrimary.runTransaction(async tx => {
      tx.set(guardedPrimary.collection('businesses').doc('probe-rbw'), { id: 'probe-rbw' });
      await tx.get(guardedPrimary.collection('businesses').doc('probe-rbw'));
    })).rejects.toThrow('READ_AFTER_WRITE_VIOLATION');

    const business = await seedD1Scenario(guardedPrimary);
    const appt = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '573001112233',
      intakeAnswers: {},
    }, 'demo-rbw-create', guardedPrimary);

    const clientProp = await createAppointmentRescheduleProposal({ uid: 'demo-client' }, business.id, {
      appointmentId: appt.id,
      sourceRevision: 0,
      requestId: 'demo-rbw-client-res',
      selection: { dateKey: '2030-01-07', startTimeStr: '10:00', resourceId: 'demo-chair' },
    }, guardedSecondary);
    await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, clientProp.id, { clientPhone: null, intakeAnswers: {} }, guardedSecondary);

    const source = await readOwnerRescheduleSource({ uid: 'demo-owner' }, business.id, appt.id, guardedPrimary);
    const ownerProp = (await prepareOwnerReschedule({ uid: 'demo-owner' }, business.id, appt.id, {
      ...source.expectation,
      requestId: 'demo-rbw-owner-res',
      selection: { dateKey: '2030-01-07', startTimeStr: '11:00', resourceId: 'demo-chair' },
    }, guardedPrimary)).proposal;
    const ownerConfirm = await confirmOwnerReschedule({ uid: 'demo-owner' }, business.id, ownerProp.id, guardedSecondary);

    vi.mocked(Date.now).mockReturnValue(ownerConfirm.appointment.reservedUntilAt);
    await updateAppointmentAttendance({ uid: 'demo-owner' }, business.id, appt.id, {
      requestId: 'demo-rbw-att',
      expectedRevision: 0,
      expectedRescheduleRevision: 2,
      expectedStatus: 'confirmed',
      status: 'completed',
    }, guardedPrimary);

    // Flags off: in-app reminders, booking, reschedule, and cancel work with zero external fetch calls
    vi.mocked(Date.now).mockReturnValue(now);
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'false');

    const originalFetch = globalThis.fetch;
    const externalFetchCalls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.startsWith('http://127.0.0.1') && !url.startsWith('http://localhost')) {
        externalFetchCalls.push(url);
      }
      return originalFetch(input, init);
    });

    try {
      // Create an appointment within 24h (2030-01-01 12:00 COT = 17:00Z, 5h after now=12:00Z)
      const nearAppt = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
        dateKey: '2030-01-01',
        startTimeStr: '12:00',
        serviceId: 'demo-cut',
        resourceId: 'demo-chair',
        clientPhone: '573001112233',
        intakeAnswers: {},
      }, 'demo-flags-off-near', guardedPrimary);
      const jobsBefore = (await guardedPrimary.collection('externalReminderJobs').get()).size;

      await saveReminderPreference({ uid: 'demo-client' }, business.id, { enabled: true, expectedRevision: 0 }, guardedPrimary);
      const reminders = await readAppointmentReminders({ uid: 'demo-client' }, business.id, guardedPrimary);
      expect(reminders.reminders).toHaveLength(1);
      expect(reminders.reminders[0].appointmentId).toBe(nearAppt.id);

      const seen = await markAppointmentReminderSeen({ uid: 'demo-client' }, business.id, {
        appointmentId: nearAppt.id,
        sourceRevision: 0,
        sourceStartAt: nearAppt.startAt,
        offsetMinutes: 1440,
      }, guardedSecondary);
      expect(seen.reminder.seenAt).toBe(now);

      await cancelAppointment({ uid: 'demo-client' }, business.id, nearAppt.id, guardedPrimary);
      expect((await guardedPrimary.collection('externalReminderJobs').get()).size).toBe(jobsBefore);
      expect(externalFetchCalls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 60000);

  it('synthetic D1 backup and restore preserves settings, preferences, jobs/tombstones, receipts and quotas without leaking ciphertext or enabling execution', async () => {
    const contactSubkey = deriveContactSubkey()!;
    const payloadKey = deriveExternalEmailPayloadKey({ SARIN_EXTERNAL_EMAIL_CONTENT_KEY: CONTENT_KEY });
    const emailFp = computeEmailFingerprint('client@demo.test', contactSubkey);

    const backupBiz: Business = {
      ...demoBusiness,
      subscription: {
        status: 'trial',
        trialEndsAt: 0,
        currentPeriodEndsAt: 0,
        paidTrial: { paymentId: 'demo-pay-bk', activatedAt: recoveryNow - 86_400_000, appointmentLimit: 10, appointmentsUsed: 2 },
      },
    };
    const apptStart = recoveryNow + 48 * 3_600_000;
    const appt: Appointment = {
      id: 'demo-bk-appt',
      tenantId: backupBiz.id,
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      endTimeStr: '09:30',
      startAt: apptStart,
      endAt: apptStart + 1_800_000,
      reservedUntilAt: apptStart + 2_700_000,
      type: 'appointment',
      resourceId: 'demo-chair',
      serviceId: 'demo-cut',
      serviceName: 'Corte',
      price: 30000,
      client: { uid: 'demo-client', name: 'Cliente', email: 'client@demo.test', phone: '+573001112233', intakeAnswers: {} },
      status: 'confirmed',
      createdBy: 'sarin_client',
      createdAt: recoveryNow - 1000,
    };

    const settingsDoc = {
      version: 1,
      businessId: backupBiz.id,
      revision: 1,
      enabled: true,
      updatedAt: recoveryNow - 1000,
      ownerUid: backupBiz.ownerUid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    };
    const prefId = externalReminderPreferenceDocId(backupBiz.id, 'demo-client');
    const prefDoc = {
      version: 1,
      businessId: backupBiz.id,
      uid: 'demo-client',
      revision: 1,
      enabled: true,
      channel: 'email' as const,
      purpose: 'appointment_reminder' as const,
      offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES,
      emailFingerprint: emailFp,
      authCutoff: recoveryNow - 3_600_000,
      anchors: {
        account: { revision: 1, fingerprint: 'a'.repeat(64), receiptId: 'rcpt_acc' },
        business: { revision: 1, fingerprint: 'b'.repeat(64), receiptId: 'rcpt_biz' },
      },
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      acceptedAt: recoveryNow - 1000,
      updatedAt: recoveryNow - 1000,
    };

    const baseJob = (suffix: string, rev: number): ExternalReminderJob => {
      const occ = { appointmentId: `${appt.id}_${suffix}`, sourceRevision: rev, sourceStartAt: apptStart, offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES };
      const dueAt = apptStart - EXTERNAL_REMINDER_LEAD_MS;
      return {
        version: 1,
        businessId: backupBiz.id,
        appointmentId: occ.appointmentId,
        uid: 'demo-client',
        occurrence: occ,
        dueAt,
        expiresAt: dueAt + EXTERNAL_REMINDER_WINDOW_MS,
        state: 'pending',
        createdAt: recoveryNow - 500,
        updatedAt: recoveryNow - 500,
        nextAttemptAt: dueAt,
        attempts: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        invalidatedAt: null,
        firstAttemptAt: null,
        emailFingerprint: emailFp,
        authorityFingerprint: null,
        encryptedPayload: null,
        payloadHash: null,
        providerId: null,
        acceptedAt: null,
        checkAttempts: 0,
        nextCheckAt: null,
        reason: null,
        deliveryState: 'unverified',
        deliveryUpdatedAt: null,
        hadAmbiguousAttempt: false,
        payloadPurgeAt: null,
        purgeAt: apptStart + 30 * 86_400_000,
      };
    };

    const pendingJob = baseJob('pending', 0);
    const pendingId = externalReminderJobId(backupBiz.id, pendingJob.occurrence);

    const sendingBase = baseJob('sending', 0);
    const sendingId = externalReminderJobId(backupBiz.id, sendingBase.occurrence);
    const frozen = buildFrozenExternalEmail({
      from: 'Sarin <avisos@mail.example.test>',
      to: 'client@demo.test',
      origin: 'https://sarinbotsaas.pages.dev',
      businessSlug: backupBiz.slug,
    });
    const encrypted = encryptExternalReminderPayload(frozen, `externalReminderJobs/${sendingId}`, payloadKey);
    const sendingJob: ExternalReminderJob = {
      ...sendingBase,
      state: 'sending',
      nextAttemptAt: null,
      attempts: 1,
      leaseToken: 'secret-lease-token-sentinel',
      leaseExpiresAt: recoveryNow + 90_000,
      firstAttemptAt: recoveryNow - 100,
      authorityFingerprint: 'c'.repeat(64),
      encryptedPayload: encrypted,
      payloadHash: hashFrozenExternalEmail(frozen),
      payloadPurgeAt: sendingBase.expiresAt,
    };

    const acceptedJob: ExternalReminderJob = {
      ...baseJob('accepted', 0),
      state: 'accepted',
      nextAttemptAt: null,
      attempts: 1,
      firstAttemptAt: recoveryNow - 200,
      authorityFingerprint: 'c'.repeat(64),
      payloadHash: 'd'.repeat(64),
      providerId: 'resend_bk_1',
      acceptedAt: recoveryNow - 150,
      checkAttempts: 1,
      deliveryState: 'delivered',
      deliveryUpdatedAt: recoveryNow - 50,
    };
    const acceptedId = externalReminderJobId(backupBiz.id, acceptedJob.occurrence);

    const suppressedJob: ExternalReminderJob = {
      ...baseJob('suppressed', 0),
      state: 'suppressed',
      nextAttemptAt: null,
      invalidatedAt: recoveryNow - 10,
      reason: 'appointment_cancelled',
    };
    const suppressedId = externalReminderJobId(backupBiz.id, suppressedJob.occurrence);

    const unknownJob: ExternalReminderJob = {
      ...baseJob('unknown', 0),
      state: 'unknown',
      nextAttemptAt: null,
      attempts: 1,
      hadAmbiguousAttempt: true,
      reason: 'provider_ambiguous',
    };
    const unknownId = externalReminderJobId(backupBiz.id, unknownJob.occurrence);

    const cmdReceiptDoc = {
      version: 1,
      kind: 'command_receipt',
      purpose: 'preference',
      businessId: backupBiz.id,
      actorUid: 'demo-client',
      requestId: 'req-bk-pref-1',
      commandFingerprint: 'e'.repeat(64),
      applied: { requestId: 'req-bk-pref-1', revision: 1, commandFingerprint: 'e'.repeat(64) },
      createdAt: recoveryNow - 1000,
    };
    const budgetDoc = {
      version: 1,
      kind: 'daily_budget',
      dayUtc: '2026-11-02',
      scope: 'business',
      businessId: backupBiz.id,
      count: 3,
      limit: 20,
      updatedAt: recoveryNow - 100,
    };
    const runLeaseDoc = {
      version: 1,
      kind: 'run_lease',
      runId: 'run-bk-1',
      leaseToken: 'secret-run-lease-sentinel',
      acquiredAt: recoveryNow - 50,
      expiresAt: recoveryNow + 90_000,
      updatedAt: recoveryNow - 50,
    };

    const docs = [
      { path: `businesses/${backupBiz.id}`, data: backupBiz },
      { path: `businesses/${backupBiz.id}/appointments/${appt.id}`, data: appt },
      { path: `businesses/${backupBiz.id}/externalReminderSettings/current`, data: settingsDoc },
      { path: `businesses/${backupBiz.id}/externalReminderPreferences/${prefId}`, data: prefDoc },
      { path: `externalReminderJobs/${pendingId}`, data: pendingJob },
      { path: `externalReminderJobs/${sendingId}`, data: sendingJob },
      { path: `externalReminderJobs/${acceptedId}`, data: acceptedJob },
      { path: `externalReminderJobs/${suppressedId}`, data: suppressedJob },
      { path: `externalReminderJobs/${unknownId}`, data: unknownJob },
      { path: 'externalReminderControl/rcpt_bk_1', data: cmdReceiptDoc },
      { path: `externalReminderControl/${dailyBudgetDocId('2026-11-02', 'business', backupBiz.id)}`, data: budgetDoc },
      { path: 'externalReminderControl/dispatch', data: runLeaseDoc },
    ];

    // Fail-closed classification check: unexpected fields on all 4 S11 collections must throw D1_BACKUP_UNCLASSIFIED
    for (const [path, data] of [
      [`businesses/${backupBiz.id}/externalReminderSettings/current`, settingsDoc],
      [`businesses/${backupBiz.id}/externalReminderPreferences/${prefId}`, prefDoc],
      [`externalReminderJobs/${pendingId}`, pendingJob],
      ['externalReminderControl/rcpt_bk_1', cmdReceiptDoc],
    ] as const) {
      expect(() => classifyBackupDocument(path, { ...data, unexpectedSecret: 'PRIVATE' }, recoveryNow)).toThrow('D1_BACKUP_UNCLASSIFIED');
    }

    const sanitized = sanitizeBackupSql({
      sql: recoverySql(docs),
      now: recoveryNow,
      migrations: recoveryMigrations,
      sourceSha: recoverySha,
    });
    const sqlText = sanitized.sql.toString('utf8');
    expect(sqlText).not.toContain(encrypted.data);
    expect(sqlText).not.toContain('secret-lease-token-sentinel');
    expect(sqlText).not.toContain('secret-run-lease-sentinel');
    verifySanitizedSql(sanitized.sql, sanitized.sanitization);

    const backupDir = await mkdtemp(join(tmpdir(), 'sarin-s11-bk-'));
    try {
      await writeFile(join(backupDir, 'sarin-bot-data.sql'), sanitized.sql, { mode: 0o600 });
      await writeFile(join(backupDir, 'export-manifest.json'), JSON.stringify(sanitized.exportManifest), { mode: 0o600 });

      const manifest = recoveryManifest(sanitized.sanitization);
      let restoredRows = new Map<string, Record<string, unknown>>();
      const verified = await verifyD1Backup(backupDir, {
        expectedManifest: manifest,
        expected: { sourceSha: recoverySha, migrations: recoveryMigrationInventory(), protocols: { quota: 2 } },
        inspectLocal: async (local: { db: { prepare(sql: string): { all(): Promise<{ results: Array<{ path: string; data: string }> }> } } }) => {
          const all = await local.db.prepare('SELECT path, data FROM app_documents ORDER BY path').all();
          restoredRows = new Map(all.results.map(r => [r.path, JSON.parse(r.data) as Record<string, unknown>]));
        },
      });

      expect(verified.ok).toBe(true);
      expect(verified.integrity).toBe('ok');
      expect((restoredRows.get(`businesses/${backupBiz.id}`) as unknown as Business).subscription.paidTrial?.appointmentsUsed).toBe(2);
      expect(restoredRows.get(`businesses/${backupBiz.id}/appointments/${appt.id}`)).toEqual(appt);
      expect(restoredRows.get(`businesses/${backupBiz.id}/externalReminderSettings/current`)).toEqual(settingsDoc);
      expect(restoredRows.get(`businesses/${backupBiz.id}/externalReminderPreferences/${prefId}`)).toEqual(prefDoc);
      expect(restoredRows.get('externalReminderControl/rcpt_bk_1')).toEqual(cmdReceiptDoc);
      expect(restoredRows.get(`externalReminderControl/${dailyBudgetDocId('2026-11-02', 'business', backupBiz.id)}`)).toEqual(budgetDoc);

      // Restored jobs and run_lease are wrapped as non-executable backupControl with secrets scrubbed
      const restoredSending = restoredRows.get(`externalReminderJobs/${sendingId}`) as { backupControl: { version: number; executable: boolean }; value: ExternalReminderJob };
      expect(restoredSending.backupControl).toEqual({ version: 1, executable: false });
      expect(restoredSending.value.encryptedPayload).toBeNull();
      expect(restoredSending.value.leaseToken).toBeNull();
      expect(() => parseExternalReminderJob(restoredSending, { jobId: sendingId })).toThrow();

      const restoredAccepted = restoredRows.get(`externalReminderJobs/${acceptedId}`) as { backupControl: { executable: boolean }; value: ExternalReminderJob };
      expect(restoredAccepted.value.providerId).toBe('resend_bk_1');
      expect(restoredAccepted.value.deliveryState).toBe('delivered');

      const restoredSuppressed = restoredRows.get(`externalReminderJobs/${suppressedId}`) as { backupControl: { executable: boolean }; value: ExternalReminderJob };
      expect(restoredSuppressed.value.state).toBe('suppressed');
      expect(restoredSuppressed.value.invalidatedAt).toBe(recoveryNow - 10);

      const restoredUnknown = restoredRows.get(`externalReminderJobs/${unknownId}`) as { backupControl: { executable: boolean }; value: ExternalReminderJob };
      expect(restoredUnknown.value.state).toBe('unknown');
      expect(restoredUnknown.value.hadAmbiguousAttempt).toBe(true);

      const restoredLease = restoredRows.get('externalReminderControl/dispatch') as { backupControl: { executable: boolean }; value: { leaseToken: string | null } };
      expect(restoredLease.backupControl.executable).toBe(false);
      expect(restoredLease.value.leaseToken).toBeNull();
    } finally {
      await rm(backupDir, { recursive: true, force: true });
    }
  }, 60000);
});
