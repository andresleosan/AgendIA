"use client";

import { useState } from 'react';
import { AuthGate, useAuth } from '@/components/auth-provider';
import { AppShell, Notice } from '@/components/app-shell';
import { OwnerBookingTimeRulesPanel } from '@/components/owner-booking-time-rules-panel';
import { useBookingTimeRules } from '@/hooks/useBookingTimeRules';
import { useBookingDataPolicy } from '@/hooks/useBookingDataPolicy';
import { useBusiness } from '@/hooks/useBusiness';

function BookingRules() {
  const { user, authEpoch } = useAuth();
  const identity = JSON.stringify([user?.uid, authEpoch]);
  const [denied, setDenied] = useState<string | null>(null);
  const { business, loading, error } = useBusiness({ onAccessDenied: () => setDenied(identity) });
  const enabled = Boolean(identity !== denied && user && business && business.ownerUid === user.uid);
  const { capability, ready } = useBookingDataPolicy(enabled ? user?.uid : undefined, business?.id);
  const controller = useBookingTimeRules({
    uid: user?.uid ?? '', businessId: business?.id ?? '', enabled,
    bookingDataRevision: capability?.revision,
    available: !loading && !error && ready && capability?.dataMode === 'general'
      && capability.admission === 'active' && !capability.representedMinorsEnabled,
  });
  if (loading && !business) return <Notice>Verificando tu negocio…</Notice>;
  if (!enabled || !business || error) return <Notice error>No pudimos confirmar tu acceso al negocio. Vuelve a Mi negocio para revisarlo.</Notice>;
  return <OwnerBookingTimeRulesPanel key={JSON.stringify([identity, business.id])} controller={controller} />;
}

export default function BookingRulesPage() {
  return <AuthGate>
    <AppShell businessNavigationPath="/dashboard/onboarding"><BookingRules /></AppShell>
  </AuthGate>;
}
