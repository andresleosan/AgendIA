import 'server-only';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import {
  inboxActionSchema, inboxMessageSchema, inboxQuerySchema, inboxThreadSchema,
  type InboxAction, type InboxMessage, type InboxPage, type InboxQuery, type InboxResult, type InboxThread,
} from '@/lib/business-inbox';
import type { Database, Transaction } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import type { ChatActor } from '@/types/chat';
import { inboxContentSchema, inboxCrypto, unavailable } from './business-inbox-crypto';
import { stableDocumentId } from './businesses';
import { readBookingDataPolicy } from './booking-data-policy';
import { clientPolicyKey, clientUidSchema } from './client-policy';
import { readVerifiedConsentAnchor } from './consent';
import { documentIdSchema } from './schemas';
import { HttpError } from './http';

const TTL = 86_400_000;
const MAX_MESSAGES = 60; // Withdrawal must fit within one transaction, including the receipt.
const MESSAGE_PAGE = 20;
const THREAD_PAGE = 10;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative().safe();
const threadData = inboxThreadSchema.extend({
  id: digest, version: z.literal(1), businessId: documentIdSchema, ownerUid: clientUidSchema,
  memberUid: clientUidSchema, noticeVersion: z.literal(1), accepted: z.literal(true),
  permissions: digest, sequence: count.max(MAX_MESSAGES),
});
const storedThread = threadData.extend({ signature: digest });
type Thread = z.infer<typeof threadData>;
const storedMessage = z.object({
  version: z.literal(1), businessId: documentIdSchema, conversationId: digest,
  sequence: count.positive().max(MAX_MESSAGES), actor: inboxMessageSchema.shape.actor,
  createdAt: count, expiresAt: count, content: inboxContentSchema,
}).strict();
const operation = z.object({
  version: z.literal(1), conversationId: digest, fingerprint: digest, expiresAt: count,
}).strict();
const denied = () => new HttpError(403, 'No tienes acceso a esta conversación.', 'INBOX_DENIED');
const required = () => new HttpError(428, 'Revisa los permisos de la cuenta y del negocio.', 'CONSENT_REQUIRED');
const changed = () => new HttpError(409, 'La conversación cambió. Actualiza antes de continuar.', 'INBOX_CHANGED');
const expired = () => new HttpError(410, 'Esta conversación venció.', 'INBOX_EXPIRED');
const invalid = () => new HttpError(400, 'Consulta de bandeja inválida.');
const full = () => new HttpError(409, 'La conversación llegó al máximo de mensajes.', 'INBOX_FULL');

function now() {
  const value = Date.now();
  if (!Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER - TTL) throw unavailable();
  return value;
}

function scope(db: Database, businessId: string) {
  const crypto = inboxCrypto();
  const root = db.collection('businesses').doc(documentIdSchema.parse(businessId));
  return { db, root, businessId, crypto, threads: root.collection('inboxThreads'),
    messages: root.collection('inboxMessages'), operations: root.collection('inboxOperations') };
}
type Scope = ReturnType<typeof scope>;

async function access(tx: Transaction, s: Scope, reader?: { role: InboxQuery['role']; uid: string }) {
  const business = (await tx.get(s.root)).data() as Business | undefined;
  if (!business || business.id !== s.businessId || !business.slug || !business.sarinConfig?.onboardingCompleted
    || !clientUidSchema.safeParse(business.ownerUid).success) throw denied();
  const { ownerUid } = business;
  if (reader && (reader.uid === ownerUid) !== (reader.role === 'owner')) throw denied();
  const [owner, { capability }] = await Promise.all([
    readVerifiedConsentAnchor(business.ownerUid, 'account', undefined, s.db, tx),
    readBookingDataPolicy(s.businessId, s.db, tx),
  ]);
  if (!owner.active || !owner.receiptId) throw required();
  if (!capability.configured || capability.admission !== 'active' || capability.dataMode !== 'general'
    || capability.representedMinorsEnabled) throw denied();
  async function permissions(uid: string) {
    if (uid === ownerUid || !clientUidSchema.safeParse(uid).success) throw denied();
    const [account, customer, policy] = await Promise.all([
      readVerifiedConsentAnchor(uid, 'account', undefined, s.db, tx),
      readVerifiedConsentAnchor(uid, 'business_client', business, s.db, tx),
      tx.get(s.root.collection('clientPolicies').doc(clientPolicyKey(uid))),
    ]);
    if (!account.active || !customer.active || !account.receiptId || !customer.receiptId) throw required();
    const client = policy.data();
    if (client && (client.version !== 1 || client.blocked !== false || !Number.isSafeInteger(client.updatedAt))) throw denied();
    return s.crypto.digest('permissions', [s.businessId, ownerUid, uid, capability.revision,
      owner, account, customer, client?.updatedAt ?? null]);
  }
  return { ownerUid, permissions };
}

