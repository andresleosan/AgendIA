import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import { ensureBookingAdmissionProtocol } from '@/lib/server/booking-admission';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { cancelAppointment } from '@/lib/server/appointment-cancellation';
import { confirmOwnerReschedule, prepareOwnerReschedule, readOwnerRescheduleSource } from '@/lib/server/owner-rescheduling';
import { updateConsent } from '@/lib/server/consent';
import { joinWaitlist, waitlistDocumentId } from '@/lib/server/waitlist';
import { confirmClientWaitlistOffer, createOwnerWaitlistOffer, declineClientWaitlistOffer,
  prepareClientWaitlistOffer, readClientWaitlistOffer } from '@/lib/server/waitlist-offers';
import { recommendOwnerWaitlistOffer } from '@/lib/server/waitlist-priority';
import { SimulatedWaitlistCalendar, syncOwnerWaitlistCalendar } from '@/lib/server/waitlist-calendar';
import { withAgendiaTransport } from './agendia-transport';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as original, ownerRescheduleNow as initialTime,
  ownerRescheduleSource as block, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { throw new Error('Use the injected demo database'); },
}));

const id = original.id;
const { dateKey, resourceId, startTimeStr } = block;
const slot = { dateKey, resourceId, startTimeStr, serviceId: 'demo-cut' };
const contact = { clientPhone: '573001112233', intakeAnswers: {} };
const clients = [{ uid: 'demo-client', name: 'Demo A' }, { uid: 'demo-other-client', name: 'Demo B' }];
let now: number;

