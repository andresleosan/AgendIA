import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PATCH } from '@/app/api/businesses/[id]/appointments/[appointmentId]/visit/route';
import type { DataCommand } from '../shared/data-protocol';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import { updateVisit } from '@/lib/server/appointment-visit';
import { readAvailability } from '@/lib/server/bookings';
import { updateAppointmentAttendance, readAppointmentAttendanceHistory } from '@/lib/server/appointment-attendance';
import { prepareOwnerReschedule, readOwnerRescheduleSource, confirmOwnerReschedule } from '@/lib/server/owner-rescheduling';
import { readAppointmentRescheduleAvailability } from '@/lib/server/appointment-rescheduling';
import { createBookingProposal, confirmBookingProposal } from '@/lib/server/booking-proposals';
import { ensureBookingAdmissionProtocol } from '@/lib/server/booking-admission';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { updateConsent } from '@/lib/server/consent';
import { withAgendiaTransport } from './agendia-transport';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as business, ownerRescheduleNow as now,
  ownerRescheduleSource as source, ownerRescheduleSelection as selection, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
const http = vi.hoisted(() => ({ db: null as Database | null }));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { if (!http.db) throw new Error('Use the injected demo database'); return http.db; },
}));
vi.mock('@/lib/server/auth', async original => ({
  ...await original<typeof import('@/lib/server/auth')>(),
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const id = business.id, client = { uid: source.client!.uid };
const midnight = Date.parse('2030-01-07T05:00:00Z');
const confirm = { state: 'confirmed', expectedRevision: 0, expectedRescheduleRevision: 0, expectedStartAt: source.startAt } as const;
const arrive = { ...confirm, state: 'arrived', expectedRevision: 1 } as const;
const attendance = { requestId: 'demo-visit-attendance', expectedRevision: 0, expectedRescheduleRevision: 0,
  expectedStatus: 'confirmed', status: 'no_show' } as const;
const visit = (db: Database, command: Parameters<typeof updateVisit>[3], actor = owner) =>
  updateVisit(actor, id, source.id, command, db);

beforeEach(() => { vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'); vi.spyOn(Date, 'now').mockReturnValue(now); });
afterEach(() => { http.db = null; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture(db: Database = memoryFirestore().db as unknown as Database) {
  await ensureBookingAdmissionProtocol(db, 'a'.repeat(40));
  await seedOwnerRescheduleScenario(db);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(id)).set({
    version: 2, businessId: id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  const ref = db.collection('businesses').doc(id);
  return { db, ref, target: ref.collection('appointments').doc(source.id) };
}

it('records confirmation and arrival separately from reservation status, preserving occupancy and reminders', async () => {
  const { db, ref, target } = await fixture();
  const availability = () => readAvailability(business, source.dateKey, source.serviceId!, source.resourceId, db);
  const prior = await availability();
  expect(prior[0].slots).not.toContain('09:00');
  const confirmed = await visit(db, confirm);
  expect(confirmed.appointment).toEqual({ ...source, visit: { state: 'confirmed', revision: 1, rescheduleRevision: 0, recordedAt: now } });
  vi.mocked(Date.now).mockReturnValue(midnight - 1);
  expect(await visit(db, confirm)).toEqual(confirmed);
  await expect(visit(db, arrive)).rejects.toMatchObject({ status: 409, code: 'VISIT_WINDOW_CLOSED' });
  vi.mocked(Date.now).mockReturnValue(midnight);
  const arrived = await visit(db, arrive);
  expect(arrived.appointment).toEqual({ ...source, visit: { state: 'arrived', revision: 2, rescheduleRevision: 0, recordedAt: midnight } });
  vi.mocked(Date.now).mockReturnValue(midnight + 1);
  expect(await visit(db, arrive)).toEqual(arrived);
  await expect(visit(db, confirm)).rejects.toMatchObject({ status: 409 });
  expect((await target.get()).data()).toEqual(arrived.appointment);
  expect(await availability()).toEqual(prior);
  expect((await ref.get()).data()).toEqual(business);
  expect((await ref.collection('bookingLocks').get()).size).toBe(0);
  expect((await ref.collection('attendanceEvents').get()).size).toBe(0);
  expect((await db.collection('externalReminderJobs').get()).size).toBe(0);
});

it('requires the current owner, current permission, reservation type and exact occurrence', async () => {
  const { db, ref, target } = await fixture();
  await expect(visit(db, confirm, client)).rejects.toMatchObject({ status: 403 });
  for (const delta of [{ expectedStartAt: source.startAt + 1 }, { expectedRescheduleRevision: 1 }, { expectedRevision: 1 }]) {
    await expect(visit(db, { ...confirm, ...delta })).rejects.toMatchObject({ status: 409, code: 'VISIT_SOURCE_CHANGED' });
  }
  await expect(visit(db, { ...arrive, expectedRevision: 0 })).rejects.toMatchObject({ status: 409 });
  expect((await target.get()).data()).toEqual(source);
  for (const delta of [{ type: 'manual_block' }, { status: 'cancelled_by_owner' }, { status: 'no_show' }]) {
    const invalid = { ...source, ...delta };
    await target.set(invalid);
    await expect(visit(db, confirm)).rejects.toMatchObject({ status: 409 });
    expect((await target.get()).data()).toEqual(invalid);
  }
  const corrupt = { ...source, visit: { state: 'confirmed', revision: 1, rescheduleRevision: 7, recordedAt: now } };
  await target.set(corrupt);
  await expect(visit(db, arrive)).rejects.toMatchObject({ status: 503, code: 'VISIT_UNVERIFIABLE' });
  await target.set(source);
  await visit(db, confirm);
  await updateConsent(owner, { scope: 'account', action: 'revoke', expectedRevision: 1, requestId: 'demo-owner-revoke' }, db);
  await expect(visit(db, arrive)).rejects.toMatchObject({ status: 428 });
  await ref.set({ ...business, ownerUid: 'demo-next-owner' });
  await expect(visit(db, confirm)).rejects.toMatchObject({ status: 403 });
});

it.each(['confirmed', 'arrived'] as const)('allows %s until the last millisecond of the saved buffer, not at its end', async state => {
  const { db, target } = await fixture();
  if (state === 'arrived') await visit(db, confirm);
  const command = state === 'arrived' ? arrive : confirm;
  const prior = (await target.get()).data();
  vi.mocked(Date.now).mockReturnValue(source.reservedUntilAt);
  await expect(visit(db, command)).rejects.toMatchObject({ status: 409, code: 'VISIT_WINDOW_CLOSED' });
  expect((await target.get()).data()).toEqual(prior);
  vi.mocked(Date.now).mockReturnValue(source.reservedUntilAt - 1);
  const saved = await visit(db, command);
  expect(saved.appointment).toMatchObject({ status: 'confirmed', visit: { state, recordedAt: source.reservedUntilAt - 1 } });
});

async function ownerProposal(db: Database, requestId = 'demo-visit-owner-move') {
  const snapshot = await readOwnerRescheduleSource(owner, id, source.id, db);
  const { proposal } = await prepareOwnerReschedule(owner, id, source.id, {
    ...snapshot.expectation, requestId, selection,
  }, db);
  return proposal.id;
}
const clientProposal = (db: Database) => createBookingProposal(client, id,
  { ...selection, serviceId: source.serviceId! }, 'demo-visit-client-move', db, undefined,
  { appointmentId: source.id, sourceRevision: 0 });
const confirmClient = (db: Database, proposalId: string) =>
  confirmBookingProposal(client, id, proposalId, { clientPhone: null, intakeAnswers: {} }, db);

it.each(['owner', 'client'] as const)('clears the old confirmation when the %s reschedules and rejects a stale visit action', async role => {
  const { db, target } = await fixture();
  await visit(db, confirm);
  const moved = role === 'owner'
    ? (await confirmOwnerReschedule(owner, id, await ownerProposal(db), db)).appointment
    : await confirmClient(db, (await clientProposal(db)).id);
  expect(moved).toMatchObject({ ...selection, id: source.id, rescheduleRevision: 1, status: 'confirmed' });
  expect(moved).not.toHaveProperty('visit');
  expect((await target.get()).data()).not.toHaveProperty('visit');
  vi.mocked(Date.now).mockReturnValue(midnight);
  await expect(visit(db, arrive)).rejects.toMatchObject({ status: 409, code: 'VISIT_SOURCE_CHANGED' });
  const fresh = await visit(db, { ...confirm, expectedRescheduleRevision: 1, expectedStartAt: moved.startAt });
  expect(fresh.appointment.visit).toMatchObject({ state: 'confirmed', revision: 1, rescheduleRevision: 1 });
});

it('blocks new and pending moves after arrival, and cannot convert an arrival to a no-show even after withdrawal', async () => {
  const { db, target } = await fixture();
  await visit(db, confirm);
  vi.mocked(Date.now).mockReturnValue(midnight);
  const proposed = await clientProposal(db), ownerId = await ownerProposal(db);
  const arrived = await visit(db, arrive);
  await expect(readAppointmentRescheduleAvailability(client, id, {
    appointmentId: source.id, sourceRevision: 0, dateKey: selection.dateKey,
  }, db)).rejects.toMatchObject({ status: 409, code: 'VISIT_ALREADY_ARRIVED' });
  await expect(ownerProposal(db, 'demo-after-arrival')).rejects.toMatchObject({ status: 409, code: 'VISIT_ALREADY_ARRIVED' });
  await expect(confirmClient(db, proposed.id)).rejects.toMatchObject({ status: 409 });
  await expect(confirmOwnerReschedule(owner, id, ownerId, db)).rejects.toMatchObject({ status: 409 });
  expect((await target.get()).data()).toEqual(arrived.appointment);
  vi.mocked(Date.now).mockReturnValue(source.reservedUntilAt);
  await expect(updateAppointmentAttendance(owner, id, source.id, attendance, db)).rejects.toMatchObject({
    status: 409, code: 'ATTENDANCE_ALREADY_ARRIVED',
  });
  const completed = await updateAppointmentAttendance(owner, id, source.id, { ...attendance, status: 'completed' }, db);
  expect(completed.appointment.visit).toEqual(arrived.appointment.visit);
  await expect(updateAppointmentAttendance(owner, id, source.id, { ...attendance, requestId: 'demo-visit-correction',
    expectedRevision: 1, expectedStatus: 'completed', correctionReason: 'recording_error' }, db))
    .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_ALREADY_ARRIVED' });
  const cleared = await updateAppointmentAttendance(owner, id, source.id, { ...attendance, requestId: 'demo-visit-clear', expectedRevision: 1,
    status: 'confirmed', expectedStatus: 'completed', correctionReason: 'recording_error' }, db);
  expect(cleared.appointment.visit).toEqual(arrived.appointment.visit);
  await expect(updateAppointmentAttendance(owner, id, source.id, { ...attendance, requestId: 'demo-visit-after-clear', expectedRevision: 2 }, db))
    .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_ALREADY_ARRIVED' });
  const history = await readAppointmentAttendanceHistory(owner, id, source.id, undefined, db);
  expect(history.events.map(event => event.status)).toEqual(['confirmed', 'completed']);
});

it('uses the private HTTP contract for concurrent visit retries with one write per transition', async () => {
  await withAgendiaTransport(async () => {
    const { db, target } = await fixture(createCloudflareDatabase());
    http.db = db;
    const url = 'https://demo.invalid/api/businesses/' + id + '/appointments/' + source.id + '/visit';
    const patch = (body: object, uid = owner.uid, query = '') => PATCH(new Request(url + query, {
      method: 'PATCH', headers: { 'x-demo-uid': uid, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ id, appointmentId: source.id }) });
    const local = globalThis.fetch;
    const writes: string[][] = [];
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      const response = await local(address, init);
      if (data.action === 'commit' && response.ok) writes.push(data.writes.map(item => item.path));
      return response;
    });
    vi.stubEnv('AGENDIA_API_RUNTIME', 'unavailable');
    expect((await patch(confirm)).status).toBe(404);
    vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
    expect((await patch(confirm, client.uid)).status).toBe(403);
    expect((await patch(confirm, owner.uid, '?extra=1')).status).toBe(400);
    for (const override of [{ state: 'completed' }, { state: 'no_show' }, { expectedRevision: -1 },
      { expectedStartAt: undefined }, { clientUid: client.uid }, { recordedAt: now }]) {
      expect((await patch({ ...confirm, ...override })).status).toBe(400);
    }
    for (const command of [confirm, arrive]) {
      vi.mocked(Date.now).mockReturnValue(command === confirm ? now : midnight);
      const responses = await Promise.all([patch(command), patch(command)]);
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(await response.json()).toEqual({ appointment: { ...source, visit: {
          state: command.state, recordedAt: Date.now(), revision: command.expectedRevision + 1, rescheduleRevision: 0,
        } } });
      }
    }
    expect(writes).toEqual([[target.path], [target.path]]);
  });
}, 45_000);

// The loser must actually hit a stale D1 revision. Overlapping launches alone cannot prove that.
it.each(['arrival', 'move', 'attendance'] as const)('rechecks the visit and reservation after %s wins a concurrent D1 commit', async winner => {
  await withAgendiaTransport(async () => {
    const { db, target, ref } = await fixture(createCloudflareDatabase());
    await visit(db, confirm);
    vi.mocked(Date.now).mockReturnValue(winner === 'attendance' ? source.reservedUntilAt - 1 : midnight);
    const proposalId = winner === 'attendance' ? null : await ownerProposal(db);
    const competing = createCloudflareDatabase();
    const local = globalThis.fetch;
    const collisions: number[] = [];
    let armed = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      if (armed && data.action === 'commit' && data.writes.some(write => write.path === target.path)) {
        armed = false;
        if (winner === 'arrival') await visit(competing, arrive);
        else if (winner === 'move') await confirmOwnerReschedule(owner, id, proposalId!, competing);
        else {
          vi.mocked(Date.now).mockReturnValue(source.reservedUntilAt);
          await updateAppointmentAttendance(owner, id, source.id, attendance, competing);
        }
        const stale = await local(url, init);
        collisions.push(stale.status);
        return stale;
      }
      return local(url, init);
    });
    const losing = winner === 'arrival' ? confirmOwnerReschedule(owner, id, proposalId!, db) : visit(db, arrive);
    await expect(losing).rejects.toMatchObject({ status: 409 });
    expect(collisions).toEqual([409]);
    const saved = (await target.get()).data();
    if (winner === 'arrival') expect(saved).toEqual({ ...source,
      visit: { state: 'arrived', revision: 2, recordedAt: midnight, rescheduleRevision: 0 } });
    else if (winner === 'move') {
      expect(saved).toMatchObject({ id: source.id, status: 'confirmed', rescheduleRevision: 1, ...selection });
      expect(saved).not.toHaveProperty('visit');
    } else expect(saved).toMatchObject({ status: 'no_show', attendance: { revision: 1 }, visit: { state: 'confirmed', revision: 1 } });
    expect((await ref.collection('attendanceEvents').get()).size).toBe(winner === 'attendance' ? 1 : 0);
    expect((await ref.collection('appointments').get()).size).toBe(1);
    expect((await ref.get()).data()?.subscription).toEqual(business.subscription);
  });
}, 45_000);
