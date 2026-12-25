import 'server-only';
import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import {
  manualCommandSchema, manualPreviewSchema, manualReceiptSchema, manualRequestId, manualSelectionSchema,
  type ManualCommand, type ManualPreview, type ManualReceipt, type ManualSelection,
} from '@/lib/manual-appointment';
import { getAvailableSlots, isTimeString, toColombiaTimestamp, toMinutes, toTimeStr } from '@/lib/sarin/availability';
import { getBusinessAccess } from '@/lib/sarin/subscription';
import type { Database, Transaction } from '@/lib/storage/types';
import type { ChatActor } from '@/types/chat';
import type { Appointment, Business } from '@/types/firestore';
import { assertBookingAdmission } from './booking-admission';
import { readBookingTimePolicy, serverBookingTimePolicyFingerprint } from './booking-time-rules';
import { assertTimeTarget, termsForNewAppointment } from './booking-time-terms';
import { assertOwner, publicBusiness, stableDocumentId } from './businesses';
import { clientUidSchema } from './client-policy';
import { readVerifiedConsentAnchor } from './consent';
import { HttpError } from './http';
import { readResourceSchedulePolicy, resourceDayScheduleFingerprint } from './resource-schedules';
import { businessConfigSchema, documentIdSchema, weeklyScheduleSchema } from './schemas';

const operationSchema = manualReceiptSchema.extend({ version: z.literal(1), actorUid: clientUidSchema }).strict();
const unavailable = () => new HttpError(503, 'No se pudo verificar la cita manual.', 'MANUAL_UNAVAILABLE');
const ineligible = () => new HttpError(409, 'Este negocio requiere el proceso de reserva del cliente.', 'MANUAL_INELIGIBLE');
const changed = () => new HttpError(409, 'Los datos de la reserva cambiaron. Consulta los horarios y revisa de nuevo.', 'MANUAL_REVIEW_CHANGED');
const noAccess = () => new HttpError(402, 'No hay una suscripción vigente o cupos de prueba para agendar.', 'PAYMENT_REQUIRED');

async function ownerContext(tx: Transaction, db: Database, actor: ChatActor, businessId: string) {
  const ref = db.collection('businesses').doc(documentIdSchema.parse(businessId));
  const business = (await tx.get(ref)).data() as Business | undefined;
  if (!business) throw new HttpError(404, 'El negocio no existe.');
  assertOwner(business, clientUidSchema.parse(actor.uid));
  if (business.id !== businessId) throw unavailable();
  return { ref, business };
}

type Context = Awaited<ReturnType<typeof ownerContext>>;

