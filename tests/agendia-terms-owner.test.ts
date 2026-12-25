import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database, DocumentReference, Transaction } from '@/lib/storage/types';
import { DEFAULT_BOOKING_TIME_RULES, type BookingTimePolicy } from '@/lib/booking-time-rules';
import { serverBookingTimePolicyFingerprint } from '@/lib/server/booking-time-rules';
import {
  confirmOwnerReschedule, prepareOwnerReschedule, readOwnerRescheduleProposal, readOwnerRescheduleSource,
} from '@/lib/server/owner-rescheduling';
import { memoryFirestore } from './memoryFirestore';
import {
  ownerRescheduleActor as owner, ownerRescheduleBusiness as business, ownerRescheduleNow as now,
  ownerRescheduleSelection as selection, ownerRescheduleSource as source, seedOwnerRescheduleScenario,
} from './owner-rescheduling-contract';

const terms = { version: 1, policyRevision: 2, rescheduleCutoffMinutes: 10080, cancelCutoffMinutes: 1440 } as const;
const policy: BookingTimePolicy = {
  version: 1, revision: 3,
  rules: { ...DEFAULT_BOOKING_TIME_RULES, minAdvanceMinutes: 2880, maxHorizonDays: 7, cancelCutoffMinutes: 60 },
};
let db: Database;
const tenant = () => db.collection('businesses').doc(business.id);
const original = () => tenant().collection('appointments').doc(source.id);
const proposalRef = (id: string) => tenant().collection('ownerRescheduleProposals').doc(id);
const policyRef = () => tenant().collection('bookingTimePolicies').doc('current');
const savePolicy = (input = policy) => policyRef().set({ ...input, businessId: business.id, updatedAt: now });
const readSource = () => readOwnerRescheduleSource(owner, business.id, source.id, db);
const confirm = (id: string, connection = db) => confirmOwnerReschedule(owner, business.id, id, connection);
async function prepare(target = selection) {
  const command = { ...(await readSource()).expectation, requestId: 'owner-terms-command', selection: target };
  const run = () => prepareOwnerReschedule(owner, business.id, source.id, command, db);
  return { ...(await run()).proposal, run };
}
async function dropBinding(id: string) {
  const { bookingTimeBinding: _binding, ...legacy } = (await proposalRef(id).get()).data()!;
  await proposalRef(id).set(legacy);
}

