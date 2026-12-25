import { describe, expect, it } from 'vitest';
import { memoryFirestore } from './memoryFirestore';
import type { Database } from '@/lib/storage/types';
import { deleteExportedReminderData, exportReminderData } from '@/lib/server/reminder-data-maintenance';
import { externalReminderPreferenceDocId } from '@/lib/server/external-reminder-preferences';
import { createDataTestRuntime } from '../cloudflare/tests/data-runtime.mjs';
import { createCloudflareDatabase, StorageError } from '@/lib/storage/database';
import type { DataReadResult, DataCommitResult } from '../shared/data-protocol';

const preference = (ownerUid: string, businessId = 'demo-business') => ({ version: 1, businessId, ownerUid, enabled: true, revision: 1 });
const receipt = (ownerUid: string, appointmentId: string, businessId = 'demo-business') => ({ version: 1, businessId, ownerUid, appointmentId, sourceRevision: 0, sourceStartAt: 1792368000000, offsetMinutes: 1440, seenAt: 1792364400000 });
const root = 'businesses/demo-business';
function seed() {
  return memoryFirestore({
    [`${root}/reminderPreferences/alice`]: preference('demo-alice'),
    [`${root}/reminderPreferences/bob`]: preference('demo-bob'),
    [`${root}/reminderReceipts/alice_a`]: receipt('demo-alice', 'demo-a'),
    [`${root}/reminderReceipts/alice_b`]: receipt('demo-alice', 'demo-b'),
    [`${root}/reminderReceipts/bob_c`]: receipt('demo-bob', 'demo-c'),
    [`${root}/appointments/demo-a`]: { id: 'demo-a', client: { uid: 'demo-alice' } },
    ['businesses/demo-other/reminderPreferences/alice']: preference('demo-alice', 'demo-other'),
  }).db as unknown as Database;
}
async function remaining(db: Database) {
  return (await Promise.all(['reminderPreferences', 'reminderReceipts'].map(name => db.collection('businesses').doc('demo-business').collection(name).get())))
    .flatMap((snapshot, index) => snapshot.docs.map(doc => `${index === 0 ? 'preference' : 'receipt'}/${doc.id}`)).sort();
}

describe('private reminder export and guarded deletion procedure', () => {
  it('exports one appointment receipt and deletes only that receipt, preserving its owner preference and neighboring data', async () => {
    const db = seed();
    const exported = await exportReminderData(db, { businessId: 'demo-business', appointmentId: 'demo-a' });
    expect(exported.documents.map(row => row.path)).toEqual([`${root}/reminderReceipts/alice_a`]);
    expect(exported.documents[0].data).toEqual(receipt('demo-alice', 'demo-a'));
    expect(await remaining(db)).toHaveLength(5);
    expect(await deleteExportedReminderData(db, exported)).toEqual({ deleted: 1 });
    expect((await exportReminderData(db, exported.scope)).documents).toEqual([]);
    expect(await remaining(db)).toEqual(['preference/alice', 'preference/bob', 'receipt/alice_b', 'receipt/bob_c']);
    expect((await db.collection('businesses').doc('demo-business').collection('appointments').doc('demo-a').get()).exists).toBe(true);
    expect((await db.collection('businesses').doc('demo-other').collection('reminderPreferences').doc('alice').get()).exists).toBe(true);
  });
  it('exports and deletes every preference and receipt of an account in the specified business', async () => {
    const db = seed();
    const exported = await exportReminderData(db, { businessId: 'demo-business', ownerUid: 'demo-alice' });
    expect(exported.documents.map(row => row.path)).toEqual([`${root}/reminderPreferences/alice`, `${root}/reminderReceipts/alice_a`, `${root}/reminderReceipts/alice_b`]);
    expect(await deleteExportedReminderData(db, exported)).toEqual({ deleted: 3 });
    expect((await exportReminderData(db, exported.scope)).documents).toEqual([]);
    expect(await remaining(db)).toEqual(['preference/bob', 'receipt/bob_c']);
  });
  it('exports and deletes both private collections of one business without touching its appointments', async () => {
    const db = seed();
    const exported = await exportReminderData(db, { businessId: 'demo-business' });
    expect(exported.documents).toHaveLength(5);
    expect(await deleteExportedReminderData(db, exported)).toEqual({ deleted: 5 });
    expect((await exportReminderData(db, exported.scope)).documents).toEqual([]);
    expect((await db.collection('businesses').doc('demo-business').collection('appointments').get()).size).toBe(1);
  });
  it.each(['changed', 'added', 'deleted'] as const)('refuses all deletion after a %s record since the private export', async change => {
    const db = seed(), exported = await exportReminderData(db, { businessId: 'demo-business', ownerUid: 'demo-alice' });
    const collection = db.collection('businesses').doc('demo-business').collection('reminderReceipts');
    if (change === 'changed') await collection.doc('alice_a').set({ ...receipt('demo-alice', 'demo-a'), seenAt: 1792364400001 });
    if (change === 'added') await collection.doc('alice_new').set(receipt('demo-alice', 'demo-new'));
    if (change === 'deleted') await collection.doc('alice_a').delete();
    const before = await remaining(db);
    await expect(deleteExportedReminderData(db, exported)).rejects.toMatchObject({ status: 409 });
    expect(await remaining(db)).toEqual(before);
  });
  it('rejects a tampered export, identity mismatch and oversized batch before any deletes', async () => {
    const db = seed(), exported = await exportReminderData(db, { businessId: 'demo-business' });
    await expect(deleteExportedReminderData(db, { ...exported, scope: { businessId: 'demo-other' } })).rejects.toMatchObject({ status: 400 });
    await db.collection('businesses').doc('demo-business').collection('reminderReceipts').doc('wrong_tenant').set(receipt('demo-alice', 'demo-x', 'demo-other'));
    await expect(exportReminderData(db, { businessId: 'demo-business' })).rejects.toMatchObject({ status: 503 });
    expect(await remaining(db)).toHaveLength(6);
    await db.collection('businesses').doc('demo-business').collection('reminderReceipts').doc('wrong_tenant').delete();
    for (let index = 0; index < 96; index++) await db.collection('businesses').doc('demo-business').collection('reminderReceipts').doc(`many_${index}`).set(receipt('demo-alice', `demo-${index}`));
    const large = await exportReminderData(db, { businessId: 'demo-business' });
    await expect(deleteExportedReminderData(db, large)).rejects.toMatchObject({ status: 413 });
    expect(await remaining(db)).toHaveLength(101);
  });
});

