"use client";

import { useEffect, useRef, useState } from 'react';
import { AgendiaBrand, BrandCredits } from '@/components/agendia-brand';
import { buttonClass, fieldClass, Notice } from '@/components/app-shell';
import { AuthGate, useAuth } from '@/components/auth-provider';
import { PlatformSupportChat } from '@/components/platform-support-chat';
import { AdminPaymentAccounts } from '@/components/admin-payment-accounts';
import { useAdminAgendia, type AdminBusiness, type AdminReceipt, type PolicyAction } from '@/hooks/useAdminAgendia';
import { getBillingPlan } from '@/lib/billing-plans';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';

const date = new Intl.DateTimeFormat('es-CO', { dateStyle: 'medium', timeZone: 'America/Bogota' });
const money = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const paymentStatus = { pending: 'Por revisar', approved: 'Aprobado', rejected: 'Rechazado' };
const subscriptionStatus = {
  active: 'Activa', trial: 'En prueba', pending_payment: 'Por pagar', past_due: 'Vencida', suspended: 'Suspendida',
};
const policyStatus = {
  active: 'Reservas activas', withdrawn: 'Declaración retirada', classification_required: 'Falta clasificar',
  administrative_review: 'Reservas suspendidas', transitioning: 'Cambio en curso',
};
const secondary = 'min-h-11 rounded-[10px] border border-sarin-line bg-sarin-paper px-4 py-2 text-sm font-semibold text-sarin-blue hover:bg-sarin-soft disabled:opacity-50';
const row = 'flex min-w-0 flex-wrap items-center justify-between gap-4 p-4 sm:p-5';
const panel = 'min-w-0 rounded-2xl border border-sarin-line bg-sarin-paper';
type Admin = ReturnType<typeof useAdminAgendia>;

function product(item: AdminReceipt) {
  if (item.kind === 'response_pack') return item.responseAllowance ? item.responseAllowance + ' respuestas' : 'Paquete de respuestas';
  if (item.kind === 'paid_trial') return item.appointmentAllowance ? 'Prueba de ' + item.appointmentAllowance + ' citas' : 'Prueba de pago';
  if (item.planId === 'whatsapp') return 'Suscripción de canal externo';
  const plan = getBillingPlan(item.planId);
  return 'Plan ' + plan.label.toLowerCase() + ' · ' + (item.periodDays ?? plan.periodDays) + ' días';
}

function PaymentSummary({ item }: { item: AdminReceipt }) {
  return <div className="min-w-0 space-y-1">
    <p className="text-sm font-medium text-sarin-blue">{paymentStatus[item.status]} · {date.format(item.submittedAt)}</p>
    <h3 className="text-lg font-semibold">{item.tenantName}</h3>
    <p className="text-sm"><strong className="tabular-nums">{money.format(item.amountCOP)} COP</strong> · {product(item)} · {item.bankSelected}</p>
    {item.status === 'rejected' && item.rejectionReason && <p className="text-sm text-sarin-muted">{item.rejectionReason}</p>}
  </div>;
}

