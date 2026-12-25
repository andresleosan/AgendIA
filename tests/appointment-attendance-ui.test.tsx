import { act, createElement, useState } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppointmentAttendanceControls } from '@/components/appointment-attendance-controls';
import { apiFetch } from '@/lib/client/api';
import type { Appointment } from '@/types/firestore';
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({ user: { uid: 'owner' } }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const row: Appointment = { id: 'one', tenantId: 'business', dateKey: '2030-01-07', resourceId: 'chair', startAt: 1894024800000, endAt: 1894026600000, reservedUntilAt: 1894027500000, startTimeStr: '09:00', endTimeStr: '09:30', serviceName: 'Servicio demo', type: 'appointment', status: 'confirmed', createdAt: 1, createdBy: 'sarin_client' };
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
let tree: ReactTestRenderer | undefined;
const saved = vi.fn(), busy = vi.fn();
const props = (appointment = row) => ({ businessId: 'business', ownerUid: 'owner', appointment, disabled: false, onSaved: saved, onBusyChange: busy });
const mount = async (appointment = row) => { await act(async () => { tree = create(createElement(AppointmentAttendanceControls, props(appointment))); }); };
const button = (label: string) => tree!.root.findAllByType('button').find(node => text(node) === label)!;
const click = async (label: string) => { await act(async () => button(label).props.onClick()); };
const openHistory = async () => { await act(async () => tree!.root.findByProps({ 'aria-label': 'Historial de resultados' }).props.onToggle({ currentTarget: { open: true } })); };
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(row.reservedUntilAt); vi.mocked(apiFetch).mockReset(); saved.mockReset(); busy.mockReset(); });
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.useRealTimers(); });
it('selectionDoesNotWrite', async () => { await mount(); await click('Atendida'); expect(apiFetch).not.toHaveBeenCalled(); expect(button('Confirmar resultado')).toBeDefined(); });
it('reviewShowsBeforeAndAfterAndNoPaymentClaim', async () => { await mount(); await click('Atendida'); const content = text(tree!.root); expect(content).toContain('De Pendiente de registrar a Atendida'); expect(content).toContain('09:00'); expect(content).toContain('Servicio demo'); expect(content).toContain('no implica un cobro'); });
it('tooEarlyExplainsSavedPreparation', async () => { vi.setSystemTime(row.endAt + 1); await mount(); expect(text(tree!.root)).toContain('margen de preparación'); expect(button('Atendida').props.disabled).toBe(true); });
it('legacyOutcomeDoesNotInventDate', async () => { await mount({ ...row, status: 'completed' }); expect(text(tree!.root)).toContain('Resultado anterior sin auditoría registrada'); expect(text(tree!.root)).not.toContain('Registrado el'); });
it('historyInitiallyClosedAndFetchesOnlyOnOpen', async () => { vi.mocked(apiFetch).mockResolvedValue({ appointment: row, events: [], nextBeforeRevision: null }); await mount(); expect(apiFetch).not.toHaveBeenCalled(); expect(tree!.root.findByProps({ 'aria-label': 'Historial de resultados' }).props.open).not.toBe(true); await openHistory(); expect(apiFetch).toHaveBeenCalledTimes(1); expect(text(tree!.root)).toContain('Sin auditoría registrada'); });
it('correctionRequiresExplicitReview', async () => { await mount({ ...row, status: 'completed' }); expect(button('No asistió')).toBeUndefined(); await click('Corregir resultado'); await click('No asistió'); expect(text(tree!.root)).toContain('Error al registrar'); expect(apiFetch).not.toHaveBeenCalled(); expect(button('Confirmar resultado')).toBeDefined(); });
it('keyboardAndCollapsedDetailsPreserved', async () => { await mount(); for (const node of tree!.root.findAllByType('button')) { expect(node.props.type).toBe('button'); expect(node.props.className).toContain('min-h-11'); } expect(tree!.root.findAllByType('details').every(node => node.props.open !== true)).toBe(true); expect(tree!.root.findAllByProps({ 'aria-live': 'polite' })).toHaveLength(1); });
it('historyErrorDoesNotLookEmpty', async () => { vi.mocked(apiFetch).mockRejectedValue(new Error('No disponible')); await mount(); await openHistory(); expect(text(tree!.root)).toContain('No disponible'); expect(text(tree!.root)).not.toContain('Sin auditoría registrada'); });
it('failedWriteNeverCallsOnSaved', async () => { vi.mocked(apiFetch).mockRejectedValue(new Error('network')); await mount(); await click('Atendida'); await click('Confirmar resultado'); expect(saved).not.toHaveBeenCalled(); expect(text(tree!.root)).toContain('Reintentar comprobación'); });
it('newRevisionInvalidatesUnsentReview', async () => { await mount(); await click('Atendida'); await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props({ ...row, rescheduleRevision: 1 })))); expect(button('Confirmar resultado')).toBeUndefined(); });
it('conflictRefreshRequiresAnotherExplicitReview', async () => { const { ApiError } = await import('@/lib/client/api'); vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('Changed', 409)).mockResolvedValue({ appointment: row, events: [], nextBeforeRevision: null }); await mount(); await click('Atendida'); await click('Confirmar resultado'); expect(button('Confirmar resultado')).toBeUndefined(); expect(button('Atendida').props.disabled).toBe(true); await click('Actualizar y revisar'); expect(button('Atendida').props.disabled).toBe(false); await click('Atendida'); expect(button('Confirmar resultado')).toBeDefined(); });
it('ownBusyDisabledPropDoesNotAbortPatchOrClearCommand', async () => { let finish!: (value: unknown) => void; vi.mocked(apiFetch).mockImplementation(() => new Promise(resolve => { finish = resolve; })); function Parent() { const [disabled, setDisabled] = useState(false); return createElement(AppointmentAttendanceControls, { ...props(), disabled, onBusyChange: value => { busy(value); setDisabled(value); } }); } await act(async () => { tree = create(createElement(Parent)); }); await click('Atendida'); await click('Confirmar resultado'); const call = vi.mocked(apiFetch).mock.calls[0], body = JSON.parse(String(call[1]?.body)); expect(busy).toHaveBeenCalledWith(true); expect(call[1]?.signal?.aborted).toBe(false); expect(apiFetch).toHaveBeenCalledTimes(1); await act(async () => finish({ appointment: { ...row, status: 'completed', attendance: { revision: 1, lastEventId: 'a'.repeat(64) } }, applied: { eventId: 'a'.repeat(64), requestId: body.requestId, revision: 1, status: 'completed', recordedAt: row.reservedUntilAt }, replayed: false })); expect(saved).toHaveBeenCalledTimes(1); expect(busy).toHaveBeenLastCalledWith(false); expect(apiFetch).toHaveBeenCalledTimes(1); });
it('readyHistoryRemainsVisibleWhileBusyWithoutNewLoads', async () => { vi.mocked(apiFetch).mockResolvedValueOnce({ appointment: row, events: [], nextBeforeRevision: null }).mockReturnValue(new Promise(() => {})); await mount(); await openHistory(); await click('Atendida'); await click('Confirmar resultado'); expect(text(tree!.root)).toContain('Sin auditoría registrada'); expect(button('Actualizar historial').props.disabled).toBe(true); await click('Actualizar historial'); expect(apiFetch).toHaveBeenCalledTimes(2); });
it('aNewerAppointmentMasksOlderSavedResultDuringReview', async () => { vi.mocked(apiFetch).mockImplementation(async (_path, init) => ({ appointment: { ...row, status: 'completed', attendance: { revision: 1, lastEventId: 'a'.repeat(64) } }, applied: { eventId: 'a'.repeat(64), requestId: JSON.parse(String(init?.body)).requestId, revision: 1, status: 'completed', recordedAt: row.reservedUntilAt }, replayed: false })); await mount(); await click('Atendida'); await click('Confirmar resultado'); await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props({ ...row, status: 'no_show', attendance: { revision: 2, lastEventId: 'b'.repeat(64) } })))); await click('Corregir resultado'); expect(button('Atendida')).toBeDefined(); expect(button('No asistió')).toBeUndefined(); });
it.each([
  ['explicit', false], ['explicit', true], ['inflight', false], ['inflight', true],
] as const)('unknown replay stays visible after %s history (newer=%s)', async (timing, newer) => {
  let finishHistory!: (value: unknown) => void;
  const history = new Promise<unknown>(resolve => { finishHistory = resolve; });
  const eventId = 'a'.repeat(64);
  const recorded = { ...row, status: 'completed', attendance: { revision: 1, lastEventId: eventId } };
  const event = { schemaVersion: 1, businessId: 'business', appointmentId: 'one', actorUid: 'owner', requestId: 'history-request', requestFingerprint: eventId, sequence: 1, previousStatus: 'confirmed', status: 'completed', recordedAt: row.reservedUntilAt, reason: 'initial', legacyPreviousOutcome: false, source: { dateKey: row.dateKey, resourceId: row.resourceId, startAt: row.startAt, endAt: row.endAt, reservedUntilAt: row.reservedUntilAt, rescheduleRevision: 0 } };
  vi.mocked(apiFetch).mockImplementation((_path, init) => init?.method ? Promise.reject(new Error('lost response')) : history);
  await mount();
  if (timing === 'inflight') await openHistory();
  await click('Atendida'); await click('Confirmar resultado');
  const original = vi.mocked(apiFetch).mock.calls.find(call => call[1]?.method)!;
  if (timing === 'explicit') await openHistory();
  await act(async () => finishHistory({ appointment: newer ? recorded : row, events: newer ? [event] : [], nextBeforeRevision: null }));
  expect(button('Reintentar comprobación')).toBeDefined();
  expect(saved).not.toHaveBeenCalled();
  const action = button(newer ? 'Corregir resultado' : 'Atendida');
  expect(action.props.disabled).toBe(true);
  await act(async () => action.props.onClick());
  expect(button('Confirmar resultado')).toBeUndefined();
  vi.mocked(apiFetch).mockResolvedValue({ appointment: recorded, applied: { eventId, requestId: JSON.parse(String(original[1]?.body)).requestId, revision: 1, status: 'completed', recordedAt: row.reservedUntilAt }, replayed: true });
  await click('Reintentar comprobación');
  const calls = vi.mocked(apiFetch).mock.calls.filter(call => call[1]?.method);
  expect(calls).toHaveLength(2);
  expect(calls[1][1]?.body).toBe(original[1]?.body);
  expect(saved).toHaveBeenCalledExactlyOnceWith(recorded);
});

