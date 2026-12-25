import { act, type ReactNode } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/components/auth-provider';
import { AppShell } from '@/components/app-shell';

const state = vi.hoisted(() => ({
  listen: null as ((user: { uid: string } | null) => Promise<void>) | null,
  user: { uid: 'workspace-user' }, request: vi.fn(),
}));
vi.mock('firebase/auth', () => ({
  GoogleAuthProvider: class {}, signInWithPopup: vi.fn(), signOut: vi.fn(),
  onIdTokenChanged: (_auth: unknown, listen: typeof state.listen) => { state.listen = listen; return vi.fn(); },
}));
vi.mock('@/lib/firebase/client', () => ({ getFirebaseClient: () => ({ auth: { currentUser: state.user } }) }));
vi.mock('@/lib/client/api', () => ({ apiFetch: state.request, errorMessage: () => 'Sesión inválida.' }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
vi.mock('@/components/consent-panel', () => ({
  AccountConsentProvider: ({ children }: { children: ReactNode }) => children,
  ConsentPanel: () => null, useAccountConsent: () => ({}),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let view: ReactTestRenderer;
const links = () => view.root.findAllByType('a').map(link => link.props.href);
const session = async (isSuperadmin: boolean, scope?: string) => {
  state.request.mockResolvedValueOnce({ isSuperadmin, ...(scope && { scope }) });
  await act(async () => state.listen!(state.user));
};

beforeEach(async () => {
  state.request.mockReset();
  await act(async () => { view = create(<AuthProvider><AppShell>Mi agenda</AppShell></AuthProvider>); });
});
afterEach(async () => { await act(async () => view.unmount()); });

it('uses the verified session for the AgendIA administration shortcut and removes it on scope loss', async () => {
  await session(true, 'agendia');
  expect(state.request.mock.calls.map(call => call[0])).toEqual(['/api/session']);
  expect(links()).toContain('/admin/agendia');
  expect(links()).not.toContain('/admin');
  expect(links()).not.toContain('/admin/assistant');
  await session(true);
  expect(links()).not.toContain('/admin/agendia');
});

it.each([[true, undefined], [true, 'sarin'], [false, 'agendia']] as const)(
  'does not give another role or scope a commercial administration link (%s, %s)', async (admin, scope) => {
    await session(admin, scope);
    expect(links()).not.toContain('/admin/agendia');
    expect(links()).toContain('/dashboard/billing');
  },
);
