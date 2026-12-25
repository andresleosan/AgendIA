import 'server-only';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Appointment, Business } from '@/types/firestore';
import type { Database, Transaction } from '@/lib/storage/types';
import { StorageError } from '@/lib/storage/database';
import { getAdminAuth, getAdminDb } from '@/lib/firebase/admin';
import { isSubscriptionAllowed } from '@/lib/sarin/subscription';
import { assertOwner, stableDocumentId } from './businesses';
import { readBookingDataPolicy } from './booking-data-policy';
import { readVerifiedConsentAnchor } from './consent';
import {
  EXTERNAL_REMINDER_BACKFILL_MAX_APPOINTMENTS,
  isExternalEmailPrepareEnabled,
  prepareExternalReminderJob,
} from './external-reminder-jobs';
import { HttpError } from './http';
import { documentIdSchema } from './schemas';
import {
  EXTERNAL_REMINDER_CHANNEL,
  EXTERNAL_REMINDER_CONTACT_HKDF_INFO,
  EXTERNAL_REMINDER_NOTICE_VERSION,
  EXTERNAL_REMINDER_OFFSET_MINUTES,
  EXTERNAL_REMINDER_PURPOSE,
  canonicalizeVerifiedEmail,
  externalReminderCommandReceiptSchema,
  externalReminderPreferenceCommandCanonicalString,
  externalReminderPreferenceCommandSchema,
  externalReminderPreferenceRecordSchema,
  externalReminderRequestIdSchema,
  externalReminderSettingsCommandCanonicalString,
  externalReminderSettingsCommandSchema,
  externalReminderSettingsRecordSchema,
  externalReminderUidSchema,
  maskVerifiedEmail,
  type ExternalReminderAnchors,
  type ExternalReminderApplied,
  type ExternalReminderPreferenceCommand,
  type ExternalReminderPreferenceRecord,
  type ExternalReminderPreferenceSuspendReason,
  type ExternalReminderPreferenceView,
  type ExternalReminderSaveResult,
  type ExternalReminderSettingsCommand,
  type ExternalReminderSettingsRecord,
  type ExternalReminderSettingsSuspendReason,
  type ExternalReminderSettingsView,
} from '../../../shared/external-appointment-reminders';

type Purpose = 'settings' | 'preference';

type ObservedAuthIdentity = {
  uid: string;
  cutoff: number | null;
  emailVerified: boolean;
  canonicalEmail: string | null;
  tokenEmailMatches: boolean;
  maskedEmail: string | null;
};

type PolicyReadResult =
  | { ok: true; value: Awaited<ReturnType<typeof readBookingDataPolicy>> }
  | { ok: false; error: HttpError };

type AnchorReadResult =
  | { ok: true; active: boolean; anchors?: ExternalReminderAnchors }
  | { ok: false; error: HttpError };

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const unavailable = () => new HttpError(503, 'No se pudieron verificar los recordatorios por correo.', 'EXTERNAL_REMINDER_UNAVAILABLE');
const configInvalid = () => new HttpError(503, 'La configuración de recordatorios por correo no es válida.', 'EXTERNAL_REMINDER_CONFIG_INVALID');
const authUnavailable = () => new HttpError(503, 'No se pudo comprobar tu sesión de correo verificada.', 'EXTERNAL_REMINDER_AUTH_UNAVAILABLE');
const stale = () => new HttpError(409, 'La configuración de recordatorios cambió. Actualiza e inténtalo de nuevo.', 'EXTERNAL_REMINDER_CHANGED');

export const externalReminderPreferenceDocId = (businessId: string, uid: string) =>
  stableDocumentId('external-email-preference', businessId, uid);

export const externalReminderCommandReceiptDocId = (purpose: Purpose, businessId: string, actorUid: string, requestId: string) =>
  stableDocumentId('external-reminder-receipt', purpose, businessId, actorUid, requestId);

export function parseOptionalExternalReminderRequestId(url: string): string | undefined {
  const query = new URL(url).searchParams;
  if ([...query.keys()].some(key => key !== 'requestId') || query.getAll('requestId').length > 1) {
    throw new HttpError(400, 'Consulta inválida.');
  }
  return query.has('requestId') ? externalReminderRequestIdSchema.parse(query.get('requestId')) : undefined;
}

function isConflictError(error: unknown): boolean {
  return error instanceof StorageError && error.code === 'DATA_CONFLICT'
    || Boolean(error && typeof error === 'object' && 'code' in error && error.code === 10);
}

