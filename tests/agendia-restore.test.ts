import { createHash, randomUUID } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { afterEach, expect, it, vi } from 'vitest';
import { withEmptyAgendiaTestStorage } from '../scripts/agendia-data-local.mjs';
import { EXTERNAL_REMINDER_NOTICE_VERSION } from '../shared/external-appointment-reminders';
import { createCloudflareDatabase, type DataTransport } from '@/lib/storage/database';
import { createAppointment } from '@/lib/server/bookings';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { readExternalReminderPreference, saveExternalReminderPreference } from '@/lib/server/external-reminder-preferences';
import { readTeamAssignedAgenda } from '@/lib/server/team-agenda';
import { readConsent } from '@/lib/server/consent';
import { acceptSyntheticConsent } from './consent-fixtures';
import { activeTeam, assertTeamIntegrity } from './business-team-storage-contract';
import { teamMember, teamOwner, teamNow } from './business-team-contract';

type User = { uid: string; email: string; emailVerified: boolean; disabled: boolean };
const identities = vi.hoisted(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  return new Map<string, User>();
});
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { throw new Error('Only the isolated AgendIA database may be used'); },
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = identities.get(uid);
      if (!user) throw new Error('Unknown synthetic user');
      return { ...user };
    },
  }),
}));

type Row = Record<string, string | number | null>;
type Statement = { bind(...args: Row[string][]): Statement };
type Session = {
  db: {
    prepare(sql: string): Statement;
    batch(statements: Statement[]): Promise<{ results: Row[] }[]>;
  };
  files: {
    list(): Promise<{ objects: { key: string }[] }>;
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
    put(key: string, bytes: Buffer, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
  };
  execute: DataTransport;
  initialize(): Promise<void>;
};

const businessId = 'demo-agendia-restore';
const client = { uid: 'demo-client', name: 'Cliente', email: 'demo-client@example.test' };
const clientToken = {
  uid: client.uid, email: client.email, email_verified: true, auth_time: Math.floor(teamNow / 1000) - 60,
} as DecodedIdToken;
const receiptDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const booking = { dateKey: '2030-01-14', startTimeStr: '10:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112233', intakeAnswers: {} };
const requestId = 'demo-agendia-restore-booking';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function snapshot({ db, files }: Session) {
  const [head, documents, journal] = await db.batch([
    db.prepare('SELECT revision FROM app_revision WHERE id=1'),
    db.prepare('SELECT path,parent,document_id,data,updated_at,blob FROM app_documents ORDER BY path'),
    db.prepare('SELECT request_id,fingerprint,revision,created_at FROM app_commits ORDER BY revision'),
  ]);
  const objects = [];
  for (const row of documents.results) {
    if (!row.blob) continue;
    const ref = JSON.parse(String(row.blob)) as { key: string; contentType: string; byteLength: number; sha256: string };
    const file = await files.get(ref.key);
    if (!file) throw new Error('Missing object');
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes.length).toBe(ref.byteLength);
    expect(sha256(bytes)).toBe(ref.sha256);
    objects.push({ ref, base64: bytes.toString('base64') });
  }
  return {
    project: 'agendia-data', revision: Number(head.results[0].revision),
    documents: documents.results, journal: journal.results, objects, users: [...identities.values()],
  };
}

type Backup = Awaited<ReturnType<typeof snapshot>>;

// This rehearsal only accepts this test's complete, compact synthetic journal.
async function restore(session: Session, copy: Backup, interrupt = false) {
  const { db, files } = session;
  if (copy.project !== 'agendia-data' || copy.journal.length !== copy.revision) throw new Error('Invalid backup');
  const empty = await snapshot(session);
  expect(empty).toMatchObject({ revision: 0, documents: [], journal: [], users: [] });
  for (const { ref, base64 } of copy.objects) {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length !== ref.byteLength || sha256(bytes) !== ref.sha256) throw new Error('Invalid object');
    await files.put(ref.key, bytes, { httpMetadata: { contentType: ref.contentType } });
  }
  const statements = copy.journal.flatMap(row => [
    db.prepare('INSERT INTO app_commits(request_id,fingerprint,revision,created_at) VALUES(?,?,?,?)')
      .bind(row.request_id, row.fingerprint, row.revision, row.created_at),
    db.prepare('UPDATE app_revision SET revision=? WHERE id=1').bind(row.revision),
  ]);
  for (const row of copy.documents) {
    statements.push(db.prepare('INSERT INTO app_documents(path,parent,document_id,data,updated_at,blob) VALUES(?,?,?,?,?,?)')
      .bind(row.path, row.parent, row.document_id, row.data, row.updated_at, row.blob));
  }
  // Abort at the last statement so the D1 transaction must roll back all earlier writes.
  if (interrupt) statements.push(db.prepare('UPDATE app_revision SET revision=revision+2 WHERE id=1'));
  await db.batch(statements);
  for (const user of copy.users) identities.set(user.uid, user);
}

