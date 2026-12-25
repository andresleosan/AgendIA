import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Business } from '@/types/firestore';
import { GET as session } from '@/app/api/session/route';
import { GET as panel, PATCH as decide } from '@/app/api/admin/route';
import { GET as classification, PATCH as classify } from '@/app/api/admin/booking-data-policy/route';
import { assertOwner } from '@/lib/server/businesses';

const fixture = vi.hoisted(() => {
  const privateValue = 'internal-only';
  const business = { id: 'b', ownerUid: 'owner', name: 'Demo', ownerEmail: 'owner@example.test', slug: 'demo', secret: privateValue, subscription: { status: 'active', currentPeriodEndsAt: 1, secret: privateValue } };
  const receipt = { id: 'proof', tenantId: 'b', status: 'approved', receiptDataUrl: privateValue, submittedByUid: privateValue };
  return { business, receipt, verify: vi.fn(), get: vi.fn(async () => ({ docs: [{ id: business.id, data: () => business }] })),
    review: vi.fn(async () => ({ receipt, business })), save: vi.fn() };
});
vi.mock('@/lib/firebase/admin', () => ({
  getAdminAuth: () => ({ verifyIdToken: fixture.verify }),
  getAdminDb: () => ({ collection: () => ({ orderBy: () => ({ limit: () => ({ get: fixture.get }) }) }) }),
}));
vi.mock('@/lib/server/billing', () => ({
  readReceipts: async () => [fixture.receipt], readReceiptImage: async () => 'image', reviewPayment: fixture.review, saveSettings: fixture.save,
}));
vi.mock('@/lib/server/businesses', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/server/businesses')>(), getBusiness: async () => fixture.business,
}));
vi.mock('@/lib/server/booking-data-policy', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/server/booking-data-policy')>(),
  readBookingDataPolicy: async () => ({ capability: { revision: 1 }, policy: 'sensitive' }),
}));
vi.mock('@/lib/booking-admission-release', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/booking-admission-release')>(), BOOKING_ADMISSION_RELEASE: 'enforce',
}));
vi.mock('@/lib/server/booking-policy-commands', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/server/booking-policy-commands')>(),
  executeAdminBookingPolicy: async () => ({ outcome: 'pending', capability: { revision: 2 }, operation: { phase: 'pending' }, policy: 'sensitive' }),
}));

const project = 'agendia-test';
const valid = { uid: 'admin', sub: 'admin', aud: project, iss: 'https://securetoken.google.com/' + project, email_verified: true };
const request = (query = '', body?: object) => new Request('https://agendia-app.pages.dev/api/admin' + query, {
  method: body ? 'PATCH' : 'GET',
  headers: { authorization: 'Bearer synthetic', 'content-type': 'application/json' },
  body: body && JSON.stringify(body),
});
beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('AGENDIA_FIREBASE_PROJECT_ID', project);
  vi.stubEnv('FIREBASE_ADMIN_PROJECT_ID', project);
  vi.stubEnv('SUPERADMIN_UID', 'legacy');
  vi.stubEnv('AGENDIA_ADMIN_UID', 'admin');
  fixture.verify.mockResolvedValue(valid);
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it('requires a verified session from the selected project and checks revocation', async () => {
  expect((await panel(new Request('https://agendia-app.pages.dev/api/admin'))).status).toBe(401);
  for (const invalid of [{ aud: 'sarinbotsaas' }, { iss: 'https://securetoken.google.com/sarinbotsaas' }, { sub: 'other' }, { uid: '' }, { email_verified: false }]) {
    fixture.verify.mockResolvedValueOnce({ ...valid, ...invalid });
    expect((await panel(request())).status).toBe(401);
  }
  fixture.verify.mockRejectedValueOnce(new Error('revoked'));
  expect((await session(request())).status).toBe(401);
  expect(fixture.verify).toHaveBeenCalledWith('synthetic', true);
  expect(fixture.get).not.toHaveBeenCalled();
});

it('does not inherit the Hub role, grant a role by default, or give ownership across tenants', async () => {
  fixture.verify.mockResolvedValue({ ...valid, uid: 'legacy', sub: 'legacy' });
  for (const route of [panel, decide, classification, classify]) expect((await route(request())).status).toBe(403);
  expect(await (await session(request())).json()).toMatchObject({ scope: 'agendia', isSuperadmin: false });
  vi.stubEnv('AGENDIA_ADMIN_UID', '');
  fixture.verify.mockResolvedValue(valid);
  expect((await panel(request())).status).toBe(403);
  expect(() => assertOwner(fixture.business as unknown as Business, 'owner-of-second-business')).toThrow();
  expect(() => assertOwner(fixture.business as unknown as Business, 'owner')).not.toThrow();
  expect(fixture.get).not.toHaveBeenCalled();
  expect(fixture.review).not.toHaveBeenCalled();
});

it('returns only fields used by AgendIA and accepts payment reviews without Hub settings', async () => {
  expect(await (await session(request())).json()).toMatchObject({ scope: 'agendia', isSuperadmin: true });
  const response = await panel(request());
  expect(response.headers.get('cache-control')).toBe('no-store');
  const result = await response.json();
  expect(result).toMatchObject({ scope: 'agendia', businesses: [{ id: 'b' }], receipts: [{ id: 'proof' }] });
  expect(JSON.stringify(result)).not.toContain('internal-only');
  expect((await panel(request('?focusPayment=proof'))).status).toBe(400);
  expect((await panel(request('?receiptId=p&receiptId=q'))).status).toBe(400);
  expect(await (await panel(request('?receiptId=proof'))).json()).toEqual({ scope: 'agendia', receiptDataUrl: 'image' });
  expect((await decide(request('', { action: 'settings', settings: {} }))).status).toBe(400);
  expect(fixture.save).not.toHaveBeenCalled();
  const approved = await decide(request('', { action: 'approve', paymentId: 'proof' }));
  expect(await approved.json()).toEqual({ scope: 'agendia', receipt: { id: 'proof', tenantId: 'b', status: 'approved' } });
  expect(fixture.review).toHaveBeenCalledOnce();
});

it('limits policy reads and writes to the operational result', async () => {
  expect(await (await classification(request('?businessId=b'))).json()).toEqual({ scope: 'agendia', capability: { revision: 1 } });
  const change = await classify(request('', { businessId: 'b', action: 'classify', requestId: 'request-123', expectedRevision: 1, reason: 'Revisión', dataMode: 'general', representedMinorsEnabled: false }));
  expect(change.status).toBe(202);
  expect(await change.json()).toEqual({ scope: 'agendia', outcome: 'pending', capability: { revision: 2 }, operation: { phase: 'pending' } });
});
