import { confirmOwnerCancel, mockCancelSession } from './owner-cancel-fixtures';
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => '/dashboard', useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/hooks/use-resource-schedules', () => ({ useResourceSchedules: vi.fn(() => ({ view: null, phase: 'loading' })) }));
import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DashboardPage from '@/app/dashboard/page';
import { useResourceSchedules } from '@/hooks/use-resource-schedules';
import { OwnerAgendaCalendar } from '@/components/owner-agenda-calendar';
import { emptyResourceSchedulePolicy } from '@/lib/resource-schedules';
import { ClientPolicyControls } from '@/components/client-policy-controls';
import type { Appointment, Business } from '@/types/firestore';

const state = vi.hoisted(() => ({ user: { uid: 'demo-owner' }, business: null as Business | null, loading: false, businessError: null as string | null, consent: true, api: vi.fn(), notices: [] as { businessId: string | undefined; message: ReactNode }[] }));
vi.mock('@/components/auth-provider', () => ({ AuthGate: ({ children }: { children: ReactNode }) => children, useAuth: () => ({ user: state.user, authEpoch: 0, isCurrentSession: (uid: string, epoch: number) => uid === state.user.uid && epoch === 0, invalidateSession: vi.fn() }) }));
vi.mock('@/hooks/useBusiness', () => ({ useBusiness: () => ({ business: state.business, loading: state.loading, error: state.businessError }) }));
vi.mock('@/components/consent-panel', () => ({ useAccountConsent: () => ({ active: state.consent }) }));
vi.mock('@/components/client-policy-controls', () => ({ ClientPolicyControls: () => null }));
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => children, Notice: ({ children }: { children: ReactNode }) => { state.notices.push({ businessId: state.business?.id, message: children }); return createElement('p', {}, children); }, buttonClass: 'button', fieldClass: 'field' }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: ReactNode; href: string }) => createElement('a', { href }, children) }));
vi.mock('@/lib/client/api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/client/api')>(), apiFetch: state.api }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const content = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(content).join('');
const fixture = (dateKey = '2026-10-20', overrides: Partial<Appointment> = {}): Appointment => ({ id: `demo-${dateKey}`, tenantId: 'demo-business', resourceId: 'active', type: 'appointment', status: 'confirmed', dateKey, startAt: Date.parse(`${dateKey}T09:00:00-05:00`), endAt: Date.parse(`${dateKey}T09:30:00-05:00`), reservedUntilAt: Date.parse(`${dateKey}T09:40:00-05:00`), startTimeStr: '09:00', endTimeStr: '09:30', serviceName: 'Servicio sintético', client: { uid: 'demo-client', name: 'Cliente sintético', email: 'demo@example.invalid', intakeAnswers: {} }, ...overrides } as Appointment);
const represented = () => fixture('2026-10-20', { beneficiary: { kind: 'represented_minor', displayName: 'Menor sintético', representativeRole: 'parent' }, representationReview: { revision: 0, status: 'declared', reviewedBy: null, reviewedAt: null } });
const reviewed = (row = represented()) => ({ ...row, serviceName: 'Revisión guardada', representationReview: { revision: 1, status: 'reviewed', reviewedBy: 'demo-owner', reviewedAt: 1 } } as Appointment);
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

