"use client";

import { useEffect, useRef, useState } from 'react';
import { ownerCancelCommandSchema, ownerCancelReceiptSchema, type OwnerCancelCommand } from '@/lib/appointment-cancellation';
import { ownerApiFetch, type OwnerRequestScope } from '@/lib/client/owner-request-scope';
import { ApiError } from '@/lib/client/api';
import type { Appointment } from '@/types/firestore';
import { buttonClass, fieldClass } from './app-shell';

type Pending = Pick<OwnerCancelCommand, 'appointmentId' | 'requestId'>;
const pendingSchema = ownerCancelCommandSchema.pick({ appointmentId: true, requestId: true });
export function cancellationSource(row: Appointment) {
  return { appointmentId: row.id, expectedStartAt: row.startAt, expectedAttendanceRevision: row.attendance?.revision ?? 0, expectedRescheduleRevision: row.rescheduleRevision ?? 0 };
}
export function matchesCancellation(row: Appointment | undefined, command: ReturnType<typeof cancellationSource>) {
  return row?.type === 'appointment' && row.status === 'confirmed' && row.id === command.appointmentId && row.startAt === command.expectedStartAt
    && (row.attendance?.revision ?? 0) === command.expectedAttendanceRevision && (row.rescheduleRevision ?? 0) === command.expectedRescheduleRevision;
}

export function OwnerCancellationReview({ source, disabled, onConfirm, onClose }: {
  source: Appointment; disabled: boolean; onConfirm: (command: OwnerCancelCommand) => void; onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => { select.current?.focus(); }, []);
  function confirm() {
    if (disabled || !reason) return;
    const result = ownerCancelCommandSchema.safeParse({ ...cancellationSource(source), requestId: crypto.randomUUID(), reviewed: true, reason });
    if (result.success) onConfirm(result.data);
  }
  return <section aria-labelledby="cancel-review-title" className="space-y-3 rounded-xl border border-sarin-line bg-sarin-paper p-4">
    <h2 id="cancel-review-title" className="font-semibold text-sarin-ink">Revisar cancelación</h2>
    <p className="break-words text-sm tabular-nums">{source.serviceName} · {source.dateKey} · {source.startTimeStr}–{source.endTimeStr} (Colombia)</p>
    <p className="text-sm text-sarin-muted">Al confirmar cancelarás la cita y liberarás el horario. El motivo queda en la constancia privada del negocio.</p>
    <label className="block space-y-1 text-sm">Motivo de la cancelación
      <select ref={select} aria-label="Motivo de la cancelación" className={fieldClass} value={reason} disabled={disabled} onChange={event => setReason(event.target.value)}>
        <option value="">Elige un motivo</option>
        <option value="client_requested">Lo pidió el cliente</option>
        <option value="business_unavailable">El negocio no puede atender</option>
        <option value="booking_error">Error en la reserva</option>
      </select>
    </label>
    <div className="flex flex-wrap gap-3">
      <button type="button" disabled={disabled || !reason} className={buttonClass} onClick={confirm}>Confirmar cancelación</button>
      <button type="button" disabled={disabled} className="min-h-11 rounded-xl border border-sarin-line px-4 text-sm" onClick={onClose}>Conservar cita</button>
    </div>
  </section>;
}

