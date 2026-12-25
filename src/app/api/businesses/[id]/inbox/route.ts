import { NextResponse } from 'next/server';
import { inboxActionSchema, inboxPageSchema, inboxQuerySchema, inboxResultSchema } from '@/lib/business-inbox';
import { independentApi, requireUser } from '@/lib/server/auth';
import { acknowledgeInboxMessage, actOnBusinessInbox, readBusinessInbox } from '@/lib/server/business-inbox';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { documentIdSchema } from '@/lib/server/schemas';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };
const invalid = () => new HttpError(400, 'Consulta de bandeja inválida.');
async function scope(request: Request, context: Context) {
  if (!independentApi()) throw new HttpError(404, 'Página no disponible.');
  const user = await requireUser(request);
  const id = documentIdSchema.parse((await context.params).id);
  return { user, id, query: new URL(request.url).searchParams };
}

export async function GET(request: Request, context: Context) {
  try {
    const { user, id, query } = await scope(request, context);
    if (new Set(query.keys()).size !== query.size) throw invalid();
    const values = Object.fromEntries(query);
    if (values.before !== undefined && !/^[1-9]\d{0,15}$/.test(values.before)) throw invalid();
    const input = inboxQuerySchema.parse({ ...values, ...(values.before ? { before: Number(values.before) } : {}) });
    const result = await readBusinessInbox(user, id, input);
    return NextResponse.json(inboxPageSchema.parse(result), { headers });
  } catch (error) { return apiError(error); }
}

export async function POST(request: Request, context: Context) {
  try {
    const { user, id, query } = await scope(request, context);
    if (query.size) throw invalid();
    const action = await readJson(request, inboxActionSchema, 8192);
    const saved = inboxResultSchema.parse(await actOnBusinessInbox(user, id, action));
    if (action.kind === 'send' && !saved.replayed && saved.thread?.state === 'assistant') {
      // This local acknowledgement is optional. A concurrent takeover must win over a stale reply.
      try { await acknowledgeInboxMessage(id, saved.thread.id, saved.thread.revision); }
      catch { /* A saved client message is still a success. Never send it twice. */ }
    }
    return NextResponse.json(saved, { headers });
  } catch (error) { return apiError(error); }
}
