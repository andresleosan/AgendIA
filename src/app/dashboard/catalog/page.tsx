"use client";

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AppShell, Notice, buttonClass } from '@/components/app-shell';
import { AuthGate, useAuth } from '@/components/auth-provider';
import { useAccountConsent } from '@/components/consent-panel';
import { useBusiness } from '@/hooks/useBusiness';
import { useOwnerAuthority } from '@/hooks/use-owner-authority';
import { useServiceArchive } from '@/hooks/use-service-archive';
import type { ServiceCatalog } from '@/lib/service-archive';
import type { Business } from '@/types/firestore';

const secondary = 'min-h-11 rounded-[10px] border border-sarin-line px-4 py-2 text-sm font-semibold text-sarin-blue outline-none focus-visible:ring-2 focus-visible:ring-sarin-blue disabled:opacity-50';
const prices = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const denied = 'No pudimos verificar tu acceso al catálogo. Revisa tu cuenta y los permisos del negocio.';

function ServiceInfo({ service }: { service: ServiceCatalog['services'][number] }) {
  return <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
    {service.category && <p className="text-xs text-sarin-muted">{service.category}</p>}
    <p className="font-semibold">{service.name}</p>
    <p className="text-sm tabular-nums text-sarin-muted">{prices.format(service.price)} COP · {service.durationMinutes} min de servicio · {service.bufferMinutes} min de preparación</p>
    {service.description && <p className="text-sm">{service.description}</p>}
  </div>;
}

function CatalogWorkspace({ business, epoch }: { business: Business; epoch: number }) {
  const authority = useOwnerAuthority({ ownerUid: business.ownerUid, businessId: business.id, authEpoch: epoch });
  const controller = useServiceArchive(business, authority.requestScope);
  const { view } = controller;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (view.phase !== 'loading' && view.phase !== 'writing') title.current?.focus(); }, [view.phase]);
  if (authority.protected || authority.revoked || !authority.requestScope.isCurrent() || view.phase === 'denied') return <Notice error>{denied}</Notice>;
  const heading = 'change' in view ? (view.change.command.action === 'archive' ? 'Archivar servicio' : 'Restaurar servicio') : 'Catálogo de servicios';
  return <section className="mx-auto max-w-3xl space-y-6 text-sarin-ink">
    <Link href="/dashboard/onboarding" className="inline-flex min-h-11 items-center text-sm font-semibold text-sarin-blue underline">Volver a Mi negocio</Link>
    <header className="space-y-2">
      <p className="break-words text-sm text-sarin-muted">{business.name}</p>
      <h1 ref={title} tabIndex={-1} className="rounded-lg text-2xl font-semibold outline-none focus-visible:ring-2 focus-visible:ring-sarin-blue">{heading}</h1>
      <p className="text-sm leading-6">Archiva servicios para retirarlos de las nuevas reservas. Las citas existentes conservan sus datos y horarios.</p>
    </header>
    {view.phase === 'loading' && <Notice>Consultando los servicios guardados…</Notice>}
    {view.phase === 'error' && <Notice error>{view.message}</Notice>}
    {view.phase === 'ready' && <>
      {view.message && <Notice>{view.message}</Notice>}
      {(['archive', 'restore'] as const).map(action => {
        const archive = action === 'archive';
        const services = archive ? view.catalog.services : view.catalog.archivedServices;
        const label = archive ? 'Archivar' : 'Restaurar';
        return <section key={action} aria-labelledby={action} className="space-y-3">
          <h2 id={action} className="text-lg font-semibold">{archive ? 'Servicios activos' : 'Servicios archivados'} · {services.length}</h2>
          {!services.length ? <p className="text-sm text-sarin-muted">{archive ? 'No hay servicios activos.' : 'No hay servicios archivados.'}</p> :
            <ul className="divide-y divide-sarin-line rounded-2xl border border-sarin-line bg-sarin-paper">
              {services.map((service, index) => {
                const reason = controller.reason(action, service);
                const reasonId = action + '-reason-' + index;
                return <li key={service.id} className="space-y-2 p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <ServiceInfo service={service} />
                    <button type="button" className={secondary} aria-label={label + ' ' + service.name}
                      disabled={!!reason} aria-describedby={reason ? reasonId : undefined}
                      onClick={() => controller.review(action, service.id)}>{label}</button>
                  </div>
                  {reason && <p className="text-xs leading-5 text-sarin-muted" id={reasonId}>{reason}</p>}
                </li>;
              })}
            </ul>}
        </section>;
      })}
    </>}
    {(view.phase === 'ready' || view.phase === 'error') &&
      <button type="button" className={secondary} onClick={controller.refresh}>Actualizar catálogo</button>}
    {'change' in view && <section className="space-y-4 rounded-2xl border border-sarin-line bg-sarin-paper p-4 sm:p-6">
      <ServiceInfo service={view.change.service} />
      {view.phase === 'review' && <>
        <p className="text-sm leading-6">{view.change.command.action === 'archive'
          ? 'El servicio dejará de aparecer en tu página de reservas. Podrás restaurarlo desde este catálogo.'
          : 'El servicio volverá a aparecer en tu página de reservas con la duración y el precio guardados.'}</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={buttonClass} onClick={controller.confirm}>{view.change.command.action === 'archive' ? 'Confirmar archivo' : 'Confirmar restauración'}</button>
          <button type="button" className={secondary} onClick={controller.back}>Volver sin cambios</button>
        </div>
      </>}
      {view.phase === 'writing' && <Notice>Guardando el cambio en el catálogo…</Notice>}
      {view.phase === 'unknown' && <>
        <Notice error>No pudimos confirmar el resultado. Si el cambio ya se aplicó, el reintento recuperará el catálogo actual sin repetirlo.</Notice>
        <button type="button" className={buttonClass} onClick={controller.confirm}>Reintentar el mismo cambio</button>
      </>}
    </section>}
  </section>;
}

function Catalog() {
  const { user, authEpoch, isCurrentSession } = useAuth();
  const consent = useAccountConsent();
  const identity = JSON.stringify([user?.uid, authEpoch]);
  const [blocked, setBlocked] = useState<string | null>(null);
  const { business, loading, error } = useBusiness({ onAccessDenied: () => setBlocked(identity) });
  if (!business && loading) return <Notice>Verificando acceso…</Notice>;
  if (!user || !isCurrentSession(user.uid, authEpoch) || !business || business.ownerUid !== user.uid || error || blocked === identity || !consent.active) {
    return <Notice error>{denied}</Notice>;
  }
  if (!business.sarinConfig.onboardingCompleted) return <Notice>Completa primero los datos de Mi negocio.</Notice>;
  return <CatalogWorkspace key={JSON.stringify([identity, business.id])} business={business} epoch={authEpoch} />;
}

export default function CatalogPage() {
  return <AuthGate><AppShell businessNavigationPath="/dashboard/onboarding"><Catalog /></AppShell></AuthGate>;
}
