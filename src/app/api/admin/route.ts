import { NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase/admin';
import { requireSuperadmin } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { adminActionSchema, documentIdSchema } from '@/lib/server/schemas';
import { getSettings, readReceiptImage, readReceipts, reviewPayment, saveSettings } from '@/lib/server/billing';
import type { Business, PaymentReceipt } from '@/types/firestore';
import { getResponseQuota } from '@/lib/server/response-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
export async function GET(request: Request) {
  try {
    const user = await requireSuperadmin(request);
    const parameters = new URL(request.url).searchParams;
    if (process.env.AGENDIA_API_RUNTIME === 'independent') {
      if ([...parameters.keys()].some(key => key !== 'receiptId') || parameters.getAll('receiptId').length > 1) throw new HttpError(400, 'Consulta inválida.');
      const scope = 'agendia';
      if (parameters.has('receiptId')) {
        const receiptDataUrl = await readReceiptImage(user, documentIdSchema.parse(parameters.get('receiptId')));
        return NextResponse.json({ scope, receiptDataUrl }, { headers });
      }
      const [snapshot, payments] = await Promise.all([getAdminDb().collection('businesses').orderBy('createdAt', 'desc').limit(500).get(), readReceipts()]);
      const businesses = snapshot.docs.map(document => {
        const { name, slug, ownerEmail, subscription } = document.data() as Business;
        const { status, currentPeriodEndsAt } = subscription;
        return { id: document.id, name, slug, ownerEmail, subscription: { status, currentPeriodEndsAt } };
      });
      const receipts = payments.map(({ id, tenantId, tenantName, amountCOP, kind, planId, periodDays, responseAllowance, appointmentAllowance, bankSelected, status, rejectionReason, submittedAt }) =>
        ({ id, tenantId, tenantName, amountCOP, kind, planId, periodDays, responseAllowance, appointmentAllowance, bankSelected, status, rejectionReason, submittedAt }));
      return NextResponse.json({ scope, businesses, receipts }, { headers });
    }
    if (parameters.getAll('focusPayment').length > 1) throw new HttpError(400, 'Selecciona un solo pago.');
    const focusedValue = parameters.get('focusPayment');
    const focusPayment = focusedValue === null ? undefined : documentIdSchema.parse(focusedValue);
    const receiptId = parameters.get('receiptId');
    if (receiptId) return NextResponse.json({ receiptDataUrl: await readReceiptImage(user, documentIdSchema.parse(receiptId)) }, { headers });
    const [snapshot, receipts, settings] = await Promise.all([getAdminDb().collection('businesses').orderBy('createdAt', 'desc').limit(500).get(), readReceipts(), getSettings()]);
    if (focusPayment && !receipts.some(receipt => receipt.id === focusPayment)) {
      const focused = await getAdminDb().collection('paymentReceipts').doc(focusPayment).get();
      if (!focused.exists) throw new HttpError(404, 'El comprobante enlazado ya no está disponible.');
      const { receiptDataUrl: _imageData, receiptImageUrl: _imageUrl, ...receipt } = focused.data() as PaymentReceipt;
      receipts.push({ ...receipt, id: focused.id });
    }
    const businesses = snapshot.docs.map((document) => document.data() as Business);
    const allowances = Object.fromEntries(await Promise.all(businesses.map(async business => [business.id, await getResponseQuota(business.id)])));
    return NextResponse.json({ businesses, receipts, settings, allowances }, { headers });
  } catch (error) { return apiError(error); }
}
export async function PATCH(request: Request) {
  try {
    await requireSuperadmin(request);
    if (process.env.AGENDIA_API_RUNTIME === 'independent') {
      if (new URL(request.url).search) throw new HttpError(400, 'Consulta inválida.');
      const input = await readJson(request, adminActionSchema.options[0], 4096);
      const { receipt: { id, status, tenantId } } = await reviewPayment(input.paymentId, input.action, input.rejectionReason);
      return NextResponse.json({ scope: 'agendia', receipt: { id, status, tenantId } }, { headers });
    }
    const input = await readJson(request, adminActionSchema, 32 * 1024);
    if (input.action === 'settings') return NextResponse.json({ settings: await saveSettings(input.settings) }, { headers });
    const result = await reviewPayment(input.paymentId, input.action, input.rejectionReason);
    const allowance = await getResponseQuota(result.business.id).catch(() => undefined);
    return NextResponse.json({ ...result, ...(allowance ? { allowance } : {}) }, { headers });
  } catch (error) { return apiError(error); }
}
