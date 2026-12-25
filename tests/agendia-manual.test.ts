import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/businesses/[id]/manual-appointments/route';
import type { DataCommand } from '../shared/data-protocol';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import { toColombiaTimestamp } from '@/lib/sarin/calendar-time';
import { manualPreviewSchema, manualResultSchema, type ManualCommand } from '@/lib/manual-appointment';
import { previewManualAppointment, createManualAppointment, readManualReceipt } from '@/lib/server/manual-appointment';
import { updateServiceArchive } from '@/lib/server/service-archive';
import { createAppointment, readAppointments } from '@/lib/server/bookings';
import { ensureBookingAdmissionProtocol } from '@/lib/server/booking-admission';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { saveOwnerBookingTimePolicy } from '@/lib/server/booking-time-rules';
import { updateConsent } from '@/lib/server/consent';
import { withAgendiaTransport } from './agendia-transport';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as active, ownerRescheduleNow as now,
  ownerRescheduleSelection as target, ownerRescheduleSource, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
const http = vi.hoisted(() => ({ db: null as Database | null }));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { if (!http.db) throw new Error('Use the injected demo database'); return http.db; },
}));
vi.mock('@/lib/server/auth', async original => ({
  ...await original<typeof import('@/lib/server/auth')>(),
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const id = active.id, client = { uid: 'demo-other-client', name: 'Demo', email: 'demo-other@example.test' };
const lastSlot: Business = { ...active, subscription: {
  ...active.subscription, status: 'trial', currentPeriodEndsAt: 0, paidTrial: { ...active.subscription.paidTrial!, appointmentsUsed: 9 },
} };
const selection = { dateKey: target.dateKey, resourceId: target.resourceId, serviceId: 'demo-cut' };
const start = toColombiaTimestamp(target.dateKey, target.startTimeStr);
const requestId = 'demo-manual-appointment';
const classification = {
  version: 2, businessId: id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
  status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
};

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { http.db = null; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function seed(db: Database = memoryFirestore().db as unknown as Database, business = active) {
  await ensureBookingAdmissionProtocol(db, 'a'.repeat(40));
  await seedOwnerRescheduleScenario(db, business);
  const ref = db.collection('businesses').doc(id);
  const policy = db.collection('serverSettings').doc(bookingDataPolicyKey(id));
  await policy.set(classification);
  return { db, ref, policy, operations: ref.collection('manualAppointmentOperations'), visits: ref.collection('appointments') };
}

it('keeps legacy cleanup time for the manual preview and final check before and after archiving', async () => {
  const other = { ...active.services[0], id: 'demo-other', bufferMinutes: 0 };
  const { db, visits } = await seed(undefined, { ...active, services: [...active.services, other] });
  const { reservedUntilAt: _absent, ...legacy } = ownerRescheduleSource;
  const original = visits.doc(legacy.id);
  await original.set(legacy);
  const selected = { ...selection, serviceId: other.id };
  const before = await previewManualAppointment(owner, id, selected, db);
  expect(before.slots).not.toContain('09:30');
  expect(before.slots).toContain('09:45');
  await updateServiceArchive(owner, id, {
    action: 'archive', serviceId: active.services[0].id, expectedRevision: 0, requestId: 'demo-archive-for-manual',
  }, db);
  const after = await previewManualAppointment(owner, id, selected, db);
  expect(after.slots).toEqual(before.slots);
  const command = { ...selected, reviewKey: after.reviewKey, requestId, reviewed: true as const };
  await expect(createManualAppointment(owner, id, { ...command, startTimeStr: '09:30' }, db))
    .rejects.toMatchObject({ status: 409, code: 'MANUAL_SLOT_UNAVAILABLE' });
  await expect(createManualAppointment(owner, id, { ...command, startTimeStr: '09:45' }, db))
    .resolves.toMatchObject({ receipt: { startTimeStr: '09:45' } });
  expect((await original.get()).data()).toEqual(legacy);
});

it('refuses to guess an unknown, ambiguous or inconsistent legacy end or cleanup time', async () => {
  const { db, ref, visits, operations } = await seed();
  const { reservedUntilAt: _absent, ...legacy } = ownerRescheduleSource;
  const { endAt: _missingEnd, ...incomplete } = legacy;
  const original = visits.doc(legacy.id);
  const failsClosed = async () => {
    await expect(previewManualAppointment(owner, id, selection, db)).rejects.toMatchObject({ status: 503, code: 'MANUAL_UNAVAILABLE' });
  };
  for (const record of [incomplete, { ...legacy, reservedUntilAt: null }, { ...legacy, endAt: legacy.startAt },
    { ...legacy, startTimeStr: '09:15' }, { ...legacy, endTimeStr: '09:45' }, { ...legacy, serviceId: 'missing' }]) {
    await original.set(record);
    await failsClosed();
  }
  await original.set(legacy);
  await ref.set({ ...active, archivedServices: [...active.services] });
  await failsClosed();
  await original.set({ ...legacy, serviceId: 'retired' });
  await ref.set({ ...active, archivedServices: [{ ...active.services[0], id: 'retired', bufferMinutes: -1 }] });
  await failsClosed();
  expect((await operations.get()).size).toBe(0);
});

async function reviewed(db: Database): Promise<ManualCommand> {
  const preview = manualPreviewSchema.parse(await previewManualAppointment(owner, id, selection, db));
  expect(preview).toMatchObject({ ...selection, serviceName: 'Corte actual', resourceName: 'Profesional uno', priceCOP: 25000,
    durationMinutes: 30, bufferMinutes: 15, serverNow: Date.now() });
  expect(preview.slots).toContain('10:00');
  expect(preview.slots).not.toContain('09:30');
  return { ...selection, requestId, startTimeStr: target.startTimeStr, reviewed: true, reviewKey: preview.reviewKey };
}

it('freezes the reviewed service, occurrence and booking terms without inventing a client, a reminder or a manual block', async () => {
  const { db, ref, visits, operations } = await seed();
  await saveOwnerBookingTimePolicy(owner, id, {
    requestId: 'demo-policy-original', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
    rules: { minAdvanceMinutes: 60, maxHorizonDays: 14, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  }, db);
  const command = await reviewed(db);
  const result = manualResultSchema.parse(await createManualAppointment(owner, id, command, db));
  expect(result.replayed).toBe(false);
  expect(result.receipt).toEqual({ ...command, appointmentId: expect.any(String), businessId: id, recordedAt: now });
  const saved = (await visits.doc(result.receipt.appointmentId).get()).data();
  expect(saved).toMatchObject({ ...selection, id: result.receipt.appointmentId, tenantId: id,
    createdBy: 'manual_panel', type: 'appointment', status: 'confirmed', serviceName: 'Corte actual', price: 25000,
    startTimeStr: '10:00', endTimeStr: '10:30', startAt: start, endAt: start + 1800000, reservedUntilAt: start + 2700000,
    bookingTimeTerms: { version: 1, policyRevision: 1, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  });
  for (const field of ['client', 'beneficiary', 'subjectAuthorization', 'representationReview', 'requestId', 'reviewKey']) {
    expect(saved).not.toHaveProperty(field);
  }
  expect((await operations.get()).size).toBe(1);
  expect((await ref.collection('bookingLocks').get()).docs.map(row => row.id)).toEqual([selection.dateKey + '_' + selection.resourceId]);
  expect((await db.collection('externalReminderJobs').get()).size).toBe(0);
  expect((await ref.get()).data()?.subscription).toEqual(active.subscription);
  expect(await readAppointments(id, selection.dateKey, client, db)).toEqual([]);
  const next = await previewManualAppointment(owner, id, selection, db);
  expect(next.slots).not.toContain('10:30');
  expect(next.slots).toContain('10:45');
});

it.each(['price', 'date', 'hours', 'policy'] as const)('requires new review after a change of %s', async change => {
  const { db, ref, visits, operations } = await seed();
  const command = await reviewed(db);
  if (change === 'price') await ref.set({ ...active, services: [{ ...active.services[0], price: 32000 }] });
  if (change === 'hours') await ref.set({ ...active, weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '16:30' }] } } });
  if (change === 'date') command.dateKey = '2030-01-14';
  if (change === 'policy') await saveOwnerBookingTimePolicy(owner, id, {
    requestId: 'demo-policy-changed', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
    rules: { minAdvanceMinutes: 60, maxHorizonDays: 14, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  }, db);
  await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 409, code: 'MANUAL_REVIEW_CHANGED' });
  expect((await operations.get()).size).toBe(0);
  expect((await visits.get()).size).toBe(1);
  expect((await ref.collection('bookingLocks').get()).size).toBe(0);
});

it.each(['health', 'minor', 'intake'] as const)('fails closed before or after review for incompatible %s intake', async kind => {
  const { db, ref, policy, operations } = await seed();
  const command = await reviewed(db);
  if (kind === 'intake') await ref.set({ ...active, sarinConfig: { ...active.sarinConfig, intakeFields: [
    { key: 'required_question', label: 'Dato requerido', required: true },
  ] } });
  else await policy.set({ ...classification, revision: 2, dataMode: kind === 'health' ? 'health' : 'general', representedMinorsEnabled: kind === 'minor' });
  for (const action of [() => previewManualAppointment(owner, id, selection, db), () => createManualAppointment(owner, id, command, db)]) {
    await expect(action()).rejects.toMatchObject({ status: 409, code: 'MANUAL_INELIGIBLE' });
  }
  expect((await operations.get()).size).toBe(0);
});

it('checks current owner, current account consent and receipt ownership even if a command was reviewed', async () => {
  const { db, ref, operations } = await seed();
  const command = await reviewed(db);
  await expect(previewManualAppointment(client, id, selection, db)).rejects.toMatchObject({ status: 403 });
  await expect(createManualAppointment(client, id, command, db)).rejects.toMatchObject({ status: 403 });
  await updateConsent(owner, { scope: 'account', action: 'revoke', expectedRevision: 1, requestId: 'demo-revoke-owner' }, db);
  await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 428, code: 'CONSENT_REQUIRED' });
  await ref.set({ ...active, ownerUid: client.uid });
  await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 403 });
  await expect(readManualReceipt(owner, id, command.requestId, db)).rejects.toMatchObject({ status: 403 });
  expect((await operations.get()).size).toBe(0);
});

