"use client";

import { useEffect, useRef, useState } from 'react';
import { apiFetch, ApiError } from '@/lib/client/api';
import { bookingNow, createBookingClock, type BookingClock } from '@/lib/client/booking-clock';
import { toColombiaTimestamp } from '@/lib/sarin/calendar-time';
import {
  manualCommandSchema, manualPreviewSchema, manualReceiptSchema, manualResultSchema, manualSelectionSchema,
  type ManualCommand, type ManualPreview, type ManualReceipt, type ManualSelection,
} from '@/lib/manual-appointment';

type Input = { uid: string; businessId: string; current: () => boolean; permitted: boolean };
type State = {
  phase: 'checking' | 'editing' | 'loading' | 'review' | 'writing' | 'unknown' | 'saved' | 'blocked';
  selection: ManualSelection; preview: ManualPreview | null; clock: BookingClock | null;
  startTimeStr: string; command: ManualCommand | null; receipt: ManualReceipt | null; error: string; retryable: boolean;
};
const empty: State = {
  phase: 'editing', selection: { dateKey: '', resourceId: '', serviceId: '' }, preview: null, clock: null,
  startTimeStr: '', command: null, receipt: null, error: '', retryable: false,
};
const notVerified = 'Aún no pudimos comprobar esta cita. Consulta el comprobante antes de intentar otra reserva.';
const unavailable = 'No pudimos conservar la referencia en esta pestaña. El envío queda bloqueado para evitar duplicados.';
const forbidden = 'No pudimos verificar tu acceso a este negocio. Vuelve a la agenda y comprueba tu cuenta.';
// The server looks up a committed operation before evaluating these business rules.
// A transport status alone, or a reused identifier, cannot settle an earlier attempt.
const rejectionCodes = new Set([
  'MANUAL_SLOT_UNAVAILABLE', 'MANUAL_REVIEW_CHANGED', 'MANUAL_INELIGIBLE',
  'BOOKING_ADVANCE_REQUIRED', 'BOOKING_HORIZON_EXCEEDED', 'BOOKING_CLASSIFICATION_REQUIRED',
  'BOOKING_DECLARATION_WITHDRAWN', 'BOOKING_ADMIN_REVIEW_REQUIRED', 'BOOKING_POLICY_TRANSITIONING',
]);
function rejectedByDomain(error: unknown): boolean {
  return error instanceof ApiError && (
    (error.status === 409 && rejectionCodes.has(error.code ?? '')) ||
    (error.status === 402 && error.code === 'PAYMENT_REQUIRED') ||
    (error.status === 428 && error.code === 'CONSENT_REQUIRED')
  );
}
function explain(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 402) return 'Revisa la suscripción o los cupos disponibles de tu prueba.';
    if (error.status === 428) return 'Revisa los permisos de tu cuenta antes de continuar.';
    if (error.code === 'MANUAL_INELIGIBLE') return 'Este negocio requiere que el cliente reserve directamente.';
    if (error.status === 409) return 'El horario o las condiciones cambiaron. Consulta de nuevo y revisa la selección.';
  }
  return 'No pudimos consultar los horarios. Vuelve a intentarlo.';
}

