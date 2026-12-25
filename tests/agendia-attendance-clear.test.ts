import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, PATCH } from '@/app/api/businesses/[id]/appointments/[appointmentId]/attendance/route';
import { PATCH as cancel } from '@/app/api/businesses/[id]/appointments/route';
import { appointmentAttendanceCommandSchema, appointmentAttendanceEventSchema, assertAttendanceTransition } from '@/lib/appointment-attendance';
import type { DataCommand } from '../shared/data-protocol';
import { EXTERNAL_REMINDER_LEAD_MS, EXTERNAL_REMINDER_WINDOW_MS, type ExternalReminderJob } from '../shared/external-appointment-reminders';
import { externalReminderJobId, externalReminderOccurrenceForAppointment, EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS,
  finalizeAcceptedExternalReminderJob, parseExternalReminderJob } from '@/lib/server/external-reminder-jobs';
import { createCloudflareDatabase } from '@/lib/storage/database';
import { attendanceAppointment as source, attendanceBusiness as business, attendanceCommand as initial,
  attendanceFixture, attendanceNow as end, attendanceOwner as owner } from './appointment-attendance-contract';
import { withAgendiaTransport } from './agendia-transport';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => createCloudflareDatabase() }));
vi.mock('@/lib/server/auth', () => ({
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const clear = {
  ...initial, expectedRevision: 1, requestId: 'demo-clear-outcome', expectedStatus: 'completed',
  status: 'confirmed', correctionReason: 'recording_error',
} as const;
const context = { params: Promise.resolve({ id: business.id, appointmentId: source.id }) };
const base = 'https://demo.invalid/api/businesses/' + business.id + '/appointments';
const route = base + '/' + source.id + '/attendance';
function request(url: string, uid: string, body?: object) {
  return new Request(url, {
    method: body ? 'PATCH' : 'GET', headers: { 'Content-Type': 'application/json', 'x-demo-uid': uid },
    body: body && JSON.stringify(body),
  });
}
const patch = (body: object, uid = owner.uid) => PATCH(request(route, uid, body), context);
const history = (uid = owner.uid) => GET(request(route, uid), context);

const cancellation = {
  appointmentId: source.id, requestId: 'demo-cancel-after-clear', reason: 'booking_error', reviewed: true,
  expectedStartAt: source.startAt, expectedRescheduleRevision: 0, expectedAttendanceRevision: 2,
};
const cancelVisit = (expectedAttendanceRevision: number) => cancel(request(base, owner.uid, {
  ...cancellation, expectedAttendanceRevision,
}), context);

function reminderBeforeAttendance(): ExternalReminderJob {
  const occurrence = externalReminderOccurrenceForAppointment(source);
  const dueAt = source.startAt - EXTERNAL_REMINDER_LEAD_MS;
  return {
    version: 1, businessId: business.id, appointmentId: source.id, uid: source.client!.uid,
    occurrence, dueAt, expiresAt: dueAt + EXTERNAL_REMINDER_WINDOW_MS, state: 'pending',
    createdAt: source.createdAt, updatedAt: source.createdAt, nextAttemptAt: dueAt, attempts: 0,
    leaseToken: null, leaseExpiresAt: null, invalidatedAt: null, firstAttemptAt: null,
    authorityFingerprint: null, encryptedPayload: null, payloadHash: null, providerId: null, acceptedAt: null,
    checkAttempts: 0, nextCheckAt: null, reason: null, deliveryState: 'unverified', deliveryUpdatedAt: null,
    hadAmbiguousAttempt: false, payloadPurgeAt: null, purgeAt: source.startAt + EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS,
  };
}

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.spyOn(Date, 'now').mockReturnValue(end);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['completed', 'no_show'] as const)('requires a reviewed %s and its saved reserved end, including the buffer', status => {
  const command = appointmentAttendanceCommandSchema.parse({ ...clear, expectedStatus: status });
  const marked = { ...source, status, attendance: { revision: 1, lastEventId: 'demo-event' } };
  for (const time of [marked.endAt, end - 1]) {
    expect(() => assertAttendanceTransition(marked, command, time)).toThrow(expect.objectContaining({ code: 'ATTENDANCE_TOO_EARLY' }));
  }
  expect(() => assertAttendanceTransition(marked, command, end)).not.toThrow();
  for (const override of [{ correctionReason: undefined }, { correctionReason: 'other' }, { expectedRevision: 0 },
    { expectedStatus: 'confirmed' }, { expectedStatus: 'confirmed', correctionReason: undefined }]) {
    expect(appointmentAttendanceCommandSchema.safeParse({ ...command, ...override }).success).toBe(false);
  }
});

it.each(['completed', 'no_show'] as const)('clears %s once, preserves its agreement and private history through cancellation, never rearms reminders', async status => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    const { appointmentRef, businessRef } = await attendanceFixture(db);
    const original = { ...source, bookingTimeTerms: { version: 1, policyRevision: 4, cancelCutoffMinutes: 120, rescheduleCutoffMinutes: 60 } };
    await appointmentRef.set(original);
    const job = reminderBeforeAttendance();
    const jobs = db.collection('externalReminderJobs');
    const jobRef = jobs.doc(externalReminderJobId(business.id, job.occurrence));
    await jobRef.set(job);
    const marked = await patch({ ...initial, status });
    expect(marked.status).toBe(200);
    const suppressed = (await jobRef.get()).data();
    expect(suppressed).toMatchObject({ state: 'suppressed', invalidatedAt: end, providerId: null, attempts: 0, nextAttemptAt: null });
    const before = (await appointmentRef.get()).data();
    const command = { ...clear, expectedStatus: status };
    expect((await patch(command, source.client!.uid)).status).toBe(403);
    expect((await patch({ ...command, correctionReason: undefined })).status).toBe(400);
    expect((await patch({ ...command, expectedRevision: 0 })).status).toBe(400);
    for (const delta of [{ expectedRevision: 2 }, { expectedRescheduleRevision: 1 }, { expectedStatus: status === 'completed' ? 'no_show' : 'completed' }]) {
      const result = await patch({ ...command, ...delta });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ code: 'ATTENDANCE_SOURCE_CHANGED' });
    }
    expect((await appointmentRef.get()).data()).toEqual(before);
    expect((await businessRef.collection('attendanceEvents').get()).size).toBe(1);
    const response = await patch(command);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const result = await response.json();
    expect(result).toMatchObject({ applied: { status: 'confirmed', requestId: command.requestId, revision: 2, recordedAt: end }, replayed: false });
    expect(result.appointment).toEqual({ ...original, attendance: { revision: 2, lastEventId: result.applied.eventId } });
    vi.mocked(Date.now).mockReturnValue(end + 60000);
    expect(await (await patch(command)).json()).toEqual({ ...result, replayed: true });
    expect((await patch({ ...command, status: status === 'completed' ? 'no_show' : 'completed' })).status).toBe(409);
    const historyResponse = await history();
    expect(historyResponse.status).toBe(200);
    expect(historyResponse.headers.get('cache-control')).toContain('no-store');
    const { events } = await historyResponse.json();
    expect(events).toMatchObject([
      { sequence: 2, previousStatus: status, status: 'confirmed', reason: 'recording_error', legacyPreviousOutcome: false },
      { sequence: 1, previousStatus: 'confirmed', status, reason: 'initial', legacyPreviousOutcome: false },
    ]);
    expect(appointmentAttendanceEventSchema.safeParse(events[0]).success).toBe(true);
    expect(appointmentAttendanceEventSchema.safeParse({ ...events[0], sequence: 1, legacyPreviousOutcome: true }).success).toBe(false);
    expect((await history(source.client!.uid)).status).toBe(403);
    expect((await cancel(request(base, source.client!.uid, { appointmentId: source.id }), context)).status).toBe(409);
    expect((await cancelVisit(1)).status).toBe(409);
    const cancelled = await cancelVisit(2);
    expect(cancelled.status).toBe(200);
    const saved = (await cancelled.json()).appointment;
    expect(saved).toEqual({ ...result.appointment, status: 'cancelled_by_owner' });
    expect(await (await history()).json()).toEqual({ appointment: saved, events, nextBeforeRevision: null });
    expect(await (await patch(command)).json()).toEqual({ appointment: saved, applied: result.applied, replayed: true });
    expect((await patch({ ...initial, requestId: 'demo-after-cancellation', expectedRevision: 2 })).status).toBe(409);
    expect((await appointmentRef.get()).data()).toEqual(saved);
    expect((await businessRef.collection('attendanceEvents').get()).size).toBe(2);
    expect((await businessRef.collection('cancellationEvents').get()).size).toBe(1);
    expect((await businessRef.get()).data()?.subscription).toEqual(business.subscription);
    expect((await jobs.get()).size).toBe(1);
    expect((await jobRef.get()).data()).toEqual(suppressed);
  });
}, 45_000);