describe('owner agenda dashboard integration', () => {
  let renderer: ReactTestRenderer;
  const button = (label: string) => renderer.root.findAllByType('button').find(node => content(node) === label)!;
  const date = () => renderer.root.findByProps({ 'aria-label': 'Fecha de la agenda' });
  const resource = () => renderer.root.findByProps({ 'aria-label': 'Profesional o estación de la agenda' });
  const reads = () => state.api.mock.calls.filter(call => !call[1]?.method);
  const writes = () => state.api.mock.calls.filter(call => call[1]?.method);
  const mount = async () => { await act(async () => { renderer = create(createElement(DashboardPage)); }); };
  const update = async () => { await act(async () => renderer.update(createElement(DashboardPage))); };
  it('scheduleControllerIsReadonlyAndRefreshPreservesDateAndActions', async () => { await mount(); expect(vi.mocked(useResourceSchedules)).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'read', businessId: state.business!.id, ownerUid: state.user.uid, enabled: true })); const selectedDate = date().props.value, business = state.business!; vi.mocked(useResourceSchedules).mockReturnValueOnce({ view: { businessId: business.id, ownerUid: state.user.uid, basis: { weeklySchedule: business.weeklySchedule, resources: business.resources }, basisFingerprint: 'a'.repeat(64), policy: emptyResourceSchedulePolicy(business.id), writesEnabled: false, serverNow: 1, operation: null }, phase: 'ready' } as ReturnType<typeof useResourceSchedules>); await update(); expect(date().props.value).toBe(selectedDate); expect(renderer.root.findByType(OwnerAgendaCalendar).props.scheduleContext.state).toBe('ready'); });
  const click = async (label: string) => { await act(async () => { button(label).props.onClick(); }); };
  const reviewCancel = async () => { await click('Cancelar cita'); await confirmOwnerCancel(renderer); };
  const changeDate = async (value: string) => { await act(async () => date().props.onChange({ target: { value } })); };
  const submitBlock = async () => { await act(async () => { const times = renderer.root.findAllByType('input').filter(node => node.props.type === 'time'); times[0].props.onChange({ target: { value: '10:00' } }); times[1].props.onChange({ target: { value: '10:30' } }); }); await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); }); };
  beforeEach(() => {
    mockCancelSession(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-21T02:00:00Z'));
    state.user = { uid: 'demo-owner' }; state.consent = true; state.loading = false; state.businessError = null; state.notices = [];
    state.business = { id: 'demo-business', ownerUid: 'demo-owner', name: 'Negocio sintético', slug: 'demo', category: 'Servicios', phoneWhatsApp: '', resources: [{ id: 'active', name: 'Activo', active: true }, { id: 'retired', name: 'Retirado', active: false }], services: [], weeklySchedule: {}, sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] }, subscription: { status: 'active', trialEndsAt: 0, currentPeriodEndsAt: 2200000000000 } } as unknown as Business;
    state.api.mockReset(); state.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method) { const body = JSON.parse(String(init.body)); return { receipt: { ...body, businessId: 'demo-business', recordedAt: Date.now() }, appointment: fixture(body.dateKey ?? '2026-10-20', init.method === 'POST' ? { id: 'demo-block', type: 'manual_block', startTimeStr: body.startTimeStr, endTimeStr: body.endTimeStr, resourceId: body.resourceId } : { id: body.appointmentId, status: 'cancelled_by_owner' }) }; }
      const url = new URL(path, 'https://example.invalid'); return { appointments: [fixture(url.searchParams.get('date')!, { tenantId: path.includes('other-business') ? 'other-business' : 'demo-business' })] };
    });
  });
  afterEach(async () => { await act(async () => renderer?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('defaultsToColombiaDayAllResources', async () => { await mount(); expect(date().props.value).toBe('2026-10-20'); expect(resource().props.value).toBe(''); expect(reads().map(call => call[0])).toEqual(['/api/businesses/demo-business/appointments?date=2026-10-20']); expect(content(renderer.root)).toContain('Servicio sintético'); expect(renderer.root.findAllByType('a').some(node => node.props.href === '/dashboard/qr-kit')).toBe(true); });
  it.each([true, false])('weekSelectsFirstActiveOrHistoricalResource active=%s', async active => {
    if (!active) state.business!.resources = state.business!.resources.filter(row => !row.active);
    state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { resourceId: 'retired' })] }); await mount();
    state.api.mockImplementation(async (path: string) => ({ appointments: [fixture(new URL(path, 'https://example.invalid').searchParams.get('date')!, { resourceId: 'retired' })] }));
    await click('Semana'); expect(resource().props.value).toBe(active ? 'active' : 'retired');
  });
  it('navigationPreservesSelectedWeekday', async () => { await mount(); await click('Semana'); await click('Siguiente'); expect(date().props.value).toBe('2026-10-27'); await click('Anterior'); expect(date().props.value).toBe('2026-10-20'); });
  it('blockUsesSelectedTuesdayNotMonday', async () => { await mount(); await click('Semana'); await submitBlock(); const call = writes()[0]; expect(JSON.parse(call[1].body)).toEqual({ dateKey: '2026-10-20', startTimeStr: '10:00', endTimeStr: '10:30', resourceId: 'active', requestId: expect.any(String) }); expect(call[0]).toBe('/api/businesses/demo-business/appointments'); expect(call[2]).toBe('demo-owner'); expect(call[3]()).toBe(true); expect(reads()).toHaveLength(15); });
  it('filterDoesNotChangePolicyClientPopulation', async () => {
    state.api.mockResolvedValue({ appointments: [fixture(), fixture('2026-10-20', { id: 'demo-other', resourceId: 'retired', client: { uid: 'demo-other-client', name: 'Otro cliente' } as Appointment['client'] }), fixture('2026-10-20', { id: 'demo-unknown', resourceId: 'removed' })] }); await mount();
    await act(async () => resource().props.onChange({ target: { value: 'active' } }));
    expect(renderer.root.findByType(ClientPolicyControls).props.clients).toEqual([{ uid: 'demo-client', name: 'Cliente sintético' }, { uid: 'demo-other-client', name: 'Otro cliente' }]); expect(reads()).toHaveLength(1);
    const blockSelect = renderer.root.findByType('form').findByType('select'); expect(blockSelect.findAllByType('option').map(node => node.props.value)).toEqual(['active']);
  });
  it.each(['block', 'cancel'])('dashboardBlockAndCancelFreezeViewControls %s', async action => {
    const pending = deferred<unknown>(); await mount(); state.api.mockImplementation((path: string, init?: RequestInit) => init?.method ? pending.promise : Promise.resolve({ appointments: [fixture()] }));
    if (action === 'block') await submitBlock(); else await reviewCancel();
    for (const label of ['Semana', 'Anterior', 'Siguiente', 'Hoy', 'Actualizar']) expect(button(label).props.disabled).toBe(true);
    expect(date().props.disabled).toBe(true); expect(resource().props.disabled).toBe(true);
    await click('Semana'); await changeDate('2026-10-22'); expect(date().props.value).toBe('2026-10-20');
    await act(async () => pending.resolve({ appointment: fixture('2026-10-20', action === 'block' ? { id: 'demo-block', type: 'manual_block', startTimeStr: '10:00', endTimeStr: '10:30' } : { status: 'cancelled_by_owner' }) })); expect(date().props.disabled).toBe(false);
  });
  it('cancelRefreshesRangeAfterReview', async () => { await mount(); await click('Semana'); await reviewCancel(); expect(writes()[0][1].method).toBe('PATCH'); expect(JSON.parse(writes()[0][1].body)).toMatchObject({ appointmentId: 'demo-2026-10-20', reviewed: true, reason: 'booking_error' }); expect(writes()[0][2]).toBe('demo-owner'); expect(writes()[0][3]()).toBe(true); expect(reads()).toHaveLength(15); });
  it('scopeChangeAbortsDashboardMutationAndMasksDetails', async () => { const pending = deferred<unknown>(); await mount(); const read = state.api.getMockImplementation()!; state.api.mockImplementation((path, init) => init?.method ? pending.promise : read(path, init)); await reviewCancel(); const call = writes()[0]; state.user = { uid: 'other-owner' }; await update(); expect(call[1].signal.aborted).toBe(true); expect(call[3]()).toBe(false); expect(content(renderer.root)).not.toContain('Cliente sintético'); await act(async () => pending.reject(new Error('Error privado anterior'))); expect(content(renderer.root)).not.toContain('Error privado anterior'); });
  it('masksAnExistingMutationErrorDuringTheFirstRenderOfAnotherBusiness', async () => { await mount(); state.api.mockRejectedValue(new Error('Error privado anterior')); await submitBlock(); expect(content(renderer.root)).toContain('Error privado anterior'); state.business = { ...state.business!, id: 'other-business' }; await update(); expect(state.notices.filter(notice => notice.businessId === 'other-business').map(notice => notice.message)).not.toContain('Error privado anterior'); });
  it('anotherBusinessDoesNotInheritThePreviousResourceFilter', async () => { await mount(); await act(async () => resource().props.onChange({ target: { value: 'active' } })); state.business = { ...state.business!, id: 'other-business', resources: [{ id: 'other-resource', name: 'Otro recurso', active: true }] }; state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { tenantId: 'other-business', resourceId: 'other-resource' })] }); await update(); expect(resource().props.value).toBe(''); expect(content(renderer.root)).not.toContain('Recurso no disponible · active'); });
  it.each(['retired', 'removed'])('missingHistoricalDayFilterResetsOnlyAfterTheNewDayIsReady %s', async resourceId => {
    state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { resourceId })] }); await mount(); await act(async () => resource().props.onChange({ target: { value: resourceId } }));
    const pending = deferred<unknown>(); state.api.mockReturnValue(pending.promise); await changeDate('2026-10-21');
    expect(resource().props.value).toBe(resourceId); expect(resource().findAllByType('option').map(node => node.props.value)).toContain(resourceId);
    await act(async () => pending.resolve({ appointments: [fixture('2026-10-21', { serviceName: 'Cita del nuevo día' })] }));
    expect(resource().props.value).toBe(''); expect(content(renderer.root)).toContain('Cita del nuevo día'); expect(renderer.root.findAllByProps({ 'data-agenda-service': 'demo-2026-10-21' })).toHaveLength(1);
  });
  it('historicalDayFilterSurvivesLoadingWhenTheNewDayAlsoHasThatResource', async () => {
    state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { resourceId: 'retired' })] }); await mount(); await act(async () => resource().props.onChange({ target: { value: 'retired' } }));
    const pending = deferred<unknown>(); state.api.mockReturnValue(pending.promise); await changeDate('2026-10-21'); expect(resource().props.value).toBe('retired');
    await act(async () => pending.resolve({ appointments: [fixture('2026-10-21', { resourceId: 'retired' })] })); expect(resource().props.value).toBe('retired'); expect(content(renderer.root)).toContain('Servicio sintético');
  });
  it('weekToDayReconcilesHistoricalSelectionAfterItsSelectedDayLoads', async () => {
    state.api.mockImplementation(async (path: string) => { const dateKey = new URL(path, 'https://example.invalid').searchParams.get('date')!; return { appointments: [fixture(dateKey, { resourceId: dateKey === '2026-10-20' ? 'retired' : 'active' })] }; });
    await mount(); await act(async () => resource().props.onChange({ target: { value: 'retired' } })); await click('Semana'); await changeDate('2026-10-21');
    const pending = deferred<unknown>(); state.api.mockReturnValue(pending.promise); await click('Día'); expect(resource().props.value).toBe('retired'); expect(resource().findAllByType('option').map(node => node.props.value)).toContain('retired');
    await act(async () => pending.resolve({ appointments: [fixture('2026-10-21', { serviceName: 'Solo recurso activo' })] })); expect(resource().props.value).toBe(''); expect(content(renderer.root)).toContain('Solo recurso activo');
  });
  it('weeklyHistoricalSelectionIsNotDiscardedWhileTheNewRangeLoads', async () => {
    state.api.mockImplementation(async (path: string) => { const dateKey = new URL(path, 'https://example.invalid').searchParams.get('date')!; return { appointments: [fixture(dateKey, { resourceId: 'retired' })] }; });
    await mount(); await act(async () => resource().props.onChange({ target: { value: 'retired' } })); await click('Semana');
    const pending = deferred<unknown>(); state.api.mockImplementation((path: string) => pending.promise.then(() => { const dateKey = new URL(path, 'https://example.invalid').searchParams.get('date')!; return { appointments: [fixture(dateKey, { resourceId: 'retired' })] }; }));
    await click('Siguiente'); expect(resource().props.value).toBe('retired'); expect(resource().findAllByType('option').map(node => node.props.value)).toContain('retired');
    await act(async () => pending.resolve(null)); expect(resource().props.value).toBe('retired');
  });
  it('selectingAnotherDayWithinTheWeekReusesReadsAndPoliciesUseOnlyThatDay', async () => {
    state.api.mockImplementation(async (path: string) => { const dateKey = new URL(path, 'https://example.invalid').searchParams.get('date')!; return { appointments: [fixture(dateKey, { client: { uid: `client-${dateKey}`, name: dateKey } as Appointment['client'] })] }; });
    await mount(); await click('Semana'); expect(reads()).toHaveLength(8); await changeDate('2026-10-21'); expect(reads()).toHaveLength(8); expect(renderer.root.findByType(ClientPolicyControls).props.clients).toEqual([{ uid: 'client-2026-10-21', name: '2026-10-21' }]);
  });
  it('representationSaveReplacesKnownRow', async () => { state.api.mockResolvedValue({ appointments: [represented()] }); await mount(); state.api.mockResolvedValue({ appointment: reviewed() }); await click('Registrar revisión realizada'); expect(content(renderer.root)).toContain('Revisión guardada'); expect(writes()[0][0]).toContain('/representation-review'); expect(JSON.parse(writes()[0][1].body)).toEqual({ expectedRevision: 0, status: 'reviewed' }); });
  it('representationKeepsLocalBusyWithoutFreezingAgenda', async () => { const pending = deferred<unknown>(); state.api.mockResolvedValue({ appointments: [represented()] }); await mount(); state.api.mockReturnValue(pending.promise); await click('Registrar revisión realizada'); expect(button('Registrar revisión realizada').props.disabled).toBe(true); expect(date().props.disabled).toBe(false); expect(resource().props.disabled).toBe(false); expect(button('Semana').props.disabled).toBe(false); await act(async () => pending.resolve({ appointment: reviewed() })); });
  it('representationLateResultAfterDaySwitchIsIgnored', async () => { const pending = deferred<unknown>(); state.api.mockResolvedValue({ appointments: [represented()] }); await mount(); state.api.mockImplementation((path: string, init?: RequestInit) => init?.method ? pending.promise : Promise.resolve({ appointments: [fixture('2026-10-21')] })); await click('Registrar revisión realizada'); await changeDate('2026-10-21'); await act(async () => pending.resolve({ appointment: reviewed() })); expect(content(renderer.root)).not.toContain('Revisión guardada'); expect(content(renderer.root)).not.toContain('Menor sintético'); });
  it.each(['account', 'business'])('representationLateResultAfterAccountOrBusinessSwitchIsIgnored %s', async change => { const pending = deferred<unknown>(); state.api.mockResolvedValue({ appointments: [represented()] }); await mount(); state.api.mockImplementation((path: string, init?: RequestInit) => init?.method ? pending.promise : Promise.resolve({ appointments: [fixture('2026-10-20', { tenantId: change === 'business' ? 'other-business' : 'demo-business' })] })); await click('Registrar revisión realizada'); if (change === 'account') { state.user = { uid: 'other-owner' }; state.business = { ...state.business!, ownerUid: 'other-owner' }; } else state.business = { ...state.business!, id: 'other-business' }; await update(); await act(async () => pending.resolve({ appointment: reviewed() })); expect(content(renderer.root)).not.toContain('Revisión guardada'); expect(content(renderer.root)).not.toContain('Menor sintético'); });
  it('currentRepresentationSaveInvalidatesEarlierRead', async () => {
    state.api.mockResolvedValue({ appointments: [represented()] }); await mount(); const pendingRead = deferred<unknown>(); state.api.mockImplementation((_path: string, init?: RequestInit) => init?.method ? Promise.resolve({ appointment: reviewed() }) : pendingRead.promise);
    await act(async () => vi.advanceTimersByTimeAsync(15000)); const earlier = reads().at(-1)!; await click('Registrar revisión realizada'); expect(earlier[1].signal.aborted).toBe(true); await act(async () => pendingRead.resolve({ appointments: [represented()] })); expect(content(renderer.root)).toContain('Revisión guardada');
  });
  it('expiredSubscriptionStillReadsHistory', async () => { state.business!.subscription.currentPeriodEndsAt = 0; await mount(); expect(content(renderer.root)).toContain('Servicio sintético'); expect(reads()).toHaveLength(1); });
  it('missingAccountConsentDoesNotEnableBlock', async () => { state.consent = false; await mount(); expect(button('Bloquear horario').props.disabled).toBe(true); await submitBlock(); expect(writes()).toHaveLength(0); expect(content(renderer.root)).toContain('Servicio sintético'); });
  it('ownerCancellationPreservesExistingAuthority', async () => { state.consent = false; state.business!.subscription.currentPeriodEndsAt = 0; state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { resourceId: 'removed', startAt: 1, endAt: 2 })] }); await mount(); expect(button('Cancelar cita').props.disabled).toBe(false); state.api.mockResolvedValue({ appointment: fixture('2026-10-20', { resourceId: 'removed', status: 'cancelled_by_owner' }) }); await reviewCancel(); expect(JSON.parse(writes()[0][1].body)).toMatchObject({ appointmentId: 'demo-2026-10-20', reviewed: true, reason: 'booking_error' }); });
  it('emptyDateDoesNotReadOrSubmit', async () => { await mount(); await changeDate(''); const before = reads().length; await submitBlock(); expect(reads()).toHaveLength(before); expect(writes()).toHaveLength(0); expect(button('Bloquear horario').props.disabled).toBe(true); });
  it('hidesPoliciesOnReadErrorRatherThanSupplyingAnEmptyPopulation', async () => { state.api.mockRejectedValue(new Error('Red no disponible')); await mount(); expect(renderer.root.findAllByType(ClientPolicyControls)).toHaveLength(0); expect(content(renderer.root)).toContain('Las políticas de clientes estarán disponibles cuando cargue el día seleccionado.'); });
  it.each(['owner', 'loading', 'error'])('unavailableOwnerAuthorityDoesNotRead %s', async reason => { if (reason === 'owner') state.business!.ownerUid = 'someone-else'; if (reason === 'loading') state.loading = true; if (reason === 'error') state.businessError = 'Sin autoridad'; await mount(); expect(reads()).toHaveLength(0); });
  it.each(['POST', 'PATCH'])('unverifiedMutationDoesNotClaimSuccessOrRetry %s', async method => { await mount(); state.api.mockResolvedValue({}); if (method === 'POST') await submitBlock(); else await reviewCancel(); expect(content(renderer.root)).toContain(method === 'POST' ? 'No se pudo comprobar el resultado. Actualiza la agenda.' : 'Comprobar cancelación'); expect(reads()).toHaveLength(method === 'POST' ? 1 : 2); expect(writes()).toHaveLength(1); expect(date().props.disabled).toBe(false); });
  it('requires an explicit reason and sends one frozen command, including attendance and reschedule revisions', async () => {
    const source = fixture('2026-10-20', { attendance: { revision: 4, lastEventId: 'demo-event' }, rescheduleRevision: 2 });
    state.api.mockResolvedValueOnce({ appointments: [source] });
    await mount(); await click('Cancelar cita');
    expect(renderer.root.findByProps({ 'aria-label': 'Motivo de la cancelación' }).props.value).toBe('');
    expect(button('Confirmar cancelación').props.disabled).toBe(true);
    await click('Confirmar cancelación'); expect(writes()).toHaveLength(0);
    await confirmOwnerCancel(renderer);
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(writes()[0][1].body)).toEqual({ appointmentId: source.id, requestId: expect.any(String), reviewed: true, reason: 'booking_error',
      expectedRescheduleRevision: 2, expectedAttendanceRevision: 4, expectedStartAt: source.startAt });
    expect(content(renderer.root)).not.toContain('booking_error');
  });
  it('keeps the original manual block contract without a review', async () => {
    state.api.mockResolvedValueOnce({ appointments: [fixture('2026-10-20', { type: 'manual_block' })] });
    await mount(); await click('Cancelar bloqueo');
    expect(JSON.parse(writes()[0][1].body)).toEqual({ appointmentId: fixture().id });
  });
  it('retains the operation on missing proof, isolates a new account, and recovers after reload without a second write', async () => {
    const storage = mockCancelSession(); const read = state.api.getMockImplementation()!;
    let receipt: Record<string, unknown> | null = null;
    state.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') throw new Error('private diagnostic');
      return path.includes('/cancellation?') ? { receipt } : read(path, init);
    });
    await mount(); await reviewCancel();
    const body = JSON.parse(writes()[0][1].body);
    const requested = () => reads().filter(([path]) => path.endsWith('/' + body.appointmentId + '/cancellation?requestId=' + body.requestId));
    expect(requested()).toHaveLength(1);
    expect(button('Cancelar cita').props.disabled).toBe(true);
    expect(JSON.stringify([...storage.values()])).not.toMatch(/booking_error|demo-client|Cliente|Servicio|reason/);
    expect(content(renderer.root)).not.toContain('private diagnostic');
    await act(async () => renderer.unmount()); state.user = { uid: 'demo-other' }; state.business!.ownerUid = 'demo-other';
    await mount(); expect(requested()).toHaveLength(1); expect(content(renderer.root)).not.toContain('Comprobar cancelación');
    await act(async () => renderer.unmount()); state.user = { uid: 'demo-owner' }; state.business!.ownerUid = 'demo-owner';
    receipt = { ...body, requestId: 'foreign-request', businessId: state.business!.id, recordedAt: Date.now() };
    await mount(); expect(requested()).toHaveLength(2); expect(button('Cancelar cita').props.disabled).toBe(true);
    receipt = { ...body, businessId: state.business!.id, recordedAt: Date.now() };
    await click('Comprobar cancelación'); expect(writes()).toHaveLength(1);
    expect(storage.size).toBe(0); expect(content(renderer.root)).toContain('Cancelación confirmada');
  });
  it('checks proof after an unresponsive write and keeps the original request unmodified', async () => {
    const patch = deferred<unknown>(); const read = state.api.getMockImplementation()!;
    state.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return patch.promise;
      return path.includes('/cancellation?') ? { receipt: { ...JSON.parse(writes()[0][1].body), businessId: state.business!.id, recordedAt: Date.now() } } : read(path, init);
    });
    await mount(); await reviewCancel();
    const [, init] = writes()[0]; const body = init.body;
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(init.signal.aborted).toBe(false);
    expect(content(renderer.root)).toContain('Cancelación confirmada');
    expect(date().props.disabled).toBe(false);
    await act(async () => patch.reject(new Error('late private response')));
    expect(writes()).toHaveLength(1);
    expect(writes()[0][1].body).toBe(body);
    expect(content(renderer.root)).not.toContain('late private response');
  });
  it('requires another review after an attendance conflict without replaying the stale command', async () => {
    const { ApiError } = await import('@/lib/client/api');
    const storage = mockCancelSession(); await mount();
    state.api.mockRejectedValueOnce(new ApiError('Private reason', 409, 'CANCEL_SOURCE_CHANGED'));
    await reviewCancel();
    expect(storage.size).toBe(0);
    expect(content(renderer.root)).toContain('La cita cambió');
    expect(content(renderer.root)).not.toContain('Private reason');
    await click('Cancelar cita');
    expect(renderer.root.findByProps({ 'aria-label': 'Motivo de la cancelación' }).props.value).toBe('');
    expect(writes()).toHaveLength(1);
  });
  it('invalidates a review when attendance changes during polling', async () => {
    await mount(); await click('Cancelar cita');
    await act(async () => renderer.root.findByProps({ 'aria-label': 'Motivo de la cancelación' }).props.onChange({ target: { value: 'client_requested' } }));
    const retained = button('Confirmar cancelación').props.onClick;
    state.api.mockResolvedValue({ appointments: [fixture('2026-10-20', { attendance: { revision: 1, lastEventId: 'demo-evt' } })] });
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    await act(async () => retained());
    expect(writes()).toHaveLength(0);
    expect(button('Confirmar cancelación')).toBeUndefined();
  });
});