it('real D1 rejects a concurrent inserted receipt before deletion and later removes the exact new export only', async () => {
  const runtime = await createDataTestRuntime();
  let concurrentInsert: (() => Promise<unknown>) | null = null;
  const connect = () => createCloudflareDatabase(async command => {
    if (concurrentInsert && command.action === 'commit' && command.writes.some(row => row.op === 'delete')) {
      const insert = concurrentInsert; concurrentInsert = null; await insert();
    }
    const response = await runtime.fetch(command);
    const value = await response.json() as DataReadResult | DataCommitResult;
    if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
    return value;
  });
  const db = connect(), second = connect();
  try {
    const business = db.collection('businesses').doc('demo-business');
    await business.collection('reminderPreferences').doc('alice').set(preference('demo-alice'));
    await business.collection('reminderReceipts').doc('alice_a').set(receipt('demo-alice', 'demo-a'));
    await business.collection('reminderPreferences').doc('bob').set(preference('demo-bob'));
    const exported = await exportReminderData(db, { businessId: 'demo-business', ownerUid: 'demo-alice' });
    concurrentInsert = () => second.collection('businesses').doc('demo-business').collection('reminderReceipts').doc('alice_new').set(receipt('demo-alice', 'demo-new'));
    await expect(deleteExportedReminderData(db, exported)).rejects.toMatchObject({ status: 409 });
    const refreshed = await exportReminderData(second, exported.scope);
    expect(refreshed.documents).toHaveLength(3);
    expect(await deleteExportedReminderData(db, refreshed)).toEqual({ deleted: 3 });
    expect((await exportReminderData(second, exported.scope)).documents).toEqual([]);
    expect((await exportReminderData(second, { businessId: 'demo-business' })).documents.map(row => row.path)).toEqual([`${root}/reminderPreferences/bob`]);
  } finally { await runtime.dispose(); }
}, 60000);

