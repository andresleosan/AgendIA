import 'server-only';
import { createHash } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Appointment, Business } from '@/types/firestore';
import type { BookingDataPolicy } from '@/lib/booking-subject';
import { bookingBeneficiarySchema } from '@/lib/booking-subject';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';
import type { Database, Transaction } from '@/lib/storage/types';
import { getAdminDb } from '@/lib/firebase/admin';
import { appointmentRescheduleRevision } from './appointment-rescheduling';
import { documentIdSchema } from './schemas';
import { HttpError } from './http';
import {
  EXTERNAL_REMINDER_LEAD_MS,
  EXTERNAL_REMINDER_OFFSET_MINUTES,
  EXTERNAL_REMINDER_WINDOW_MS,
  externalReminderDailyBudgetSchema,
  externalReminderJobIdCanonicalString,
  externalReminderJobSchema,
  externalReminderOccurrenceSchema,
  externalReminderPreferenceRecordSchema,
  externalReminderUidSchema,
  projectExternalReminderPublicState,
  type ExternalReminderJob,
  type ExternalReminderJobReason,
  type ExternalReminderOccurrence,
  type ExternalReminderPreferenceRecord,
  type ExternalReminderPublicState,
} from '../../../shared/external-appointment-reminders';

export const EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS = 30 * 86_400_000;
export const EXTERNAL_REMINDER_BACKFILL_MAX_APPOINTMENTS = 50;
export const EXTERNAL_REMINDER_CLEANUP_BATCH_LIMIT = 20;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RECONCILE_FIRST_DELAY_MS = 900_000;
const unavailable = () => new HttpError(503, 'No se pudieron verificar los recordatorios por correo.', 'EXTERNAL_REMINDER_UNAVAILABLE');
const configInvalid = () => new HttpError(503, 'La configuración de recordatorios por correo no es válida.', 'EXTERNAL_REMINDER_CONFIG_INVALID');
const noopStage = (): { apply: () => void } => ({ apply: () => {} });

export function isExternalEmailPrepareEnabled(): boolean {
  const raw = process.env.SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED;
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw configInvalid();
}

