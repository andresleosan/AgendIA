"use client";

import { useState, type ReactNode } from 'react';
import { Notice, buttonClass } from '@/components/app-shell';
import type { OwnerExternalReminderSettingsController } from '@/hooks/useOwnerExternalReminderSettings';
import type { ExternalReminderSettingsSuspendReason } from '../../shared/external-appointment-reminders';

const secondaryButtonClass =
  'min-h-11 rounded-[10px] border border-sarin-line bg-sarin-paper px-4 py-2.5 text-sm font-semibold text-sarin-ink transition hover:bg-sarin-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sarin-blue disabled:cursor-not-allowed disabled:opacity-50';

const suspendText: Record<ExternalReminderSettingsSuspendReason, string> = {
  infra_off: 'La infraestructura externa de correo está desactivada en la plataforma.',
  owner_changed: 'El negocio cambió de titular. El titular actual debe habilitar los recordatorios de nuevo.',
  policy_ineligible: 'La clasificación del negocio no es compatible (solo negocios generales sin menores representados).',
  policy_unavailable: 'No se pudo verificar la clasificación del negocio.',
  consent_changed: 'Los permisos vigentes de tu cuenta cambiaron.',
  plan_inactive: 'Se requiere un plan o prueba vigente para ofrecer nuevos recordatorios por correo.',
  business_unconfigured: 'Completa la configuración y el enlace del negocio antes de habilitar esta oferta.',
};

