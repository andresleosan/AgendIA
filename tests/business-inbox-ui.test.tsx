import { act, createElement } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BusinessInbox } from '@/components/business-inbox';
import { apiFetch, ApiError } from '@/lib/client/api';
import type { InboxPage, InboxThread } from '@/lib/business-inbox';

const auth = vi.hoisted(() => ({ uid: 'demo-user', epoch: 1 }));
vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({ user: { uid: auth.uid }, authEpoch: auth.epoch,
  isCurrentSession: (uid: string, epoch: number) => auth.uid === uid && auth.epoch === epoch }) }));
vi.mock('@/lib/client/api', async original => ({ ...await original<typeof import('@/lib/client/api')>(), apiFetch: vi.fn() }));
vi.mock('@/components/app-shell', () => ({ buttonClass: 'primary', fieldClass: 'field' }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.parse('2030-01-01T16:00:00Z');
const thread: InboxThread = { id: 'thread-demo1', revision: 3, createdAt: now, updatedAt: now, expiresAt: now + 86400000, state: 'assistant' };
const empty: InboxPage = { threads: [], nextCursor: null, thread: null, messages: [], nextBefore: null };
const message = (sequence: number) => ({ sequence, actor: 'client' as const, text: 'Consulta de prueba ' + sequence, createdAt: now });
const page: InboxPage = { ...empty, thread, messages: [message(1)] };
const root = '/api/businesses/demo-shop/inbox';
const api = vi.mocked(apiFetch);
let tree: ReactTestRenderer | undefined;
const props = (role: 'client' | 'owner' = 'client') => ({ businessId: 'demo-shop', role, businessName: 'Taller Demo' });
const mount = async (role: 'client' | 'owner' = 'client') => { await act(async () => { tree = create(createElement(BusinessInbox, props(role))); }); };
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const content = () => text(tree!.root);
const button = (label: string) => tree!.root.findAllByType('button').find(node => text(node).includes(label))!;
const click = async (label: string) => { await act(async () => { button(label).props.onClick(); }); };
const writes = () => api.mock.calls.filter(([, init]) => init?.method === 'POST');
const input = () => tree!.root.findAllByType('textarea')[0];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); api.mockReset(); auth.uid = 'demo-user'; auth.epoch = 1; });
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.useRealTimers(); });

