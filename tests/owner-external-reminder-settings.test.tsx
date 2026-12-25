import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ExternalRemindersPage from '@/app/dashboard/reminders/page';
import { BusinessAssistantScopeNotice } from '@/components/business-assistant-scope-notice';
import { OwnerExternalReminderSettingsPanel } from '@/components/owner-external-reminder-settings-panel';
import {
  EXTERNAL_REMINDER_NOTICE_VERSION,
  externalReminderSettingsCommandCanonicalString,
  type ExternalReminderSettingsCommand,
  type ExternalReminderSettingsView,
} from '../shared/external-appointment-reminders';
import type { Business } from '@/types/firestore';

const state = vi.hoisted(() => ({
  uid: 'demo-owner',
  ownerUid: 'demo-owner',
  authEpoch: 1,
  businessError: null as string | null,
  businessLoading: false,
  denied: null as null | (() => void),
  navPath: null as string | null,
  settingsView: null as unknown as ExternalReminderSettingsView,
}));

vi.mock('@/components/auth-provider', () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({
    user: { uid: state.uid },
    authEpoch: state.authEpoch,
    isCurrentSession: (uid: string, epoch: number) => uid === state.uid && epoch === state.authEpoch,
  }),
}));

vi.mock('@/lib/firebase/client', () => ({
  getFirebaseClient: () => ({
    auth: {
      currentUser: {
        uid: state.uid,
        getIdToken: async () => 'demo-token',
      },
    },
  }),
}));

vi.mock('@/hooks/useBusiness', () => ({
  useBusiness: (options?: { onAccessDenied: (failure: { status: number; source: string }) => void }) => {
    state.denied = () => options?.onAccessDenied({ status: 403, source: 'owner_authority' });
    return {
      business: state.businessLoading
        ? null
        : ({ id: 'demo-general', ownerUid: state.ownerUid } as Business),
      loading: state.businessLoading,
      error: state.businessError,
    };
  },
}));

