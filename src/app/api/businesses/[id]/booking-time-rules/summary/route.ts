import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/auth';
import {
  bookingTimeBusinessIdSchema,
  mapBookingTimeRulesError,
  readClientBookingTimeSummary,
} from '@/lib/server/booking-time-rules';
import { apiError, HttpError } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const businessId = bookingTimeBusinessIdSchema.parse((await context.params).id);
    if (new URL(request.url).search) throw new HttpError(400, 'Consulta inválida.');
    return NextResponse.json(await readClientBookingTimeSummary(user, businessId), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return apiError(mapBookingTimeRulesError(error));
  }
}
