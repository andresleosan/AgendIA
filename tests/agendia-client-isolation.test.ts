import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerClientRecordPageSchema } from '@/lib/owner-client-record';
import { cancelLegacyAppointment } from '@/lib/server/appointment-cancellation';
import { createAppointment } from '@/lib/server/bookings';
import { privateBusinessDraft } from '@/lib/server/businesses';
import { readClientAppointment } from '@/lib/server/client-appointments-pagination';
import { readOwnedClientPolicy, updateClientPolicy } from '@/lib/server/client-policy';
import { updateConsent } from '@/lib/server/consent';
import { readOwnerClientRecord } from '@/lib/server/owner-client-record';
import type { Database } from '@/lib/storage/types';
import type { Business } from '@/types/firestore';
import { consentedFirestore } from './consent-fixtures';
import { makeOwnerClientRecordAppointment } from './owner-client-record-fixture';

const now = Date.parse('2030-01-01T12:00:00Z');
const northOwner = { uid: 'demo-owner-north' }, southOwner = { uid: 'demo-owner-south' };
const first = { uid: 'demo-client-one', name: 'Persona sintética', email: 'shared@example.invalid' };
const second = { ...first, uid: 'demo-client-two' };
const phone = '573000000000';
const privateReason = 'Motivo privado de prueba';
function shop(owner: typeof northOwner, id: string): Business {
  return {
    ...privateBusinessDraft(owner, now), id, name: id, slug: id,
    subscription: { status: 'active', trialEndsAt: 0, currentPeriodEndsAt: now + 30 * 86400000 },
    sarinConfig: { onboardingCompleted: true, tone: '', customRules: '',
      intakeFields: [{ key: 'note', label: 'Preferencia', required: false }] },
    resources: [{ id: 'demo-chair', name: 'Estación ' + id, active: true }],
    services: [{ id: 'demo-service', name: 'Servicio privado', price: 10000, durationMinutes: 30, bufferMinutes: 0, resourceIds: ['demo-chair'] }],
    weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] } },
  };
}
const north = shop(northOwner, 'demo-north'), south = shop(southOwner, 'demo-south');
const historical = makeOwnerClientRecordAppointment({
  id: 'demo-history', tenantId: north.id, status: 'completed', dateKey: '2029-12-31',
  startAt: Date.parse('2029-12-31T14:00Z'), endAt: Date.parse('2029-12-31T14:30Z'), reservedUntilAt: Date.parse('2029-12-31T14:45Z'),
  createdAt: Date.parse('2029-12-30T10:00Z'), client: { ...first, phone, intakeAnswers: { note: 'Respuesta anterior privada' } },
  representationReview: { revision: 1, status: 'reviewed', reviewedBy: northOwner.uid, reviewedAt: Date.parse('2029-12-31T13:30Z') },
});
async function scenario() {
  // Only the persistence adapter and time are local substitutes. Authorization, bookings and projections use the real domain.
  const memory = consentedFirestore({
    [`businesses/${north.id}`]: { ...north }, [`businesses/${south.id}`]: { ...south },
    [`businesses/${north.id}/appointments/${historical.id}`]: { ...historical },
  }, [northOwner.uid, southOwner.uid, first.uid, second.uid]);
  const db = memory.db as unknown as Database;
  const reserve = (actor: typeof first, tenant: Business, startTimeStr: string, requestId: string) =>
    createAppointment(actor, tenant.id, { dateKey: '2030-01-07', serviceId: 'demo-service', resourceId: 'demo-chair',
      startTimeStr, clientPhone: phone, intakeAnswers: { note: 'Respuesta privada de ' + actor.uid } }, requestId, db);
  // Even the appointment id can coincide across businesses. Neither a phone nor the appointment id is a global person key.
  const own = await reserve(first, north, '09:00', 'demo-same-request');
  const twin = await reserve(second, north, '10:00', 'demo-same-request');
  const elsewhere = await reserve(first, south, '11:00', 'demo-same-request');
  const record = () => readOwnerClientRecord(northOwner, north.id, own.id, { clientUid: first.uid, filter: 'all' }, db);
  return { db, reserve, own, twin, elsewhere, record };
}