it('keeps a late provider acceptance obsolete after clearing a no-show and never queues another attempt', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    const { appointmentRef } = await attendanceFixture(db);
    const pending = reminderBeforeAttendance();
    const sending: ExternalReminderJob = {
      ...pending, state: 'sending', createdAt: pending.dueAt - 60_000, updatedAt: pending.dueAt,
      firstAttemptAt: pending.dueAt, attempts: 1, nextAttemptAt: null,
      leaseToken: 'demo-in-flight', leaseExpiresAt: pending.dueAt + 90_000,
      authorityFingerprint: 'f'.repeat(64), payloadHash: 'a'.repeat(64), payloadPurgeAt: pending.expiresAt,
      encryptedPayload: { version: 1, iv: 'A'.repeat(16), tag: 'B'.repeat(22), data: 'CIPHERTEXT' },
    };
    await appointmentRef.set({ ...source, createdAt: sending.createdAt });
    const jobs = db.collection('externalReminderJobs');
    const jobId = externalReminderJobId(business.id, sending.occurrence);
    const jobRef = jobs.doc(jobId);
    await jobRef.set(sending);
    expect((await patch({ ...initial, status: 'no_show' })).status).toBe(200);
    const invalidated = { ...sending, updatedAt: end, invalidatedAt: end, reason: 'appointment_no_show' };
    expect((await jobRef.get()).data()).toEqual(invalidated);

    vi.mocked(Date.now).mockReturnValue(end + 1000);
    const command = { ...clear, expectedStatus: 'no_show' };
    expect((await patch(command)).status).toBe(200);
    expect((await appointmentRef.get()).data()?.status).toBe('confirmed');
    const live = parseExternalReminderJob((await jobRef.get()).data(), { jobId });
    expect(live).toEqual(invalidated);
    // Even if the original occurrence looks current again, the first invalidation wins.
    const accepted = finalizeAcceptedExternalReminderJob(live, 'demo-late-200', end + 2000, {
      sourceCurrent: true, authorityCurrent: true, verifiable: true,
    });
    expect(accepted).toMatchObject({
      state: 'accepted_obsolete', invalidatedAt: end, reason: 'appointment_no_show', providerId: 'demo-late-200',
      attempts: 1, nextAttemptAt: null, leaseToken: null, leaseExpiresAt: null, encryptedPayload: null, payloadPurgeAt: null,
    });
    await jobRef.set(accepted);
    vi.mocked(Date.now).mockReturnValue(end + 3000);
    expect(await (await patch(command)).json()).toMatchObject({ replayed: true });
    expect((await cancelVisit(2)).status).toBe(200);
    expect((await jobs.get()).size).toBe(1);
    expect((await jobRef.get()).data()).toEqual(accepted);
  });
}, 45_000);

