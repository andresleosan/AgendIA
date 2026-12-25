import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/businesses/[id]/inbox/route';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import type { DataCommand } from '../shared/data-protocol';
import { inboxActionSchema, inboxPageSchema, inboxQuerySchema, inboxResultSchema, type InboxThread } from '@/lib/business-inbox';
import { acknowledgeInboxMessage, actOnBusinessInbox, readBusinessInbox, purgeExpiredInboxThreads } from '@/lib/server/business-inbox';
import { ensureBookingAdmissionProtocol } from '@/lib/server/booking-admission';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { clientPolicyKey } from '@/lib/server/client-policy';
import { updateConsent } from '@/lib/server/consent';
import { acceptSyntheticConsent } from './consent-fixtures';
import { withAgendiaTransport } from './agendia-transport';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as business, ownerRescheduleNow as now } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
const http = vi.hoisted(() => ({ db: null as Database | null }));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { if (!http.db) throw new Error('Use the injected demo database'); return http.db; },
}));
vi.mock('@/lib/server/auth', async original => ({
  ...await original<typeof import('@/lib/server/auth')>(),
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const client = { uid: 'demo-client' }, other = { uid: 'demo-other-client' };
const key = Buffer.alloc(32, 19).toString('base64');
const id = business.id;
const open = { kind: 'open', requestId: 'demo-create-thread', noticeVersion: 1, accepted: true } as const;
const privateText = 'Consulta sintética 51 sobre el horario del viernes.';
const scoped = (thread: InboxThread, requestId: string) => ({ requestId, threadId: thread.id, expectedRevision: thread.revision });
const send = (thread: InboxThread, requestId = 'demo-send-client', text = privateText) =>
  ({ ...scoped(thread, requestId), kind: 'send', text } as const);
const read = (db: Database, thread: InboxThread, role: 'client' | 'owner' = 'client', uid = role === 'client' ? client.uid : owner.uid) =>
  readBusinessInbox({ uid }, id, { role, threadId: thread.id }, db);
const ack = (db: Database, thread: InboxThread) => acknowledgeInboxMessage(id, thread.id, thread.revision, db);

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('AGENDIA_INBOX_KEY_BASE64', key);
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { http.db = null; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function seed(db: Database) {
  await ensureBookingAdmissionProtocol(db, 'a'.repeat(40));
  const ref = db.collection('businesses').doc(id);
  await ref.set(business);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(id)).set({
    version: 2, businessId: id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  await acceptSyntheticConsent(db, owner.uid);
  await acceptSyntheticConsent(db, client.uid, business);
  await acceptSyntheticConsent(db, other.uid, business);
  return ref;
}

async function fixture(db: Database = memoryFirestore().db as unknown as Database) {
  const ref = await seed(db);
  const result = inboxResultSchema.parse(await actOnBusinessInbox(client, id, open, db));
  expect(result).toMatchObject({ replayed: false, thread: { revision: 1, state: 'assistant', expiresAt: now + 86_400_000 } });
  return { db, ref, thread: result.thread! };
}

it('requires an explicit business notice and keeps the support and private chat contracts out of the inbox', () => {
  for (const extra of [{ accepted: false }, { accepted: undefined }, { noticeVersion: 2 }, { clientUid: other.uid },
    { channel: 'platform_support' }, { threadId: 'demo-foreign' }, { businessId: 'demo-other' }]) {
    expect(inboxActionSchema.safeParse({ ...open, ...extra }).success).toBe(false);
  }
  for (const query of [{ role: 'admin' }, { role: 'client', cursor: 'demo' }, { role: 'owner', before: 1 },
    { role: 'owner', threadId: 'demo-thread', cursor: 'demo' }]) expect(inboxQuerySchema.safeParse(query).success).toBe(false);
});

it('encrypts both sides at rest and permits a single acknowledgement on the expected revision', async () => {
  await withAgendiaTransport(async () => {
    const { db, ref, thread } = await fixture(createCloudflareDatabase());
    expect(await actOnBusinessInbox(client, id, open, db)).toMatchObject({ replayed: true, thread: { id: thread.id } });
    const sent = await actOnBusinessInbox(client, id, send(thread), db);
    expect(sent.thread?.revision).toBe(2);
    expect(await actOnBusinessInbox(client, id, send(thread), db)).toMatchObject({ replayed: true });
    await expect(actOnBusinessInbox(client, id, send(thread, 'demo-send-client', 'Otro texto'), db)).rejects.toMatchObject({ status: 409 });
    expect(await ack(db, sent.thread!)).toBe(true);
    expect(await ack(db, sent.thread!)).toBe(false);
    const page = inboxPageSchema.parse(await read(db, thread));
    expect(page.messages).toHaveLength(2);
    expect(page.messages.find(item => item.actor === 'client')).toMatchObject({ sequence: 1, text: privateText });
    const answer = page.messages.find(item => item.actor === 'assistant')!;
    expect(answer.sequence).toBe(2);
    expect((await read(db, thread, 'owner')).messages).toEqual(page.messages);
    expect(JSON.stringify(page)).not.toContain(client.uid);
    expect(JSON.stringify(page)).not.toContain(owner.uid);
    const rows = await Promise.all(['inboxThreads', 'inboxMessages', 'inboxOperations'].map(name => ref.collection(name).get()));
    expect(rows[0].size).toBe(1);
    expect(rows[1].size).toBe(2);
    const payload = JSON.stringify(rows.flatMap(group => group.docs.map(doc => doc.data())));
    expect(payload).not.toContain(privateText);
    expect(payload).not.toContain(answer.text);
    expect(payload).not.toContain(key);
    vi.stubEnv('AGENDIA_INBOX_KEY_BASE64', Buffer.alloc(32, 22).toString('base64'));
    await expect(read(db, thread)).rejects.toMatchObject({ status: 503 });
  });
}, 45_000);

it('discards a staged assistant reply when the owner takes over and never writes quota, chat or support data', async () => {
  await withAgendiaTransport(async () => {
    const { db, ref, thread } = await fixture(createCloudflareDatabase());
    const local = globalThis.fetch, writes: string[] = [], collisions: number[] = [];
    let interleave = false;
    const posted = (await actOnBusinessInbox(client, id, send(thread), db)).thread!;
    const take = { kind: 'take', ...scoped(posted, 'demo-take-owner') } as const;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      if (data.action === 'commit') {
        writes.push(...data.writes.map(write => write.path));
        if (interleave && data.writes.some(write => write.path.includes('/inboxMessages/'))) {
          interleave = false;
          const winner = await actOnBusinessInbox(owner, id, take, createCloudflareDatabase());
          expect(winner.thread).toMatchObject({ revision: 3, state: 'owner' });
          const stale = await local(url, init);
          collisions.push(stale.status);
          return stale;
        }
      }
      return local(url, init);
    });
    await expect(actOnBusinessInbox(owner, id, send(posted, 'demo-before-take'), db)).rejects.toMatchObject({ status: 409 });
    interleave = true;
    expect(await ack(db, posted)).toBe(false);
    expect(collisions).toEqual([409]);
    const taken = (await read(db, thread, 'owner')).thread!;
    expect(taken).toMatchObject({ state: 'owner', revision: 3 });
    expect(await ack(db, taken)).toBe(false);
    const reply = send(taken, 'demo-owner-reply', 'Te atiende el negocio.');
    const result = await actOnBusinessInbox(owner, id, reply, db);
    expect(result.thread?.revision).toBe(4);
    expect(await actOnBusinessInbox(owner, id, reply, db)).toMatchObject({ replayed: true });
    expect((await read(db, thread)).messages).toMatchObject([
      { sequence: 1, actor: 'client', text: privateText },
      { sequence: 2, actor: 'owner', text: reply.text },
    ]);
    expect((await ref.collection('inboxMessages').get()).size).toBe(2);
    expect(writes.length).toBeGreaterThan(0);
    for (const path of writes) expect(path).toMatch(/^businesses\/demo-owner-reschedule\/inbox(Threads|Messages|Operations)\//);
    expect((await ref.get()).data()?.subscription).toEqual(business.subscription);
  });
}, 45_000);

it('isolates the thread by participant, owner and business, including after ownership transfer', async () => {
  const { db, ref, thread } = await fixture();
  const sent = (await actOnBusinessInbox(client, id, send(thread), db)).thread!;
  await expect(read(db, thread, 'client', other.uid)).rejects.toMatchObject({ status: 403 });
  await expect(read(db, thread, 'owner', client.uid)).rejects.toMatchObject({ status: 403 });
  await expect(actOnBusinessInbox(other, id, send(sent), db)).rejects.toMatchObject({ status: 403 });
  const another = { ...business, id: 'demo-other-business', slug: 'demo-other-business' };
  await db.collection('businesses').doc(another.id).set(another);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(another.id)).set({
    version: 2, businessId: another.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  await acceptSyntheticConsent(db, client.uid, another);
  await expect(readBusinessInbox(owner, another.id, { role: 'owner', threadId: thread.id }, db)).rejects.toMatchObject({ status: 403, code: 'INBOX_DENIED' });
  expect((await readBusinessInbox(owner, another.id, { role: 'owner' }, db)).threads).toHaveLength(0);
  await ref.set({ ...business, ownerUid: other.uid });
  await expect(read(db, thread, 'owner')).rejects.toMatchObject({ status: 403 });
  await expect(read(db, thread, 'owner', other.uid)).rejects.toMatchObject({ status: 403 });
  expect((await readBusinessInbox(other, id, { role: 'owner' }, db)).threads).toHaveLength(0);
  await expect(actOnBusinessInbox(other, id, { kind: 'take', ...scoped(sent, 'demo-reassigned') }, db)).rejects.toMatchObject({ status: 403 });
});

it.each(['owner_account', 'client_account', 'business_client'] as const)('honors revocation of %s and never restores old message access by accepting again', async kind => {
  const { db, ref, thread } = await fixture();
  const sent = (await actOnBusinessInbox(client, id, send(thread), db)).thread!;
  const actor = kind === 'owner_account' ? owner : client;
  await updateConsent(actor, {
    ...(kind === 'business_client' ? { scope: 'business_client', businessId: id } as const : { scope: 'account' } as const),
    action: 'revoke', requestId: 'demo-revoke-' + kind, expectedRevision: 1,
  }, db);
  await expect(read(db, thread, 'owner')).rejects.toMatchObject({ status: 428 });
  await expect(read(db, thread)).rejects.toMatchObject({ status: 428 });
  if (kind !== 'owner_account') expect((await readBusinessInbox(owner, id, { role: 'owner' }, db)).threads).toHaveLength(0);
  await expect(actOnBusinessInbox(client, id, send(thread), db)).rejects.toMatchObject({ status: 428 });
  await acceptSyntheticConsent(db, actor.uid, kind === 'owner_account' ? undefined : business);
  await expect(read(db, thread, 'owner')).rejects.toMatchObject({ status: 428 });
  await expect(read(db, thread)).rejects.toMatchObject({ status: 428 });
  const erase = { kind: 'withdraw', ...scoped(sent, 'demo-withdraw') } as const;
  await expect(actOnBusinessInbox(other, id, erase, db)).rejects.toMatchObject({ status: 403 });
  expect(await actOnBusinessInbox(client, id, erase, db)).toEqual({ thread: null, replayed: false });
  expect(await actOnBusinessInbox(client, id, erase, db)).toEqual({ thread: null, replayed: true });
  expect((await ref.collection('inboxMessages').get()).size).toBe(0);
  expect((await ref.collection('inboxThreads').get()).size).toBe(0);
});

it('expires at the exact 24-hour boundary, without relying on a cleanup pass', async () => {
  const { db, ref, thread } = await fixture();
  vi.mocked(Date.now).mockReturnValue(thread.expiresAt - 1);
  const sent = (await actOnBusinessInbox(client, id, send(thread), db)).thread!;
  expect(sent.expiresAt).toBe(thread.expiresAt);
  expect((await read(db, thread)).messages).toHaveLength(1);
  vi.mocked(Date.now).mockReturnValue(thread.expiresAt);
  await expect(read(db, thread)).rejects.toMatchObject({ status: 410 });
  await expect(read(db, thread, 'owner')).rejects.toMatchObject({ status: 410 });
  expect((await readBusinessInbox(owner, id, { role: 'owner' }, db)).threads).toHaveLength(0);
  await expect(actOnBusinessInbox(client, id, send(sent, 'demo-too-late'), db)).rejects.toMatchObject({ status: 410 });
  expect(await purgeExpiredInboxThreads(id, db)).toBe(1);
  expect(await purgeExpiredInboxThreads(id, db)).toBe(0);
  expect((await ref.collection('inboxMessages').get()).size).toBe(0);
});

it('paginates equal-time owner rows and older messages without omissions or duplicate records', async () => {
  const { db, thread } = await fixture();
  const ids = new Set([thread.id]);
  for (let i = 0; i < 11; i++) {
    const actor = { uid: 'demo-inbox-client-' + i };
    await acceptSyntheticConsent(db, actor.uid, business);
    const created = await actOnBusinessInbox(actor, id, { ...open, requestId: 'demo-open-' + i }, db);
    ids.add(created.thread!.id);
  }
  expect(ids.size).toBe(12);
  const first = await readBusinessInbox(owner, id, { role: 'owner' }, db);
  expect(first.threads).toHaveLength(10);
  expect(first.nextCursor).toBeTruthy();
  const last = await readBusinessInbox(owner, id, { role: 'owner', cursor: first.nextCursor! }, db);
  expect(last.threads).toHaveLength(2);
  expect(last.nextCursor).toBeNull();
  expect(new Set([...first.threads, ...last.threads].map(item => item.id))).toEqual(ids);
  let current = (await actOnBusinessInbox(owner, id, { kind: 'take', ...scoped(thread, 'demo-take-page') }, db)).thread!;
  for (let i = 1; i <= 22; i++) {
    const command = send(current, 'demo-message-' + i, 'Mensaje ' + i);
    current = (await actOnBusinessInbox(owner, id, command, db)).thread!;
  }
  const page = await read(db, thread);
  expect(page.messages.map(item => item.sequence)).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
  expect(page.nextBefore).toBe(3);
  const older = await readBusinessInbox(client, id, { role: 'client', threadId: thread.id, before: page.nextBefore! }, db);
  expect(older.messages.map(item => item.text)).toEqual(['Mensaje 1', 'Mensaje 2']);
  expect(older.nextBefore).toBeNull();
  const closed = await actOnBusinessInbox(owner, id, { kind: 'close', ...scoped(current, 'demo-close') }, db);
  expect(closed.thread?.state).toBe('closed');
  await expect(actOnBusinessInbox(client, id, send(closed.thread!, 'demo-closed-message'), db)).rejects.toMatchObject({ status: 409 });
});

it('rejects unavailable key material and leaves stored messages untouched', async () => {
  const { db, ref, thread } = await fixture();
  vi.stubEnv('AGENDIA_INBOX_KEY_BASE64', '');
  await expect(actOnBusinessInbox(client, id, send(thread), db)).rejects.toMatchObject({ status: 503 });
  expect((await ref.collection('inboxMessages').get()).size).toBe(0);
  vi.stubEnv('AGENDIA_INBOX_KEY_BASE64', key);
  const submitted = await actOnBusinessInbox(client, id, send(thread), db);
  expect(submitted.thread?.revision).toBe(2);
  const messages = ref.collection('inboxMessages');
  const first = (await messages.get()).docs[0];
  await messages.doc(first.id).set({ ...first.data(), content: null });
  await expect(read(db, thread)).rejects.toMatchObject({ status: 503 });
});

it('prevents new reads and replies after a client block or a transition to a restricted business', async () => {
  const { db, ref, thread } = await fixture();
  const posted = (await actOnBusinessInbox(client, id, send(thread), db)).thread!;
  const policy = ref.collection('clientPolicies').doc(clientPolicyKey(client.uid));
  await policy.set({ version: 1, blocked: true, updatedAt: now });
  await expect(read(db, thread, 'owner')).rejects.toMatchObject({ status: 403 });
  await expect(read(db, thread)).rejects.toMatchObject({ status: 403 });
  await expect(ack(db, posted)).rejects.toMatchObject({ status: 403 });
  await policy.set({ version: 1, blocked: false, updatedAt: now + 1 });
  await expect(read(db, thread)).rejects.toMatchObject({ status: 428 });
  await db.collection('serverSettings').doc(bookingDataPolicyKey(id)).set({
    version: 2, businessId: id, revision: 2, dataMode: 'health', representedMinorsEnabled: false,
    status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  await expect(readBusinessInbox(owner, id, { role: 'owner' }, db)).rejects.toMatchObject({ status: 403 });
  await expect(actOnBusinessInbox(other, id, { ...open, requestId: 'demo-open-health' }, db)).rejects.toMatchObject({ status: 403 });
  expect((await ref.collection('inboxMessages').get()).size).toBe(1);
});

it('recovers one HTTP message and one local reply from D1 across duplicate requests without spending quota', async () => {
  await withAgendiaTransport(async () => {
    const db = http.db = createCloudflareDatabase();
    const ref = await seed(db);
    const local = globalThis.fetch;
    const commits: string[][] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      const response = await local(url, init);
      if (data.action === 'commit' && response.ok) commits.push(data.writes.map(write => write.path));
      return response;
    });
    const url = 'https://demo.invalid/api/businesses/' + id + '/inbox';
    const context = { params: Promise.resolve({ id }) };
    const post = async (action: object) => {
      const response = await POST(new Request(url, {
        method: 'POST', headers: { 'x-demo-uid': client.uid, 'content-type': 'application/json' },
        body: JSON.stringify(action),
      }), context);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      return inboxResultSchema.parse(await response.json());
    };
    const created = await post(open);
    expect(created.replayed).toBe(false);
    expect(await post(open)).toEqual({ ...created, replayed: true });
    const thread = created.thread!;
    const command = send(thread);
    const retries = await Promise.all([post(command), post(command)]);
    expect(retries.filter(item => !item.replayed)).toHaveLength(1);
    expect((await post(command)).replayed).toBe(true);
    const recover = async (role: 'owner' | 'client', uid: string) => {
      const response = await GET(new Request(url + '?role=' + role + '&threadId=' + thread.id,
        { headers: { 'x-demo-uid': uid } }), context);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      return inboxPageSchema.parse(await response.json());
    };
    const page = await recover('client', client.uid);
    expect(page.thread).toMatchObject({ id: thread.id, revision: 3, state: 'assistant' });
    expect(page.messages).toMatchObject([
      { sequence: 1, actor: 'client', text: privateText },
      { sequence: 2, actor: 'assistant' },
    ]);
    expect(await recover('owner', owner.uid)).toEqual(page);
    expect((await ref.collection('inboxOperations').get()).size).toBe(2);
    expect((await ref.collection('inboxMessages').get()).size).toBe(2);
    expect(commits.flat().filter(path => path.includes('/inboxMessages/'))).toHaveLength(2);
    for (const path of commits.flat()) expect(path).toMatch(/^businesses\/demo-owner-reschedule\/inbox(Threads|Messages|Operations)\//);
    expect((await ref.get()).data()?.subscription).toEqual(business.subscription);
  });
}, 45_000);