export function readExternalEmailInfraReady(): boolean {
  const raw = process.env.SARIN_EXTERNAL_EMAIL_INFRA_READY;
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw configInvalid();
}

export function deriveContactSubkey(): Buffer | null {
  const encoded = process.env.SARIN_EXTERNAL_EMAIL_CONTENT_KEY;
  if (encoded === undefined || encoded === '') return null;
  const master = Buffer.from(encoded, 'base64');
  if (master.length !== 32 || master.toString('base64') !== encoded) throw configInvalid();
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from(EXTERNAL_REMINDER_CONTACT_HKDF_INFO, 'utf8'), 32));
}

export function computeEmailFingerprint(canonicalEmail: string, subkey: Buffer): string {
  return createHmac('sha256', subkey).update(canonicalEmail, 'utf8').digest('hex');
}

function commandFingerprint(purpose: Purpose, command: ExternalReminderSettingsCommand | ExternalReminderPreferenceCommand): string {
  const canonical = purpose === 'settings'
    ? externalReminderSettingsCommandCanonicalString(command as ExternalReminderSettingsCommand)
    : externalReminderPreferenceCommandCanonicalString(command as ExternalReminderPreferenceCommand);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function validateActorUid(actor: DecodedIdToken): string {
  const parsed = externalReminderUidSchema.safeParse(actor?.uid);
  if (!parsed.success) throw new HttpError(400, 'Identificador de usuario inválido.');
  return parsed.data;
}

function validateScopeIds(businessId: string, requestId?: string) {
  if (!documentIdSchema.safeParse(businessId).success) throw new HttpError(400, 'Identificador de negocio inválido.');
  if (requestId !== undefined && !externalReminderRequestIdSchema.safeParse(requestId).success) {
    throw new HttpError(400, 'Identificador de operación inválido.');
  }
}

async function observeCurrentAuthIdentity(actor: DecodedIdToken, now: number): Promise<ObservedAuthIdentity> {
  const uid = validateActorUid(actor);
  let userRecord;
  try {
    userRecord = await getAdminAuth().getUser(uid);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'auth/user-not-found') {
      throw new HttpError(401, 'Vuelve a iniciar sesión para continuar.');
    }
    throw authUnavailable();
  }
  if (!userRecord || userRecord.uid !== uid || userRecord.disabled !== false) {
    throw new HttpError(401, 'Vuelve a iniciar sesión para continuar.');
  }
  let cutoff: number | null = null;
  if (userRecord.tokensValidAfterTime !== undefined) {
    const parsedCutoff = Date.parse(userRecord.tokensValidAfterTime);
    if (!Number.isFinite(parsedCutoff) || parsedCutoff < 0) throw new HttpError(401, 'Vuelve a iniciar sesión para continuar.');
    cutoff = Math.trunc(parsedCutoff);
  }
  if (
    !Number.isSafeInteger(actor.auth_time)
    || actor.auth_time < 0
    || actor.auth_time * 1000 > now
    || (cutoff !== null && actor.auth_time * 1000 < cutoff)
  ) {
    throw new HttpError(401, 'Tu sesión expiró. Vuelve a iniciar sesión.');
  }
  const canonicalUserEmail = userRecord.emailVerified === true ? canonicalizeVerifiedEmail(userRecord.email) : null;
  const canonicalTokenEmail = actor.email_verified === true ? canonicalizeVerifiedEmail(actor.email) : null;
  const emailVerified = canonicalUserEmail !== null;
  const tokenEmailMatches = emailVerified && canonicalTokenEmail === canonicalUserEmail;
  return {
    uid,
    cutoff,
    emailVerified,
    canonicalEmail: canonicalUserEmail,
    tokenEmailMatches,
    maskedEmail: canonicalUserEmail ? maskVerifiedEmail(canonicalUserEmail) : null,
  };
}

function assertRepeatedAuthIdentity(first: ObservedAuthIdentity, second: ObservedAuthIdentity): void {
  if (
    first.uid !== second.uid
    || first.cutoff !== second.cutoff
    || first.emailVerified !== second.emailVerified
    || first.canonicalEmail !== second.canonicalEmail
    || first.tokenEmailMatches !== second.tokenEmailMatches
  ) {
    throw new HttpError(401, 'Tu sesión o correo verificados cambiaron. Vuelve a iniciar sesión.');
  }
}

export function parseSettingsRecord(value: unknown, businessId: string): ExternalReminderSettingsRecord | null {
  if (value === undefined) return null;
  const parsed = externalReminderSettingsRecordSchema.safeParse(value);
  if (!parsed.success || parsed.data.businessId !== businessId) throw unavailable();
  return parsed.data;
}

