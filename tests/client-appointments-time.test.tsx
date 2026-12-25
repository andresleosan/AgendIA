import { act, createElement } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientAppointments } from '@/components/client-appointments';
import { apiFetch } from '@/lib/client/api';
import type { Appointment } from '@/types/firestore';
import { downloadICSFile } from '@/lib/utils/icsGenerator';

vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({ authEpoch: 1, isCurrentSession: () => true }) }));
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
vi.mock('@/lib/client/appointment-calendar', () => ({ createAppointmentCalendar: async () => 'fixture' }));
vi.mock('@/lib/utils/icsGenerator', () => ({ downloadICSFile: vi.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = Date.parse('2030-01-01T15:00:00Z'), startAt = base + 3600000;
const terms = { version: 1, policyRevision: 2, rescheduleCutoffMinutes: 60, cancelCutoffMinutes: 60 } as const;
const original: Appointment = {
  id: 'demo-visit', tenantId: 'demo-shop', type: 'appointment', status: 'confirmed', serviceId: 'service',
  serviceName: 'Corte', resourceId: 'chair', dateKey: '2030-01-01', startTimeStr: '11:00', endTimeStr: '11:30',
  startAt, endAt: startAt + 1800000, reservedUntilAt: startAt + 1800000, price: 30000,
  client: { uid: 'demo-client', name: 'Cliente', email: '', intakeAnswers: {} }, createdAt: base - 86400000, createdBy: 'sarin_client',
};
const props = { businessId: 'demo-shop', businessName: 'Demo', businessPhone: '+573000000000', userId: 'demo-client', now: base, onReschedule: vi.fn(), reschedulingEnabled: true };
let renderer: ReactTestRenderer | undefined, row: Appointment, checkedAt: number, monotonic: number;
let patch: () => Promise<unknown>;
const focus = vi.fn();
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const button = (label: string) => renderer!.root.findAllByType('button').find(node => text(node) === label);
const patches = () => vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
async function mount(now = base) {
  await act(async () => { renderer = create(createElement(ClientAppointments, { ...props, now }), {
    createNodeMock: e => e.type === 'article' ? { focus, scrollIntoView: vi.fn() } : null,
  }); });
}
beforeEach(() => {
  vi.clearAllMocks();
  row = { ...original, bookingTimeTerms: terms }; checkedAt = base; monotonic = 0;
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(base);
  vi.stubGlobal('window', new EventTarget());
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  patch = async () => ({ appointment: { ...row, status: 'cancelled_by_client' } });
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (init?.method === 'PATCH') return patch();
    if (path.endsWith('/reminders')) return { businessId: props.businessId, ownerUid: props.userId, serverNow: base,
      preference: { enabled: true, revision: 1, status: 'active', offsetMinutes: 1440 },
      reminders: [{ appointmentId: row.id, sourceRevision: 0, sourceStartAt: startAt, offsetMinutes: 1440, availableAt: startAt - 86400000, seenAt: null }] };
    if (!path.endsWith('/query')) return { appointment: row, serverNow: checkedAt };
    return { scope: { businessId: props.businessId, clientUid: props.userId }, view: 'upcoming', dateKey: null,
      asOf: base - 10000, checkedAt, rows: [row], nextCursor: null, coverage: { mode: 'indexed_appointments', completeness: 'not_guaranteed' } };
  });
});
afterEach(async () => { await act(async () => renderer?.unmount()); renderer = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('withinCutoffBeforeStartKeepsImageIcsAndReminderFocus', async () => {
  await mount();
  expect(button('Cambiar horario')?.props.disabled).toBe(true);
  expect(button('Cancelar cita')?.props.disabled).toBe(true);
  expect(button('Guardar imagen de la cita')?.props.disabled).toBe(false);
  expect(text(renderer!.root)).toContain('10:00');
  expect(renderer!.root.findAllByType('a').some(node => node.props.href === 'tel:+573000000000')).toBe(true);
  await act(async () => button('Ver cita')!.props.onClick());
  expect(focus).toHaveBeenCalled();
  await act(async () => button('Añadir al calendario')!.props.onClick());
  expect(downloadICSFile).toHaveBeenCalledOnce();
  await act(async () => { button('Cambiar horario')!.props.onClick(); button('Cancelar cita')!.props.onClick(); });
  expect(props.onReschedule).not.toHaveBeenCalled();
  expect(button('Sí, cancelar cita')).toBeUndefined();
});
it.each(['cancel', 'reschedule'])('keeps the other action open at the exact %s deadline despite a wrong device clock', async closed => {
  row = { ...original, bookingTimeTerms: { ...terms, cancelCutoffMinutes: closed === 'cancel' ? 60 : 0, rescheduleCutoffMinutes: closed === 'reschedule' ? 60 : 0 } };
  vi.setSystemTime(startAt + 1);
  await mount(startAt + 1);
  expect(button('Cancelar cita')?.props.disabled).toBe(closed === 'cancel');
  expect(button('Cambiar horario')?.props.disabled).toBe(closed === 'reschedule');
});
it('rechecks a retained confirmation and reschedule handler against elapsed monotonic time', async () => {
  checkedAt = base - 1;
  await mount();
  await act(async () => button('Cancelar cita')!.props.onClick());
  const confirm = button('Sí, cancelar cita')!.props.onClick, change = button('Cambiar horario')!.props.onClick;
  monotonic = 1;
  await act(async () => { await confirm(); await change(); });
  expect(patches()).toHaveLength(0);
  expect(props.onReschedule).not.toHaveBeenCalled();
});
it('does not cancel, replace or hide a sent cancellation at its deadline', async () => {
  checkedAt = base - 1;
  row = { ...row, rescheduleRevision: 3 };
  let finish!: (v: unknown) => void; patch = () => new Promise(resolve => { finish = resolve; });
  await mount();
  await act(async () => button('Cancelar cita')!.props.onClick());
  let sent!: Promise<void>;
  await act(async () => { sent = button('Sí, cancelar cita')!.props.onClick(); });
  monotonic = 1;
  await act(async () => renderer!.update(createElement(ClientAppointments, { ...props, now: startAt })));
  expect(button('Cancelando…')?.props.disabled).toBe(true);
  expect(patches()).toHaveLength(1);
  expect(patches()[0][1]).toEqual({ method: 'PATCH', body: JSON.stringify({ appointmentId: row.id, expectedStartAt: row.startAt, expectedRescheduleRevision: 3 }) });
  await act(async () => { finish({ appointment: { ...row, status: 'cancelled_by_client' } }); await sent; });
  expect(text(renderer!.root)).toContain('Cita cancelada.');
});
it('preserves read and export for corrupt terms without permitting changes', async () => {
  row = { ...original, bookingTimeTerms: null } as unknown as Appointment;
  await mount();
  expect(text(renderer!.root)).toContain('No pudimos comprobar los plazos');
  expect(button('Cancelar cita')?.props.disabled).toBe(true);
  expect(button('Cambiar horario')?.props.disabled).toBe(true);
  expect(button('Añadir al calendario')?.props.disabled).toBe(false);
});
it('never enables actions without a trusted time or after start', async () => {
  checkedAt = startAt;
  await mount();
  expect(button('Cancelar cita')).toBeUndefined();
  expect(button('Añadir al calendario')).toBeUndefined();
  checkedAt = Number.NaN;
  await act(async () => button('Actualizar citas')!.props.onClick());
  expect(button('Cambiar horario')).toBeUndefined();
  expect(button('Guardar imagen de la cita')).toBeUndefined();
});
it('transfers an unchanged legacy appointment with the verified point-read clock', async () => {
  row = original;
  const onRescheduleWithClock = vi.fn(() => true);
  await act(async () => { renderer = create(createElement(ClientAppointments, { ...props, onRescheduleWithClock })); });
  expect(text(renderer!.root)).toContain('reserva anterior');
  checkedAt = base + 3000;
  monotonic = 1500;
  await act(async () => button('Cambiar horario')!.props.onClick());
  expect(onRescheduleWithClock).toHaveBeenCalledExactlyOnceWith(original, { serverNow: checkedAt, receivedMono: monotonic });
  expect(props.onReschedule).not.toHaveBeenCalled();
});
it.each([base, Number.NaN])('revalidates the cancellation window after the point read at %s', async pointTime => {
  checkedAt = base - 1;
  await mount();
  await act(async () => button('Cancelar cita')!.props.onClick());
  checkedAt = pointTime;
  await act(async () => button('Sí, cancelar cita')!.props.onClick());
  expect(patches()).toHaveLength(0);
  expect(text(renderer!.root)).toContain('Actualiza tus citas');
});
it('keeps the card readable without a monotonic clock but never relies on local time to authorize actions', async () => {
  monotonic = Number.NaN;
  await mount();
  expect(text(renderer!.root)).toContain('Corte');
  expect(text(renderer!.root)).toContain('No pudimos comprobar la hora');
  expect(button('Cancelar cita')).toBeUndefined();
  expect(button('Cambiar horario')).toBeUndefined();
});
it('does not allow a slower read to reopen an already closed deadline', async () => {
  await mount();
  checkedAt = base - 5000;
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(button('Cancelar cita')?.props.disabled).toBe(true);
  expect(button('Cambiar horario')?.props.disabled).toBe(true);
});

it.each([true, false])('blocks a move after early arrival while keeping cancellation and exports available (legacy %s)', async legacy => {
  row = { ...original, visit: { state: 'arrived', revision: 2, rescheduleRevision: 0, recordedAt: base },
    ...(legacy ? {} : { bookingTimeTerms: { ...terms, rescheduleCutoffMinutes: 0, cancelCutoffMinutes: 0 } as const }) };
  await mount();
  expect(button('Cambiar horario')?.props.disabled).toBe(true);
  expect(text(renderer!.root)).toContain('El negocio ya registró tu llegada');
  expect(text(renderer!.root)).not.toContain('permite cambios');
  expect(text(renderer!.root)).not.toContain('Cambio de horario antes del');
  expect(button('Cancelar cita')?.props.disabled).toBe(false);
  expect(button('Guardar imagen de la cita')?.props.disabled).toBe(false);
  expect(button('Añadir al calendario')?.props.disabled).toBe(false);
  await act(async () => button('Cambiar horario')!.props.onClick());
  expect(props.onReschedule).not.toHaveBeenCalled();
});
