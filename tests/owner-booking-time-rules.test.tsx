import { act, createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { OwnerBookingTimeRulesPanel } from '@/components/owner-booking-time-rules-panel';
import { useBookingTimeRules } from '@/hooks/useBookingTimeRules';
import { DEFAULT_BOOKING_TIME_POLICY } from '@/lib/booking-time-rules';
import { OwnerConfigurationWorkspace, type OwnerConfigurationController } from '@/components/owner-configuration-workspace';
import { createOwnerConfigurationDraft } from '@/lib/owner-configuration';
import type { Business } from '@/types/firestore';
vi.mock('@/components/app-shell', () => ({ buttonClass: 'button', fieldClass: 'field' }));
vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({
  user: { uid: 'demo-owner' }, authEpoch: 7, isCurrentSession: () => true,
}) }));
vi.mock('@/lib/firebase/client', () => ({ getFirebaseClient: () => ({ auth: {
  currentUser: { uid: 'demo-owner', getIdToken: async () => 'demo-token' },
} }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let renderer: ReactTestRenderer;
const view = { businessId: 'demo-editor', ownerUid: 'demo-owner', policy: DEFAULT_BOOKING_TIME_POLICY,
  policyFingerprint: 'a'.repeat(64), bookingDataRevision: 3, serverNow: 1900000000000,
  writesEnabled: true, eligible: true, operation: null };
function Harness() {
  const controller = useBookingTimeRules({ uid: 'demo-owner', businessId: view.businessId, enabled: true });
  return createElement(OwnerBookingTimeRulesPanel, { controller });
}
async function mount(writesEnabled = true) {
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ...view, writesEnabled })));
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => { renderer = create(createElement(Harness)); });
  return fetchMock;
}
const content = () => JSON.stringify(renderer.toJSON());
const find = (label: string) => renderer.root.findAllByType('button').find(node => node.children.join('') === label);
afterEach(async () => { await act(async () => renderer?.unmount()); vi.unstubAllGlobals(); });

it('muestra cuatro plazos, unidades, ejemplos plegados y una revisión independiente antes de guardar', async () => {
  const requests = await mount();
  const selects = renderer.root.findAllByType('select');
  expect(selects.map(node => node.props.value)).toEqual([0, 366, 0, 0]);
  expect(content()).toContain('366 días');
  expect(content()).toContain('30 minutos');
  expect(renderer.root.findByType('details').props.open).toBeFalsy();
  expect(find('Guardar reglas')).toBeUndefined();
  expect(find('Revisar cambios')?.props.disabled).toBe(true);
  await act(async () => selects[2].props.onChange({ target: { value: '60' } }));
  expect(content()).toContain('al reservar');
  await act(async () => find('Revisar cambios')!.props.onClick());
  expect(content()).toContain('Antes');
  expect(content()).toContain('Después');
  expect(content()).toContain('las anteriores conservan sus condiciones');
  expect(find('Guardar reglas')).toBeDefined();
  expect(requests).toHaveBeenCalledTimes(1);
  await act(async () => find('Volver a editar')!.props.onClick());
  expect(renderer.root.findAllByType('select')[2].props.value).toBe(60);
});
it('mantiene la lectura con edición desactivada', async () => {
  await mount(false);
  expect(content()).toContain('Solo lectura');
  expect(renderer.root.findAllByType('select').every(node => node.props.disabled)).toBe(true);
  expect(find('Guardar reglas')).toBeUndefined();
});

it('Horarios abre el editor en otra pestaña y conserva el borrador del negocio', async () => {
  const business = { id: 'demo-editor', sarinConfig: { onboardingCompleted: false } } as Business;
  const baseline = createOwnerConfigurationDraft(business);
  const controller: OwnerConfigurationController = {
    session: {
      scope: { uid: view.ownerUid, businessId: view.businessId, authEpoch: 7 },
      baseline, draft: { ...baseline, name: 'Borrador local' }, section: 'schedule', phase: 'idle',
      external: null, error: null, issues: [], savedConfiguration: null, pendingCommand: null,
    },
    dirty: true, configured: true, busy: false, writeBlocked: false, canSave: true,
    change: vi.fn(), go: vi.fn(), review: vi.fn(), save: vi.fn(), discard: vi.fn(),
    checkOutcome: vi.fn(), loadExternal: vi.fn(),
  };
  await act(async () => {
    renderer = create(createElement(OwnerConfigurationWorkspace, {
      business, controller, capability: null, policyReady: true, consentActive: true, logo: null, assistant: null,
    }));
  });
  const link = renderer.root.findByProps({ href: '/dashboard/booking-rules' });
  expect(link.props.target).toBe('_blank');
  expect(link.props.rel).toContain('noopener');
  expect(link.children.join('')).toMatch(/Plazos de reserva.*otra pestaña/);
  expect(controller.session.draft.name).toBe('Borrador local');
  expect(controller.save).not.toHaveBeenCalled();
  expect(controller.discard).not.toHaveBeenCalled();
});