export function parseExternalReminderPreferenceRecord(value: unknown, businessId: string, uid: string): ExternalReminderPreferenceRecord | null {
  if (value === undefined) return null;
  const parsed = externalReminderPreferenceRecordSchema.safeParse(value);
  if (!parsed.success || parsed.data.businessId !== businessId || parsed.data.uid !== uid) throw unavailable();
  return parsed.data;
}

const parsePreferenceRecord = parseExternalReminderPreferenceRecord;

function parseReceiptRecord(value: unknown, purpose: Purpose, businessId: string, actorUid: string, requestId: string): ExternalReminderApplied | null {
  if (value === undefined) return null;
  const parsed = externalReminderCommandReceiptSchema.safeParse(value);
  if (
    !parsed.success
    || parsed.data.purpose !== purpose
    || parsed.data.businessId !== businessId
    || parsed.data.actorUid !== actorUid
    || parsed.data.requestId !== requestId
  ) {
    throw unavailable();
  }
  return parsed.data.applied;
}

async function readPolicySafe(businessId: string, db: Database, tx: Transaction): Promise<PolicyReadResult> {
  try {
    return { ok: true, value: await readBookingDataPolicy(businessId, db, tx) };
  } catch (error) {
    if (isConflictError(error)) throw error;
    return { ok: false, error: error instanceof HttpError ? error : unavailable() };
  }
}

async function readOwnerAccountActiveSafe(ownerUid: string, db: Database, tx: Transaction): Promise<{ ok: true; active: boolean } | { ok: false; error: HttpError }> {
  try {
    const account = await readVerifiedConsentAnchor(ownerUid, 'account', undefined, db, tx);
    return { ok: true, active: account.active };
  } catch (error) {
    if (isConflictError(error)) throw error;
    return { ok: false, error: error instanceof HttpError ? error : unavailable() };
  }
}

async function readClientAnchorsSafe(uid: string, business: Business, db: Database, tx: Transaction): Promise<AnchorReadResult> {
  try {
    const [account, businessAnchor] = await Promise.all([
      readVerifiedConsentAnchor(uid, 'account', undefined, db, tx),
      readVerifiedConsentAnchor(uid, 'business_client', business, db, tx),
    ]);
    if (!account.active || !businessAnchor.active || !account.receiptId || !businessAnchor.receiptId) {
      return { ok: true, active: false };
    }
    return {
      ok: true,
      active: true,
      anchors: {
        account: { revision: account.revision, fingerprint: account.fingerprint, receiptId: account.receiptId },
        business: { revision: businessAnchor.revision, fingerprint: businessAnchor.fingerprint, receiptId: businessAnchor.receiptId },
      },
    };
  } catch (error) {
    if (isConflictError(error)) throw error;
    return { ok: false, error: error instanceof HttpError ? error : unavailable() };
  }
}

const sameAnchors = (a: ExternalReminderAnchors | null, b: ExternalReminderAnchors | undefined): boolean => Boolean(
  a && b
  && a.account.revision === b.account.revision
  && a.account.fingerprint === b.account.fingerprint
  && a.account.receiptId === b.account.receiptId
  && a.business.revision === b.business.revision
  && a.business.fingerprint === b.business.fingerprint
  && a.business.receiptId === b.business.receiptId,
);

function isPolicyEligibleForExternalEmail(policy: PolicyReadResult): boolean {
  if (!policy.ok) return false;
  const { policy: stored, capability } = policy.value;
  return stored !== null
    && capability.configured
    && capability.admission === 'active'
    && capability.dataMode === 'general'
    && !capability.representedMinorsEnabled;
}

function isBusinessConfigured(business: Business): boolean {
  return business.sarinConfig?.onboardingCompleted === true && SLUG_PATTERN.test(business.slug);
}

