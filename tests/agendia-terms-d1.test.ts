import type { DecodedIdToken } from 'firebase-admin/auth';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DataCommand } from '../shared/data-protocol';
import { EXTERNAL_REMINDER_NOTICE_VERSION } from '../shared/external-appointment-reminders';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { saveOwnerBookingTimePolicy } from '@/lib/server/booking-time-rules';
import { createAppointment } from '@/lib/server/bookings';
import { toColombiaTimestamp } from '@/lib/sarin/calendar-time';
import { confirmBookingProposal, createBookingProposal } from '@/lib/server/booking-proposals';
import { saveExternalReminderPreference } from '@/lib/server/external-reminder-preferences';
import { withAgendiaTransport } from './agendia-transport';
import { ownerRescheduleBusiness, ownerRescheduleNow as now, ownerRescheduleSelection, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { throw new Error('Only the independent Miniflare database may be used'); },
  getAdminAuth: () => ({ getUser: async (uid: string) => ({ uid, email: uid + '@example.test', emailVerified: true, disabled: false }) }),
}));

const business: Business = {
  ...ownerRescheduleBusiness,
  subscription: { ...ownerRescheduleBusiness.subscription, status: 'trial', currentPeriodEndsAt: 0 },
};
// A different client owns the seed appointment, so opt-in cannot backfill a job for it.
const client = { uid: 'demo-other-client', email: 'demo-other-client@example.test', name: 'Demo' };
const selection = { ...ownerRescheduleSelection, serviceId: 'demo-cut' };
const contact = { clientPhone: '573001234567', intakeAnswers: {} };
const terms = { version: 1, policyRevision: 1, cancelCutoffMinutes: 60, rescheduleCutoffMinutes: 120 };
const businessPath = 'businesses/' + business.id;

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', Buffer.alloc(32, 4).toString('base64'));
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function changePolicy(db: Database, expectedRevision: number) {
  return saveOwnerBookingTimePolicy({ uid: business.ownerUid }, business.id, {
    requestId: 'policy-change-' + expectedRevision, expectedRevision, expectedBookingDataRevision: 1, reviewed: true,
    rules: {
      minAdvanceMinutes: 1440, maxHorizonDays: 14, rescheduleCutoffMinutes: 120,
      cancelCutoffMinutes: expectedRevision === 0 ? 60 : 240,
    },
  }, db);
}

async function seed() {
  const db = createCloudflareDatabase();
  await seedOwnerRescheduleScenario(db, business);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
    version: 2, businessId: business.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  await db.collection('businesses').doc(business.id).collection('externalReminderSettings').doc('current').set({
    version: 1, businessId: business.id, revision: 1, enabled: true, updatedAt: now, ownerUid: business.ownerUid,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
  });
  const issued = Math.floor(now / 1000) - 60;
  const token: DecodedIdToken = {
    ...client, sub: client.uid, aud: 'agendia-test', iss: 'https://securetoken.google.com/agendia-test',
    email_verified: true, auth_time: issued, iat: issued, exp: issued + 3600,
    firebase: { identities: { email: [client.email] }, sign_in_provider: 'google.com' },
  };
  await saveExternalReminderPreference(token, business.id, {
    requestId: 'demo-terms-pref', expectedRevision: 0, enabled: true, noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION, reviewed: true,
  }, db);
  await changePolicy(db, 0);
  return db;
}

