import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import { documentIdSchema } from '@/lib/server/schemas';
import { apiError, HttpError } from '@/lib/server/http';
import { readExternalReminderStatus } from '@/lib/server/external-reminder-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

function parseAppointmentIdQuery(url: string): string {
  const params = new URL(url).searchParams;
  const keys = [...params.keys()];
  const values = params.getAll('appointmentId');
  if (keys.some(key => key !== 'appointmentId') || values.length !== 1) {
    throw new HttpError(400, 'Consulta inválida.');
  }
  return documentIdSchema.parse(values[0]);
}

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    const appointmentId = parseAppointmentIdQuery(request.url);
    return NextResponse.json(await readExternalReminderStatus(user, id, appointmentId), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(error);
  }
}