beforeEach(() => {
  now = initialTime;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_WAITLIST_OFFERS_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function seed(db: Database = memoryFirestore().db as unknown as Database, tied = false) {
  await ensureBookingAdmissionProtocol(db, 'a'.repeat(40));
  const business = { ...original, name: 'Demo', phoneWhatsApp: contact.clientPhone,
    weeklySchedule: Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, { isOpen: true, intervals: [{ start: '09:00', end: '10:00' }] }])),
    subscription: { ...original.subscription, status: 'trial' as const, currentPeriodEndsAt: 0 } };
  await seedOwnerRescheduleScenario(db, business);
  const ref = db.collection('businesses').doc(id);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(id)).set({
    version: 2, businessId: id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  const entries: { client: typeof clients[number]; recordId: string; entryId: string }[] = [];
  for (const client of clients) {
    const joined = await joinWaitlist(client, id, {
      requestId: 'demo-join-wait', expectedRevision: 0, case: { bookingRequestId: 'demo-case-wait', subjectKind: 'self' },
      serviceId: slot.serviceId, dateKey, resourceId,
    }, db);
    entries.push({ client, recordId: waitlistDocumentId(client.uid, id), entryId: joined.request!.id });
    if (!tied) now++;
  }
  const suggest = () => recommendOwnerWaitlistOffer(owner, id, slot, db);
  expect((await suggest()).candidate).toBeNull();
  await ref.collection('appointments').doc(block.id).delete();
  const calendar = new SimulatedWaitlistCalendar();
  const next = async (requestId: string) => {
    const { candidate } = await suggest();
    if (!candidate) throw new Error('Expected an eligible request');
    const { recordId, command } = candidate;
    const client = entries.find(item => item.recordId === recordId)!.client;
    const send = () => createOwnerWaitlistOffer(owner, id, recordId, { ...command, requestId }, db);
    const result = await send(), offer = result.recovery.offer;
    const prepare = () => prepareClientWaitlistOffer(client, id, offer.id, { requestId: 'demo-prepare-' + requestId }, db);
    const confirm = (store = db) => confirmClientWaitlistOffer(client, id, offer.id, contact, store);
    const sync = () => syncOwnerWaitlistCalendar(owner, id, offer.id, calendar, db);
    return { offer, client, send, prepare, confirm, sync };
  };
  return { entries, suggest, next, ref, db, calendar };
}

it('recommends one eligible request in FIFO order, breaking ties by entry ID and retaining owner review', async () => {
  const f = await seed(undefined, true);
  const [first, second] = [...f.entries].sort((a, b) => a.entryId < b.entryId ? -1 : 1);
  const suggestion = await f.suggest();
  expect(suggestion).toEqual({ nextCursor: null, candidate: { recordId: first.recordId, command: {
    entryId: first.entryId, expectedWaitlistRevision: 1, expectedHeadRevision: 0, selection: { resourceId, startTimeStr },
  } } });
  expect(await f.suggest()).toEqual(suggestion);
  expect((await f.ref.collection('waitlistOffers').get()).size).toBe(0);
  const a = await f.next('demo-offer-a');
  expect((await a.send()).replayed).toBe(true);
  expect((await f.suggest()).candidate?.recordId).toBe(second.recordId);
  await declineClientWaitlistOffer(a.client, id, a.offer.id, f.db);
  expect((await f.suggest()).candidate?.recordId).toBe(second.recordId);
  expect((await f.ref.collection('appointments').get()).size).toBe(0);
});

it('skips suspended requests, respects schedules and requires the current owner and account consent', async () => {
  const f = await seed();
  const a = await f.next('demo-offer-a');
  expect(a.client).toEqual(clients[0]);
  await expect(recommendOwnerWaitlistOffer(clients[0], id, slot, f.db)).rejects.toMatchObject({ status: 403 });
  await expect(syncOwnerWaitlistCalendar(clients[1], id, a.offer.id, f.calendar, f.db)).rejects.toMatchObject({ status: 403 });
  expect((await recommendOwnerWaitlistOffer(owner, id, { ...slot, startTimeStr: '11:00' }, f.db)).candidate).toBeNull();
  await updateConsent(clients[1], { scope: 'business_client', businessId: id, action: 'revoke', expectedRevision: 1, requestId: 'demo-revoke-client' }, f.db);
  expect((await f.suggest()).candidate).toBeNull();
  await updateConsent(owner, { scope: 'account', action: 'revoke', expectedRevision: 1, requestId: 'demo-revoke-owner' }, f.db);
  await expect(f.suggest()).rejects.toMatchObject({ status: 428 });
  await expect(a.sync()).rejects.toMatchObject({ status: 428 });
  vi.stubEnv('AGENDIA_API_RUNTIME', '');
  await expect(f.suggest()).rejects.toMatchObject({ status: 404 });
  await expect(a.sync()).rejects.toMatchObject({ status: 404 });
});

it('mirrors only the reserved interval, reuses the key after a move and cannot resurrect a cancellation', async () => {
  const f = await seed(), a = await f.next('demo-calendar');
  const publish = vi.spyOn(f.calendar, 'apply');
  await a.prepare();
  expect(await a.sync()).toEqual({ outcome: 'ignored' });
  expect(publish).not.toHaveBeenCalled();
  const { appointment } = await a.confirm();
  expect(await a.sync()).toEqual({ outcome: 'applied' });
  const initial = publish.mock.calls[0][0];
  expect(initial).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), revision: 0, busy: {
    resource: expect.stringMatching(/^[a-f0-9]{64}$/), startAt: appointment.startAt, endAt: appointment.reservedUntilAt,
  } });
  expect(await a.sync()).toEqual({ outcome: 'replayed' });
  const source = await readOwnerRescheduleSource(owner, id, appointment.id, f.db);
  const { proposal } = await prepareOwnerReschedule(owner, id, appointment.id, {
    ...source.expectation, requestId: 'demo-move-wait', selection: { resourceId: 'demo-second', dateKey: '2030-01-14', startTimeStr },
  }, f.db);
  const moved = await confirmOwnerReschedule(owner, id, proposal.id, f.db);
  expect(await a.sync()).toEqual({ outcome: 'applied' });
  const update = publish.mock.calls[2][0];
  expect(update).toEqual({ key: initial.key, revision: 1, busy: {
    resource: expect.not.stringMatching(initial.busy!.resource), startAt: moved.appointment.startAt, endAt: moved.appointment.reservedUntilAt,
  } });
  expect(f.calendar.apply(initial)).toEqual({ outcome: 'stale' });
  expect(() => f.calendar.apply({ ...initial, revision: 1 })).toThrow();
  await cancelAppointment(a.client, id, appointment.id, f.db);
  expect(await a.sync()).toEqual({ outcome: 'applied' });
  expect(publish.mock.calls.at(-1)![0]).toEqual({ key: initial.key, revision: 1, busy: null });
  expect(f.calendar.apply(update)).toEqual({ outcome: 'stale' });
  expect(await a.sync()).toEqual({ outcome: 'replayed' });
  expect((await f.ref.collection('appointments').doc(appointment.id).get()).data()?.status).toBe('cancelled_by_client');
  await f.ref.set({ ownerUid: clients[1].uid }, { merge: true });
  await expect(a.sync()).rejects.toMatchObject({ status: 403 });
});