function buildSettingsView(
  business: Business,
  record: ExternalReminderSettingsRecord | null,
  policy: PolicyReadResult,
  ownerAccount: { ok: true; active: boolean } | { ok: false; error: HttpError },
  infraReady: boolean,
  now: number,
): ExternalReminderSettingsView {
  const configured = isBusinessConfigured(business);
  const policyEligible = isPolicyEligibleForExternalEmail(policy);
  const planActive = isSubscriptionAllowed(business, now);
  const consentActive = ownerAccount.ok && ownerAccount.active;
  const eligible = infraReady && configured && policyEligible && planActive && consentActive;

  let suspendReason: ExternalReminderSettingsSuspendReason | null = null;
  if (record?.enabled) {
    if (record.ownerUid !== business.ownerUid || record.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
      suspendReason = 'owner_changed';
    } else if (!infraReady) {
      suspendReason = 'infra_off';
    } else if (!policy.ok) {
      suspendReason = 'policy_unavailable';
    } else if (!policyEligible) {
      suspendReason = 'policy_ineligible';
    } else if (!configured) {
      suspendReason = 'business_unconfigured';
    } else if (!consentActive) {
      suspendReason = 'consent_changed';
    } else if (!planActive) {
      suspendReason = 'plan_inactive';
    }
  }

  return {
    businessId: business.id,
    enabled: record?.enabled ?? false,
    revision: record?.revision ?? 0,
    status: !record?.enabled ? 'disabled' : suspendReason === null ? 'active' : 'suspended',
    suspendReason,
    infraReady,
    eligible,
    canEnable: eligible,
    canDisable: Boolean(record?.enabled),
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    updatedAt: record?.updatedAt ?? null,
  };
}

function buildPreferenceView(
  business: Business,
  settings: ExternalReminderSettingsRecord | null,
  record: ExternalReminderPreferenceRecord | null,
  policy: PolicyReadResult,
  ownerAccount: { ok: true; active: boolean } | { ok: false; error: HttpError },
  clientAnchors: AnchorReadResult,
  observedAuth: ObservedAuthIdentity,
  subkey: Buffer | null,
  infraReady: boolean,
): ExternalReminderPreferenceView {
  const configured = isBusinessConfigured(business);
  const policyEligible = isPolicyEligibleForExternalEmail(policy);
  const ownerConsentActive = ownerAccount.ok && ownerAccount.active;
  const ownerOfferEnabled = Boolean(
    settings?.enabled
    && settings.ownerUid === business.ownerUid
    && settings.noticeVersion === EXTERNAL_REMINDER_NOTICE_VERSION
    && ownerConsentActive,
  );
  const clientConsentActive = clientAnchors.ok && clientAnchors.active;
  const emailVerified = observedAuth.emailVerified && observedAuth.tokenEmailMatches;
  const currentFingerprint = observedAuth.canonicalEmail && subkey ? computeEmailFingerprint(observedAuth.canonicalEmail, subkey) : null;

  const eligible = infraReady
    && configured
    && policyEligible
    && ownerOfferEnabled
    && clientConsentActive
    && emailVerified
    && subkey !== null;

  let suspendReason: ExternalReminderPreferenceSuspendReason | null = null;
  if (record?.enabled) {
    if (settings?.enabled && settings.ownerUid !== business.ownerUid) {
      suspendReason = 'owner_changed';
    } else if (!settings?.enabled || !ownerOfferEnabled) {
      suspendReason = 'owner_disabled';
    } else if (!infraReady) {
      suspendReason = 'infra_off';
    } else if (!policy.ok) {
      suspendReason = 'policy_unavailable';
    } else if (!policyEligible) {
      suspendReason = 'policy_ineligible';
    } else if (!configured) {
      suspendReason = 'business_unconfigured';
    } else if (!clientConsentActive || !sameAnchors(record.anchors, clientAnchors.anchors) || record.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
      suspendReason = 'consent_changed';
    } else if (record.authCutoff !== observedAuth.cutoff) {
      suspendReason = 'auth_cutoff_changed';
    } else if (!observedAuth.emailVerified || !observedAuth.canonicalEmail) {
      suspendReason = 'email_unverified';
    } else if (subkey === null || currentFingerprint === null) {
      suspendReason = 'key_changed';
    } else if (record.emailFingerprint !== currentFingerprint) {
      suspendReason = 'email_changed';
    }
  }

  return {
    businessId: business.id,
    enabled: record?.enabled ?? false,
    revision: record?.revision ?? 0,
    status: !record?.enabled ? 'disabled' : suspendReason === null ? 'active' : 'suspended',
    suspendReason,
    channel: EXTERNAL_REMINDER_CHANNEL,
    purpose: EXTERNAL_REMINDER_PURPOSE,
    offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    maskedEmail: observedAuth.maskedEmail,
    emailVerified,
    ownerOfferEnabled,
    infraReady,
    eligible,
    canEnable: eligible,
    canDisable: Boolean(record?.enabled),
    updatedAt: record?.updatedAt ?? null,
  };
}

