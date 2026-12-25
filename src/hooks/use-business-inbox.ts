"use client";

import { useEffect, useRef, useState } from 'react';
import { apiFetch, ApiError } from '@/lib/client/api';
import { inboxActionSchema, inboxPageSchema, inboxQuerySchema, inboxResultSchema, type InboxAction, type InboxPage, type InboxQuery } from '@/lib/business-inbox';

type Scope = { businessId: string; uid: string; role: InboxQuery['role']; current: () => boolean };
type State = {
  open: boolean; page: InboxPage | null; loading: boolean; sending: boolean; draft: string;
  accepted: boolean; pending: InboxAction | null; error: string; notice: string;
  confirm: 'withdraw' | 'close' | null;
};
type Query = Omit<InboxQuery, 'role'>;
const initial: State = { open: false, page: null, loading: false, sending: false, draft: '', accepted: false, pending: null, error: '', notice: '', confirm: null };
const inactive = 'La bandeja no está disponible en este momento. Puedes seguir usando la agenda.';
const denied = 'Esta conversación ya no está disponible. Comprueba el acceso o vuelve a la agenda.';
const expired = 'Terminó el plazo de acceso a esta conversación.';
const uncertain = 'No pudimos confirmar la solicitud. Puedes reintentar sin duplicarla.';
const missing = (status: number) => [401, 403, 404, 410, 428].includes(status);
const validDate = (n: number) => Number.isFinite(new Date(n).getTime());

function validatePage(raw: unknown, query: InboxQuery, old: InboxPage | null) {
  const page = inboxPageSchema.parse(raw);
  const thread = page.thread;
  if (page.messages.length > 20 || page.threads.length > 10
    || (query.threadId && thread?.id !== query.threadId)
    || (query.role === 'owner' && !query.threadId && thread)
    || ((thread || query.role === 'client') && (page.threads.length || page.nextCursor))
    || (!thread && (page.messages.length || page.nextBefore))
    || [...(thread ? [thread] : []), ...page.threads].some(t => !validDate(t.createdAt) || !validDate(t.updatedAt) || !validDate(t.expiresAt)
      || t.updatedAt < t.createdAt || t.updatedAt >= t.expiresAt || t.expiresAt - t.createdAt > 86_400_000)
    || page.messages.some((m, i) => !validDate(m.createdAt) || (i > 0 && m.sequence <= page.messages[i - 1].sequence))
    || (page.nextBefore && page.nextBefore !== page.messages[0]?.sequence)) throw new Error();
  if (thread && thread.expiresAt <= Date.now()) throw new ApiError(expired, 410);
  const before = query.before;
  if (before) {
    if (!old?.thread || old.thread.id !== thread?.id || old.thread.revision !== thread.revision
      || old.nextBefore !== before || page.messages.some(m => m.sequence >= before)) throw new ApiError('Changed', 409);
    page.messages = [...page.messages, ...old.messages];
  }
  if (!before && thread && old?.thread?.id === thread.id && old.thread.revision === thread.revision && old.messages.length > page.messages.length) {
    page.messages = old.messages;
    page.nextBefore = old.nextBefore;
  }
  if (query.cursor && old) {
    const known = new Set(old.threads.map(t => t.id));
    page.threads = [...old.threads, ...page.threads.filter(t => !known.has(t.id))];
  }
  page.threads = page.threads.filter(t => t.expiresAt > Date.now());
  return page;
}