export function useManualAppointment(input: Input) {
  const { businessId, uid } = input;
  const path = '/api/businesses/' + encodeURIComponent(businessId) + '/manual-appointments';
  const key = 'agendia:manual:v1:' + JSON.stringify([businessId, uid]);
  const context = useRef(input); context.current = input;
  const [view, render] = useState<State>({ ...empty, phase: 'checking' });
  const state = useRef(view);
  const active = useRef(true);
  const request = useRef<AbortController | null>(null);
  const unresolvedWrites = useRef(new Map<AbortController, string>());
  const rejected = useRef<{ command: ManualCommand; message: string } | null>(null);
  function current() { return active.current && context.current.current(); }
  function publish(value: State) {
    if (!current()) return;
    state.current = value; render(value);
  }
  function cancelRead() {
    request.current?.abort();
    request.current = null;
  }
  function block(message: string) { publish({ ...empty, phase: 'blocked', error: message }); }
  function reopen(command: ManualCommand, error: string) {
    try {
      if (sessionStorage.getItem(key) !== JSON.stringify(command)) throw new Error();
      sessionStorage.removeItem(key);
      rejected.current = null;
      const { serviceId, resourceId, dateKey } = command;
      publish({ ...empty, selection: { serviceId, resourceId, dateKey }, error });
    } catch { block(unavailable); }
  }
  function saved(raw: unknown, command: ManualCommand) {
    const receipt = manualReceiptSchema.parse(raw);
    if (receipt.businessId !== businessId || (Object.keys(command) as (keyof ManualCommand)[]).some(k => receipt[k] !== command[k])) throw new Error();
    if (sessionStorage.getItem(key) !== JSON.stringify(command)) throw new Error();
    rejected.current = null;
    publish({ ...empty, phase: 'saved', receipt, command });
  }
  async function run(kind: 'preview' | 'receipt' | 'post', command?: ManualCommand, retry = false) {
    if (!current() || request.current || (kind !== 'receipt' && !context.current.permitted)) return;
    const selection = state.current.selection;
    const controller = request.current = new AbortController();
    const owns = () => current() && request.current === controller && !controller.signal.aborted;
    const post = kind === 'post';
    if (post) rejected.current = null;
    // A missing receipt cannot settle a write that was still in flight when the read began.
    const verifiedRejection = kind === 'receipt' && command && rejected.current?.command === command
      && ![...unresolvedWrites.current.values()].includes(command.requestId) ? rejected.current.message : null;
    publish({ ...empty, selection, phase: post ? 'writing' : command ? 'checking' : 'loading', command: command ?? null });
    const timeout = setTimeout(() => {
      if (!owns()) return;
      request.current = null;
      if (!post) controller.abort();
      if (post && command) {
        unresolvedWrites.current.set(controller, command.requestId);
        void run('receipt', command);
      } else if (command) publish({ ...empty, phase: 'unknown', command, error: notVerified });
      else publish({ ...empty, selection, error: explain(null) });
    }, post ? 20000 : 10000);
    try {
      const query = command ? { requestId: command.requestId } : selection;
      const raw = await apiFetch<unknown>(post ? path : path + '?' + new URLSearchParams(query), {
        ...(post ? { method: 'POST', body: JSON.stringify(command) } : {}), signal: controller.signal,
      }, uid, owns, status => {
        if (owns() && (status === 401 || status === 403)) { cancelRead(); block(forbidden); }
      });
      if (!owns()) return;
      if (!command) {
        const preview = manualPreviewSchema.parse(raw);
        const clock = createBookingClock(preview.serverNow);
        if (!clock || preview.serviceId !== selection.serviceId || preview.resourceId !== selection.resourceId || preview.dateKey !== selection.dateKey
          || new Set(preview.slots).size !== preview.slots.length) throw new Error();
        publish({ ...empty, selection, preview, clock });
      } else if (post) {
        saved(manualResultSchema.parse(raw).receipt, command);
      } else {
        if (!raw || typeof raw !== 'object' || !('receipt' in raw) || Object.keys(raw).length !== 1) throw new Error();
        if (raw.receipt !== null) saved(raw.receipt, command);
        else if (verifiedRejection) reopen(command, verifiedRejection);
        else publish({ ...empty, phase: 'unknown', command, retryable: true,
          error: 'Todavía no aparece el comprobante. Puedes volver a consultar o reintentar solo la misma solicitud.' });
      }
    } catch (cause) {
      if (!owns()) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) { block(forbidden); return; }
      if (!command) { publish({ ...empty, selection, error: explain(cause) }); return; }
      if (!post) { publish({ ...empty, phase: 'unknown', command, error: notVerified }); return; }
      if (rejectedByDomain(cause) || (!retry && cause instanceof ApiError && cause.status === 400)) {
        if (!retry) { reopen(command, explain(cause)); return; }
        // A late original write can still have won. Verify its receipt after the rejection.
        rejected.current = { command, message: explain(cause) };
      }
      request.current = null;
      void run('receipt', command);
    } finally {
      clearTimeout(timeout);
      unresolvedWrites.current.delete(controller);
      if (request.current === controller) request.current = null;
    }
  }

  useEffect(() => {
    active.current = true;
    try {
      const raw = sessionStorage.getItem(key);
      if (raw === null) publish(empty);
      else void run('receipt', manualCommandSchema.parse(JSON.parse(raw)));
    } catch { block(unavailable); }
    return () => { active.current = false; cancelRead(); };
  }, [key]);

  const validView = () => current() && view === state.current;
  function select(change: Partial<ManualSelection>) {
    if (!validView() || !['editing', 'loading'].includes(view.phase)) return;
    cancelRead();
    publish({ ...empty, selection: { ...view.selection, ...change, ...(change.serviceId !== undefined ? { resourceId: '' } : {}) } });
  }
  function preview() {
    if (!validView() || view.phase !== 'editing' || !manualSelectionSchema.safeParse(view.selection).success) return;
    void run('preview');
  }
  function choose(startTimeStr: string) {
    if (!validView() || view.phase !== 'editing' || (startTimeStr && !view.preview?.slots.includes(startTimeStr))) return;
    publish({ ...view, startTimeStr });
  }
  function review() {
    if (!validView() || !context.current.permitted || !view.preview?.slots.includes(view.startTimeStr)) return;
    const time = bookingNow(view.clock);
    if (time === null || time >= toColombiaTimestamp(view.selection.dateKey, view.startTimeStr)) {
      publish({ ...empty, selection: view.selection, error: 'La hora elegida ya pasó. Consulta los horarios de nuevo.' }); return;
    }
    if (view.phase === 'editing') { publish({ ...view, phase: 'review' }); return; }
    if (view.phase !== 'review') return;
    const command = manualCommandSchema.parse({ ...view.selection, requestId: crypto.randomUUID(),
      startTimeStr: view.startTimeStr, reviewKey: view.preview.reviewKey, reviewed: true });
    try {
      if (sessionStorage.getItem(key) !== null) throw new Error();
      sessionStorage.setItem(key, JSON.stringify(command));
    } catch { block(unavailable); return; }
    void run('post', command);
  }
  function retry() {
    if (!validView() || !view.command || !view.retryable || view.phase !== 'unknown') return;
    try { if (sessionStorage.getItem(key) !== JSON.stringify(view.command)) throw new Error(); }
    catch { block(unavailable); return; }
    void run('post', view.command, true);
  }
  function reset() {
    if (!validView() || !['editing', 'loading', 'review', 'saved'].includes(view.phase)) return;
    if (view.phase === 'saved') {
      try {
        if (!view.command || sessionStorage.getItem(key) !== JSON.stringify(view.command)) throw new Error();
        sessionStorage.removeItem(key);
      } catch { block(unavailable); return; }
    }
    cancelRead(); publish(empty);
  }
  return { ...view, select, previewSlots: preview, choose, review, retry, reset,
    back: () => { if (validView() && view.phase === 'review') publish({ ...view, phase: 'editing' }); },
    check: () => { if (validView() && view.phase === 'unknown' && view.command) void run('receipt', view.command); },
  };
}