function assertOwnerCanEnable(
  business: Business,
  command: ExternalReminderSettingsCommand,
  policy: PolicyReadResult,
  ownerAccount: { ok: true; active: boolean } | { ok: false; error: HttpError },
  infraReady: boolean,
  now: number,
): void {
  if (!command.reviewed || command.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
    throw new HttpError(428, 'Revisa y confirma el aviso vigente de recordatorios por correo.', 'EXTERNAL_REMINDER_REVIEW_REQUIRED');
  }
  if (!infraReady) {
    throw new HttpError(409, 'La infraestructura de correo externo aún no está habilitada.', 'EXTERNAL_REMINDER_INFRA_OFF');
  }
  if (!policy.ok) throw policy.error;
  if (!isPolicyEligibleForExternalEmail(policy)) {
    throw new HttpError(409, 'Los recordatorios por correo solo están disponibles para negocios generales sin menores representados.', 'EXTERNAL_REMINDER_POLICY_INELIGIBLE');
  }
  if (!isBusinessConfigured(business)) {
    throw new HttpError(409, 'Completa la configuración y el enlace del negocio antes de habilitar estos recordatorios.', 'EXTERNAL_REMINDER_BUSINESS_UNCONFIGURED');
  }
  if (!ownerAccount.ok) throw ownerAccount.error;
  if (!ownerAccount.active) {
    throw new HttpError(428, 'Revisa y acepta los permisos de tu cuenta antes de continuar.', 'CONSENT_REQUIRED');
  }
  if (!isSubscriptionAllowed(business, now)) {
    throw new HttpError(402, 'Activa un plan o prueba vigente para ofrecer recordatorios por correo.', 'PAYMENT_REQUIRED');
  }
}

function assertClientCanEnable(
  business: Business,
  settings: ExternalReminderSettingsRecord | null,
  command: ExternalReminderPreferenceCommand,
  policy: PolicyReadResult,
  ownerAccount: { ok: true; active: boolean } | { ok: false; error: HttpError },
  clientAnchors: AnchorReadResult,
  observedAuth: ObservedAuthIdentity,
  subkey: Buffer | null,
  infraReady: boolean,
): asserts clientAnchors is { ok: true; active: true; anchors: ExternalReminderAnchors } {
  if (!command.reviewed || command.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
    throw new HttpError(428, 'Revisa y confirma el aviso vigente del correo de servicio.', 'EXTERNAL_REMINDER_REVIEW_REQUIRED');
  }
  if (!infraReady) {
    throw new HttpError(409, 'La infraestructura de correo externo aún no está habilitada.', 'EXTERNAL_REMINDER_INFRA_OFF');
  }
  if (!observedAuth.emailVerified || !observedAuth.canonicalEmail) {
    throw new HttpError(428, 'Verifica tu correo electrónico en tu cuenta antes de activar estos avisos.', 'EXTERNAL_REMINDER_EMAIL_UNVERIFIED');
  }
  if (!observedAuth.tokenEmailMatches) {
    throw new HttpError(401, 'Tu sesión de correo verificada cambió. Vuelve a iniciar sesión.', 'EXTERNAL_REMINDER_TOKEN_EMAIL_MISMATCH');
  }
  if (subkey === null) throw unavailable();
  if (!policy.ok) throw policy.error;
  if (!isPolicyEligibleForExternalEmail(policy)) {
    throw new HttpError(409, 'Los recordatorios por correo solo están disponibles para negocios generales sin menores representados.', 'EXTERNAL_REMINDER_POLICY_INELIGIBLE');
  }
  if (!isBusinessConfigured(business)) {
    throw new HttpError(409, 'El negocio aún no completa su configuración pública.', 'EXTERNAL_REMINDER_BUSINESS_UNCONFIGURED');
  }
  if (!ownerAccount.ok) throw ownerAccount.error;
  if (
    !settings?.enabled
    || settings.ownerUid !== business.ownerUid
    || settings.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION
    || !ownerAccount.active
  ) {
    throw new HttpError(409, 'Este negocio no tiene habilitados los recordatorios por correo.', 'EXTERNAL_REMINDER_OFFER_DISABLED');
  }
  if (!clientAnchors.ok) throw clientAnchors.error;
  if (!clientAnchors.active || !clientAnchors.anchors) {
    throw new HttpError(428, 'Revisa y acepta los permisos de cuenta y negocio antes de activar el correo.', 'CONSENT_REQUIRED');
  }
}

