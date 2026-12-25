import { afterEach, expect, it, vi } from 'vitest';
import { withAgendiaTransport } from './agendia-transport';
import { createCloudflareDatabase } from '@/lib/storage/database';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { cancelAppointment, createAppointment, readAppointments } from '@/lib/server/bookings';
import { confirmOwnerReschedule, prepareOwnerReschedule, readOwnerRescheduleSource } from '@/lib/server/owner-rescheduling';
import { readWaitlist } from '@/lib/server/waitlist';
import { BOOKING_ADMISSION_RELEASE } from '@/lib/booking-admission-release';
import { ownerRescheduleBusiness as business, ownerRescheduleNow as now, ownerRescheduleSelection, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('allows manual reservations without a provider and commits the same slot once on independent D1', async () => {
  expect(BOOKING_ADMISSION_RELEASE).toBe('enforce');
  await withAgendiaTransport(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const db = createCloudflareDatabase();
    await seedOwnerRescheduleScenario(db);
    await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
      version: 2, businessId: business.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
      status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
    });
    const input = { ...ownerRescheduleSelection, serviceId: 'demo-cut', clientPhone: '573001234567', intakeAnswers: {} };
    const reserve = (uid: string) => createAppointment({ uid, name: 'Demo' }, business.id, input, 'retry-' + uid, createCloudflareDatabase());
    const clients = ['demo-client', 'demo-other-client'];
    const results = await Promise.allSettled(clients.map(reserve));
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = results.findIndex(result => result.status === 'fulfilled');
    expect(results[1 - winner]).toMatchObject({ reason: { status: 409 } });
    const replay = await reserve(clients[winner]);
    expect(results[winner]).toMatchObject({ value: { id: replay.id } });
    const slots = await db.collection('businesses').doc(business.id).collection('appointments').get();
    expect(slots.docs.filter(doc => doc.data()?.startTimeStr === input.startTimeStr)).toHaveLength(1);
    const owner = { uid: business.ownerUid }, client = { uid: clients[winner] };
    await expect(readWaitlist(client, business.id, db)).resolves.toBeDefined();
    const mine = await readAppointments(business.id, input.dateKey, client, db);
    expect(mine.some(item => item.id === replay.id)).toBe(true);
    expect(mine.every(item => item.client?.uid === client.uid)).toBe(true);
    const other = await readAppointments(business.id, input.dateKey, { uid: clients[1 - winner] }, db);
    expect(other.some(item => item.id === replay.id)).toBe(false);
    await expect(readOwnerRescheduleSource(client, business.id, replay.id, db)).rejects.toMatchObject({ status: 403 });
    const source = await readOwnerRescheduleSource(owner, business.id, replay.id, db);
    const { proposal } = await prepareOwnerReschedule(owner, business.id, replay.id, {
      ...source.expectation, requestId: 'agendia-move-001', selection: { ...ownerRescheduleSelection, startTimeStr: '11:00' },
    }, db);
    await confirmOwnerReschedule(owner, business.id, proposal.id, db);
    const day = await readAppointments(business.id, input.dateKey, owner, db);
    expect(day.find(item => item.id === replay.id)).toMatchObject({ startTimeStr: '11:00' });
    await expect(cancelAppointment(client, business.id, replay.id, db)).resolves.toMatchObject({ status: 'cancelled_by_client' });
    expect((await db.collection('whatsappOutbox').get()).size).toBe(0);
  });
}, 45000);
