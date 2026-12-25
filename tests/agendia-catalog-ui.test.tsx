import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CatalogPage from '@/app/dashboard/catalog/page';
import { OwnerConfigurationWorkspace, type OwnerConfigurationController } from '@/components/owner-configuration-workspace';
import { apiFetch, ApiError } from '@/lib/client/api';
import type { Business } from '@/types/firestore';

const scope = vi.hoisted(() => ({ uid: 'owner', owner: 'owner', business: 'shop', epoch: 1, consent: true, revision: 7, invalidate: vi.fn() }));
vi.mock('@/components/auth-provider', () => ({ AuthGate: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({ user: { uid: scope.uid }, authEpoch: scope.epoch, invalidateSession: scope.invalidate,
    isCurrentSession: (uid: string, epoch: number) => scope.uid === uid && epoch === scope.epoch }) }));
vi.mock('@/components/consent-panel', () => ({ useAccountConsent: () => ({ active: scope.consent }) }));
vi.mock('@/hooks/useBusiness', () => ({ useBusiness: () => ({ business: { id: scope.business, ownerUid: scope.owner,
  name: 'Taller', resources: [{ id: 'chair', name: 'Silla', active: true }], sarinConfig: { onboardingCompleted: true },
  catalogRevision: scope.revision, subscription: { status: 'active', currentPeriodEndsAt: 2200000000000 } }, loading: false, error: null }) }));
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => children,
  Notice: ({ children }: { children: ReactNode }) => children, buttonClass: 'primary', fieldClass: 'field' }));
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => children }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cut = { id: 'cut', name: 'Corte', price: 22000, durationMinutes: 30, bufferMinutes: 5, resourceIds: ['chair'] };
const nails = { ...cut, id: 'nails', name: 'Manicura' };
const current = { businessId: 'shop', revision: 7, services: [cut, nails], archivedServices: [] };
const archived = { ...current, revision: 8, services: [nails], archivedServices: [cut] };
const api = vi.mocked(apiFetch);
let tree: ReactTestRenderer | undefined;
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const button = (label: string) => tree!.root.findAllByType('button').find(node => (node.props['aria-label'] ?? text(node)) === label)!;
const click = async (label: string) => { await act(async () => { button(label).props.onClick(); }); };
const mount = async () => { await act(async () => { tree = create(createElement(CatalogPage)); }); };
const update = async () => { await act(async () => tree!.update(createElement(CatalogPage))); };
const writes = () => api.mock.calls.filter(([, init]) => init?.method === 'PATCH');
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(Date.parse('2030-01-07T10:00:00Z')); scope.invalidate.mockReset();
  scope.uid = scope.owner = 'owner'; scope.epoch = 1; scope.business = 'shop'; scope.consent = true; scope.revision = 7;
  api.mockReset().mockResolvedValue(current);
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.useRealTimers(); });