it.each([false, true])('real D1 supports exact appointment export and deletion with owner filter=%s, preserving preferences and other receipts', async includeOwner => {
  const runtime = await createDataTestRuntime();
  const db = createCloudflareDatabase(async command => {
    const response = await runtime.fetch(command), value = await response.json() as DataReadResult | DataCommitResult;
    if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
    return value;
  });
  try {
    const business = db.collection('businesses').doc('demo-business');
    await business.collection('reminderPreferences').doc('alice').set(preference('demo-alice'));
    await business.collection('reminderReceipts').doc('alice_a').set(receipt('demo-alice', 'demo-a'));
    await business.collection('reminderReceipts').doc('alice_b').set(receipt('demo-alice', 'demo-b'));
    const exported = await exportReminderData(db, { businessId: 'demo-business', appointmentId: 'demo-a', ...(includeOwner ? { ownerUid: 'demo-alice' } : {}) });
    expect(exported.documents.map(row => row.path)).toEqual([`${root}/reminderReceipts/alice_a`]);
    expect(await deleteExportedReminderData(db, exported)).toEqual({ deleted: 1 });
    expect((await exportReminderData(db, exported.scope)).documents).toEqual([]);
    expect((await exportReminderData(db, { businessId: 'demo-business' })).documents.map(row => row.path)).toEqual([`${root}/reminderPreferences/alice`, `${root}/reminderReceipts/alice_b`]);
  } finally { await runtime.dispose(); }
}, 60000);

