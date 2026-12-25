import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ManualAppointmentPage from '@/app/dashboard/manual-appointment/page';
import { apiFetch, ApiError } from '@/lib/client/api';
import type { ManualCommand } from '@/lib/manual-appointment';

const auth = vi.hoisted(() => ({ uid: 'demo-owner', ownerUid: 'demo-owner', businessId: 'demo-shop', epoch: 1, consent: true }));
vi.mock('@/components/auth-provider', () => ({ AuthGate: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({ user: { uid: auth.uid }, authEpoch: auth.epoch, isCurrentSession: (uid: string, epoch: number) => uid === auth.uid && epoch === auth.epoch }) }));
vi.mock('@/components/consent-panel', () => ({ useAccountConsent: () => ({ active: auth.consent }) }));
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => children,
  Notice: ({ children }: { children: ReactNode }) => children, buttonClass: 'primary', fieldClass: 'field' }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/hooks/useBusiness', () => ({ useBusiness: () => ({ loading: false, error: null, business: {
  id: auth.businessId, name: 'Taller demo', ownerUid: auth.ownerUid, sarinConfig: { onboardingCompleted: true, intakeFields: [] },
  services: [{ id: 'cut', name: 'Corte', resourceIds: ['chair', 'old'], price: 40000, durationMinutes: 30, bufferMinutes: 10 }],
  resources: [{ id: 'chair', name: 'Silla 1', active: true }, { id: 'old', name: 'Fuera de servicio', active: false }],
  subscription: { status: 'active', currentPeriodEndsAt: 2200000000000 },
} }) }));
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const preview = { dateKey: '2030-01-08', resourceId: 'chair', serviceId: 'cut', serviceName: 'Corte', resourceName: 'Silla 1', priceCOP: 40000,
  durationMinutes: 30, bufferMinutes: 10, slots: ['09:00', '10:00'], reviewKey: 'a'.repeat(64), serverNow: Date.parse('2030-01-07T10:00:00Z') };
