"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth-provider';
import { apiFetch, ApiError, errorMessage } from '@/lib/client/api';
import {
  EXTERNAL_REMINDER_NOTICE_VERSION,
  externalReminderSaveResultSchema,
  parseExternalReminderResponse,
  externalReminderSettingsCommandCanonicalString,
  externalReminderSettingsViewSchema,
  type ExternalReminderSaveResult,
  type ExternalReminderSettingsCommand,
  type ExternalReminderSettingsView,
} from '../../shared/external-appointment-reminders';

export type OwnerExternalReminderSettingsHookState = 'loading' | 'ready' | 'error' | 'saving' | 'uncertain';

export type OwnerExternalReminderSettingsController = {
  state: OwnerExternalReminderSettingsHookState;
  value: ExternalReminderSettingsView | null;
  error: string | null;
  message: string | null;
  pendingAction: 'enable' | 'disable' | null;
  refresh: () => Promise<void>;
  save: (input: { enabled: boolean; reviewed: boolean; noticeVersion?: string }) => Promise<void>;
  inspectPending: () => Promise<void>;
  retryPending: () => Promise<void>;
};

type Snapshot = {
  key: string;
  state: OwnerExternalReminderSettingsHookState;
  value: ExternalReminderSettingsView | null;
  error: string | null;
  message: string | null;
  pendingAction: 'enable' | 'disable' | null;
};

type PendingWrite = {
  command: ExternalReminderSettingsCommand;
  body: string;
  hash: string;
  active: boolean;
  ambiguous: boolean;
};

const resultSchema = externalReminderSaveResultSchema(externalReminderSettingsViewSchema);

const blank = (key: string, enabled: boolean): Snapshot => ({
  key,
  state: enabled ? 'loading' : 'error',
  value: null,
  error: null,
  message: null,
  pendingAction: null,
});

