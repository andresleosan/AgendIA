"use client";

import { useEffect, useRef, useState } from 'react';
import { assertVisitTransition, readAppointmentVisit, type VisitCommand } from '@/lib/appointment-visit';
import { ApiError } from '@/lib/client/api';
import { ownerApiFetch, type OwnerRequestScope } from '@/lib/client/owner-request-scope';
import type { Appointment } from '@/types/firestore';

type Props = {
  appointment: Appointment; scope: OwnerRequestScope; disabled: boolean;
  acquire: () => (() => void) | null; onSaved: (saved: Appointment) => void;
};
type Phase = 'idle' | 'review' | 'sending' | 'unknown' | 'changed' | 'denied';
const button = 'min-h-11 rounded-xl border border-sarin-line px-4 py-2 text-sm font-medium text-sarin-blue outline-none focus-visible:ring-2 focus-visible:ring-sarin-blue disabled:opacity-50';

function commandFor(appointment: Appointment): VisitCommand | null {
  try {
    const visit = readAppointmentVisit(appointment);
    if (visit?.state === 'arrived') return null;
    const command: VisitCommand = {
      state: visit ? 'arrived' : 'confirmed', expectedRevision: visit?.revision ?? 0,
      expectedStartAt: appointment.startAt, expectedRescheduleRevision: appointment.rescheduleRevision ?? 0,
    };
    return assertVisitTransition(appointment, command, Date.now()) === 'apply' ? command : null;
  } catch { return null; }
}

// A reply is authoritative for the visit only. Preserve independently updated private fields.
function verified(source: Appointment, reply: Appointment, command: VisitCommand) {
  if (reply.id !== source.id || reply.tenantId !== source.tenantId || reply.dateKey !== source.dateKey
    || reply.endAt !== source.endAt || reply.reservedUntilAt !== source.reservedUntilAt
    || reply.resourceId !== source.resourceId || reply.client?.uid !== source.client?.uid
    || assertVisitTransition(reply, command, Date.now()) !== 'replay') throw new Error();
  const visit = readAppointmentVisit(reply);
  if (!visit || assertVisitTransition(source, command, visit.recordedAt) !== 'apply') throw new Error();
  return { ...source, visit };
}

