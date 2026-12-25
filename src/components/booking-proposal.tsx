"use client";
import { useState, type FormEvent } from 'react';
import type { BookingProposalView } from '@/types/chat';
import type { BookingInput } from '@/lib/server/schemas';
import { useProposalReview } from './booking-time-terms-summary';
import { buttonClass, fieldClass } from './app-shell';
import type { BookingBeneficiary } from '@/lib/booking-subject';
export function BookingProposal(props: { proposal: BookingProposalView; confirming: boolean; disabled?: boolean; recovering?: boolean; beneficiary?: BookingBeneficiary; validityText?: string; onConfirm: (id: string, contact: Pick<BookingInput, 'clientPhone' | 'intakeAnswers'>) => Promise<void> }) {
  return <ProposalForm key={JSON.stringify([props.proposal.businessId, props.proposal.id])} {...props} />;
}
function ProposalForm({ proposal, confirming, disabled = false, recovering = false, beneficiary, validityText, onConfirm }: Parameters<typeof BookingProposal>[0]) {
  const [phone, setPhone] = useState(''), [answers, setAnswers] = useState<Record<string, string>>({});
  const review = useProposalReview(proposal, recovering || confirming);
  async function submit(event: FormEvent) { event.preventDefault(); if (confirming || disabled || !review.beforeSend()) return; await onConfirm(proposal.id, { clientPhone: phone, intakeAnswers: answers }); }
  return <section aria-label="Propuesta de cita" className="space-y-4 rounded-2xl border border-sarin-blue bg-sarin-paper p-5">
    <h2 className="text-lg font-semibold">Revisa tu cita</h2>
    {beneficiary?.kind === 'represented_minor' && <p className="break-words text-sm">Para: {beneficiary.displayName} · Reserva gestionada por tu cuenta de adulto.</p>}
    <p className="whitespace-pre-line text-sm">{proposal.serviceName}{'\n'}{proposal.resourceName}{'\n'}{proposal.dateKey} · {proposal.startTimeStr}–{proposal.endTimeStr} (Colombia){'\n'}{proposal.priceCOP.toLocaleString('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 })}</p>
    <p className="text-sm text-sarin-muted">{validityText ?? 'La propuesta dura diez minutos. El horario se comprueba nuevamente al confirmar. Tus datos se guardan con la cita.'}</p>
    <form className="space-y-3" onSubmit={submit}>
      <label className="block text-sm">Teléfono con indicativo de país<input aria-label="Teléfono para la cita" type="tel" className={fieldClass} required pattern="\+?[1-9][0-9]{7,14}" maxLength={16} value={phone} disabled={confirming || recovering} onChange={event => setPhone(event.target.value)} /></label>
      {proposal.intakeFields.map(field => <label key={field.key} className="block text-sm">{field.label}{field.required ? ' (obligatorio)' : ' (opcional)'}<input className={fieldClass} aria-label={field.label} value={answers[field.key] ?? ''} required={field.required} maxLength={500} disabled={confirming || recovering} onChange={event => setAnswers(previous => ({ ...previous, [field.key]: event.target.value }))} /></label>)}
      {review.content}
      <button className={buttonClass} disabled={confirming || disabled || review.blocked}>{confirming ? 'Confirmando…' : recovering && !disabled ? 'Recuperar confirmación' : 'Confirmar cita'}</button>
    </form>
  </section>;
}
