import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Business } from '@/types/firestore';
import type { Database, Transaction } from '@/lib/storage/types';
import { StorageError } from '@/lib/storage/database';
import { privateBusinessDraft, publicBusiness, stableDocumentId } from '@/lib/server/businesses';
import { saveBookingDataPolicy } from '@/lib/server/booking-data-policy';
import { HttpError } from '@/lib/server/http';
import {
  BookingTimeRulesError,
  DEFAULT_BOOKING_TIME_POLICY,
  DEFAULT_BOOKING_TIME_RULES,
  BOOKING_TIME_POLICY_MAX_REVISION,
  type BookingTimeRules,
} from '@/lib/booking-time-rules';
import {
  bookingTimePolicyOperationDocId,
  mapBookingTimeRulesError,
  readBookingTimePolicy,
  readClientBookingTimeSummary,
  readOwnerBookingTimePolicy,
  saveOwnerBookingTimePolicy,
  type BookingTimePolicyCommand,
} from '@/lib/server/booking-time-rules';
import {
  deleteExportedBookingTimePolicyData,
  deleteExportedReminderData,
  exportBookingTimePolicyData,
  exportReminderData,
} from '@/lib/server/reminder-data-maintenance';
import { memoryFirestore } from './memoryFirestore';
import { acceptSyntheticConsent } from './consent-fixtures';

const timeRulesNow = Date.parse('2030-01-01T15:00:00Z');
const owner = { uid: 'demo-s08-owner' };
const client = { uid: 'demo-s08-client' };
const admin = { uid: 'demo-s08-superadmin' };

const limitedRules = (): BookingTimeRules => ({
  minAdvanceMinutes: 60,
  maxHorizonDays: 7,
  rescheduleCutoffMinutes: 1440,
  cancelCutoffMinutes: 120,
});

async function seedBusiness(options: {
  consent?: boolean;
  configured?: boolean;
  activePlan?: boolean;
  dataMode?: 'general' | 'health';
  representedMinorsEnabled?: boolean;
} = {}) {
  const {
    consent = true,
    configured = true,
    activePlan = true,
    dataMode,
    representedMinorsEnabled = false,
  } = options;
  const memory = memoryFirestore();
  const db = memory.db as unknown as Database;
  const business: Business = {
    ...privateBusinessDraft(owner, timeRulesNow - 86_400_000),
    id: 'demo-s08-biz',
    name: 'Negocio Demo S08',
    slug: configured ? 'demo-s08-biz' : '',
    category: 'Servicios',
    phoneWhatsApp: '573001234567',
    subscription: {
      status: activePlan ? 'active' : 'pending_payment',
      trialEndsAt: 0,
      currentPeriodEndsAt: activePlan ? timeRulesNow + 86_400_000 : 0,
    },
    sarinConfig: {
      onboardingCompleted: configured,
      tone: '',
      customRules: '',
      intakeFields: [],
    },
    resources: [{ id: 'res-1', name: 'Especialista 1', active: true }],
    services: [{ id: 'svc-1', name: 'Servicio 1', durationMinutes: 30, bufferMinutes: 0, price: 30000, resourceIds: ['res-1'] }],
    weeklySchedule: Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [i, { isOpen: i === 2, intervals: i === 2 ? [{ start: '09:00', end: '12:00' }] : [] }]),
    ),
  };
  const ref = db.collection('businesses').doc(business.id);
  await ref.set(business);
  if (configured) {
    await db.collection('publicBusinesses').doc(business.slug).set(publicBusiness(business));
  }
  if (consent) {
    await acceptSyntheticConsent(db, owner.uid);
  }
  if (dataMode) {
    vi.stubEnv('SUPERADMIN_UID', admin.uid);
    await saveBookingDataPolicy(admin, {
      businessId: business.id,
      expectedRevision: 0,
      dataMode,
      representedMinorsEnabled,
      reason: 'Synthetic classification',
    }, db);
  }
  return {
    db,
    rows: memory.rows,
    business,
    ref,
    policyRef: ref.collection('bookingTimePolicies').doc('current'),
    operationsRef: ref.collection('bookingTimePolicyOperations'),
  };
}