function verifiedThread(s: Scope, id: string, raw: unknown): Thread {
  if (raw === undefined) throw denied();
  const result = storedThread.safeParse(raw);
  if (!result.success) throw unavailable();
  const { signature, ...t } = result.data;
  if (id !== t.id || t.businessId !== s.businessId || t.memberUid === t.ownerUid
    || t.expiresAt !== t.createdAt + TTL || t.updatedAt < t.createdAt || t.updatedAt >= t.expiresAt
    || t.revision <= t.sequence || !s.crypto.matches('thread', t, signature)) throw unavailable();
  return t;
}

function writeThread(tx: Transaction, s: Scope, t: Thread) {
  const data = threadData.parse(t);
  const saved = { ...data, signature: s.crypto.digest('thread', data) };
  if (data.revision === 1) tx.create(s.threads.doc(data.id), saved);
  else tx.set(s.threads.doc(data.id), saved);
}
function active(t: Thread) {
  const time = now();
  if (time >= t.expiresAt) throw expired();
  if (time < t.updatedAt) throw unavailable();
  return time;
}
function view(t: Thread): InboxThread {
  active(t);
  const { id, revision, state, expiresAt, createdAt, updatedAt } = t;
  return { id, revision, state, expiresAt, createdAt, updatedAt };
}
async function authorize(rights: Awaited<ReturnType<typeof access>>, t: Thread) {
  if (rights.ownerUid !== t.ownerUid) throw denied();
  active(t);
  if (await rights.permissions(t.memberUid) !== t.permissions) throw required();
}

const messageId = (t: Thread, sequence: number) => stableDocumentId('inbox-message', t.businessId, t.id, String(sequence));
type Header = Omit<z.infer<typeof storedMessage>, 'content'>;
function associated(t: Thread, m: Header) {
  return [t.businessId, t.id, t.ownerUid, t.memberUid, t.permissions, m.actor, m.sequence, m.createdAt, m.expiresAt];
}
function message(s: Scope, t: Thread, id: string, raw: unknown, expected: number): InboxMessage {
  const result = storedMessage.safeParse(raw);
  if (!result.success) throw unavailable();
  const m = result.data;
  if (m.businessId !== s.businessId || m.conversationId !== t.id || m.sequence !== expected || messageId(t, expected) !== id
    || m.createdAt < t.createdAt || m.createdAt > t.updatedAt || m.expiresAt !== t.expiresAt) throw unavailable();
  const text = s.crypto.decrypt(m.content, associated(t, m));
  const item = inboxMessageSchema.safeParse({ sequence: m.sequence, actor: m.actor, text, createdAt: m.createdAt });
  if (!item.success) throw unavailable();
  return item.data;
}
function append(tx: Transaction, s: Scope, t: Thread, actor: InboxMessage['actor'], text: string): Thread {
  if (t.sequence >= MAX_MESSAGES) throw full();
  if (!text.isWellFormed()) throw invalid();
  const header: Header = { version: 1, businessId: s.businessId, conversationId: t.id, actor,
    sequence: t.sequence + 1, createdAt: active(t), expiresAt: t.expiresAt };
  tx.create(s.messages.doc(messageId(t, header.sequence)), {
    ...header, content: s.crypto.encrypt(text, associated(t, header)),
  });
  return { ...t, sequence: header.sequence, updatedAt: header.createdAt, revision: t.revision + 1 };
}

async function latest(tx: Transaction, s: Scope, uid: string) {
  const found = await tx.get(s.threads.where('memberUid', '==', uid).where('expiresAt', '>', now()).orderBy('id', 'desc').limit(1));
  const row = found.docs[0];
  if (!row) return null;
  const t = verifiedThread(s, row.id, row.data());
  if (t.memberUid !== uid) throw denied();
  return t;
}
const empty = (): InboxPage => ({ threads: [], nextCursor: null, thread: null, messages: [], nextBefore: null });

