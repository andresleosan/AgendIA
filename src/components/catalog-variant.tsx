"use client";

import { useState } from 'react';
import type { TenantService } from '@/types/firestore';

const pesos = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const field = 'mt-1 min-h-11 w-full rounded-xl border border-sarin-line bg-white px-3 text-base text-sarin-ink focus-visible:outline-sarin-blue';

/** A variant becomes one independently priced offer in the existing service catalogue. */
export function composeVariant(service: TenantService, label: string, minutes: string, amount: string): TenantService | null {
  if (!service.name.trim() || !label.trim() || !/^\d{1,3}$/.test(minutes) || !/^\d{1,9}$/.test(amount)) return null;
  const name = service.name.trim() + ' · ' + label.trim();
  const durationMinutes = service.durationMinutes + Number(minutes);
  const price = service.price + Number(amount);
  if (name.length > 120 || !Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 720
    || !Number.isFinite(price) || price < 0 || price > 100000000 || !service.resourceIds.length) return null;
  return { ...service, name, price, durationMinutes, resourceIds: [...service.resourceIds] };
}

export function CatalogVariant({ service, add, disabled }: {
  service: TenantService; add: (value: TenantService) => void; disabled: boolean;
}) {
  const [label, setLabel] = useState('');
  const [minutes, setMinutes] = useState('0');
  const [amount, setAmount] = useState('0');
  const [notice, setNotice] = useState('');
  const preview = composeVariant(service, label, minutes, amount);
  return <details className="rounded-xl bg-sarin-soft px-4 text-sm">
    <summary className="min-h-11 cursor-pointer py-3 font-medium text-sarin-blue">Crear variante o incluir un extra</summary>
    <div className="space-y-3 pb-4">
      <p>El cliente podrá elegir esta opción por separado. Copiaremos la categoría, la preparación y los recursos del servicio original.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <label>Nombre de la variante<input disabled={disabled} className={field} value={label} maxLength={120} placeholder="Ej. Con peinado"
          onChange={event => { setLabel(event.target.value); setNotice(''); }} /></label>
        <label>Minutos adicionales<input disabled={disabled} className={field} inputMode="numeric" value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
        <label>Valor adicional en COP<input disabled={disabled} className={field} inputMode="numeric" value={amount} onChange={event => setAmount(event.target.value)} /></label>
      </div>
      <p role="status" className="break-words tabular-nums">{notice || (preview
        ? preview.name + ' · ' + preview.durationMinutes + ' min · ' + pesos.format(preview.price)
        : label ? 'Revisa el nombre, los recursos, los minutos y el valor total.' : 'Escribe un nombre para ver el total.')}</p>
      <button type="button" disabled={disabled || !preview}
        className="min-h-11 rounded-xl bg-sarin-blue px-4 text-white focus-visible:outline-offset-2 disabled:opacity-50"
        onClick={() => {
          if (disabled || !preview) return;
          add({ ...preview, id: crypto.randomUUID() });
          setNotice('Variante añadida al borrador. Revisa y guarda los servicios para publicarla.');
          setLabel(''); setMinutes('0'); setAmount('0');
        }}>Añadir al borrador</button>
    </div>
  </details>;
}
