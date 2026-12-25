import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Appointment, Business } from '@/types/firestore';
import type { Database, DocumentReference, Query, Transaction } from '@/lib/storage/types';
import { DEFAULT_BOOKING_TIME_POLICY, type BookingTimeRules } from '@/lib/booking-time-rules';
import {
  readOwnerBookingTimePolicy,
  saveOwnerBookingTimePolicy,
  serverBookingTimePolicyFingerprint,
} from '@/lib/server/booking-time-rules';
import { saveBookingDataPolicy } from '@/lib/server/booking-data-policy';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { readOwnerResourceSchedules, saveOwnerResourceSchedules } from '@/lib/server/resource-schedules';
import {
  cancelAppointment,
  createAppointment,
  createManualBlock,
  readAppointments,
  readAvailability,
} from '@/lib/server/bookings';
import { createBookingProposal, confirmBookingProposalDetailed } from '@/lib/server/booking-proposals';
import { readNextStructuredAvailability, readStructuredAvailability } from '@/lib/server/structured-booking';
import {
  createAppointmentRescheduleProposal,
  readAppointmentRescheduleAvailability,
} from '@/lib/server/appointment-rescheduling';
import {
  confirmOwnerReschedule,
  prepareOwnerReschedule,
  readOwnerRescheduleAvailability,
  readOwnerRescheduleSource,
} from '@/lib/server/owner-rescheduling';
import { joinWaitlist, readWaitlist } from '@/lib/server/waitlist';
import { readOwnerWaitlistDetail } from '@/lib/server/owner-waitlist';
import {
  confirmClientWaitlistOffer,
  createOwnerWaitlistOffer,
  prepareClientWaitlistOffer,
  readClientWaitlistOffer,
  readOwnerWaitlistOffer,
  waitlistOfferRecordSchema,
  withdrawOwnerWaitlistOffer,
} from '@/lib/server/waitlist-offers';
import { memoryFirestore } from './memoryFirestore';
import { acceptSyntheticConsent } from './consent-fixtures';
import { quotaProtocolEntries } from './response-quota-fixtures';

const chatState = vi.hoisted(() => ({ db: undefined as unknown, engine: vi.fn() }));
vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => chatState.db }));
vi.mock('@/lib/sarin/engine', async original => ({
  ...await original<typeof import('@/lib/sarin/engine')>(),
  completeChat: async (
    messages: unknown,
    tools: unknown,
    options: { beforeDispatch?: (context: { provider: 'ollama'; providerCallId: null }) => Promise<void> },
  ) => {
    await options.beforeDispatch?.({ provider: 'ollama', providerCallId: null });
    return chatState.engine(messages, tools, options);
  },
}));
import { runSarinChat } from '@/lib/server/chat';

const baseNow = Date.parse('2030-01-01T15:00:00Z'); // 10:00 Colombia
const owner = { uid: 'demo-s08-avail-owner', email: 'owner@demo.test', name: 'Owner Demo' };
const admin = { uid: 'demo-s08-avail-admin' };
const client = { uid: 'demo-s08-avail-client', email: 'client@demo.test', name: 'Client Demo' };
const secondClient = { uid: 'demo-s08-avail-client-2', email: 'client2@demo.test', name: 'Client Two' };
const contact = { clientPhone: '573001234567', intakeAnswers: {} };

const limitedRules: BookingTimeRules = {
  minAdvanceMinutes: 60,
  maxHorizonDays: 7,
  rescheduleCutoffMinutes: 0,
  cancelCutoffMinutes: 0,
};