async function review(tx: Transaction, db: Database, { ref, business }: Context, selection: ManualSelection) {
  const { id, ownerUid, sarinConfig } = business;
  const { serviceId, resourceId, dateKey } = selection;
  const [consent, capability] = await Promise.all([
    readVerifiedConsentAnchor(ownerUid, 'account', undefined, db, tx),
    assertBookingAdmission(tx, business, 'appointment', db),
  ]);
  if (!consent.active || !consent.receiptId) throw new HttpError(428, 'Revisa los permisos de tu cuenta.', 'CONSENT_REQUIRED');
  if (!sarinConfig?.onboardingCompleted || !businessConfigSchema.shape.slug.safeParse(business.slug).success) {
    throw new HttpError(403, 'Completa la configuración de tu negocio antes de agendar.');
  }
  const intake = businessConfigSchema.shape.intakeFields.safeParse(sarinConfig.intakeFields);
  if (!capability.configured || capability.dataMode !== 'general' || capability.representedMinorsEnabled
    || !intake.success || intake.data.some(field => field.required)) throw ineligible();
  const services = businessConfigSchema.shape.services.safeParse(business.services);
  const resources = businessConfigSchema.shape.resources.safeParse(business.resources);
  if (!services.success || !resources.success || !weeklyScheduleSchema.partial().safeParse(business.weeklySchedule).success) throw unavailable();
  const matches = services.data.filter(row => row.id === serviceId);
  const candidates = resources.data.filter(row => row.id === resourceId);
  if (matches.length !== 1 || candidates.length !== 1 || !candidates[0].active || !matches[0].resourceIds.includes(resourceId)) throw changed();
  const service = matches[0], resource = candidates[0];
  const query = ref.collection('appointments').where('dateKey', '==', dateKey)
    .where('resourceId', '==', resourceId).where('status', '==', 'confirmed');
  const [timePolicy, schedule, occupied] = await Promise.all([
    readBookingTimePolicy(tx, id, db),
    readResourceSchedulePolicy(tx, id, db),
    tx.get(query),
  ]);
  const existingAppointments = occupied.docs.map(doc => {
    const row = doc.data() as Appointment;
    if (row.tenantId !== id || row.id !== doc.id || row.resourceId !== resourceId || row.dateKey !== dateKey
      || !Number.isSafeInteger(row.startAt)) throw unavailable();
    if (Object.hasOwn(row, 'reservedUntilAt')) {
      if (!Number.isSafeInteger(row.reservedUntilAt) || row.startAt >= row.reservedUntilAt) throw unavailable();
      return row;
    }
    // Only a missing historical boundary can be reconstructed. Check both clocks and
    // the unique offer before sharing getAvailableSlots' active/archived buffer calculation.
    if (row.type !== 'appointment' || !row.serviceId || !Number.isSafeInteger(row.endAt) || row.endAt <= row.startAt
      || typeof row.startTimeStr !== 'string' || typeof row.endTimeStr !== 'string'
      || !isTimeString(row.startTimeStr) || !isTimeString(row.endTimeStr)
      || row.startAt !== toColombiaTimestamp(dateKey, row.startTimeStr) || row.endAt !== toColombiaTimestamp(dateKey, row.endTimeStr)
      || (business.archivedServices !== undefined && !Array.isArray(business.archivedServices))) throw unavailable();
    const offers = [...services.data, ...(business.archivedServices ?? [])].filter(item => item?.id === row.serviceId);
    if (offers.length !== 1 || !businessConfigSchema.shape.services.element.safeParse(offers[0]).success) throw unavailable();
    return row;
  });
  const serverNow = Date.now();
  const access = getBusinessAccess(business, serverNow);
  if (access !== 'subscription' && access !== 'paid_trial') throw noAccess();
  const options = getAvailableSlots({ tenant: business, dateKey, resourceId, serviceId, existingAppointments, now: serverNow,
    resourceSchedulePolicy: schedule, bookingTimePolicy: timePolicy, bookingTimeMode: 'client_booking' });
  const slots = options.find(option => option.resourceId === resourceId)?.slots ?? [];
  // Bind the reviewed terms. Occupancy is rechecked separately so an unrelated booking does not invalidate the price.
  const reviewKey = stableDocumentId('manual-review-v1', id, ownerUid, business.slug, business.name, dateKey, serviceId, resourceId,
    service.name, resource.name, String(service.durationMinutes), String(service.bufferMinutes), String(service.price),
    consent.receiptId, String(capability.revision), access,
    resourceDayScheduleFingerprint(business, schedule, resourceId, dateKey), serverBookingTimePolicyFingerprint(timePolicy));
  const preview = manualPreviewSchema.parse({ dateKey, serviceId, resourceId, serviceName: service.name, resourceName: resource.name,
    priceCOP: service.price, durationMinutes: service.durationMinutes, bufferMinutes: service.bufferMinutes, slots, reviewKey, serverNow });
  return { preview, timePolicy, access };
}

export async function previewManualAppointment(
  user: ChatActor, businessId: string, input: ManualSelection, db: Database = getAdminDb(),
): Promise<ManualPreview> {
  const selection = manualSelectionSchema.parse(input);
  return db.runTransaction(async tx => {
    const context = await ownerContext(tx, db, user, businessId);
    return (await review(tx, db, context, selection)).preview;
  });
}

/** A committed operation is independent of subsequent cancellations, price changes and subscription expiry. */
async function operation(tx: Transaction, { business, ref }: Context, requestId: string) {
  const { id, ownerUid } = business;
  const opId = stableDocumentId('manual-appointment', id, ownerUid, requestId);
  const appointmentId = stableDocumentId('manual-appointment-record', id, ownerUid, requestId);
  const opRef = ref.collection('manualAppointmentOperations').doc(opId);
  const appointmentRef = ref.collection('appointments').doc(appointmentId);
  const [doc, appointment] = await Promise.all([tx.get(opRef), tx.get(appointmentRef)]);
  let receipt: ManualReceipt | null = null;
  if (doc.exists) {
    const row = operationSchema.safeParse(doc.data());
    if (!row.success || row.data.actorUid !== ownerUid || row.data.businessId !== id || row.data.requestId !== requestId
      || row.data.appointmentId !== appointmentId) throw unavailable();
    const { actorUid: _actorUid, version: _version, ...saved } = row.data;
    const existing = appointment.data() as Appointment | undefined;
    if (!existing || existing.id !== appointmentId || existing.tenantId !== id || existing.createdBy !== 'manual_panel'
      || existing.type !== 'appointment' || existing.createdAt !== saved.recordedAt || existing.serviceId !== saved.serviceId
      || (!existing.rescheduleRevision && (existing.dateKey !== saved.dateKey || existing.resourceId !== saved.resourceId
        || existing.startTimeStr !== saved.startTimeStr))) throw unavailable();
    receipt = saved;
  } else if (appointment.exists) throw unavailable();
  return { receipt, opRef, appointmentRef, appointmentId };
}