it('applies Colombia calendar horizon and minimum advance at the final write boundary', async () => {
  const { db, operations } = await seed();
  await saveOwnerBookingTimePolicy(owner, id, {
    requestId: 'demo-policy-horizon', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
    rules: { minAdvanceMinutes: 60, maxHorizonDays: 7, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  }, db);
  const outside = await previewManualAppointment(owner, id, { ...selection, dateKey: '2030-01-14' }, db);
  expect(outside.slots).toEqual([]);
  const command = await reviewed(db);
  await expect(createManualAppointment(owner, id, { ...command, dateKey: outside.dateKey, reviewKey: outside.reviewKey }, db))
    .rejects.toMatchObject({ status: 409, code: 'BOOKING_HORIZON_EXCEEDED' });
  vi.mocked(Date.now).mockReturnValue(start - 3600000 + 1);
  await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });
  expect((await operations.get()).size).toBe(0);
  vi.mocked(Date.now).mockReturnValue(start - 3600000);
  expect((await createManualAppointment(owner, id, command, db)).replayed).toBe(false);
});

// Run the competing transaction immediately before the real Worker checks the stale write's D1 revision.
function onFirstManualCommit(other: () => Promise<void>) {
  const local = globalThis.fetch;
  const outcomes: number[] = [];
  let armed = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const data: DataCommand = JSON.parse(String(init.body));
    if (armed && data.action === 'commit' && data.writes.some(write => write.path.includes('/manualAppointmentOperations/'))) {
      armed = false;
      await other();
      const stale = await local(url, init);
      outcomes.push(stale.status);
      return stale;
    }
    return local(url, init);
  });
  return outcomes;
}

