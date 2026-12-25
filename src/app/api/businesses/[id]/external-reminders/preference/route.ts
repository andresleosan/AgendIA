import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import { documentIdSchema } from '@/lib/server/schemas';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { parseOptionalExternalReminderRequestId, readExternalReminderPreference, saveExternalReminderPreference } from '@/lib/server/external-reminder-preferences';
import { externalReminderPreferenceCommandSchema } from '../../../../../../../shared/external-appointment-reminders';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    const requestId = parseOptionalExternalReminderRequestId(request.url);
    return NextResponse.json(await readExternalReminderPreference(user, id, requestId), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(error);
  }
}

export async function PUT(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    if (new URL(request.url).search) throw new HttpError(400, 'Consulta inválida.');
    const input = await readJson(request, externalReminderPreferenceCommandSchema, 4096);
    return NextResponse.json(await saveExternalReminderPreference(user, id, input), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(error);
  }
}
