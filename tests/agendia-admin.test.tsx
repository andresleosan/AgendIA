import { act, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AdminPage from '@/app/(agendia)/admin/agendia/page';

const state = vi.hoisted(() => ({
  request: vi.fn(), user: { uid: 'demo-operator' }, authEpoch: 1, isSuperadmin: true, scope: 'agendia' as string | undefined,
  isCurrentSession: vi.fn(), signOut: vi.fn(),
}));
vi.mock('@/lib/client/api', () => ({ apiFetch: state.request }));
vi.mock('@/components/auth-provider', () => ({
  useAuth: () => state,
  AuthGate: ({ admin, children }: { admin: boolean; children: ReactNode }) =>
    admin && state.isSuperadmin ? children : <p>Acceso restringido</p>,
}));

const business = { id: 'shop_1', name: 'Taller Azul', ownerEmail: 'owner@example.test', slug: 'taller-azul', subscription: { status: 'active', currentPeriodEndsAt: 1800000000000 } };
const receipt = { id: 'payment_1', tenantId: business.id, tenantName: business.name, amountCOP: 5000, kind: 'paid_trial', appointmentAllowance: 10, submittedAt: 1700000000000, status: 'pending', bankSelected: 'Banco de pruebas' };
const list = { scope: 'agendia', businesses: [business], receipts: [receipt] };
const accountsPath = '/api/admin/payment-accounts';
const account = { id: 'demo_account_a', bankName: 'Entidad de prueba', accountType: 'Ahorros', accountNumber: '00001000', holderName: 'Ejemplo de prueba' };
const accounts = { scope: 'agendia', revision: 3, bankAccounts: [account] };
const image = { scope: 'agendia', receiptDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
const capability = { configured: true, revision: 7, dataMode: 'general', representedMinorsEnabled: false, admission: 'active', canStartBooking: true, canUseInference: true };
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let view: ReactTestRenderer;
const rendered = () => JSON.stringify(view.toJSON());
const label = (n: ReactTestInstance) => n.children.filter(item => typeof item === 'string').join('');
const button = (text: string) => view.root.findAllByType('button').find(b => label(b) === text)!;
const click = async (text: string) => {
  const target = button(text);
  expect(target, text).toBeDefined();
  expect(target.props.disabled).not.toBe(true);
  await act(async () => { target.props.onClick(); });
};
const mount = async () => { await act(async () => { view = create(<AdminPage />); }); };
const payments = () => state.request.mock.calls.filter(([, init]) => init.method === 'PATCH');

beforeEach(() => {
  state.authEpoch = 1;
  state.scope = 'agendia';
  state.isSuperadmin = true;
  state.isCurrentSession.mockReset().mockImplementation((uid, epoch) => uid === state.user.uid && epoch === state.authEpoch);
  state.request.mockReset().mockResolvedValue(list);
});
afterEach(async () => { await act(async () => view?.unmount()); });

it('requires the AgendIA admin gate before loading any commercial data', async () => {
  state.isSuperadmin = false;
  await mount();
  expect(state.request).not.toHaveBeenCalled();
  expect(rendered()).toContain('Acceso restringido');
});

it.each([undefined, 'sarin'])('rejects direct access by an admin from another session scope (%s)', async scope => {
  state.scope = scope;
  await mount();
  expect(state.request).not.toHaveBeenCalled();
  expect(rendered()).toContain('Esta sesión no permite administrar AgendIA.');
});

it('shows commercial data only, with no engine, chatbot or channel controls', async () => {
  await mount();
  expect(state.request.mock.calls.map(c => c[0])).toEqual(['/api/admin']);
  expect(state.request.mock.calls[0][2]).toBe(state.user.uid);
  expect(rendered()).toContain('Taller Azul');
  expect(rendered()).not.toMatch(/OpenAI|WhatsApp|DeepSeek|Ollama|\/admin\/assistant|Control de Sarin/);
  await click('Negocios');
  expect(rendered()).toContain(business.ownerEmail);
  const search = view.root.findByType('input');
  await act(async () => search.props.onChange({ target: { value: 'ausente' } }));
  expect(rendered()).not.toContain(business.ownerEmail);
  expect(rendered()).toContain('Sin resultados');
});

it.each(['sarin', undefined])('rejects a snapshot without the AgendIA scope (%s)', async scope => {
  state.request.mockResolvedValueOnce({ ...list, scope });
  await mount();
  expect(rendered()).not.toContain(business.name);
  expect(view.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
});

it('requests a private receipt only on demand and confirms payment exactly once', async () => {
  await mount();
  expect(button('Aprobar')).toBeUndefined();
  state.request.mockResolvedValueOnce(image);
  await click('Ver comprobante');
  expect(state.request.mock.calls[1][0]).toBe('/api/admin?receiptId=payment_1');
  expect(view.root.findByType('img').props.src).toBe(image.receiptDataUrl);
  expect(button('Aprobar')).toBeUndefined();
  await act(async () => view.root.findByType('img').props.onLoad());
  await click('Aprobar');
  expect(payments()).toHaveLength(0);
  const confirm = button('Confirmar aprobación');
  state.request.mockResolvedValueOnce({ scope: 'agendia', receipt: { ...receipt, status: 'approved' } })
    .mockResolvedValueOnce({ ...list, receipts: [{ ...receipt, status: 'approved' }] });
  await act(async () => { confirm.props.onClick(); confirm.props.onClick(); });
  expect(payments()).toHaveLength(1);
  expect(JSON.parse(payments()[0][1].body)).toEqual({ paymentId: receipt.id, action: 'approve' });
  expect(rendered()).not.toContain('data:image');
  expect(rendered()).toContain('Pago aprobado');
});

it('requires a reason for rejection and blocks duplicate commands on uncertain outcomes', async () => {
  await mount();
  state.request.mockResolvedValueOnce(image);
  await click('Ver comprobante');
  await act(async () => view.root.findByType('img').props.onLoad());
  await click('Rechazar');
  expect(button('Confirmar rechazo').props.disabled).toBe(true);
  await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: '  Falta la fecha  ' } }));
  state.request.mockRejectedValueOnce(new Error('network'));
  await click('Confirmar rechazo');
  expect(JSON.parse(payments()[0][1].body)).toEqual({ paymentId: receipt.id, action: 'reject', rejectionReason: 'Falta la fecha' });
  expect(rendered()).not.toContain('data:image');
  expect(rendered()).not.toContain('Falta la fecha');
  expect(button('Confirmar rechazo')).toBeUndefined();
  expect(rendered()).toContain('Actualiza');
});

