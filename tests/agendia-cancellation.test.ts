import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Appointment } from '@/types/firestore';
import type { DataCommand } from '../shared/data-protocol';
import { EXTERNAL_REMINDER_LEAD_MS, EXTERNAL_REMINDER_WINDOW_MS, type ExternalReminderJob } from '../shared/external-appointment-reminders';
import { externalReminderJobId, externalReminderOccurrenceForAppointment, EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS } from '@/lib/server/external-reminder-jobs';
import { prepareOwnerReschedule, readOwnerRescheduleSource, confirmOwnerReschedule } from '@/lib/server/owner-rescheduling';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { createManualBlock } from '@/lib/server/bookings';
import { GET } from '@/app/api/businesses/[id]/appointments/[appointmentId]/cancellation/route';
import { PATCH } from '@/app/api/businesses/[id]/appointments/route';
import { createCloudflareDatabase } from '@/lib/storage/database';
import { withAgendiaTransport } from './agendia-transport';
import {
  ownerRescheduleActor as owner, ownerRescheduleBusiness as business, ownerRescheduleNow as now,
  ownerRescheduleSource as source, ownerRescheduleSelection as selection, seedOwnerRescheduleScenario,
} from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => createCloudflareDatabase() }));
vi.mock('@/lib/server/auth', () => ({
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const command = {
  appointmentId: source.id, requestId: 'demo-cancel-request', reviewed: true, reason: 'client_requested',
  expectedStartAt: source.startAt, expectedRescheduleRevision: 0, expectedAttendanceRevision: 0,
} as const;
const path = (id: string) => 'https://demo.invalid/api/businesses/' + id + '/appointments';

function patch(body: object, uid = owner.uid, id = business.id) {
  return PATCH(new Request(path(id), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'x-demo-uid': uid }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

function readReceipt(uid = owner.uid, id = business.id, query = '?requestId=' + command.requestId) {
  return GET(new Request(path(id) + '/' + source.id + '/cancellation' + query, {
    headers: { 'x-demo-uid': uid },
  }), { params: Promise.resolve({ id, appointmentId: source.id }) });
}

function pendingReminder(appointment: Appointment = source): ExternalReminderJob {
  const occurrence = externalReminderOccurrenceForAppointment(appointment);
  const dueAt = occurrence.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS;
  return {
    version: 1, businessId: business.id, appointmentId: source.id, uid: source.client!.uid,
    occurrence, dueAt, expiresAt: dueAt + EXTERNAL_REMINDER_WINDOW_MS, state: 'pending',
    createdAt: now, updatedAt: now, nextAttemptAt: dueAt, attempts: 0,
    leaseToken: null, leaseExpiresAt: null, invalidatedAt: null, firstAttemptAt: null,
    authorityFingerprint: null, encryptedPayload: null, payloadHash: null, providerId: null, acceptedAt: null,
    checkAttempts: 0, nextCheckAt: null, reason: null, deliveryState: 'unverified', deliveryUpdatedAt: null,
    hadAmbiguousAttempt: false, payloadPurgeAt: null, purgeAt: appointment.startAt + EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS,
  };
}

// Deterministic overlap. Run the second transaction after the first has staged all writes,
// then pass the stale commit to the real local Worker so the normal revision retry runs.
function interleave(other: () => Promise<void>, target = '/cancellationEvents/') {
  const local = globalThis.fetch;
  const results: number[] = [];
  let armed = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const data: DataCommand = JSON.parse(String(init.body));
    if (armed && data.action === 'commit' && data.writes.some(item => item.path.includes(target))) {
      armed = false;
      await other();
      const response = await local(url, init);
      results.push(response.status);
      return response;
    }
    return local(url, init);
  });
  return results;
}

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('requires owner review and rejects free text and stale expectations without changing the source', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    await seedOwnerRescheduleScenario(db);
    const ref = db.collection('businesses').doc(business.id);
    const legacy = await patch({ appointmentId: source.id });
    expect(legacy.status).toBe(409);
    expect(await legacy.json()).toMatchObject({ code: 'CANCEL_REVIEW_REQUIRED' });
    for (const override of [{ reviewed: false }, { reason: 'other' }, { note: 'demo' }, { requestId: 'bad' }, { expectedStartAt: undefined }]) {
      expect((await patch({ ...command, ...override })).status).toBe(400);
    }
    expect((await patch(command, source.client!.uid)).status).toBe(403);
    for (const override of [{ expectedRescheduleRevision: 1 }, { expectedAttendanceRevision: 1 }, { expectedStartAt: source.startAt + 1 }]) {
      const stale = await patch({ ...command, ...override });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: 'CANCEL_SOURCE_CHANGED' });
    }
    expect((await ref.collection('appointments').doc(source.id).get()).data()).toEqual(source);
    expect((await ref.collection('cancellationEvents').get()).size).toBe(0);
    expect((await ref.collection('bookingLocks').get()).size).toBe(0);
  });
}, 45_000);