export async function readOwnerExternalReminderSettings(
  actor: DecodedIdToken,
  businessId: string,
  requestId?: string,
  db: Database = getAdminDb(),
): Promise<ExternalReminderSaveResult<ExternalReminderSettingsView>> {
  validateScopeIds(businessId, requestId);
  const infraReady = readExternalEmailInfraReady();
  const now = Date.now();
  const observed = await observeCurrentAuthIdentity(actor, now);

  return db.runTransaction(async tx => {
    const businessRef = db.collection('businesses').doc(businessId);
    const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
    const receiptRef = requestId
      ? db.collection('externalReminderControl').doc(externalReminderCommandReceiptDocId('settings', businessId, observed.uid, requestId))
      : null;

    const [businessDoc, settingsDoc, receiptDoc, policy] = await Promise.all([
      tx.get(businessRef),
      tx.get(settingsRef),
      receiptRef ? tx.get(receiptRef) : Promise.resolve(null),
      readPolicySafe(businessId, db, tx),
    ]);

    if (!businessDoc.exists) throw new HttpError(404, 'El negocio no existe.');
    const business = { ...businessDoc.data(), id: businessId } as Business;
    assertOwner(business, observed.uid);

    const record = parseSettingsRecord(settingsDoc.data(), businessId);
    const applied = receiptDoc ? parseReceiptRecord(receiptDoc.data(), 'settings', businessId, observed.uid, requestId!) : null;
    if (applied && applied.revision > (record?.revision ?? 0)) throw unavailable();
    if (!policy.ok && !record?.enabled) throw policy.error;
    const ownerAccount = await readOwnerAccountActiveSafe(business.ownerUid, db, tx);

    return {
      applied,
      current: buildSettingsView(business, record, policy, ownerAccount, infraReady, now),
      replayed: false,
    };
  });
}

export async function saveOwnerExternalReminderSettings(
  actor: DecodedIdToken,
  businessId: string,
  supplied: ExternalReminderSettingsCommand,
  db: Database = getAdminDb(),
): Promise<ExternalReminderSaveResult<ExternalReminderSettingsView>> {
  validateScopeIds(businessId);
  const infraReady = readExternalEmailInfraReady();
  const firstNow = Date.now();
  const firstAuth = await observeCurrentAuthIdentity(actor, firstNow);
  const command = externalReminderSettingsCommandSchema.parse(supplied);
  const fingerprint = commandFingerprint('settings', command);
  const secondNow = Date.now();
  const secondAuth = await observeCurrentAuthIdentity(actor, secondNow);
  assertRepeatedAuthIdentity(firstAuth, secondAuth);

  return db.runTransaction(async tx => {
    const businessRef = db.collection('businesses').doc(businessId);
    const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
    const receiptId = externalReminderCommandReceiptDocId('settings', businessId, secondAuth.uid, command.requestId);
    const receiptRef = db.collection('externalReminderControl').doc(receiptId);

    const [businessDoc, settingsDoc, receiptDoc, policy] = await Promise.all([
      tx.get(businessRef),
      tx.get(settingsRef),
      tx.get(receiptRef),
      readPolicySafe(businessId, db, tx),
    ]);

    if (!businessDoc.exists) throw new HttpError(404, 'El negocio no existe.');
    const business = { ...businessDoc.data(), id: businessId } as Business;
    assertOwner(business, secondAuth.uid);

    const existingRecord = parseSettingsRecord(settingsDoc.data(), businessId);
    const existingApplied = parseReceiptRecord(receiptDoc.data(), 'settings', businessId, secondAuth.uid, command.requestId);
    const ownerAccount = await readOwnerAccountActiveSafe(business.ownerUid, db, tx);
    const txNow = Date.now();

    if (existingApplied) {
      if (existingApplied.commandFingerprint !== fingerprint) {
        throw new HttpError(409, 'Este identificador ya se usó para otra operación de recordatorios.', 'EXTERNAL_REMINDER_REQUEST_REUSED');
      }
      return {
        applied: existingApplied,
        current: buildSettingsView(business, existingRecord, policy, ownerAccount, infraReady, txNow),
        replayed: true,
      };
    }

    const currentRevision = existingRecord?.revision ?? 0;
    if (currentRevision !== command.expectedRevision || currentRevision >= Number.MAX_SAFE_INTEGER - 1) throw stale();
    if (command.enabled) {
      assertOwnerCanEnable(business, command, policy, ownerAccount, infraReady, txNow);
    }

    const nextRevision = currentRevision + 1;
    const nextRecord: ExternalReminderSettingsRecord = {
      version: 1,
      businessId,
      revision: nextRevision,
      enabled: command.enabled,
      updatedAt: txNow,
      ownerUid: business.ownerUid,
      noticeVersion: command.enabled ? EXTERNAL_REMINDER_NOTICE_VERSION : null,
    };
    const applied: ExternalReminderApplied = {
      requestId: command.requestId,
      revision: nextRevision,
      commandFingerprint: fingerprint,
    };

    tx.set(settingsRef, nextRecord);
    tx.create(receiptRef, {
      version: 1,
      kind: 'command_receipt',
      purpose: 'settings',
      businessId,
      actorUid: secondAuth.uid,
      requestId: command.requestId,
      commandFingerprint: fingerprint,
      applied,
      createdAt: txNow,
    });

    return {
      applied,
      current: buildSettingsView(business, nextRecord, policy, ownerAccount, infraReady, txNow),
      replayed: false,
    };
  });
}

