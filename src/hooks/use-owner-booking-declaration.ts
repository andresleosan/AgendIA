"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, errorMessage } from '@/lib/client/api';
import { validateBookingAdmission } from '@/lib/client/booking-admission';
import { BOOKING_DECLARATION_TEXT_VERSION } from '@/lib/booking-declaration';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';

export type OwnerBookingDeclarationView = {
  capability: BookingAdmissionCapability;
  origin: 'owner' | 'admin' | null;
  declaration: { textVersion: string; receiptId: string } | null;
  operation?: {
    requestId: string;
    action: 'declare' | 'withdraw' | 'classify' | 'suspend' | 'resume';
    phase: 'transitioning' | 'applied';
    previousRevision: number;
    targetRevision: number;
    occurredAt: number;
    textVersion?: string;
  };
  outcome?: 'applied' | 'pending';
};

export type OwnerBookingDeclarationController = {
  view: OwnerBookingDeclarationView | null;
  loading: boolean;
  error: string | null;
  pending: boolean;
  declare: () => Promise<void>;
  withdraw: () => Promise<void>;
  refresh: () => Promise<void>;
};

export function useOwnerBookingDeclaration(
  uid: string | undefined,
  authEpoch: number,
  businessId: string | undefined,
  onUpdated?: () => void,
): OwnerBookingDeclarationController {
  const sessionKey = uid && businessId ? JSON.stringify([uid, authEpoch, businessId]) : null;
  const activeSession = useRef(sessionKey);
  activeSession.current = sessionKey;

  const generation = useRef(0);
  const inFlight = useRef(false);
  const command = useRef<{ action: 'declare' | 'withdraw'; revision: number; requestId: string } | null>(null);

  const [view, setView] = useState<OwnerBookingDeclarationView | null>(null);
  const [loading, setLoading] = useState(Boolean(sessionKey));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const fetchView = useCallback(async (key: string, currentUid: string, currentBusinessId: string, signal?: AbortSignal) => {
    const gen = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<OwnerBookingDeclarationView>(
        `/api/businesses/${encodeURIComponent(currentBusinessId)}/booking-declaration`,
        { signal },
        currentUid
      );
      if (activeSession.current === key && generation.current === gen) {
        validateBookingAdmission(data.capability);
        setView(data);
        setError(null);
      }
    } catch (cause) {
      if (signal?.aborted) return;
      if (activeSession.current === key && generation.current === gen) {
        setError(errorMessage(cause));
      }
    } finally {
      if (activeSession.current === key && generation.current === gen) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setView(null);
    setError(null);
    setPending(false);
    inFlight.current = false;
    command.current = null;

    if (!sessionKey || !uid || !businessId) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    void fetchView(sessionKey, uid, businessId, controller.signal);

    return () => {
      controller.abort();
      generation.current++;
    };
  }, [sessionKey, uid, businessId, fetchView]);

  async function submit(action: 'declare' | 'withdraw') {
    if (inFlight.current || loading || !uid || !businessId || !view || !sessionKey) return;
    const revision = view.capability.revision;
    if (command.current?.action !== action || command.current.revision !== revision) {
      command.current = { action, revision, requestId: crypto.randomUUID() };
    }
    inFlight.current = true;
    const gen = ++generation.current;
    const isCurrent = () => activeSession.current === sessionKey && generation.current === gen;
    setPending(true);
    setError(null);
    try {
      const result = await apiFetch<OwnerBookingDeclarationView>(
        '/api/businesses/' + encodeURIComponent(businessId) + '/booking-declaration',
        {
          method: 'PATCH',
          body: JSON.stringify({
            action,
            requestId: command.current.requestId,
            expectedRevision: revision,
            ...(action === 'declare' ? { textVersion: BOOKING_DECLARATION_TEXT_VERSION } : {}),
          }),
        },
        uid,
        isCurrent,
      );
      if (!isCurrent()) return;
      validateBookingAdmission(result.capability);
      command.current = null;
      setView(result);
      onUpdated?.();
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
    } finally {
      if (isCurrent()) {
        inFlight.current = false;
        setPending(false);
      }
    }
  }

  async function refresh() {
    if (inFlight.current || !sessionKey || !uid || !businessId) return;
    await fetchView(sessionKey, uid, businessId);
    if (activeSession.current === sessionKey) onUpdated?.();
  }

  return { view, loading, error, pending, declare: () => submit('declare'), withdraw: () => submit('withdraw'), refresh };
}