export async function readManualReceipt(
  user: ChatActor, businessId: string, requestId: string, db: Database = getAdminDb(),
): Promise<ManualReceipt | null> {
  manualRequestId.parse(requestId);
  return db.runTransaction(async tx => {
    const context = await ownerContext(tx, db, user, businessId);
    return (await operation(tx, context, requestId)).receipt;
  });
}

export async function createManualAppointment(
  user: ChatActor, businessId: string, input: ManualCommand, db: Database = getAdminDb(),
): Promise<{ receipt: ManualReceipt; replayed: boolean }> {
  const command = manualCommandSchema.parse(input);
  return db.runTransaction(async tx => {
    const context = await ownerContext(tx, db, user, businessId);
    const { business, ref } = context;
    const { receipt, opRef, appointmentRef, appointmentId } = await operation(tx, context, command.requestId);
    if (receipt) {
      if ((Object.keys(command) as (keyof ManualCommand)[]).some(key => receipt[key] !== command[key])) {
        throw new HttpError(409, 'Este identificador ya se usó para otra cita.', 'MANUAL_REQUEST_REUSED');
      }
      return { receipt, replayed: true };
    }
    const { dateKey, resourceId, serviceId, startTimeStr } = command;
    const lock = ref.collection('bookingLocks').doc(dateKey + '_' + resourceId);
    const version = (await tx.get(lock)).data()?.version ?? 0;
    if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const { preview, timePolicy, access } = await review(tx, db, context, command);
    if (preview.reviewKey !== command.reviewKey) throw changed();
    const startAt = toColombiaTimestamp(dateKey, startTimeStr);
    const endAt = startAt + preview.durationMinutes * 60000;
    let updated: Business | undefined;
    if (access === 'paid_trial') {
      const trial = business.subscription.paidTrial!;
      const published = await tx.get(db.collection('publicBusinesses').doc(business.slug));
      if (published.exists && published.data()?.id !== businessId) throw unavailable();
      updated = { ...business, subscription: { ...business.subscription, paidTrial: { ...trial, appointmentsUsed: trial.appointmentsUsed + 1 } } };
    }
    const recordedAt = Date.now();
    if (getBusinessAccess(business, recordedAt) !== access) throw noAccess();
    assertTimeTarget(timePolicy, { dateKey, startAt }, recordedAt);
    if (!preview.slots.includes(startTimeStr)) throw new HttpError(409, 'El horario elegido ya no está disponible.', 'MANUAL_SLOT_UNAVAILABLE');
    const appointment: Appointment = {
      id: appointmentId, tenantId: businessId, dateKey, resourceId, serviceId,
      startAt, endAt, reservedUntilAt: endAt + preview.bufferMinutes * 60000,
      startTimeStr, endTimeStr: toTimeStr(toMinutes(startTimeStr) + preview.durationMinutes),
      serviceName: preview.serviceName, price: preview.priceCOP, bookingTimeTerms: termsForNewAppointment(timePolicy),
      type: 'appointment', status: 'confirmed', createdBy: 'manual_panel', createdAt: recordedAt,
    };
    const saved = { ...command, appointmentId, businessId, recordedAt };
    tx.set(lock, { version: version + 1, updatedAt: recordedAt });
    if (updated) {
      tx.set(ref, updated);
      tx.set(db.collection('publicBusinesses').doc(business.slug), publicBusiness(updated));
    }
    tx.create(appointmentRef, appointment);
    tx.create(opRef, { version: 1, actorUid: user.uid, ...saved });
    return { receipt: saved, replayed: false };
  });
}