it('serializes two distinct requests for the final trial appointment and replays after exhaustion without a second debit', async () => {
  await withAgendiaTransport(async () => {
    const { db, ref, visits, operations } = await seed(createCloudflareDatabase(), lastSlot);
    const command = await reviewed(db);
    const second = { ...command, startTimeStr: '11:00', requestId: 'demo-manual-winner' };
    const collisions = onFirstManualCommit(async () => {
      expect((await createManualAppointment(owner, id, second, createCloudflareDatabase())).replayed).toBe(false);
    });
    await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 402 });
    expect(collisions).toEqual([409]);
    expect(await readManualReceipt(owner, id, command.requestId, db)).toBeNull();
    const receipt = await readManualReceipt(owner, id, second.requestId, db);
    expect(receipt).toMatchObject(second);
    expect(await createManualAppointment(owner, id, second, db)).toEqual({ replayed: true, receipt });
    await expect(createManualAppointment(owner, id, { ...second, startTimeStr: '12:00' }, db)).rejects.toMatchObject({ status: 409, code: 'MANUAL_REQUEST_REUSED' });
    expect((await operations.get()).size).toBe(1);
    expect((await visits.get()).size).toBe(2);
    expect((await ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(10);
    expect((await db.collection('publicBusinesses').doc(active.slug).get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(10);
    expect((await ref.collection('bookingLocks').get()).docs.map(doc => doc.data().version)).toEqual([1]);
  });
}, 45_000);

it('shares the normal resource lock and loses the slot if a client books it before commit', async () => {
  await withAgendiaTransport(async () => {
    const { db, visits, operations } = await seed(createCloudflareDatabase());
    const command = await reviewed(db);
    const collisions = onFirstManualCommit(async () => {
      const winner = await createAppointment(client, id, {
        ...selection, startTimeStr: command.startTimeStr, clientPhone: '573000000000', intakeAnswers: {},
      }, 'demo-ordinary-client', createCloudflareDatabase());
      expect(winner.client?.uid).toBe(client.uid);
    });
    await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 409, code: 'MANUAL_SLOT_UNAVAILABLE' });
    expect(collisions).toEqual([409]);
    expect((await operations.get()).size).toBe(0);
    expect((await visits.get()).size).toBe(2);
    expect((await readAppointments(id, target.dateKey, client, db)).map(item => item.startTimeStr)).toEqual(['10:00']);
  });
}, 45_000);