// A page can end on a revoked thread. Do not disclose its ID or creation time in a cursor.
function cursorId(s: Scope, uid: string, cursor: string) {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) throw invalid();
    const encrypted = inboxContentSchema.parse(JSON.parse(bytes.toString('utf8')));
    return digest.parse(s.crypto.decrypt(encrypted, ['cursor', s.businessId, uid]));
  } catch { throw invalid(); }
}

export async function readBusinessInbox(actor: ChatActor, businessId: string, input: InboxQuery, db: Database = getAdminDb()): Promise<InboxPage> {
  const s = scope(db, businessId);
  const query = inboxQuerySchema.parse(input);
  const uid = clientUidSchema.parse(actor.uid);
  return db.runTransaction(async tx => {
    const rights = await access(tx, s, { role: query.role, uid });
    const owner = query.role === 'owner';
    if (owner && !query.threadId) {
      let list = s.threads.where('ownerUid', '==', uid).where('expiresAt', '>', now());
      if (query.cursor) list = list.where('id', '<', cursorId(s, uid, query.cursor));
      const rows = (await tx.get(list.orderBy('id', 'desc').limit(THREAD_PAGE + 1))).docs;
      const selected = rows.slice(0, THREAD_PAGE);
      const visible = await Promise.all(selected.map(async row => {
        const t = verifiedThread(s, row.id, row.data());
        try { await authorize(rights, t); return t; }
        catch (error) {
          if (error instanceof HttpError && [403, 428, 410].includes(error.status)) return null;
          throw error;
        }
      }));
      const after = selected.at(-1)?.id;
      const nextCursor = rows.length > THREAD_PAGE && after
        ? Buffer.from(JSON.stringify(s.crypto.encrypt(after, ['cursor', businessId, uid]))).toString('base64url') : null;
      return { ...empty(), threads: visible.flatMap(t => t && t.expiresAt > now() ? [view(t)] : []), nextCursor };
    }
    const t = query.threadId ? verifiedThread(s, query.threadId, (await tx.get(s.threads.doc(query.threadId))).data())
      : await latest(tx, s, uid);
    if (!query.threadId) {
      const permissions = await rights.permissions(uid);
      if (!t || t.ownerUid !== rights.ownerUid || t.permissions !== permissions || t.expiresAt <= now()) return empty();
    } else {
      if (!t || (!owner && uid !== t.memberUid)) throw denied();
      await authorize(rights, t);
    }
    const before = query.before ?? t.sequence + 1;
    if (before > t.sequence + 1) throw invalid();
    const rows = (await tx.get(s.messages.where('conversationId', '==', t.id)
      .where('sequence', '<', before).orderBy('sequence', 'desc').limit(MESSAGE_PAGE + 1))).docs;
    if (rows.length !== Math.min(before - 1, MESSAGE_PAGE + 1)) throw unavailable();
    const messages = rows.slice(0, MESSAGE_PAGE).map((row, index) => message(s, t, row.id, row.data(), before - 1 - index)).reverse();
    return { ...empty(), thread: view(t), messages, nextBefore: rows.length > MESSAGE_PAGE ? messages[0].sequence : null };
  });
}

function remove(tx: Transaction, s: Scope, t: Thread) {
  for (let i = 1; i <= t.sequence; i++) tx.delete(s.messages.doc(messageId(t, i)));
  tx.delete(s.threads.doc(t.id));
}