function PaymentReview({ item, url, busy, decide }: {
  item: AdminReceipt; url: string; busy: boolean; decide: Admin['decide'];
}) {
  const [image, setImage] = useState<'loading' | 'ready' | 'error'>('loading');
  const [action, setAction] = useState<'approve' | 'reject' | null>(null);
  const [reason, setReason] = useState('');
  return <div className={panel + ' grid gap-5 p-4 sm:p-6 lg:grid-cols-2'}>
    <div className="min-w-0">
      <img src={url} alt={'Comprobante de ' + item.tenantName}
        className="mx-auto max-h-[70vh] max-w-full rounded-xl object-contain"
        onLoad={() => setImage('ready')} onError={() => setImage('error')} />
      {image === 'loading' && <p role="status">Cargando comprobante…</p>}
      {image === 'error' && <Notice error>La imagen no se puede leer. Cierra la revisión y vuelve a consultarla.</Notice>}
    </div>
    <div className="min-w-0 space-y-5">
      <PaymentSummary item={item} />
      <p className="text-sm text-sarin-muted">Referencia de pago · {item.id}</p>
      {item.status === 'pending' && item.planId === 'whatsapp' && <Notice>Este plan de canal externo no está disponible en AgendIA.</Notice>}
      {image === 'ready' && item.status === 'pending' && item.planId !== 'whatsapp' && <>
        {action === 'reject'
          ? <label className="block text-sm font-medium">Motivo del rechazo
              <textarea required maxLength={500} className={fieldClass + ' mt-2'} disabled={busy} value={reason}
                onChange={event => setReason(event.target.value)} />
              <span className="text-sarin-muted">Explica qué debe corregir el negocio. Máximo 500 caracteres.</span>
            </label>
          : <p className="text-sm leading-6">{action
              ? 'Al confirmar, AgendIA aplicará la compra a este negocio.'
              : 'Antes de aprobar, comprueba en el banco que recibiste este importe y que la transferencia corresponde a este negocio.'}</p>}
        <div className="flex flex-wrap gap-3">
          {action ? <>
            <button className={buttonClass} disabled={busy || (action === 'reject' && !reason.trim())}
              onClick={() => void decide(action, reason)}>{action === 'approve' ? 'Confirmar aprobación' : 'Confirmar rechazo'}</button>
            <button className={secondary} disabled={busy} onClick={() => { setAction(null); setReason(''); }}>Cancelar</button>
          </> : <>
            <button className={buttonClass} disabled={busy} onClick={() => setAction('approve')}>Aprobar</button>
            <button className={secondary} disabled={busy} onClick={() => setAction('reject')}>Rechazar</button>
          </>}
        </div>
      </>}
    </div>
  </div>;
}

function PolicyReview({ business, capability, busy, savePolicy }: {
  business: AdminBusiness; capability: BookingAdmissionCapability; busy: boolean; savePolicy: Admin['savePolicy'];
}) {
  const [dataMode, setMode] = useState(capability.dataMode);
  const [representedMinorsEnabled, setMinors] = useState(capability.representedMinorsEnabled);
  const [action, setAction] = useState<PolicyAction | null>(null);
  const [reason, setReason] = useState('');
  const suspended = capability.admission === 'administrative_review';
  const disabled = busy || !reason.trim();
  const confirm = { classify: 'Confirmar clasificación', suspend: 'Confirmar suspensión', resume: 'Confirmar reanudación' };

  return <div className={panel + ' max-w-2xl space-y-5 p-4 sm:p-6'}>
    <div>
      <h3 className="text-lg font-semibold">{business.name}</h3>
      <p className="text-sm text-sarin-muted">{business.slug} · {policyStatus[capability.admission]} · Versión {capability.revision}</p>
    </div>
    {capability.admission === 'transitioning'
      ? <Notice>Ya hay un cambio en curso. Cierra la vista y revisa la clasificación más tarde.</Notice>
      : <>
        <fieldset disabled={busy || action !== null} className="min-w-0 space-y-3 text-sm">
          <label className="block font-medium">Clase de reservas
            <select className={fieldClass + ' mt-2'} value={dataMode} onChange={event => setMode(event.target.value === 'health' ? 'health' : 'general')}>
              <option value="general">Servicios generales</option>
              <option value="health">Salud · formulario sin IA</option>
            </select>
          </label>
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="size-5 shrink-0 accent-sarin-blue" checked={representedMinorsEnabled}
              onChange={event => setMinors(event.target.checked)} />
            Permitir reservas para menores por su representante
          </label>
          {(dataMode === 'health' || representedMinorsEnabled) && <p className="leading-6 text-sarin-muted">
            Antes de guardar, retira las preguntas abiertas y verifica las autorizaciones y la representación con el negocio. Para salud se desactiva el chat de reservas.
          </p>}
          <label className="block font-medium">Motivo del cambio
            <textarea required className={fieldClass + ' mt-2'} value={reason} maxLength={300} onChange={event => setReason(event.target.value)} />
            <span className="font-normal text-sarin-muted">Máximo 300 caracteres. Evita incluir información de clientes.</span>
          </label>
        </fieldset>
        {action && <p className="text-sm leading-6" role="status">{action === 'suspend'
          ? 'Se guardará esta clasificación y se bloquearán las nuevas reservas.'
          : 'Se guardará esta clasificación y el negocio podrá recibir reservas.'}</p>}
        <div className="flex flex-wrap gap-3">
          {action ? <>
            <button className={buttonClass} disabled={disabled} onClick={() => void savePolicy({ action, dataMode, representedMinorsEnabled, reason: reason.trim() })}>{confirm[action]}</button>
            <button className={secondary} disabled={busy} onClick={() => setAction(null)}>Cancelar</button>
          </> : suspended
            ? <button className={buttonClass} disabled={disabled} onClick={() => setAction('resume')}>Reanudar reservas</button>
            : <>
              <button className={buttonClass} disabled={disabled} onClick={() => setAction('classify')}>Guardar clasificación</button>
              <button className={secondary} disabled={disabled} onClick={() => setAction('suspend')}>Suspender reservas</button>
            </>}
        </div>
      </>}
  </div>;
}