// Only the lookup tuple survives a reload in this tab. The reason and appointment data stay out of storage.
export function useOwnerCancellation(scope: OwnerRequestScope, onSettled: (id: string) => void) {
  const key = 'agendia:cancel:v1:' + JSON.stringify([scope.businessId, scope.ownerUid]);
  const current = useRef<Pending | null>(null);
  const sent = useRef<OwnerCancelCommand | null>(null);
  const settled = useRef(onSettled); settled.current = onSettled;
  const probe = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  function settle(operation: Pending, success: boolean) {
    if (!scope.isCurrent() || current.current !== operation) return;
    try {
      const raw = sessionStorage.getItem(key);
      if (raw && JSON.parse(raw).requestId === operation.requestId) sessionStorage.removeItem(key);
    } catch { /* A later read can verify the receipt again. */ }
    current.current = null; sent.current = null; setPending(null);
    setMessage(success ? 'Cancelación confirmada. La agenda se actualizará.' : 'La cita cambió. Revisa la agenda antes de volver a cancelar.');
    settled.current(operation.appointmentId);
  }
  function accepted(operation: Pending, value: unknown) {
    const result = ownerCancelReceiptSchema.safeParse(value);
    if (!result.success) return false;
    const receipt = result.data, command = sent.current;
    return receipt.businessId === scope.businessId && receipt.appointmentId === operation.appointmentId && receipt.requestId === operation.requestId
      && (!command || (receipt.reason === command.reason && receipt.expectedStartAt === command.expectedStartAt
        && receipt.expectedRescheduleRevision === command.expectedRescheduleRevision && receipt.expectedAttendanceRevision === command.expectedAttendanceRevision));
  }
  async function check() {
    const operation = current.current;
    if (!operation || !scope.canRead() || probe.current) return;
    const controller = probe.current = new AbortController();
    setChecking(true);
    const owns = () => scope.canRead() && probe.current === controller && current.current === operation;
    const timeout = setTimeout(() => {
      if (probe.current === controller) { controller.abort(); probe.current = null; setChecking(false); }
    }, 10000);
    try {
      const path = '/api/businesses/' + encodeURIComponent(scope.businessId) + '/appointments/' + encodeURIComponent(operation.appointmentId)
        + '/cancellation?requestId=' + encodeURIComponent(operation.requestId);
      const response = await ownerApiFetch<{ receipt: unknown }>(scope, 'read', path, { signal: controller.signal }, owns);
      if (owns() && accepted(operation, response?.receipt)) settle(operation, true);
    } catch { /* Absence, expired access and transport errors are not proof of a rejected command. */ }
    finally {
      clearTimeout(timeout);
      if (probe.current === controller) { probe.current = null; setChecking(false); }
    }
  }
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        const operation = pendingSchema.parse(JSON.parse(raw));
        current.current = operation; setPending(operation); void check();
      }
    } catch { /* The write path below refuses to overwrite unavailable or corrupt storage. */ }
    return () => { probe.current?.abort(); probe.current = null; };
  }, [key]);
  async function submit(command: OwnerCancelCommand, signal: AbortSignal, owns: () => boolean) {
    if (!scope.canStartAction() || current.current || !owns()) return;
    const operation = { appointmentId: command.appointmentId, requestId: command.requestId };
    try {
      if (sessionStorage.getItem(key)) throw new Error();
      sessionStorage.setItem(key, JSON.stringify(operation));
    } catch {
      setMessage('No se pudo guardar la referencia en esta pestaña. La cancelación no se envió.'); return;
    }
    current.current = operation; sent.current = command; setPending(operation); setMessage('');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A slow write can still commit. Stop waiting, never abort or resubmit it on timeout.
      const request = ownerApiFetch<{ appointment: Appointment; receipt: unknown }>(scope, 'write',
        '/api/businesses/' + encodeURIComponent(scope.businessId) + '/appointments',
        { method: 'PATCH', body: JSON.stringify(command), signal }, owns);
      const response = await Promise.race([request, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 20000); })]);
      if (!owns() || current.current !== operation) return;
      if (response?.appointment?.id === operation.appointmentId && response.appointment.tenantId === scope.businessId
        && response.appointment.status === 'cancelled_by_owner' && accepted(operation, response.receipt)) {
        settle(operation, true); return;
      }
    } catch (cause) {
      if (!owns() || current.current !== operation) return;
      if (cause instanceof ApiError && cause.status === 409 && ['CANCEL_SOURCE_CHANGED', 'CANCEL_REVIEW_REQUIRED'].includes(cause.code ?? '')) {
        settle(operation, false); return;
      }
    } finally { if (timer !== undefined) clearTimeout(timer); }
    void check();
  }
  const feedback = pending ? <div role="status" className="space-y-2 rounded-xl bg-sarin-soft p-4 text-sm">
    <p>La cancelación está pendiente de verificación. Antes de cancelar otra cita debemos comprobar la constancia.</p>
    <button type="button" className="min-h-11 text-sarin-blue underline" disabled={checking} onClick={() => void check()}>{checking ? 'Consultando constancia…' : 'Comprobar cancelación'}</button>
  </div> : message ? <p role="status" className="text-sm text-sarin-ink">{message}</p> : null;
  return { feedback, pending, isBlocked: (id?: string) => current.current !== null && (id === undefined || current.current.appointmentId === id), submit, clearMessage: () => setMessage('') };
}
