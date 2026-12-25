import { act, createElement } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OwnerAgendaAppointments, type OwnerAgendaAppointmentsProps } from '@/components/owner-agenda-appointments';
import { preserveNewerAppointmentResults } from '@/hooks/use-appointment-attendance';
import { apiFetch, ApiError } from '@/lib/client/api';
import type { OwnerRequestScope } from '@/lib/client/owner-request-scope';
import type { Appointment, Business } from '@/types/firestore';

vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({ user: { uid: 'owner' }, authEpoch: 1 }) }));
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const base: Appointment = {
  id: 'demo-visit', tenantId: 'demo-shop', dateKey: '2030-01-07', resourceId: 'chair',
  startTimeStr: '09:00', endTimeStr: '09:30', serviceName: 'Corte', startAt: Date.parse('2030-01-07T14:00Z'),
  endAt: Date.parse('2030-01-07T14:30Z'), reservedUntilAt: Date.parse('2030-01-07T14:45Z'),
  type: 'appointment', createdBy: 'manual_panel', createdAt: 1, status: 'confirmed', rescheduleRevision: 3,
};
const confirmed: Appointment = { ...base, visit: { state: 'confirmed', revision: 1, recordedAt: base.startAt - 86400000, rescheduleRevision: 3 } };
const arrived: Appointment = { ...base, visit: { state: 'arrived', revision: 2, recordedAt: base.startAt - 120000, rescheduleRevision: 3 } };
const business = { id: base.tenantId, ownerUid: 'owner', resources: [{ id: 'chair', name: 'Silla', active: true }] } as Business;
const api = vi.mocked(apiFetch);
const busy = vi.fn(), saved = vi.fn(), canStart = vi.fn(), denied = vi.fn();
let scope: OwnerRequestScope;
let tree: ReactTestRenderer | undefined;
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const button = (label: string) => tree!.root.findAllByType('button').find(node => text(node) === label)!;
const click = async (label: string) => { await act(async () => { button(label).props.onClick(); }); };
async function render(appointment: Appointment = base, extra: Partial<OwnerAgendaAppointmentsProps> = {}) {
  const element = createElement(OwnerAgendaAppointments, { business, dateKey: base.dateKey,
    day: { state: 'ready', dateKey: base.dateKey, appointments: [appointment] },
    requestScope: scope, saving: false, canManageAttendance: canStart, onAttendanceBusyChange: busy, resourceId: null,
    onReschedule: vi.fn(), onCancel: vi.fn(), onSaved: saved, onOpenClientRecord: vi.fn(), ...extra });
  await act(async () => { if (tree) tree.update(element); else tree = create(element); });
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(base.startAt - 60000); vi.clearAllMocks(); api.mockReset();
  scope = { businessId: base.tenantId, ownerUid: 'owner', authEpoch: 1, isCurrent: () => true, canRead: () => true,
    canStartAction: () => true, readGeneration: 1, onAccessDenied: denied };
  canStart.mockReturnValue(true);
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.useRealTimers(); });

