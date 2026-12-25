"use client";

import { useId } from 'react';
import { useAuth } from '@/components/auth-provider';
import { useBusinessInbox } from '@/hooks/use-business-inbox';
import { buttonClass, fieldClass } from '@/components/app-shell';
import type { InboxQuery } from '@/lib/business-inbox';

type Props = { role: InboxQuery['role']; businessId: string; businessName: string };
const secondary = 'min-h-11 rounded-xl border border-sarin-line px-3 py-2 text-sm font-medium text-sarin-blue focus-visible:outline-2 focus-visible:outline-sarin-blue disabled:opacity-50';
const date = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' });
const status = { assistant: 'Atiende Sarin Bot', owner: 'Atiende el negocio', closed: 'Conversación cerrada' };
const actor = { assistant: 'Sarin Bot', owner: 'Negocio', client: 'Cliente' };

export function BusinessInbox(props: Props) {
  const { user, authEpoch, isCurrentSession } = useAuth();
  if (!user) return null;
  return <Session key={JSON.stringify([user.uid, authEpoch, props.businessId, props.role])} {...props}
    uid={user.uid} current={() => isCurrentSession(user.uid, authEpoch)} />;
}

function Session(props: Props & { uid: string; current: () => boolean }) {
  const { businessName, role } = props;
  const inbox = useBusinessInbox(props);
  const id = useId(), owner = role === 'owner';
  const { page, loading, sending, error, confirm, pending } = inbox;
  const thread = page?.thread;
  const busy = loading || sending || !!pending;
  const full = (page?.messages.at(-1)?.sequence ?? 0) >= 60;
  const canSend = thread && !full && thread.state !== 'closed' && (!owner || thread.state === 'owner');
  return <section className="min-w-0 rounded-2xl border border-sarin-line bg-sarin-paper px-4 text-sm text-sarin-ink">
    <button type="button" className="min-h-11 w-full rounded-lg py-3 text-left font-semibold text-sarin-blue focus-visible:outline-2 focus-visible:outline-sarin-blue"
      aria-expanded={inbox.open} aria-controls={id} disabled={sending} onClick={inbox.toggle}>
      {owner ? 'Bandeja de clientes' : 'Mensajes con el negocio'} <span aria-hidden="true">{inbox.open ? '−' : '+'}</span>
    </button>
    <div id={id} hidden={!inbox.open}>
      {inbox.open && <div className="space-y-4 border-t border-sarin-line py-4" aria-busy={loading || sending}>
        <div aria-live="polite">
          {loading && <p role="status">Consultando mensajes…</p>}
          {sending && <p role="status">Procesando solicitud…</p>}
          {inbox.notice && <p className="text-sarin-muted">{inbox.notice}</p>}
          {error && <p role="alert" className="text-sarin-ink">{error}</p>}
        </div>
        {error && !pending && <button type="button" className={secondary} disabled={busy} onClick={() => inbox.read({})}>Volver a consultar</button>}
        {pending && !sending && <button type="button" className={secondary} onClick={inbox.retry}>Reintentar solicitud</button>}
        {page && !thread && !owner && <>
          <p className="break-words leading-6">Esta conversación web es opcional. {businessName} podrá leer y responder lo que escribas aquí durante 24 horas. Tu chat privado se mantiene aparte.</p>
          <p className="text-sarin-muted">Puedes retirar el permiso y borrar la conversación. Si prefieres no participar, puedes seguir reservando y usando el chat privado.</p>
          <label className="flex min-h-11 items-start gap-3 py-2">
            <input type="checkbox" className="mt-1 size-5 shrink-0 accent-sarin-blue" checked={inbox.accepted} disabled={busy} onChange={event => inbox.edit({ accepted: event.target.checked })} />
            <span>Autorizo a este negocio a acceder a los mensajes de esta conversación web durante 24 horas.</span>
          </label>
          <div className="flex flex-wrap gap-3">
            <button type="button" className={buttonClass} disabled={busy || !inbox.accepted} onClick={() => inbox.act('open')}>Iniciar conversación</button>
            <button type="button" className={secondary} disabled={busy} onClick={inbox.toggle}>Ahora no</button>
          </div>
        </>}
        {page && !thread && owner && <>
          <p className="text-sarin-muted">Conversaciones que los clientes han autorizado en la web. Las horas corresponden a Colombia.</p>
          {!page.threads.length && <p>Por ahora no hay conversaciones disponibles.</p>}
          <ul className="divide-y divide-sarin-line">{page.threads.map((item, index) => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="space-y-1"><p className="font-medium">{status[item.state]}</p><p className="tabular-nums text-sarin-muted">{date.format(item.updatedAt)}</p></div>
            <button type="button" disabled={busy} className={secondary} onClick={() => inbox.read({ threadId: item.id })}>Ver conversación {index + 1}</button>
          </li>)}</ul>
          {page.nextCursor && <button type="button" disabled={busy} className={secondary} onClick={() => inbox.read({ cursor: page.nextCursor! })}>Más conversaciones</button>}
        </>}
        {page && thread && <>
          <div className="space-y-1">
            <p className="font-semibold">{status[thread.state]}</p>
            {thread.state === 'assistant' && <p className="text-sarin-muted">Sarin Bot confirma la recepción del mensaje. El negocio puede tomar la conversación y responder aquí.</p>}
            <p className="tabular-nums text-sarin-muted">Acceso hasta el {date.format(thread.expiresAt)} (Colombia).</p>
          </div>
          {page.nextBefore && <button type="button" className={secondary} disabled={busy} onClick={() => inbox.read({ threadId: thread.id, before: page.nextBefore! })}>Mensajes anteriores</button>}
          <ol aria-label="Mensajes de la conversación web" className="max-h-96 space-y-3 overflow-auto">
            {page.messages.map(message => <li key={message.sequence} className={'max-w-full rounded-xl p-3 ' + (message.actor === role ? 'bg-sarin-soft' : 'bg-sarin-canvas')}>
              <div className="mb-1 flex flex-wrap justify-between gap-2 text-xs text-sarin-muted">
                <span className="font-semibold">{message.actor === role ? 'Tú' : actor[message.actor]}</span>
                <time className="tabular-nums" dateTime={new Date(message.createdAt).toISOString()}>{date.format(message.createdAt)}</time>
              </div>
              <p className="whitespace-pre-wrap leading-6 [overflow-wrap:anywhere]">{message.text}</p>
            </li>)}
          </ol>
          {owner && thread.state === 'assistant' && !confirm && <button type="button" className={buttonClass} disabled={busy} onClick={() => inbox.act('take')}>Tomar conversación</button>}
          {full && <p className="text-sarin-muted">Esta conversación alcanzó el límite de 60 mensajes.</p>}
          {canSend && !confirm && <>
            <label className="block space-y-2"><span>Mensaje para {owner ? 'el cliente' : 'el negocio'}</span>
              <textarea rows={3} className={fieldClass} disabled={sending || !!pending} maxLength={1000} value={inbox.draft} onChange={event => inbox.edit({ draft: event.target.value })} />
            </label>
            <button type="button" className={buttonClass} disabled={busy || !inbox.draft.trim()} onClick={() => inbox.act('send')}>Enviar mensaje</button>
          </>}
          {confirm ? <div className="space-y-3 rounded-xl bg-sarin-canvas p-3">
            <p>{owner ? 'La conversación quedará disponible solo para consulta hasta que expire.' : 'Al retirar el permiso se borrará esta conversación para ambas partes.'}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={buttonClass} disabled={busy} onClick={() => inbox.act(confirm)}>{owner ? 'Confirmar cierre' : 'Confirmar borrado'}</button>
              <button type="button" className={secondary} disabled={busy} onClick={() => inbox.edit({ confirm: null })}>Volver</button>
            </div>
          </div> : (!owner || thread.state !== 'closed') && <button type="button" disabled={busy} className={secondary} onClick={() => inbox.act(owner ? 'close' : 'withdraw')}>{owner ? 'Cerrar conversación' : 'Retirar permiso y borrar'}</button>}
        </>}
        {page && !confirm && (owner || thread) && <div className="flex flex-wrap gap-2">
          {owner && thread && <button type="button" className={secondary} disabled={busy} onClick={() => inbox.read({})}>Volver a la bandeja</button>}
          <button type="button" className={secondary} disabled={busy} onClick={() => void inbox.refresh()}>Actualizar mensajes</button>
        </div>}
      </div>}
    </div>
  </section>;
}
