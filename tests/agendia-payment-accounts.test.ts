import { afterEach, expect, it, vi } from 'vitest';
import { withAgendiaTransport } from './agendia-transport';
import { createCloudflareDatabase } from '@/lib/storage/database';
import { getSettings } from '@/lib/server/billing';
import { GET, PATCH } from '@/app/api/admin/payment-accounts/route';

const state = vi.hoisted(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('AGENDIA_ADMIN_UID', 'demo-operator');
  vi.stubEnv('AGENDIA_FIREBASE_PROJECT_ID', 'agendia-test');
  vi.stubEnv('FIREBASE_ADMIN_PROJECT_ID', 'agendia-test');
  return { db: null as unknown };
});
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => state.db,
  getAdminAuth: () => ({ verifyIdToken: async (uid: string) => ({
    uid, sub: uid, aud: 'agendia-test', iss: 'https://securetoken.google.com/agendia-test', email_verified: true,
  }) }),
}));
afterEach(() => { vi.unstubAllEnvs(); });

function request(body?: object, uid = 'demo-operator') {
  return new Request('https://agendia-app.pages.dev/api/admin/payment-accounts', {
    method: body ? 'PATCH' : 'GET', headers: { authorization: 'Bearer ' + uid, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
}

it('allows only the AgendIA operator to change payment destinations, atomically and without touching prices', async () => {
  await withAgendiaTransport(async () => {
    const db = createCloudflareDatabase();
    state.db = db;
    const account = { id: 'demo-destination', bankName: 'Demo', holderName: 'Ejemplo', accountType: 'Demo', accountNumber: '0000' };
    const create = { expectedRevision: 0, bankAccounts: [account] };
    expect((await GET(request(undefined, 'owner'))).status).toBe(403);
    expect((await PATCH(request(create, 'owner'))).status).toBe(403);
    expect(await (await GET(request())).json()).toEqual({ scope: 'agendia', revision: 0, bankAccounts: [] });
    expect((await PATCH(request({ ...create, monthlyPriceCOP: 1 }))).status).toBe(400);
    expect((await PATCH(request({ ...create, bankAccounts: [account, account] }))).status).toBe(400);
    await db.collection('platformSettings').doc('main').set({ monthlyPriceCOP: 45000 });
    const race = await Promise.all([PATCH(request(create)), PATCH(request(create))]);
    expect(race.map(response => response.status).sort()).toEqual([200, 409]);
    expect(await (await GET(request())).json()).toEqual({ scope: 'agendia', revision: 1, bankAccounts: [account] });
    expect(await getSettings(db)).toMatchObject({ companyName: 'AgendIA', monthlyPriceCOP: 45000, bankAccounts: [account] });
    expect(await getSettings(db)).not.toHaveProperty('updatedBy');
    expect((await PATCH(request({ expectedRevision: 1, bankAccounts: [{ ...account, accountNumber: '1111' }] }))).status).toBe(409);
    expect(await (await PATCH(request({ expectedRevision: 1, bankAccounts: [] }))).json()).toEqual({ scope: 'agendia', revision: 2, bankAccounts: [] });
    vi.stubEnv('AGENDIA_API_RUNTIME', '');
    expect((await GET(request())).status).toBe(404);
  });
}, 45000);
