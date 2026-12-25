import { act, createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useExternalReminderPreference } from '@/hooks/useExternalReminderPreference';
import { useOwnerExternalReminderSettings } from '@/hooks/useOwnerExternalReminderSettings';
import {
  EXTERNAL_REMINDER_NOTICE_VERSION,
  externalReminderPreferenceCommandCanonicalString,
  externalReminderSettingsCommandCanonicalString,
  type ExternalReminderPreferenceCommand,
  type ExternalReminderPreferenceView,
  type ExternalReminderPublicStatus,
  type ExternalReminderSaveResult,
  type ExternalReminderSettingsCommand,
  type ExternalReminderSettingsView,
} from '../shared/external-appointment-reminders';

const authState = vi.hoisted(() => ({
  uid: 'demo-client',
  epoch: 1,
}));

vi.mock('@/components/auth-provider', () => ({
  useAuth: () => ({
    user: { uid: authState.uid },
    authEpoch: authState.epoch,
    isCurrentSession: (uid: string, epoch: number) => uid === authState.uid && epoch === authState.epoch,
  }),
}));

vi.mock('@/lib/firebase/client', () => ({
  getFirebaseClient: () => ({
    auth: {
      currentUser: {
        uid: authState.uid,
        getIdToken: async () => 'demo-token',
      },
    },
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FIXED_NOW = Date.parse('2030-01-01T12:00:00Z');

const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function preferenceView(overrides: Partial<ExternalReminderPreferenceView> = {}): ExternalReminderPreferenceView {
  return {
    businessId: 'demo-general',
    enabled: false,
    revision: 0,
    status: 'disabled',
    suspendReason: null,
    channel: 'email',
    purpose: 'appointment_reminder',
    offsetMinutes: 1440,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    maskedEmail: 'c***e@example.test',
    emailVerified: true,
    ownerOfferEnabled: true,
    infraReady: true,
    eligible: true,
    canEnable: true,
    canDisable: false,
    updatedAt: null,
    ...overrides,
  };
}

function settingsView(overrides: Partial<ExternalReminderSettingsView> = {}): ExternalReminderSettingsView {
  return {
    businessId: 'demo-general',
    enabled: false,
    revision: 0,
    status: 'disabled',
    suspendReason: null,
    infraReady: true,
    eligible: true,
    canEnable: true,
    canDisable: false,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    updatedAt: null,
    ...overrides,
  };
}

function preferenceApplied(
  command: ExternalReminderPreferenceCommand,
  currentOverrides: Partial<ExternalReminderPreferenceView> = {},
): ExternalReminderSaveResult<ExternalReminderPreferenceView> {
  const revision = command.expectedRevision + 1;
  return {
    applied: {
      requestId: command.requestId,
      revision,
      commandFingerprint: createHash('sha256')
        .update(externalReminderPreferenceCommandCanonicalString(command))
        .digest('hex'),
    },
    current: preferenceView({
      enabled: command.enabled,
      revision,
      status: command.enabled ? 'active' : 'disabled',
      canDisable: command.enabled,
      updatedAt: FIXED_NOW,
      ...currentOverrides,
    }),
    replayed: false,
  };
}

function settingsApplied(
  command: ExternalReminderSettingsCommand,
  currentOverrides: Partial<ExternalReminderSettingsView> = {},
): ExternalReminderSaveResult<ExternalReminderSettingsView> {
  const revision = command.expectedRevision + 1;
  return {
    applied: {
      requestId: command.requestId,
      revision,
      commandFingerprint: createHash('sha256')
        .update(externalReminderSettingsCommandCanonicalString(command))
        .digest('hex'),
    },
    current: settingsView({
      enabled: command.enabled,
      revision,
      status: command.enabled ? 'active' : 'disabled',
      canDisable: command.enabled,
      updatedAt: FIXED_NOW,
      ...currentOverrides,
    }),
    replayed: false,
  };
}

describe('useExternalReminderPreference & useOwnerExternalReminderSettings', () => {
  let tree: ReactTestRenderer | undefined;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    authState.uid = 'demo-client';
    authState.epoch = 1;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (_algorithm, data) => {
      const bytes = createHash('sha256').update(new Uint8Array(data as ArrayBuffer)).digest();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });
  });

  afterEach(async () => {
    await act(async () => tree?.unmount());
    tree = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('transitions loading -> ready, enforces 10s GET timeout, and ignores late GET response', async () => {
    const firstGet = deferred<Response>();
    fetchMock.mockReturnValueOnce(firstGet.promise);

    let controller!: ReturnType<typeof useExternalReminderPreference>;
    function Harness() {
      controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return null;
    }

    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(controller.state).toBe('loading');
    expect(controller.value).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(controller.state).toBe('error');
    expect(controller.value).toBeNull();
    expect(controller.error).toBeTruthy();

    await act(async () => {
      firstGet.resolve(reply({ applied: null, current: preferenceView(), replayed: false }));
    });
    expect(controller.state).toBe('error');
    expect(controller.value).toBeNull();

    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: preferenceView(), replayed: false }));
    await act(async () => {
      await controller.refresh();
    });
    expect(controller.state).toBe('ready');
    expect(controller.value?.businessId).toBe('demo-general');
  });

  it('rejects malformed or cross-tenant DTOs as error instead of empty state', async () => {
    fetchMock.mockResolvedValueOnce(
      reply({ applied: null, current: preferenceView({ businessId: 'demo-other' }), replayed: false }),
    );
    let controller!: ReturnType<typeof useExternalReminderPreference>;
    function Harness() {
      controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(controller.state).toBe('error');
    expect(controller.value).toBeNull();
  });

  it('shows 20s slow-write notice without aborting, freezes requestId/body/hash on unknown, and reconciles exact replay after later disable', async () => {
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: preferenceView(), replayed: false }));
    let controller!: ReturnType<typeof useExternalReminderPreference>;
    function Harness() {
      controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(controller.state).toBe('ready');

    const putPending = deferred<Response>();
    let sentBody = '';
    fetchMock.mockImplementationOnce(async (_url, init) => {
      sentBody = String(init?.body);
      return putPending.promise;
    });

    let savePromise!: Promise<void>;
    await act(async () => {
      savePromise = controller.save({ enabled: true, reviewed: true });
    });
    expect(controller.state).toBe('saving');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(controller.state).toBe('saving');
    expect(controller.message).toBeTruthy();

    await act(async () => {
      putPending.reject(new Error('Network drop'));
      await savePromise;
    });
    expect(controller.state).toBe('uncertain');

    const parsedSent = JSON.parse(sentBody) as ExternalReminderPreferenceCommand;
    expect(parsedSent).not.toHaveProperty('uid');
    expect(parsedSent).not.toHaveProperty('email');
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/api/businesses/demo-general/external-reminders/preference'))).toBe(true);

    // Attempting a new envelope while uncertain must be blocked.
    await act(async () => {
      await controller.save({ enabled: false, reviewed: true });
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

    // GET without receipt keeps uncertain (absence does not prove failure).
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: preferenceView(), replayed: false }));
    await act(async () => {
      await controller.inspectPending();
    });
    expect(controller.state).toBe('uncertain');
    expect(controller.message).toContain('ausencia');
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain(`requestId=${encodeURIComponent(parsedSent.requestId)}`);

    // GET with mismatched fingerprint refuses to resolve.
    fetchMock.mockResolvedValueOnce(
      reply({
        ...preferenceApplied(parsedSent),
        applied: {
          requestId: parsedSent.requestId,
          revision: 1,
          commandFingerprint: 'b'.repeat(64),
        },
      }),
    );
    await act(async () => {
      await controller.inspectPending();
    });
    expect(controller.state).toBe('uncertain');

    // Retry sends the exact same byte body; replay after later disable reconciles applied proof and shows disabled state.
    fetchMock.mockImplementationOnce(async (_url, init) => {
      expect(String(init?.body)).toBe(sentBody);
      return reply({
        ...preferenceApplied(parsedSent, {
          enabled: false,
          revision: 2,
          status: 'disabled',
          canDisable: false,
        }),
        replayed: true,
      });
    });
    await act(async () => {
      await controller.retryPending();
    });
    expect(controller.state).toBe('ready');
    expect(controller.value?.enabled).toBe(false);
    expect(controller.value?.revision).toBe(2);
    expect(controller.message).toContain('otra modificación');
  });

  it('does not send on crypto.subtle.digest failure and rechecks scope before sending', async () => {
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: preferenceView(), replayed: false }));
    let input = { businessId: 'demo-general', uid: 'demo-client', enabled: true };
    let controller!: ReturnType<typeof useExternalReminderPreference>;
    function Harness() {
      controller = useExternalReminderPreference(input);
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });

    vi.mocked(crypto.subtle.digest).mockRejectedValueOnce(new Error('Crypto unavailable'));
    await act(async () => {
      await controller.save({ enabled: true, reviewed: true });
    });
    expect(controller.state).toBe('error');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);

    const pendingDigest = deferred<ArrayBuffer>();
    vi.mocked(crypto.subtle.digest).mockReturnValueOnce(pendingDigest.promise);
    let savePromise!: Promise<void>;
    await act(async () => {
      savePromise = controller.save({ enabled: true, reviewed: true });
    });
    input = { ...input, enabled: false };
    await act(async () => {
      tree!.update(createElement(Harness));
    });
    await act(async () => {
      pendingDigest.resolve(new ArrayBuffer(32));
      await savePromise;
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(controller.value).toBeNull();
  });

  it('purges state on 401/403 and on UID/business/authEpoch changes and discards late responses', async () => {
    authState.uid = 'demo-owner';
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: settingsView(), replayed: false }));
    let input = { businessId: 'demo-general', uid: 'demo-owner', enabled: true };
    let controller!: ReturnType<typeof useOwnerExternalReminderSettings>;
    function Harness() {
      controller = useOwnerExternalReminderSettings(input);
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(controller.state).toBe('ready');

    const slowPatch = deferred<Response>();
    fetchMock.mockReturnValueOnce(slowPatch.promise);
    let savePromise!: Promise<void>;
    await act(async () => {
      savePromise = controller.save({ enabled: true, reviewed: true });
    });

    // Switch UID / authEpoch while PATCH is in flight.
    authState.uid = 'demo-other-owner';
    authState.epoch = 2;
    input = { businessId: 'demo-general', uid: 'demo-other-owner', enabled: true };
    fetchMock.mockResolvedValueOnce(reply({ error: 'Sin acceso' }, 403));
    await act(async () => {
      tree!.update(createElement(Harness));
    });
    expect(controller.state).toBe('error');
    expect(controller.value).toBeNull();

    await act(async () => {
      slowPatch.resolve(
        reply(
          settingsApplied({
            requestId: 'late_req_12345',
            expectedRevision: 0,
            enabled: true,
            noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
            reviewed: true,
          }),
        ),
      );
      await savePromise;
    });
    expect(controller.value).toBeNull();
    expect(controller.state).toBe('error');
  });

  it('supports owner settings PATCH with exact receipt and definitive 409 conflict reset', async () => {
    authState.uid = 'demo-owner';
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: settingsView(), replayed: false }));
    let controller!: ReturnType<typeof useOwnerExternalReminderSettings>;
    function Harness() {
      controller = useOwnerExternalReminderSettings({ businessId: 'demo-general', uid: 'demo-owner', enabled: true });
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });

    fetchMock.mockImplementationOnce(async (_url, init) => {
      const cmd = JSON.parse(String(init?.body)) as ExternalReminderSettingsCommand;
      expect(init?.method).toBe('PATCH');
      expect(cmd).not.toHaveProperty('uid');
      expect(cmd).not.toHaveProperty('email');
      return reply(settingsApplied(cmd));
    });
    await act(async () => {
      await controller.save({ enabled: true, reviewed: true });
    });
    expect(controller.state).toBe('ready');
    expect(controller.value?.enabled).toBe(true);

    // Definitive 409 before any ambiguous attempt clears pending instead of locking uncertain.
    fetchMock.mockResolvedValueOnce(reply({ error: 'La configuración cambió.' }, 409));
    await act(async () => {
      await controller.save({ enabled: false, reviewed: true });
    });
    expect(controller.state).toBe('error');
    expect(controller.error).toContain('cambió');
  });

  it('queries appointment status only on explicit checkAppointmentStatus call without polling', async () => {
    fetchMock.mockResolvedValueOnce(reply({ applied: null, current: preferenceView(), replayed: false }));
    let controller!: ReturnType<typeof useExternalReminderPreference>;
    function Harness() {
      controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return null;
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const statusReply: ExternalReminderPublicStatus = {
      state: 'accepted',
      currentness: 'current',
      updatedAt: FIXED_NOW,
    };
    fetchMock.mockResolvedValueOnce(reply(statusReply));
    await act(async () => {
      await controller.checkAppointmentStatus('apt-1');
    });
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(
      '/api/businesses/demo-general/external-reminders/status?appointmentId=apt-1',
    );
    expect(controller.appointmentStatuses['apt-1']).toEqual({
      state: 'ready',
      result: statusReply,
    });

    // Rejects unexpected fields (e.g. providerId leakage) via strict Zod schema.
    fetchMock.mockResolvedValueOnce(
      reply({ state: 'accepted', currentness: 'current', updatedAt: FIXED_NOW, providerId: 're_secret' }),
    );
    await act(async () => {
      await controller.checkAppointmentStatus('apt-2');
    });
    expect(controller.appointmentStatuses['apt-2']?.state).toBe('error');
    expect(controller.appointmentStatuses['apt-2']?.error).not.toContain('providerId');

    // A preference change invalidates outstanding status reads without locking their buttons.
    const late = deferred<Response>();
    fetchMock.mockReturnValueOnce(late.promise);
    let waiting!: Promise<void>;
    await act(async () => { waiting = controller.checkAppointmentStatus('apt-1'); });
    expect(controller.appointmentStatuses['apt-1']?.state).toBe('loading');
    fetchMock.mockImplementationOnce(async (_url, init) => reply(preferenceApplied(JSON.parse(String(init?.body)))));
    await act(async () => { await controller.save({ enabled: true, reviewed: true }); });
    await act(async () => {
      late.resolve(reply(statusReply));
      await waiting;
    });
    expect(controller.appointmentStatuses).toEqual({});
  });
});
