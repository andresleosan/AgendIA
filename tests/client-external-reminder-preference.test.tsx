import { act, createElement, Suspense, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClientPage from '@/app/b/[slug]/page';
import { ClientAppointments } from '@/components/client-appointments';
import { ClientExternalReminderPreference } from '@/components/client-external-reminder-preference';
import { useExternalReminderPreference } from '@/hooks/useExternalReminderPreference';
import {
  EXTERNAL_REMINDER_NOTICE_VERSION,
  externalReminderPreferenceCommandCanonicalString,
  type ExternalReminderPreferenceCommand,
  type ExternalReminderPreferenceView,
  type ExternalReminderPublicStatus,
} from '../shared/external-appointment-reminders';
import type { Appointment, PublicBusiness } from '@/types/firestore';
import type { AppointmentReminders } from '@/types/appointment-reminders';

const state = vi.hoisted(() => ({
  uid: 'demo-client',
  authEpoch: 1,
  accountConsent: true,
  businessConsent: true,
  policyReady: true,
  dataMode: 'general' as 'general' | 'health',
  minors: false,
  uncertainChat: false,
  sendChat: vi.fn(),
  confirmChat: vi.fn(),
  inAppPref: {
    businessId: 'demo-general',
    ownerUid: 'demo-client',
    serverNow: Date.parse('2030-01-01T12:00:00Z'),
    preference: { enabled: false, revision: 0, status: 'disabled' as const, offsetMinutes: 1440 as const },
    reminders: [],
  } as AppointmentReminders,
  extPref: null as unknown as ExternalReminderPreferenceView,
  statusByApt: {} as Record<string, ExternalReminderPublicStatus>,
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => createElement('a', { href }, children),
}));

vi.mock('@/components/auth-provider', () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({
    user: { uid: state.uid, displayName: 'Cliente Demo' },
    authEpoch: state.authEpoch,
    isCurrentSession: (uid: string, epoch: number) => uid === state.uid && epoch === state.authEpoch,
    signOut: vi.fn(),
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

vi.mock('@/components/consent-panel', () => ({
  useAccountConsent: () => ({ active: state.accountConsent }),
  ConsentPanel: () => null,
}));

vi.mock('@/hooks/useConsent', () => ({
  useConsent: () => ({ active: state.businessConsent }),
}));

vi.mock('@/hooks/useBookingDataPolicy', () => ({
  useBookingDataPolicy: () => ({
    ready: state.policyReady,
    error: null,
    refresh: vi.fn(),
    capability: {
      configured: true,
      revision: 1,
      dataMode: state.dataMode,
      representedMinorsEnabled: state.minors,
      admission: 'active',
      canStartBooking: true,
      canUseInference: true,
    },
  }),
}));

vi.mock('@/hooks/useDebouncedChat', () => ({
  useDebouncedChat: () => ({
    messages: [],
    isWaitingBatch: false,
    isGenerating: false,
    confirming: false,
    confirmationUncertain: state.uncertainChat,
    quotaExhausted: false,
    proposal: null,
    error: null,
    sendMessage: state.sendChat,
    confirmProposal: state.confirmChat,
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/useEngineHealth', () => ({
  useEngineHealth: () => ({ health: { status: 'online' }, checking: false, refresh: vi.fn() }),
}));

vi.mock('@/components/structured-booking', () => ({
  StructuredBooking: () => createElement('div', { 'data-structured': true }, 'Calendario'),
}));

vi.mock('@/hooks/use-waitlist', () => ({
  useWaitlist: () => ({
    loading: false,
    readError: null,
    busy: false,
    request: null,
    entryLocked: false,
    canResume: () => false,
    refresh: vi.fn(),
  }),
  validWaitlistDate: () => false,
}));

vi.mock('@/hooks/use-client-waitlist-offer', () => ({
  useClientWaitlistOffer: () => ({ offer: null, loading: false, error: null }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FIXED_NOW = Date.parse('2030-01-01T12:00:00Z');
const publicBusiness: PublicBusiness = {
  id: 'demo-general',
  slug: 'demo-general',
  name: 'Negocio Demo',
  category: 'Servicios',
  phoneWhatsApp: '573000000000',
  timezone: 'America/Bogota',
  subscription: { status: 'active', trialEndsAt: 0, currentPeriodEndsAt: 2200000000000 },
  resources: [{ id: 'res-1', name: 'Especialista', active: true }],
  services: [{ id: 'srv-1', name: 'Corte', durationMinutes: 30, bufferMinutes: 0, price: 30000, resourceIds: ['res-1'] }],
  weeklySchedule: {},
  sarinConfig: { onboardingCompleted: true, tone: '', customRules: '', intakeFields: [] },
};

const appointment: Appointment = {
  id: 'apt-1',
  tenantId: 'demo-general',
  resourceId: 'res-1',
  serviceId: 'srv-1',
  serviceName: 'Corte',
  type: 'appointment',
  status: 'confirmed',
  dateKey: '2030-01-03',
  startTimeStr: '10:00',
  endTimeStr: '10:30',
  startAt: Date.parse('2030-01-03T15:00:00Z'),
  endAt: Date.parse('2030-01-03T15:30:00Z'),
  reservedUntilAt: Date.parse('2030-01-03T15:30:00Z'),
  price: 30000,
  createdAt: FIXED_NOW - 10000,
  createdBy: 'sarin_client',
  client: { uid: 'demo-client', name: 'Cliente Demo', email: 'cliente@example.test', intakeAnswers: {} },
};

const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const text = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(text).join('');

function defaultExtPref(overrides: Partial<ExternalReminderPreferenceView> = {}): ExternalReminderPreferenceView {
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

describe('ClientExternalReminderPreference & Mis citas isolation', () => {
  let tree: ReactTestRenderer | undefined;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    state.uid = 'demo-client';
    state.authEpoch = 1;
    state.accountConsent = true;
    state.businessConsent = true;
    state.policyReady = true;
    state.dataMode = 'general';
    state.minors = false;
    state.uncertainChat = false;
    state.inAppPref = {
      businessId: 'demo-general',
      ownerUid: 'demo-client',
      serverNow: FIXED_NOW,
      preference: { enabled: false, revision: 0, status: 'disabled', offsetMinutes: 1440 },
      reminders: [],
    };
    state.extPref = defaultExtPref();
    state.statusByApt = {
      'apt-1': { state: 'accepted', currentness: 'current', updatedAt: FIXED_NOW },
    };

    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (_algorithm, data) => {
      const bytes = createHash('sha256').update(new Uint8Array(data as ArrayBuffer)).digest();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });

    fetchMock.mockReset().mockImplementation(async (input, init) => {
      const url = String(input);
      expect(url).not.toContain('resend.com');
      if (url.includes('/api/public/businesses/')) {
        return reply({ business: publicBusiness });
      }
      if (url.includes('/sarin/health')) return reply({ status: 'online' });
      if (url.includes('/appointments/query')) {
        return reply({
          appointments: [appointment],
          page: { rows: [appointment], nextCursor: null },
        });
      }
      if (url.includes('/reminders/preference')) {
        state.inAppPref = {
          ...state.inAppPref,
          preference: { ...state.inAppPref.preference, enabled: true, revision: 1, status: 'active' },
        };
        return reply(state.inAppPref);
      }
      if (url.endsWith('/reminders')) {
        return reply(state.inAppPref);
      }
      if (url.includes('/external-reminders/preference')) {
        if (init?.method === 'PUT') {
          const cmd = JSON.parse(String(init.body)) as ExternalReminderPreferenceCommand;
          const rev = cmd.expectedRevision + 1;
          state.extPref = defaultExtPref({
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
                .update(externalReminderPreferenceCommandCanonicalString(cmd))
                .digest('hex'),
            },
            current: state.extPref,
            replayed: false,
          });
        }
        return reply({ applied: null, current: state.extPref, replayed: false });
      }
      if (url.includes('/external-reminders/status')) {
        return reply(state.statusByApt['apt-1']);
      }
      return reply({});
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

  it('keeps in-app reminders and email preference completely independent in Mis citas', async () => {
    await act(async () => {
      tree = create(
        createElement(ClientAppointments, {
          businessId: 'demo-general',
          businessName: 'Negocio Demo',
          userId: 'demo-client',
          now: FIXED_NOW,
          renderExternalReminders: rows => {
            function Wrapper() {
              const controller = useExternalReminderPreference({
                businessId: 'demo-general',
                uid: 'demo-client',
                enabled: true,
              });
              return createElement(ClientExternalReminderPreference, { controller, appointments: rows });
            }
            return createElement(Wrapper);
          },
        }),
      );
    });

    const inAppSwitch = tree!.root.find(n => n.props.role === 'switch');
    await act(async () => {
      await inAppSwitch.props.onClick();
    });
    expect(
      fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/external-reminders/preference') && init?.method === 'PUT'),
    ).toHaveLength(0);

    const checkbox = tree!.root.findByProps({ 'aria-label': 'Confirmo el aviso de recordatorios por correo' });
    expect(checkbox.props.checked).toBe(false);
    await act(async () => {
      checkbox.props.onChange({ target: { checked: true } });
    });
    const enableBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Activar correos de recordatorio'))!;
    await act(async () => {
      await enableBtn.props.onClick();
    });
    expect(state.extPref.enabled).toBe(true);
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/reminders/preference')),
    ).toHaveLength(1);

    // Masked email appears in text, never in live status/alert nodes.
    expect(text(tree!.root)).toContain('c***e@example.test');
    const liveNodes = tree!.root.findAll(n => n.props.role === 'status' || n.props.role === 'alert');
    for (const node of liveNodes) {
      expect(text(node)).not.toContain('c***e@example.test');
    }

    const disable = tree!.root.findAllByType('button').find(b => text(b).includes('Desactivar correos de recordatorio'))!;
    await act(async () => { await disable.props.onClick(); });
    expect(state.extPref.enabled).toBe(false);
    expect(tree!.root.findByProps({ 'aria-label': 'Confirmo el aviso de recordatorios por correo' }).props.checked).toBe(false);
    expect(tree!.root.findAllByType('button').find(b => text(b).includes('Activar correos de recordatorio'))!.props.disabled).toBe(true);
  });

  it('explains unverified email without fake verify button, hides enable switch when infraReady=false, and keeps disable available while suspended', async () => {
    state.extPref = defaultExtPref({
      emailVerified: false,
      maskedEmail: null,
      eligible: false,
      canEnable: false,
      canDisable: false,
    });
    function Harness() {
      const controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return createElement(ClientExternalReminderPreference, { controller, appointments: [appointment] });
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(text(tree!.root)).toContain('correo');
    expect(text(tree!.root)).toContain('verific');
    expect(tree!.root.findAllByType('button').some(b => text(b).toLowerCase().includes('verificar correo'))).toBe(false);

    // Suspended preference with infraReady=false must still expose disable without requiring consent renewal or checkbox.
    state.extPref = defaultExtPref({
      enabled: true,
      revision: 1,
      status: 'suspended',
      suspendReason: 'infra_off',
      infraReady: false,
      eligible: false,
      canEnable: false,
      canDisable: true,
    });
    await act(async () => tree!.unmount());
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(tree!.root.findAllByType('button').some(b => text(b).includes('Activar correos de recordatorio'))).toBe(false);
    const disableBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Desactivar correos de recordatorio'))!;
    await act(async () => {
      await disableBtn.props.onClick();
    });
    expect(state.extPref.enabled).toBe(false);
  });

  it('checks per-appointment delivery status only on demand and distinguishes accepted from delivered', async () => {
    state.extPref = defaultExtPref({ enabled: true, revision: 1, status: 'active', canDisable: true });
    function Harness() {
      const controller = useExternalReminderPreference({ businessId: 'demo-general', uid: 'demo-client', enabled: true });
      return createElement(ClientExternalReminderPreference, { controller, appointments: [appointment] });
    }
    await act(async () => {
      tree = create(createElement(Harness));
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/external-reminders/status'))).toBe(false);
    expect(text(tree!.root)).toContain('10:00');

    const checkBtn = tree!.root
      .findAllByType('button')
      .find(b => text(b).includes('Consultar estado del correo'))!;
    await act(async () => {
      await checkBtn.props.onClick();
    });
    expect(text(tree!.root)).toContain('Aceptado por el proveedor');
    expect(text(tree!.root)).toContain('no equivale a entregado');
    expect(text(tree!.root)).not.toContain('re_');

    state.statusByApt['apt-1'] = { state: 'delivered', currentness: 'current', updatedAt: FIXED_NOW };
    await act(async () => {
      await checkBtn.props.onClick();
    });
    expect(text(tree!.root)).toContain('Entregado al servidor de correo');
  });

  it('never mounts in ClientPage for health or minors, and policy change hides immediately without breaking keepChat recovery', async () => {
    const params = Promise.resolve({ slug: 'demo-general' });
    const renderPage = () => createElement(Suspense, { fallback: null }, createElement(ClientPage, { params }));

    await act(async () => {
      tree = create(renderPage());
    });
    expect(text(tree!.root)).toContain('Recordatorios por correo');

    // Switch to chat with confirmationUncertain=true, then flip policy to health.
    const chatBtn = tree!.root.findAllByType('button').find(b => text(b) === 'Hablar con Sarin Bot')!;
    await act(async () => {
      chatBtn.props.onClick();
    });
    state.uncertainChat = true;
    await act(async () => {
      tree!.update(renderPage());
    });
    expect(text(tree!.root)).toContain('Falta comprobar tu cita');

    state.dataMode = 'health';
    await act(async () => {
      tree!.update(renderPage());
    });
    expect(text(tree!.root)).not.toContain('Recordatorios por correo');
    expect(text(tree!.root)).toContain('Falta comprobar tu cita');
  });
});