export async function readExternalReminderPreference(
  actor: DecodedIdToken,
  businessId: string,
  requestId?: string,
  db: Database = getAdminDb(),
): Promise<ExternalReminderSaveResult<ExternalReminderPreferenceView>> {
  validateScopeIds(businessId, requestId);
  const infraReady = readExternalEmailInfraReady();
  const subkey = deriveContactSubkey();
  const observed = await observeCurrentAuthIdentity(actor, Date.now());

  return db.runTransaction(async tx => {
    const businessRef = db.collection('businesses').doc(businessId);
    const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
    const preferenceRef = businessRef.collection('externalReminderPreferences').doc(externalReminderPreferenceDocId(businessId, observed.uid));
    const receiptRef = requestId
      ? db.collection('externalReminderControl').doc(externalReminderCommandReceiptDocId('preference', businessId, observed.uid, requestId))
      : null;

    const [businessDoc, settingsDoc, preferenceDoc, receiptDoc, policy] = await Promise.all([
      tx.get(businessRef),
      tx.get(settingsRef),
      tx.get(preferenceRef),
      receiptRef ? tx.get(receiptRef) : Promise.resolve(null),
      readPolicySafe(businessId, db, tx),
    ]);

    if (!businessDoc.exists) throw new HttpError(404, 'El negocio no existe.');
    const business = { ...businessDoc.data(), id: businessId } as Business;

    const settings = parseSettingsRecord(settingsDoc.data(), businessId);
    const record = parsePreferenceRecord(preferenceDoc.data(), businessId, observed.uid);
    const applied = receiptDoc ? parseReceiptRecord(receiptDoc.data(), 'preference', businessId, observed.uid, requestId!) : null;
    if (applied && applied.revision > (record?.revision ?? 0)) throw unavailable();
    if (!policy.ok && !record?.enabled) throw policy.error;
    const [ownerAccount, clientAnchors] = await Promise.all([
      readOwnerAccountActiveSafe(business.ownerUid, db, tx),
      readClientAnchorsSafe(observed.uid, business, db, tx),
    ]);

    return {
      applied,
      current: buildPreferenceView(business, settings, record, policy, ownerAccount, clientAnchors, observed, subkey, infraReady),
      replayed: false,
    };
  });
}

