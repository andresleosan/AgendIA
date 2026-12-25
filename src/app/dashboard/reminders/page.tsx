"use client";

import { useState } from 'react';
import { AuthGate, useAuth } from '@/components/auth-provider';
import { AppShell, Notice } from '@/components/app-shell';
import { OwnerExternalReminderSettingsPanel } from '@/components/owner-external-reminder-settings-panel';
import { useOwnerExternalReminderSettings } from '@/hooks/useOwnerExternalReminderSettings';
import { useBusiness } from '@/hooks/useBusiness';

function ExternalReminders() {
  const { user, authEpoch } = useAuth();
  const identity = JSON.stringify([user?.uid, authEpoch]);
  const [deniedIdentity, setDeniedIdentity] = useState<string | null>(null);
  const { business, loading, error } = useBusiness({
    onAccessDenied: () => setDeniedIdentity(identity),
  });
  const denied = deniedIdentity === identity;
  const controller = useOwnerExternalReminderSettings({
    businessId: business?.id ?? '',
    uid: user?.uid ?? '',
    authEpoch,
    enabled: Boolean(!denied && business && user && business.ownerUid === user.uid),
    available: !error && !loading,
  });

  if (loading) return <Notice>Verificando tu negocio…</Notice>;
  if (denied || !business || business.ownerUid !== user?.uid || error) {
    return (
      <Notice error>
        {error || 'No se pudo verificar tu negocio. Abre Mi negocio para revisar tu acceso.'}
      </Notice>
    );
  }
  const reviewKey = JSON.stringify([identity, business.id, controller.value?.revision, controller.value?.noticeVersion]);
  return <OwnerExternalReminderSettingsPanel key={reviewKey} controller={controller} />;
}

export default function ExternalRemindersPage() {
  return (
    <AuthGate>
      <AppShell businessNavigationPath="/dashboard/onboarding">
        <ExternalReminders />
      </AppShell>
    </AuthGate>
  );
}
