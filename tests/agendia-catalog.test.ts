import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, PATCH } from '@/app/api/businesses/[id]/catalog/route';
import type { DataCommand } from '../shared/data-protocol';
import { createCloudflareDatabase } from '@/lib/storage/database';
import type { Database } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import { readServiceCatalog, updateServiceArchive } from '@/lib/server/service-archive';
import { businessIdForOwner, createBusiness, publicBusiness, publicBusinessProfile } from '@/lib/server/businesses';
import { businessConfigSchema } from '@/lib/server/schemas';
import { createAppointment, readAppointments, readAvailability } from '@/lib/server/bookings';
import { createBookingProposal, confirmBookingProposal, recoverBookingProposal } from '@/lib/server/booking-proposals';
import { ensureBookingAdmissionProtocol } from '@/lib/server/booking-admission';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { saveOwnerBookingTimePolicy } from '@/lib/server/booking-time-rules';
import { updateConsent } from '@/lib/server/consent';
import { withAgendiaTransport } from './agendia-transport';
import { acceptSyntheticConsent } from './consent-fixtures';
import { memoryFirestore } from './memoryFirestore';
import { ownerRescheduleActor as owner, ownerRescheduleBusiness as active, ownerRescheduleNow as now,
  ownerRescheduleSelection as target } from './owner-rescheduling-contract';

vi.hoisted(() => vi.stubEnv('AGENDIA_API_RUNTIME', 'independent'));
const http = vi.hoisted(() => ({ db: null as Database | null }));
vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => { if (!http.db) throw new Error('Use the injected demo database'); return http.db; },
}));
vi.mock('@/lib/server/auth', async original => ({
  ...await original<typeof import('@/lib/server/auth')>(),
  requireUser: async (request: Request) => ({ uid: request.headers.get('x-demo-uid')! }),
}));

const id = businessIdForOwner(owner.uid), client = { uid: 'demo-client', name: 'Demo', email: 'demo@example.test' };
const cut = { ...active.services[0], description: 'Descripción del corte', category: 'Cortes' };
const color = { ...active.services[0], id: 'demo-color', name: 'Color', price: 65000 };
const closed = { isOpen: false, intervals: [] };
const config = businessConfigSchema.parse({
  slug: 'demo-catalog', name: 'Catálogo de prueba', category: 'Belleza', phoneWhatsApp: '573000000000',
  tone: '', customRules: '', intakeFields: [], resources: active.resources, services: [cut, color],
  weeklySchedule: { 0: closed, 1: active.weeklySchedule[1], 2: closed, 3: closed, 4: closed, 5: closed, 6: closed },
});
const business: Business = { ...active, id, slug: config.slug, name: config.name, category: config.category,
  phoneWhatsApp: config.phoneWhatsApp, services: config.services, weeklySchedule: config.weeklySchedule };
const selection = { ...target, serviceId: cut.id }, contact = { clientPhone: '573000000001', intakeAnswers: {} };
const archive = { action: 'archive' as const, expectedRevision: 0, requestId: 'demo-archive-cut', serviceId: cut.id };
const restore = { action: 'restore' as const, expectedRevision: 1, requestId: 'demo-restore-cut', serviceId: cut.id };