afterEach(() => { identities.clear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('AG-RESTORE restores a booking, team access, consent and a single reminder after interruption', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(teamNow);
  vi.stubEnv('SARIN_TEAM_ACCESS_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', Buffer.alloc(32, 4).toString('base64'));
  const source = await withEmptyAgendiaTestStorage(async (session: Session) => {
    expect(await snapshot(session)).toMatchObject({ revision: 0, documents: [], journal: [], users: [] });
    expect((await session.files.list()).objects).toHaveLength(0);
    await session.initialize();
    for (const { uid } of [teamOwner, teamMember, client]) {
      identities.set(uid, { uid, email: `${uid}@example.test`, emailVerified: true, disabled: false });
    }
    const db = createCloudflareDatabase(session.execute);
    const team = await activeTeam(db, businessId);
    const business = {
      ...team.business, services: [{ id: 'demo-cut', name: 'Corte', durationMinutes: 30, bufferMinutes: 0, price: 20000, resourceIds: ['demo-chair'] }],
      weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] } },
    };
    const ref = db.collection('businesses').doc(businessId);
    await ref.set(business);
    await db.collection('serverSettings').doc(bookingDataPolicyKey(businessId)).set({
      version: 2, businessId, revision: 2, dataMode: 'general', representedMinorsEnabled: false, origin: 'admin',
      reason: 'Synthetic', updatedAt: teamNow, updatedBy: 'demo-admin', declaration: null, status: 'active',
    });
    await acceptSyntheticConsent(db, client.uid, business);
    await ref.collection('externalReminderSettings').doc('current').set({
      version: 1, businessId, revision: 1, enabled: true, updatedAt: teamNow, ownerUid: teamOwner.uid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    });
    await saveExternalReminderPreference(clientToken, businessId, {
      requestId: 'demo-restore-pref', expectedRevision: 0, enabled: true, noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION, reviewed: true,
    }, db);
    const appointment = await createAppointment(client, businessId, booking, requestId, db);
    const reminders = await db.collection('externalReminderJobs').get();
    expect(reminders.size).toBe(1);
    expect(reminders.docs[0].data()).toMatchObject({ state: 'pending' });
    const upload = {
      action: 'commit' as const, expectedRevision: (await snapshot(session)).revision, requestId: randomUUID(),
      writes: [{ op: 'create' as const, path: 'paymentImages/demo-restore', data: { receiptDataUrl } }],
    };
    const result = await session.execute(upload);
    const backup = await snapshot(session);
    expect(backup.objects).toHaveLength(1);
    return { serialized: JSON.stringify(backup), appointment, reminderId: reminders.docs[0].id, upload, result, business };
  });

  // The source instance is disposed. Restore exclusively from the serialized snapshot.
  identities.clear();
  await withEmptyAgendiaTestStorage(async (session: Session) => {
    const copy: Backup = JSON.parse(source.serialized);
    expect((await session.files.list()).objects).toHaveLength(0);
    const damaged = structuredClone(copy);
    damaged.objects[0].base64 = 'AAAA';
    await expect(restore(session, damaged)).rejects.toThrow('Invalid object');
    await expect(restore(session, copy, true)).rejects.toThrow('SARIN_REVISION_CONFLICT');
    expect(await snapshot(session)).toMatchObject({ revision: 0, documents: [], journal: [], users: [] });
    expect((await session.files.list()).objects).toHaveLength(1);
    await restore(session, copy);
    expect(await snapshot(session)).toEqual(copy);
    expect((await session.files.list()).objects).toHaveLength(1);
    expect(await session.execute(source.upload)).toEqual(source.result);
    const db = createCloudflareDatabase(session.execute);
    expect((await db.collection('paymentImages').doc('demo-restore').get()).data()).toEqual({ receiptDataUrl });
    expect((await readConsent(client.uid, 'business_client', source.business, db)).active).toBe(true);
    const preference = await readExternalReminderPreference(clientToken, businessId, undefined, db);
    expect(preference.current).toMatchObject({ enabled: true, emailVerified: true, status: 'active' });
    expect((await assertTeamIntegrity(db, businessId)).active).toHaveLength(1);
    const agenda = await readTeamAssignedAgenda(teamMember, businessId, booking.dateKey, db);
    expect(agenda.rows).toMatchObject([{ id: source.appointment.id, status: 'confirmed' }]);
    await expect(readTeamAssignedAgenda(client, businessId, booking.dateKey, db)).rejects.toMatchObject({ status: 403 });
    expect(await createAppointment(client, businessId, booking, requestId, db)).toEqual(source.appointment);
    expect((await db.collection('businesses').doc(businessId).collection('appointments').get()).size).toBe(1);
    const reminders = await db.collection('externalReminderJobs').get();
    expect(reminders.docs.map(row => row.id)).toEqual([source.reminderId]);
    expect(reminders.docs[0].data()).toMatchObject({ state: 'pending' });
  });
}, 90_000);
