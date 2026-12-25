import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database, DocumentReference, Transaction } from '@/lib/storage/types';
import { DEFAULT_BOOKING_TIME_RULES, type AppointmentTimeTerms } from '@/lib/booking-time-rules';
import { bookingTimeBindingSchema } from '@/lib/server/booking-time-terms';
import { cancelAppointment, prepareAppointmentInTransaction } from '@/lib/server/bookings';
import { confirmBookingProposal, confirmBookingProposalDetailed, createBookingProposal, recoverBookingProposal } from '@/lib/server/booking-proposals';
import { readAppointmentRescheduleAvailability } from '@/lib/server/appointment-rescheduling';
import { classifyBackupDocument } from '../scripts/lib/recovery-classification.mjs';
import { consentedFirestore } from './consent-fixtures';
import {
  rescheduleActor as client, rescheduleBusiness as business, rescheduleContact as contact, rescheduleNow as now,
  rescheduleSelection as selection, rescheduleSource as source, rescheduleSourcePath as path,
} from './appointment-reschedule-contract';

const terms: AppointmentTimeTerms = { version: 1, policyRevision: 3, cancelCutoffMinutes: 60, rescheduleCutoffMinutes: 120 };
const policyPath = `businesses/${business.id}/bookingTimePolicies/current`;
const requestId = 'client-change-terms';
const context = { appointmentId: source.id, sourceRevision: 0 };
const proposal = (db: Database) => createBookingProposal(client, business.id, selection, requestId, db, undefined, context);
const confirm = (db: Database, id: string) => confirmBookingProposal(client, business.id, id, contact, db);
const policy = (revision: number, minutes = 240) => ({
  version: 1, revision, businessId: business.id, updatedAt: now,
  rules: { ...DEFAULT_BOOKING_TIME_RULES, cancelCutoffMinutes: minutes, rescheduleCutoffMinutes: 720 },
});

function scenario(saved: unknown = terms, useDefault = false) {
  return consentedFirestore({
    [`businesses/${business.id}`]: { ...business },
    [path]: { ...source, bookingTimeTerms: saved },
    ...(!useDefault && { [policyPath]: policy(7) }),
  }, [client.uid, business.ownerUid]);
}