// Trigger a change after the last reminder lookup, including the path without email delivery.
function duringInvalidation(change: () => Promise<unknown> | void): Database {
  return {
    collection: name => db.collection(name),
    runTransaction: (handler, options) => db.runTransaction(tx => handler({
      ...tx,
      get: (async target => {
        const snapshot = await tx.get(target as DocumentReference);
        if ((target as DocumentReference).path.startsWith('externalReminderJobs/')) await change();
        return snapshot;
      }) as Transaction['get'],
    }), options),
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
  db = memoryFirestore().db;
  await seedOwnerRescheduleScenario(db);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('keeps saved terms after the client cutoff and beyond the commercial horizon, with a private binding', async () => {
  await original().set({ ...source, bookingTimeTerms: terms });
  await savePolicy();
  const { id, run } = await prepare({ ...selection, dateKey: '2030-01-14' });
  const saved = (await proposalRef(id).get()).data()!;
  expect(saved.bookingTimeBinding).toEqual({ version: 1, policyRevision: 3, policyFingerprint: serverBookingTimePolicyFingerprint(policy) });
  expect((await run()).proposal).not.toHaveProperty('bookingTimeBinding');
  const applied = await confirm(id);
  expect(applied.appointment).toMatchObject({ bookingTimeTerms: terms, dateKey: '2030-01-14', rescheduleRevision: 1 });
  expect((await original().get()).data()?.bookingTimeTerms).toEqual(terms);
  const proof = (await proposalRef(id).get()).data()!;
  await policyRef().set({ revision: 'corrupt' });
  vi.setSystemTime(saved.expiresAt + 1);
  expect(await confirm(id)).toEqual({ ...applied, replayed: true });
  expect(await run()).toMatchObject({ proposal: { expiresAt: saved.expiresAt }, replayed: true });
  expect((await readOwnerRescheduleProposal(owner, business.id, id, db)).proposal).not.toHaveProperty('bookingTimeBinding');
  expect((await proposalRef(id).get()).data()).toEqual(proof);
});

it('retries a concurrent policy edit without applying stale terms or extending the original proposal', async () => {
  const { id, run } = await prepare();
  const before = (await proposalRef(id).get()).data();
  const change = vi.fn(() => savePolicy());
  await expect(confirm(id, duringInvalidation(change))).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
  expect(change).toHaveBeenCalledOnce();
  expect((await run()).replayed).toBe(true);
  expect((await proposalRef(id).get()).data()).toEqual(before);
  expect((await original().get()).data()).toEqual(source);
  expect((await tenant().collection('bookingLocks').get()).size).toBe(0);
  expect((await db.collection('externalReminderJobs').get()).size).toBe(0);
});

it('rejects a rules change even if the revision was not incremented', async () => {
  await savePolicy();
  const { id } = await prepare();
  await savePolicy({ ...policy, rules: { ...policy.rules, cancelCutoffMinutes: 120 } });
  await expect(confirm(id)).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
});

it('allows a pending legacy proposal only at revision zero with the original default rules', async () => {
  const { id } = await prepare();
  await dropBinding(id);
  await savePolicy({ ...policy, revision: 0 });
  await expect(confirm(id)).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
  await savePolicy({ ...policy, rules: DEFAULT_BOOKING_TIME_RULES });
  await expect(confirm(id)).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
  await policyRef().delete();
  const applied = await confirm(id);
  expect(applied.appointment).not.toHaveProperty('bookingTimeTerms');
  await savePolicy();
  expect(await confirm(id)).toEqual({ ...applied, replayed: true });
  expect((await proposalRef(id).get()).data()).not.toHaveProperty('bookingTimeBinding');
});

it('fails closed on an invalid binding or malformed source terms', async () => {
  const { id } = await prepare();
  const proposal = (await proposalRef(id).get()).data()!;
  for (const invalid of [undefined, null, { ...proposal.bookingTimeBinding, extra: true }]) {
    await proposalRef(id).set({ ...proposal, bookingTimeBinding: invalid });
    await expect(confirm(id)).rejects.toMatchObject({ status: 503 });
  }
  await proposalRef(id).set(proposal);
  await original().set({ ...source, bookingTimeTerms: { ...terms, cancelCutoffMinutes: 55 } });
  await expect(readSource()).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_TERMS_UNAVAILABLE' });
  await expect(confirm(id)).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_TERMS_UNAVAILABLE' });
  expect((await tenant().collection('bookingLocks').get()).size).toBe(0);
});

it('closes a proposal expiring during reminder invalidation without changing the appointment', async () => {
  const { id, expiresAt } = await prepare();
  const delayed = duringInvalidation(() => { vi.setSystemTime(expiresAt); });
  await expect(confirm(id, delayed)).rejects.toMatchObject({ status: 409, code: 'OWNER_RESCHEDULE_PROPOSAL_CLOSED' });
  expect((await proposalRef(id).get()).data()).toMatchObject({ state: 'closed', closedAt: expiresAt });
  expect((await original().get()).data()).toEqual(source);
  expect((await tenant().collection('bookingLocks').get()).size).toBe(0);
});

it('rechecks the target after the last read even when the source is still in the future', async () => {
  const later = {
    ...source, startTimeStr: '11:00', endTimeStr: '11:30', startAt: source.startAt + 7200000,
    endAt: source.endAt + 7200000, reservedUntilAt: source.reservedUntilAt + 7200000,
  };
  await original().set(later);
  vi.setSystemTime(source.startAt + 3600000 - 30000);
  const { id, target } = await prepare();
  const delayed = duringInvalidation(() => { vi.setSystemTime(target.startAt); });
  await expect(confirm(id, delayed)).rejects.toMatchObject({ status: 409, code: 'BOOKING_ADVANCE_REQUIRED' });
  expect((await original().get()).data()).toEqual(later);
  expect((await proposalRef(id).get()).data()?.state).toBe('prepared');
});