export async function actOnBusinessInbox(actor: ChatActor, businessId: string, input: InboxAction, db: Database = getAdminDb()): Promise<InboxResult> {
  const s = scope(db, businessId);
  const action = inboxActionSchema.parse(input);
  const uid = clientUidSchema.parse(actor.uid);
  const opId = stableDocumentId('inbox-action', businessId, uid, action.requestId);
  const opRef = s.operations.doc(opId);
  return db.runTransaction(async tx => {
    const record = await tx.get(opRef);
    const prior = record.exists ? operation.safeParse(record.data()) : null;
    if (prior && !prior.success) throw unavailable();
    const proof = prior?.data;
    const id = proof?.conversationId ?? (action.kind === 'open' ? null : action.threadId);
    if (proof && !s.crypto.matches('action', [businessId, uid, action, id], proof.fingerprint)) throw changed();
    if (proof && action.kind === 'withdraw') return { thread: null, replayed: true };
    const source = id ? verifiedThread(s, id, (await tx.get(s.threads.doc(id))).data()) : null;
    if (source && uid !== source.ownerUid && uid !== source.memberUid) throw denied();

    // An original client may erase their messages even after consent or ownership has changed.
    let result: Thread | null;
    if (action.kind === 'withdraw' && source) {
      if (uid !== source.memberUid) throw denied();
      if (source.revision !== action.expectedRevision) throw changed();
      remove(tx, s, source);
      result = null;
    } else {
      const rights = await access(tx, s);
      if (source) {
        await authorize(rights, source);
        if (proof) return { thread: view(source), replayed: true };
        if (action.kind === 'open' || action.expectedRevision !== source.revision || source.state === 'closed') throw changed();
        const owner = uid === rights.ownerUid;
        if (action.kind === 'send') {
          if (owner && source.state !== 'owner') throw changed();
          result = append(tx, s, source, owner ? 'owner' : 'client', action.text);
        } else {
          if (!owner) throw denied();
          if (action.kind === 'take' && source.state !== 'assistant') throw changed();
          result = { ...source, state: action.kind === 'take' ? 'owner' : 'closed', revision: source.revision + 1, updatedAt: active(source) };
        }
      } else {
        if (action.kind !== 'open' || uid === rights.ownerUid) throw denied();
        const permissions = await rights.permissions(uid);
        const priorThread = await latest(tx, s, uid);
        const time = now();
        if (priorThread && priorThread.expiresAt > time && priorThread.permissions === permissions && priorThread.state !== 'closed') throw changed();
        const generated = time.toString(16).padStart(16, '0') + randomBytes(24).toString('hex');
        const threadId = priorThread && priorThread.id >= generated
          ? (BigInt('0x' + priorThread.id) + 1n).toString(16).padStart(64, '0') : generated;
        result = { version: 1, id: threadId, ownerUid: rights.ownerUid, memberUid: uid, businessId,
          state: 'assistant', createdAt: time, updatedAt: time, expiresAt: time + TTL,
          revision: 1, sequence: 0, accepted: true, noticeVersion: 1, permissions };
      }
      writeThread(tx, s, result);
    }
    const thread = result ?? source!;
    tx.create(opRef, { version: 1, conversationId: thread.id, expiresAt: thread.expiresAt,
      fingerprint: s.crypto.digest('action', [businessId, uid, action, thread.id]) });
    return { thread: result ? view(result) : null, replayed: false };
  });
}

/** A fixed, local acknowledgement. No model, delivery provider or quota operation. */
export async function acknowledgeInboxMessage(businessId: string, threadId: string, expectedRevision: number, db: Database = getAdminDb()): Promise<boolean> {
  const s = scope(db, businessId);
  digest.parse(threadId);
  count.positive().parse(expectedRevision);
  return db.runTransaction(async tx => {
    const doc = await tx.get(s.threads.doc(threadId));
    if (!doc.exists) return false;
    const t = verifiedThread(s, threadId, doc.data());
    if (t.state !== 'assistant' || t.revision !== expectedRevision || !t.sequence || t.sequence >= MAX_MESSAGES || t.expiresAt <= now()) return false;
    const rights = await access(tx, s);
    await authorize(rights, t);
    const previous = await tx.get(s.messages.doc(messageId(t, t.sequence)));
    if (message(s, t, previous.id, previous.data(), t.sequence).actor !== 'client') return false;
    const next = append(tx, s, t, 'assistant', 'Recibimos tu mensaje. El negocio puede responderte aquí.');
    writeThread(tx, s, next);
    return true;
  });
}

/** Explicit maintenance only. Enforce the access deadline even when cleanup has not run yet. */
export async function purgeExpiredInboxThreads(businessId: string, db: Database = getAdminDb(), limit = 5): Promise<number> {
  const s = scope(db, businessId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw invalid();
  const rows = await s.threads.where('expiresAt', '<=', now()).orderBy('expiresAt', 'asc').limit(limit).get();
  let removed = 0;
  for (const row of rows.docs) {
    removed += await db.runTransaction(async tx => {
      const doc = await tx.get(s.threads.doc(row.id));
      if (!doc.exists) return 0;
      const t = verifiedThread(s, row.id, doc.data());
      if (t.expiresAt > now()) return 0;
      remove(tx, s, t);
      return 1;
    });
  }
  return removed;
}