function makeCommand(
  overrides: Partial<BookingTimePolicyCommand> = {},
): BookingTimePolicyCommand {
  return {
    requestId: 'demo-s08-req-1',
    expectedRevision: 0,
    expectedBookingDataRevision: 0,
    rules: limitedRules(),
    reviewed: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(timeRulesNow);
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('booking-time-rules server settings & CAS', () => {
  it('missing policy returns default revision 0 without writes, and corrupt present policy fails closed 503', async () => {
    const f = await seedBusiness();
    const before = structuredClone([...f.rows]);

    const view = await readOwnerBookingTimePolicy(owner as never, f.business.id, undefined, f.db);
    expect(view.policy).toEqual(DEFAULT_BOOKING_TIME_POLICY);
    expect((view as Record<string, unknown>).revision).toBeUndefined();
    expect(view.bookingDataRevision).toBe(0);
    expect(view.writesEnabled).toBe(true);
    expect(view.eligible).toBe(true);
    expect(view.operation).toBeNull();
    expect(view.serverNow).toBe(timeRulesNow);
    expect(view.policyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect([...f.rows]).toEqual(before);

    // Valid persisted metadata is accepted and projected cleanly
    await f.policyRef.set({
      version: 1,
      businessId: f.business.id,
      revision: 1,
      rules: limitedRules(),
      updatedAt: timeRulesNow - 1000,
    });
    const savedView = await readOwnerBookingTimePolicy(owner as never, f.business.id, undefined, f.db);
    expect(savedView.policy).toEqual({ version: 1, revision: 1, rules: limitedRules() });

    const corruptCases = [
      { version: 2, businessId: f.business.id, revision: 1, rules: limitedRules(), updatedAt: timeRulesNow },
      { version: 1, businessId: 'other-biz', revision: 1, rules: limitedRules(), updatedAt: timeRulesNow },
      { version: 1, businessId: f.business.id, revision: 1, rules: { ...limitedRules(), minAdvanceMinutes: 15 }, updatedAt: timeRulesNow },
      { version: 1, businessId: f.business.id, revision: 1, rules: limitedRules(), updatedAt: timeRulesNow, extra: 'bad' },
      { version: 1, businessId: f.business.id, revision: 1, rules: limitedRules() },
      { version: 1, businessId: f.business.id, revision: Number.MAX_SAFE_INTEGER, rules: limitedRules(), updatedAt: timeRulesNow },
    ];
    for (const bad of corruptCases) {
      await f.policyRef.set(bad);
      await expect(
        readOwnerBookingTimePolicy(owner as never, f.business.id, undefined, f.db),
      ).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_RULES_UNAVAILABLE' });
    }
  });

  it('readBookingTimePolicy uses supplied tx/db and rethrows DATA_CONFLICT / Firestore code 10 for retry', async () => {
    const f = await seedBusiness();
    const conflict = new StorageError(409, 'DATA_CONFLICT');
    const firestoreAborted = Object.assign(new Error('Aborted'), { code: 10 });

    const txD1 = { get: async () => { throw conflict; } } as unknown as Transaction;
    await expect(readBookingTimePolicy(txD1, f.business.id, f.db)).rejects.toBe(conflict);

    const txFs = { get: async () => { throw firestoreAborted; } } as unknown as Transaction;
    await expect(readBookingTimePolicy(txFs, f.business.id, f.db)).rejects.toBe(firestoreAborted);

    // Valid read uses tx directly
    const policy = await f.db.runTransaction(tx => readBookingTimePolicy(tx, f.business.id, f.db));
    expect(policy).toEqual(DEFAULT_BOOKING_TIME_POLICY);
  });

  it('rejects missing business (404), cross-role/superadmin (403), and invalidates old owner after transfer', async () => {
    const f = await seedBusiness();
    await expect(readOwnerBookingTimePolicy(owner as never, 'missing-biz', undefined, f.db)).rejects.toMatchObject({ status: 404 });
    await expect(readOwnerBookingTimePolicy(client as never, f.business.id, undefined, f.db)).rejects.toMatchObject({ status: 403 });
    await expect(readOwnerBookingTimePolicy(admin as never, f.business.id, undefined, f.db)).rejects.toMatchObject({ status: 403 });

    const cmd = makeCommand();
    const saved = await saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd, f.db);
    expect(saved.policy.revision).toBe(1);

    // Transfer ownership
    await f.ref.set({ ...f.business, ownerUid: 'demo-new-owner' });
    await expect(readOwnerBookingTimePolicy(owner as never, f.business.id, cmd.requestId, f.db)).rejects.toMatchObject({ status: 403 });
    await expect(saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd, f.db)).rejects.toMatchObject({ status: 403 });
  });

  it('enforces write gates (flag, onboarding, plan, consent, health/minors) while allowing reads and enforcement', async () => {
    // Flag false blocks PUT but keeps GET & summary & readBookingTimePolicy working
    const f = await seedBusiness({ consent: false, activePlan: false });
    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'false');
    const getOff = await readOwnerBookingTimePolicy(owner as never, f.business.id, undefined, f.db);
    expect(getOff.writesEnabled).toBe(false);
    expect(getOff.eligible).toBe(false);
    await expect(saveOwnerBookingTimePolicy(owner as never, f.business.id, makeCommand(), f.db)).rejects.toMatchObject({
      status: 503,
      code: 'BOOKING_TIME_RULES_WRITES_DISABLED',
    });

    // Enable flag; unconfigured business -> 409 BUSINESS_NOT_CONFIGURED
    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
    const unconf = await seedBusiness({ configured: false });
    await expect(saveOwnerBookingTimePolicy(owner as never, unconf.business.id, makeCommand(), unconf.db)).rejects.toMatchObject({
      status: 409,
      code: 'BUSINESS_NOT_CONFIGURED',
    });

    // Inactive plan -> 402
    const noPlan = await seedBusiness({ activePlan: false, consent: true });
    await expect(saveOwnerBookingTimePolicy(owner as never, noPlan.business.id, makeCommand(), noPlan.db)).rejects.toMatchObject({
      status: 402,
    });

    // Missing account consent -> 428
    const noConsent = await seedBusiness({ activePlan: true, consent: false });
    await expect(saveOwnerBookingTimePolicy(owner as never, noConsent.business.id, makeCommand(), noConsent.db)).rejects.toMatchObject({
      status: 428,
      code: 'CONSENT_REQUIRED',
    });

    // Health and represented minors close the editor without disabling saved policy enforcement/summary
    for (const variant of [
      { dataMode: 'health' as const, representedMinorsEnabled: false },
      { dataMode: 'general' as const, representedMinorsEnabled: true },
    ]) {
      const restricted = await seedBusiness(variant);
      await restricted.policyRef.set({
        version: 1,
        businessId: restricted.business.id,
        revision: 2,
        rules: limitedRules(),
        updatedAt: timeRulesNow - 500,
      });
      const ownerView = await readOwnerBookingTimePolicy(owner as never, restricted.business.id, undefined, restricted.db);
      expect(ownerView.eligible).toBe(false);
      expect(ownerView.policy.revision).toBe(2);
      await expect(
        saveOwnerBookingTimePolicy(owner as never, restricted.business.id, makeCommand({ expectedRevision: 2, expectedBookingDataRevision: 1 }), restricted.db),
      ).rejects.toMatchObject({
        status: 409,
        code: 'BOOKING_TIME_RULES_POLICY_INELIGIBLE',
      });

      const summary = await readClientBookingTimeSummary(client as never, restricted.business.id, restricted.db);
      expect(summary.policy).toEqual({ version: 1, revision: 2, rules: limitedRules() });
    }
  });

  it('validates CAS, basis revision, max revision overflow, atomic single-tx commit, and reset increments revision', async () => {
    const f = await seedBusiness();
    const beforeOther = structuredClone([...f.rows]);

    await expect(
      saveOwnerBookingTimePolicy(owner as never, f.business.id, makeCommand({ expectedBookingDataRevision: 1 }), f.db),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_BASIS_CHANGED' });

    await expect(
      saveOwnerBookingTimePolicy(owner as never, f.business.id, makeCommand({ expectedRevision: 1 }), f.db),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_POLICY_CHANGED' });
    expect([...f.rows]).toEqual(beforeOther);

    const cmd1 = makeCommand({ requestId: 'demo-s08-save-1' });
    const res1 = await saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd1, f.db);
    expect(res1.replayed).toBe(false);
    expect(res1.policy).toEqual({ version: 1, revision: 1, rules: limitedRules() });
    expect(res1.operation).toMatchObject({
      requestId: cmd1.requestId,
      appliedRevision: 1,
      appliedAt: timeRulesNow,
    });
    expect(res1.operation.commandFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect((await f.operationsRef.get()).size).toBe(1);

    // Other business/public docs untouched
    const nonS08Rows = [...f.rows].filter(([path]) => !path.includes('/bookingTimePolic'));
    expect(nonS08Rows).toEqual(beforeOther);

    // Resetting back to defaults increments revision to 2 and never deletes singleton
    const cmd2 = makeCommand({
      requestId: 'demo-s08-reset-2',
      expectedRevision: 1,
      rules: { ...DEFAULT_BOOKING_TIME_RULES },
    });
    const res2 = await saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd2, f.db);
    expect(res2.replayed).toBe(false);
    expect(res2.policy).toEqual({ version: 1, revision: 2, rules: DEFAULT_BOOKING_TIME_RULES });
    expect((await f.policyRef.get()).exists).toBe(true);

    // Revision overflow fails closed 503
    await f.policyRef.set({
      version: 1,
      businessId: f.business.id,
      revision: BOOKING_TIME_POLICY_MAX_REVISION,
      rules: limitedRules(),
      updatedAt: timeRulesNow,
    });
    await expect(
      saveOwnerBookingTimePolicy(owner as never, f.business.id, makeCommand({ requestId: 'demo-s08-overflow', expectedRevision: BOOKING_TIME_POLICY_MAX_REVISION }), f.db),
    ).rejects.toMatchObject({ status: 503, code: 'BOOKING_TIME_RULES_UNAVAILABLE' });
  });

  it('replays identical request after later edit without requiring plan/consent/flag and rejects reused requestId with different body', async () => {
    const f = await seedBusiness();
    const cmd1 = makeCommand({ requestId: 'demo-s08-replay-1' });
    const saved1 = await saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd1, f.db);
    expect(saved1.operation.appliedRevision).toBe(1);

    // Later edit bumps revision to 2
    await saveOwnerBookingTimePolicy(
      owner as never,
      f.business.id,
      makeCommand({ requestId: 'demo-s08-edit-2', expectedRevision: 1, rules: { ...DEFAULT_BOOKING_TIME_RULES } }),
      f.db,
    );

    // Disable gate and expire subscription
    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'false');
    await f.ref.set({ ...f.business, subscription: { ...f.business.subscription, currentPeriodEndsAt: 0 } });
    const rowsBeforeReplay = structuredClone([...f.rows]);

    const replayed = await saveOwnerBookingTimePolicy(owner as never, f.business.id, cmd1, f.db);
    expect(replayed.replayed).toBe(true);
    expect(replayed.operation.appliedRevision).toBe(1);
    expect(replayed.policy.revision).toBe(2);
    expect(replayed.policy.rules).toEqual(DEFAULT_BOOKING_TIME_RULES);
    expect([...f.rows]).toEqual(rowsBeforeReplay);

    const readReceipt = await readOwnerBookingTimePolicy(owner as never, f.business.id, cmd1.requestId, f.db);
    expect(readReceipt.operation).toEqual(saved1.operation);
    expect(readReceipt.policy.revision).toBe(2);

    // Unknown requestId returns operation: null (not a failure claim) and writes nothing
    const unknownRead = await readOwnerBookingTimePolicy(owner as never, f.business.id, 'demo-unknown-req-99', f.db);
    expect(unknownRead.operation).toBeNull();
    expect([...f.rows]).toEqual(rowsBeforeReplay);

    // Different payload with same requestId -> 409 BOOKING_TIME_REQUEST_REUSED
    await expect(
      saveOwnerBookingTimePolicy(owner as never, f.business.id, { ...cmd1, expectedRevision: 2 }, f.db),
    ).rejects.toMatchObject({ status: 409, code: 'BOOKING_TIME_REQUEST_REUSED' });
    expect([...f.rows]).toEqual(rowsBeforeReplay);

    // Corrupt receipt fails closed 503
    const receiptDocId = bookingTimePolicyOperationDocId(f.business.id, owner.uid, cmd1.requestId);
    const receiptDoc = await f.operationsRef.doc(receiptDocId).get();
    await f.operationsRef.doc(receiptDocId).set({ ...receiptDoc.data(), actorUid: 'other-actor' });
    await expect(readOwnerBookingTimePolicy(owner as never, f.business.id, cmd1.requestId, f.db)).rejects.toMatchObject({
      status: 503,
      code: 'BOOKING_TIME_RULES_UNAVAILABLE',
    });
  });

  it('readClientBookingTimeSummary exposes only numeric policy/fingerprint/serverNow for configured businesses', async () => {
    const f = await seedBusiness({ activePlan: false, consent: false });
    vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'false');
    await f.policyRef.set({
      version: 1,
      businessId: f.business.id,
      revision: 3,
      rules: limitedRules(),
      updatedAt: timeRulesNow - 1000,
    });

    const summary = await readClientBookingTimeSummary(client as never, f.business.id, f.db);
    expect(Object.keys(summary).sort()).toEqual(['businessId', 'policy', 'policyFingerprint', 'serverNow']);
    expect(summary.businessId).toBe(f.business.id);
    expect(summary.policy).toEqual({ version: 1, revision: 3, rules: limitedRules() });
    expect(summary.policyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(summary.serverNow).toBe(timeRulesNow);

    const unconf = await seedBusiness({ configured: false });
    await expect(readClientBookingTimeSummary(client as never, unconf.business.id, unconf.db)).rejects.toMatchObject({ status: 404 });
    await expect(readClientBookingTimeSummary(client as never, 'missing-biz', f.db)).rejects.toMatchObject({ status: 404 });
  });

  it('mapBookingTimeRulesError maps only known BookingTimeRulesError codes and leaves all other errors untouched', () => {
    const expected: [BookingTimeRulesError['code'], number][] = [
      ['CLIENT_CANCEL_DEADLINE_PASSED', 409],
      ['CLIENT_RESCHEDULE_DEADLINE_PASSED', 409],
      ['BOOKING_ADVANCE_REQUIRED', 409],
      ['BOOKING_HORIZON_EXCEEDED', 409],
      ['BOOKING_TIME_TERMS_UNAVAILABLE', 503],
      ['BOOKING_TIME_RULES_UNAVAILABLE', 503],
    ];
    for (const [code, status] of expected) {
      const mapped = mapBookingTimeRulesError(new BookingTimeRulesError(code));
      expect(mapped).toBeInstanceOf(HttpError);
      expect(mapped).toMatchObject({ status, code });
    }

    const forgedPlain = { code: 'BOOKING_ADVANCE_REQUIRED', message: 'not an instance' };
    const genericError = new Error('boom');
    const storageConflict = new StorageError(409, 'DATA_CONFLICT');
    const unknownCodeError = new BookingTimeRulesError('UNKNOWN_CODE' as BookingTimeRulesError['code']);
    for (const untouched of [forgedPlain, genericError, storageConflict, unknownCodeError, null]) {
      expect(mapBookingTimeRulesError(untouched)).toBe(untouched);
    }
  });

  it('private booking-time maintenance exports and deletes only S08 records while reminder maintenance leaves them untouched', async () => {
    const f = await seedBusiness();
    await saveOwnerBookingTimePolicy(owner as never, f.business.id, makeCommand({ requestId: 'demo-maint-req-1' }), f.db);
    await f.ref.collection('reminderPreferences').doc('pref-1').set({
      version: 1,
      businessId: f.business.id,
      ownerUid: owner.uid,
      enabled: true,
      revision: 1,
    });

    // Reminder maintenance ignores bookingTimePolicies/bookingTimePolicyOperations
    const remExport = await exportReminderData(f.db, { businessId: f.business.id });
    expect(remExport.documents.map(d => d.path)).toEqual([`businesses/${f.business.id}/reminderPreferences/pref-1`]);
    await deleteExportedReminderData(f.db, remExport);
    expect((await f.policyRef.get()).exists).toBe(true);

    // Booking time policy maintenance exports and deletes both children safely
    const s08Export = await exportBookingTimePolicyData(f.db, { businessId: f.business.id });
    expect(s08Export.documents.map(d => d.path)).toEqual([
      `businesses/${f.business.id}/bookingTimePolicies/current`,
      `businesses/${f.business.id}/bookingTimePolicyOperations/${stableDocumentId('booking-time-policy', f.business.id, owner.uid, 'demo-maint-req-1')}`,
    ]);
    await expect(deleteExportedBookingTimePolicyData(f.db, { ...s08Export, sha256: '0'.repeat(64) })).rejects.toMatchObject({ status: 400 });

    // Concurrent edit causes 409 without deleting
    await saveOwnerBookingTimePolicy(
      owner as never,
      f.business.id,
      makeCommand({ requestId: 'demo-maint-req-2', expectedRevision: 1, rules: { ...DEFAULT_BOOKING_TIME_RULES } }),
      f.db,
    );
    await expect(deleteExportedBookingTimePolicyData(f.db, s08Export)).rejects.toMatchObject({ status: 409 });
    expect((await f.policyRef.get()).exists).toBe(true);

    const freshExport = await exportBookingTimePolicyData(f.db, { businessId: f.business.id });
    expect(freshExport.documents).toHaveLength(3);
    expect(await deleteExportedBookingTimePolicyData(f.db, freshExport)).toEqual({ deleted: 3 });
    expect((await f.policyRef.get()).exists).toBe(false);
    expect((await f.operationsRef.get()).size).toBe(0);
  });
});
