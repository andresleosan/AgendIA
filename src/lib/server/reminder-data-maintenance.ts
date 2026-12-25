import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Database, DocumentData, Transaction } from '@/lib/storage/types';
import { isDataJson, isDataPath } from '../../../shared/data-protocol';
import {
  externalReminderCommandReceiptSchema,
  externalReminderPreferenceRecordSchema,
  externalReminderSettingsRecordSchema,
} from '../../../shared/external-appointment-reminders';
import { externalReminderPreferenceDocId } from './external-reminder-preferences';
import { parseExternalReminderJob } from './external-reminder-jobs';
import {
  storedBookingTimePolicyOperationSchema,
  storedBookingTimePolicyRecordSchema,
} from './booking-time-rules';
import { documentIdSchema } from './schemas';
import { HttpError } from './http';

// Private operational helpers; deliberately no HTTP route or implicit default DB.
// Callers must supply the authorized database and retain the export privately.
const scopeSchema = z.object({ businessId: documentIdSchema, ownerUid: z.string().min(1).max(128).optional(), appointmentId: documentIdSchema.optional() }).strict();
type Scope = z.infer<typeof scopeSchema>;
type Row = { path: string; data: DocumentData };
export type ReminderDataExport = { version: 1; scope: Scope; documents: Row[]; sha256: string };
const exportSchema = z.object({ version: z.literal(1), scope: scopeSchema, documents: z.array(z.object({ path: z.string(), data: z.record(z.string(), z.unknown()) }).strict()), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const invalidInventory = () => new HttpError(503, 'No se pudo validar el inventario privado de recordatorios.');
const overflowInventory = () => new HttpError(413, 'Divide la exportación privada en ámbitos más pequeños.');

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonical(child)]));
  return value;
}
function digest(scope: Scope, documents: Row[]) { return createHash('sha256').update(JSON.stringify(canonical({ version: 1, scope, documents }))).digest('hex'); }
function pushValidatedRow(rows: Row[], path: string, data: DocumentData) {
  if (!isDataPath(path, true) || !isDataJson(data)) throw invalidInventory();
  if (rows.length >= 1000) throw overflowInventory();
  rows.push({ path, data });
}
async function collect(db: Database, tx: Transaction, scope: Scope): Promise<Row[]> {
  const rows: Row[] = [];
  const businessRef = db.collection('businesses').doc(scope.businessId);
  for (const collection of scope.appointmentId ? ['reminderReceipts'] : ['reminderPreferences', 'reminderReceipts']) {
    const query = businessRef.collection(collection);
    // Keep the selection narrow; a storage overflow fails rather than truncating.
    let selection = scope.ownerUid ? query.where('ownerUid', '==', scope.ownerUid) : query;
    if (scope.appointmentId) selection = selection.where('appointmentId', '==', scope.appointmentId);
    const snapshot = await tx.get(selection);
    if (snapshot.size > 1000) throw overflowInventory();
    for (const document of snapshot.docs) {
      const data = document.data(), path = `businesses/${scope.businessId}/${collection}/${document.id}`;
      if (!isDataPath(path, true) || !isDataJson(data) || data.businessId !== scope.businessId || typeof data.ownerUid !== 'string' || !data.ownerUid
        || scope.ownerUid && data.ownerUid !== scope.ownerUid || collection === 'reminderReceipts' && (typeof data.appointmentId !== 'string' || !data.appointmentId)
        || scope.appointmentId && data.appointmentId !== scope.appointmentId) throw invalidInventory();
      if (rows.length >= 1000) throw overflowInventory();
      rows.push({ path, data });
    }
  }

  let jobsQuery = db.collection('externalReminderJobs').where('businessId', '==', scope.businessId);
  if (scope.appointmentId) jobsQuery = jobsQuery.where('appointmentId', '==', scope.appointmentId);
  const jobsSnapshot = await tx.get(jobsQuery);
  if (jobsSnapshot.size > 1000) throw overflowInventory();
  for (const document of jobsSnapshot.docs) {
    const data = document.data();
    const job = parseExternalReminderJob(data, {
      businessId: scope.businessId,
      ...(scope.appointmentId ? { appointmentId: scope.appointmentId } : {}),
    });
    if (!scope.ownerUid || job.uid === scope.ownerUid) {
      pushValidatedRow(rows, `externalReminderJobs/${document.id}`, data);
    }
  }

  if (!scope.appointmentId) {
    if (scope.ownerUid) {
      const prefId = externalReminderPreferenceDocId(scope.businessId, scope.ownerUid);
      const prefDoc = await tx.get(businessRef.collection('externalReminderPreferences').doc(prefId));
      if (prefDoc.exists) {
        const data = prefDoc.data()!;
        const parsed = externalReminderPreferenceRecordSchema.safeParse(data);
        if (!parsed.success || parsed.data.businessId !== scope.businessId || parsed.data.uid !== scope.ownerUid) throw invalidInventory();
        pushValidatedRow(rows, `businesses/${scope.businessId}/externalReminderPreferences/${prefDoc.id}`, data);
      }
    } else {
      const prefsSnap = await tx.get(businessRef.collection('externalReminderPreferences'));
      if (prefsSnap.size > 1000) throw overflowInventory();
      for (const document of prefsSnap.docs) {
        const data = document.data();
        const parsed = externalReminderPreferenceRecordSchema.safeParse(data);
        if (!parsed.success || parsed.data.businessId !== scope.businessId) throw invalidInventory();
        pushValidatedRow(rows, `businesses/${scope.businessId}/externalReminderPreferences/${document.id}`, data);
      }
    }

    const settingsDoc = await tx.get(businessRef.collection('externalReminderSettings').doc('current'));
    if (settingsDoc.exists) {
      const data = settingsDoc.data()!;
      const parsed = externalReminderSettingsRecordSchema.safeParse(data);
      if (!parsed.success || parsed.data.businessId !== scope.businessId) throw invalidInventory();
      if (!scope.ownerUid || parsed.data.ownerUid === scope.ownerUid) {
        pushValidatedRow(rows, `businesses/${scope.businessId}/externalReminderSettings/current`, data);
      }
    }

    const controlSnap = await tx.get(
      db.collection('externalReminderControl')
        .where('kind', '==', 'command_receipt')
        .where('businessId', '==', scope.businessId),
    );
    if (controlSnap.size > 1000) throw overflowInventory();
    for (const document of controlSnap.docs) {
      const data = document.data();
      const parsed = externalReminderCommandReceiptSchema.safeParse(data);
      if (!parsed.success || parsed.data.businessId !== scope.businessId) throw invalidInventory();
      if (!scope.ownerUid || parsed.data.actorUid === scope.ownerUid) {
        pushValidatedRow(rows, `externalReminderControl/${document.id}`, data);
      }
    }
  }

  return rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** No writes. Export contains personal identifiers: never send it to ordinary clients or logs. */
export async function exportReminderData(db: Database, supplied: Scope): Promise<ReminderDataExport> {
  const scope = scopeSchema.parse(supplied);
  const documents = await db.runTransaction(tx => collect(db, tx, scope));
  return { version: 1, scope, documents, sha256: digest(scope, documents) };
}

/** Exact exported inventory must still match in one transaction before any deletion. */
export async function deleteExportedReminderData(db: Database, supplied: ReminderDataExport): Promise<{ deleted: number }> {
  const parsed = exportSchema.safeParse(supplied);
  if (!parsed.success || !isDataJson(parsed.data) || digest(parsed.data.scope, parsed.data.documents) !== parsed.data.sha256) throw new HttpError(400, 'La exportación privada no es válida.');
  const exported = parsed.data;
  if (exported.documents.length > 100) throw new HttpError(413, 'La eliminación admite hasta 100 documentos por ámbito. Divide por cuenta o cita y vuelve a exportar.');
  return db.runTransaction(async tx => {
    const current = await collect(db, tx, exported.scope);
    if (digest(exported.scope, current) !== exported.sha256) throw new HttpError(409, 'Los recordatorios cambiaron desde la exportación. Revisa una exportación nueva.');
    for (const row of current) {
      const parts = row.path.split('/');
      if (parts.length === 2) {
        tx.delete(db.collection(parts[0]).doc(parts[1]));
      } else if (parts.length === 4) {
        tx.delete(db.collection(parts[0]).doc(parts[1]).collection(parts[2]).doc(parts[3]));
      } else {
        throw new HttpError(400, 'La exportación privada no es válida.');
      }
    }
    return { deleted: current.length };
  });
}

const policyScopeSchema = z.object({
  businessId: documentIdSchema,
  ownerUid: z.string().min(1).max(128).optional(),
}).strict();
type PolicyScope = z.infer<typeof policyScopeSchema>;
export type BookingTimePolicyDataExport = { version: 1; scope: PolicyScope; documents: Row[]; sha256: string };
const policyExportSchema = z.object({
  version: z.literal(1),
  scope: policyScopeSchema,
  documents: z.array(z.object({ path: z.string(), data: z.record(z.string(), z.unknown()) }).strict()),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

async function collectBookingTimePolicyRows(db: Database, tx: Transaction, scope: PolicyScope): Promise<Row[]> {
  const rows: Row[] = [];
  const businessRef = db.collection('businesses').doc(scope.businessId);
  const [policyDoc, opsSnapshot] = await Promise.all([
    scope.ownerUid ? Promise.resolve(null) : tx.get(businessRef.collection('bookingTimePolicies').doc('current')),
    tx.get(businessRef.collection('bookingTimePolicyOperations')),
  ]);
  if (policyDoc?.exists) {
    const data = policyDoc.data()!;
    const parsed = storedBookingTimePolicyRecordSchema.safeParse(data);
    if (!parsed.success || parsed.data.businessId !== scope.businessId) throw invalidInventory();
    pushValidatedRow(rows, `businesses/${scope.businessId}/bookingTimePolicies/current`, data);
  }
  if (opsSnapshot.size > 1000) throw overflowInventory();
  for (const document of opsSnapshot.docs) {
    const data = document.data();
    const parsed = storedBookingTimePolicyOperationSchema.safeParse(data);
    if (!parsed.success || parsed.data.businessId !== scope.businessId) throw invalidInventory();
    if (!scope.ownerUid || parsed.data.actorUid === scope.ownerUid) {
      pushValidatedRow(rows, `businesses/${scope.businessId}/bookingTimePolicyOperations/${document.id}`, data);
    }
  }
  return rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Private operational helper: exports booking time policy state and receipts without public routes. */
export async function exportBookingTimePolicyData(
  db: Database,
  supplied: PolicyScope,
): Promise<BookingTimePolicyDataExport> {
  const scope = policyScopeSchema.parse(supplied);
  const documents = await db.runTransaction(tx => collectBookingTimePolicyRows(db, tx, scope));
  return { version: 1, scope, documents, sha256: digest(scope, documents) };
}

/** Exact exported booking-time-policy inventory must match in one transaction before deletion. */
export async function deleteExportedBookingTimePolicyData(
  db: Database,
  supplied: BookingTimePolicyDataExport,
): Promise<{ deleted: number }> {
  const parsed = policyExportSchema.safeParse(supplied);
  if (!parsed.success || !isDataJson(parsed.data) || digest(parsed.data.scope, parsed.data.documents) !== parsed.data.sha256) {
    throw new HttpError(400, 'La exportación privada no es válida.');
  }
  const exported = parsed.data;
  if (exported.documents.length > 100) {
    throw new HttpError(413, 'La eliminación admite hasta 100 documentos por ámbito. Divide y vuelve a exportar.');
  }
  return db.runTransaction(async tx => {
    const current = await collectBookingTimePolicyRows(db, tx, exported.scope);
    if (digest(exported.scope, current) !== exported.sha256) {
      throw new HttpError(409, 'Los plazos de reserva cambiaron desde la exportación. Revisa una exportación nueva.');
    }
    for (const row of current) {
      const parts = row.path.split('/');
      if (parts.length !== 4) throw new HttpError(400, 'La exportación privada no es válida.');
      tx.delete(db.collection(parts[0]).doc(parts[1]).collection(parts[2]).doc(parts[3]));
    }
    return { deleted: current.length };
  });
}