function delayUntilReminderRead(db: Database, at: number): Database {
  return { ...db, runTransaction: (handler, options) => db.runTransaction(tx => {
    const guarded = new Proxy(tx, { get(target, key) {
      if (key !== 'get') return Reflect.get(target, key);
      return async (ref: DocumentReference) => {
        const snapshot = await target.get(ref);
        if (ref.path?.startsWith('externalReminderJobs/')) vi.setSystemTime(at);
        return snapshot;
      };
    } }) as Transaction;
    return handler(guarded);
  }, options) };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

it('retains the original terms when a client moves, then applies them relative to the new time', async () => {
  const { db, rows } = scenario();
  const offer = await proposal(db);
  const record = rows.get('bookingProposals/' + offer.id)!.data;
  const binding = bookingTimeBindingSchema.parse(record.bookingTimeBinding);
  expect(binding).toMatchObject({ version: 1, policyRevision: 7 });
  expect(offer).not.toHaveProperty('bookingTimeBinding');
  expect(classifyBackupDocument('bookingProposals/' + offer.id, record, now).kind).toBe('control');
  expect(() => classifyBackupDocument('bookingProposals/' + offer.id, { ...record, bookingTimeBinding: { ...binding, unexpected: true } }, now)).toThrow();
  const moved = await confirm(db, offer.id);
  expect(moved.bookingTimeTerms).toEqual(terms);
  expect(moved.startAt).not.toBe(source.startAt);
  await db.collection('businesses').doc(business.id).collection('bookingTimePolicies').doc('current').set(policy(8, 720));
  vi.setSystemTime(moved.startAt - 60 * 60000);
  const before = structuredClone([...rows]);
  await expect(cancelAppointment(client, business.id, moved.id, db)).rejects.toMatchObject({ status: 409, code: 'CLIENT_CANCEL_DEADLINE_PASSED' });
  expect(await confirm(db, offer.id)).toEqual(moved);
  expect(await recoverBookingProposal(client, business.id, requestId, db)).toMatchObject({ appointment: moved });
  expect([...rows]).toEqual(before);
  await expect(cancelAppointment({ uid: business.ownerUid }, business.id, moved.id, db)).resolves.toMatchObject({ status: 'cancelled_by_owner' });
  await expect(cancelAppointment(client, business.id, moved.id, db)).resolves.toMatchObject({ status: 'cancelled_by_owner' });
});

it('allows cancellation before the saved cutoff even if the business has since tightened the rules', async () => {
  const { db } = scenario();
  vi.setSystemTime(source.startAt - 60 * 60000 - 1);
  await expect(cancelAppointment(client, business.id, source.id, db)).resolves.toMatchObject({ status: 'cancelled_by_client', bookingTimeTerms: terms });
});

it('timestamps the applied move and its receipt at the final check, including on replay', async () => {
  const { db, rows } = scenario();
  const offer = await proposal(db);
  const checkedAt = now + 60000;
  const result = await confirmBookingProposalDetailed(client, business.id, offer.id, contact, delayUntilReminderRead(db, checkedAt));
  expect(result.appointment.rescheduledAt).toBe(checkedAt);
  expect(result.rescheduleResult?.confirmedAt).toBe(checkedAt);
  const locks = [...rows].filter(([key]) => key.includes('/bookingLocks/'));
  expect(locks.length).toBeGreaterThan(0);
  expect(locks.every(([, row]) => row.data.updatedAt === checkedAt)).toBe(true);
  vi.setSystemTime(offer.expiresAt + 1);
  expect(await confirmBookingProposalDetailed(client, business.id, offer.id, contact, db)).toEqual(result);
});

it.each(['reschedule', 'cancel'] as const)('checks the %s deadline again after the last reminder read', async action => {
  const { db, rows } = scenario();
  const at = source.startAt - (action === 'reschedule' ? 120 : 60) * 60000;
  vi.setSystemTime(at - 1);
  const offer = action === 'reschedule' ? await proposal(db) : null;
  const before = structuredClone([...rows]);
  const slow = delayUntilReminderRead(db, at);
  await expect(offer ? confirm(slow, offer.id) : cancelAppointment(client, business.id, source.id, slow)).rejects.toMatchObject({
    status: 409, code: action === 'reschedule' ? 'CLIENT_RESCHEDULE_DEADLINE_PASSED' : 'CLIENT_CANCEL_DEADLINE_PASSED',
  });
  expect(Date.now()).toBe(at);
  expect([...rows]).toEqual(before);
});

it('denies rescheduling from the exact source cutoff even when the proposed destination remains available', async () => {
  const { db } = scenario();
  vi.setSystemTime(source.startAt - 120 * 60000);
  const error = { status: 409, code: 'CLIENT_RESCHEDULE_DEADLINE_PASSED' };
  await expect(proposal(db)).rejects.toMatchObject(error);
  await expect(readAppointmentRescheduleAvailability(client, business.id, { ...context, dateKey: selection.dateKey }, db)).rejects.toMatchObject(error);
});

it('rechecks policy contents when preparing, recovering and confirming the same pending proposal', async () => {
  const { db, rows } = scenario();
  const offer = await proposal(db);
  await db.collection('businesses').doc(business.id).collection('bookingTimePolicies').doc('current').set(policy(7, 60));
  const before = structuredClone([...rows]);
  for (const retry of [() => proposal(db), () => recoverBookingProposal(client, business.id, requestId, db), () => confirm(db, offer.id)]) {
    await expect(retry()).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
  }
  expect([...rows]).toEqual(before);
});

it.each([true, false])('accepts pending legacy proposals only at defaults (defaults = %s)', async defaults => {
  const { db, rows } = scenario(terms, defaults);
  const offer = await proposal(db);
  delete rows.get('bookingProposals/' + offer.id)!.data.bookingTimeBinding;
  if (defaults) await expect(confirm(db, offer.id)).resolves.toMatchObject({ bookingTimeTerms: terms });
  else await expect(confirm(db, offer.id)).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
});

it('does not treat malformed saved terms as a legacy appointment', async () => {
  const { db, rows } = scenario({ ...terms, cancelCutoffMinutes: -1 });
  const before = structuredClone([...rows]);
  const error = { status: 503, code: 'BOOKING_TIME_TERMS_UNAVAILABLE' };
  await expect(proposal(db)).rejects.toMatchObject(error);
  await expect(cancelAppointment(client, business.id, source.id, db)).rejects.toMatchObject(error);
  expect([...rows]).toEqual(before);
});

it('never charges for or creates a proposal when the window closes during quota preparation', async () => {
  const { db, rows } = scenario();
  const before = structuredClone([...rows]);
  const charge = vi.fn();
  await expect(createBookingProposal(client, business.id, selection, requestId, db, undefined, undefined, {
    prepare: async () => { vi.setSystemTime(now + 600000); return charge; },
  })).rejects.toMatchObject({ status: 409, code: 'BOOKING_PROPOSAL_EXPIRED' });
  expect(charge).not.toHaveBeenCalled();
  expect([...rows]).toEqual(before);
});

it('rejects a plan expiring between preparation and the first write', async () => {
  const { db, rows } = scenario();
  const expiring = { ...business, subscription: { ...business.subscription, currentPeriodEndsAt: now + 1 } };
  await db.collection('businesses').doc(business.id).set(expiring);
  const before = structuredClone([...rows]);
  await expect(db.runTransaction(async tx => {
    const pending = await prepareAppointmentInTransaction(tx, client, expiring, {
      ...selection, clientPhone: '573001234567', intakeAnswers: {},
    }, requestId, db, now);
    expect(pending.kind).toBe('new');
    vi.setSystemTime(now + 1);
    if (pending.kind === 'new') pending.apply();
  })).rejects.toMatchObject({ status: 402 });
  expect([...rows]).toEqual(before);
});