function Visit({ appointment, scope, disabled, acquire, onSaved }: Props) {
  const [phase, render] = useState<Phase>('idle');
  const current = useRef<Phase>('idle');
  const generation = useRef(0);
  const token = generation.current;
  const latest = useRef({ appointment, disabled, acquire, onSaved });
  latest.current = { appointment, disabled, acquire, onSaved };
  const live = useRef(true);
  const operation = useRef<(() => void) | null>(null);
  const review = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const focus = useRef(false);
  const revision = appointment.visit?.revision;
  const command = commandFor(appointment);
  const available = !!command && !disabled && scope.canStartAction();
  const arrival = revision === 1;
  const phaseFor = (next: Phase) => {
    generation.current++;
    current.current = next;
    focus.current = true;
    render(next);
  };
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; operation.current?.(); };
  }, []);
  useEffect(() => {
    operation.current?.();
    if (current.current !== 'idle') phaseFor('idle');
  }, [revision]);
  useEffect(() => {
    if (current.current === 'changed' || current.current === 'denied') {
      current.current = 'idle'; render('idle');
    }
  }, [appointment]);
  useEffect(() => {
    if (!focus.current || phase === 'sending') return;
    focus.current = false;
    (phase === 'review' ? review : status).current?.focus();
  }, [phase]);
  function active() {
    return live.current && scope.isCurrent() && scope.canStartAction() && !latest.current.disabled
      && token === generation.current && current.current === phase && latest.current.appointment.visit?.revision === revision;
  }
  async function submit() {
    if (!active() || !command || operation.current || (phase !== 'review' && phase !== 'unknown')) return;
    if (!commandFor(latest.current.appointment)) { phaseFor('changed'); return; }
    const release = latest.current.acquire();
    if (!release) return;
    phaseFor('sending');
    const controller = new AbortController();
    const path = '/api/businesses/' + encodeURIComponent(scope.businessId) + '/appointments/' + encodeURIComponent(appointment.id) + '/visit';
    const owns = () => live.current && scope.isCurrent() && !controller.signal.aborted && latest.current.appointment.visit?.revision === revision;
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      if (operation.current !== finish) return;
      operation.current = null; clearTimeout(timer); controller.abort(); release();
    };
    operation.current = finish;
    timer = setTimeout(() => {
      if (owns()) phaseFor('unknown');
      finish();
    }, 20000);
    try {
      const result = await ownerApiFetch<{ appointment: Appointment }>(scope, 'write', path, {
        method: 'PATCH', body: JSON.stringify(command), signal: controller.signal,
      }, owns);
      if (!owns()) return;
      if (!scope.canRead()) { phaseFor('denied'); return; }
      const saved = verified(latest.current.appointment, result.appointment, command);
      phaseFor('idle'); latest.current.onSaved(saved);
    } catch (error) {
      if (owns()) phaseFor(error instanceof ApiError && [401, 403, 428].includes(error.status) ? 'denied'
        : error instanceof ApiError && error.status < 500 ? 'changed' : 'unknown');
    } finally { finish(); }
  }
  let visit;
  try { visit = readAppointmentVisit(appointment); }
  catch { return <p role="status" className="text-sm text-amber-800">No pudimos verificar la visita. Actualiza la agenda.</p>; }
  if (!visit && !command && phase === 'idle') return null;
  return <section aria-label="Visita del cliente" aria-busy={phase === 'sending'} className="space-y-3 border-t border-sarin-line pt-3">
    <p ref={status} role="status" tabIndex={-1} className="rounded-lg font-medium outline-none focus-visible:ring-2 focus-visible:ring-sarin-blue">
      {visit?.state === 'arrived' ? 'El cliente llegó' : visit ? 'El cliente confirmó' : 'Sin confirmación del cliente'}
      {visit && <span className="text-xs font-normal tabular-nums text-sarin-muted"> · {new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium', timeStyle: 'short' }).format(visit.recordedAt)}</span>}
    </p>
    {phase === 'idle' && command && <button type="button" className={button} disabled={!available}
      onClick={() => { if (active() && commandFor(latest.current.appointment)) phaseFor('review'); }}>
      {arrival ? 'Registrar llegada' : 'Registrar confirmación del cliente'}
    </button>}
    {phase === 'idle' && !command && arrival && appointment.status === 'confirmed' && Date.now() < appointment.reservedUntilAt &&
      <p className="text-xs text-sarin-muted">Puedes registrar la llegada el día de la cita, en horario de Colombia.</p>}
    {phase === 'review' && command && <div ref={review} tabIndex={-1} className="space-y-3 rounded-xl bg-sarin-soft p-3 outline-none focus-visible:ring-2 focus-visible:ring-sarin-blue">
      <p className="font-medium">{arrival ? '¿El cliente ya llegó?' : '¿El cliente confirmó que asistirá?'}</p>
      <p className="break-words tabular-nums">{appointment.serviceName || 'Servicio sin registrar'} · {appointment.dateKey} · {appointment.startTimeStr} (Colombia)</p>
      <p className="text-sm">{arrival ? 'Después de registrar la llegada no podrás cambiar el horario ni marcar una ausencia.' : 'Este registro es interno. No se enviarán mensajes al cliente.'}</p>
      <div className="flex flex-wrap gap-3">
        <button type="button" className={button} disabled={!available} onClick={() => void submit()}>{arrival ? 'Confirmar llegada' : 'Guardar confirmación'}</button>
        <button type="button" className={button} onClick={() => { if (live.current && token === generation.current && current.current === 'review') phaseFor('idle'); }}>Volver a la cita</button>
      </div>
    </div>}
    {phase === 'sending' && <p role="status">Guardando la visita…</p>}
    {(phase === 'changed' || (phase === 'review' && !command)) && <p role="alert">El horario o el estado de la cita cambió. Actualiza la agenda.</p>}
    {phase === 'denied' && <p role="alert">Revisa los permisos de tu cuenta antes de continuar.</p>}
    {phase === 'unknown' && <>
      <p role="alert">No pudimos comprobar el registro. Actualiza la agenda{command ? ' o reintenta la misma operación' : ''}.</p>
      {command && <button type="button" className={button} disabled={!available} onClick={() => void submit()}>Reintentar registro</button>}
    </>}
  </section>;
}

export function AppointmentVisitControls(props: Props) {
  const { appointment: row, scope } = props;
  if (row.type !== 'appointment' || row.tenantId !== scope.businessId || !row.id || !scope.isCurrent()) return null;
  const key = JSON.stringify([scope.ownerUid, scope.authEpoch, scope.businessId, row.id, row.dateKey, row.resourceId,
    row.startAt, row.endAt, row.reservedUntilAt, row.rescheduleRevision, row.status, row.attendance?.revision, row.client?.uid]);
  return <Visit key={key} {...props} />;
}
