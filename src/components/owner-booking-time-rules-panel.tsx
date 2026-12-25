"use client";

import { useEffect, useRef } from 'react';
import { buttonClass, fieldClass } from '@/components/app-shell';
import type { BookingTimeRulesController } from '@/hooks/useBookingTimeRules';
import {
  BOOKING_MIN_ADVANCE_MINUTES, BOOKING_MAX_HORIZON_DAYS,
  BOOKING_RESCHEDULE_CUTOFF_MINUTES, BOOKING_CANCEL_CUTOFF_MINUTES,
  type BookingTimeRules,
} from '@/lib/booking-time-rules';

const groups = [
  { title: 'Cuándo pueden reservar', fields: [
    { key: 'minAdvanceMinutes', label: 'Antelación mínima', options: BOOKING_MIN_ADVANCE_MINUTES },
    { key: 'maxHorizonDays', label: 'Cuántos días pueden reservar por adelantado', options: BOOKING_MAX_HORIZON_DAYS },
  ] },
  { title: 'Hasta cuándo pueden gestionar', fields: [
    { key: 'rescheduleCutoffMinutes', label: 'Tiempo mínimo para cambiar la cita', options: BOOKING_RESCHEDULE_CUTOFF_MINUTES },
    { key: 'cancelCutoffMinutes', label: 'Tiempo mínimo para cancelar la cita', options: BOOKING_CANCEL_CUTOFF_MINUTES },
  ] },
] as const;

function duration(field: keyof BookingTimeRules, amount: number) {
  if (field === 'maxHorizonDays') return amount + ' días';
  if (!amount) return field === 'minAdvanceMinutes' ? 'Sin antelación mínima' : 'Hasta antes del inicio';
  if (amount < 60) return amount + ' minutos';
  if (amount >= 1440) return amount === 1440 ? '1 día' : amount / 1440 + ' días';
  return amount === 60 ? '1 hora' : amount / 60 + ' horas';
}

const secondary = 'min-h-11 py-2 text-sm font-semibold text-sarin-blue underline';
export function OwnerBookingTimeRulesPanel({ controller }: { controller: BookingTimeRulesController }) {
  const { value, draft, canEdit, pending, saving, loading, error, message, dirty, reviewing } = controller;
  const title = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const review = reviewing && canEdit;
  useEffect(() => { title.current?.focus(); }, [review]);
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);
  return <section className="max-w-3xl min-w-0 space-y-6">
    <header className="space-y-2">
      <p className="text-sm text-sarin-muted">Mi negocio · Horarios</p>
      <h1 ref={title} tabIndex={-1} className="text-3xl font-bold">{review ? 'Revisa los cambios' : 'Plazos de reserva'}</h1>
      <p className="text-sm text-sarin-muted">Los plazos se cuentan desde la hora de inicio de la cita, en horario de Colombia.</p>
    </header>
    {loading && <p role="status">{pending ? 'Consultando el recibo…' : 'Consultando los plazos…'}</p>}
    {error && <p role="alert" tabIndex={-1} ref={alert}>{error}</p>}
    {message && <p role="status">{message}</p>}
    {pending && <div className="flex flex-wrap gap-4">
      <button type="button" className={buttonClass} disabled={loading} onClick={controller.inspectPending}>Consultar recibo</button>
      {!saving && <button type="button" className={secondary} disabled={loading} onClick={controller.retryPending}>Reintentar el mismo cambio</button>}
    </div>}
    {!loading && !pending && !value && <button type="button" className={buttonClass} onClick={controller.refresh}>Actualizar plazos</button>}
    {value && draft && <>
      <div className="space-y-1 text-sm">
        {value.operation && <p role="status" className="font-semibold">Guardado confirmado en la versión {value.operation.appliedRevision}.</p>}
        <p className="text-sarin-muted">Versión vigente {value.policy.revision}{value.policy.revision === 0 ? ' · Plazos predeterminados' : ''}</p>
        {!canEdit && !pending && <p role="status">Solo lectura. {value.writesEnabled ? 'Comprueba los permisos y la configuración del negocio.' : 'La edición de plazos está desactivada.'}</p>}
      </div>
      {groups.map(group => <fieldset key={group.title} className="min-w-0 space-y-3">
        <legend className="text-lg font-semibold">{group.title}</legend>
        {group.fields.map(({ key, label, options }) => review
          ? <div key={key} className="space-y-1 rounded-xl border border-sarin-line p-3 text-sm">
            <p className="font-medium">{label}</p>
            <p className="text-sarin-muted">Antes · {duration(key, value.policy.rules[key])}</p>
            <p>Después · {duration(key, draft[key])}</p>
          </div>
          : <label key={key} className="block min-w-0 space-y-1 text-sm font-medium">
            <span>{label}</span>
            <select className={fieldClass} disabled={!canEdit} value={canEdit || pending ? draft[key] : value.policy.rules[key]}
              onChange={event => controller.change(key, Number(event.target.value))}>
              {options.map(amount => <option key={amount} value={amount}>{duration(key, amount)}</option>)}
            </select>
          </label>)}
      </fieldset>)}
      {Math.max(draft.cancelCutoffMinutes, draft.rescheduleCutoffMinutes) > draft.minAdvanceMinutes &&
        <p role="status" className="rounded-xl bg-sarin-soft p-3 text-sm">En citas con poca antelación, el plazo para cambiar o cancelar podría haber vencido al reservar.</p>}
      <details className="text-sm">
        <summary className="min-h-11 cursor-pointer py-3 font-medium">Ver ejemplos de plazos</summary>
        <p>Si una cita empieza a las 3 p. m. y pides una hora para cancelar, el cliente podrá cancelarla antes de las 2 p. m.</p>
        <p>Si eliges 30 días de anticipación máxima, tus clientes podrán reservar hasta 30 días después de hoy.</p>
      </details>
      {review && <p>Solo las nuevas citas adoptan estos plazos y las anteriores conservan sus condiciones. Al guardar, los cambios se aplican de inmediato a las nuevas opciones de reserva.</p>}
      {canEdit && <div className="flex flex-wrap gap-4">
        {review ? <>
          <button type="button" className={buttonClass} onClick={controller.save}>Guardar reglas</button>
          <button type="button" className={secondary} onClick={controller.edit}>Volver a editar</button>
        </> : <button type="button" className={buttonClass} disabled={!dirty} onClick={controller.review}>Revisar cambios</button>}
      </div>}
      {!canEdit && !pending && <button type="button" className={secondary} onClick={controller.refresh}>Actualizar plazos</button>}
    </>}
  </section>;
}
