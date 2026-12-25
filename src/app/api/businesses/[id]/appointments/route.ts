import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import { apiError, HttpError, readJson } from '@/lib/server/http';
import { blockSchema, cancelSchema, dateKeySchema, documentIdSchema } from '@/lib/server/schemas';
import { createManualBlock, readAppointments } from '@/lib/server/bookings';
import { clientCancelCommandSchema, ownerCancelCommandSchema } from '@/lib/appointment-cancellation';
import { cancelClientAppointment, cancelLegacyAppointment, cancelOwnerAppointment } from '@/lib/server/appointment-cancellation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'no-store' };
export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    const parameters = new URL(request.url).searchParams;
    if ([...parameters.keys()].some(key => !['date', 'view'].includes(key)) || parameters.getAll('date').length > 1 || parameters.getAll('view').length > 1) throw new HttpError(400, 'Consulta de citas inválida.');
    if (parameters.has('view')) {
      if (parameters.get('view') !== 'mine' || parameters.has('date')) throw new HttpError(400, 'Consulta de citas inválida.');
      throw new HttpError(409, 'Actualiza la página para consultar tus citas por páginas.', 'CLIENT_APPOINTMENTS_UPGRADE_REQUIRED');
    }
    const dateKey = dateKeySchema.parse(parameters.get('date'));
    return NextResponse.json({ appointments: await readAppointments(id, dateKey, user), serverNow: Date.now() }, { headers });
  } catch (error) { return apiError(error); }
}
export async function POST(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    const input = await readJson(request, blockSchema);
    return NextResponse.json({ appointment: await createManualBlock(user, id, input) }, { status: 201, headers });
  } catch (error) { return apiError(error); }
}
export async function PATCH(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const id = documentIdSchema.parse((await context.params).id);
    if (new URL(request.url).search) throw new HttpError(400, 'Consulta de cancelación inválida.');
    const input = await readJson(request, cancelSchema.or(clientCancelCommandSchema).or(ownerCancelCommandSchema), 4096);
    const result = 'reviewed' in input
      ? await cancelOwnerAppointment(user, id, input)
      : 'expectedStartAt' in input
        ? { appointment: await cancelClientAppointment(user, id, input) }
        : { appointment: await cancelLegacyAppointment(user, id, input.appointmentId) };
    return NextResponse.json(result, { headers });
  } catch (error) { return apiError(error); }
}
