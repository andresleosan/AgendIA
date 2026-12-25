"use client";

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useAuth } from '@/components/auth-provider';
import { apiFetch, ApiError } from '@/lib/client/api';
import {
  bookingTimeFingerprintSchema, bookingTimePolicySchema, bookingTimeRulesSchema,
  bookingTimePolicyCommandCanonicalString, type BookingTimeRules,
} from '@/lib/booking-time-rules';

const count = z.number().int().nonnegative().safe();
const viewSchema = z.object({
  businessId: z.string(), ownerUid: z.string(), policy: bookingTimePolicySchema,
  policyFingerprint: bookingTimeFingerprintSchema, bookingDataRevision: count,
  writesEnabled: z.boolean(), eligible: z.boolean(), serverNow: count.positive(),
  operation: z.object({
    requestId: z.string(), commandFingerprint: bookingTimeFingerprintSchema,
    appliedRevision: count.positive(), appliedAt: count,
  }).strict().nullable(),
}).strict();
const resultSchema = viewSchema.extend({ replayed: z.boolean() });
type View = z.infer<typeof viewSchema>;
type Pending = {
  requestId: string; body: string; hash: string; revision: number;
  active: boolean; uncertain: boolean; rules: BookingTimeRules;
};
// Keep unresolved operations in this tab across client-side navigation, never in browser storage.
const operations = new Map<string, Pending>();
type State = {
  value: View | null; draft: BookingTimeRules | null; reviewing: boolean;
  loading: boolean; error: string | null; message: string | null;
};
const blank: State = { value: null, draft: null, reviewing: false, loading: false, error: null, message: null };