describe('AgendIA · aislamiento de fichas de reserva con contactos coincidentes', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it('separates identical contact details by UID and business and rejects cross-account and cross-owner reads', async () => {
    const { db, own, twin, elsewhere, record } = await scenario();
    for (const appointment of [own, twin, elsewhere]) expect(appointment.client).toMatchObject({ name: first.name, email: first.email, phone });
    expect(own.id).toBe(elsewhere.id); expect(own.id).not.toBe(twin.id);
    expect((await record()).rows.map(row => row.appointmentId)).toEqual([own.id, historical.id]);
    const otherAccount = await readOwnerClientRecord(northOwner, north.id, twin.id, { clientUid: second.uid, filter: 'all' }, db);
    expect(otherAccount.rows.map(row => row.appointmentId)).toEqual([twin.id]);
    const otherBusiness = await readOwnerClientRecord(southOwner, south.id, elsewhere.id, { clientUid: first.uid, filter: 'all' }, db);
    expect(otherBusiness.rows).toMatchObject([{ appointmentId: elsewhere.id, startAt: elsewhere.startAt, resourceLabel: 'Estación ' + south.id }]);
    await expect(readClientAppointment(second, north.id, own.id, db)).rejects.toMatchObject({ status: 404 });
    await expect(readOwnerClientRecord(northOwner, north.id, own.id, { clientUid: second.uid, filter: 'all' }, db)).rejects.toMatchObject({ status: 404 });
    for (const actor of [first, second, southOwner]) {
      await expect(readOwnerClientRecord(actor, north.id, own.id, { clientUid: first.uid, filter: 'all' }, db)).rejects.toMatchObject({ status: 403 });
      await expect(readOwnedClientPolicy(actor, north.id, first.uid, db)).rejects.toMatchObject({ status: 403 });
      const target = actor.uid === first.uid ? second.uid : first.uid;
      await expect(updateClientPolicy(actor, north.id, { clientUid: target, blocked: true, reason: privateReason }, db)).rejects.toMatchObject({ status: 403 });
    }
    for (const client of [first, second]) {
      await expect(readOwnedClientPolicy(northOwner, north.id, client.uid, db)).resolves.toMatchObject({ blocked: false });
    }
  });

  it('limits the block to one UID and business while retaining the minimal history and client cancellation', async () => {
    const { db, own, record, reserve } = await scenario();
    const before = await record();
    await updateClientPolicy(northOwner, north.id, { clientUid: first.uid, blocked: true, reason: privateReason }, db);
    await expect(reserve(first, north, '12:00', 'demo-blocked')).rejects.toMatchObject({ status: 403, code: 'CLIENT_BLOCKED' });
    await expect(reserve(second, north, '12:00', 'demo-twin')).resolves.toMatchObject({ status: 'confirmed' });
    await expect(reserve(first, south, '12:00', 'demo-south')).resolves.toMatchObject({ status: 'confirmed' });
    expect((await record()).rows).toEqual(before.rows);
    await expect(cancelLegacyAppointment(first, north.id, own.id, db)).resolves.toMatchObject({ status: 'cancelled_by_client' });
    const after = ownerClientRecordPageSchema.parse(await record());
    expect(after.rows).toEqual([{ ...before.rows[0], status: 'cancelled_by_client' }, {
      appointmentId: historical.id, dateKey: historical.dateKey, startAt: historical.startAt, endAt: historical.endAt,
      resourceLabel: 'Estación ' + north.id, status: 'completed', beneficiaryKind: 'represented_minor',
    }]);
    const page = JSON.stringify(after);
    for (const privateValue of [first.name, first.email, phone, second.uid, privateReason, 'Respuesta', 'Synthetic minor',
      'intakeAnswers', 'subjectAuthorization', 'representationReview', 'demo-receipt', 'serviceName', 'price', 'phone', 'email']) {
      expect(page).not.toContain(privateValue);
    }
  });

  it('revoking one business consent prevents a new booking without deleting the prior record or affecting the other business', async () => {
    const { db, own, record, reserve } = await scenario();
    const before = await record();
    await expect(updateConsent(first, { scope: 'business_client', businessId: north.id, action: 'revoke',
      expectedRevision: 1, requestId: 'demo-revoke-north' }, db)).resolves.toMatchObject({ active: false });
    await expect(reserve(first, north, '13:00', 'demo-denied')).rejects.toMatchObject({ status: 428, code: 'CONSENT_REQUIRED' });
    await expect(reserve(first, south, '13:00', 'demo-allowed')).resolves.toMatchObject({ status: 'confirmed' });
    await expect(readClientAppointment(first, north.id, own.id, db)).resolves.toMatchObject({ id: own.id, status: 'confirmed' });
    expect((await record()).rows).toEqual(before.rows);
    await db.collection('businesses').doc(north.id).set({ ...north, ownerUid: 'demo-replacement' });
    await expect(record()).rejects.toMatchObject({ status: 403 });
    await expect(readOwnedClientPolicy(northOwner, north.id, first.uid, db)).rejects.toMatchObject({ status: 403 });
  });
});
