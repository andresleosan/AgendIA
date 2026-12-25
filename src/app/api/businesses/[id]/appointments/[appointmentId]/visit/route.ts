import { NextResponse } from 'next/server';
import { visitCommandSchema } from '@/lib/appointment-visit';
import { independentApi, requireUser } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { updateVisit } from '@/lib/server/appointment-visit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string; appointmentId: string }> };

export async function PATCH(request: Request, context: Context) {
  try {
    if (!independentApi()) throw new HttpError(404, 'Página no disponible.');
    const actor = await requireUser(request);
    const { id, appointmentId } = await context.params;
    if (new URL(request.url).search) throw new HttpError(400, 'Consulta de visita inválida.');
    const command = await readJson(request, visitCommandSchema, 2048);
    const result = await updateVisit(actor, id, appointmentId, command);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return apiError(error); }
}