export function useBookingTimeRules(input: {
  businessId: string; uid: string; enabled: boolean; available?: boolean; bookingDataRevision?: number;
}) {
  const auth = useAuth();
  const { businessId, uid, enabled } = input;
  const epoch = auth.authEpoch;
  const key = JSON.stringify([uid, epoch, businessId]);
  const path = '/api/businesses/' + encodeURIComponent(businessId) + '/booking-time-rules';
  const live = useRef({ input, key, auth });
  live.current = { input, key, auth };
  const lifecycle = useRef(0);
  const mounted = useRef(false);
  const denied = useRef(false);
  const generation = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const warning = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [snapshot, setSnapshot] = useState({ ...blank, key });
  const current = useRef(snapshot);
  const valid = (cycle: number) => mounted.current && lifecycle.current === cycle && live.current.key === key
    && Boolean(live.current.input.enabled && uid && businessId)
    && live.current.auth.user?.uid === uid && live.current.auth.isCurrentSession(uid, epoch);
  function publish(update: Partial<State>) {
    const next = { ...current.current, ...update, key };
    current.current = next;
    setSnapshot(next);
  }
  function checkStatus(status: number) {
    if (status !== 401 && status !== 403) return;
    denied.current = true;
    generation.current++;
    reading.current?.abort();
    clearTimeout(warning.current);
    const pending = operations.get(key);
    if (pending) pending.uncertain = true;
    publish({ ...blank, error: 'No pudimos confirmar tu acceso. Vuelve a comprobarlo antes de continuar.' });
    if (status === 401) live.current.auth.invalidateSession(uid, epoch);
  }
  function canEdit() {
    const { value, loading } = current.current;
    const latest = live.current.input;
    return !denied.current && valid(lifecycle.current) && current.current.key === key && latest.available !== false
      && !loading && !operations.has(key) && !!value?.eligible && value.writesEnabled
      && (latest.bookingDataRevision === undefined || latest.bookingDataRevision === value.bookingDataRevision);
  }
  function adopt(raw: unknown, pending: Pending | undefined, writing: boolean) {
    const value = (writing ? resultSchema : viewSchema).parse(raw);
    if (value.ownerUid !== uid || value.businessId !== businessId) throw new Error();
    const proof = value.operation;
    if (pending && !proof && !writing) {
      denied.current = false;
      publish({ value, draft: pending.rules, loading: false, error: null,
        message: 'Todavía no hay recibo. Comprueba el resultado antes de hacer otro cambio.' });
      return;
    }
    if (pending) {
      if (!proof || proof.requestId !== pending.requestId || proof.commandFingerprint !== pending.hash
        || proof.appliedRevision !== pending.revision + 1 || proof.appliedRevision > value.policy.revision
        || (proof.appliedRevision === value.policy.revision && JSON.stringify(value.policy.rules) !== JSON.stringify(pending.rules))) {
        throw new Error();
      }
      operations.delete(key);
      clearTimeout(warning.current);
      generation.current++;
      reading.current?.abort();
    } else if (proof) throw new Error();
    denied.current = false;
    publish({ ...blank, value, draft: value.policy.rules });
  }
  async function refresh() {
    const cycle = lifecycle.current;
    if (!valid(cycle)) return;
    const pending = operations.get(key);
    if (pending && !pending.hash) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const request = ++generation.current;
    const owns = () => valid(cycle) && request === generation.current && operations.get(key) === pending;
    const failure = () => publish({
      ...(pending ? { loading: false } : blank),
      error: pending ? 'No pudimos comprobar el recibo. El guardado sigue pendiente.' : 'No pudimos comprobar los plazos. Vuelve a intentarlo.',
    });
    publish({ ...(pending ? {} : blank), loading: true, error: null });
    const timer = setTimeout(() => {
      if (owns()) { generation.current++; controller.abort(); failure(); }
    }, 10000);
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    try {
      const suffix = pending ? '?requestId=' + encodeURIComponent(pending.requestId) : '';
      const raw = await apiFetch<unknown>(path + suffix, { signal: controller.signal }, uid, owns, checkStatus);
      if (owns()) adopt(raw, pending, false);
    } catch {
      if (owns()) failure();
    } finally {
      clearTimeout(timer);
      if (reading.current === controller) reading.current = null;
    }
  }
  useEffect(() => {
    mounted.current = true;
    denied.current = false;
    lifecycle.current++;
    publish({ ...blank, loading: enabled });
    void refresh();
    return () => {
      mounted.current = false;
      lifecycle.current++;
      generation.current++;
      reading.current?.abort();
      clearTimeout(warning.current);
      // A digest without a PUT has no remote effect and must not strand a returning editor.
      const preparing = operations.get(key);
      if (preparing && !preparing.hash) operations.delete(key);
    };
  }, [key, enabled]);
  useEffect(() => {
    if (current.current.reviewing && !canEdit()) publish({ reviewing: false });
  }, [input.available, input.bookingDataRevision]);

  async function send(pending: Pending) {
    const cycle = lifecycle.current;
    const owns = () => !denied.current && valid(cycle) && operations.get(key) === pending;
    if (!owns() || pending.active || !pending.hash) return;
    pending.active = true;
    publish({ message: 'Guardando reglas…', error: null });
    const timer = setTimeout(() => {
      if (owns()) publish({ message: 'El guardado está demorando. Puedes consultar el recibo.' });
    }, 20000);
    warning.current = timer;
    try {
      const raw = await apiFetch<unknown>(path, { method: 'PUT', body: pending.body }, uid, owns, checkStatus);
      if (owns()) adopt(raw, pending, true);
    } catch (error) {
      if (!owns()) { pending.uncertain = true; return; }
      if (!pending.uncertain && error instanceof ApiError && ([400, 402, 409, 413, 415, 428].includes(error.status)
        || error.code === 'BOOKING_TIME_RULES_WRITES_DISABLED')) {
        operations.delete(key);
        generation.current++;
        reading.current?.abort();
        publish({ ...blank, error: 'No se guardaron los cambios. Actualiza los plazos y vuelve a revisarlos.' });
      } else {
        pending.uncertain = true;
        publish({ error: 'No pudimos confirmar el guardado. Consulta el recibo o reintenta el mismo cambio.', message: null });
      }
    } finally {
      pending.active = false;
      clearTimeout(timer);
    }
  }
  async function save() {
    const { value, draft, reviewing } = current.current;
    if (!canEdit() || !value || !draft || !reviewing) return;
    const cycle = lifecycle.current;
    const command = {
      requestId: crypto.randomUUID(), expectedRevision: value.policy.revision,
      expectedBookingDataRevision: value.bookingDataRevision, rules: draft, reviewed: true as const,
    };
    const pending: Pending = { requestId: command.requestId, body: JSON.stringify(command), hash: '',
      revision: command.expectedRevision, active: false, uncertain: false, rules: draft };
    operations.set(key, pending);
    publish({ reviewing: false, message: 'Preparando el guardado…' });
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bookingTimePolicyCommandCanonicalString(command)));
      const latest = live.current.input;
      if (!valid(cycle) || operations.get(key) !== pending || latest.available === false
        || (latest.bookingDataRevision !== undefined && latest.bookingDataRevision !== command.expectedBookingDataRevision)) {
        if (operations.get(key) === pending) operations.delete(key);
        if (valid(cycle)) publish({ message: null, error: 'Revisa el acceso antes de guardar.' });
        return;
      }
      pending.hash = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      await send(pending);
    } catch {
      if (operations.get(key) === pending) operations.delete(key);
      if (valid(cycle)) publish({ message: null, error: 'No pudimos preparar el guardado. Vuelve a revisar los plazos.' });
    }
  }
  const state = snapshot.key === key && enabled && auth.user?.uid === uid && auth.isCurrentSession(uid, epoch) ? snapshot : blank;
  const pending = state !== blank && !denied.current ? operations.get(key) : undefined;
  const dirty = Boolean(state.draft && state.value && JSON.stringify(state.draft) !== JSON.stringify(state.value.policy.rules));
  return {
    ...state, dirty, canEdit: canEdit(), pending: !!pending, saving: !!pending && (!pending.hash || pending.active),
    change(field: keyof BookingTimeRules, minutesOrDays: number) {
      if (!canEdit() || current.current.reviewing) return;
      const result = bookingTimeRulesSchema.safeParse({ ...current.current.draft, [field]: minutesOrDays });
      if (result.success) publish({ draft: result.data, error: null });
    },
    review() { if (canEdit() && dirty) publish({ reviewing: true }); },
    edit() { if (canEdit()) publish({ reviewing: false }); },
    refresh, save, inspectPending: refresh,
    async retryPending() { if (pending && !current.current.loading) await send(pending); },
  };
}
export type BookingTimeRulesController = ReturnType<typeof useBookingTimeRules>;
