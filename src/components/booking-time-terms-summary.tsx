"use client";

import { useEffect, useMemo, useRef, useState } from 'react';
import { bookingNow, createBookingClock } from '@/lib/client/booking-clock';
import { appointmentTimeTerms, bookingTimeRulesSchema, clientAppointmentDeadlineAt } from '@/lib/booking-time-rules';
import type { BookingProposalTiming, BookingProposalView } from '@/types/chat';
import type { Appointment } from '@/types/firestore';

const colombia = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'America/Bogota', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function BookingTimeTermsSummary({ timing, source = timing.termsSource }: {
  timing: BookingProposalTiming; source?: BookingProposalTiming['termsSource'];
}) {
  return <section aria-label="Plazos de la cita" className="space-y-2 rounded-xl bg-sarin-soft p-4 text-sm tabular-nums">
    <h3 className="font-semibold">Plazos de la cita (hora de Colombia)</h3>
    {source === 'snapshot' && <p>La cita conserva sus condiciones originales para el nuevo horario.</p>}
    {source === 'legacy' && <p>Esta cita anterior, sin plazos guardados, admite cambios y cancelación hasta antes de su inicio.</p>}
    <p>Cambiar antes del {colombia.format(timing.rescheduleDeadlineAt)}.</p>
    <p>Cancelar antes del {colombia.format(timing.cancelDeadlineAt)}.</p>
  </section>;
}

type ReviewState = { timing?: BookingProposalTiming; unavailable?: string; error?: string };

function evaluate(proposal: BookingProposalView, now: number | null, source?: Appointment): ReviewState {
  const timing = proposal.timing;
  // Older proposals have no timing envelope. The API only accepts them under the original defaults.
  if (!Object.hasOwn(proposal, 'timing')) return {};
  const start = Date.parse(`${proposal.dateKey}T${proposal.startTimeStr}:00-05:00`);
  const invalid = { error: 'No pudimos comprobar los plazos. Solicita otra propuesta.' };
  if (!timing || now === null || !Number.isSafeInteger(start)
    || !['new', 'snapshot', 'legacy'].includes(timing.termsSource)
    || ![timing.rescheduleDeadlineAt, timing.cancelDeadlineAt].every(deadline => Number.isSafeInteger(deadline) && deadline > 0 && deadline <= start)
    || !bookingTimeRulesSchema.safeParse({
      minAdvanceMinutes: timing.minAdvanceMinutes, maxHorizonDays: timing.maxHorizonDays,
      rescheduleCutoffMinutes: (start - timing.rescheduleDeadlineAt) / 60000,
      cancelCutoffMinutes: (start - timing.cancelDeadlineAt) / 60000,
    }).success) return invalid;
  if (timing.termsSource === 'legacy' && (timing.rescheduleDeadlineAt !== start || timing.cancelDeadlineAt !== start)) return invalid;
  if (source) {
    try {
      const saved = appointmentTimeTerms(source);
      if (timing.termsSource !== (Object.hasOwn(source, 'bookingTimeTerms') ? 'snapshot' : 'legacy')
        || start - timing.rescheduleDeadlineAt !== saved.rescheduleCutoffMinutes * 60000
        || start - timing.cancelDeadlineAt !== saved.cancelCutoffMinutes * 60000) return invalid;
      if (now >= clientAppointmentDeadlineAt(source, 'reschedule')) return { error: 'Ya venció el plazo para cambiar la cita original. Contacta al negocio.' };
    } catch { return invalid; }
  }
  if (now >= start || start - now < timing.minAdvanceMinutes * 60000) {
    return { error: 'Ya no hay suficiente antelación para este horario. Solicita otra propuesta.' };
  }
  const change = now >= timing.rescheduleDeadlineAt, cancel = now >= timing.cancelDeadlineAt;
  const unavailable = change && cancel ? 'cambiar ni cancelar' : change ? 'cambiar' : cancel ? 'cancelar' : '';
  return { timing, unavailable };
}

/** The review is local. A retry bypasses it and uses the already frozen command. */
export function useProposalReview(proposal: BookingProposalView | null, recovering: boolean, source?: Appointment) {
  const serverNow = proposal?.timing?.serverNow;
  const anchor = useMemo(() => createBookingClock(serverNow), [proposal?.businessId, proposal?.id, serverNow]);
  const [review, setReview] = useState('');
  const [attempt, refresh] = useState(0);
  const check = () => proposal && evaluate(proposal, bookingNow(anchor), source);
  const state = check();
  const key = (condition: string) => JSON.stringify([proposal?.businessId, proposal?.id, proposal?.timing, condition]);
  const checkbox = useRef<HTMLInputElement>(null);
  const warning = useRef<HTMLParagraphElement>(null);
  const reviewKey = state?.unavailable ? key(state.unavailable) : '';
  const checked = Boolean(reviewKey && review === reviewKey);
  useEffect(() => {
    if (attempt) (checkbox.current ?? warning.current)?.focus();
  }, [attempt]);
  function beforeSend() {
    if (recovering) return true;
    const current = check();
    if (!current || current.error || (current.unavailable && review !== key(current.unavailable))) {
      refresh(n => n + 1);
      return false;
    }
    return true;
  }
  const content = <>
    {state?.timing && <BookingTimeTermsSummary timing={state.timing} />}
    {!recovering && state?.error && <p role="alert" ref={warning} tabIndex={-1} className="text-sm">{state.error}</p>}
    {!recovering && state?.unavailable && <div role="alert" className="space-y-2 text-sm">
      <p className="font-semibold">Si confirmas, ya no podrás {state.unavailable} esta cita desde AgendIA.</p>
      <label className="flex min-h-11 items-center gap-3">
        <input ref={checkbox} type="checkbox" className="h-5 w-5 shrink-0 accent-sarin-blue" checked={checked}
          onChange={event => setReview(event.target.checked ? reviewKey : '')} />
        Entiendo que ya no podré {state.unavailable} esta cita desde AgendIA.
      </label>
    </div>}
  </>;
  return { content, beforeSend, blocked: !recovering && Boolean(state?.error || (state?.unavailable && !checked)) };
}
