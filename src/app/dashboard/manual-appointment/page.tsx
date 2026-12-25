"use client";

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AuthGate, useAuth } from '@/components/auth-provider';
import { AppShell, Notice, buttonClass, fieldClass } from '@/components/app-shell';
import { useAccountConsent } from '@/components/consent-panel';
import { useBusiness } from '@/hooks/useBusiness';
import { useManualAppointment } from '@/hooks/use-manual-appointment';
import type { Business } from '@/types/firestore';

const secondary = 'min-h-11 rounded-[10px] border border-sarin-line px-4 py-2 text-sm font-medium text-sarin-blue focus-visible:outline-2 focus-visible:outline-sarin-blue disabled:opacity-50';
const money = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const day = (dateKey: string) => new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'long' }).format(Date.parse(dateKey + 'T12:00:00-05:00'));

function ManualWorkspace({ business, uid, epoch }: { business: Business; uid: string; epoch: number }) {
  const { isCurrentSession } = useAuth();
  const consent = useAccountConsent();
  const permitted = !!consent.active && business.sarinConfig.onboardingCompleted && !business.sarinConfig.intakeFields.some(field => field.required);
  const controller = useManualAppointment({ uid, businessId: business.id, current: () => isCurrentSession(uid, epoch), permitted });
  const { phase, preview, startTimeStr, selection, receipt, command } = controller;
  const service = business.services.find(item => item.id === selection.serviceId);
  const resources = business.resources.filter(resource => resource.active && service?.resourceIds.includes(resource.id));
  const selected = resources.some(item => item.id === selection.resourceId);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (phase === 'review' || phase === 'saved' || phase === 'unknown') title.current?.focus(); }, [phase]);
  return <section className="mx-auto max-w-2xl space-y-6 text-sarin-ink">
    <Link href="/dashboard" className="inline-flex min-h-11 items-center text-sm font-semibold text-sarin-blue underline">Volver a la agenda</Link>
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold">Nueva cita presencial</h1>
      <p className="break-words text-sm text-sarin-muted">{business.name} · Horarios de Colombia</p>
      <p className="text-sm leading-6">Registra un servicio sin ficha de cliente. La cita ocupará el horario en la agenda. No se pedirán datos personales ni se enviarán recordatorios.</p>
    </div>
    {controller.error && <Notice error>{controller.error}</Notice>}
    {phase !== 'blocked' && <div className="space-y-4 rounded-2xl border border-sarin-line bg-sarin-paper p-4 sm:p-6">
      {phase === 'checking' && <p role="status">Comprobando si ya se registró la cita…</p>}
      {phase === 'writing' && <p role="status">Registrando la cita…</p>}
      {phase === 'saved' && receipt && <>
        <h2 ref={title} tabIndex={-1} className="text-lg font-semibold">Cita registrada</h2>
        <p className="tabular-nums">{day(receipt.dateKey)} · {receipt.startTimeStr} (Colombia)</p>
        <p className="text-sm text-sarin-muted">Referencia de la cita · <span className="break-all">{receipt.appointmentId}</span></p>
        <p className="text-sm">El comprobante acredita el registro inicial. Consulta la agenda para ver cambios posteriores.</p>
        <button type="button" className={secondary} onClick={controller.reset}>Crear otra cita</button>
      </>}
      {phase === 'unknown' && command && <>
        <h2 ref={title} tabIndex={-1} className="text-lg font-semibold">Registro pendiente de comprobar</h2>
        <p className="tabular-nums">{day(command.dateKey)} · {command.startTimeStr} (Colombia)</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={buttonClass} onClick={controller.check}>Consultar comprobante</button>
          {controller.retryable && permitted && <button type="button" className={secondary} onClick={controller.retry}>Reintentar misma solicitud</button>}
        </div>
      </>}
      {['editing', 'review', 'loading'].includes(phase) && !permitted && <p className="text-sm">Revisa los permisos de tu cuenta y la configuración del negocio. Si el servicio requiere información del cliente, pídele que reserve desde tu enlace.</p>}
      {(phase === 'editing' || phase === 'loading') && permitted && <>
        <h2 className="text-lg font-semibold">Elige el servicio y la fecha</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="min-w-0 space-y-2 text-sm font-medium">Servicio
            <select className={fieldClass} aria-label="Servicio" value={selection.serviceId} onChange={event => controller.select({ serviceId: event.target.value })}>
              <option value="">Elige un servicio</option>
              {business.services.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 space-y-2 text-sm font-medium">Profesional o estación
            <select className={fieldClass} aria-label="Profesional o estación" value={selected ? selection.resourceId : ''} disabled={!service}
              onChange={event => controller.select({ resourceId: event.target.value })}>
              <option value="">Elige una opción</option>
              {resources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 space-y-2 text-sm font-medium">Fecha de la cita
            <input type="date" aria-label="Fecha de la cita" className={fieldClass} value={selection.dateKey} onChange={event => controller.select({ dateKey: event.target.value })} />
          </label>
          <button type="button" disabled={!selected || !selection.dateKey || phase === 'loading'} className={buttonClass + ' self-end'} onClick={controller.previewSlots}>Consultar horarios</button>
        </div>
        {service && !resources.length && <p className="text-sm">No hay profesionales ni estaciones activos para este servicio.</p>}
        {phase === 'loading' && <p role="status">Buscando horarios disponibles…</p>}
        {preview && !preview.slots.length && <p role="status">No hay horarios disponibles. Elige otra fecha o profesional.</p>}
        {preview && selected && preview.slots.length > 0 && <div className="grid gap-4 sm:grid-cols-2">
          <label className="min-w-0 space-y-2 text-sm font-medium">Hora de inicio
            <select className={fieldClass + ' tabular-nums'} aria-label="Hora de inicio" value={startTimeStr} onChange={event => controller.choose(event.target.value)}>
              <option value="">Elige una hora</option>
              {preview.slots.map(slot => <option key={slot} value={slot}>{slot}</option>)}
            </select>
          </label>
          <button type="button" className={buttonClass + ' self-end'} disabled={!startTimeStr} onClick={controller.review}>Revisar cita</button>
        </div>}
      </>}
      {phase === 'review' && preview && permitted && <>
        <h2 ref={title} tabIndex={-1} className="text-lg font-semibold">Revisa la cita presencial</h2>
        <div className="space-y-2 rounded-xl bg-sarin-canvas p-4 tabular-nums">
          <p className="break-words font-semibold">{preview.serviceName} · {money.format(preview.priceCOP)} COP</p>
          <p className="break-words">{preview.resourceName}</p>
          <p>{day(preview.dateKey)} · {startTimeStr} (Colombia)</p>
          <p className="text-sm">{preview.durationMinutes} min de servicio y {preview.bufferMinutes} min de preparación</p>
        </div>
        <p className="text-sm text-sarin-muted">Al confirmar registrarás una cita sin datos de cliente. El precio es informativo. No se realizará ningún cobro.</p>
        {business.subscription.paidTrial && <p className="text-sm">Durante la prueba, esta cita utiliza un cupo.</p>}
        <div className="flex flex-wrap gap-3">
          <button type="button" className={buttonClass} disabled={!selected} onClick={controller.review}>Confirmar cita presencial</button>
          <button type="button" className={secondary} onClick={controller.back}>Cambiar selección</button>
        </div>
      </>}
      {['editing', 'review', 'loading'].includes(phase) && (selection.serviceId || selection.dateKey) && <button type="button" className={secondary} onClick={controller.reset}>Descartar selección</button>}
    </div>}
  </section>;
}

function ManualAppointment() {
  const { user, authEpoch } = useAuth();
  const identity = JSON.stringify([user?.uid, authEpoch]);
  const [denied, setDenied] = useState<string | null>(null);
  const { business, loading, error } = useBusiness({ onAccessDenied: () => setDenied(identity) });
  if (loading && !business) return <Notice>Verificando acceso…</Notice>;
  if (!user || !business || error || denied === identity || business.ownerUid !== user.uid) return <Notice error>Solo el propietario actual puede registrar citas presenciales.</Notice>;
  return <ManualWorkspace key={JSON.stringify([identity, business.id])} business={business} uid={user.uid} epoch={authEpoch} />;
}

export default function ManualAppointmentPage() {
  return <AuthGate><AppShell businessNavigationPath="/dashboard"><ManualAppointment /></AppShell></AuthGate>;
}