function Directory({ data, businesses, query, busy, inspect, classify }: Pick<Admin, 'data' | 'busy' | 'inspect' | 'classify'> & {
  businesses: boolean; query: string;
}) {
  if (!data) return null;
  const needle = query.trim().toLocaleLowerCase('es-CO');
  const matches = (...fields: string[]) => fields.some(field => field.toLocaleLowerCase('es-CO').includes(needle));
  const empty = needle ? 'Sin resultados' : businesses ? 'Aún no hay negocios registrados.' : 'Aún no hay comprobantes.';
  if (businesses) {
    const items = data.businesses.filter(item => matches(item.name, item.slug, item.ownerEmail));
    return items.length ? <ul className={panel + ' divide-y divide-sarin-line'}>
      {items.map(item => <li key={item.id} className={row}>
        <div className="min-w-0 space-y-1">
          <h3 className="text-lg font-semibold">{item.name}</h3>
          <p className="text-sm text-sarin-muted">{item.slug} · {item.ownerEmail}</p>
          <p className="text-sm">Suscripción · {subscriptionStatus[item.subscription.status]} · Fin del período {date.format(item.subscription.currentPeriodEndsAt)}</p>
        </div>
        <button className={secondary} disabled={busy} onClick={() => void classify(item)}>Revisar clasificación</button>
      </li>)}
    </ul> : <Notice>{empty}</Notice>;
  }
  const items = data.receipts.filter(item => matches(item.tenantName, item.bankSelected, item.id))
    .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || b.submittedAt - a.submittedAt);
  return items.length ? <ul className={panel + ' divide-y divide-sarin-line'}>
    {items.map(item => <li key={item.id} className={row}>
      <PaymentSummary item={item} />
      <button className={secondary} disabled={busy} onClick={() => void inspect(item)}>Ver comprobante</button>
    </li>)}
  </ul> : <Notice>{empty}</Notice>;
}

function Workspace({ uid, epoch }: { uid: string; epoch: number }) {
  const { signOut } = useAuth();
  const [support, setSupport] = useState(false);
  return <div className="min-h-screen bg-sarin-canvas text-sarin-ink [overflow-wrap:anywhere] [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-sarin-blue">
    <a href="#workspace-content" className="sarin-skip">Saltar al contenido</a>
    <header className="border-b border-sarin-line bg-sarin-paper">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-8">
        <a href="/" aria-label="AgendIA, inicio"><AgendiaBrand compact /></a>
        <div className="flex flex-wrap items-center gap-3">
          <a href="/dashboard" className="inline-flex min-h-11 items-center text-sm text-sarin-blue underline">Mi agenda</a>
          <button className={secondary} onClick={() => void signOut()}>Cerrar sesión</button>
        </div>
      </div>
    </header>
    <main id="workspace-content" className="mx-auto max-w-5xl space-y-5 px-4 py-7 sm:px-8">
      {support ? <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Soporte web de AgendIA</h1>
          <button className={secondary} onClick={() => setSupport(false)}>Cerrar soporte</button>
        </div>
        <div className={panel + ' p-4 sm:p-6'}><PlatformSupportChat admin /></div>
      </> : <Commerce uid={uid} epoch={epoch} openSupport={() => setSupport(true)} />}
    </main>
    <footer className="mx-auto max-w-5xl border-t border-sarin-line px-4 py-5 sm:px-8"><BrandCredits /></footer>
  </div>;
}