it('commits one event and suppresses the pending job exactly once when two reviewed cancellations overlap', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    await seedOwnerRescheduleScenario(db);
    const ref = db.collection('businesses').doc(business.id);
    const reminder = pendingReminder();
    const job = db.collection('externalReminderJobs').doc(externalReminderJobId(business.id, reminder.occurrence));
    await job.set(reminder);
    const receipt = { ...command, businessId: business.id, recordedAt: now };
    const expected = { appointment: { ...source, status: 'cancelled_by_owner' }, receipt };
    const collisions = interleave(async () => {
      const winner = await patch(command);
      expect(winner.status).toBe(200);
      expect(winner.headers.get('cache-control')).toContain('no-store');
      expect(await winner.json()).toEqual(expected);
    });
    const loser = await patch({ ...command, requestId: 'demo-loser-0001', reason: 'business_unavailable' });
    expect(collisions).toEqual([409]);
    expect(loser.status).toBe(409);
    vi.mocked(Date.now).mockReturnValue(now + 120000);
    expect(await (await patch(command)).json()).toEqual(expected);
    const reuse = await patch({ ...command, reason: 'booking_error' });
    expect(reuse.status).toBe(409);
    expect(await reuse.json()).toMatchObject({ code: 'CANCEL_REQUEST_REUSED' });
    const events = await ref.collection('cancellationEvents').get();
    expect(events.size).toBe(1);
    expect(events.docs[0].data()).toEqual({ ...receipt, version: 1, actorUid: owner.uid });
    expect((await ref.collection('appointments').doc(source.id).get()).data()).toEqual(expected.appointment);
    const locks = await ref.collection('bookingLocks').get();
    expect(locks.docs.map(row => row.data().version)).toEqual([1, 1]);
    expect((await job.get()).data()).toMatchObject({ state: 'suppressed', reason: 'appointment_cancelled',
      invalidatedAt: now, attempts: 0, nextAttemptAt: null, providerId: null });
    expect((await ref.get()).data()?.subscription).toEqual(business.subscription);
    const result = await readReceipt();
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(await result.json()).toEqual({ receipt });
    expect(await (await readReceipt(owner.uid, business.id, '?requestId=demo-loser-0001')).json()).toEqual({ receipt: null });
    for (const query of ['', '?requestId=bad', '?requestId=demo-first&requestId=demo-second', '?requestId=demo-first&extra=1']) {
      expect((await readReceipt(owner.uid, business.id, query)).status).toBe(400);
    }
    expect((await readReceipt(source.client!.uid)).status).toBe(403);
    const other = db.collection('businesses').doc('demo-other');
    await other.set({ ...business, id: other.id, slug: other.id, ownerUid: 'demo-other-owner' });
    expect((await readReceipt(owner.uid, other.id)).status).toBe(403);
    expect(await (await readReceipt('demo-other-owner', other.id)).json()).toEqual({ receipt: null });
    await ref.set({ ...business, ownerUid: 'demo-new-owner' });
    expect((await readReceipt()).status).toBe(403);
    expect((await patch(command)).status).toBe(403);
    expect(await (await readReceipt('demo-new-owner')).json()).toEqual({ receipt: null });
  });
}, 45_000);

it.each(['reschedule', 'revoke'] as const)('discards the staged cancellation if %s wins before commit', async race => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    await seedOwnerRescheduleScenario(db);
    const ref = db.collection('businesses').doc(business.id);
    let competingWrite = async () => { await ref.set({ ...business, ownerUid: 'demo-new-owner' }); };
    if (race === 'reschedule') {
      await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
        version: 2, businessId: business.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
        status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
      });
      const current = await readOwnerRescheduleSource(owner, business.id, source.id, db);
      const { proposal } = await prepareOwnerReschedule(owner, business.id, source.id, {
        ...current.expectation, requestId: 'demo-schedule-move', selection,
      }, db);
      competingWrite = async () => { await confirmOwnerReschedule(owner, business.id, proposal.id, db); };
    }
    const collisions = interleave(competingWrite);
    const response = await patch(command);
    expect(collisions).toEqual([409]);
    expect(response.status).toBe(race === 'reschedule' ? 409 : 403);
    expect((await ref.collection('cancellationEvents').get()).size).toBe(0);
    const stored = (await ref.collection('appointments').doc(source.id).get()).data();
    if (race === 'reschedule') expect(stored).toMatchObject({ ...selection, status: 'confirmed', rescheduleRevision: 1 });
    else expect(stored).toEqual(source);
  });
}, 45_000);