it('rolls back the entire D1 operation if the minimum advance elapses while reading the public trial counter', async () => {
  await withAgendiaTransport(async () => {
    const { db, ref, visits, operations } = await seed(createCloudflareDatabase(), lastSlot);
    await saveOwnerBookingTimePolicy(owner, id, {
      requestId: 'demo-policy-elapsed', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
      rules: { minAdvanceMinutes: 60, maxHorizonDays: 14, rescheduleCutoffMinutes: 0, cancelCutoffMinutes: 0 },
    }, db);
    const command = await reviewed(db);
    const local = globalThis.fetch;
    vi.mocked(Date.now).mockReturnValue(start - 3600000);
    let crossed = false, commits = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      const response = await local(url, init);
      if (data.action === 'commit') commits++;
      if (data.action === 'read' && data.read.path === 'publicBusinesses/' + active.slug) {
        crossed = true;
        vi.mocked(Date.now).mockReturnValue(start - 3600000 + 1);
      }
      return response;
    });
    await expect(createManualAppointment(owner, id, command, db)).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });
    expect(crossed).toBe(true);
    expect(commits).toBe(0);
    expect((await ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(9);
    expect((await db.collection('publicBusinesses').doc(active.slug).get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(9);
    expect((await ref.collection('bookingLocks').get()).size).toBe(0);
    expect((await visits.get()).size).toBe(1);
    expect((await operations.get()).size).toBe(0);
  });
}, 45_000);