it('only links from a configured, saved workspace outside the aggregate form', async () => {
  const render = async (dirty: boolean, configured = true) => {
    const controller = { dirty, configured, writeBlocked: false, busy: false, session: { section: 'summary', issues: [], draft: {
      resources: [], services: [cut], weeklySchedule: {} } } } as unknown as OwnerConfigurationController;
    const component = createElement(OwnerConfigurationWorkspace, { business: {} as Business, controller, consentActive: true,
      policyReady: true, capability: null, logo: null, assistant: null });
    await act(async () => { if (tree) tree.update(component); else tree = create(component); });
  };
  const links = () => tree!.root.findAllByProps({ href: '/dashboard/catalog' });
  await render(true); expect(links()).toHaveLength(0);
  await render(false, false); expect(links()).toHaveLength(0);
  await render(false); expect(links()).toHaveLength(1); expect(api).not.toHaveBeenCalled();
});
it('shows the saved service before archiving, requires confirmation and permits restoration', async () => {
  await mount(); expect(api.mock.calls[0][0]).toBe('/api/businesses/shop/catalog');
  expect(api.mock.calls[0][2]).toBe('owner'); await click('Archivar Corte');
  expect(text(tree!.root)).toContain('30 min'); expect(text(tree!.root)).toContain('5 min');
  expect(text(tree!.root)).toContain('citas existentes'); expect(writes()).toHaveLength(0);
  api.mockResolvedValueOnce({ catalog: archived, replayed: false });
  const save = button('Confirmar archivo').props.onClick;
  await act(async () => { save(); save(); }); expect(writes()).toHaveLength(1);
  const first = JSON.parse(String(writes()[0][1]?.body));
  expect(first).toEqual({ requestId: expect.any(String), serviceId: 'cut', action: 'archive', expectedRevision: 7 });
  expect(button('Archivar Manicura').props.disabled).toBe(true); expect(button('Restaurar Corte')).toBeDefined();
  api.mockResolvedValueOnce({ catalog: { ...current, revision: 9 }, replayed: false });
  await click('Restaurar Corte'); await click('Confirmar restauración');
  const second = JSON.parse(String(writes()[1][1]?.body));
  expect(second).toEqual({ requestId: expect.any(String), serviceId: 'cut', action: 'restore', expectedRevision: 8 });
  expect(second.requestId).not.toBe(first.requestId);
  expect(button('Archivar Corte')).toBeDefined(); expect(button('Restaurar Corte')).toBeUndefined();
  expect(api.mock.calls.every(([path]) => path === '/api/businesses/shop/catalog')).toBe(true);
});
it('discards a retained confirmation and blocks the last active resource', async () => {
  api.mockResolvedValueOnce({ ...current, services: [cut, { ...nails, resourceIds: ['missing'] }] }); await mount();
  expect(button('Archivar Corte').props.disabled).toBe(true); await click('Archivar Corte');
  expect(button('Confirmar archivo')).toBeUndefined();
  await click('Archivar Manicura'); const retained = button('Confirmar archivo').props.onClick;
  await click('Volver sin cambios'); await act(async () => retained()); expect(writes()).toHaveLength(0);
});
it('retries the exact body after a lost response and reflects subsequent changes on replay', async () => {
  await mount(); api.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce({ catalog: { ...current, revision: 9 }, replayed: true });
  await click('Archivar Corte'); await click('Confirmar archivo');
  expect(text(tree!.root)).not.toContain('private'); expect(button('Archivar Manicura')).toBeUndefined();
  await click('Reintentar el mismo cambio');
  expect(writes()).toHaveLength(2); expect(writes()[1][1]?.body).toBe(writes()[0][1]?.body);
  expect(text(tree!.root)).toContain('cambios posteriores'); expect(button('Archivar Corte')).toBeDefined();
  expect(button('Restaurar Corte')).toBeUndefined();
});
it('ignores a timed-out reply after a fresh replay', async () => {
  let finish!: (response: unknown) => void; await mount();
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ catalog: archived, replayed: true });
  await click('Archivar Corte'); await click('Confirmar archivo');
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  await click('Reintentar el mismo cambio'); await act(async () => finish({ catalog: current, replayed: false }));
  expect(button('Restaurar Corte')).toBeDefined();
});
it.each(['CATALOG_LAST_SERVICE', 'CATALOG_CONFLICT', 'CATALOG_REQUEST_CONFLICT'])('requires a new read and a new decision after %s', async code => {
  await mount(); api.mockRejectedValueOnce(new ApiError('private', 409, code)).mockResolvedValueOnce(archived);
  await click('Archivar Corte'); await click('Confirmar archivo');
  expect(button('Reintentar el mismo cambio')).toBeUndefined(); expect(text(tree!.root)).not.toContain('private');
  await click('Actualizar catálogo'); expect(button('Restaurar Corte')).toBeDefined(); expect(writes()).toHaveLength(1);
});
it.each(['uid', 'epoch', 'business', 'owner', 'consent'])('hides previous results after a change of %s and rejects old actions', async change => {
  let finish!: (response: unknown) => void; await mount();
  await click('Archivar Corte'); const retained = button('Confirmar archivo').props.onClick;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockReturnValueOnce(new Promise(() => {}));
  await click('Confirmar archivo');
  if (change === 'uid') scope.uid = scope.owner = 'other';
  if (change === 'epoch') scope.epoch++;
  if (change === 'business') scope.business = 'other-shop';
  if (change === 'owner') scope.owner = 'other';
  if (change === 'consent') scope.consent = false;
  await update(); await act(async () => { finish({ catalog: archived, replayed: false }); retained(); });
  expect(writes()).toHaveLength(1); expect(text(tree!.root)).not.toContain('Corte');
});
it('invalidates an unsent review after an external revision', async () => {
  await mount(); await click('Archivar Corte'); const retained = button('Confirmar archivo').props.onClick;
  scope.revision = 8; await update(); await act(async () => retained()); expect(writes()).toHaveLength(0);
  expect(button('Confirmar archivo')).toBeUndefined(); api.mockResolvedValueOnce(archived);
  await click('Actualizar catálogo'); expect(button('Restaurar Corte')).toBeDefined();
});
it('masks the catalog on revoked access and does not leak a server error', async () => {
  await mount(); await click('Archivar Corte'); api.mockRejectedValueOnce(new ApiError('private', 403, 'DENIED'));
  await click('Confirmar archivo'); expect(text(tree!.root)).not.toContain('Corte'); expect(text(tree!.root)).not.toContain('private');
});
it('rejects a foreign catalog as well as unverified changes', async () => {
  api.mockResolvedValueOnce({ ...current, businessId: 'foreign' }); await mount(); expect(text(tree!.root)).not.toContain('Corte');
  await click('Actualizar catálogo'); await click('Archivar Corte'); api.mockResolvedValueOnce({ catalog: { ...current, revision: 8 }, replayed: false });
  await click('Confirmar archivo'); expect(button('Reintentar el mismo cambio')).toBeDefined(); expect(text(tree!.root)).not.toContain('Servicio archivado');
});