it('preserves the client and block payloads, checks the exact client cutoff after the job read and sends nothing', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    await seedOwnerRescheduleScenario(db);
    const ref = db.collection('businesses').doc(business.id);
    const block = await createManualBlock(owner, business.id, { ...selection, endTimeStr: '10:30', requestId: 'demo-block-request' }, db);
    expect(await (await patch({ appointmentId: block.id })).json()).toEqual({ appointment: { ...block, status: 'cancelled_by_owner' } });
    const appointment = { ...source, bookingTimeTerms: { version: 1, policyRevision: 1, cancelCutoffMinutes: 60, rescheduleCutoffMinutes: 0 } };
    const target = ref.collection('appointments').doc(source.id);
    await target.set(appointment);
    const deadline = source.startAt - 3600000, body = { appointmentId: source.id };
    vi.mocked(Date.now).mockReturnValue(deadline - 1);
    let crossed = false;
    const local = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      const result = await local(url, init);
      if (!crossed && data.action === 'read' && data.read.path.startsWith('externalReminderJobs/')) {
        crossed = true;
        vi.mocked(Date.now).mockReturnValue(deadline);
      }
      return result;
    });
    const late = await patch(body, source.client!.uid);
    expect(crossed).toBe(true);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: 'CLIENT_CANCEL_DEADLINE_PASSED' });
    expect((await target.get()).data()).toEqual(appointment);
    vi.mocked(Date.now).mockReturnValue(deadline - 1);
    const expected = { appointment: { ...appointment, status: 'cancelled_by_client' } };
    expect(await (await patch(body, source.client!.uid)).json()).toEqual(expected);
    expect(await (await patch(body, source.client!.uid)).json()).toEqual(expected);
    expect((await ref.collection('cancellationEvents').get()).size).toBe(0);
  });
}, 45_000);

it('rejects a stale client cancellation after the owner moves the appointment during the D1 commit', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase(), uid = source.client!.uid;
    await seedOwnerRescheduleScenario(db);
    const ref = db.collection('businesses').doc(business.id);
    const body = { appointmentId: source.id, expectedStartAt: source.startAt, expectedRescheduleRevision: 0 };
    for (const invalid of [{ expectedStartAt: undefined }, { expectedRescheduleRevision: undefined },
      { expectedRescheduleRevision: -1 }, { expectedStartAt: 0 }]) {
      expect((await patch({ ...body, ...invalid }, uid)).status).toBe(400);
    }
    expect((await patch(body, 'demo-other-client')).status).toBe(403);
    expect((await patch(body, owner.uid)).status).toBe(409);
    await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
      version: 2, businessId: business.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
      status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
    });
    const current = await readOwnerRescheduleSource(owner, business.id, source.id, db);
    const { proposal } = await prepareOwnerReschedule(owner, business.id, source.id, {
      ...current.expectation, requestId: 'demo-client-cancel-race', selection,
    }, db);
    const collisions = interleave(async () => {
      const { appointment } = await confirmOwnerReschedule(owner, business.id, proposal.id, db);
      const job = pendingReminder(appointment);
      await db.collection('externalReminderJobs').doc(externalReminderJobId(business.id, job.occurrence)).set(job);
    }, '/appointments/');
    const response = await patch(body, uid);
    expect(collisions).toEqual([409]);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CANCEL_SOURCE_CHANGED' });
    const target = ref.collection('appointments').doc(source.id);
    const moved = (await target.get()).data() as Appointment;
    expect(moved).toMatchObject({ ...selection, status: 'confirmed', rescheduleRevision: 1 });
    expect((await patch({ ...body, expectedStartAt: moved.startAt }, uid)).status).toBe(409);
    expect((await patch({ ...body, expectedRescheduleRevision: 1 }, uid)).status).toBe(409);
    const job = pendingReminder(moved);
    const jobRef = db.collection('externalReminderJobs').doc(externalReminderJobId(business.id, job.occurrence));
    expect((await jobRef.get()).data()).toEqual(job);
    const reviewed = { ...body, expectedStartAt: moved.startAt, expectedRescheduleRevision: 1 };
    const expected = { appointment: { ...moved, status: 'cancelled_by_client' } };
    expect(await (await patch(reviewed, uid)).json()).toEqual(expected);
    vi.mocked(Date.now).mockReturnValue(moved.startAt + 1);
    expect(await (await patch(reviewed, uid)).json()).toEqual(expected);
    expect((await jobRef.get()).data()).toMatchObject({ state: 'suppressed', reason: 'appointment_cancelled', invalidatedAt: now });
    expect((await ref.collection('cancellationEvents').get()).size).toBe(0);
  });
}, 45_000);