const attendanceId = 'a'.repeat(64), withdrawalId = 'b'.repeat(64);
const recordedOutcome = (status: 'completed' | 'no_show'): Appointment => ({ ...row, status, attendance: { revision: 1, lastEventId: attendanceId } });
const withdrawn: Appointment = { ...row, attendance: { revision: 2, lastEventId: withdrawalId } };
function outcomeEvent(status: 'completed' | 'no_show') {
  return { schemaVersion: 1, businessId: row.tenantId, appointmentId: row.id, actorUid: 'owner', requestId: 'demo-original-outcome',
    requestFingerprint: attendanceId, sequence: 1, previousStatus: 'confirmed', status, recordedAt: row.reservedUntilAt,
    reason: 'initial', legacyPreviousOutcome: false, source: { dateKey: row.dateKey, resourceId: row.resourceId,
      startAt: row.startAt, endAt: row.endAt, reservedUntilAt: row.reservedUntilAt, rescheduleRevision: 0 } };
}
function outcomeHistory(status: 'completed' | 'no_show') {
  return { appointment: recordedOutcome(status), events: [outcomeEvent(status)], nextBeforeRevision: null };
}
function withdrawalHistory() {
  const first = outcomeEvent('completed');
  return { appointment: withdrawn, events: [{ ...first, sequence: 2, requestId: 'demo-withdrawal', previousStatus: 'completed',
    status: 'confirmed', reason: 'recording_error' }, first], nextBeforeRevision: null };
}
const patches = () => vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
function withdrawalReceipt(requestId: string, appointment = withdrawn, replayed = false) {
  return { appointment, applied: { eventId: withdrawalId, requestId, revision: 2, status: 'confirmed', recordedAt: row.reservedUntilAt }, replayed };
}
it('refreshes expanded history once after withdrawing without repeating the write', async () => {
  let savedWithdrawal = false;
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (!init?.method) return savedWithdrawal ? withdrawalHistory() : outcomeHistory('completed');
    savedWithdrawal = true;
    return withdrawalReceipt(JSON.parse(String(init.body)).requestId);
  });
  await mount(recordedOutcome('completed'));
  await click('Corregir resultado'); await openHistory();
  await click('Retirar resultado'); await click('Confirmar retiro');
  expect(text(tree!.root)).toContain('Revisión 2 · De Atendida a Pendiente de registrar');
  expect(patches()).toHaveLength(1);
  expect(apiFetch).toHaveBeenCalledTimes(3);
});
it('discards stale history on a newer dashboard revision and waits for manual retry after a failed refresh', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(outcomeHistory('completed')).mockRejectedValueOnce(new Error('No disponible'))
    .mockResolvedValueOnce(withdrawalHistory());
  await mount(recordedOutcome('completed')); await openHistory();
  expect(text(tree!.root)).toContain('Revisión 1');
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props(withdrawn))));
  expect(text(tree!.root)).not.toContain('Revisión 1');
  expect(text(tree!.root)).toContain('No disponible');
  expect(apiFetch).toHaveBeenCalledTimes(2);
  await click('Actualizar historial');
  expect(text(tree!.root)).toContain('Revisión 2 · De Atendida a Pendiente de registrar');
  expect(apiFetch).toHaveBeenCalledTimes(3);
});
it('keeps a verified withdrawal over stale dashboard copies when recording the next result', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(withdrawalHistory()).mockRejectedValueOnce(new Error('lost'));
  await mount(recordedOutcome('completed')); await openHistory();
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props(recordedOutcome('completed')))));
  await click('No asistió'); await click('Confirmar resultado');
  expect(patches()).toHaveLength(1);
  expect(JSON.parse(String(patches()[0][1]?.body))).toMatchObject({ expectedStatus: 'confirmed', expectedRevision: 2, status: 'no_show' });
});
it('invalidates a closed history on correction without reading again until it is reopened', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(outcomeHistory('completed')).mockResolvedValueOnce(withdrawalHistory());
  await mount(recordedOutcome('completed')); await openHistory();
  await act(async () => tree!.root.findByProps({ 'aria-label': 'Historial de resultados' }).props.onToggle({ currentTarget: { open: false } }));
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props(withdrawn))));
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await openHistory();
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(text(tree!.root)).toContain('Revisión 2 · De Atendida a Pendiente de registrar');
});
it.each(['completed', 'no_show'] as const)('withdraws %s only after checking history and reviewing the current revision', async status => {
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => init?.method
    ? withdrawalReceipt(JSON.parse(String(init.body)).requestId) : outcomeHistory(status));
  await mount(recordedOutcome(status));
  expect(apiFetch).not.toHaveBeenCalled();
  await click('Corregir resultado');
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await click('Retirar resultado');
  expect(patches()).toHaveLength(0);
  expect(text(tree!.root)).toContain('a Pendiente de registrar');
  expect(text(tree!.root)).toContain('Revisión 1');
  expect(text(tree!.root)).toContain('no reabre');
  const confirm = button('Confirmar retiro').props.onClick;
  await act(async () => { confirm(); confirm(); });
  expect(patches()).toHaveLength(1);
  expect(JSON.parse(String(patches()[0][1]?.body))).toEqual({ requestId: expect.any(String), expectedRevision: 1, expectedRescheduleRevision: 0,
    expectedStatus: status, status: 'confirmed', correctionReason: 'recording_error' });
  expect(saved).toHaveBeenCalledExactlyOnceWith(withdrawn);
  expect(text(tree!.root)).toContain('Resultado retirado');
  expect(button('Atendida')).toBeDefined();
  expect(vi.mocked(apiFetch).mock.calls.every(([path]) => path.endsWith('/attendance'))).toBe(true);
});
it('does not withdraw unaudited results or permit early withdrawal before the reserved buffer ends', async () => {
  vi.setSystemTime(row.reservedUntilAt - 1);
  await mount(recordedOutcome('no_show'));
  expect(button('Corregir resultado').props.disabled).toBe(true);
  await click('Corregir resultado');
  expect(apiFetch).not.toHaveBeenCalled();
  vi.setSystemTime(row.reservedUntilAt);
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props({ ...row, status: 'no_show' }))));
  await click('Corregir resultado');
  expect(button('Retirar resultado')).toBeUndefined();
  expect(apiFetch).not.toHaveBeenCalled();
});
it.each(['missing', 'wrong-status', 'changed-event'] as const)('blocks withdrawal without a matching history head (%s)', async failure => {
  const history = outcomeHistory('completed');
  if (failure === 'missing') history.events = [];
  if (failure === 'wrong-status') history.events = [outcomeEvent('no_show')];
  if (failure === 'changed-event') history.appointment.attendance!.lastEventId = 'f'.repeat(64);
  vi.mocked(apiFetch).mockResolvedValue(history);
  await mount(recordedOutcome('completed'));
  await click('Corregir resultado');
  expect(button('Retirar resultado')?.props.disabled ?? true).toBe(true);
  expect(patches()).toHaveLength(0);
});
it('rejects a retained withdrawal confirmation when a newer correction wins', async () => {
  vi.mocked(apiFetch).mockResolvedValue(outcomeHistory('completed'));
  await mount(recordedOutcome('completed'));
  await click('Corregir resultado'); await click('Retirar resultado');
  const retained = button('Confirmar retiro').props.onClick;
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props({ ...withdrawn, status: 'no_show' }))));
  await act(async () => retained());
  expect(button('Confirmar retiro')).toBeUndefined();
  expect(patches()).toHaveLength(0);
});
it('recovers a lost withdrawal with the original body and distinguishes a later cancellation', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(outcomeHistory('completed')).mockRejectedValueOnce(new Error('lost'));
  await mount(recordedOutcome('completed'));
  await click('Corregir resultado'); await click('Retirar resultado'); await click('Confirmar retiro');
  const original = patches()[0][1]!.body, requestId = JSON.parse(String(original)).requestId;
  const cancelled: Appointment = { ...withdrawn, status: 'cancelled_by_owner' };
  const first = outcomeEvent('completed');
  vi.mocked(apiFetch).mockResolvedValueOnce({ appointment: cancelled, events: [{ ...first, sequence: 2, requestId, previousStatus: 'completed', status: 'confirmed', reason: 'recording_error' }, first], nextBeforeRevision: null });
  await openHistory();
  expect(text(tree!.root)).toContain('De Atendida a Pendiente de registrar');
  expect(saved).not.toHaveBeenCalled();
  vi.mocked(apiFetch).mockResolvedValueOnce(withdrawalReceipt(requestId, cancelled, true));
  await click('Reintentar comprobación');
  expect(patches()).toHaveLength(2);
  expect(patches()[1][1]?.body).toBe(original);
  expect(saved).toHaveBeenCalledExactlyOnceWith(cancelled);
  expect(text(tree!.root)).toContain('Resultado retirado');
  expect(text(tree!.root)).toContain('Estado actual: Cancelada');
  expect(button('Atendida')).toBeUndefined();
});
it('never restores a past appointment over a later owner cancellation when a withdrawal reply arrives late', async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(apiFetch).mockResolvedValueOnce(outcomeHistory('no_show')).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(recordedOutcome('no_show'));
  await click('Corregir resultado'); await click('Retirar resultado'); await click('Confirmar retiro');
  const requestId = JSON.parse(String(patches()[0][1]?.body)).requestId;
  const cancelled: Appointment = { ...withdrawn, status: 'cancelled_by_owner' };
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props(cancelled))));
  await act(async () => finish(withdrawalReceipt(requestId)));
  expect(saved).toHaveBeenCalledExactlyOnceWith(cancelled);
  expect(text(tree!.root)).toContain('Estado actual: Cancelada');
  expect(button('Atendida')).toBeUndefined();
});
it('ignores a late history page after another owner correction and refuses the prior revision', async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(recordedOutcome('completed'));
  await click('Corregir resultado');
  await act(async () => tree!.update(createElement(AppointmentAttendanceControls, props({ ...withdrawn, status: 'no_show' }))));
  await act(async () => finish(outcomeHistory('completed')));
  expect(button('Retirar resultado')).toBeUndefined();
  expect(button('Comprobar historial')).toBeDefined();
  expect(patches()).toHaveLength(0);
});
