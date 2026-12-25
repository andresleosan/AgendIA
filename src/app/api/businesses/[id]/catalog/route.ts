import { NextResponse } from 'next/server';
import { serviceArchiveCommandSchema } from '@/lib/service-archive';
import { independentApi, requireUser } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { documentIdSchema } from '@/lib/server/schemas';
import { readServiceCatalog, updateServiceArchive } from '@/lib/server/service-archive';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };

async function scope(request: Request, context: Context) {
  if (!independentApi()) throw new HttpError(404, 'Página no disponible.');
  const user = await requireUser(request);
  if (new URL(request.url).searchParams.size) throw new HttpError(400, 'Consulta de catálogo inválida.');
  return { user, id: documentIdSchema.parse((await context.params).id) };
}

export async function GET(request: Request, context: Context) {
  try {
    const { user, id } = await scope(request, context);
    return NextResponse.json(await readServiceCatalog(user, id), { headers });
  } catch (error) { return apiError(error); }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const { user, id } = await scope(request, context);
    const command = await readJson(request, serviceArchiveCommandSchema, 4096);
    return NextResponse.json(await updateServiceArchive(user, id, command), { headers });
  } catch (error) { return apiError(error); }
}