beforeEach(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED', 'true');
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { http.db = null; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function seed(db: Database = memoryFirestore().db as unknown as Database) {
  await ensureBookingAdmissionProtocol(db, 'a'.repeat(40));
  const ref = db.collection('businesses').doc(id), published = db.collection('publicBusinesses').doc(config.slug);
  await ref.set(business);
  await published.set(publicBusiness(business));
  await db.collection('serverSettings').doc(bookingDataPolicyKey(id)).set({
    version: 2, businessId: id, revision: 1, dataMode: 'general', representedMinorsEnabled: false, status: 'active',
    origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
  });
  for (const actor of [owner, client]) await acceptSyntheticConsent(db, actor.uid, business);
  return { db, ref, published, operations: ref.collection('catalogOperations') };
}

it('keeps the original resource available to restore an archived service after a configuration change', async () => {
  const { db, ref, published } = await seed();
  await updateServiceArchive(owner, id, archive, db);
  const replacement = { id: 'other-chair', name: 'Otra estación', active: true };
  const next = { ...config, resources: [replacement], services: [{ ...color, resourceIds: [replacement.id] }] };
  const before = (await ref.get()).data(), projection = (await published.get()).data();
  await expect(createBusiness(owner, next, db)).rejects.toMatchObject({ status: 409, code: 'ARCHIVED_RESOURCE' });
  expect((await ref.get()).data()).toEqual(before);
  expect((await published.get()).data()).toEqual(projection);
  // An inactive resource keeps its identity and can be reactivated before restoration.
  await createBusiness(owner, { ...next, resources: [...config.resources.map(r => ({ ...r, active: false })), replacement] }, db);
  await expect(updateServiceArchive(owner, id, { ...restore, expectedRevision: 2 }, db)).rejects.toMatchObject({ code: 'CATALOG_CONFLICT' });
  await createBusiness(owner, { ...next, resources: [...config.resources, replacement] }, db);
  const restored = await updateServiceArchive(owner, id, { ...restore, expectedRevision: 3 }, db);
  expect(restored.catalog.services).toContainEqual(cut);
  expect(restored.catalog.archivedServices).toEqual([]);
});

it('keeps the archive private and rejects old configuration without changing another service', async () => {
  const { db, ref, published } = await seed();
  expect(await readServiceCatalog(owner, id, db)).toEqual({ businessId: id, revision: 0, services: [cut, color], archivedServices: [] });
  const result = await updateServiceArchive(owner, id, archive, db);
  expect(result).toEqual({ replayed: false, catalog: { businessId: id, revision: 1, services: [color], archivedServices: [cut] } });
  await expect(createBusiness(owner, config, db)).rejects.toMatchObject({ status: 409, code: 'SERVICE_ARCHIVED' });
  const current = (await ref.get()).data() as Business;
  expect(current).toMatchObject({ services: [color], archivedServices: [cut], subscription: active.subscription });
  const projection = (await published.get()).data();
  expect(projection).toEqual(publicBusiness(current));
  for (const view of [projection, publicBusinessProfile(current)]) {
    expect(view).not.toHaveProperty('archivedServices');
    expect(JSON.stringify(view)).not.toContain(cut.id);
    expect(view?.services).toMatchObject([{ id: color.id, price: 65000 }]);
  }
  const repriced = { ...color, price: 79000 };
  await createBusiness(owner, { ...config, services: [repriced] }, db);
  const latest = await readServiceCatalog(owner, id, db);
  expect(latest).toMatchObject({ revision: 2, services: [repriced], archivedServices: [cut] });
  await expect(updateServiceArchive(owner, id, restore, db)).rejects.toMatchObject({ status: 409, code: 'CATALOG_CONFLICT' });
  const restored = await updateServiceArchive(owner, id, { ...restore, expectedRevision: latest.revision }, db);
  expect(restored.catalog.archivedServices).toEqual([]);
  expect(restored.catalog.services).toHaveLength(2);
  expect(restored.catalog.services).toEqual(expect.arrayContaining([cut, repriced]));
  expect((await published.get()).data()?.services).toEqual(restored.catalog.services);
});

it('protects existing bookings and their deadlines while closing direct and pending bookings', async () => {
  const { db, ref } = await seed();
  await saveOwnerBookingTimePolicy(owner, id, {
    requestId: 'demo-policy-original', expectedRevision: 0, expectedBookingDataRevision: 1, reviewed: true,
    rules: { minAdvanceMinutes: 60, maxHorizonDays: 14, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 },
  }, db);
  const original = await createBookingProposal(client, id, selection, 'demo-confirmed', db);
  const saved = await confirmBookingProposal(client, id, original.id, contact, db);
  expect(saved).toMatchObject({ serviceId: cut.id, price: 25000, serviceName: cut.name, startTimeStr: '10:00', endTimeStr: '10:30',
    reservedUntilAt: saved.startAt + 2700000,
    bookingTimeTerms: { version: 1, policyRevision: 1, rescheduleCutoffMinutes: 120, cancelCutoffMinutes: 240 } });
  const later = { ...selection, startTimeStr: '11:00' };
  const pending = await createBookingProposal(client, id, later, 'demo-pending', db);
  await updateServiceArchive(owner, id, archive, db);
  await expect(confirmBookingProposal(client, id, pending.id, contact, db)).rejects.toMatchObject({ status: 409, code: 'BOOKING_PROPOSAL_CHANGED' });
  await expect(createBookingProposal(client, id, later, 'demo-closed', db)).rejects.toMatchObject({ status: 400 });
  await expect(createAppointment(client, id, { ...later, ...contact }, 'demo-direct', db)).rejects.toMatchObject({ status: 400 });
  expect(await readAvailability(business, target.dateKey, cut.id, target.resourceId, db)).toEqual([]);
  expect(await readAppointments(id, target.dateKey, client, db)).toEqual([saved]);
  expect(await confirmBookingProposal(client, id, original.id, contact, db)).toEqual(saved);
  expect((await recoverBookingProposal(client, id, 'demo-confirmed', db))?.appointment).toEqual(saved);
  expect((await ref.collection('appointments').get()).size).toBe(1);
  const other = await createAppointment(client, id, { ...later, ...contact, serviceId: color.id }, 'demo-other', db);
  expect(other).toMatchObject({ serviceId: color.id, price: 65000 });
  await updateServiceArchive(owner, id, restore, db);
  expect((await ref.collection('appointments').doc(saved.id).get()).data()).toEqual(saved);
  const reopened = await createBookingProposal(client, id, { ...later, startTimeStr: '12:00' }, 'demo-reopened', db);
  expect(reopened).toMatchObject({ priceCOP: 25000, serviceName: cut.name });
});

it('requires current owner and account consent for reads, changes and replays', async () => {
  const { db, ref, operations } = await seed();
  await expect(readServiceCatalog(client, id, db)).rejects.toMatchObject({ status: 403 });
  await expect(updateServiceArchive(client, id, archive, db)).rejects.toMatchObject({ status: 403 });
  await updateServiceArchive(owner, id, archive, db);
  await updateConsent(owner, { scope: 'account', action: 'revoke', expectedRevision: 1, requestId: 'demo-revoke-owner' }, db);
  await expect(readServiceCatalog(owner, id, db)).rejects.toMatchObject({ status: 428 });
  await expect(updateServiceArchive(owner, id, archive, db)).rejects.toMatchObject({ status: 428 });
  await expect(updateServiceArchive(owner, id, restore, db)).rejects.toMatchObject({ status: 428 });
  await acceptSyntheticConsent(db, owner.uid);
  await ref.set({ ownerUid: client.uid }, { merge: true });
  await expect(readServiceCatalog(owner, id, db)).rejects.toMatchObject({ status: 403 });
  await expect(updateServiceArchive(owner, id, archive, db)).rejects.toMatchObject({ status: 403 });
  expect((await readServiceCatalog(client, id, db)).archivedServices).toEqual([cut]);
  expect((await operations.get()).size).toBe(1);
});

it('rejects conflicting versions, request reuse and attempts to remove the last service', async () => {
  const { db, operations } = await seed();
  const first = await updateServiceArchive(owner, id, archive, db);
  await expect(updateServiceArchive(owner, id, { ...archive, serviceId: color.id }, db))
    .rejects.toMatchObject({ status: 409, code: 'CATALOG_REQUEST_CONFLICT' });
  await expect(updateServiceArchive(owner, id, { ...restore, expectedRevision: 0 }, db))
    .rejects.toMatchObject({ status: 409, code: 'CATALOG_CONFLICT' });
  await expect(updateServiceArchive(owner, id, { ...archive, requestId: 'demo-last', expectedRevision: 1, serviceId: color.id }, db))
    .rejects.toMatchObject({ status: 409, code: 'CATALOG_LAST_SERVICE' });
  expect(await readServiceCatalog(owner, id, db)).toEqual(first.catalog);
  expect((await operations.get()).size).toBe(1);
  const second = await updateServiceArchive(owner, id, restore, db);
  expect(second.catalog.revision).toBe(2);
  for (const command of [restore, archive]) {
    expect(await updateServiceArchive(owner, id, command, db)).toEqual({ replayed: true, catalog: second.catalog });
  }
  expect((await operations.get()).size).toBe(2);
});

it('refuses to overwrite a public profile belonging to a different business or edit without a valid plan', async () => {
  const { db, ref, published, operations } = await seed();
  await published.set({ id: 'demo-unrelated-business' }, { merge: true });
  await expect(updateServiceArchive(owner, id, archive, db)).rejects.toMatchObject({ status: 503, code: 'CATALOG_UNVERIFIABLE' });
  expect((await published.get()).data()?.id).toBe('demo-unrelated-business');
  await published.set(publicBusiness(business));
  await ref.set({ subscription: { status: 'pending_payment', trialEndsAt: 0, currentPeriodEndsAt: 0 } }, { merge: true });
  await expect(updateServiceArchive(owner, id, archive, db)).rejects.toMatchObject({ status: 402, code: 'PAYMENT_REQUIRED' });
  expect((await readServiceCatalog(owner, id, db)).services).toEqual([cut, color]);
  expect((await operations.get()).size).toBe(0);
});

it('does not restore an archived service whose resources are all inactive', async () => {
  const { db, ref, operations } = await seed();
  await updateServiceArchive(owner, id, archive, db);
  const replacement = { id: 'demo-new', name: 'Nuevo', active: true };
  await ref.set({ resources: [...active.resources.map(item => ({ ...item, active: false })), replacement],
    services: [{ ...color, resourceIds: [replacement.id] }] }, { merge: true });
  await expect(updateServiceArchive(owner, id, restore, db)).rejects.toMatchObject({ status: 409, code: 'CATALOG_CONFLICT' });
  expect((await readServiceCatalog(owner, id, db)).archivedServices).toEqual([cut]);
  expect((await operations.get()).size).toBe(1);
});

it('authenticates both HTTP methods, validates commands and commits duplicate D1 requests once', async () => {
  await withAgendiaTransport(async () => {
    const db = http.db = createCloudflareDatabase();
    const { operations, published } = await seed(db);
    const url = 'https://demo.invalid/api/businesses/' + id + '/catalog';
    const context = { params: Promise.resolve({ id }) };
    const get = (uid = owner.uid) => GET(new Request(url, { headers: { 'x-demo-uid': uid } }), context);
    const patch = (body: object, uid = owner.uid) => PATCH(new Request(url, {
      method: 'PATCH', headers: { 'content-type': 'application/json', 'x-demo-uid': uid }, body: JSON.stringify(body),
    }), context);
    vi.stubEnv('AGENDIA_API_RUNTIME', '');
    expect((await get()).status).toBe(404);
    expect((await patch(archive)).status).toBe(404);
    vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
    expect((await GET(new Request(url + '?businessId=other', { headers: { 'x-demo-uid': owner.uid } }), context)).status).toBe(400);
    expect((await get(client.uid)).status).toBe(403);
    expect((await patch(archive, client.uid)).status).toBe(403);
    for (const bad of [{ price: 1 }, { action: 'delete' }, { expectedRevision: -1 }, { serviceId: '../invalid' }, { requestId: undefined }]) {
      expect((await patch({ ...archive, ...bad })).status).toBe(400);
    }
    const responses = await Promise.all([patch(archive), patch(archive)]);
    expect(responses.map(item => item.status)).toEqual([200, 200]);
    for (const reply of responses) expect(reply.headers.get('cache-control')).toContain('no-store');
    const results = await Promise.all(responses.map(item => item.json()));
    expect(results.map(item => item.replayed).sort()).toEqual([false, true]);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const catalog = await response.json();
    expect(catalog).toEqual({ businessId: id, revision: 1, services: [color], archivedServices: [cut] });
    expect(results.map(item => item.catalog)).toEqual([catalog, catalog]);
    expect((await operations.get()).size).toBe(1);
    expect((await published.get()).data()?.services).toEqual([color]);
    expect((await patch(restore)).status).toBe(200);
    expect((await operations.get()).size).toBe(2);
    expect((await published.get()).data()?.services).toEqual(expect.arrayContaining([color, cut]));
  });
}, 45_000);

it('rechecks the private D1 catalog if an archive wins just before a pending booking commits', async () => {
  await withAgendiaTransport(async () => {
    const { db, ref, operations } = await seed(createCloudflareDatabase());
    const proposal = await createBookingProposal(client, id, selection, 'demo-race', db);
    const local = globalThis.fetch, conflicts: number[] = [];
    let armed = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const data: DataCommand = JSON.parse(String(init.body));
      if (armed && data.action === 'commit' && data.writes.some(write => write.path.includes('/appointments/'))) {
        armed = false;
        await updateServiceArchive(owner, id, archive, createCloudflareDatabase());
        const stale = await local(url, init);
        conflicts.push(stale.status);
        return stale;
      }
      return local(url, init);
    });
    await expect(confirmBookingProposal(client, id, proposal.id, contact, db))
      .rejects.toMatchObject({ status: 409, code: 'BOOKING_PROPOSAL_CHANGED' });
    expect(conflicts).toEqual([409]);
    expect((await operations.get()).size).toBe(1);
    expect((await ref.collection('appointments').get()).size).toBe(0);
    expect((await ref.collection('bookingLocks').get()).size).toBe(0);
    expect((await ref.get()).data()?.subscription).toEqual(active.subscription);
    expect(await readAppointments(id, target.dateKey, client, db)).toEqual([]);
  });
}, 45_000);