async function verifyEffects(db: Database, appointmentId?: string) {
  const ref = db.collection('businesses').doc(business.id);
  // The seed contains a historical appointment and one consumed trial slot.
  const count = appointmentId ? 2 : 1;
  expect((await ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(count);
  expect((await ref.collection('appointments').get()).size).toBe(count);
  const reminders = await db.collection('externalReminderJobs').get();
  expect(reminders.size).toBe(appointmentId ? 1 : 0);
  if (appointmentId) {
    expect((await ref.collection('appointments').doc(appointmentId).get()).data()?.bookingTimeTerms).toEqual(terms);
    expect(reminders.docs[0].data()).toMatchObject({ appointmentId, state: 'pending' });
  }
}

it.each(['direct', 'assisted'] as const)('commits %s terms, one trial slot and one job together, then recovers the original agreement', async channel => {
  await withAgendiaTransport(async () => {
    const db = await seed();
    const proposal = channel === 'assisted' ? await createBookingProposal(client, business.id, selection, 'assisted-agreement', db) : null;
    const book = () => proposal
      ? confirmBookingProposal(client, business.id, proposal.id, contact, db)
      : createAppointment(client, business.id, { ...selection, ...contact }, 'direct-agreement', db);
    const fetchLocal = globalThis.fetch;
    const commits: string[][] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const command: DataCommand = JSON.parse(String(init.body));
      const response = await fetchLocal(url, init);
      if (response.ok && command.action === 'commit') commits.push(command.writes.map(write => write.path));
      return response;
    });
    const booked = await book();
    expect(booked.bookingTimeTerms).toEqual(terms);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toEqual(expect.arrayContaining([
      businessPath, businessPath + '/appointments/' + booked.id, 'publicBusinesses/' + business.slug,
      expect.stringMatching(/^externalReminderJobs\//),
      ...(proposal ? ['bookingProposals/' + proposal.id] : []),
    ]));
    await changePolicy(db, 1);
    const writes = commits.length;
    vi.mocked(Date.now).mockReturnValue(now + 20 * 60_000);
    expect(await book()).toEqual(booked);
    expect(commits).toHaveLength(writes);
    await verifyEffects(db, booked.id);
  });
}, 45_000);

it('rejects a stale assisted proposal after a competing D1 writer changes only the cancellation cutoff', async () => {
  await withAgendiaTransport(async () => {
    const db = await seed();
    const proposal = await createBookingProposal(client, business.id, selection, 'competing-policy-edit', db);
    const ref = db.collection('bookingProposals').doc(proposal.id);
    const initial = (await ref.get()).data();
    expect(proposal).not.toHaveProperty('bookingTimeBinding');
    expect(initial?.bookingTimeBinding).toMatchObject({ version: 1, policyRevision: 1, policyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const fetchLocal = globalThis.fetch;
    let raced = false, conflicted = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const command: DataCommand = JSON.parse(String(init.body));
      if (!raced && command.action === 'commit' && command.writes.some(write => write.path.startsWith(businessPath + '/appointments/'))) {
        raced = true;
        await changePolicy(createCloudflareDatabase(), 1);
        const response = await fetchLocal(url, init);
        conflicted = response.status === 409;
        return response;
      }
      return fetchLocal(url, init);
    });
    const confirm = () => confirmBookingProposal(client, business.id, proposal.id, contact, db);
    await expect(confirm()).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
    expect(conflicted).toBe(true);
    await expect(confirm()).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
    expect((await ref.get()).data()).toEqual(initial);
    await verifyEffects(db);
  });
}, 45_000);

it.each(['direct', 'assisted'] as const)('rechecks %s validity after the final reminder read before writing anything', async channel => {
  await withAgendiaTransport(async () => {
    const db = await seed();
    const lastStart = toColombiaTimestamp(selection.dateKey, selection.startTimeStr) - 1440 * 60_000;
    if (channel === 'direct') vi.mocked(Date.now).mockReturnValue(lastStart);
    const proposal = channel === 'assisted' ? await createBookingProposal(client, business.id, selection, 'proposal-deadline', db) : null;
    const fetchLocal = globalThis.fetch;
    let elapsed = false, commits = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const command: DataCommand = JSON.parse(String(init.body));
      const response = await fetchLocal(url, init);
      if (command.action === 'commit') commits++;
      if (command.action === 'read' && command.read.path.startsWith('externalReminderJobs/')) {
        elapsed = true;
        vi.mocked(Date.now).mockReturnValue(proposal ? proposal.expiresAt : lastStart + 1);
      }
      return response;
    });
    const result = proposal
      ? confirmBookingProposal(client, business.id, proposal.id, contact, db)
      : createAppointment(client, business.id, { ...selection, ...contact }, 'direct-deadline', db);
    await expect(result).rejects.toMatchObject({ status: 409, code: proposal ? 'BOOKING_PROPOSAL_EXPIRED' : 'BOOKING_ADVANCE_REQUIRED' });
    expect(elapsed).toBe(true);
    expect(commits).toBe(0);
    await verifyEffects(db);
  });
}, 45_000);
