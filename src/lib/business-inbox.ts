import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/).refine(s => !['__proto__', 'constructor', 'prototype'].includes(s));
const count = z.number().int().positive().safe();
const text = z.string().trim().min(1).max(1000);
const scoped = { requestId: id, threadId: id, expectedRevision: count };
export const inboxQuerySchema = z.object({
  role: z.enum(['owner', 'client']), threadId: id.optional(), before: count.optional(),
  cursor: z.string().min(1).max(1024).optional(),
}).strict().refine(q => (!q.cursor || (q.role === 'owner' && !q.threadId)) && (!q.before || !!q.threadId));
export const inboxActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open'), requestId: id, noticeVersion: z.literal(1), accepted: z.literal(true) }).strict(),
  z.object({ kind: z.literal('send'), ...scoped, text }).strict(),
  z.object({ kind: z.enum(['take', 'close', 'withdraw']), ...scoped }).strict(),
]);
export const inboxThreadSchema = z.object({
  id, revision: count, state: z.enum(['assistant', 'owner', 'closed']),
  expiresAt: count, createdAt: count, updatedAt: count,
}).strict();
export const inboxMessageSchema = z.object({
  sequence: count, actor: z.enum(['assistant', 'client', 'owner']), text, createdAt: count,
}).strict();
export const inboxPageSchema = z.object({
  threads: z.array(inboxThreadSchema), nextCursor: z.string().nullable(),
  thread: inboxThreadSchema.nullable(), messages: z.array(inboxMessageSchema), nextBefore: count.nullable(),
}).strict();
export const inboxResultSchema = z.object({ thread: inboxThreadSchema.nullable(), replayed: z.boolean() }).strict();
export type InboxQuery = z.infer<typeof inboxQuerySchema>;
export type InboxAction = z.infer<typeof inboxActionSchema>;
export type InboxThread = z.infer<typeof inboxThreadSchema>;
export type InboxMessage = z.infer<typeof inboxMessageSchema>;
export type InboxPage = z.infer<typeof inboxPageSchema>;
export type InboxResult = z.infer<typeof inboxResultSchema>;
