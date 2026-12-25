import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Database, DocumentReference, Query } from '@/lib/storage/types';
import { createCloudflareDatabase } from '@/lib/storage/database';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { saveExternalReminderPreference } from '@/lib/server/external-reminder-preferences';
import { joinWaitlist, waitlistDocumentId } from '@/lib/server/waitlist';
import { confirmClientWaitlistOffer, createOwnerWaitlistOffer, prepareClientWaitlistOffer, readClientWaitlistOffer } from '@/lib/server/waitlist-offers';
import { EXTERNAL_REMINDER_NOTICE_VERSION } from '../shared/external-appointment-reminders';
import { withAgendiaTransport } from './agendia-transport';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleBusiness, ownerRescheduleNow, ownerRescheduleSource, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { throw new Error('Use the isolated fixture only'); },
  getAdminAuth: () => ({ getUser: async (uid: string) => ({ uid, email: 'demo@example.test', emailVerified: true, disabled: false }) }),
}));

const client = { uid: 'demo-other-client', name: 'Demo' };
const businessId = ownerRescheduleBusiness.id;
const contact = { clientPhone: '573001112233', intakeAnswers: {} };
const request = { requestId: 'demo-prepare-terms' };
const rules = { minAdvanceMinutes: 60, maxHorizonDays: 14, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 };
const lastAllowed = ownerRescheduleSource.startAt - 60 * 60_000;
let now: number;

beforeEach(() => {
  now = ownerRescheduleNow;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_WAITLIST_OFFERS_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function offerFixture(db: Database) {
  const weeklySchedule = Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, { isOpen: true, intervals: [{ start: '09:00', end: '10:00' }] }]));
  const business = { ...ownerRescheduleBusiness, name: 'Demo', phoneWhatsApp: contact.clientPhone, weeklySchedule,
    subscription: { ...ownerRescheduleBusiness.subscription, status: 'trial' as const, currentPeriodEndsAt: 0 } };
  await seedOwnerRescheduleScenario(db, business);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(businessId)).set({
    version: 2, businessId, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  const ref = db.collection('businesses').doc(businessId), policy = ref.collection('bookingTimePolicies').doc('current');
  await policy.set({ version: 1, businessId, revision: 3, rules, updatedAt: now });
  const { serviceId, dateKey, resourceId, startTimeStr } = ownerRescheduleSource;
  const entry = await joinWaitlist(client, businessId, {
    requestId: 'demo-join-terms', expectedRevision: 0, case: { bookingRequestId: 'demo-case-terms', subjectKind: 'self' },
    serviceId: serviceId!, dateKey, resourceId,
  }, db);
  await ref.collection('appointments').doc(ownerRescheduleSource.id).delete();
  const created = await createOwnerWaitlistOffer({ uid: business.ownerUid }, businessId, waitlistDocumentId(client.uid, businessId), {
    requestId: 'demo-offer-terms', entryId: entry.request!.id, expectedWaitlistRevision: entry.revision, expectedHeadRevision: 0,
    selection: { resourceId, startTimeStr },
  }, db);
  const id = created.recovery.offer.id;
  return { id, ref, policy, prepare: (store = db) => prepareClientWaitlistOffer(client, businessId, id, request, store),
    confirm: (store = db) => confirmClientWaitlistOffer(client, businessId, id, contact, store) };
}

function memory() {
  return memoryFirestore({ 'serverSettings/bookingAdmissionProtocol': { version: 1, minimumReader: 2, introducedBySha: 'a'.repeat(40) } });
}

function afterRead(db: Database, hook: (path: string) => Promise<void> | void): Database {
  return { collection: name => db.collection(name), runTransaction: handler => db.runTransaction(tx => handler(new Proxy(tx, {
    get(target, key) {
      if (key !== 'get') return Reflect.get(target, key);
      return async (ref: DocumentReference | Query) => {
        const result = await target.get(ref as DocumentReference);
        if ('path' in ref) await hook(ref.path);
        return result;
      };
    },
  }))) };
}

it('commits the offered revision with one appointment, paid trial charge and reminder on independent D1, even after replay', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase(), f = await offerFixture(db);
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', Buffer.alloc(32, 4).toString('base64'));
    await f.ref.collection('externalReminderSettings').doc('current').set({
      version: 1, businessId, revision: 1, enabled: true, updatedAt: now, ownerUid: ownerRescheduleBusiness.ownerUid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    });
    await saveExternalReminderPreference({
      uid: client.uid, email: 'demo@example.test', email_verified: true, auth_time: Math.floor(now / 1000) - 60,
    } as DecodedIdToken, businessId, {
      requestId: 'demo-terms-pref', expectedRevision: 0, enabled: true, reviewed: true, noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    }, db);
    await f.prepare();
    const applied = await f.confirm();
    const terms = { version: 1, policyRevision: 3, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 };
    expect(applied.appointment.bookingTimeTerms).toEqual(terms);
    await f.policy.set({ version: 1, businessId, revision: 4, rules: { ...rules, cancelCutoffMinutes: 0 }, updatedAt: now });
    now += 700_000;
    expect(await f.confirm()).toEqual({ ...applied, replayed: true });
    const appointments = await f.ref.collection('appointments').get();
    expect(appointments.size).toBe(1);
    expect(appointments.docs[0].data().bookingTimeTerms).toEqual(terms);
    expect((await f.ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(2);
    const jobs = await db.collection('externalReminderJobs').get();
    expect(jobs.size).toBe(1);
    expect(jobs.docs[0].data()).toMatchObject({ appointmentId: applied.appointment.id, state: 'pending' });
  });
}, 45000);