it.each([
  { scope: 'agendia', receiptDataUrl: 'https://example.test/demo.png' },
  { scope: 'agendia', receiptDataUrl: 'data:image/svg+xml;base64,AA==' },
  { ...image, scope: 'sarin' },
])('does not render remotely hosted images, SVG or other scopes', async response => {
  await mount();
  state.request.mockResolvedValueOnce(response);
  await click('Ver comprobante');
  expect(view.root.findAllByType('img')).toHaveLength(0);
  expect(button('Aprobar')).toBeUndefined();
});

it.each([
  { scope: 'agendia', receipt: { ...receipt, status: 'approved', tenantId: 'different-shop' } },
  { scope: 'sarin', receipt: { ...receipt, status: 'approved' } },
  { scope: 'agendia', receipt },
])('prevents false success on a mismatched payment confirmation', async response => {
  await mount();
  state.request.mockResolvedValueOnce(image);
  await click('Ver comprobante');
  await act(async () => view.root.findByType('img').props.onLoad());
  await click('Aprobar');
  state.request.mockResolvedValueOnce(response);
  await click('Confirmar aprobación');
  expect(rendered()).not.toContain('Pago aprobado');
  expect(rendered()).not.toContain(business.name);
  expect(rendered()).toContain('No se pudo confirmar');
});

it('removes the full workspace on denied receipt headers without waiting for a body', async () => {
  await mount();
  state.request.mockImplementationOnce((_, __, ___, ____, status) => {
    status(403);
    return new Promise(() => {});
  });
  await click('Ver comprobante');
  expect(rendered()).not.toContain(business.name);
  expect(rendered()).toContain('acceso');
});

it('discards a delayed response for an earlier auth epoch of the same account', async () => {
  let finish!: (value: unknown) => void;
  state.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  state.authEpoch++;
  state.request.mockResolvedValueOnce({ scope: 'agendia', businesses: [], receipts: [] });
  await act(async () => view.update(<AdminPage />));
  await act(async () => finish(list));
  expect(rendered()).not.toContain(business.name);
});

