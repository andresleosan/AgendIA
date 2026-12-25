import { act, type ReactNode } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AdminPage from '@/app/(agendia)/admin/agendia/page';
import HelpPage from '@/app/ayuda/page';
import SupportPage from '@/app/soporte/page';
import { AccountConsentProvider } from '@/components/consent-panel';
import { LEGAL_VERSION, PLATFORM_SUPPORT_LEGAL_VERSION } from '@/lib/legal';

const fixture = vi.hoisted(() => ({
  request: vi.fn(), consent: vi.fn(), isSuperadmin: true, uid: 'agendia-operator', scope: 'agendia' as string | undefined,
  isCurrentSession: () => true,
}));
vi.mock('@/lib/client/api', () => ({
  apiFetch: fixture.request, errorMessage: () => 'Error de prueba', ApiError: class extends Error {},
}));
vi.mock('@/components/auth-provider', () => ({
  useAuth: () => ({ ...fixture, user: { uid: fixture.uid }, authEpoch: 1 }),
  AuthGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/hooks/useConsent', () => ({ useConsent: fixture.consent }));
vi.mock('@/components/platform-whatsapp-link', () => ({ PlatformWhatsAppLink: () => <span>Vincular canal de soporte</span> }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const thread = '11111111-0000-4000-8000-000000000000';
const list = '/api/admin/platform-support/conversations';
const messages = list + '/' + thread + '/messages';
let view: ReactTestRenderer;
const output = () => JSON.stringify(view.toJSON());
const paths = () => fixture.request.mock.calls.map(call => call[0]);
async function mount(page: ReactNode) {
  await act(async () => { view = create(<AccountConsentProvider uid={fixture.uid}>{page}</AccountConsentProvider>); });
}
async function click(name: string) {
  const node = view.root.findAllByType('button').find(item => item.children.join('').startsWith(name))!;
  expect(node, name).toBeDefined();
  expect(node.props.disabled).not.toBe(true);
  await act(async () => { node.props.onClick(); });
}

beforeEach(() => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('window', new EventTarget());
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', 'demo-agendia');
  fixture.scope = 'agendia';
  fixture.isSuperadmin = true;
  const now = Date.now();
  fixture.consent.mockImplementation((uid: string, scope: string) => {
    const documents = { scope, fingerprint: 'a'.repeat(64), version: scope === 'account' ? LEGAL_VERSION : PLATFORM_SUPPORT_LEGAL_VERSION };
    const receipt = { uid, scope, action: 'accept', termsAccepted: true, dataAuthorized: true, revision: 1, requestId: thread, occurredAt: now, documents };
    return { active: true, loading: false, status: { revision: 1, documents, receipt } };
  });
  fixture.request.mockReset().mockImplementation(async (path: string, init: RequestInit) => {
    if (path === '/api/admin') return { scope: 'agendia', receipts: [], businesses: [] };
    if (path.endsWith('/conversations')) return {
      conversations: [{ id: thread, createdAt: now, expiresAt: now + 100_000, revision: 1, lastSequence: 1 }],
      cursor: null, hasMore: false, observedAt: now,
    };
    if (path.endsWith('/messages') && init.method === 'POST') return { id: 'message-2', sequence: 2, revision: 2 };
    if (path.endsWith('/messages')) return {
      messages: [{ id: 'message-1', author: 'customer', sequence: 1, text: 'Consulta de agenda', createdAt: now, expiresAt: now + 60_000 }],
      revision: 1, cursor: null, hasMore: false, observedAt: now, notificationStates: [{ messageId: 'message-1', state: 'blocked' }],
    };
    throw new Error('Solicitud inesperada');
  });
});
afterEach(async () => {
  await act(async () => view?.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('uses the private web inbox for the scoped administrator and unmounts it on exit', async () => {
  // A verified independent session cannot activate the old channel even in a transitional UI build.
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', 'sarinbotsaas');
  await mount(<AdminPage />);
  expect(paths()).toEqual(['/api/admin']);
  await click('Soporte web');
  expect(paths()).toEqual(['/api/admin', list]);
  expect(output()).not.toMatch(/WhatsApp|Vincular canal|Crear conversación/);
  await click('Conversación ' + thread);
  expect(output()).toContain('Consulta de agenda');
  expect(output()).not.toMatch(/WhatsApp|Aviso de/);
  await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: 'Respuesta en la web' } }));
  vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(32));
  await click('Enviar mensaje');
  expect(output()).toContain('Mensaje confirmado en la web.');
  expect(output()).not.toContain('WhatsApp');
  expect(fixture.request.mock.calls.filter(call => call[1].method === 'POST').map(call => call[0])).toEqual([messages]);
  expect(paths().every(path => ['/api/admin', list, messages].includes(path))).toBe(true);
  await click('Cerrar soporte');
  expect(output()).not.toContain('Consulta de agenda');
  expect(paths().at(-1)).toBe('/api/admin');
});

it('keeps customer help on the web for an independent build without exposing operator paths', async () => {
  fixture.isSuperadmin = false;
  fixture.scope = undefined;
  await mount(<SupportPage />);
  await click('Conversación ' + thread);
  expect(output()).toContain('Consulta de agenda');
  expect(output()).not.toMatch(/WhatsApp|Aviso de/);
  expect(paths().every(path => path.startsWith('/api/platform-support/conversations'))).toBe(true);
});

it.each([['demo-agendia', false], ['sarinbotsaas', true]] as const)(
  'only shows the legacy support link on the shared help site (%s)', async (project, show) => {
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', project);
    await mount(<HelpPage />);
    expect(output().includes('Vincular canal de soporte')).toBe(show);
    expect(output()).toContain('/soporte');
    expect(output()).toContain('contacta al establecimiento');
  },
);
