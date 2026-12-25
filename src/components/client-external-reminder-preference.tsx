"use client";

import { useState, type ReactNode } from 'react';
import { Mail } from 'lucide-react';
import { Notice, buttonClass } from '@/components/app-shell';
import type { ExternalReminderPreferenceController } from '@/hooks/useExternalReminderPreference';
import type {
  ExternalReminderPreferenceSuspendReason,
  ExternalReminderPublicStatus,
} from '../../shared/external-appointment-reminders';

const appointmentDate = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'America/Bogota', dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
});

const actionClass =
  'min-h-11 rounded text-left text-sm font-semibold text-sarin-blue underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sarin-blue disabled:cursor-not-allowed disabled:opacity-50';

const suspendText: Record<ExternalReminderPreferenceSuspendReason, string> = {
  infra_off: 'El servicio externo de correo no está disponible en la plataforma en este momento.',
  owner_disabled: 'Este negocio deshabilitó la oferta de recordatorios por correo.',
  owner_changed: 'El negocio cambió de titular y debe confirmar nuevamente esta oferta.',
  policy_ineligible: 'Este negocio no admite recordatorios por correo según su clasificación actual.',
  policy_unavailable: 'No se pudo comprobar la clasificación del negocio en este momento.',
  consent_changed: 'Tus permisos de cuenta o negocio cambiaron desde la última activación.',
  email_unverified: 'Tu cuenta no tiene un correo electrónico verificado.',
  email_changed: 'El correo verificado de tu cuenta cambió. Revisa el aviso y vuelve a activarlos si lo deseas.',
  auth_cutoff_changed: 'Tu sesión verificada cambió. Vuelve a confirmar tu preferencia si deseas reactivarlos.',
  key_changed: 'La configuración de seguridad del servicio cambió. Vuelve a confirmar tu preferencia.',
  business_unconfigured: 'El negocio aún no completa su configuración pública.',
};

function appointmentStatusDescription(status: ExternalReminderPublicStatus): { label: string; detail: string } {
  switch (status.state) {
    case 'not_prepared':
      return { label: 'Sin aviso preparado', detail: 'Esta cita no tiene un correo programado.' };
    case 'scheduled':
      return { label: 'Programado', detail: 'Se intentará enviar aproximadamente 24 horas antes (ventana de 30 minutos).' };
    case 'processing_unverified':
      return { label: 'En proceso (sin confirmación final)', detail: 'El envío está en curso o pendiente de verificación.' };
    case 'not_sent':
      return { label: 'No enviado', detail: 'El aviso no se envió (por cancelación, cambio, baja o límite operativo).' };
    case 'accepted':
      return {
        label: 'Aceptado por el proveedor',
        detail: 'El proveedor recibió el correo, pero esto no equivale a entregado ni leído. La baja no cancela un envío ya aceptado.',
      };
    case 'accepted_obsolete':
      return {
        label: 'Aceptado por el proveedor antes de un cambio o baja',
        detail: 'El correo fue aceptado antes del cambio o baja y no equivale a entregado ni leído.',
      };
    case 'accepted_unverified':
      return {
        label: 'Aceptado por el proveedor (estado posterior sin verificar)',
        detail: 'El proveedor aceptó el envío. Esto no confirma su entrega ni su lectura.',
      };
    case 'delivered':
      return {
        label: 'Entregado al servidor de correo',
        detail: 'Según el proveedor, llegó al servidor receptor (no garantiza lectura en tu bandeja).',
      };
    case 'delivery_failed':
      return {
        label: 'Fallo de entrega reportado',
        detail: 'El proveedor reportó rebote, queja, supresión o fallo técnico en el correo.',
      };
    case 'unknown':
      return {
        label: 'Estado incierto',
        detail: 'No se pudo confirmar si el proveedor aceptó este correo.',
      };
  }
}

