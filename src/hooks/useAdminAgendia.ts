"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useAuth } from '@/components/auth-provider';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';
import { validateBookingAdmission } from '@/lib/client/booking-admission';
import { apiFetch } from '@/lib/client/api';

const scope = z.literal('agendia');
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const count = z.number().int().nonnegative().safe();
const timestamp = count.max(8640000000000000);
const business = z.object({
  id, name: z.string(), ownerEmail: z.string(), slug: z.string(),
  subscription: z.object({
    status: z.enum(['active', 'trial', 'pending_payment', 'past_due', 'suspended']),
    currentPeriodEndsAt: timestamp,
  }),
});
const review = z.object({ id, tenantId: id, status: z.enum(['pending', 'approved', 'rejected']) });
const receipt = review.extend({
  tenantName: z.string(), bankSelected: z.string(), submittedAt: timestamp, amountCOP: count.positive(),
  kind: z.enum(['subscription', 'response_pack', 'paid_trial']).optional(),
  planId: z.enum(['weekly', 'fortnightly', 'monthly', 'whatsapp']).optional(),
  periodDays: count.optional(), appointmentAllowance: count.optional(), responseAllowance: count.optional(),
  rejectionReason: z.string().optional(),
});
const snapshot = z.object({ scope, businesses: z.array(business), receipts: z.array(receipt) }).refine(data =>
  new Set(data.businesses.map(row => row.id)).size === data.businesses.length &&
  new Set(data.receipts.map(row => row.id)).size === data.receipts.length);
