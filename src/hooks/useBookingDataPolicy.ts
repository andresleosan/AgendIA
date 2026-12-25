"use client";
import { useApiPoll } from '@/lib/client/use-api-poll';
import { apiFetch } from '@/lib/client/api';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';
import { validateBookingAdmission } from '@/lib/client/booking-admission';

export function useBookingDataPolicy(uid: string | undefined, businessId: string | undefined) {
  const poll = useApiPoll<BookingAdmissionCapability>(uid && businessId ? JSON.stringify([uid, businessId]) : null, async signal => {
    const value = await apiFetch<BookingAdmissionCapability>(`/api/businesses/${encodeURIComponent(businessId!)}/booking-policy`, { signal }, uid);
    return validateBookingAdmission(value);
  });
  return { capability: poll.value, loading: poll.loading, error: poll.error, ready: Boolean(poll.value && !poll.loading && !poll.error), refresh: poll.refresh };
}