it('never returns ready after a slow schedule read invalidates the waitlist availability projection', async () => {
  const { db, rows } = memory();
  now = lastAllowed;
  const f = await offerFixture(db), before = structuredClone([...rows]);
  let scheduleReads = 0;
  const result = await readClientWaitlistOffer(client, businessId, f.id, afterRead(db, path => {
    // Projection first, then validation of the persisted offer.
    if (path.endsWith('/resourceSchedulePolicies/current') && ++scheduleReads === 2) now = lastAllowed + 1;
  }));
  expect(result.usability).toBe('slot_unavailable');
  expect([...rows]).toEqual(before);
});

it('rechecks the lead time after proposal admission while the offer TTL is still open', async () => {
  const { db, rows } = memory();
  now = lastAllowed;
  const f = await offerFixture(db), before = structuredClone([...rows]);
  await expect(f.prepare(afterRead(db, path => {
    if (path.startsWith('serverSettings/booking_action_')) now = lastAllowed + 1;
  }))).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });
  expect([...rows]).toEqual(before);
});

it('rejects confirmation if the last reminder read consumes the last millisecond of lead time', async () => {
  const { db, rows } = memory();
  now = lastAllowed;
  const f = await offerFixture(db);
  await f.prepare();
  const before = structuredClone([...rows]);
  await expect(f.confirm(afterRead(db, path => {
    if (path.includes('/externalReminderPreferences/')) now = lastAllowed + 1;
  }))).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });
  expect([...rows]).toEqual(before);
});

it('rejects a concurrent policy revision on transaction retry without resolving the waitlist or spending a slot', async () => {
  const { db, rows } = memory();
  const f = await offerFixture(db);
  await f.prepare();
  const unchanged = () => structuredClone([...rows].filter(([path]) => path !== f.policy.path));
  const before = unchanged();
  let changed = false;
  await expect(f.confirm(afterRead(db, async path => {
    if (!changed && path.includes('/externalReminderPreferences/')) {
      changed = true;
      await f.policy.set({ version: 1, businessId, revision: 4, rules, updatedAt: now });
    }
  }))).rejects.toMatchObject({ status: 409, code: 'OFFER_CHANGED' });
  expect(changed).toBe(true);
  expect(unchanged()).toEqual(before);
});
