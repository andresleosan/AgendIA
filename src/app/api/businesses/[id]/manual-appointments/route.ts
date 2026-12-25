import { NextResponse } from 'next/server';
import { manualCommandSchema, manualRequestId, manualSelectionSchema } from '@/lib/manual-appointment';
import { independentApi, requireUser } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { createManualAppointment, previewManualAppointment, readManualReceipt } from '@/lib/server/manual-appointment';
import { documentIdSchema } from '@/lib/server/schemas';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };
const invalid = () => new HttpError(400, 'Consulta de cita manual inválida.');

async function scope(request: Request, context: Context) {
  if (!independentApi()) throw new HttpError(404, 'Página no disponible.');
  const user = await requireUser(request);
  const id = documentIdSchema.parse((await context.params).id);
  return { user, id, query: new URL(request.url).searchParams };
}

export async function GET(request: Request, context: Context) {
  try {
    const { user, id, query } = await scope(request, context);
    if (query.has('requestId')) {
      if (query.size !== 1) throw invalid();
      const receipt = await readManualReceipt(user, id, manualRequestId.parse(query.get('requestId')));
      return NextResponse.json({ receipt }, { headers });
    }
    if (new Set(query.keys()).size !== query.size) throw invalid();
    const selection = manualSelectionSchema.parse(Object.fromEntries(query));
    return NextResponse.json(await previewManualAppointment(user, id, selection), { headers });
  } catch (error) { return apiError(error); }
}

export async function POST(request: Request, context: Context) {
  try {
    const { user, id, query } = await scope(request, context);
    if (query.size) throw invalid();
    const command = await readJson(request, manualCommandSchema, 4096);
    return NextResponse.json(await createManualAppointment(user, id, command), { headers });
  } catch (error) { return apiError(error); }
}
