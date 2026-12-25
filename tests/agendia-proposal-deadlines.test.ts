import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBookingProposal, confirmBookingProposal, recoverBookingProposal } from '@/lib/server/booking-proposals';
import { DEFAULT_BOOKING_TIME_RULES } from '@/lib/booking-time-rules';
import { consentedFirestore } from './consent-fixtures';
import { rescheduleActor as client, rescheduleBusiness as business, rescheduleNow as now,
  rescheduleSelection as selection, rescheduleSource as source, rescheduleSourcePath } from './appointment-reschedule-contract';

const target = Date.parse('2030-01-07T15:00:00Z');
const requestId = 'demo-deadline-proposal';
const policy = { version: 1, businessId: business.id, revision: 1, updatedAt: now, rules: {
  ...DEFAULT_BOOKING_TIME_RULES, minAdvanceMinutes: 30, cancelCutoffMinutes: 60, rescheduleCutoffMinutes: 120,
} };
const path = 'businesses/' + business.id + '/bookingTimePolicies/current';
function arrange(snapshot = false) {
  const terms = { version: 1, policyRevision: 0, cancelCutoffMinutes: 240, rescheduleCutoffMinutes: 720 };
  return consentedFirestore({
    ['businesses/' + business.id]: { ...business },
    [path]: policy,
    [rescheduleSourcePath]: { ...source, ...(snapshot ? { bookingTimeTerms: terms } : {}) },
  }, [client.uid, business.ownerUid]);
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

it.each(['new', 'snapshot', 'legacy'] as const)('returns %s terms for the target without disclosing the private binding', async kind => {
  const { db } = arrange(kind === 'snapshot');
  const context = kind === 'new' ? undefined : { appointmentId: source.id, sourceRevision: 0 };
  const proposal = await createBookingProposal(client, business.id, selection, requestId, db, undefined, context);
  const cancel = kind === 'new' ? 60 : kind === 'snapshot' ? 240 : 0;
  const change = kind === 'new' ? 120 : kind === 'snapshot' ? 720 : 0;
  expect(proposal.timing).toEqual({ minAdvanceMinutes: 30, maxHorizonDays: policy.rules.maxHorizonDays,
    serverNow: now, cancelDeadlineAt: target - cancel * 60000, rescheduleDeadlineAt: target - change * 60000, termsSource: kind });
  expect(JSON.stringify(proposal)).not.toMatch(/policyFingerprint|sourceFingerprint|bookingTimeBinding/);
  vi.setSystemTime(now + 1000);
  const recovery = await recoverBookingProposal(client, business.id, requestId, db);
  expect(recovery?.proposal.timing).toEqual({ ...proposal.timing, serverNow: now + 1000 });
  expect((await createBookingProposal(client, business.id, selection, requestId, db, undefined, context)).timing).toEqual(recovery?.proposal.timing);
});

it('does not substitute a newer policy when recovering an unconfirmed proposal', async () => {
  const { db, rows } = arrange();
  await createBookingProposal(client, business.id, selection, requestId, db);
  rows.get(path)!.data.revision = 2;
  await expect(recoverBookingProposal(client, business.id, requestId, db)).rejects.toMatchObject({ code: 'BOOKING_TIME_POLICY_CHANGED' });
});

it('recovers the actual confirmation even after a later change to policy or expiry', async () => {
  const { db, rows } = arrange();
  const p = await createBookingProposal(client, business.id, selection, requestId, db);
  const appointment = await confirmBookingProposal(client, business.id, p.id, { clientPhone: '573001234567', intakeAnswers: {} }, db);
  rows.get(path)!.data.revision = 2;
  vi.setSystemTime(p.expiresAt + 1);
  const recovered = await recoverBookingProposal(client, business.id, requestId, db);
  expect(recovered?.appointment).toEqual(appointment);
  expect(recovered?.appointment?.bookingTimeTerms?.policyRevision).toBe(1);
});