const image = z.object({
  scope, receiptDataUrl: z.string().max(210000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
});
const policyUrl = '/api/admin/booking-data-policy';
const accountsUrl = '/api/admin/payment-accounts';
const accountText = z.string().trim().min(1).max(120);
const account = z.object({
  id, bankName: accountText, accountType: accountText, accountNumber: accountText,
  holderName: accountText, holderDoc: z.string().max(120).optional(),
}).strict();
export const paymentAccounts = z.array(account).max(10).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
const accountsSnapshot = z.object({ scope, revision: count, bankAccounts: paymentAccounts }).strict();
export type PaymentAccount = z.infer<typeof account>;
function policyCapability(value: unknown) {
  const response = z.object({ scope, capability: z.unknown() }).parse(value);
  return validateBookingAdmission(response.capability as BookingAdmissionCapability);
}
const policyResult = z.object({
  outcome: z.enum(['applied', 'pending']),
  operation: z.object({ requestId: id }).optional(),
});
type Snapshot = z.infer<typeof snapshot>;
export type AdminBusiness = z.infer<typeof business>;
export type AdminReceipt = z.infer<typeof receipt>;
export type PolicyAction = 'classify' | 'suspend' | 'resume';
type PolicyChange = { action: PolicyAction; dataMode: 'general' | 'health'; representedMinorsEnabled: boolean; reason: string };
type Detail =
  | { type: 'receipt'; receipt: AdminReceipt; url: string }
  | { type: 'accounts'; revision: number; bankAccounts: PaymentAccount[] }
  | { type: 'policy'; business: AdminBusiness; capability: BookingAdmissionCapability };

export function useAdminAgendia(uid: string, epoch: number) {
  const { isCurrentSession } = useAuth();
  const [data, setData] = useState<Snapshot | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; active.current?.abort(); active.current = null; };
  }, []);

  // Serialize commands and discard private data immediately on authorization failure.
  const run = useCallback(async (
    path: string, body: object | null, accept: (value: unknown) => void,
  ) => {
    if (active.current || !mounted.current || !isCurrentSession(uid, epoch)) return;
    const controller = new AbortController();
    active.current = controller;
    const current = () => active.current === controller && !controller.signal.aborted && isCurrentSession(uid, epoch);
    function fail(message: string) {
      if (!current()) return;
      active.current = null;
      controller.abort();
      setBusy(false);
      setData(null);
      setDetail(null);
      setError(message);
    }
    setBusy(true);
    setError('');
    setNotice('');
    const unavailable = body
      ? 'No se pudo confirmar el resultado. Actualiza la información antes de repetir la operación.'
      : 'No se pudo comprobar la información de AgendIA. Actualiza la vista para volver a intentarlo.';
    const timeout = setTimeout(() => fail(unavailable), 30_000);
    controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    try {
      const response = await apiFetch<unknown>(path, {
        signal: controller.signal, ...(body && { method: 'PATCH', body: JSON.stringify(body) }),
      }, uid, current, status => {
        if (status === 401 || status === 403) fail('No se pudo verificar tu acceso de administración. Revisa la cuenta activa.');
        if (path === accountsUrl && status === 409) fail('Los medios de pago cambiaron. Actualiza y revisa la lista vigente antes de volver a editar.');
      });
      if (!current()) return;
      accept(response);
    } catch {
      fail(unavailable);
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [uid, epoch, isCurrentSession]);

  const load = useCallback((message = '') => run('/api/admin', null, value => {
    setData(snapshot.parse(value)); setDetail(null); setNotice(message);
  }), [run]);
  useEffect(() => { void load(); }, [load]);

  const inspect = (item: AdminReceipt) =>
    run(`/api/admin?receiptId=${encodeURIComponent(item.id)}`, null, value => {
      setDetail({ type: 'receipt', receipt: item, url: image.parse(value).receiptDataUrl });
    });

  const classify = (item: AdminBusiness) =>
    run(`${policyUrl}?businessId=${encodeURIComponent(item.id)}`, null, value => {
      setDetail({ type: 'policy', business: item, capability: policyCapability(value) });
    });

  const openAccounts = () => run(accountsUrl, null, value => {
    const { revision, bankAccounts } = accountsSnapshot.parse(value);
    setDetail({ type: 'accounts', revision, bankAccounts });
  });

  async function saveAccounts(reviewed: PaymentAccount[]) {
    if (detail?.type !== 'accounts') return;
    const bankAccounts = paymentAccounts.parse(reviewed);
    const expectedRevision = detail.revision;
    await run(accountsUrl, { expectedRevision, bankAccounts }, value => {
      const result = accountsSnapshot.parse(value);
      if (result.revision !== expectedRevision + 1 || JSON.stringify(result.bankAccounts) !== JSON.stringify(bankAccounts)) throw new Error();
      setDetail(null);
      setNotice(bankAccounts.length ? 'Medios de pago actualizados.' : 'Se retiraron todas las cuentas. El envío de comprobantes está deshabilitado.');
    });
  }

  async function decide(action: 'approve' | 'reject', reason: string) {
    if (detail?.type !== 'receipt' || detail.receipt.status !== 'pending' || detail.receipt.planId === 'whatsapp' ||
        (action === 'reject' && (!reason.trim() || reason.trim().length > 500))) return;
    const { receipt } = detail;
    let confirmed = false;
    await run('/api/admin', {
      action, paymentId: receipt.id, ...(action === 'reject' && { rejectionReason: reason.trim() }),
    }, value => {
      const result = z.object({ scope, receipt: review }).parse(value).receipt;
      if (result.id !== receipt.id || result.tenantId !== receipt.tenantId ||
          result.status !== (action === 'approve' ? 'approved' : 'rejected')) throw new Error();
      confirmed = true;
      setDetail(null);
      setData(null);
    });
    if (confirmed) await load(action === 'approve' ? 'Pago aprobado.' : 'Comprobante rechazado.');
  }

  async function savePolicy(change: PolicyChange) {
    if (detail?.type !== 'policy' || !change.reason.trim() || change.reason.trim().length > 300 ||
        detail.capability.admission === 'transitioning' ||
        (detail.capability.admission === 'administrative_review') !== (change.action === 'resume')) return;
    const requestId = crypto.randomUUID();
    await run(policyUrl, {
      ...change, requestId, businessId: detail.business.id, expectedRevision: detail.capability.revision,
    }, value => {
      const result = policyResult.parse(value);
      const next = policyCapability(value);
      if (result.operation && result.operation.requestId !== requestId) throw new Error();
      const admission = change.action === 'suspend' ? 'administrative_review' : 'active';
      if (!next.configured || next.revision !== detail.capability.revision + 1 ||
          (result.outcome === 'pending' ? next.admission !== 'transitioning' :
            next.admission !== admission || next.dataMode !== change.dataMode ||
            next.representedMinorsEnabled !== change.representedMinorsEnabled)) throw new Error();
      setDetail(null);
      setNotice(result.outcome === 'pending'
        ? 'Cambio en curso. Revisa de nuevo la clasificación antes de continuar.'
        : { classify: 'Clasificación guardada.', suspend: 'Reservas suspendidas.', resume: 'Reservas reanudadas.' }[change.action]);
    });
  }

  return { data, detail, busy, error, notice, refresh: () => load(), close: () => setDetail(null), inspect, classify, decide, savePolicy, openAccounts, saveAccounts };
}