it('rejects an overlapping correction when a clear wins and permits a new result with the next revision', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    const { appointmentRef, businessRef } = await attendanceFixture(db);
    expect((await patch(initial)).status).toBe(200);
    const local = globalThis.fetch;
    const collisions: number[] = [];
    let armed = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      if (armed && data.action === 'commit' && data.writes.some(write => write.path.includes('/attendanceEvents/'))) {
        armed = false;
        expect((await patch(clear)).status).toBe(200);
        const stale = await local(url, init);
        collisions.push(stale.status);
        return stale;
      }
      return local(url, init);
    });
    const competing = await patch({ ...clear, requestId: 'demo-competing-result', status: 'no_show' });
    expect(collisions).toEqual([409]);
    expect(competing.status).toBe(409);
    expect(await competing.json()).toMatchObject({ code: 'ATTENDANCE_SOURCE_CHANGED' });
    expect((await businessRef.collection('attendanceEvents').get()).size).toBe(2);
    expect((await appointmentRef.get()).data()).toMatchObject({ status: 'confirmed', attendance: { revision: 2 } });
    const next = await patch({ ...initial, expectedRevision: 2, requestId: 'demo-new-result', status: 'no_show' });
    expect(next.status).toBe(200);
    expect((await history()).status).toBe(200);
    expect((await (await history()).json()).events).toMatchObject([
      { sequence: 3, previousStatus: 'confirmed', status: 'no_show', reason: 'initial' },
      { sequence: 2, previousStatus: 'completed', status: 'confirmed', reason: 'recording_error' },
      { sequence: 1, previousStatus: 'confirmed', status: 'completed', reason: 'initial' },
    ]);
    expect((await businessRef.collection('bookingLocks').get()).docs.map(row => row.data().version)).toEqual([3, 3]);
  });
}, 45_000);

it('refuses history, cancellation and a new outcome if a clear loses its supporting event', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    const { appointmentRef, businessRef } = await attendanceFixture(db);
    const recorded = await patch(initial);
    expect(recorded.status).toBe(200);
    const first = (await recorded.json()).applied.eventId;
    expect((await patch(clear)).status).toBe(200);
    const cleared = (await appointmentRef.get()).data();
    await businessRef.collection('attendanceEvents').doc(first).delete();
    for (const response of [await history(), await cancelVisit(2), await patch(clear),
      await patch({ ...initial, requestId: 'demo-followup', expectedRevision: 2 })]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'ATTENDANCE_RECORD_UNVERIFIABLE' });
    }
    expect((await appointmentRef.get()).data()).toEqual(cleared);
    expect((await businessRef.collection('attendanceEvents').get()).size).toBe(1);
    expect((await businessRef.collection('cancellationEvents').get()).size).toBe(0);
    expect((await businessRef.collection('bookingLocks').get()).docs.map(row => row.data().version)).toEqual([2, 2]);
  });
}, 45_000);