it('sends the current business and policy revision and distinguishes a pending transition', async () => {
  await mount();
  await click('Negocios');
  state.request.mockResolvedValueOnce({ scope: 'agendia', capability });
  await click('Revisar clasificación');
  expect(state.request.mock.calls.at(-1)?.[0]).toBe('/api/admin/booking-data-policy?businessId=shop_1');
  expect(button('Guardar clasificación').props.disabled).toBe(true);
  await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: 'Formulario revisado' } }));
  await click('Guardar clasificación');
  state.request.mockResolvedValueOnce({ scope: 'agendia', outcome: 'pending', capability: { ...capability, revision: 8, admission: 'transitioning', canStartBooking: false, canUseInference: false } });
  await click('Confirmar clasificación');
  expect(payments()).toHaveLength(1);
  expect(payments()[0][0]).toBe('/api/admin/booking-data-policy');
  expect(JSON.parse(payments()[0][1].body)).toMatchObject({ action: 'classify', businessId: business.id, expectedRevision: 7, requestId: expect.any(String) });
  expect(rendered()).toContain('en curso');
  expect(rendered()).not.toContain('Clasificación guardada');
});

it('requires a verified current revision when reactivating a suspended business', async () => {
  await mount();
  await click('Negocios');
  state.request.mockResolvedValueOnce({ scope: 'agendia', capability: {
    ...capability, admission: 'administrative_review', canStartBooking: false, canUseInference: false,
  } });
  await click('Revisar clasificación');
  expect(button('Guardar clasificación')).toBeUndefined();
  expect(button('Suspender reservas')).toBeUndefined();
  await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: 'Datos revisados' } }));
  await click('Reanudar reservas');
  expect(payments()).toHaveLength(0);
  state.request.mockResolvedValueOnce({ scope: 'agendia', outcome: 'applied', capability: { ...capability, revision: 8 } });
  await click('Confirmar reanudación');
  expect(JSON.parse(payments()[0][1].body)).toMatchObject({ action: 'resume', businessId: business.id, expectedRevision: 7 });
  expect(rendered()).toContain('Reservas reanudadas.');
});

it('does not report a successful suspension if the server returns stale or inconsistent policy data', async () => {
  await mount();
  await click('Negocios');
  state.request.mockResolvedValueOnce({ scope: 'agendia', capability });
  await click('Revisar clasificación');
  await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: 'Datos pendientes' } }));
  await click('Suspender reservas');
  state.request.mockResolvedValueOnce({ scope: 'agendia', outcome: 'applied', capability });
  await click('Confirmar suspensión');
  expect(JSON.parse(payments()[0][1].body)).toMatchObject({ action: 'suspend' });
  expect(rendered()).not.toContain('Reservas suspendidas.');
  expect(rendered()).toContain('No se pudo confirmar');
});

async function openAccounts(response: unknown = accounts) {
  await mount();
  expect(state.request.mock.calls.map(call => call[0])).toEqual(['/api/admin']);
  state.request.mockResolvedValueOnce(response);
  await click('Medios de pago');
  expect(state.request.mock.calls[1][0]).toBe(accountsPath);
  expect(state.request.mock.calls[1][2]).toBe(state.user.uid);
}
async function fillAccount(field: string, value: string, index = 0) {
  const input = view.root.findAllByType('input').filter(item => item.props.name === field)[index];
  await act(async () => input.props.onChange({ target: { value } }));
}
const confirmAccounts = () => state.request.mockImplementationOnce(async (_, init) => {
  const { expectedRevision, bankAccounts } = JSON.parse(init.body);
  return { scope: 'agendia', revision: expectedRevision + 1, bankAccounts };
});

it('allows the first transfer destination only after reviewing the exact business-facing fields', async () => {
  await openAccounts({ ...accounts, revision: 0, bankAccounts: [] });
  expect(rendered()).toContain('No hay cuentas publicadas');
  await click('Agregar cuenta');
  expect(button('Revisar cambios').props.disabled).toBe(true);
  expect(view.root.findAllByType('input').map(node => node.props.name))
    .toEqual(['bankName', 'accountType', 'accountNumber', 'holderName', 'holderDoc']);
  for (const [field, value] of Object.entries(account)) if (field !== 'id') await fillAccount(field, '  ' + value + '  ');
  await click('Revisar cambios');
  expect(view.root.findAllByType('input')).toHaveLength(0);
  expect(rendered()).toContain(account.accountNumber);
  expect(payments()).toHaveLength(0);
  confirmAccounts();
  const buttonNode = button('Publicar cuentas');
  await act(async () => { buttonNode.props.onClick(); buttonNode.props.onClick(); });
  expect(payments()).toHaveLength(1);
  expect(payments()[0][0]).toBe(accountsPath);
  expect(JSON.parse(payments()[0][1].body)).toEqual({
    expectedRevision: 0, bankAccounts: [{ ...account, id: expect.stringMatching(/^[a-f0-9-]{36}$/) }],
  });
  expect(rendered()).toContain('Medios de pago actualizados');
  expect(rendered()).not.toContain(account.accountNumber);
});

