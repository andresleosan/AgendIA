import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { requireSuperadmin } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { settingsSchema } from '@/lib/server/schemas';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const accounts = settingsSchema.shape.bankAccounts.refine(items => new Set(items.map(item => item.id)).size === items.length);
const inputSchema = z.object({ expectedRevision: revision, bankAccounts: accounts }).strict();

async function authorize(request: Request) {
  if (process.env.AGENDIA_API_RUNTIME !== 'independent') throw new HttpError(404, 'No disponible.');
  const admin = await requireSuperadmin(request);
  if (new URL(request.url).search) throw new HttpError(400, 'Consulta inválida.');
  return admin;
}
function view(settings: Record<string, unknown> | undefined, metadata: Record<string, unknown> | undefined) {
  const current = revision.safeParse(metadata === undefined ? 0 : metadata.revision);
  const list = accounts.safeParse(settings?.bankAccounts ?? []);
  if (!current.success || !list.success || (settings === undefined && metadata !== undefined)) {
    throw new HttpError(503, 'No se pueden verificar los medios de pago.');
  }
  return { scope: 'agendia', revision: current.data, bankAccounts: list.data };
}

async function paymentAccounts(request: Request, write: boolean) {
  try {
    const admin = await authorize(request);
    const input = write ? await readJson(request, inputSchema, 32 * 1024) : null;
    const db = getAdminDb();
    const settings = db.collection('platformSettings').doc('main');
    const metadata = db.collection('serverSettings').doc('agendiaPaymentAccounts');
    const result = await db.runTransaction(async tx => {
      const [current, record] = await Promise.all([tx.get(settings), tx.get(metadata)]);
      const before = view(current.data(), record.data());
      if (!input) return before;
      if (input.expectedRevision !== before.revision) throw new HttpError(409, 'Los medios de pago cambiaron. Vuelve a consultarlos.');
      for (const account of input.bankAccounts) {
        const previous = before.bankAccounts.find(item => item.id === account.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(account)) throw new HttpError(409, 'Un medio modificado requiere un identificador nuevo.');
      }
      const next = before.revision + 1;
      tx.set(settings, { ...current.data(), companyName: 'AgendIA', bankAccounts: input.bankAccounts });
      tx.set(metadata, { revision: next, updatedBy: admin.uid, updatedAt: Date.now() });
      return { scope: 'agendia', revision: next, bankAccounts: input.bankAccounts };
    });
    return NextResponse.json(result, { headers });
  } catch (error) { return apiError(error); }
}

export async function GET(request: Request) { return paymentAccounts(request, false); }
export async function PATCH(request: Request) { return paymentAccounts(request, true); }