async function seedFixture(rules: BookingTimeRules | null = limitedRules) {
  const memory = memoryFirestore(quotaProtocolEntries);
  const db = memory.db as unknown as Database;
  chatState.db = db;

  const business: Business = {
    ...privateBusinessDraft(owner, baseNow - 86_400_000),
    id: 'demo-s08-avail-biz',
    slug: 'demo-s08-avail-biz',
    name: 'Negocio Demo S08',
    category: 'Servicios',
    phoneWhatsApp: '573001234567',
    subscription: { status: 'active', trialEndsAt: 0, currentPeriodEndsAt: baseNow + 400 * 86_400_000 },
    sarinConfig: { onboardingCompleted: true, tone: '', customRules: '', intakeFields: [] },
    resources: [
      { id: 'one', name: 'Uno', active: true },
      { id: 'two', name: 'Dos', active: true },
    ],
    services: [
      {
        id: 'cut',
        name: 'Corte demo',
        durationMinutes: 30,
        bufferMinutes: 15,
        price: 25000,
        resourceIds: ['one', 'two'],
      },
    ],
    weeklySchedule: Object.fromEntries(
      Array.from({ length: 7 }, (_, day) => [day, { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] }]),
    ),
  };

  const ref = db.collection('businesses').doc(business.id);
  await ref.set(business);
  await db.collection('publicBusinesses').doc(business.slug).set(publicBusiness(business));
  await acceptSyntheticConsent(db, owner.uid, business);
  await acceptSyntheticConsent(db, client.uid, business);
  await acceptSyntheticConsent(db, secondClient.uid, business);
  await saveBookingDataPolicy(
    admin,
    { businessId: business.id, expectedRevision: 0, dataMode: 'general', representedMinorsEnabled: false, reason: 'Demo S08 test' },
    db,
  );

  if (rules) {
    const view = await readOwnerBookingTimePolicy(owner, business.id, undefined, db);
    await saveOwnerBookingTimePolicy(
      owner,
      business.id,
      {
        requestId: 'demo-seed-s08-policy',
        expectedRevision: view.policy.revision,
        expectedBookingDataRevision: view.bookingDataRevision,
        rules,
        reviewed: true,
      },
      db,
    );
  }

  return {
    ...memory,
    db,
    business,
    ref,
    policyRef: ref.collection('bookingTimePolicies').doc('current'),
    scheduleRef: ref.collection('resourceSchedulePolicies').doc('current'),
  };
}