vi.mock('@/components/app-shell', () => ({
  AppShell: ({
    children,
    businessNavigationPath,
  }: {
    children: ReactNode;
    businessNavigationPath?: string;
  }) => {
    state.navPath = businessNavigationPath ?? null;
    return createElement('div', { 'data-nav-path': businessNavigationPath }, children);
  },
  Notice: ({ children, error }: { children: ReactNode; error?: boolean }) =>
    createElement('p', { role: error ? 'alert' : 'status' }, children),
  buttonClass: 'btn',
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FIXED_NOW = Date.parse('2030-01-01T12:00:00Z');
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const text = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(text).join('');

function defaultSettings(overrides: Partial<ExternalReminderSettingsView> = {}): ExternalReminderSettingsView {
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

describe('OwnerExternalReminderSettingsPanel, /dashboard/reminders & BusinessAssistantScopeNotice', () => {
  let tree: ReactTestRenderer | undefined;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    state.uid = 'demo-owner';
    state.ownerUid = 'demo-owner';
    state.authEpoch = 1;
    state.businessError = null;
    state.businessLoading = false;
    state.navPath = null;
    state.settingsView = defaultSettings();

    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (_algorithm, data) => {
      const bytes = createHash('sha256').update(new Uint8Array(data as ArrayBuffer)).digest();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });

    fetchMock.mockReset().mockImplementation(async (input, init) => {
      const url = String(input);
      expect(url).not.toContain('/api/admin/');
      expect(url).not.toContain('resend.com');
      if (init?.method === 'PATCH') {
        const cmd = JSON.parse(String(init.body)) as ExternalReminderSettingsCommand;
        const rev = cmd.expectedRevision + 1;
        state.settingsView = defaultSettings({
          enabled: cmd.enabled,
          revision: rev,
          status: cmd.enabled ? 'active' : 'disabled',
          canDisable: cmd.enabled,
          updatedAt: FIXED_NOW,
        });
        return reply({
          applied: {
            requestId: cmd.requestId,
            revision: rev,
            commandFingerprint: createHash('sha256')
              .update(externalReminderSettingsCommandCanonicalString(cmd))
              .digest('hex'),
          },
          current: state.settingsView,
          replayed: false,
        });
      }
      return reply({ applied: null, current: state.settingsView, replayed: false });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await act(async () => tree?.unmount());
    tree = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows read-only explanation without active enable switch when infraReady=false', async () => {
    state.settingsView = defaultSettings({ infraReady: false, eligible: false, canEnable: false });
    await act(async () => {
      tree = create(createElement(ExternalRemindersPage));
    });

    expect(state.navPath).toBe('/dashboard/onboarding');
    expect(text(tree!.root)).toContain('Recordatorios por correo');
    expect(text(tree!.root)).toContain('infraestructura');
    expect(tree!.root.findAllByType('button').some(b => text(b).includes('Guardar y habilitar la oferta'))).toBe(false);
    expect(tree!.root.findAllByType('button').some(b => text(b).includes('Revisar antes de habilitar'))).toBe(false);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
  });

  it('requires review and explicit checkbox to enable, allows disabling when suspended, and never subscribes clients', async () => {
    await act(async () => {
      tree = create(createElement(ExternalRemindersPage));
    });

    const reviewBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Revisar antes de habilitar'))!;
    await act(async () => {
      reviewBtn.props.onClick();
    });

    const checkbox = tree!.root.findByProps({ 'aria-label': 'Confirmo el alcance de los recordatorios por correo' });
    expect(checkbox.props.checked).toBe(false);
    const saveBtnBefore = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Guardar y habilitar la oferta'))!;
    expect(saveBtnBefore.props.disabled).toBe(true);

    await act(async () => {
      checkbox.props.onChange({ target: { checked: true } });
    });
    const saveBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Guardar y habilitar la oferta'))!;
    await act(async () => {
      await saveBtn.props.onClick();
    });
    expect(state.settingsView.enabled).toBe(true);
    expect(text(tree!.root)).not.toMatch(/Enviar prueba|Selector de clientes/);

    // Even if suspended later, explicit disable remains available.
    state.settingsView = defaultSettings({
      enabled: true,
      revision: 1,
      status: 'suspended',
      suspendReason: 'plan_inactive',
      eligible: false,
      canEnable: false,
      canDisable: true,
    });
    await act(async () => tree!.unmount());
    await act(async () => {
      tree = create(createElement(ExternalRemindersPage));
    });
    const disableBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Deshabilitar oferta de correo'))!;
    await act(async () => {
      await disableBtn.props.onClick();
    });
    expect(state.settingsView.enabled).toBe(false);
  });

  it('requires fresh review when a different settings revision is loaded', async () => {
    await act(async () => { tree = create(createElement(ExternalRemindersPage)); });
    const button = (label: string) => tree!.root.findAllByType('button').find(b => text(b).includes(label))!;
    await act(async () => button('Revisar antes de habilitar').props.onClick());
    const checkbox = () => tree!.root.findByProps({ 'aria-label': 'Confirmo el alcance de los recordatorios por correo' });
    await act(async () => checkbox().props.onChange({ target: { checked: true } }));
    state.settingsView = defaultSettings({ revision: 2 });
    await act(async () => { await button('Actualizar estado').props.onClick(); });
    expect(button('Revisar antes de habilitar')).toBeTruthy();
    await act(async () => button('Revisar antes de habilitar').props.onClick());
    expect(checkbox().props.checked).toBe(false);
  });

  it('preserves pending write across temporary authority error and purges on 403 denial', async () => {
    await act(async () => {
      tree = create(createElement(ExternalRemindersPage));
    });
    const panel = tree!.root.findByType(OwnerExternalReminderSettingsPanel);
    expect(panel).toBeTruthy();

    let rejectPatch!: (e: Error) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((_res, rej) => { rejectPatch = rej; }),
    );
    const reviewBtn = tree!.root.findAllByType('button').find(b => text(b).includes('Revisar antes de habilitar'))!;
    await act(async () => reviewBtn.props.onClick());
    const checkbox = tree!.root.findByProps({ 'aria-label': 'Confirmo el alcance de los recordatorios por correo' });
    await act(async () => checkbox.props.onChange({ target: { checked: true } }));
    const saveBtn = tree!.root.findAllByType('button').find(b => text(b).includes('Guardar y habilitar la oferta'))!;

    let saving!: Promise<void>;
    await act(async () => {
      saving = saveBtn.props.onClick();
    });

    state.businessError = 'Error temporal';
    await act(async () => tree!.update(createElement(ExternalRemindersPage)));
    state.businessError = null;
    await act(async () => tree!.update(createElement(ExternalRemindersPage)));

    await act(async () => {
      rejectPatch(new Error('Dropped'));
      await saving;
    });
    expect(tree!.root.findAllByType('button').some(b => text(b).includes('Consultar recibo'))).toBe(true);
    expect(tree!.root.findAllByType('button').some(b => text(b).includes('Reintentar el mismo guardado'))).toBe(true);

    await act(async () => {
      state.denied?.();
    });
    await act(async () => tree!.update(createElement(ExternalRemindersPage)));
    expect(tree!.root.findAllByType(OwnerExternalReminderSettingsPanel)).toHaveLength(0);
  });

  it('renders secondary remindersHref link in BusinessAssistantScopeNotice only when configured general without minors', async () => {
    await act(async () => {
      tree = create(
        createElement(BusinessAssistantScopeNotice, {
          configured: true,
          dataMode: 'general',
          representedMinorsEnabled: false,
          faqHref: '/dashboard/faq',
          remindersHref: '/dashboard/reminders',
        }),
      );
    });
    const anchors = tree!.root.findAllByType('a');
    const remindersAnchor = anchors.find(a => a.props.href === '/dashboard/reminders');
    expect(remindersAnchor).toBeTruthy();
    expect(remindersAnchor!.props.target).toBe('_blank');
    expect(remindersAnchor!.props.rel).toBe('noopener noreferrer');
    expect(text(remindersAnchor!)).toContain('abre en otra pestaña');

    for (const props of [
      { configured: false, dataMode: 'general' as const, representedMinorsEnabled: false },
      { configured: true, dataMode: 'health' as const, representedMinorsEnabled: false },
      { configured: true, dataMode: 'general' as const, representedMinorsEnabled: true },
    ]) {
      await act(async () => {
        tree!.update(
          createElement(BusinessAssistantScopeNotice, {
            ...props,
            faqHref: '/dashboard/faq',
            remindersHref: '/dashboard/reminders',
          }),
        );
      });
      expect(tree!.root.findAllByType('a').filter(a => a.props.href === '/dashboard/reminders')).toHaveLength(0);
    }
  });
});