export function ClientExternalReminderPreference({
  controller,
  appointments = [],
}: {
  controller: ExternalReminderPreferenceController;
  appointments?: Array<{ id: string; serviceName?: string; startAt: number; status: string }>;
}): ReactNode {
  const [reviewedKey, setReviewedKey] = useState<string | null>(null);
  const value = controller.value;
  const reviewKey = JSON.stringify([value?.businessId, value?.revision, value?.noticeVersion, value?.maskedEmail]);
  const reviewed = reviewedKey === reviewKey;
  const busy = controller.state === 'saving' || controller.state === 'uncertain';
  const titleId = 'external-reminder-preference-title';
  const eligibleAppointments = appointments.filter(item => item.status === 'confirmed');

  return (
    <section
      aria-labelledby={titleId}
      className="min-w-0 space-y-3 rounded-xl border border-sarin-line bg-sarin-canvas p-3 [overflow-wrap:anywhere] sm:p-4"
    >
      <div className="flex items-center gap-2 text-sarin-ink">
        <Mail aria-hidden="true" className="h-4 w-4 shrink-0" />
        <h3 id={titleId} className="text-sm font-semibold">
          Recordatorios por correo
        </h3>
      </div>

      <p className="text-xs leading-relaxed text-sarin-muted">
        Puedes activar el correo por separado de los avisos de AgendIA. Sarin intentará enviarte un único correo
        unas 24 horas antes de cada cita, con un margen de 30 minutos. Solo incluye un enlace a Mis citas, sin datos
        sensibles ni publicidad.
      </p>

      {controller.state === 'loading' && !value && (
        <p role="status" className="text-sm text-sarin-muted">
          Consultando tu preferencia de correo…
        </p>
      )}

      {controller.error && <Notice error>{controller.error}</Notice>}
      {controller.message && <Notice>{controller.message}</Notice>}

      {controller.state === 'error' && !value && (
        <button type="button" className={actionClass} onClick={() => void controller.refresh()}>
          Reintentar consultar correo
        </button>
      )}

      {value && (
        <div className="space-y-3">
          <p className="text-xs text-sarin-ink">
            Correo verificado de tu cuenta:{' '}
            <span className="font-medium">
              {value.maskedEmail ?? 'Sin correo verificado disponible'}
            </span>
          </p>

          {value.status === 'active' && (
            <p className="text-sm font-medium text-sarin-ink">
              Estado: activo para tus próximas citas generales en este negocio.
            </p>
          )}
          {value.status === 'disabled' && (
            <p className="text-xs text-sarin-muted">
              Los recordatorios por correo están desactivados para este negocio.
            </p>
          )}
          {value.status === 'suspended' && (
            <p className="text-sm text-sarin-muted">
              Estado: en pausa. {value.suspendReason ? suspendText[value.suspendReason] : 'Requiere nueva confirmación para reanudar.'}
            </p>
          )}

          {!value.infraReady && (
            <p className="text-xs text-sarin-muted">
              El envío de recordatorios por correo todavía no está habilitado en la plataforma.
            </p>
          )}

          {value.infraReady && !value.ownerOfferEnabled && (
            <p className="text-xs text-sarin-muted">
              Este negocio no ofrece recordatorios por correo en este momento.
            </p>
          )}

          {value.infraReady && value.ownerOfferEnabled && !value.emailVerified && (
            <p className="text-xs text-sarin-muted">
              Necesitas un correo electrónico verificado en tu cuenta para activar estos avisos.
            </p>
          )}

          {value.infraReady && value.canEnable && value.status !== 'active' && (
            <div className="space-y-3 rounded-xl border border-sarin-line bg-sarin-paper p-3">
              <p className="text-xs leading-relaxed text-sarin-muted">
                Aviso de servicio ({value.noticeVersion}): remitente técnico Sarin, un correo ~24 horas antes de tus citas
                confirmadas para ti, con enlace público a Mis citas. Puedes darte de baja aquí en cualquier momento; la baja
                detiene intentos futuros pero no revoca un correo ya aceptado por el proveedor.
              </p>
              <label className="flex min-h-11 items-start gap-3 text-xs text-sarin-ink">
                <input
                  type="checkbox"
                  aria-label="Confirmo el aviso de recordatorios por correo"
                  className="mt-1 h-4 w-4 shrink-0"
                  checked={reviewed}
                  disabled={busy}
                  onChange={event => setReviewedKey(event.target.checked ? reviewKey : null)}
                />
                <span>
                  Confirmo que quiero recibir correos operativos de recordatorio para mis citas en este negocio (sin marketing).
                </span>
              </label>
              <button
                type="button"
                className={buttonClass}
                disabled={busy || !reviewed}
                onClick={() => void controller.save({ enabled: true, reviewed: true, noticeVersion: value.noticeVersion })}
              >
                {controller.state === 'saving' && controller.pendingAction === 'enable'
                  ? 'Activando correos…'
                  : 'Activar correos de recordatorio'}
              </button>
            </div>
          )}

          {value.canDisable && (
            <div>
              <button
                type="button"
                className={actionClass}
                disabled={busy}
                onClick={() => void controller.save({ enabled: false, reviewed: true, noticeVersion: value.noticeVersion })}
              >
                {controller.state === 'saving' && controller.pendingAction === 'disable'
                  ? 'Desactivando correos…'
                  : 'Desactivar correos de recordatorio'}
              </button>
            </div>
          )}

          {(controller.state === 'saving' || controller.state === 'uncertain') && (
            <div className="space-y-2 rounded-xl border border-sarin-line bg-sarin-paper p-3">
              <p className="text-xs text-sarin-muted">
                El cambio pendiente se verifica con su recibo. Salir o recargar no demuestra que haya fallado.
              </p>
              <div className="flex flex-wrap gap-3">
                <button type="button" className={actionClass} onClick={() => void controller.inspectPending()}>
                  Consultar recibo
                </button>
                {controller.state === 'uncertain' && (
                  <button type="button" className={actionClass} onClick={() => void controller.retryPending()}>
                    Reintentar el mismo cambio
                  </button>
                )}
              </div>
            </div>
          )}

          {eligibleAppointments.length > 0 && (
            <div className="space-y-2 border-t border-sarin-line pt-3">
              <p className="text-xs font-semibold text-sarin-ink">Estado de correo por cita</p>
              <ul className="space-y-2">
                {eligibleAppointments.map(item => {
                  const entry = controller.appointmentStatuses[item.id];
                  const described = entry?.result ? appointmentStatusDescription(entry.result) : null;
                  return (
                    <li
                      key={item.id}
                      className="space-y-1 rounded-xl border border-sarin-line bg-sarin-paper px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-sarin-ink">
                          {item.serviceName || 'Cita confirmada'} · {appointmentDate.format(item.startAt)}
                        </span>
                        <button
                          type="button"
                          className={actionClass}
                          disabled={entry?.state === 'loading'}
                          onClick={() => void controller.checkAppointmentStatus(item.id)}
                        >
                          {entry?.state === 'loading' ? 'Consultando estado…' : 'Consultar estado del correo'}
                        </button>
                      </div>
                      {entry?.state === 'error' && entry.error && (
                        <p className="text-rose-800">{entry.error}</p>
                      )}
                      {described && (
                        <p className="text-sarin-muted">
                          <span className="font-semibold text-sarin-ink">{described.label}:</span> {described.detail}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