describe('external reminder private export and guarded deletion (S11)', () => {
  const now = Date.parse('2030-01-01T12:00:00Z');
  const jobPath = (id: string) => `externalReminderJobs/${id}`;
  const receiptPath = (id: string) => `externalReminderControl/${id}`;
  const extJob = (uid: string, appointmentId: string, businessId = 'demo-business') => ({
    version: 1,
    businessId,
    appointmentId,
    uid,
    occurrence: { appointmentId, sourceRevision: 0, sourceStartAt: now + 172_800_000, offsetMinutes: 1440 },
    dueAt: now + 86_400_000,
    expiresAt: now + 88_200_000,
    state: 'pending',
    createdAt: now - 1000,
    updatedAt: now - 1000,
    nextAttemptAt: now + 86_400_000,
    attempts: 0,
    leaseToken: null,
    leaseExpiresAt: null,
    invalidatedAt: null,
    firstAttemptAt: null,
    authorityFingerprint: null,
    encryptedPayload: null,
    payloadHash: null,
    providerId: null,
    acceptedAt: null,
    checkAttempts: 0,
    nextCheckAt: null,
    reason: null,
    deliveryState: 'unverified',
    deliveryUpdatedAt: null,
    hadAmbiguousAttempt: false,
    payloadPurgeAt: null,
    purgeAt: now + 172_800_000 + 30 * 86_400_000,
  });
  const extPref = (uid: string, businessId = 'demo-business') => ({
    version: 1,
    businessId,
    uid,
    revision: 1,
    enabled: true,
    channel: 'email',
    purpose: 'appointment_reminder',
    offsetMinutes: 1440,
    emailFingerprint: 'a'.repeat(64),
    authCutoff: now - 1000,
    anchors: {
      account: { revision: 1, fingerprint: 'b'.repeat(64), receiptId: 'consent_acc' },
      business: { revision: 1, fingerprint: 'c'.repeat(64), receiptId: 'consent_biz' },
    },
    noticeVersion: 'external_email_service_v1',
    acceptedAt: now - 1000,
    updatedAt: now - 1000,
  });
  const extSettings = (ownerUid: string, businessId = 'demo-business') => ({
    version: 1,
    businessId,
    revision: 1,
    enabled: true,
    updatedAt: now - 1000,
    ownerUid,
    noticeVersion: 'external_email_service_v1',
  });
  const cmdReceipt = (actorUid: string, requestId: string, businessId = 'demo-business') => ({
    version: 1,
    kind: 'command_receipt',
    purpose: 'preference',
    businessId,
    actorUid,
    requestId,
    commandFingerprint: 'd'.repeat(64),
    applied: { requestId, revision: 1, commandFingerprint: 'd'.repeat(64) },
    createdAt: now - 1000,
  });
  const leaseDoc = {
    version: 1,
    kind: 'run_lease',
    runId: 'run-1',
    leaseToken: 'tok-1',
    acquiredAt: now,
    expiresAt: now + 90_000,
    updatedAt: now,
  };

  it('exports and deletes external jobs, preferences, settings, and command receipts on real D1 without touching run_lease or neighbors', async () => {
    const runtime = await createDataTestRuntime();
    const db = createCloudflareDatabase(async command => {
      const response = await runtime.fetch(command), value = await response.json() as DataReadResult | DataCommitResult;
      if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
      return value;
    });
    const alicePrefId = externalReminderPreferenceDocId('demo-business', 'demo-alice');
    const bobPrefId = externalReminderPreferenceDocId('demo-business', 'demo-bob');
    try {
      await db.collection('businesses').doc('demo-business').collection('externalReminderSettings').doc('current').set(extSettings('demo-owner'));
      await db.collection('businesses').doc('demo-business').collection('externalReminderPreferences').doc(alicePrefId).set(extPref('demo-alice'));
      await db.collection('businesses').doc('demo-business').collection('externalReminderPreferences').doc(bobPrefId).set(extPref('demo-bob'));
      await db.collection('externalReminderJobs').doc('job_alice_a').set(extJob('demo-alice', 'demo-a'));
      await db.collection('externalReminderJobs').doc('job_bob_b').set(extJob('demo-bob', 'demo-b'));
      await db.collection('externalReminderControl').doc('rcpt_alice').set(cmdReceipt('demo-alice', 'req-alice-1'));
      await db.collection('externalReminderControl').doc('dispatch').set(leaseDoc);

      // Appointment scope deletes only job_alice_a
      const apptExport = await exportReminderData(db, { businessId: 'demo-business', appointmentId: 'demo-a' });
      expect(apptExport.documents.map(d => d.path)).toEqual([jobPath('job_alice_a')]);
      expect(await deleteExportedReminderData(db, apptExport)).toEqual({ deleted: 1 });
      expect((await db.collection('externalReminderJobs').doc('job_alice_a').get()).exists).toBe(false);
      expect((await db.collection('externalReminderJobs').doc('job_bob_b').get()).exists).toBe(true);

      // Account scope exports/deletes alice preference and receipt without touching bob or run_lease
      const aliceExport = await exportReminderData(db, { businessId: 'demo-business', ownerUid: 'demo-alice' });
      expect(aliceExport.documents.map(d => d.path).sort()).toEqual([
        `${root}/externalReminderPreferences/${alicePrefId}`,
        receiptPath('rcpt_alice'),
      ].sort());
      expect(await deleteExportedReminderData(db, aliceExport)).toEqual({ deleted: 2 });
      expect((await db.collection('externalReminderControl').doc('dispatch').get()).exists).toBe(true);

      // Business scope exports/deletes remaining settings, bob preference, bob job, preserving run_lease
      const bizExport = await exportReminderData(db, { businessId: 'demo-business' });
      expect(bizExport.documents.map(d => d.path).sort()).toEqual([
        `${root}/externalReminderPreferences/${bobPrefId}`,
        `${root}/externalReminderSettings/current`,
        jobPath('job_bob_b'),
      ].sort());
      expect(await deleteExportedReminderData(db, bizExport)).toEqual({ deleted: 3 });
      expect((await db.collection('externalReminderControl').doc('dispatch').get()).exists).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 60000);

  it('exports and deletes external jobs with encryptedPayload and preserves daily_budget records', async () => {
    const runtime = await createDataTestRuntime();
    const db = createCloudflareDatabase(async command => {
      const response = await runtime.fetch(command), value = await response.json() as DataReadResult | DataCommitResult;
      if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
      return value;
    });
    const budgetDoc = {
      version: 1,
      kind: 'daily_budget',
      dayUtc: '2030-01-01',
      scope: 'business',
      businessId: 'demo-business',
      count: 1,
      limit: 20,
      updatedAt: now,
    };
    const encryptedJob = {
      ...extJob('demo-alice', 'demo-enc'),
      state: 'sending',
      leaseToken: 'lease-enc-1',
      leaseExpiresAt: now + 90_000,
      firstAttemptAt: now,
      attempts: 1,
      authorityFingerprint: 'e'.repeat(64),
      payloadHash: 'f'.repeat(64),
      payloadPurgeAt: now + 88_200_000,
      encryptedPayload: { version: 1, iv: 'AAAAAAAAAAAAAAAA', tag: 'BBBBBBBBBBBBBBBBBBBBBB==', data: 'CCCC' },
    };
    try {
      await db.collection('externalReminderJobs').doc('job_alice_enc').set(encryptedJob);
      await db.collection('externalReminderControl').doc('budget_demo').set(budgetDoc);

      const exported = await exportReminderData(db, { businessId: 'demo-business', ownerUid: 'demo-alice' });
      expect(exported.documents.map(d => d.path)).toEqual([jobPath('job_alice_enc')]);
      expect(await deleteExportedReminderData(db, exported)).toEqual({ deleted: 1 });
      expect((await db.collection('externalReminderJobs').doc('job_alice_enc').get()).exists).toBe(false);
      expect((await db.collection('externalReminderControl').doc('budget_demo').get()).exists).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 60000);
});