it('uses the private HTTP preview and receipt, and recovers one D1 appointment from concurrent retries', async () => {
  await withAgendiaTransport(async () => {
    const db = http.db = createCloudflareDatabase();
    const { ref, operations, visits } = await seed(db, lastSlot);
    const url = 'https://demo.invalid/api/businesses/' + id + '/manual-appointments';
    const context = { params: Promise.resolve({ id }) };
    const get = (query: string, uid = owner.uid) => GET(new Request(url + '?' + query, { headers: { 'x-demo-uid': uid } }), context);
    const post = (body: object, uid = owner.uid) => POST(new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-demo-uid': uid }, body: JSON.stringify(body),
    }), context);
    const query = new URLSearchParams(selection).toString();
    const receiptQuery = 'requestId=' + requestId;
    expect(await (await get(receiptQuery)).json()).toEqual({ receipt: null });
    for (const bad of [query + '&dateKey=' + selection.dateKey, query + '&' + receiptQuery, receiptQuery + '&extra=1', 'requestId=bad']) {
      expect((await get(bad)).status).toBe(400);
    }
    const response = await get(query);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const preview = manualPreviewSchema.parse(await response.json());
    const command = { ...selection, requestId, reviewKey: preview.reviewKey, startTimeStr: target.startTimeStr, reviewed: true };
    for (const patch of [{ reviewed: false }, { clientPhone: '573000000000' }, { price: 1 }, { status: 'confirmed' }, { reviewKey: undefined }]) {
      expect((await post({ ...command, ...patch })).status).toBe(400);
    }
    expect((await post(command, client.uid)).status).toBe(403);
    const responses = await Promise.all([post(command), post(command)]);
    expect(responses.map(item => item.status)).toEqual([200, 200]);
    const results = await Promise.all(responses.map(async item => manualResultSchema.parse(await item.json())));
    expect(results.filter(item => item.replayed)).toHaveLength(1);
    const { receipt } = results[0];
    expect(results[1].receipt).toEqual(receipt);
    expect((await operations.get()).size).toBe(1);
    expect((await visits.get()).size).toBe(2);
    expect((await ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(10);
    const proof = await get(receiptQuery);
    expect(proof.headers.get('cache-control')).toContain('no-store');
    expect(await proof.json()).toEqual({ receipt });
    expect((await get(receiptQuery, client.uid)).status).toBe(403);
    await ref.set({ ownerUid: client.uid }, { merge: true });
    expect((await get(receiptQuery)).status).toBe(403);
    expect((await post(command)).status).toBe(403);
    expect(await (await get(receiptQuery, client.uid)).json()).toEqual({ receipt: null });
    expect((await ref.collection('bookingLocks').get()).docs.map(row => row.data().version)).toEqual([1]);
    expect((await db.collection('externalReminderJobs').get()).size).toBe(0);
  });
}, 45_000);

it('recovers a manual receipt after cancellation and a policy change without reinstating the visit or spending another trial slot', async () => {
  const { cancelOwnerAppointment } = await import('@/lib/server/appointment-cancellation');
  const trial = { ...lastSlot, subscription: { ...lastSlot.subscription, paidTrial: { ...lastSlot.subscription.paidTrial!, appointmentsUsed: 8 } } };
  const { db, ref, visits, operations } = await seed(memoryFirestore().db as unknown as Database, trial);
  const command = await reviewed(db);
  const { receipt } = await createManualAppointment(owner, id, command, db);
  const cancelled = await cancelOwnerAppointment(owner, id, {
    appointmentId: receipt.appointmentId, requestId: 'demo-manual-cancel', reviewed: true, reason: 'booking_error',
    expectedStartAt: start, expectedRescheduleRevision: 0, expectedAttendanceRevision: 0,
  }, db);
  expect(cancelled.appointment.status).toBe('cancelled_by_owner');
  vi.mocked(Date.now).mockReturnValue(now + 60000);
  await saveOwnerBookingTimePolicy(owner, id, {
    requestId: 'demo-policy-after-cancel', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
    rules: { minAdvanceMinutes: 120, maxHorizonDays: 30, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  }, db);
  expect(await createManualAppointment(owner, id, command, db)).toEqual({ receipt, replayed: true });
  expect(await readManualReceipt(owner, id, command.requestId, db)).toEqual(receipt);
  expect((await visits.doc(receipt.appointmentId).get()).data()).toEqual(cancelled.appointment);
  expect((await visits.get()).size).toBe(2);
  expect((await ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(9);
  expect((await db.collection('publicBusinesses').doc(active.slug).get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(9);
  expect((await operations.get()).size).toBe(1);
  expect((await ref.collection('cancellationEvents').get()).size).toBe(1);
  expect((await ref.collection('bookingLocks').get()).docs.map(doc => doc.data().version)).toEqual([2]);
  expect((await db.collection('externalReminderJobs').get()).size).toBe(0);
});