function Commerce({ uid, epoch, openSupport }: { uid: string; epoch: number; openSupport: () => void }) {
  const { data, detail, error, notice, busy, refresh, close, inspect, classify, decide, savePolicy, openAccounts, saveAccounts } = useAdminAgendia(uid, epoch);
  const [businesses, setBusinesses] = useState(false);
  const [query, setQuery] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (detail) heading.current?.focus(); }, [detail]);
  const pending = data?.receipts.filter(item => item.status === 'pending').length;
  const tab = (active: boolean) => active ? buttonClass : secondary;
  return <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Administración de AgendIA</h1>
        {detail
          ? <button className={secondary} disabled={busy} onClick={close}>Cerrar</button>
          : <button className={secondary} disabled={busy} onClick={() => void refresh()}>Actualizar</button>}
      </div>
      {busy && <p role="status" className="text-sm text-sarin-muted">Actualizando…</p>}
      {error && <Notice error>{error}</Notice>}
      {notice && <Notice>{notice}</Notice>}
      {detail ? <>
        <h2 tabIndex={-1} ref={heading} className="text-xl font-semibold">
          {{ receipt: 'Revisión del pago', policy: 'Clasificación del negocio', accounts: 'Medios de pago' }[detail.type]}
        </h2>
        {detail.type === 'receipt' && <PaymentReview item={detail.receipt} url={detail.url} busy={busy} decide={decide} />}
        {detail.type === 'policy' && <PolicyReview business={detail.business} capability={detail.capability} busy={busy} savePolicy={savePolicy} />}
        {detail.type === 'accounts' && <AdminPaymentAccounts accounts={detail.bankAccounts} busy={busy} save={saveAccounts} />}
      </> : data && <>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Áreas de administración">
          <button className={tab(!businesses)} disabled={busy} aria-pressed={!businesses} onClick={() => { setBusinesses(false); setQuery(''); }}>Pagos</button>
          <button className={tab(businesses)} disabled={busy} aria-pressed={businesses} onClick={() => { setBusinesses(true); setQuery(''); }}>Negocios</button>
          <button className={secondary} disabled={busy} onClick={() => void openAccounts()}>Medios de pago</button>
          <button className={secondary} disabled={busy} onClick={openSupport}>Soporte web</button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold">{businesses ? 'Negocios registrados' : 'Comprobantes · ' + pending + ' por revisar'}</h2>
          <label className="min-w-0 flex-auto sm:max-w-sm">
            <span className="sr-only">{businesses ? 'Buscar negocios' : 'Buscar pagos'}</span>
            <input type="search" value={query} className={fieldClass} onChange={event => setQuery(event.target.value)}
              placeholder={businesses ? 'Nombre, enlace o correo' : 'Negocio, banco o referencia'} />
          </label>
        </div>
        {(businesses ? data.businesses : data.receipts).length >= 500 &&
          <p className="text-sm text-sarin-muted">La lista y la búsqueda incluyen los 500 registros más recientes.</p>}
        <Directory data={data} businesses={businesses} query={query} busy={busy} inspect={inspect} classify={classify} />
      </>}
  </>;
}

function SessionWorkspace() {
  const { user, authEpoch, isCurrentSession, signingOut, isSuperadmin, scope } = useAuth();
  if (!user || !isSuperadmin || signingOut || !isCurrentSession(user.uid, authEpoch)) return null;
  if (scope !== 'agendia') return <main className="mx-auto max-w-xl space-y-4 p-6">
    <Notice error>Esta sesión no permite administrar AgendIA.</Notice>
    <a className="inline-flex min-h-11 items-center text-sarin-blue underline" href="/dashboard">Volver a mi agenda</a>
  </main>;
  return <Workspace key={JSON.stringify([user.uid, authEpoch])} uid={user.uid} epoch={authEpoch} />;
}

export function AgendiaAdmin() {
  return <AuthGate admin><SessionWorkspace /></AuthGate>;
}