// One mounted session per account, auth epoch, role and business. No browser storage or shared chat state.
export function useBusinessInbox({ businessId, uid, role, current }: Scope) {
  const path = '/api/businesses/' + encodeURIComponent(businessId) + '/inbox';
  const [value, render] = useState<State>(initial);
  const state = useRef(initial), live = useRef(true), request = useRef<AbortController | null>(null);
  const session = useRef(current); session.current = current;
  const active = () => live.current && session.current();
  function publish(changes: Partial<State>) {
    if (!active()) return;
    state.current = { ...state.current, ...changes };
    render(state.current);
  }
  function reset(message: string) {
    request.current?.abort(); request.current = null;
    publish({ ...initial, open: true, error: message });
  }
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; request.current?.abort(); request.current = null; };
  }, []);

  async function call(action: InboxAction | null, query: Query = {}) {
    if (!active() || !state.current.open || request.current || (!action && state.current.pending)) return;
    const controller = request.current = new AbortController();
    const owns = () => active() && request.current === controller && !controller.signal.aborted;
    const prior = state.current.page;
    const clear = action?.kind === 'withdraw';
    publish({ loading: !action, sending: !!action, error: '', pending: action, confirm: null,
      ...(action ? { notice: '', accepted: false } : {}), ...(clear ? { page: null, draft: '' } : {}) });
    const timeout = setTimeout(() => {
      if (!owns()) return;
      request.current = null;
      if (!action) controller.abort();
      publish({ loading: false, sending: false, error: action ? uncertain : inactive, page: null });
    }, action ? 20000 : 10000);
    try {
      const params = inboxQuerySchema.parse({ role, ...query });
      const search = new URLSearchParams();
      for (const [key, val] of Object.entries(params)) search.set(key, String(val));
      const response = await apiFetch<unknown>(action ? path : path + '?' + search, {
        ...(action ? { method: 'POST', body: JSON.stringify(action) } : {}), signal: controller.signal,
      }, uid, owns, status => { if (owns() && missing(status)) reset(status === 410 ? expired : denied); });
      if (!owns()) return;
      if (!action) {
        const page = validatePage(response, params, prior);
        const keep = page.thread && prior?.thread?.id === page.thread.id && page.thread.state !== 'closed' && (page.messages.at(-1)?.sequence ?? 0) < 60;
        publish({ page, loading: false, draft: keep ? state.current.draft : '', accepted: false });
        return;
      }
      const { thread } = inboxResultSchema.parse(response);
      if (action.kind === 'withdraw' ? !!thread : !thread || (action.kind !== 'open' && thread.id !== action.threadId)) throw new Error();
      request.current = null;
      publish({ sending: false, pending: null, draft: '', page: null, notice: clear ? 'Retiraste el permiso y eliminaste la conversación.' : '' });
      await call(null, role === 'owner' && thread ? { threadId: thread.id } : {});
    } catch (cause) {
      if (!owns()) return;
      if (cause instanceof ApiError && missing(cause.status)) { reset(cause.status === 410 ? expired : denied); return; }
      if (cause instanceof ApiError && cause.code === 'INBOX_UNAVAILABLE' && !action) { reset(inactive); return; }
      if (cause instanceof ApiError && cause.code === 'INBOX_FULL') {
        publish({ sending: false, pending: null, notice: 'La conversación alcanzó su límite de mensajes.' });
        return;
      }
      if (cause instanceof ApiError && cause.status === 409 && (action || query.before || query.cursor)) {
        request.current = null;
        publish({ sending: false, loading: false, pending: null, notice: 'La conversación cambió. Revisa los mensajes antes de continuar.' });
        await call(null, role === 'owner' && prior?.thread ? { threadId: prior.thread.id } : {});
        return;
      }
      if (action && (!(cause instanceof ApiError) || cause.status >= 500)) {
        publish({ sending: false, error: uncertain, page: null });
      } else reset(inactive);
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }

  const thread = value.page?.thread;
  const refresh = () => call(null, state.current.page?.thread && role === 'owner' ? { threadId: state.current.page.thread.id } : {});
  useEffect(() => {
    if (!value.open || !thread) return;
    const remaining = Math.max(0, thread.expiresAt - Date.now());
    const timer = setTimeout(() => reset(expired), remaining);
    const focus = () => {
      if (Date.now() >= thread.expiresAt) reset(expired);
      else if (globalThis.document?.visibilityState !== 'hidden' && !state.current.confirm) void refresh();
    };
    // Recheck permission and handover only while a user is viewing this thread.
    const poll = setInterval(focus, 30000);
    globalThis.window?.addEventListener?.('focus', focus);
    return () => { clearTimeout(timer); clearInterval(poll); globalThis.window?.removeEventListener?.('focus', focus); };
  }, [value.open, thread?.id, thread?.expiresAt]);

  function toggle() {
    if (!active() || state.current.sending) return;
    if (state.current.open) {
      request.current?.abort(); request.current = null;
      publish({ ...initial, pending: state.current.pending });
    } else {
      publish({ open: true, error: state.current.pending ? uncertain : '' });
      if (!state.current.pending) void call(null);
    }
  }
  function act(kind: InboxAction['kind']) {
    const latest = state.current;
    if (!active() || !latest.open || request.current || latest.pending || !latest.page || latest.page !== value.page) return;
    const requestId = crypto.randomUUID();
    if (kind === 'open') {
      if (role === 'client' && !thread && latest.accepted) void call({ kind, requestId, noticeVersion: 1, accepted: true });
      return;
    }
    if (!thread) return;
    if (thread.expiresAt <= Date.now()) { reset(expired); return; }
    if (kind === 'send' && (latest.page.messages.at(-1)?.sequence ?? 0) >= 60) return;
    if (kind === 'withdraw' && role !== 'client' || kind === 'take' && (role !== 'owner' || thread.state !== 'assistant')
      || kind === 'close' && role !== 'owner' || kind !== 'withdraw' && thread.state === 'closed'
      || kind === 'send' && role === 'owner' && thread.state !== 'owner') return;
    if ((kind === 'withdraw' || kind === 'close') && (latest.confirm !== kind || value.confirm !== kind)) { publish({ confirm: kind }); return; }
    const action = inboxActionSchema.safeParse({ kind, requestId, threadId: thread.id, expectedRevision: thread.revision,
      ...(kind === 'send' ? { text: latest.draft.trim() } : {}) });
    if (action.success) void call(action.data);
  }
  return { ...value, toggle, act, refresh, read: (query: Query) => { if (value.page === state.current.page) void call(null, query); },
    retry: () => { if (value.pending && state.current.pending === value.pending) void call(value.pending); },
    edit: (change: Partial<Pick<State, 'draft' | 'accepted' | 'confirm'>>) => {
      if (value.page && state.current.page === value.page && (!request.current || change.draft !== undefined) && !state.current.pending) publish(change);
    } };
}
