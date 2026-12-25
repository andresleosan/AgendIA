import { act, createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBookingTimeRules } from '@/hooks/useBookingTimeRules';
import { DEFAULT_BOOKING_TIME_POLICY } from '@/lib/booking-time-rules';

const auth = vi.hoisted(() => ({ uid: 'demo-owner', epoch: 0, token: vi.fn() }));
vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({
  user: { uid: auth.uid }, authEpoch: auth.epoch,
  isCurrentSession: (uid: string, epoch: number) => auth.uid === uid && auth.epoch === epoch,
}) }));
vi.mock('@/lib/firebase/client', () => ({ getFirebaseClient: () => ({ auth: { currentUser: { uid: auth.uid, getIdToken: auth.token } } }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const fetchMock = vi.fn();
let renderer: ReactTestRenderer;
let editor: ReturnType<typeof useBookingTimeRules>;
const view = {
  businessId: 'demo-shop', ownerUid: 'demo-owner', policy: DEFAULT_BOOKING_TIME_POLICY,
  bookingDataRevision: 3, policyFingerprint: 'a'.repeat(64), eligible: true,
  writesEnabled: true, serverNow: 1900000000000, operation: null,
};
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
function Harness({ id, available }: { id: string; available: boolean }) {
  editor = useBookingTimeRules({ uid: auth.uid, businessId: id, enabled: true, available });
  return null;
}
function mount(id = 'demo-shop', available = true) {
  const element = createElement(Harness, { id, available });
  return act(async () => { renderer = create(element); });
}
async function review() {
  await act(async () => editor.change('minAdvanceMinutes', 60));
  await act(async () => editor.review());
}
beforeEach(() => {
  auth.uid = 'demo-owner'; auth.epoch++;
  auth.token.mockReset().mockResolvedValue('demo-token');
  fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals(); vi.useRealTimers();
});

it.each([{ writesEnabled: false }, { eligible: false }])('permite leer y bloquea los cambios con %o', async flags => {
  fetchMock.mockResolvedValueOnce(reply({ ...view, ...flags }));
  await mount(); await review(); await act(() => editor.save());
  expect(editor.value?.policy.revision).toBe(0);
  expect(editor.canEdit).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('descarta respuestas tardías de otra cuenta y otro negocio', async () => {
  const old = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(old.promise).mockResolvedValueOnce(reply({ ...view, ownerUid: 'demo-b', businessId: 'demo-b' }));
  await mount();
  auth.uid = 'demo-b'; auth.epoch++;
  await act(async () => renderer.update(createElement(Harness, { id: 'demo-b', available: true })));
  await act(async () => old.resolve(reply(view)));
  expect(editor.value?.businessId).toBe('demo-b');
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
});

it.each(['token', 'body'])('el límite de 10 s incluye %s', async phase => {
  vi.useFakeTimers();
  const never = new Promise(() => {});
  if (phase === 'token') auth.token.mockReturnValueOnce(never);
  else fetchMock.mockResolvedValueOnce({ status: 200, ok: true, json: () => never });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(editor.error).toBeTruthy();
  expect(editor.canEdit).toBe(false);
  if (phase === 'body') expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
});

it('un resultado desconocido mantiene el mismo comando tras navegar, hasta recibir el recibo correcto', async () => {
  fetchMock.mockResolvedValueOnce(reply(view)).mockRejectedValueOnce(new Error('offline'));
  await mount(); await review(); await act(() => editor.save());
  expect(editor.pending).toBe(true);
  const body = fetchMock.mock.calls[1][1].body;
  const command = JSON.parse(body);
  expect(command).toMatchObject({ expectedRevision: 0, expectedBookingDataRevision: 3, reviewed: true, rules: { minAdvanceMinutes: 60 } });
  const requestId = command.requestId;
  await act(async () => renderer.unmount());
  fetchMock.mockResolvedValueOnce(reply(view));
  await mount();
  expect(fetchMock.mock.calls[2][0]).toContain('?requestId=' + requestId);
  expect(editor.pending).toBe(true);
  expect(editor.canEdit).toBe(false);
  const operation = { requestId, commandFingerprint: 'b'.repeat(64), appliedRevision: 1, appliedAt: view.serverNow };
  const later = { ...view, policy: { ...view.policy, revision: 2 } };
  fetchMock.mockResolvedValueOnce(reply({ ...later, operation }));
  await act(() => editor.inspectPending());
  expect(editor.pending).toBe(true);
  const commandFingerprint = createHash('sha256').update(JSON.stringify({ v: 1, ...command })).digest('hex');
  fetchMock.mockResolvedValueOnce(reply({ ...later, operation: { ...operation, commandFingerprint }, replayed: true }));
  await act(() => editor.retryPending());
  expect(fetchMock.mock.calls[4][1].body).toBe(body);
  expect(editor.pending).toBe(false);
  expect(editor.value?.policy.revision).toBe(2);
  expect(editor.value?.operation?.appliedRevision).toBe(1);
});

it('una revisión desactualizada exige volver a leer antes de editar', async () => {
  fetchMock.mockResolvedValueOnce(reply(view)).mockResolvedValueOnce(reply({ code: 'BOOKING_TIME_POLICY_CHANGED' }, 409));
  await mount(); await review(); await act(() => editor.save());
  expect(editor.pending).toBe(false);
  expect(editor.canEdit).toBe(false);
  expect(editor.error).toBeTruthy();
  fetchMock.mockResolvedValueOnce(reply({ ...view, policy: { ...view.policy, revision: 1 } }));
  await act(() => editor.refresh());
  expect(editor.canEdit).toBe(true);
  expect(editor.reviewing).toBe(false);
});

it('oculta los datos al recibir un 403 de escritura aunque el cuerpo no llegue', async () => {
  const denied = Promise.withResolvers<void>();
  const body = Promise.withResolvers<unknown>();
  fetchMock.mockResolvedValueOnce(reply(view)).mockResolvedValueOnce({
    status: 403, ok: false, json: () => { denied.resolve(); return body.promise; },
  });
  await mount(); await review();
  let submission!: Promise<void>;
  await act(async () => { submission = editor.save(); await denied.promise; });
  expect(editor.value).toBeNull();
  expect(editor.draft).toBeNull();
  expect(editor.canEdit).toBe(false);
  await act(async () => { body.resolve({}); await submission; });
  expect(editor.value).toBeNull();
});

it('descarta una lectura sin recibo si el PUT devuelve antes una prueba válida', async () => {
  const started = Promise.withResolvers<void>();
  const write = Promise.withResolvers<Response>();
  const read = Promise.withResolvers<Response>();
  fetchMock.mockResolvedValueOnce(reply(view))
    .mockImplementationOnce(() => { started.resolve(); return write.promise; })
    .mockReturnValueOnce(read.promise);
  await mount(); await review();
  let submission!: Promise<void>, inspection!: Promise<void>;
  await act(async () => { submission = editor.save(); await editor.save(); await started.promise; });
  await act(async () => { inspection = editor.inspectPending(); });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const command = JSON.parse(fetchMock.mock.calls[1][1].body);
  const operation = { requestId: command.requestId, appliedRevision: 1, appliedAt: view.serverNow,
    commandFingerprint: createHash('sha256').update(JSON.stringify({ v: 1, ...command })).digest('hex') };
  await act(async () => {
    write.resolve(reply({ ...view, policy: { version: 1, revision: 1, rules: command.rules }, operation, replayed: false }));
    await submission;
    read.resolve(reply(view)); await inspection;
  });
  expect(editor.value?.policy.revision).toBe(1);
  expect(editor.value?.operation).toEqual(operation);
  expect(editor.pending).toBe(false);
});

it('avisa tras 20 s sin abortar el PUT ni iniciar otro al perder elegibilidad', async () => {
  vi.useFakeTimers();
  const write = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  fetchMock.mockResolvedValueOnce(reply(view)).mockImplementationOnce(() => { started.resolve(); return write.promise; });
  await mount(); await review();
  let submission!: Promise<void>;
  await act(async () => { submission = editor.save(); await started.promise; });
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(editor.message).toMatch(/demorando/);
  expect(fetchMock.mock.calls[1][1].signal).toBeUndefined();
  await act(async () => renderer.update(createElement(Harness, { id: 'demo-shop', available: false })));
  await act(async () => { write.reject(new Error('offline')); await submission; });
  expect(editor.pending).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
