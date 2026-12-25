"use client";

import { useEffect, useRef, useState } from 'react';
import { buttonClass, fieldClass, Notice } from '@/components/app-shell';
import { paymentAccounts, type PaymentAccount } from '@/hooks/useAdminAgendia';

const fields = [
  ['bankName', 'Banco o entidad'],
  ['accountType', 'Tipo de cuenta'],
  ['accountNumber', 'Número de cuenta'],
  ['holderName', 'Nombre del titular'],
  ['holderDoc', 'Documento del titular (opcional)'],
] as const;
const secondary = 'min-h-11 rounded-[10px] border border-sarin-line px-4 text-sm font-medium text-sarin-blue hover:bg-sarin-soft disabled:opacity-50';
const panel = 'min-w-0 rounded-xl border border-sarin-line bg-sarin-paper p-4 sm:p-5';
const same = (a: PaymentAccount, b: PaymentAccount) => fields.every(([key]) => (a[key] ?? '') === (b[key] ?? ''));

export function AdminPaymentAccounts({ accounts, busy, save }: {
  accounts: PaymentAccount[]; busy: boolean; save: (accounts: PaymentAccount[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState(accounts);
  const [review, setReview] = useState<PaymentAccount[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (review) heading.current?.focus(); }, [review]);

  const parsed = paymentAccounts.safeParse(draft);
  const changed = parsed.success && (parsed.data.length !== accounts.length ||
    parsed.data.some((row, index) => row.id !== accounts[index].id || !same(row, accounts[index])));
  const removed = accounts.filter(row => !draft.some(item => item.id === row.id));
  function add() {
    if (busy || draft.length >= 10) return;
    setDraft([...draft, { id: crypto.randomUUID(), bankName: '', accountType: '', accountNumber: '', holderName: '' }]);
  }
  function prepare() {
    if (busy || !changed || !parsed.success) return;
    setAcknowledged(false);
    setReview(parsed.data.map(row => {
      const previous = accounts.find(item => item.id === row.id);
      if (previous && same(previous, row)) return previous;
      // Never let an older billing form refer to a newly edited destination.
      const next = { ...row, id: previous ? crypto.randomUUID() : row.id };
      if (next.holderDoc?.trim()) next.holderDoc = next.holderDoc.trim();
      else delete next.holderDoc;
      return next;
    }));
  }

  if (review) {
    const clearing = review.length === 0;
    return <div className="space-y-4">
      <h3 className="text-lg font-semibold" tabIndex={-1} ref={heading}>Revisa antes de publicar</h3>
      {!clearing && <>
        <p className="text-sm leading-6">Comprueba la entidad, el número y el titular de cada cuenta. Estos datos aparecerán en la sección Suscripción de los negocios.</p>
        <ul className="grid gap-3 sm:grid-cols-2">
          {review.map(item => <li className={panel + ' space-y-1 text-sm'} key={item.id}>
            <p className="font-semibold">{item.bankName}</p>
            <p>{item.accountType} · {item.holderName}</p>
            <p className="tabular-nums">{item.accountNumber}</p>
            {item.holderDoc && <p>{item.holderDoc}</p>}
          </li>)}
        </ul>
      </>}
      {removed.length > 0 && <div className="space-y-2 text-sm">
        <p className="font-semibold">Cuentas que se retirarán</p>
        <ul>{removed.map(item => <li key={item.id}>{item.bankName} · terminada en {item.accountNumber.slice(-4)}</li>)}</ul>
      </div>}
      {clearing && <>
        <Notice>Los negocios no podrán enviar comprobantes hasta que publiques otra cuenta.</Notice>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input className="size-5 shrink-0 accent-sarin-blue" type="checkbox" checked={acknowledged}
            disabled={busy} onChange={event => setAcknowledged(event.target.checked)} />
          Entiendo que se deshabilitará el envío de comprobantes.
        </label>
      </>}
      <div className="flex flex-wrap gap-3">
        <button className={buttonClass} disabled={busy || (clearing && !acknowledged)}
          onClick={() => { if (!busy && (!clearing || acknowledged)) void save(review); }}>
          {clearing ? 'Retirar todas las cuentas' : 'Publicar cuentas'}
        </button>
        <button className={secondary} disabled={busy} onClick={() => setReview(null)}>Volver a editar</button>
      </div>
    </div>;
  }

  return <div className="space-y-4">
    <p className="max-w-2xl text-sm leading-6">Los negocios verán estos datos para transferir sus pagos a AgendIA. Ingresa solo la información necesaria para recibir transferencias. Nunca incluyas claves, códigos de seguridad ni datos de tarjetas.</p>
    {!draft.length && <Notice>{accounts.length
      ? 'Al publicar esta lista vacía se deshabilitará el envío de comprobantes.'
      : 'No hay cuentas publicadas. Agrega una para que los negocios puedan enviar comprobantes.'}</Notice>}
    {draft.map((item, index) => <fieldset className={panel} key={item.id} disabled={busy}>
      <legend className="px-2 text-sm font-semibold">Cuenta {index + 1}</legend>
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map(([key, label]) => <label className="min-w-0 text-sm font-medium" key={key}>
          {label}
          <input type="text" autoComplete="off" spellCheck={false} name={key} className={fieldClass + ' mt-1'}
            value={item[key] ?? ''} maxLength={120} required={key !== 'holderDoc'}
            onChange={event => setDraft(draft.map(row => row.id === item.id ? { ...row, [key]: event.target.value } : row))} />
        </label>)}
        <button className="min-h-11 self-end justify-self-start text-sm text-sarin-blue underline"
          onClick={() => setDraft(draft.filter(row => row.id !== item.id))}>Retirar cuenta</button>
      </div>
    </fieldset>)}
    <p className="text-sm text-sarin-muted">{draft.length} de 10 cuentas. Cierra esta vista para descartar los cambios.</p>
    {!parsed.success && <p className="text-sm" role="status">Completa los campos obligatorios antes de revisar.</p>}
    <div className="flex flex-wrap gap-3">
      <button className={secondary} disabled={busy || draft.length >= 10} onClick={add}>Agregar cuenta</button>
      <button className={buttonClass} disabled={busy || !changed} onClick={prepare}>Revisar cambios</button>
    </div>
  </div>;
}
