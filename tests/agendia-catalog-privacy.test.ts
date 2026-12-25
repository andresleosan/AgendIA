import { afterEach, expect, it, vi } from 'vitest';
import { GET as business } from '@/app/api/businesses/route';
import { GET as qr } from '@/app/api/businesses/qr-kit/route';
import { GET as billing, POST as receipt } from '@/app/api/billing/route';
import { POST as redeem } from '@/app/api/invitations/redeem/route';
import { GET as catalog } from '@/app/api/businesses/[id]/catalog/route';
import { businessIdForOwner } from '@/lib/server/businesses';
import { updateConsent } from '@/lib/server/consent';
import { readAvailability } from '@/lib/server/bookings';
import { updateServiceArchive } from '@/lib/server/service-archive';
import type { Database } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import { memoryFirestore } from './memoryFirestore';
import { acceptSyntheticConsent } from './consent-fixtures';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as active, ownerRescheduleSource, ownerRescheduleNow } from './owner-rescheduling-contract';

const state = vi.hoisted(() => ({ db: null as Database | null, saved: null as Business | null }));
vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => state.db }));
vi.mock('@/lib/server/auth', () => ({ independentApi: () => true, requireUser: async () => owner }));
vi.mock('@/lib/server/billing', () => ({
  getSettings: async () => ({}), readReceipts: async () => [],
  submitReceipt: async () => ({ business: state.saved, receipt: { id: 'existing' } }),
}));
vi.mock('@/lib/server/invitations', () => ({ redeemInvitation: async () => ({ business: state.saved, replayed: true }) }));
vi.mock('@/lib/server/response-quota', () => ({ getResponseQuota: async () => ({}) }));
vi.mock('@/lib/server/whatsapp-config', () => ({ getWhatsAppBusinessStatus: async () => ({ ready: false }) }));

afterEach(() => { state.db = null; state.saved = null; vi.restoreAllMocks(); });

it('retains the buffer of legacy appointments without rewriting them when an offer is archived', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(ownerRescheduleNow);
  const db = state.db = memoryFirestore().db as unknown as Database;
  const other = { ...active.services[0], id: 'demo-other', bufferMinutes: 0 };
  const ref = db.collection('businesses').doc(active.id);
  await ref.set({ ...active, services: [...active.services, other] });
  await acceptSyntheticConsent(db, owner.uid);
  const { reservedUntilAt: _unset, ...legacy } = ownerRescheduleSource;
  const saved = ref.collection('appointments').doc(legacy.id);
  await saved.set(legacy);
  const slots = async () => (await readAvailability(active, legacy.dateKey, other.id, legacy.resourceId, db))[0].slots;
  const before = await slots();
  expect(before).not.toContain('09:30');
  expect(before).toContain('09:45');
  await updateServiceArchive(owner, active.id, {
    action: 'archive', serviceId: active.services[0].id, expectedRevision: 0, requestId: 'demo-retire-legacy',
  }, db);
  expect(await slots()).toEqual(before);
  expect((await saved.get()).data()).toEqual(legacy);
});

it('keeps archived offers behind current consent without changing configuration, QR or replay contracts', async () => {
  const db = state.db = memoryFirestore().db as unknown as Database;
  const id = businessIdForOwner(owner.uid);
  const original = { ...active, id, slug: 'demo-catalog' };
  const archivedServices = [{ ...active.services[0], id: 'private-archive' }];
  const saved = state.saved = { ...original, archivedServices, catalogRevision: 3 };
  const ref = db.collection('businesses').doc(id);
  await ref.set(saved);
  await acceptSyntheticConsent(db, owner.uid);
  const request = new Request('https://demo.invalid/api/businesses');
  const context = { params: Promise.resolve({ id }) };
  expect(await (await catalog(request, context)).json()).toMatchObject({ archivedServices, revision: 3 });
  await updateConsent(owner, { scope: 'account', action: 'revoke', expectedRevision: 1, requestId: 'demo-revoke-catalog' }, db);
  expect((await catalog(request, context)).status).toBe(428);
  const post = (fields: object) => new Request(request.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: 'existing-demo', ...fields }),
  });
  const responses = await Promise.all([
    business(request), qr(new Request(request.url + '/qr-kit?application=agendia')), billing(request),
    receipt(post({ bankSelected: 'demo', receiptDataUrl: 'data:image/webp;base64,' + Buffer.from('RIFFxxxxWEBPdemo').toString('base64') })),
    redeem(post({ code: '123456' })),
  ]);
  for (const response of responses) {
    expect(response.ok).toBe(true);
    expect((await response.json()).business).toEqual(original);
  }
  expect((await ref.get()).data()).toEqual(saved);
});