const receipt = (command: ManualCommand) => ({ ...command, businessId: 'demo-shop', appointmentId: 'demo-slot', recordedAt: preview.serverNow });
const api = vi.mocked(apiFetch);
let tree: ReactTestRenderer | undefined;
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const button = (label: string) => tree!.root.findAllByType('button').find(node => text(node) === label)!;
const click = async (label: string) => { await act(async () => { button(label).props.onClick(); }); };
const change = async (label: string, value: string) => { await act(async () => tree!.root.findByProps({ 'aria-label': label }).props.onChange({ target: { value } })); };
const mount = async () => { await act(async () => { tree = create(createElement(ManualAppointmentPage)); }); };
const update = async () => { await act(async () => tree!.update(createElement(ManualAppointmentPage))); };
const unmount = async () => { await act(async () => tree?.unmount()); tree = undefined; };
const writes = () => api.mock.calls.filter(([, init]) => init?.method === 'POST');
const commands = new Map<string, string>();
async function review() {
  await change('Servicio', 'cut'); await change('Profesional o estación', 'chair'); await change('Fecha de la cita', preview.dateKey);
  await click('Consultar horarios'); await change('Hora de inicio', '09:00'); await click('Revisar cita');
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(preview.serverNow); commands.clear();
  auth.uid = auth.ownerUid = 'demo-owner'; auth.epoch = 1; auth.businessId = 'demo-shop'; auth.consent = true;
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => commands.get(key) ?? null, setItem: (key: string, value: string) => commands.set(key, value), removeItem: (key: string) => commands.delete(key) });
  api.mockReset().mockImplementation(async (_path, init) => init?.method === 'POST' ?
    { receipt: receipt(JSON.parse(String(init.body))), replayed: false } : preview);
});
afterEach(async () => { await unmount(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('reviews service, price, buffer and a specific available hour before any write', async () => {
  await mount(); await review();
  const content = text(tree!.root);
  expect(content).toContain('Corte'); expect(content).toContain('Silla 1'); expect(content).toContain('09:00');
  expect(content).toMatch(/40[.,]?000/); expect(content).toContain('30 min'); expect(content).toContain('10 min');
  expect(content).not.toContain('Fuera de servicio'); expect(writes()).toHaveLength(0);
  expect(api.mock.calls[0][0]).toContain('/api/businesses/demo-shop/manual-appointments?');
  const confirm = button('Confirmar cita presencial').props.onClick;
  await act(async () => { confirm(); confirm(); });
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ requestId: expect.any(String), reviewed: true, startTimeStr: '09:00',
    serviceId: 'cut', resourceId: 'chair', dateKey: preview.dateKey, reviewKey: preview.reviewKey });
  expect(text(tree!.root)).toContain('Cita registrada'); expect(commands.size).toBe(1);
});
it('abandons before sending and rejects the retained confirmation', async () => {
  await mount(); await review();
  const retained = button('Confirmar cita presencial').props.onClick;
  await click('Descartar selección'); await act(async () => retained());
  expect(writes()).toHaveLength(0); expect(commands.size).toBe(0);
  expect(button('Confirmar cita presencial')).toBeUndefined();
});
it('reloads an uncertain command and permits only that exact request after a missing receipt', async () => {
  await mount(); await review();
  api.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  const original = writes()[0][1]!.body, command = JSON.parse(String(original));
  expect(button('Consultar horarios')).toBeUndefined();
  await unmount(); api.mockResolvedValueOnce({ receipt: null }); await mount();
  expect(api.mock.calls.at(-1)![0]).toBe('/api/businesses/demo-shop/manual-appointments?requestId=' + command.requestId);
  expect(writes()).toHaveLength(1); expect(button('Consultar horarios')).toBeUndefined();
  await click('Reintentar misma solicitud'); expect(writes()).toHaveLength(2); expect(writes()[1][1]?.body).toBe(original);
  expect(commands.size).toBe(1);
});
it('recovers the successful registration on reload until the owner explicitly starts another', async () => {
  await mount(); await review(); await click('Confirmar cita presencial');
  const command = JSON.parse(String(writes()[0][1]?.body));
  await unmount(); api.mockResolvedValueOnce({ receipt: receipt(command) }); await mount();
  expect(api.mock.calls.at(-1)![0]).toBe('/api/businesses/demo-shop/manual-appointments?requestId=' + command.requestId);
  expect(api.mock.calls).toHaveLength(3); expect(writes()).toHaveLength(1);
  expect(text(tree!.root)).toContain('Cita registrada'); expect(button('Consultar horarios')).toBeUndefined();
  await click('Crear otra cita'); expect(commands.size).toBe(0); expect(button('Consultar horarios')).toBeDefined();
});
it('checks the receipt when a write takes too long and does not cancel or repeat the write', async () => {
  await mount(); await review();
  api.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  const command = JSON.parse(String(writes()[0][1]?.body));
  expect(api.mock.calls.at(-1)![0]).toBe('/api/businesses/demo-shop/manual-appointments?requestId=' + command.requestId);
  expect(writes()).toHaveLength(1); expect(writes()[0][1]?.signal?.aborted).toBe(false);
  expect(button('Reintentar misma solicitud')).toBeDefined(); expect(commands.size).toBe(1);
});
it('does not mistake another appointment receipt for this command and recovers on reload', async () => {
  await mount(); await review();
  api.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ receipt: null }); await click('Confirmar cita presencial');
  const command = JSON.parse(String(writes()[0][1]?.body));
  await unmount(); api.mockResolvedValueOnce({ receipt: { ...receipt(command), serviceId: 'other' } }); await mount();
  expect(text(tree!.root)).not.toContain('Cita registrada'); expect(commands.size).toBe(1);
  await unmount(); api.mockResolvedValueOnce({ receipt: receipt(command) }); await mount();
  expect(text(tree!.root)).toContain('Cita registrada'); expect(commands.size).toBe(1);
  expect(writes()).toHaveLength(1);
});
it('masks an earlier business and ignores a late reply while another owner is active', async () => {
  await mount(); await review(); let finish!: (data: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Confirmar cita presencial');
  const original = JSON.parse(String(writes()[0][1]?.body));
  auth.businessId = 'demo-other'; auth.uid = auth.ownerUid = 'other-owner'; auth.epoch++; await update();
  await act(async () => finish({ receipt: receipt(original), replayed: false }));
  expect(text(tree!.root)).not.toContain('Cita registrada'); expect(commands.size).toBe(1); expect(writes()).toHaveLength(1);
  expect(button('Consultar horarios')).toBeDefined();
});
it('blocks a different user and hides stale forms after loss of consent', async () => {
  auth.uid = 'other'; await mount();
  expect(button('Consultar horarios')).toBeUndefined(); expect(api).not.toHaveBeenCalled();
  auth.uid = auth.ownerUid; auth.epoch++; await update(); await review();
  const retained = button('Confirmar cita presencial').props.onClick;
  auth.consent = false; await update(); await act(async () => retained()); expect(writes()).toHaveLength(0);
});
it('unlocks a fresh choice only after the lost command is rejected on retry and a second lookup proves no receipt', async () => {
  await mount(); await review();
  api.mockRejectedValueOnce(new Error('lost before delivery')).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  const original = JSON.parse(String(writes()[0][1]?.body));
  await unmount(); api.mockResolvedValueOnce({ receipt: null }); await mount();
  let finish!: (response: unknown) => void;
  api.mockRejectedValueOnce(new ApiError('private', 409, 'MANUAL_SLOT_UNAVAILABLE'))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const retry = button('Reintentar misma solicitud').props.onClick;
  await act(async () => { retry(); retry(); });
  expect(writes()).toHaveLength(2); expect(writes()[1][1]?.body).toBe(writes()[0][1]?.body);
  expect(api.mock.calls.at(-1)![0]).toBe('/api/businesses/demo-shop/manual-appointments?requestId=' + original.requestId);
  expect(commands.size).toBe(1); expect(button('Consultar horarios')).toBeUndefined();
  await act(async () => finish({ receipt: null }));
  expect(commands.size).toBe(0); expect(button('Reintentar misma solicitud')).toBeUndefined();
  expect(button('Consultar horarios').props.disabled).toBe(false);
  expect(text(tree!.root)).toContain('El horario o las condiciones cambiaron'); expect(text(tree!.root)).not.toContain('private');
  await act(async () => retry()); expect(writes()).toHaveLength(2);
  await unmount(); await mount(); expect(button('Consultar horarios')).toBeDefined();
  await change('Servicio', 'cut'); await change('Profesional o estación', 'chair'); await change('Fecha de la cita', preview.dateKey);
  api.mockResolvedValueOnce({ ...preview, slots: ['10:00'] });
  await click('Consultar horarios'); await change('Hora de inicio', '10:00'); await click('Revisar cita');
  expect(writes()).toHaveLength(2); await click('Confirmar cita presencial');
  const next = JSON.parse(String(writes()[2][1]?.body));
  expect(next.requestId).not.toBe(original.requestId); expect(next.startTimeStr).toBe('10:00');
  expect(text(tree!.root)).toContain('Cita registrada');
});
it('keeps the uncertain operation when the receipt lookup fails and later finds a committed appointment', async () => {
  await mount(); await review();
  api.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  const original = JSON.parse(String(writes()[0][1]?.body));
  api.mockRejectedValueOnce(new ApiError('private', 409, 'MANUAL_SLOT_UNAVAILABLE')).mockRejectedValueOnce(new Error('offline'));
  await click('Reintentar misma solicitud');
  expect(commands.size).toBe(1); expect(button('Consultar horarios')).toBeUndefined();
  expect(button('Reintentar misma solicitud')).toBeUndefined();
  api.mockResolvedValueOnce({ receipt: receipt(original) }); await click('Consultar comprobante');
  expect(text(tree!.root)).toContain('Cita registrada'); expect(writes()).toHaveLength(2);
});
it.each([new ApiError('private', 409, 'MANUAL_REQUEST_REUSED'), new ApiError('private', 409),
  new ApiError('private', 503, 'MANUAL_UNAVAILABLE'), new Error('lost again')])('never releases a retry after an ambiguous failure', async error => {
  await mount(); await review();
  api.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  api.mockRejectedValueOnce(error).mockResolvedValueOnce({ receipt: null });
  await click('Reintentar misma solicitud');
  expect(commands.size).toBe(1); expect(button('Consultar horarios')).toBeUndefined(); expect(writes()).toHaveLength(2);
});
it('keeps the marker when a timed-out original write is still in flight across a rejected retry', async () => {
  await mount(); await review();
  let finish!: (response: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  const original = JSON.parse(String(writes()[0][1]?.body));
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  api.mockRejectedValueOnce(new ApiError('private', 409, 'MANUAL_SLOT_UNAVAILABLE')).mockResolvedValueOnce({ receipt: null });
  await click('Reintentar misma solicitud');
  expect(commands.size).toBe(1); expect(button('Consultar horarios')).toBeUndefined();
  await act(async () => finish({ receipt: receipt(original), replayed: false }));
  api.mockResolvedValueOnce({ receipt: receipt(original) }); await click('Consultar comprobante');
  expect(text(tree!.root)).toContain('Cita registrada'); expect(writes()).toHaveLength(2);
});
it('does not trust a null receipt read started before the initial write settled', async () => {
  await mount(); await review();
  let finishWrite!: (response: unknown) => void, finishRead!: (response: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finishWrite = resolve; })).mockResolvedValueOnce({ receipt: null });
  await click('Confirmar cita presencial');
  const original = JSON.parse(String(writes()[0][1]?.body));
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  api.mockRejectedValueOnce(new ApiError('private', 409, 'MANUAL_SLOT_UNAVAILABLE'))
    .mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  await click('Reintentar misma solicitud');
  await act(async () => finishWrite({ receipt: receipt(original), replayed: false }));
  await act(async () => finishRead({ receipt: null }));
  expect(commands.size).toBe(1); expect(button('Consultar horarios')).toBeUndefined();
  api.mockResolvedValueOnce({ receipt: receipt(original) }); await click('Consultar comprobante');
  expect(text(tree!.root)).toContain('Cita registrada'); expect(writes()).toHaveLength(2);
});
it('starts a new review after a definitive slot conflict without replaying', async () => {
  await mount(); await review();
  api.mockRejectedValueOnce(new ApiError('private', 409, 'MANUAL_SLOT_UNAVAILABLE'));
  await click('Confirmar cita presencial');
  expect(writes()).toHaveLength(1); expect(commands.size).toBe(0); expect(text(tree!.root)).not.toContain('private');
  expect(button('Confirmar cita presencial')).toBeUndefined(); expect(button('Consultar horarios')).toBeDefined();
});