export async function saveExternalReminderPreference(
  actor: DecodedIdToken,
  businessId: string,
  supplied: ExternalReminderPreferenceCommand,
  db: Database = getAdminDb(),
): Promise<ExternalReminderSaveResult<ExternalReminderPreferenceView>> {
  validateScopeIds(businessId);
  const infraReady = readExternalEmailInfraReady();
  const subkey = deriveContactSubkey();
  const firstAuth = await observeCurrentAuthIdentity(actor, Date.now());
  const command = externalReminderPreferenceCommandSchema.parse(supplied);
  const fingerprint = commandFingerprint('preference', command);
  const emailFingerprint = command.enabled && firstAuth.canonicalEmail && subkey
    ? computeEmailFingerprint(firstAuth.canonicalEmail, subkey)
    : null;
  const secondAuth = await observeCurrentAuthIdentity(actor, Date.now());
  assertRepeatedAuthIdentity(firstAuth, secondAuth);

  return db.runTransaction(async tx => {
    const businessRef = db.collection('businesses').doc(businessId);
    const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
    const preferenceRef = businessRef.collection('externalReminderPreferences').doc(externalReminderPreferenceDocId(businessId, secondAuth.uid));
    const receiptId = externalReminderCommandReceiptDocId('preference', businessId, secondAuth.uid, command.requestId);
    const receiptRef = db.collection('externalReminderControl').doc(receiptId);

    const [businessDoc, settingsDoc, preferenceDoc, receiptDoc, policy] = await Promise.all([
      tx.get(businessRef),
      tx.get(settingsRef),
      tx.get(preferenceRef),
      tx.get(receiptRef),
      readPolicySafe(businessId, db, tx),
    ]);

    if (!businessDoc.exists) throw new HttpError(404, 'El negocio no existe.');
    const business = { ...businessDoc.data(), id: businessId } as Business;

    const settings = parseSettingsRecord(settingsDoc.data(), businessId);
    const existingRecord = parsePreferenceRecord(preferenceDoc.data(), businessId, secondAuth.uid);
    const existingApplied = parseReceiptRecord(receiptDoc.data(), 'preference', businessId, secondAuth.uid, command.requestId);
    const [ownerAccount, clientAnchors] = await Promise.all([
      readOwnerAccountActiveSafe(business.ownerUid, db, tx),
      readClientAnchorsSafe(secondAuth.uid, business, db, tx),
    ]);

    if (existingApplied) {
      if (existingApplied.commandFingerprint !== fingerprint) {
        throw new HttpError(409, 'Este identificador ya se usó para otra decisión de recordatorios.', 'EXTERNAL_REMINDER_REQUEST_REUSED');
      }
      return {
        applied: existingApplied,
        current: buildPreferenceView(business, settings, existingRecord, policy, ownerAccount, clientAnchors, secondAuth, subkey, infraReady),
        replayed: true,
      };
    }

    const currentRevision = existingRecord?.revision ?? 0;
    if (currentRevision !== command.expectedRevision || currentRevision >= Number.MAX_SAFE_INTEGER - 1) throw stale();

    let nextAnchors: ExternalReminderAnchors | null = null;
    if (command.enabled) {
      assertClientCanEnable(business, settings, command, policy, ownerAccount, clientAnchors, secondAuth, subkey, infraReady);
      nextAnchors = clientAnchors.anchors;
    }

    const now = Date.now();
    const nextRevision = currentRevision + 1;
    const nextRecord: ExternalReminderPreferenceRecord = {
      version: 1,
      businessId,
      uid: secondAuth.uid,
      revision: nextRevision,
      enabled: command.enabled,
      channel: EXTERNAL_REMINDER_CHANNEL,
      purpose: EXTERNAL_REMINDER_PURPOSE,
      offsetMinutes: EXTERNAL_REMINDER_OFFSET_MINUTES,
      emailFingerprint: command.enabled ? emailFingerprint : null,
      authCutoff: command.enabled ? secondAuth.cutoff : null,
      anchors: command.enabled ? nextAnchors : null,
      noticeVersion: command.enabled ? EXTERNAL_REMINDER_NOTICE_VERSION : null,
      acceptedAt: command.enabled ? now : null,
      updatedAt: now,
    };
    const applied: ExternalReminderApplied = {
      requestId: command.requestId,
      revision: nextRevision,
      commandFingerprint: fingerprint,
    };

    const preparedJobs: { apply: () => void }[] = [];
    if (command.enabled && isExternalEmailPrepareEnabled()) {
      if (!policy.ok) throw policy.error;
      const upcoming = await tx.get(
        businessRef.collection('appointments')
          .where('client.uid', '==', secondAuth.uid)
          .where('status', '==', 'confirmed')
          .where('type', '==', 'appointment')
          .where('startAt', '>', now)
          .orderBy('startAt', 'asc')
          .limit(EXTERNAL_REMINDER_BACKFILL_MAX_APPOINTMENTS + 1),
      );
      if (upcoming.size > EXTERNAL_REMINDER_BACKFILL_MAX_APPOINTMENTS) {
        throw new HttpError(413, 'Tienes demasiadas citas futuras para preparar recordatorios de una vez.', 'EXTERNAL_REMINDER_BACKFILL_LIMIT');
      }
      const appointments = upcoming.docs.map(doc => {
        const appointment = doc.data() as Appointment;
        if (appointment.id !== doc.id || appointment.tenantId !== businessId) throw unavailable();
        return appointment;
      });
      preparedJobs.push(...await Promise.all(
        appointments.map(appointment => prepareExternalReminderJob(tx, db, {
          business,
          appointment,
          bookingPolicy: policy.value,
          preference: nextRecord,
          now,
        })),
      ));
    }

    tx.set(preferenceRef, nextRecord);
    tx.create(receiptRef, {
      version: 1,
      kind: 'command_receipt',
      purpose: 'preference',
      businessId,
      actorUid: secondAuth.uid,
      requestId: command.requestId,
      commandFingerprint: fingerprint,
      applied,
      createdAt: now,
    });
    for (const job of preparedJobs) job.apply();

    return {
      applied,
      current: buildPreferenceView(business, settings, nextRecord, policy, ownerAccount, clientAnchors, secondAuth, subkey, infraReady),
      replayed: false,
    };
  });
}
