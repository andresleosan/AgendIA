"use client";

import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { apiFetch } from '@/lib/client/api';
import { bookingTimeFingerprintSchema, bookingTimePolicySchema, type BookingTimePolicy } from '@/lib/booking-time-rules';
import { createBookingClock, type BookingClock } from '@/lib/client/booking-clock';

const envelope = z.object({
  businessId: z.string(),
  policy: bookingTimePolicySchema,
  policyFingerprint: bookingTimeFingerprintSchema,
  serverNow: z.number().int().positive(),
}).strict();

type ReadState = {
  scope: object;
  summary: { policy: BookingTimePolicy; clock: BookingClock } | null;
  loading: boolean;
  error: string | null;
};

export function useBookingTimeSummary(uid: string | undefined, businessId: string, enabled = true) {
  const scope = useMemo(() => ({ uid, businessId, enabled }), [uid, businessId, enabled]);
  const [state, setState] = useState<ReadState | null>(null);
  const active = Boolean(uid && businessId && enabled);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted;
    const fail = () => {
      if (!current()) return;
      controller.abort();
      setState({ scope, loading: false, summary: null, error: 'No pudimos comprobar los plazos. Cierra y abre este apartado para volver a consultar.' });
    };
    const timer = setTimeout(fail, 10_000);
    void apiFetch<unknown>(`/api/businesses/${encodeURIComponent(businessId)}/booking-time-rules/summary`, {
      method: 'GET', cache: 'no-store', signal: controller.signal,
    }, uid, current).then(raw => {
      if (!current()) return;
      const parsed = envelope.safeParse(raw);
      if (!parsed.success || parsed.data.businessId !== businessId) return fail();
      const clock = createBookingClock(parsed.data.serverNow);
      if (!clock) return fail();
      setState({ scope, loading: false, error: null, summary: { policy: parsed.data.policy, clock } });
    }).catch(fail).finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); };
  }, [scope, active, uid, businessId]);
  return state?.scope === scope ? state : { loading: active, error: null, summary: null };
}