it('reviews the customer confirmation separately from the booking, locks sibling actions and sends one scoped command', async () => {
  let finish!: (value: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render(); await click('Registrar confirmación del cliente');
  expect(api).not.toHaveBeenCalled();
  const confirm = button('Guardar confirmación').props.onClick;
  await act(async () => { confirm(); confirm(); });
  expect(busy.mock.calls).toEqual([[base.id, true]]);
  expect(api).toHaveBeenCalledTimes(1);
  const [path, init, uid] = api.mock.calls[0];
  expect(path).toBe('/api/businesses/demo-shop/appointments/demo-visit/visit'); expect(uid).toBe('owner');
  expect(init?.method).toBe('PATCH');
  expect(JSON.parse(String(init?.body))).toEqual({ state: 'confirmed', expectedRevision: 0, expectedStartAt: base.startAt, expectedRescheduleRevision: 3 });
  expect(button('Cambiar horario').props.disabled).toBe(true); expect(button('Cancelar cita').props.disabled).toBe(true);
  await act(async () => finish({ appointment: confirmed }));
  expect(saved).toHaveBeenCalledWith(confirmed); expect(busy.mock.calls).toEqual([[base.id, true], [base.id, false]]);
  await render(confirmed); expect(text(tree!.root)).toContain('El cliente confirmó');
  expect(text(tree!.root)).toContain('Confirmada'); expect(button('Registrar llegada')).toBeDefined();
  await act(async () => confirm()); expect(api).toHaveBeenCalledTimes(1);
});
it('reviews arrival and blocks both rescheduling and absence without blocking cancellation or completion', async () => {
  await render(confirmed); await click('Registrar llegada');
  expect(text(tree!.root)).toContain('cambiar el horario'); expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce({ appointment: arrived }); await click('Confirmar llegada');
  expect(JSON.parse(String(api.mock.calls[0][1]?.body))).toEqual({ state: 'arrived', expectedRevision: 1, expectedStartAt: base.startAt, expectedRescheduleRevision: 3 });
  expect(saved).toHaveBeenCalledWith(arrived); await render(arrived);
  expect(text(tree!.root)).toContain('El cliente llegó'); expect(button('Cambiar horario')).toBeUndefined();
  expect(button('Cancelar cita').props.disabled).toBe(false); expect(button('No asistió')).toBeUndefined();
  vi.setSystemTime(base.reservedUntilAt); await render(arrived);
  expect(button('Atendida').props.disabled).toBe(false); expect(button('No asistió')).toBeUndefined();
  const completed = { ...arrived, status: 'completed' as const, attendance: { revision: 1, lastEventId: 'a'.repeat(64) } };
  const event = { schemaVersion: 1, businessId: base.tenantId, appointmentId: base.id, actorUid: 'owner', requestId: 'history-request',
    requestFingerprint: 'a'.repeat(64), sequence: 1, previousStatus: 'confirmed', status: 'completed', recordedAt: base.reservedUntilAt,
    reason: 'initial', legacyPreviousOutcome: false, source: { dateKey: base.dateKey, resourceId: base.resourceId, startAt: base.startAt,
      endAt: base.endAt, reservedUntilAt: base.reservedUntilAt, rescheduleRevision: 3 } };
  await render(completed); api.mockResolvedValueOnce({ appointment: completed, events: [event], nextBeforeRevision: null });
  await click('Corregir resultado'); expect(button('No asistió')).toBeUndefined();
  await click('Retirar resultado'); expect(button('Confirmar retiro')).toBeDefined();
});
it('checks the Colombian day and the exact end including the buffer again at dispatch', async () => {
  vi.setSystemTime(Date.parse('2030-01-07T04:59:59Z')); await render();
  expect(button('Registrar confirmación del cliente')).toBeDefined(); await render(confirmed);
  expect(button('Registrar llegada')).toBeUndefined();
  vi.setSystemTime(Date.parse('2030-01-07T05:00Z')); await render(confirmed);
  expect(button('Registrar llegada')).toBeDefined();
  vi.setSystemTime(base.reservedUntilAt - 1); await render(); await click('Registrar confirmación del cliente');
  vi.setSystemTime(base.reservedUntilAt); await click('Guardar confirmación');
  expect(api).not.toHaveBeenCalled(); expect(busy).not.toHaveBeenCalled();
  await render(confirmed); expect(button('Registrar llegada')).toBeUndefined();
});
it('does not send a discarded review or a gesture retained while cancellation or attendance begins', async () => {
  await render(); await click('Registrar confirmación del cliente');
  const retained = button('Guardar confirmación').props.onClick;
  await click('Volver a la cita'); await act(async () => retained());
  await click('Registrar confirmación del cliente'); canStart.mockReturnValue(false);
  await click('Guardar confirmación'); expect(api).not.toHaveBeenCalled();
  canStart.mockReturnValue(true); await render(base, { cancellationPending: base.id });
  expect(button('Guardar confirmación').props.disabled).toBe(true);
  await click('Guardar confirmación'); expect(api).not.toHaveBeenCalled();
});
it.each(['identity', 'reschedule', 'unmount', 'cancelled'] as const)('ignores a delayed visit after %s and releases its own lock', async change => {
  let finish!: (value: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render(); await click('Registrar confirmación del cliente'); await click('Guardar confirmación');
  if (change === 'identity') { scope.isCurrent = () => false; scope = { ...scope, authEpoch: 2, isCurrent: () => true }; await render(); }
  if (change === 'reschedule') await render({ ...base, rescheduleRevision: 4 });
  if (change === 'cancelled') await render({ ...base, status: 'cancelled_by_owner' });
  if (change === 'unmount') { await act(async () => tree!.unmount()); tree = undefined; }
  await act(async () => finish({ appointment: confirmed }));
  expect(saved).not.toHaveBeenCalled(); expect(busy.mock.calls).toEqual([[base.id, true], [base.id, false]]);
});
it.each([{ ...confirmed, id: 'another' }, { ...confirmed, tenantId: 'another' }, { ...confirmed, rescheduleRevision: 4 }, arrived, base])('rejects an unrelated or invalid response', async appointment => {
  await render(); api.mockResolvedValueOnce({ appointment });
  await click('Registrar confirmación del cliente'); await click('Guardar confirmación');
  expect(saved).not.toHaveBeenCalled(); expect(busy).toHaveBeenLastCalledWith(base.id, false); expect(text(tree!.root)).toContain('Actualiza la agenda');
});
it('drops the lock if polling observes the visit before its PATCH returns', async () => {
  let finish!: (response: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })); await render();
  await click('Registrar confirmación del cliente'); await click('Guardar confirmación'); await render(confirmed);
  expect(busy).toHaveBeenLastCalledWith(base.id, false);
  expect(button('Registrar llegada').props.disabled).toBe(false);
  await act(async () => finish({ appointment: confirmed }));
  expect(saved).not.toHaveBeenCalled(); expect(busy).toHaveBeenCalledTimes(2);
});
it('requires a fresh read and a new review after a conflict', async () => {
  await render(); api.mockRejectedValueOnce(new ApiError('private', 409, 'VISIT_SOURCE_CHANGED'));
  await click('Registrar confirmación del cliente'); await click('Guardar confirmación');
  expect(button('Reintentar registro')).toBeUndefined(); expect(text(tree!.root)).toContain('Actualiza la agenda');
  await render({ ...base }); expect(button('Registrar confirmación del cliente')).toBeDefined();
  expect(button('Guardar confirmación')).toBeUndefined();
});
it('handles access denial through owner authority without leaking server messages', async () => {
  await render(); api.mockRejectedValueOnce(new ApiError('private', 403, 'INELIGIBLE'));
  await click('Registrar confirmación del cliente'); await click('Guardar confirmación');
  expect(denied).toHaveBeenCalledWith({ status: 403, source: 'feature', code: 'INELIGIBLE' });
  expect(text(tree!.root)).not.toContain('private'); expect(busy).toHaveBeenLastCalledWith(base.id, false);
});
it('releases navigation after a timeout and offers a bounded retry of the same operation', async () => {
  await render(); api.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ appointment: confirmed });
  await click('Registrar confirmación del cliente'); await click('Guardar confirmación');
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); }); expect(busy).toHaveBeenLastCalledWith(base.id, false);
  await click('Reintentar registro'); expect(api.mock.calls[0][1]?.body).toBe(api.mock.calls[1][1]?.body);
  expect(saved).toHaveBeenCalledWith(confirmed);
});
it('never offers a visit for manual blocks, invalid revisions, cancelled bookings or a different owner', async () => {
  for (const row of [{ ...base, type: 'manual_block' as const }, { ...base, status: 'cancelled_by_client' as const },
    { ...confirmed, rescheduleRevision: 5 }]) {
    await render(row); expect(button('Registrar confirmación del cliente')).toBeUndefined(); expect(button('Registrar llegada')).toBeUndefined();
  }
  await render(base, { requestScope: { ...scope, ownerUid: 'another' } }); expect(button('Registrar confirmación del cliente')).toBeUndefined();
});
it('merges independent reviews without moving a visit to a new occurrence', () => {
  const reviewed = { ...confirmed, representationReview: { status: 'reviewed' as const, revision: 2, reviewedAt: 1, reviewedBy: 'owner' } };
  expect(preserveNewerAppointmentResults(reviewed, arrived)).toEqual({ ...reviewed, visit: arrived.visit });
  expect(preserveNewerAppointmentResults(arrived, reviewed)).toEqual({ ...arrived, representationReview: reviewed.representationReview });
  expect(preserveNewerAppointmentResults({ ...base, rescheduleRevision: 4 }, arrived).visit).toBeUndefined();
});