it('is voluntary, loads no private chat and requires express consent before opening', async () => {
  api.mockResolvedValueOnce(empty).mockResolvedValueOnce({ thread, replayed: false }).mockResolvedValueOnce(page);
  await mount(); expect(api).not.toHaveBeenCalled(); await click('Mensajes con el negocio');
  expect(input()).toBeUndefined(); expect(button('Iniciar conversación').props.disabled).toBe(true);
  await click('Iniciar conversación'); expect(writes()).toHaveLength(0);
  expect(content()).toContain('24 horas');
  await act(async () => tree!.root.findByType('input').props.onChange({ target: { checked: true } }));
  await click('Iniciar conversación');
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ kind: 'open', requestId: expect.any(String), accepted: true, noticeVersion: 1 });
  expect(input().props.value).toBe('');
  expect(api.mock.calls.every(([path]) => path.startsWith(root))).toBe(true);
});
it('hides message entry when the optional channel is unavailable', async () => {
  api.mockRejectedValue(new ApiError('PRIVATE_CONFIGURATION', 503, 'INBOX_UNAVAILABLE'));
  await mount(); await click('Mensajes con el negocio');
  expect(content()).not.toContain('PRIVATE_CONFIGURATION'); expect(input()).toBeUndefined();
  expect(tree!.root.findAllByType('input')).toHaveLength(0); expect(writes()).toHaveLength(0);
});
it('recovers a thread on reload and withdraws without a second consent or another send', async () => {
  api.mockResolvedValueOnce(page).mockResolvedValueOnce({ thread: null, replayed: false }).mockResolvedValueOnce(empty);
  await mount(); await click('Mensajes con el negocio'); expect(content()).toContain('Consulta de prueba 1');
  await click('Retirar permiso y borrar'); expect(writes()).toHaveLength(0); await click('Confirmar borrado');
  expect(JSON.parse(String(writes()[0][1]?.body))).toMatchObject({ kind: 'withdraw', threadId: thread.id, expectedRevision: 3 });
  expect(content()).not.toContain('Consulta de prueba 1'); expect(input()).toBeUndefined();
  expect(tree!.root.findByType('input').props.checked).toBe(false);
});
it('keeps one request after an uncertain send, with no auto-resend or copied draft', async () => {
  api.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ thread: { ...thread, revision: 4 }, replayed: true }).mockResolvedValueOnce({ ...page, thread: { ...thread, revision: 4 } });
  await mount(); await click('Mensajes con el negocio');
  await act(async () => input().props.onChange({ target: { value: '¿Atienden los lunes?' } }));
  const send = button('Enviar mensaje').props.onClick;
  await act(async () => { send(); send(); }); expect(writes()).toHaveLength(1);
  await click('Reintentar solicitud'); expect(writes()).toHaveLength(2);
  expect(writes()[0][1]?.body).toBe(writes()[1][1]?.body);
  expect(JSON.parse(String(writes()[0][1]?.body))).toMatchObject({ kind: 'send', text: '¿Atienden los lunes?', expectedRevision: 3 });
  expect(input().props.value).toBe('');
});
it('paginates the owner list and messages, requires takeover before reply and closes privately', async () => {
  const owned = { ...thread, state: 'owner' as const, revision: 4 };
  const closed = { ...thread, state: 'closed' as const, revision: 5 };
  api.mockResolvedValueOnce({ ...empty, threads: [thread], nextCursor: 'next/page' })
    .mockResolvedValueOnce({ ...empty, threads: [thread] })
    .mockResolvedValueOnce({ ...page, messages: [message(2)], nextBefore: 2 }).mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ thread: owned, replayed: false }).mockResolvedValueOnce({ ...page, thread: owned })
    .mockResolvedValueOnce({ thread: closed, replayed: false }).mockResolvedValueOnce({ ...page, thread: closed });
  await mount('owner'); await click('Bandeja de clientes'); await click('Más conversaciones');
  expect(api.mock.calls[1][0]).toContain('cursor=next%2Fpage');
  await click('Ver conversación'); expect(input()).toBeUndefined(); await click('Mensajes anteriores');
  expect(api.mock.calls[3][0]).toContain('before=2');
  expect(content().indexOf('Consulta de prueba 1')).toBeLessThan(content().indexOf('Consulta de prueba 2'));
  await click('Tomar conversación'); expect(input()).toBeDefined();
  await click('Cerrar conversación'); await click('Confirmar cierre'); expect(input()).toBeUndefined();
  expect(writes().map(([, init]) => JSON.parse(String(init?.body)).kind)).toEqual(['take', 'close']);
});
it('drops delayed messages on account change and prevents retained handlers from posting', async () => {
  let finish!: (value: unknown) => void;
  api.mockResolvedValueOnce(page).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await mount(); await click('Mensajes con el negocio');
  await act(async () => input().props.onChange({ target: { value: 'PRIVATE_DRAFT' } }));
  const send = button('Enviar mensaje').props.onClick; await click('Actualizar mensajes');
  auth.uid = 'demo-other'; auth.epoch++;
  await act(async () => tree!.update(createElement(BusinessInbox, props())));
  await act(async () => { finish(page); send(); });
  expect(content()).not.toContain('Consulta de prueba'); expect(input()).toBeUndefined(); expect(writes()).toHaveLength(0);
});
it.each([403, 410, 428])('masks data after server revocation or expiry (%s)', async status => {
  api.mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiError('private', status));
  await mount(); await click('Mensajes con el negocio');
  await click('Actualizar mensajes');
  expect(content()).not.toContain('Consulta de prueba'); expect(input()).toBeUndefined();
  expect(writes()).toHaveLength(0);
});
it('requires a fresh edit after the owner takes over instead of replaying stale assistant state', async () => {
  const owned = { ...thread, state: 'owner' as const, revision: 4 };
  api.mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiError('changed', 409, 'INBOX_CHANGED'))
    .mockResolvedValueOnce({ ...page, thread: owned });
  await mount(); await click('Mensajes con el negocio');
  await act(async () => input().props.onChange({ target: { value: '¿Hay cupos?' } }));
  const retained = button('Enviar mensaje').props.onClick;
  await click('Enviar mensaje');
  expect(content()).toContain('Atiende el negocio');
  expect(input().props.value).toBe('¿Hay cupos?');
  await act(async () => retained()); expect(writes()).toHaveLength(1);
});
it('hides the conversation at expiry and rejects a captured send', async () => {
  api.mockResolvedValueOnce({ ...page, thread: { ...thread, expiresAt: now + 1000 } });
  await mount(); await click('Mensajes con el negocio');
  await act(async () => input().props.onChange({ target: { value: 'Mensaje pendiente' } }));
  const retained = button('Enviar mensaje').props.onClick;
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(content()).not.toContain('Consulta de prueba');
  await act(async () => retained()); expect(writes()).toHaveLength(0);
});
it('revokes an open conversation on the next permission check without sending a draft', async () => {
  api.mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiError('revoked', 403));
  await mount(); await click('Mensajes con el negocio');
  await act(async () => input().props.onChange({ target: { value: 'Mensaje pendiente' } }));
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(input()).toBeUndefined(); expect(content()).not.toContain('Consulta de prueba');
  expect(writes()).toHaveLength(0);
});
it('never returns old messages upon switching to another business', async () => {
  api.mockResolvedValueOnce(page).mockResolvedValueOnce(empty);
  await mount(); await click('Mensajes con el negocio');
  await act(async () => tree!.update(createElement(BusinessInbox, { ...props(), businessId: 'demo-shop2' })));
  expect(content()).not.toContain('Consulta de prueba');
  await click('Mensajes con el negocio');
  expect(api.mock.calls.at(-1)?.[0]).toBe('/api/businesses/demo-shop2/inbox?role=client');
  expect(input()).toBeUndefined();
});
it('allows only the owner of a taken thread to reply and clears the draft when closed elsewhere', async () => {
  const owned = { ...thread, state: 'owner', revision: 4 };
  api.mockResolvedValueOnce({ ...empty, threads: [owned] }).mockResolvedValueOnce({ ...page, thread: owned })
    .mockResolvedValueOnce({ thread: { ...owned, revision: 5 }, replayed: false })
    .mockResolvedValueOnce({ ...page, thread: { ...owned, revision: 5 } })
    .mockResolvedValueOnce({ ...page, thread: { ...owned, revision: 6, state: 'closed' } });
  await mount('owner'); await click('Bandeja de clientes'); await click('Ver conversación');
  await act(async () => input().props.onChange({ target: { value: 'Sí, atendemos los lunes.' } }));
  await click('Enviar mensaje');
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ kind: 'send', threadId: thread.id, requestId: expect.any(String), expectedRevision: 4, text: 'Sí, atendemos los lunes.' });
  expect(writes()[0][0]).toBe(root);
  await act(async () => input().props.onChange({ target: { value: 'Borrador local' } }));
  const retained = button('Enviar mensaje').props.onClick;
  await click('Actualizar mensajes'); await act(async () => retained());
  expect(content()).toContain('Conversación cerrada');
  expect(input()).toBeUndefined(); expect(writes()).toHaveLength(1);
});
it('rejects a mismatched owner thread response before showing its messages', async () => {
  api.mockResolvedValueOnce({ ...empty, threads: [thread] }).mockResolvedValueOnce({ ...page, thread: { ...thread, id: 'other-thread' } });
  await mount('owner'); await click('Bandeja de clientes'); await click('Ver conversación');
  expect(content()).not.toContain('Consulta de prueba 1');
  expect(input()).toBeUndefined();
  expect(writes()).toHaveLength(0);
});
