import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import {
  BOOKING_TIME_POLICY_MAX_COMMAND_BYTES,
  bookingTimeBusinessIdSchema,
  bookingTimePolicyCommandSchema,
  bookingTimeRequestIdSchema,
  mapBookingTimeRulesError,
  readOwnerBookingTimePolicy,
  saveOwnerBookingTimePolicy,
} from '@/lib/server/booking-time-rules';
import { apiError, HttpError, readJson } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const businessId = bookingTimeBusinessIdSchema.parse((await context.params).id);
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some((key) => key !== 'requestId') || query.getAll('requestId').length > 1) {
      throw new HttpError(400, 'Consulta inválida.');
    }
    const requestId = query.has('requestId')
      ? bookingTimeRequestIdSchema.parse(query.get('requestId'))
      : undefined;
    return NextResponse.json(await readOwnerBookingTimePolicy(user, businessId, requestId), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(mapBookingTimeRulesError(error));
  }
}

export async function PUT(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const businessId = bookingTimeBusinessIdSchema.parse((await context.params).id);
    if (new URL(request.url).search) throw new HttpError(400, 'Consulta inválida.');
    const command = await readJson(request, bookingTimePolicyCommandSchema, BOOKING_TIME_POLICY_MAX_COMMAND_BYTES);
    return NextResponse.json(await saveOwnerBookingTimePolicy(user, businessId, command), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(mapBookingTimeRulesError(error));
  }
}
