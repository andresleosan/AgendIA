import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import { apiError, HttpError } from '@/lib/server/http';
import { readOwnerCancellation } from '@/lib/server/appointment-cancellation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; appointmentId: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const { id, appointmentId } = await context.params;
    const query = new URL(request.url).searchParams;
    const requestId = query.get('requestId');
    if (!requestId || query.size !== 1) throw new HttpError(400, 'Consulta de cancelación inválida.');
    const result = await readOwnerCancellation(user, id, appointmentId, requestId);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return apiError(error); }
}