async function savePolicy(db: Database, businessId: string, rules: BookingTimeRules, requestId: string) {
  const view = await readOwnerBookingTimePolicy(owner, businessId, undefined, db);
  return saveOwnerBookingTimePolicy(
    owner,
    businessId,
    {
      requestId,
      expectedRevision: view.policy.revision,
      expectedBookingDataRevision: view.bookingDataRevision,
      rules,
      reviewed: true,
    },
    db,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(baseNow);
  vi.stubEnv('SUPERADMIN_UID', admin.uid);
  vi.stubEnv('SARIN_CHAT_PROVIDER', 'ollama');
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
  vi.stubEnv('SARIN_WAITLIST_OFFERS_ENABLED', 'true');
  chatState.engine.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('R1-S08-03 availability, next, chat, reschedule, waitlist and offers integration', () => {
  it('enforces S08 + S09 across readAvailability, chat, structured availability, proposals, bookings, and client reschedule', async () => {
    const f = await seedFixture();
    const subjectCase = { bookingRequestId: 'demo-s08-case-1', subjectKind: 'self' as const };

    // Add S09 closure on 2030-01-01 12:00-13:00
    const schedView = await readOwnerResourceSchedules(owner, f.business.id, undefined, f.db);
    vi.stubEnv('SARIN_RESOURCE_SCHEDULE_WRITES_ENABLED', 'true');
    await saveOwnerResourceSchedules(
      owner,
      f.business.id,
      {
        requestId: 'demo-s08-s09-closure',
        expectedRevision: schedView.policy.revision,
        expectedBasisFingerprint: schedView.basisFingerprint,
        rules: {
          weekly: [],
          exceptions: [],
          closures: [
            {
              id: 'lunch',
              scope: 'business',
              fromDateKey: '2030-01-01',
              throughDateKey: '2030-01-01',
              interval: { start: '12:00', end: '13:00' },
              label: '',
            },
          ],
        },
      },
      f.db,
    );

    // 10:00 Colombia + 60 min minAdvance => 11:00 is first valid slot; 11:30 blocked by S09 closure
    const sameDay = await readAvailability(f.business, '2030-01-01', 'cut', 'one', f.db);
    expect(sameDay[0].slots[0]).toBe('11:00');
    expect(sameDay[0].slots).not.toContain('11:30');

    // Out-of-window valid day (2030-01-09, > 7d) => 0 slots, resource kept, no catalog error
    const outOfWindow = await readAvailability(f.business, '2030-01-09', 'cut', 'one', f.db);
    expect(outOfWindow).toEqual([{ resourceId: 'one', resourceName: 'Uno', slots: [] }]);
    const structuredOut = await readStructuredAvailability(
      client,
      f.business.id,
      { case: subjectCase, dateKey: '2030-01-09', serviceId: 'cut', resourceId: 'one' },
      f.db,
    );
    expect(structuredOut).toEqual([{ resourceId: 'one', resourceName: 'Uno', slots: [] }]);

    // Chat availability path uses readAvailability with S08 policy
    chatState.engine.mockResolvedValue({
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'tc-1',
          type: 'function',
          function: {
            name: 'interpretar_solicitud',
            arguments: JSON.stringify({
              intent: 'availability',
              selection: { serviceId: 'cut', resourceId: 'one', dateKey: '2030-01-09' },
            }),
          },
        },
      ],
    });
    const chatReply = await runSarinChat({
      user: client,
      body: {
        mode: 'sarin_client',
        tenantId: f.business.id,
        requestId: 'demo-chat-out-window',
        messages: [{ role: 'user', content: 'Horarios para el 9 de enero' }],
      },
    });
    expect(chatReply.reply).toContain('No hay horas libres');

    // Proposal & direct createAppointment reject minAdvance/horizon violations with 409
    await expect(
      createBookingProposal(client, f.business.id, { dateKey: '2030-01-01', startTimeStr: '10:45', serviceId: 'cut', resourceId: 'one' }, 'demo-too-soon-prop', f.db),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      createAppointment(client, f.business.id, { dateKey: '2030-01-09', startTimeStr: '09:00', serviceId: 'cut', resourceId: 'one', ...contact }, 'demo-beyond-horizon-apt', f.db),
    ).rejects.toMatchObject({ status: 409 });

    // Create a valid appointment on 2030-01-05 10:00, then check client reschedule enforces S08
    const apt = await createAppointment(
      client,
      f.business.id,
      { dateKey: '2030-01-05', startTimeStr: '10:00', serviceId: 'cut', resourceId: 'one', ...contact },
      'demo-valid-apt',
      f.db,
    );
    const reschedOut = await readAppointmentRescheduleAvailability(
      client,
      f.business.id,
      { appointmentId: apt.id, sourceRevision: 0, dateKey: '2030-01-09', resourceId: 'one' },
      f.db,
    );
    expect(reschedOut).toEqual([{ resourceId: 'one', resourceName: 'Uno', slots: [] }]);
    await expect(
      createAppointmentRescheduleProposal(
        client,
        f.business.id,
        {
          appointmentId: apt.id,
          sourceRevision: 0,
          requestId: 'demo-resched-out-horizon',
          selection: { dateKey: '2030-01-09', startTimeStr: '09:00', resourceId: 'one' },
        },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Corrupt bookingTimePolicy fails closed with 503 across paths
    await f.policyRef.set({ version: 99 });
    await expect(readAvailability(f.business, '2030-01-02', 'cut', 'one', f.db)).rejects.toMatchObject({
      status: 503,
      code: 'BOOKING_TIME_RULES_UNAVAILABLE',
    });
    await expect(
      runSarinChat({
        user: client,
        body: {
          mode: 'sarin_client',
          tenantId: f.business.id,
          requestId: 'demo-chat-corrupt-s08',
          messages: [{ role: 'user', content: 'Horarios para el 2 de enero' }],
        },
      }),
    ).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_RULES_UNAVAILABLE' });
    await expect(
      readStructuredAvailability(client, f.business.id, { case: subjectCase, dateKey: '2030-01-02', serviceId: 'cut' }, f.db),
    ).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_RULES_UNAVAILABLE' });
    await expect(
      readAppointmentRescheduleAvailability(
        client,
        f.business.id,
        { appointmentId: apt.id, sourceRevision: 0, dateKey: '2030-01-02', resourceId: 'one' },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_RULES_UNAVAILABLE' });
  });

  it('clips next availability by horizon, reads policy once, rejects exceeded fromDateKey, and honors Colombia midnight', async () => {
    const f = await seedFixture();
    const subjectCase = { bookingRequestId: 'demo-next-s08-case', subjectKind: 'self' as const };

    let policyReads = 0;
    const countedDb: Database = {
      collection: name => f.db.collection(name),
      runTransaction: handler =>
        f.db.runTransaction(tx =>
          handler({
            ...tx,
            get: (async (target: DocumentReference | Query) => {
              if ('path' in target && target.path.endsWith('/bookingTimePolicies/current')) {
                policyReads++;
              }
              return tx.get(target as DocumentReference);
            }) as Transaction['get'],
          }),
        ),
    };

    // Block all slots up to 2030-01-08 so clipped 7d window (from 2030-01-02 through 2030-01-08) has 0 slots
    for (let day = 2; day <= 8; day++) {
      const dateKey = `2030-01-0${day}`;
      for (const resourceId of ['one', 'two']) {
        await f.ref.collection('appointments').doc(`block-${dateKey}-${resourceId}`).set({
          id: `block-${dateKey}-${resourceId}`,
          tenantId: f.business.id,
          dateKey,
          resourceId,
          status: 'confirmed',
          type: 'manual_block',
          startTimeStr: '09:00',
          endTimeStr: '17:00',
        });
      }
    }

    const clipped = await readNextStructuredAvailability(
      client,
      f.business.id,
      { case: subjectCase, afterDateKey: '2030-01-01', serviceId: 'cut' },
      countedDb,
    );
    expect(clipped).toEqual({
      dateKey: null,
      availability: [],
      fromDateKey: '2030-01-02',
      throughDateKey: '2030-01-08',
    });
    expect(policyReads).toBe(1);

    // fromDateKey beyond maxHorizonDays (afterDateKey=2030-01-08 => from=2030-01-09 > 2030-01-08) rejects 409
    await expect(
      readNextStructuredAvailability(
        client,
        f.business.id,
        { case: subjectCase, afterDateKey: '2030-01-08', serviceId: 'cut' },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_HORIZON_EXCEEDED' });

    // Colombia midnight crossing during the appointments query uses final server clock
    await savePolicy(
      f.db,
      f.business.id,
      { ...limitedRules, minAdvanceMinutes: 60 },
      'demo-midnight-policy',
    );
    const f2 = await seedFixture({ ...limitedRules, minAdvanceMinutes: 60 });
    // 2030-01-01 23:59:59 Colombia = 2030-01-02T04:59:59Z
    vi.setSystemTime(Date.parse('2030-01-02T04:59:59Z'));
    let rolled = false;
    const midnightDb: Database = {
      collection: name => f2.db.collection(name),
      runTransaction: handler =>
        f2.db.runTransaction(tx =>
          handler({
            ...tx,
            get: (async (target: DocumentReference | Query) => {
              const res = await tx.get(target as DocumentReference);
              const q = target as Query & { filters?: [string, string, unknown][] };
              if (!rolled && q.filters?.some(([field]) => field === 'dateKey')) {
                rolled = true;
                // Advance clock past Colombia midnight to 2030-01-02 08:30:00 Colombia (13:30:00Z)
                vi.setSystemTime(Date.parse('2030-01-02T13:30:00Z'));
              }
              return res;
            }) as Transaction['get'],
          }),
        ),
    };
    const afterMidnight = await readNextStructuredAvailability(
      client,
      f2.business.id,
      { case: subjectCase, afterDateKey: '2030-01-01', serviceId: 'cut', resourceId: 'one' },
      midnightDb,
    );
    // 08:30 Colombia + 60m = 09:30 first allowed slot (09:00 and 09:15 excluded by final clock)
    expect(afterMidnight.dateKey).toBe('2030-01-02');
    expect(afterMidnight.availability[0].slots[0]).toBe('09:30');
  });

  it('allows owner_reschedule beyond commercial notice/horizon up to 366d while preserving S09 and future checks', async () => {
    const f = await seedFixture({
      minAdvanceMinutes: 240,
      maxHorizonDays: 7,
      rescheduleCutoffMinutes: 1440,
      cancelCutoffMinutes: 1440,
    });
    const apt = await createAppointment(
      client,
      f.business.id,
      { dateKey: '2030-01-05', startTimeStr: '10:00', serviceId: 'cut', resourceId: 'one', ...contact },
      'demo-owner-resched-src',
      f.db,
    );
    const source = await readOwnerRescheduleSource(owner, f.business.id, apt.id, f.db);

    // Same day at 10:30 Colombia (30 min from now=10:00, < 240 min client minAdvance) is available to owner
    const sameDay = await readOwnerRescheduleAvailability(
      owner,
      f.business.id,
      apt.id,
      { ...source.expectation, dateKey: '2030-01-01', resourceId: 'one' },
      f.db,
    );
    expect(sameDay[0].slots).not.toContain('10:00');
    expect(sameDay[0].slots).toContain('10:30');

    // 20 days out (> 7d commercial horizon, <= 366d) works end-to-end for owner
    const day20 = await readOwnerRescheduleAvailability(
      owner,
      f.business.id,
      apt.id,
      { ...source.expectation, dateKey: '2030-01-21', resourceId: 'one' },
      f.db,
    );
    expect(day20[0].slots).toContain('09:00');

    const prepared = await prepareOwnerReschedule(
      owner,
      f.business.id,
      apt.id,
      {
        requestId: 'demo-owner-move-20d',
        ...source.expectation,
        selection: { dateKey: '2030-01-21', startTimeStr: '09:00', resourceId: 'one' },
      },
      f.db,
    );
    const confirmed = await confirmOwnerReschedule(owner, f.business.id, prepared.proposal.id, f.db);
    expect(confirmed.appointment.dateKey).toBe('2030-01-21');
    expect(confirmed.appointment.startTimeStr).toBe('09:00');

    // Corrupt policy fails closed with 503
    const updatedSource = await readOwnerRescheduleSource(owner, f.business.id, apt.id, f.db);
    await f.policyRef.set({ version: 99 });
    await expect(
      readOwnerRescheduleAvailability(
        owner,
        f.business.id,
        apt.id,
        { ...updatedSource.expectation, dateKey: '2030-01-22' },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('enforces S08 on waitlist join without closing existing out-of-window waitlist entries', async () => {
    const f = await seedFixture(limitedRules);
    const subjectCase = { bookingRequestId: 'demo-wait-s08-case', subjectKind: 'self' as const };

    // Fill 2030-01-03 (within 7d horizon)
    for (const resourceId of ['one', 'two']) {
      await f.ref.collection('appointments').doc(`full-${resourceId}`).set({
        id: `full-${resourceId}`,
        tenantId: f.business.id,
        dateKey: '2030-01-03',
        resourceId,
        status: 'confirmed',
        type: 'manual_block',
        startTimeStr: '09:00',
        endTimeStr: '17:00',
      });
    }

    // Beyond 7d horizon -> 409 BOOKING_HORIZON_EXCEEDED, no writes
    const beforeHorizon = structuredClone([...f.rows]);
    await expect(
      joinWaitlist(
        client,
        f.business.id,
        { requestId: 'demo-wait-beyond', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-09' },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_HORIZON_EXCEEDED' });
    expect([...f.rows]).toEqual(beforeHorizon);

    // Late at night (23:30 Colombia on 2030-01-01 = 2030-01-02T04:30:00Z) with minAdvanceMinutes: 60 -> no remaining time on 2030-01-01
    vi.setSystemTime(Date.parse('2030-01-02T04:30:00Z'));
    await expect(
      joinWaitlist(
        client,
        f.business.id,
        { requestId: 'demo-wait-late', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-01' },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });

    // Valid join on full day 2030-01-03 at 10:00 Colombia
    vi.setSystemTime(baseNow);
    const joined = await joinWaitlist(
      client,
      f.business.id,
      { requestId: 'demo-wait-ok', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-03' },
      f.db,
    );
    expect(joined.request?.status).toBe('waiting');

    // Shorten horizon? No smaller option than 7d, so join on 2030-01-08 (day 7) with 7d, wait 1 day -> 2030-01-02? No, 2030-01-01+7=2030-01-08.
    // Instead test with 14d -> join 2030-01-12 -> shorten to 7d!
    await savePolicy(f.db, f.business.id, { ...limitedRules, maxHorizonDays: 14 }, 'demo-widen-14d');
    for (const resourceId of ['one', 'two']) {
      await f.ref.collection('appointments').doc(`full-12-${resourceId}`).set({
        id: `full-12-${resourceId}`,
        tenantId: f.business.id,
        dateKey: '2030-01-12',
        resourceId,
        status: 'confirmed',
        type: 'manual_block',
        startTimeStr: '09:00',
        endTimeStr: '17:00',
      });
    }
    const joined12 = await joinWaitlist(
      secondClient,
      f.business.id,
      { requestId: 'demo-wait-day12', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-12' },
      f.db,
    );
    expect(joined12.request?.status).toBe('waiting');

    // Shorten horizon back to 7d and free one resource on 2030-01-12
    await savePolicy(f.db, f.business.id, limitedRules, 'demo-shorten-7d');
    await f.ref.collection('appointments').doc('full-12-one').delete();

    const afterRead = await readWaitlist(secondClient, f.business.id, f.db);
    expect(afterRead.request).toMatchObject({ id: joined12.request!.id, status: 'waiting', dateKey: '2030-01-12' });

    const recordId = (await f.ref.collection('waitlistRequests').get()).docs.find(d => d.data().ownerUid === secondClient.uid)!.id;
    const ownerDetail = await readOwnerWaitlistDetail(owner, f.business.id, recordId, f.db);
    expect(ownerDetail.state).toBe('waiting');
    expect(ownerDetail.availability.every(r => r.slots.length === 0)).toBe(true);
  });

  it('binds timingFingerprint on waitlist offers, uses client_booking, invalidates on policy change, and keeps booked replay', async () => {
    const f = await seedFixture(limitedRules);
    const subjectCase = { bookingRequestId: 'demo-offer-wait-case', subjectKind: 'self' as const };
    // Fill 2030-01-01 completely, join waitlist, then free 'one'
    for (const resourceId of ['one', 'two']) {
      await f.ref.collection('appointments').doc(`block-01-${resourceId}`).set({
        id: `block-01-${resourceId}`,
        tenantId: f.business.id,
        dateKey: '2030-01-01',
        resourceId,
        status: 'confirmed',
        type: 'manual_block',
        startTimeStr: '09:00',
        endTimeStr: '17:00',
      });
    }
    const waitState = await joinWaitlist(
      client,
      f.business.id,
      { requestId: 'demo-wait-for-offer', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-01' },
      f.db,
    );
    await f.ref.collection('appointments').doc('block-01-one').delete();

    const recordId = (await f.ref.collection('waitlistRequests').get()).docs[0].id;
    const head = { expectedWaitlistRevision: waitState.revision, expectedHeadRevision: 0, entryId: waitState.request!.id };

    // Owner offer uses client_booking: 10:30 (30 min from 10:00) violates minAdvanceMinutes=60 -> 409
    await expect(
      createOwnerWaitlistOffer(
        owner,
        f.business.id,
        recordId,
        { ...head, requestId: 'demo-offer-too-soon', selection: { resourceId: 'one', startTimeStr: '10:30' } },
        f.db,
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Valid offer at 11:00 stores timingFingerprint privately (not leaked in public DTO)
    const created = await createOwnerWaitlistOffer(
      owner,
      f.business.id,
      recordId,
      { ...head, requestId: 'demo-offer-valid-11', selection: { resourceId: 'one', startTimeStr: '11:00' } },
      f.db,
    );
    const expectedFp = serverBookingTimePolicyFingerprint({ version: 1, revision: 1, rules: limitedRules });
    const storedOffer = waitlistOfferRecordSchema.parse(
      (await f.ref.collection('waitlistOffers').doc(created.recovery.offer.id).get()).data(),
    );
    expect(storedOffer.timingFingerprint).toBe(expectedFp);
    expect(JSON.stringify(created.recovery)).not.toContain('timingFingerprint');

    // Client prepares proposal -> stores same timingFingerprint, omitted from DTO
    const prepared = await prepareClientWaitlistOffer(
      client,
      f.business.id,
      created.recovery.offer.id,
      { requestId: 'demo-client-offer-prop-1' },
      f.db,
    );
    const afterProp = waitlistOfferRecordSchema.parse(
      (await f.ref.collection('waitlistOffers').doc(created.recovery.offer.id).get()).data(),
    );
    expect(afterProp.proposal?.timingFingerprint).toBe(expectedFp);
    expect(JSON.stringify(prepared.proposal)).not.toContain('timingFingerprint');

    // Policy changes (even reverting to default rules at revision 2): GET shows policy_changed with 0 writes; prepare/confirm fail 409
    await savePolicy(f.db, f.business.id, DEFAULT_BOOKING_TIME_POLICY.rules, 'demo-policy-rev2');
    const beforeGet = structuredClone([...f.rows]);
    expect((await readOwnerWaitlistOffer(owner, f.business.id, created.recovery.offer.id, f.db)).usability).toBe('policy_changed');
    expect((await readClientWaitlistOffer(client, f.business.id, created.recovery.offer.id, f.db)).usability).toBe('policy_changed');
    expect([...f.rows]).toEqual(beforeGet);
    await expect(
      confirmClientWaitlistOffer(client, f.business.id, created.recovery.offer.id, contact, f.db),
    ).rejects.toMatchObject({ status: 409, code: 'OFFER_CHANGED' });

    // Withdraw first offer, then create a second offer under rev 2, confirm it, then change policy to rev 3 -> booked replay survives
    await withdrawOwnerWaitlistOffer(owner, f.business.id, created.recovery.offer.id, f.db);
    const created2 = await createOwnerWaitlistOffer(
      owner,
      f.business.id,
      recordId,
      {
        requestId: 'demo-offer-valid-rev2',
        entryId: waitState.request!.id,
        expectedWaitlistRevision: waitState.revision,
        expectedHeadRevision: 1,
        selection: { resourceId: 'one', startTimeStr: '11:00' },
      },
      f.db,
    );
    await prepareClientWaitlistOffer(
      client,
      f.business.id,
      created2.recovery.offer.id,
      { requestId: 'demo-client-offer-prop-2' },
      f.db,
    );
    const booked = await confirmClientWaitlistOffer(client, f.business.id, created2.recovery.offer.id, contact, f.db);
    await savePolicy(f.db, f.business.id, limitedRules, 'demo-policy-rev3');
    const replayed = await confirmClientWaitlistOffer(client, f.business.id, created2.recovery.offer.id, contact, f.db);
    expect(replayed).toEqual({ ...booked, replayed: true });
  });

  it('treats legacy waitlist offer without timingFingerprint as default rev 0 and rejects once policy revision > 0', async () => {
    const f = await seedFixture(null);
    const subjectCase = { bookingRequestId: 'demo-legacy-offer-case', subjectKind: 'self' as const };
    for (const resourceId of ['one', 'two']) {
      await f.ref.collection('appointments').doc(`block-leg-${resourceId}`).set({
        id: `block-leg-${resourceId}`,
        tenantId: f.business.id,
        dateKey: '2030-01-01',
        resourceId,
        status: 'confirmed',
        type: 'manual_block',
        startTimeStr: '09:00',
        endTimeStr: '17:00',
      });
    }
    const waitState = await joinWaitlist(
      client,
      f.business.id,
      { requestId: 'demo-wait-legacy', expectedRevision: 0, case: subjectCase, serviceId: 'cut', dateKey: '2030-01-01' },
      f.db,
    );
    await f.ref.collection('appointments').doc('block-leg-one').delete();
    const recordId = (await f.ref.collection('waitlistRequests').get()).docs[0].id;
    const created = await createOwnerWaitlistOffer(
      owner,
      f.business.id,
      recordId,
      {
        requestId: 'demo-offer-legacy',
        entryId: waitState.request!.id,
        expectedWaitlistRevision: waitState.revision,
        expectedHeadRevision: 0,
        selection: { resourceId: 'one', startTimeStr: '11:00' },
      },
      f.db,
    );
    // Strip timingFingerprint to simulate pre-S08 persisted offer at rev 0
    const rawOffer = (await f.ref.collection('waitlistOffers').doc(created.recovery.offer.id).get()).data()!;
    const { timingFingerprint: _omit, ...legacyOffer } = rawOffer;
    await f.ref.collection('waitlistOffers').doc(created.recovery.offer.id).set(legacyOffer);

    expect((await readClientWaitlistOffer(client, f.business.id, created.recovery.offer.id, f.db)).usability).toBe('ready');

    // Once policy advances to revision 1 (even with default rules), legacy offer becomes policy_changed / 409
    await savePolicy(f.db, f.business.id, DEFAULT_BOOKING_TIME_POLICY.rules, 'demo-legacy-bump-rev1');
    expect((await readClientWaitlistOffer(client, f.business.id, created.recovery.offer.id, f.db)).usability).toBe('policy_changed');
    await expect(
      prepareClientWaitlistOffer(client, f.business.id, created.recovery.offer.id, { requestId: 'demo-legacy-prep' }, f.db),
    ).rejects.toMatchObject({ status: 409, code: 'OFFER_CHANGED' });
  });

  it('shortHorizonDoesNotHideOwnerAgendaHistoryOrExistingFutureAppointment', async () => {
    const f = await seedFixture(DEFAULT_BOOKING_TIME_POLICY.rules);

    // Seed historical appointment (30 days ago: 2029-12-02) and future appointment (20 days out: 2030-01-21)
    const pastApt: Appointment = {
      id: 'demo-past-apt',
      tenantId: f.business.id,
      dateKey: '2029-12-02',
      startTimeStr: '10:00',
      endTimeStr: '10:30',
      startAt: Date.parse('2029-12-02T15:00:00Z'),
      endAt: Date.parse('2029-12-02T15:30:00Z'),
      reservedUntilAt: Date.parse('2029-12-02T15:45:00Z'),
      type: 'appointment',
      resourceId: 'one',
      serviceId: 'cut',
      serviceName: 'Corte demo',
      price: 25000,
      client: { uid: client.uid, name: 'Client Demo', email: client.email, phone: contact.clientPhone, intakeAnswers: {} },
      status: 'completed',
      createdBy: 'sarin_client',
      createdAt: Date.parse('2029-12-01T15:00:00Z'),
    };
    await f.ref.collection('appointments').doc(pastApt.id).set(pastApt);

    const futureApt = await createAppointment(
      client,
      f.business.id,
      { dateKey: '2030-01-21', startTimeStr: '10:00', serviceId: 'cut', resourceId: 'one', ...contact },
      'demo-future-before-shorten',
      f.db,
    );

    // Shorten horizon to 7 days & minAdvance 1440 min
    await savePolicy(f.db, f.business.id, { ...limitedRules, minAdvanceMinutes: 1440, maxHorizonDays: 7 }, 'demo-shorten-policy');

    expect((await readAppointments(f.business.id, '2029-12-02', owner, f.db)).map(a => a.id)).toEqual([pastApt.id]);
    expect((await readAppointments(f.business.id, '2030-01-21', owner, f.db)).map(a => a.id)).toEqual([futureApt.id]);
    expect((await readAppointments(f.business.id, '2030-01-21', client, f.db)).map(a => a.id)).toEqual([futureApt.id]);

    // Manual block and cancellation outside 7d horizon continue working
    const block = await createManualBlock(
      owner,
      f.business.id,
      { dateKey: '2030-01-21', startTimeStr: '12:00', endTimeStr: '13:00', resourceId: 'one', requestId: 'demo-block-20d' },
      f.db,
    );
    expect(block.dateKey).toBe('2030-01-21');
    const cancelled = await cancelAppointment(client, f.business.id, futureApt.id, f.db);
    expect(cancelled.status).toBe('cancelled_by_client');
  });
});