it('admits at most one simultaneous offer acceptance, one trial debit and one calendar change on D1', async () => {
  await withAgendiaTransport(async () => {
    const f = await seed(createCloudflareDatabase());
    const a = await f.next('demo-offer-a'), b = await f.next('demo-offer-b');
    expect(a.client.uid).not.toBe(b.client.uid);
    expect(a.offer.target).toEqual(b.offer.target);
    await a.prepare();
    await b.prepare();
    const attempts = await Promise.allSettled([a.confirm(), b.confirm(createCloudflareDatabase())]);
    expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(item => item.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const winner = attempts[0].status === 'fulfilled' ? a : b;
    expect((await winner.confirm()).replayed).toBe(true);
    const changes = await Promise.all([a.sync(), b.sync(), winner.sync()]);
    expect(changes.map(item => item.outcome).sort()).toEqual(['applied', 'ignored', 'replayed']);
    expect((await f.ref.collection('appointments').get()).size).toBe(1);
    expect((await f.ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(2);
    expect((await f.ref.collection('waitlistOffers').get()).docs.filter(item => item.data().state === 'booked')).toHaveLength(1);
  });
}, 60_000);

it('persists expiry at the exact boundary and only books the next eligible client on D1', async () => {
  await withAgendiaTransport(async () => {
    const f = await seed(createCloudflareDatabase());
    const a = await f.next('demo-expiring');
    await a.prepare();
    now = a.offer.expiresAt;
    await expect(a.confirm()).rejects.toMatchObject({ status: 409, code: 'OFFER_CLOSED' });
    expect((await readClientWaitlistOffer(a.client, id, a.offer.id, f.db)).offer.persistedState).toBe('expired');
    expect((await f.ref.collection('appointments').get()).size).toBe(0);
    expect((await f.ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(1);
    expect(await a.sync()).toEqual({ outcome: 'ignored' });
    const b = await f.next('demo-next');
    expect(b.client.uid).not.toBe(a.client.uid);
    await b.prepare();
    const attempts = await Promise.allSettled([a.confirm(), b.confirm(createCloudflareDatabase())]);
    expect(attempts.map(item => item.status)).toEqual(['rejected', 'fulfilled']);
    expect((await f.ref.collection('appointments').get()).size).toBe(1);
    expect((await f.ref.get()).data()?.subscription.paidTrial.appointmentsUsed).toBe(2);
    expect(await b.sync()).toEqual({ outcome: 'applied' });
  });
}, 60_000);

it('drops a previously offered slot when the weekly schedule changes during review', async () => {
  const f = await seed(), a = await f.next('demo-changed-schedule');
  await a.prepare();
  const current = (await f.ref.get()).data()!;
  await f.ref.set({ ...current, weeklySchedule: { ...current.weeklySchedule, 1: { isOpen: false, intervals: [] } } });
  expect((await f.suggest()).candidate).toBeNull();
  expect((await readClientWaitlistOffer(a.client, id, a.offer.id, f.db)).usability).toBe('schedule_changed');
  await expect(a.confirm()).rejects.toMatchObject({ status: 409, code: 'OFFER_CHANGED' });
  expect((await f.ref.collection('appointments').get()).size).toBe(0);
  expect(await a.sync()).toEqual({ outcome: 'ignored' });
});

it('rejects an unrelated or inconsistent appointment before the calendar receives any data', async () => {
  const f = await seed(), a = await f.next('demo-wrong-appointment');
  const publish = vi.spyOn(f.calendar, 'apply');
  await a.prepare();
  const { appointment } = await a.confirm(), ref = f.ref.collection('appointments').doc(appointment.id);
  for (const patch of [
    { tenantId: 'demo-unrelated' }, { client: { ...appointment.client!, uid: clients[1].uid } },
    { reservedUntilAt: appointment.endAt }, { serviceId: 'demo-other-service' },
  ]) {
    await ref.set({ ...appointment, ...patch });
    await expect(a.sync()).rejects.toMatchObject({ status: 503, code: 'CALENDAR_UNVERIFIABLE' });
  }
  expect(publish).not.toHaveBeenCalled();
});