export function OwnerExternalReminderSettingsPanel({
  controller,
}: {
  controller: OwnerExternalReminderSettingsController;
}): ReactNode {
  const [reviewing, setReviewing] = useState(false);
  const [checked, setChecked] = useState(false);
  const value = controller.value;
  const busy = controller.state === 'saving' || controller.state === 'uncertain';

  return (
    <section className="max-w-3xl min-w-0 space-y-6 [overflow-wrap:anywhere]">
      <div className="space-y-2">
        <h1 className="text-3xl font-bold text-sarin-ink">Recordatorios por correo</h1>
        <p className="text-sm leading-6 text-sarin-muted">
          Permite que cada cliente elija si quiere recibir un recordatorio por correo antes de su cita.
        </p>
      </div>

      <section className="space-y-3 rounded-2xl border border-sarin-line bg-sarin-paper p-5">
        <h2 className="text-base font-semibold text-sarin-ink">Cómo funcionan los recordatorios</h2>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-semibold text-sarin-ink">Remitente técnico</dt>
            <dd className="text-sarin-muted">Sarin (correo fijo sin datos sensibles ni respuestas entrantes).</dd>
          </div>
          <div>
            <dt className="font-semibold text-sarin-ink">Momento</dt>
            <dd className="text-sarin-muted">Se intenta el envío unas 24 horas antes de la cita, con un margen de 30 minutos y según la cuota disponible.</dd>
          </div>
          <div>
            <dt className="font-semibold text-sarin-ink">Autorización del cliente</dt>
            <dd className="text-sarin-muted">Cada cliente activa o desactiva los correos en Mis citas de AgendIA.</dd>
          </div>
          <div>
            <dt className="font-semibold text-sarin-ink">Citas incluidas</dt>
            <dd className="text-sarin-muted">Solo citas generales que un adulto reserve para sí mismo. Se excluyen salud, menores y publicidad.</dd>
          </div>
        </dl>
      </section>

      {controller.state === 'loading' && !value && (
        <Notice>Consultando el estado de recordatorios por correo…</Notice>
      )}
      {controller.error && <Notice error>{controller.error}</Notice>}
      {controller.message && <Notice>{controller.message}</Notice>}

      {controller.state === 'error' && !value && (
        <button type="button" className={buttonClass} onClick={() => void controller.refresh()}>
          Reintentar consulta
        </button>
      )}

      {value && (
        <section className="space-y-4 rounded-2xl border border-sarin-line bg-sarin-paper p-5">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold text-sarin-ink">
              Estado actual:{' '}
              {value.status === 'active' ? 'Habilitada' : value.status === 'suspended' ? 'Suspendida' : 'Deshabilitada'}
            </h2>
            {value.status === 'suspended' && value.suspendReason && (
              <p className="text-sm text-sarin-muted">{suspendText[value.suspendReason]}</p>
            )}
            {value.status === 'disabled' && value.infraReady && (
              <p className="text-sm text-sarin-muted">
                Los clientes no pueden suscribirse a recordatorios por correo mientras la oferta esté deshabilitada.
              </p>
            )}
          </div>

          {!value.infraReady && (
            <Notice>
              La infraestructura de correo externo está desactivada en esta instalación. No es posible habilitar nuevos
              envíos desde aquí hasta completar su verificación operativa.
            </Notice>
          )}

          {value.infraReady && value.status !== 'active' && !value.eligible && (
            <Notice>
              Para habilitar esta oferta necesitas configuración pública completa, clasificación general sin menores,
              permisos de cuenta activos y suscripción vigente.
            </Notice>
          )}

          {value.infraReady && value.canEnable && value.status !== 'active' && (
            <div className="space-y-3 border-t border-sarin-line pt-4">
              {!reviewing ? (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy}
                  onClick={() => {
                    setReviewing(true);
                    setChecked(false);
                  }}
                >
                  Revisar antes de habilitar
                </button>
              ) : (
                <div className="space-y-3 rounded-xl border border-sarin-line bg-sarin-canvas p-4">
                  <p className="text-sm font-semibold text-sarin-ink">
                    Revisión antes de habilitar ({value.noticeVersion})
                  </p>
                  <p className="text-sm leading-6 text-sarin-muted">
                    Solo los clientes que den su autorización expresa y tengan un correo verificado podrán recibir
                    un recordatorio de Sarin antes de sus próximas citas. Habilitar esta opción no suscribe a ningún
                    cliente ni envía campañas comerciales.
                  </p>
                  <label className="flex min-h-11 items-start gap-3 text-sm text-sarin-ink">
                    <input
                      type="checkbox"
                      aria-label="Confirmo el alcance de los recordatorios por correo"
                      className="mt-1 h-4 w-4 shrink-0"
                      checked={checked}
                      disabled={busy}
                      onChange={event => setChecked(event.target.checked)}
                    />
                    <span>He revisado el alcance operativo y confirmo que quiero habilitar esta oferta.</span>
                  </label>
                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={busy || !checked}
                      onClick={() =>
                        void controller.save({
                          enabled: true,
                          reviewed: true,
                          noticeVersion: value.noticeVersion,
                        })
                      }
                    >
                      {controller.state === 'saving' && controller.pendingAction === 'enable'
                        ? 'Guardando y habilitando…'
                        : 'Guardar y habilitar la oferta'}
                    </button>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={busy}
                      onClick={() => {
                        setReviewing(false);
                        setChecked(false);
                      }}
                    >
                      Cancelar revisión
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-3 border-t border-sarin-line pt-4">
            {value.canDisable && (
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy}
                onClick={() =>
                  void controller.save({
                    enabled: false,
                    reviewed: true,
                    noticeVersion: value.noticeVersion,
                  })
                }
              >
                {controller.state === 'saving' && controller.pendingAction === 'disable'
                  ? 'Deshabilitando oferta…'
                  : 'Deshabilitar oferta de correo'}
              </button>
            )}
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={controller.state === 'loading' || controller.state === 'saving'}
              onClick={() => void controller.refresh()}
            >
              Actualizar estado
            </button>
          </div>
        </section>
      )}

      {(controller.state === 'saving' || controller.state === 'uncertain') && (
        <section className="space-y-3 rounded-2xl border border-sarin-line bg-sarin-paper p-5">
          <p className="text-sm text-sarin-muted">
            El guardado pendiente se verifica con su recibo. Salir o recargar no demuestra que haya fallado.
          </p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className={secondaryButtonClass} onClick={() => void controller.inspectPending()}>
              Consultar recibo
            </button>
            {controller.state === 'uncertain' && (
              <button type="button" className={buttonClass} onClick={() => void controller.retryPending()}>
                Reintentar el mismo guardado
              </button>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