it('replaces the ID of an edited destination and preserves unchanged accounts after reviewing again', async () => {
  const second = { ...account, id: 'demo_account_b', accountNumber: '00000002', holderDoc: 'DOC-FICTICIO' };
  await openAccounts({ ...accounts, bankAccounts: [account, second] });
  expect(button('Revisar cambios').props.disabled).toBe(true);
  await fillAccount('accountNumber', '00000003');
  await click('Revisar cambios');
  await click('Volver a editar');
  expect(button('Publicar cuentas')).toBeUndefined();
  await fillAccount('accountNumber', '00000004');
  await click('Revisar cambios');
  confirmAccounts();
  await click('Publicar cuentas');
  const payload = JSON.parse(payments()[0][1].body);
  expect(payload.expectedRevision).toBe(accounts.revision);
  expect(payload.bankAccounts).toEqual([{ ...account, id: expect.any(String), accountNumber: '00000004' }, second]);
  expect(payload.bankAccounts[0].id).not.toBe(account.id);
});

it('requires an additional acknowledgment before disabling receipt uploads', async () => {
  await openAccounts();
  await click('Retirar cuenta');
  await click('Revisar cambios');
  expect(rendered()).toContain('no podrán enviar comprobantes');
  expect(button('Retirar todas las cuentas').props.disabled).toBe(true);
  expect(payments()).toHaveLength(0);
  await act(async () => view.root.findByType('input').props.onChange({ target: { checked: true } }));
  confirmAccounts();
  await click('Retirar todas las cuentas');
  expect(JSON.parse(payments()[0][1].body)).toEqual({ expectedRevision: 3, bankAccounts: [] });
  expect(rendered()).toContain('Se retiraron todas las cuentas');
});

it.each([{ ...accounts, scope: 'sarin' }, { ...accounts, bankAccounts: [account, account] }])(
  'rejects an invalid account snapshot before showing any bank information', async response => {
    await openAccounts(response);
    expect(rendered()).not.toContain(account.accountNumber);
    expect(button('Agregar cuenta')).toBeUndefined();
  },
);

it('clears a pending account edit on auth epoch change', async () => {
  await openAccounts();
  await fillAccount('accountNumber', '00007777');
  await click('Revisar cambios');
  const stale = button('Publicar cuentas');
  state.authEpoch++;
  await act(async () => { stale.props.onClick(); view.update(<AdminPage />); });
  expect(rendered()).not.toContain('00007777');
  expect(payments()).toHaveLength(0);
});

it('discards an unverified publication when the account response does not match the reviewed change', async () => {
  await openAccounts();
  await fillAccount('accountNumber', '00009999');
  await click('Revisar cambios');
  state.request.mockResolvedValueOnce({ ...accounts, revision: 4 });
  await click('Publicar cuentas');
  expect(rendered()).toContain('No se pudo confirmar');
  expect(rendered()).not.toContain('00009999');
  expect(button('Publicar cuentas')).toBeUndefined();
});

it('limits the editor to ten accounts and discards changes on close', async () => {
  await openAccounts({ ...accounts, bankAccounts: Array.from({ length: 10 }, (_, n) => ({ ...account, id: 'demo_' + n })) });
  expect(button('Agregar cuenta').props.disabled).toBe(true);
  await fillAccount('accountNumber', '00003333');
  await click('Cerrar');
  expect(rendered()).not.toContain('00003333');
  expect(payments()).toHaveLength(0);
});

it('handles a revision conflict without trying to overwrite the newer publication', async () => {
  await openAccounts();
  await fillAccount('holderDoc', 'ID-FICTICIO');
  await click('Revisar cambios');
  state.request.mockImplementationOnce(async (_, __, ___, ____, status) => {
    status(409);
    throw new Error('conflict');
  });
  await click('Publicar cuentas');
  expect(rendered()).toContain('Los medios de pago cambiaron');
  expect(rendered()).not.toContain('ID-FICTICIO');
  expect(payments()).toHaveLength(1);
  expect(button('Publicar cuentas')).toBeUndefined();
});