export function useOwnerExternalReminderSettings(input: {
  businessId: string;
  uid: string;
  enabled: boolean;
  authEpoch?: number;
  available?: boolean;
}): OwnerExternalReminderSettingsController {
  const auth = useAuth();
  const effectiveAuthEpoch = input.authEpoch ?? auth.authEpoch;
  const key = JSON.stringify([input.businessId, input.uid, effectiveAuthEpoch, input.enabled]);
  const current = useRef({ input, auth, effectiveAuthEpoch, key });
  current.current = { input, auth, effectiveAuthEpoch, key };

  const [snapshot, setSnapshot] = useState<Snapshot>(() => blank(key, input.enabled));
  const stateRef = useRef(snapshot);
  const pending = useRef<PendingWrite | null>(null);
  const denied = useRef<string | null>(null);
  const mounted = useRef(true);
  const reading = useRef<{ cancel: () => void } | null>(null);
  const generation = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  const publish = useCallback((next: Snapshot) => {
    stateRef.current = next;
    setSnapshot(next);
  }, []);

  const valid = useCallback((expected: string) => {
    const c = current.current;
    return mounted.current
      && c.key === expected
      && c.input.enabled
      && denied.current !== expected
      && Boolean(c.input.businessId && c.input.uid)
      && c.auth.user?.uid === c.input.uid
      && c.auth.authEpoch === c.effectiveAuthEpoch
      && c.auth.isCurrentSession(c.input.uid, c.effectiveAuthEpoch);
  }, []);

  const purge = useCallback((expected: string) => {
    if (current.current.key !== expected) return;
    denied.current = expected;
    generation.current++;
    reading.current?.cancel();
    reading.current = null;
    pending.current = null;
    publish({ ...blank(expected, false), state: 'error', error: 'Ya no tienes acceso a esta información.' });
  }, [publish]);

  const adopt = useCallback((result: ExternalReminderSaveResult<ExternalReminderSettingsView>, expected: string, proofRequired: boolean) => {
    if (result.current.businessId !== current.current.input.businessId) {
      throw new Error('La respuesta corresponde a otro negocio.');
    }
    const operation = pending.current;
    if (operation && result.applied) {
      if (
        !operation.hash
        || result.applied.requestId !== operation.command.requestId
        || result.applied.commandFingerprint !== operation.hash
        || result.applied.revision !== operation.command.expectedRevision + 1
      ) {
        throw new Error('No se pudo verificar el recibo del cambio.');
      }
      generation.current++;
      reading.current?.cancel();
      reading.current = null;
      pending.current = null;
      const superseded = result.applied.revision < result.current.revision;
      publish({
        ...stateRef.current,
        key: expected,
        state: 'ready',
        value: result.current,
        error: null,
        pendingAction: null,
        message: superseded
          ? 'La configuración se guardó; después hubo otra modificación. Se cargó el estado actual.'
          : result.current.enabled
            ? 'Oferta de recordatorios por correo habilitada.'
            : 'Oferta de recordatorios por correo deshabilitada.',
      });
      return;
    }
    if (operation) {
      if (proofRequired) throw new Error('Falta el recibo del guardado.');
      publish({
        ...stateRef.current,
        key: expected,
        state: operation.active ? 'saving' : 'uncertain',
        error: null,
        message: 'Aún no hay recibo. La ausencia no demuestra que el guardado falló.',
      });
      return;
    }
    publish({
      ...stateRef.current,
      key: expected,
      state: 'ready',
      value: result.current,
      error: null,
      pendingAction: null,
    });
  }, [publish]);

  const load = useCallback(async () => {
    const c = current.current;
    const expected = c.key;
    if (!valid(expected) || reading.current) return;
    const epoch = ++generation.current;
    const abort = new AbortController();
    let finished = false;
    let cancel!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      cancel = () => {
        abort.abort();
        reject(new Error('La consulta superó el tiempo de espera. Inténtalo de nuevo.'));
      };
    });
    const request = { cancel };
    reading.current = request;
    const owns = () => !finished && valid(expected) && generation.current === epoch && reading.current === request;
    const timer = setTimeout(cancel, 10000);
    timers.current.add(timer);
    const operation = pending.current;
    if (!operation && stateRef.current.state !== 'saving' && stateRef.current.state !== 'uncertain') {
      publish({ ...stateRef.current, key: expected, state: 'loading', error: null });
    }
    try {
      const query = operation ? `?requestId=${encodeURIComponent(operation.command.requestId)}` : '';
      const raw = await Promise.race([
        apiFetch<unknown>(
          `/api/businesses/${encodeURIComponent(c.input.businessId)}/external-reminders/settings${query}`,
          { signal: abort.signal },
          c.input.uid,
          owns,
          status => {
            if ((status === 401 || status === 403) && owns()) purge(expected);
          },
        ),
        canceled,
      ]);
      if (owns()) adopt(parseExternalReminderResponse(resultSchema, raw), expected, false);
    } catch (error) {
      if (owns()) {
        publish({
          ...stateRef.current,
          key: expected,
          state: pending.current ? (pending.current.active ? 'saving' : 'uncertain') : 'error',
          error: errorMessage(error),
        });
      }
    } finally {
      finished = true;
      clearTimeout(timer);
      timers.current.delete(timer);
      if (reading.current === request) reading.current = null;
    }
  }, [adopt, publish, purge, valid]);

  useEffect(() => {
    mounted.current = true;
    denied.current = null;
    pending.current = null;
    reading.current?.cancel();
    reading.current = null;
    publish(blank(key, input.enabled));
    void load();
    return () => {
      mounted.current = false;
      generation.current++;
      reading.current?.cancel();
      reading.current = null;
      for (const timer of timers.current) clearTimeout(timer);
      timers.current.clear();
    };
  }, [key, input.enabled, load, publish]);

  const send = useCallback(async (operation: PendingWrite) => {
    const c = current.current;
    const expected = c.key;
    if (!valid(expected) || pending.current !== operation || operation.active || !operation.hash) return;
    operation.active = true;
    publish({
      ...stateRef.current,
      key: expected,
      state: 'saving',
      error: null,
      message: null,
      pendingAction: operation.command.enabled ? 'enable' : 'disable',
    });
    const owns = () => valid(expected) && pending.current === operation;
    const timer = setTimeout(() => {
      if (owns()) {
        publish({
          ...stateRef.current,
          message: 'El guardado está demorando. Sigue en curso; puedes consultar su recibo.',
        });
      }
    }, 20000);
    timers.current.add(timer);
    try {
      const raw = await apiFetch<unknown>(
        `/api/businesses/${encodeURIComponent(c.input.businessId)}/external-reminders/settings`,
        { method: 'PATCH', body: operation.body },
        c.input.uid,
        owns,
        status => {
          if ((status === 401 || status === 403) && owns()) purge(expected);
        },
      );
      if (owns()) adopt(parseExternalReminderResponse(resultSchema, raw), expected, true);
    } catch (error) {
      if (!owns()) return;
      const definitive =
        error instanceof ApiError
        && [400, 402, 409, 413, 415, 428].includes(error.status)
        && !operation.ambiguous;
      if (definitive) pending.current = null;
      else operation.ambiguous = true;
      publish({
        ...stateRef.current,
        key: expected,
        state: definitive ? 'error' : 'uncertain',
        pendingAction: definitive ? null : operation.command.enabled ? 'enable' : 'disable',
        error: errorMessage(error),
        message: null,
      });
    } finally {
      operation.active = false;
      clearTimeout(timer);
      timers.current.delete(timer);
    }
  }, [adopt, publish, purge, valid]);

  const save = useCallback(async (saveInput: { enabled: boolean; reviewed: boolean; noticeVersion?: string }) => {
    const c = current.current;
    const expected = c.key;
    const currentSnapshot = stateRef.current;
    if (
      !valid(expected)
      || c.input.available === false
      || currentSnapshot.key !== expected
      || !currentSnapshot.value
      || pending.current
      || currentSnapshot.state === 'saving'
      || currentSnapshot.state === 'uncertain'
    ) {
      return;
    }
    const command: ExternalReminderSettingsCommand = {
      requestId: crypto.randomUUID(),
      expectedRevision: currentSnapshot.value.revision,
      enabled: saveInput.enabled,
      noticeVersion: saveInput.noticeVersion ?? EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: saveInput.reviewed,
    };
    const body = JSON.stringify(command);
    const operation: PendingWrite = { command, body, hash: '', active: false, ambiguous: false };
    pending.current = operation;
    publish({
      ...currentSnapshot,
      state: 'saving',
      error: null,
      message: null,
      pendingAction: command.enabled ? 'enable' : 'disable',
    });
    try {
      const bytes = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(externalReminderSettingsCommandCanonicalString(command)),
      );
      if (!valid(expected) || pending.current !== operation) return;
      operation.hash = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      await send(operation);
    } catch (error) {
      if (valid(expected) && pending.current === operation) {
        pending.current = null;
        publish({
          ...stateRef.current,
          state: 'error',
          pendingAction: null,
          error: errorMessage(error),
        });
      }
    }
  }, [publish, send, valid]);

  const inspectPending = useCallback(async () => {
    await load();
  }, [load]);

  const retryPending = useCallback(async () => {
    if (pending.current && !pending.current.active) {
      await send(pending.current);
    }
  }, [send]);

  const effective: Snapshot =
    snapshot.key === key && valid(key)
      ? snapshot
      : {
          ...blank(key, input.enabled),
          state: 'error',
          error: denied.current === key ? 'Ya no tienes acceso a esta información.' : null,
        };

  return {
    state: effective.state,
    value: effective.value,
    error: effective.error,
    message: effective.message,
    pendingAction: effective.pendingAction,
    refresh: load,
    save,
    inspectPending,
    retryPending,
  };
}