export function externalReminderOccurrenceForAppointment(appointment: Pick<Appointment, 'id' | 'rescheduleRevision' | 'startAt'>): ExternalReminderOccurrence {
  let revision: number;
  try {
    revision = appointmentRescheduleRevision(appointment as Appointment);
  } catch {
    throw unavailable();
  }
  const parsed = externalReminderOccurrenceSchema.safeParse({
    appointmentId: appointment.id,
    sourceRevision: revision,
    sourceStartAt: appointment.startAt,
    offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES,
  });
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export function externalReminderJobId(businessId: string, occurrence: ExternalReminderOccurrence): string {
  return createHash('sha256')
    .update(externalReminderJobIdCanonicalString(businessId, occurrence), 'utf8')
    .digest('hex');
}

export function parseExternalReminderJob(
  value: unknown,
  expected?: { jobId?: string; businessId?: string; appointmentId?: string },
): ExternalReminderJob {
  const parsed = externalReminderJobSchema.safeParse(value);
  if (!parsed.success) throw unavailable();
  const job = parsed.data;
  const expectedDueAt = job.occurrence.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS;
  if (
    job.occurrence.appointmentId !== job.appointmentId
    || job.dueAt !== expectedDueAt
    || job.expiresAt !== expectedDueAt + EXTERNAL_REMINDER_WINDOW_MS
    || (expected?.businessId !== undefined && job.businessId !== expected.businessId)
    || (expected?.appointmentId !== undefined && job.appointmentId !== expected.appointmentId)
    || (expected?.jobId !== undefined && externalReminderJobId(job.businessId, job.occurrence) !== expected.jobId)
  ) {
    throw unavailable();
  }
  return job;
}

function isAppointmentEligibleForExternalReminder(
  business: Business,
  appointment: Appointment,
  bookingPolicy: { policy: BookingDataPolicy | null; capability: BookingAdmissionCapability },
  preference: ExternalReminderPreferenceRecord | null,
  now: number,
): boolean {
  if (!preference?.enabled) return false;
  if (
    bookingPolicy.policy === null
    || !bookingPolicy.capability.configured
    || bookingPolicy.capability.admission !== 'active'
    || bookingPolicy.capability.dataMode !== 'general'
    || bookingPolicy.capability.representedMinorsEnabled
  ) {
    return false;
  }
  if (business.sarinConfig?.onboardingCompleted !== true || !SLUG_PATTERN.test(business.slug)) return false;
  if (appointment.type !== 'appointment' || appointment.tenantId !== business.id || appointment.status !== 'confirmed') {
    return false;
  }
  const uidCheck = externalReminderUidSchema.safeParse(appointment.client?.uid);
  if (!uidCheck.success || uidCheck.data !== preference.uid) return false;
  if (appointment.subjectAuthorization !== undefined || appointment.representationReview !== undefined) return false;
  if (appointment.beneficiary !== undefined) {
    const beneficiary = bookingBeneficiarySchema.safeParse(appointment.beneficiary);
    if (!beneficiary.success || beneficiary.data.kind !== 'self') return false;
  }
  if (!Number.isSafeInteger(appointment.startAt) || !Number.isSafeInteger(now) || now >= appointment.startAt) {
    return false;
  }
  const expiresAt = appointment.startAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS;
  return now < expiresAt;
}

export async function prepareExternalReminderJob(
  tx: Transaction,
  db: Database,
  input: {
    business: Business;
    appointment: Appointment;
    bookingPolicy: { policy: BookingDataPolicy | null; capability: BookingAdmissionCapability };
    preference: ExternalReminderPreferenceRecord | null;
    now: number;
  },
): Promise<{ apply: () => void }> {
  if (!isExternalEmailPrepareEnabled()) return noopStage();
  if (input.preference !== null) {
    const parsedPref = externalReminderPreferenceRecordSchema.safeParse(input.preference);
    if (!parsedPref.success || parsedPref.data.businessId !== input.business.id) throw unavailable();
  }
  if (!isAppointmentEligibleForExternalReminder(input.business, input.appointment, input.bookingPolicy, input.preference, input.now)) {
    return noopStage();
  }
  const occurrence = externalReminderOccurrenceForAppointment(input.appointment);
  const jobId = externalReminderJobId(input.business.id, occurrence);
  const jobRef = db.collection('externalReminderJobs').doc(jobId);
  const existing = await tx.get(jobRef);
  if (existing.exists) {
    parseExternalReminderJob(existing.data(), {
      jobId,
      businessId: input.business.id,
      appointmentId: input.appointment.id,
    });
    return noopStage();
  }

  const dueAt = occurrence.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS;
  const expiresAt = dueAt + EXTERNAL_REMINDER_WINDOW_MS;
  const job: ExternalReminderJob = externalReminderJobSchema.parse({
    version: 1,
    businessId: input.business.id,
    appointmentId: input.appointment.id,
    uid: input.appointment.client!.uid,
    occurrence,
    dueAt,
    expiresAt,
    state: 'pending',
    createdAt: input.now,
    updatedAt: input.now,
    nextAttemptAt: dueAt,
    attempts: 0,
    leaseToken: null,
    leaseExpiresAt: null,
    invalidatedAt: null,
    firstAttemptAt: null,
    authorityFingerprint: null,
    encryptedPayload: null,
    payloadHash: null,
    providerId: null,
    acceptedAt: null,
    checkAttempts: 0,
    nextCheckAt: null,
    reason: null,
    deliveryState: 'unverified',
    deliveryUpdatedAt: null,
    hadAmbiguousAttempt: false,
    payloadPurgeAt: null,
    purgeAt: occurrence.sourceStartAt + EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS,
  });

  let applied = false;
  return {
    apply: () => {
      if (applied) return;
      applied = true;
      tx.create(jobRef, job);
    },
  };
}

export async function prepareExternalReminderInvalidation(
  tx: Transaction,
  db: Database,
  input: {
    businessId: string;
    appointment: Appointment;
    now: number;
    reason?: ExternalReminderJobReason;
  },
): Promise<{ apply: () => void }> {
  if (input.appointment.type !== 'appointment' || !externalReminderUidSchema.safeParse(input.appointment.client?.uid).success) {
    return noopStage();
  }
  const occurrence = externalReminderOccurrenceForAppointment(input.appointment);
  const jobId = externalReminderJobId(input.businessId, occurrence);
  const jobRef = db.collection('externalReminderJobs').doc(jobId);
  const existing = await tx.get(jobRef);
  if (!existing.exists) return noopStage();

  const job = parseExternalReminderJob(existing.data(), {
    jobId,
    businessId: input.businessId,
    appointmentId: input.appointment.id,
  });
  const reason = job.reason ?? input.reason ?? 'appointment_cancelled';
  const invalidatedAt = job.invalidatedAt ?? input.now;

  let nextJob: ExternalReminderJob;
  if (job.state === 'pending' || job.state === 'retry_wait') {
    nextJob = {
      ...job,
      state: job.state === 'retry_wait' && job.hadAmbiguousAttempt ? 'unknown' : 'suppressed',
      updatedAt: input.now,
      nextAttemptAt: null,
      leaseToken: null,
      leaseExpiresAt: null,
      invalidatedAt,
      encryptedPayload: null,
      payloadPurgeAt: null,
      reason,
    };
  } else {
    if (job.invalidatedAt !== null) return noopStage();
    nextJob = {
      ...job,
      updatedAt: input.now,
      invalidatedAt,
      reason,
    };
  }

  let applied = false;
  return {
    apply: () => {
      if (applied) return;
      applied = true;
      tx.set(jobRef, nextJob);
    },
  };
}

export function resolveAcceptedJobState(
  job: Pick<ExternalReminderJob, 'invalidatedAt'>,
  check: { sourceCurrent: boolean; authorityCurrent: boolean; verifiable: boolean },
): 'accepted' | 'accepted_obsolete' | 'accepted_unverified' {
  if (job.invalidatedAt !== null) return 'accepted_obsolete';
  if (!check.verifiable) return 'accepted_unverified';
  return check.sourceCurrent && check.authorityCurrent ? 'accepted' : 'accepted_obsolete';
}

export function finalizeAcceptedExternalReminderJob(
  job: ExternalReminderJob,
  providerId: string,
  now: number,
  check: { sourceCurrent: boolean; authorityCurrent: boolean; verifiable: boolean },
): ExternalReminderJob {
  const state = resolveAcceptedJobState(job, check);
  return externalReminderJobSchema.parse({
    ...job,
    state,
    updatedAt: now,
    nextAttemptAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    encryptedPayload: null,
    payloadPurgeAt: null,
    providerId,
    acceptedAt: job.acceptedAt ?? now,
    nextCheckAt: now + RECONCILE_FIRST_DELAY_MS,
  });
}

export async function readExternalReminderStatus(
  actor: DecodedIdToken,
  businessId: string,
  appointmentId: string,
  db: Database = getAdminDb(),
): Promise<{ state: ExternalReminderPublicState; currentness: 'current' | 'obsolete' | 'unverified' | null; updatedAt: number | null }> {
  const uidCheck = externalReminderUidSchema.safeParse(actor?.uid);
  if (!uidCheck.success) throw new HttpError(400, 'Identificador de usuario inválido.');
  documentIdSchema.parse(businessId);
  documentIdSchema.parse(appointmentId);
  const uid = uidCheck.data;

  return db.runTransaction(async tx => {
    const businessRef = db.collection('businesses').doc(businessId);
    const appointmentRef = businessRef.collection('appointments').doc(appointmentId);
    const [businessDoc, appointmentDoc] = await Promise.all([tx.get(businessRef), tx.get(appointmentRef)]);
    if (!businessDoc.exists || !appointmentDoc.exists) throw new HttpError(404, 'La cita no existe.');

    const appointment = appointmentDoc.data() as Appointment;
    if (
      appointment.id !== appointmentId
      || appointment.tenantId !== businessId
      || appointment.type !== 'appointment'
      || appointment.client?.uid !== uid
    ) {
      throw new HttpError(404, 'La cita no existe.');
    }

    const occurrence = externalReminderOccurrenceForAppointment(appointment);
    const jobId = externalReminderJobId(businessId, occurrence);
    const jobDoc = await tx.get(db.collection('externalReminderJobs').doc(jobId));
    if (!jobDoc.exists) return projectExternalReminderPublicState(null);

    const job = parseExternalReminderJob(jobDoc.data(), { jobId, businessId, appointmentId });
    if (job.uid !== uid) throw unavailable();
    return projectExternalReminderPublicState(job);
  });
}

export async function cleanupExpiredExternalReminderData(
  db: Database,
  now: number,
  limit = EXTERNAL_REMINDER_CLEANUP_BATCH_LIMIT,
): Promise<{ payloadsPurged: number; tombstonesPurged: number; budgetsPurged: number }> {
  const cap = Math.max(0, Math.min(EXTERNAL_REMINDER_CLEANUP_BATCH_LIMIT, Math.trunc(limit)));
  if (cap === 0) return { payloadsPurged: 0, tombstonesPurged: 0, budgetsPurged: 0 };

  return db.runTransaction(async tx => {
    const [payloadSnap, purgeSnap, budgetSnap] = await Promise.all([
      tx.get(db.collection('externalReminderJobs').where('payloadPurgeAt', '<=', now).orderBy('payloadPurgeAt', 'asc').limit(cap)),
      tx.get(db.collection('externalReminderJobs').where('purgeAt', '<=', now).orderBy('purgeAt', 'asc').limit(cap)),
      tx.get(
        db.collection('externalReminderControl')
          .where('kind', '==', 'daily_budget')
          .where('updatedAt', '<=', now - EXTERNAL_REMINDER_TOMBSTONE_RETENTION_MS)
          .orderBy('updatedAt', 'asc')
          .limit(cap),
      ),
    ]);

    let remaining = cap;
    let payloadsPurged = 0;
    let tombstonesPurged = 0;
    let budgetsPurged = 0;
    const deletedIds = new Set<string>();

    for (const doc of purgeSnap.docs) {
      if (remaining <= 0) break;
      parseExternalReminderJob(doc.data(), { jobId: doc.id });
      tx.delete(db.collection('externalReminderJobs').doc(doc.id));
      deletedIds.add(doc.id);
      tombstonesPurged++;
      remaining--;
    }

    for (const doc of payloadSnap.docs) {
      if (remaining <= 0) break;
      if (deletedIds.has(doc.id)) continue;
      const job = parseExternalReminderJob(doc.data(), { jobId: doc.id });
      const expiredInFlight = job.state === 'sending' || job.state === 'retry_wait';
      const nextJob: ExternalReminderJob = {
        ...job,
        ...(expiredInFlight
          ? {
            state: job.hadAmbiguousAttempt ? 'unknown' : 'suppressed',
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            reason: job.reason ?? 'window_expired',
          }
          : {}),
        encryptedPayload: null,
        payloadPurgeAt: null,
        updatedAt: now,
      };
      tx.set(db.collection('externalReminderJobs').doc(doc.id), nextJob);
      payloadsPurged++;
      remaining--;
    }

    for (const doc of budgetSnap.docs) {
      if (remaining <= 0) break;
      const parsed = externalReminderDailyBudgetSchema.safeParse(doc.data());
      if (!parsed.success) throw unavailable();
      tx.delete(db.collection('externalReminderControl').doc(doc.id));
      budgetsPurged++;
      remaining--;
    }

    return { payloadsPurged, tombstonesPurged, budgetsPurged };
  });
}
