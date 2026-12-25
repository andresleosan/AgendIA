import 'server-only';
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import type { Appointment, Business } from '@/types/firestore';
import type { Database, Transaction } from '@/lib/storage/types';
import { StorageError } from '@/lib/storage/database';
import { getAdminAuth, getAdminDb } from '@/lib/firebase/admin';
import { recoveryRestricted } from '../../../shared/recovery-admission';
import {
  EXTERNAL_REMINDER_NOTICE_VERSION,
  canonicalizeVerifiedEmail,
  externalReminderDailyBudgetSchema,
  externalReminderRunLeaseSchema,
  externalReminderUidSchema,
  type ExternalReminderJob,
  type ExternalReminderJobReason,
  type ExternalReminderPreferenceRecord,
  type ExternalReminderSettingsRecord,
} from '../../../shared/external-appointment-reminders';
import { readBookingDataPolicy } from './booking-data-policy';
import { readVerifiedConsentAnchor } from './consent';
import {
  cleanupExpiredExternalReminderData,
  externalReminderJobId,
  externalReminderOccurrenceForAppointment,
  finalizeAcceptedExternalReminderJob,
  parseExternalReminderJob,
} from './external-reminder-jobs';
import {
  computeEmailFingerprint,
  deriveContactSubkey,
  externalReminderPreferenceDocId,
  parseExternalReminderPreferenceRecord,
  parseSettingsRecord,
  readExternalEmailInfraReady,
} from './external-reminder-preferences';
import {
  buildFrozenExternalEmail,
  createResendExternalReminderProvider,
  decryptExternalReminderPayload,
  deriveExternalEmailPayloadKey,
  encryptExternalReminderPayload,
  hashFrozenExternalEmail,
  isExternalEmailSendEnabled,
  readExternalEmailFrom,
  readExternalEmailOrigin,
  readResendApiKey,
  type ExternalReminderProvider,
  type FrozenExternalEmail,
} from './external-reminder-provider';
import { HttpError } from './http';

export const EXTERNAL_REMINDER_RUN_LEASE_MS = 90_000;
export const EXTERNAL_REMINDER_JOB_LEASE_MS = 90_000;
export const EXTERNAL_REMINDER_TICK_DEADLINE_MS = 60_000;
export const EXTERNAL_REMINDER_TICK_MAX_JOBS = 5;
export const EXTERNAL_REMINDER_QUERY_CANDIDATES_LIMIT = 6;
export const EXTERNAL_REMINDER_MIN_SEND_SPACING_MS = 1_000;
export const EXTERNAL_REMINDER_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;
export const EXTERNAL_REMINDER_MAX_ATTEMPTS = 4;
export const EXTERNAL_REMINDER_DAILY_GLOBAL_BUDGET = 100;
export const EXTERNAL_REMINDER_DAILY_BUSINESS_BUDGET = 20;
export const EXTERNAL_REMINDER_RECONCILE_DELAYS_MS = [900_000, 86_400_000] as const;

const DISPATCH_LEASE_DOC_ID = 'dispatch';
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const unavailable = () => new HttpError(503, 'El despacho de recordatorios por correo no está disponible.', 'EXTERNAL_REMINDER_UNAVAILABLE');

export type ObservedDispatchEmailIdentity =
  | { ok: true; uid: string; cutoff: number | null; emailVerified: true; canonicalEmail: string }
  | { ok: false; reason: 'user_disabled' | 'auth_cutoff_changed' | 'email_changed' | 'auth_unavailable' };

export type CurrentEmailIdentityReader = {
  observe: (uid: string, now: number) => Promise<ObservedDispatchEmailIdentity>;
};

export type ExternalReminderTickSummary = {
  attempted: number;
  accepted: number;
  suppressed: number;
  unknown: number;
  reconciled: number;
  purged: number;
};

export function dailyBudgetDocId(dayUtc: string, scope: 'global' | 'business', businessId?: string): string {
  const key = scope === 'global' ? `${dayUtc}/global` : `${dayUtc}/${businessId ?? ''}`;
  return `budget_${createHash('sha256').update(key, 'utf8').digest('hex')}`;
}

export function createFirebaseEmailIdentityReader(): CurrentEmailIdentityReader {
  return {
    observe: async (uid: string, _now: number): Promise<ObservedDispatchEmailIdentity> => {
      const parsedUid = externalReminderUidSchema.safeParse(uid);
      if (!parsedUid.success) return { ok: false, reason: 'user_disabled' };
      let user;
      try {
        user = await getAdminAuth().getUser(parsedUid.data);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'auth/user-not-found') {
          return { ok: false, reason: 'user_disabled' };
        }
        return { ok: false, reason: 'auth_unavailable' };
      }
      if (!user || user.uid !== parsedUid.data || user.disabled !== false) {
        return { ok: false, reason: 'user_disabled' };
      }
      let cutoff: number | null = null;
      if (user.tokensValidAfterTime !== undefined) {
        const parsedCutoff = Date.parse(user.tokensValidAfterTime);
        if (!Number.isFinite(parsedCutoff) || parsedCutoff < 0) return { ok: false, reason: 'auth_cutoff_changed' };
        cutoff = Math.trunc(parsedCutoff);
      }
      const canonical = user.emailVerified === true ? canonicalizeVerifiedEmail(user.email) : null;
      if (!canonical) return { ok: false, reason: 'email_changed' };
      return { ok: true, uid: parsedUid.data, cutoff, emailVerified: true, canonicalEmail: canonical };
    },
  };
}

function isConflictError(error: unknown): boolean {
  return error instanceof StorageError && error.code === 'DATA_CONFLICT'
    || Boolean(error && typeof error === 'object' && 'code' in error && error.code === 10);
}

async function readPolicySafe(businessId: string, db: Database, tx: Transaction) {
  try {
    return { ok: true as const, value: await readBookingDataPolicy(businessId, db, tx) };
  } catch (error) {
    if (isConflictError(error)) throw error;
    return { ok: false as const };
  }
}

async function readAnchorsSafe(uid: string, ownerUid: string, business: Business, db: Database, tx: Transaction) {
  try {
    const [ownerAccount, clientAccount, clientBusiness] = await Promise.all([
      readVerifiedConsentAnchor(ownerUid, 'account', undefined, db, tx),
      readVerifiedConsentAnchor(uid, 'account', undefined, db, tx),
      readVerifiedConsentAnchor(uid, 'business_client', business, db, tx),
    ]);
    return { ok: true as const, ownerAccount, clientAccount, clientBusiness };
  } catch (error) {
    if (isConflictError(error)) throw error;
    return { ok: false as const };
  }
}

function sameAnchors(
  pref: ExternalReminderPreferenceRecord,
  clientAccount: { active: boolean; revision: number; fingerprint: string; receiptId: string | null },
  clientBusiness: { active: boolean; revision: number; fingerprint: string; receiptId: string | null },
): boolean {
  if (!pref.anchors || !clientAccount.active || !clientBusiness.active) return false;
  return (
    pref.anchors.account.revision === clientAccount.revision
    && pref.anchors.account.fingerprint === clientAccount.fingerprint
    && pref.anchors.account.receiptId === clientAccount.receiptId
    && pref.anchors.business.revision === clientBusiness.revision
    && pref.anchors.business.fingerprint === clientBusiness.fingerprint
    && pref.anchors.business.receiptId === clientBusiness.receiptId
  );
}

type AuthorityCheck = {
  sourceCurrent: boolean;
  authorityCurrent: boolean;
  verifiable: boolean;
  reason: ExternalReminderJobReason | null;
  business: Business | null;
  settings: ExternalReminderSettingsRecord | null;
  preference: ExternalReminderPreferenceRecord | null;
  policyRevision: number | null;
};

function evaluateJobAuthority(input: {
  job: ExternalReminderJob;
  business: Business | null;
  appointment: Appointment | null;
  settings: ExternalReminderSettingsRecord | null;
  preference: ExternalReminderPreferenceRecord | null;
  policy: Awaited<ReturnType<typeof readPolicySafe>>;
  anchors: Awaited<ReturnType<typeof readAnchorsSafe>>;
  authIdentity: ObservedDispatchEmailIdentity;
  contactSubkey: Buffer | null;
}): AuthorityCheck {
  const { job, business, appointment, settings, preference, policy, anchors, authIdentity, contactSubkey } = input;
  if (job.invalidatedAt !== null) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: job.reason ?? 'appointment_cancelled',
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }
  if (!business) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: 'appointment_missing',
      business: null,
      settings,
      preference,
      policyRevision: null,
    };
  }
  if (!appointment || appointment.id !== job.appointmentId || appointment.tenantId !== job.businessId) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: 'appointment_missing',
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }
  const occ = externalReminderOccurrenceForAppointment(appointment);
  if (occ.sourceRevision !== job.occurrence.sourceRevision || occ.sourceStartAt !== job.occurrence.sourceStartAt) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: 'appointment_rescheduled',
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }
  if (appointment.status !== 'confirmed') {
    const reason: ExternalReminderJobReason = appointment.status === 'completed'
      ? 'appointment_completed'
      : appointment.status === 'no_show'
        ? 'appointment_no_show'
        : 'appointment_cancelled';
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason,
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }
  if (appointment.client?.uid !== job.uid || business.sarinConfig?.onboardingCompleted !== true || !SLUG_PATTERN.test(business.slug)) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: 'policy_ineligible',
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }

  if (!policy.ok || !anchors.ok || !authIdentity.ok && authIdentity.reason === 'auth_unavailable') {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: false,
      reason: !policy.ok ? 'policy_unavailable' : !anchors.ok ? 'consent_changed' : 'auth_unavailable',
      business,
      settings,
      preference,
      policyRevision: policy.ok ? policy.value.capability.revision : null,
    };
  }

  const cap = policy.value.capability;
  if (policy.value.policy === null || !cap.configured || cap.admission !== 'active' || cap.dataMode !== 'general' || cap.representedMinorsEnabled) {
    return {
      sourceCurrent: false,
      authorityCurrent: false,
      verifiable: true,
      reason: 'policy_ineligible',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (!settings?.enabled || settings.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'owner_disabled',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (settings.ownerUid !== business.ownerUid) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'owner_changed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (!preference?.enabled || preference.noticeVersion !== EXTERNAL_REMINDER_NOTICE_VERSION) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'unsubscribed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (!anchors.ownerAccount.active || !sameAnchors(preference, anchors.clientAccount, anchors.clientBusiness)) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'consent_changed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (!authIdentity.ok) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: authIdentity.reason,
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (preference.authCutoff !== authIdentity.cutoff) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'auth_cutoff_changed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (!contactSubkey) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: false,
      reason: 'key_changed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }
  if (computeEmailFingerprint(authIdentity.canonicalEmail, contactSubkey) !== preference.emailFingerprint) {
    return {
      sourceCurrent: true,
      authorityCurrent: false,
      verifiable: true,
      reason: 'email_changed',
      business,
      settings,
      preference,
      policyRevision: cap.revision,
    };
  }

  return {
    sourceCurrent: true,
    authorityCurrent: true,
    verifiable: true,
    reason: null,
    business,
    settings,
    preference,
    policyRevision: cap.revision,
  };
}

function computeAuthorityFingerprint(input: {
  from: string;
  origin: string;
  slug: string;
  ownerUid: string;
  settingsRevision: number;
  preferenceRevision: number;
  policyRevision: number;
  emailFingerprint: string;
}): string {
  return createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex');
}

async function acquireRunLease(db: Database, runId: string, leaseToken: string, now: number): Promise<boolean> {
  return db.runTransaction(async tx => {
    const ref = db.collection('externalReminderControl').doc(DISPATCH_LEASE_DOC_ID);
    const snap = await tx.get(ref);
    if (snap.exists) {
      const parsed = externalReminderRunLeaseSchema.safeParse(snap.data());
      if (!parsed.success) throw unavailable();
      if (parsed.data.expiresAt > now) return false;
    }
    tx.set(ref, externalReminderRunLeaseSchema.parse({
      version: 1,
      kind: 'run_lease',
      runId,
      leaseToken,
      acquiredAt: now,
      expiresAt: now + EXTERNAL_REMINDER_RUN_LEASE_MS,
      updatedAt: now,
    }));
    return true;
  });
}

async function releaseRunLease(db: Database, leaseToken: string, now: number): Promise<void> {
  await db.runTransaction(async tx => {
    const ref = db.collection('externalReminderControl').doc(DISPATCH_LEASE_DOC_ID);
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const parsed = externalReminderRunLeaseSchema.safeParse(snap.data());
    if (!parsed.success || parsed.data.leaseToken !== leaseToken) return;
    tx.set(ref, {
      ...parsed.data,
      expiresAt: now,
      updatedAt: now,
    });
  }).catch(() => {});
}

async function assertRunLeaseOwned(tx: Transaction, db: Database, leaseToken: string, now: number): Promise<boolean> {
  const snap = await tx.get(db.collection('externalReminderControl').doc(DISPATCH_LEASE_DOC_ID));
  if (!snap.exists) return false;
  const parsed = externalReminderRunLeaseSchema.safeParse(snap.data());
  if (!parsed.success) throw unavailable();
  return parsed.data.leaseToken === leaseToken && parsed.data.expiresAt > now;
}

function closeJobWithoutSend(
  job: ExternalReminderJob,
  now: number,
  reason: ExternalReminderJobReason,
  forceUnknown = false,
): ExternalReminderJob {
  const isUnknown = forceUnknown || job.hadAmbiguousAttempt;
  return {
    ...job,
    state: isUnknown ? 'unknown' : 'suppressed',
    updatedAt: now,
    nextAttemptAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    encryptedPayload: null,
    payloadPurgeAt: null,
    reason,
    hadAmbiguousAttempt: isUnknown,
  };
}

async function reconcileAcceptedDeliveryStates(input: {
  db: Database;
  provider: ExternalReminderProvider;
  runLeaseToken: string;
  runStarted: number;
  clock: () => number;
}): Promise<number> {
  const { db, provider, runLeaseToken, runStarted, clock } = input;
  const now = clock();
  const candidates: ExternalReminderJob[] = [];
  for (const state of ['accepted', 'accepted_obsolete', 'accepted_unverified'] as const) {
    const snap = await db.collection('externalReminderJobs')
      .where('state', '==', state)
      .where('nextCheckAt', '<=', now)
      .orderBy('nextCheckAt', 'asc')
      .limit(EXTERNAL_REMINDER_TICK_MAX_JOBS)
      .get();
    for (const doc of snap.docs) {
      const job = parseExternalReminderJob(doc.data(), { jobId: doc.id });
      if (job.providerId && job.deliveryState === 'unverified' && job.checkAttempts < 2) {
        candidates.push(job);
      }
    }
  }
  candidates.sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0));

  let reconciled = 0;
  for (const candidate of candidates.slice(0, EXTERNAL_REMINDER_TICK_MAX_JOBS)) {
    const checkNow = clock();
    if (checkNow >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) break;
    const stillOwned = await db.runTransaction(tx => assertRunLeaseOwned(tx, db, runLeaseToken, checkNow));
    if (!stillOwned || !candidate.providerId) break;

    const event = await provider.readEvent(candidate.providerId);
    const finNow = clock();
    const jobId = externalReminderJobId(candidate.businessId, candidate.occurrence);

    const updated = await db.runTransaction(async tx => {
      const leaseOk = await assertRunLeaseOwned(tx, db, runLeaseToken, finNow);
      if (!leaseOk) return false;
      const jobRef = db.collection('externalReminderJobs').doc(jobId);
      const prefRef = db.collection('businesses').doc(candidate.businessId)
        .collection('externalReminderPreferences')
        .doc(externalReminderPreferenceDocId(candidate.businessId, candidate.uid));

      const [jobSnap, prefSnap] = await Promise.all([tx.get(jobRef), tx.get(prefRef)]);
      if (!jobSnap.exists) return false;
      const liveJob = parseExternalReminderJob(jobSnap.data(), { jobId });
      if (
        liveJob.deliveryState !== 'unverified'
        || liveJob.checkAttempts >= 2
        || (liveJob.state !== 'accepted' && liveJob.state !== 'accepted_obsolete' && liveJob.state !== 'accepted_unverified')
      ) {
        return false;
      }

      const nextCheckAttempts = liveJob.checkAttempts + 1;
      if (event.outcome === 'known') {
        const nextJob: ExternalReminderJob = {
          ...liveJob,
          checkAttempts: nextCheckAttempts,
          nextCheckAt: null,
          deliveryState: event.deliveryState,
          deliveryUpdatedAt: finNow,
          updatedAt: finNow,
        };
        tx.set(jobRef, nextJob);

        if (
          (event.deliveryState === 'bounced' || event.deliveryState === 'complained' || event.deliveryState === 'suppressed')
          && prefSnap.exists
        ) {
          const pref = parseExternalReminderPreferenceRecord(prefSnap.data(), liveJob.businessId, liveJob.uid);
          if (
            pref?.enabled
            && liveJob.emailFingerprint
            && pref.emailFingerprint === liveJob.emailFingerprint
            && pref.revision < Number.MAX_SAFE_INTEGER - 1
          ) {
            tx.set(prefRef, {
              ...pref,
              enabled: false,
              revision: pref.revision + 1,
              emailFingerprint: null,
              authCutoff: null,
              anchors: null,
              noticeVersion: null,
              acceptedAt: null,
              updatedAt: finNow,
            });
          }
        }
        return true;
      }

      const secondCheckAt = (liveJob.acceptedAt ?? liveJob.updatedAt) + EXTERNAL_REMINDER_RECONCILE_DELAYS_MS[1];
      tx.set(jobRef, {
        ...liveJob,
        checkAttempts: nextCheckAttempts,
        nextCheckAt: nextCheckAttempts < 2 ? secondCheckAt : null,
        updatedAt: finNow,
      });
      return false;
    });

    if (updated) reconciled++;
  }
  return reconciled;
}

export async function runExternalReminderTick(
  input: { runId: string; now: number },
  deps: {
    db?: Database;
    auth?: CurrentEmailIdentityReader;
    provider?: ExternalReminderProvider | null;
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<ExternalReminderTickSummary> {
  const env = deps.env ?? process.env;
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const summary: ExternalReminderTickSummary = {
    attempted: 0,
    accepted: 0,
    suppressed: 0,
    unknown: 0,
    reconciled: 0,
    purged: 0,
  };

  if (env.SARIN_MAINTENANCE === 'true' || recoveryRestricted(env)) {
    return summary;
  }

  const sendEnabled = isExternalEmailSendEnabled(env);
  let provider: ExternalReminderProvider | null = deps.provider ?? null;
  let from = '';
  let origin = '';
  let payloadKey: Buffer | null = null;
  let contactSubkey: Buffer | null = null;

  if (sendEnabled) {
    const rawInfra = env.SARIN_EXTERNAL_EMAIL_INFRA_READY;
    if (rawInfra !== undefined && rawInfra !== '' && rawInfra !== 'true' && rawInfra !== 'false') {
      throw new HttpError(503, 'La configuración de recordatorios por correo no es válida.', 'EXTERNAL_REMINDER_CONFIG_INVALID');
    }
    const infraReady = deps.env
      ? rawInfra === 'true'
      : readExternalEmailInfraReady();
    if (!infraReady) throw unavailable();
    from = readExternalEmailFrom(env);
    origin = readExternalEmailOrigin(env);
    payloadKey = deriveExternalEmailPayloadKey(env);
    contactSubkey = deps.env
      ? (() => {
        const encoded = env.SARIN_EXTERNAL_EMAIL_CONTENT_KEY!;
        const master = Buffer.from(encoded, 'base64');
        return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from('external-email-contact-v1', 'utf8'), 32));
      })()
      : deriveContactSubkey();
    if (!contactSubkey) throw unavailable();
    if (!provider) {
      provider = createResendExternalReminderProvider({ fetch, apiKey: readResendApiKey(env) });
    }
  } else if (!provider && env.SARIN_RESEND_API_KEY) {
    try {
      provider = createResendExternalReminderProvider({ fetch, apiKey: readResendApiKey(env) });
    } catch {
      provider = null;
    }
  }

  const db = deps.db ?? getAdminDb();
  const auth = deps.auth ?? createFirebaseEmailIdentityReader();
  const runStarted = input.now;
  const runLeaseToken = `run_${randomUUID()}`;

  const acquired = await acquireRunLease(db, input.runId, runLeaseToken, runStarted);
  if (!acquired) return summary;

  try {
    const cleanupResult = await cleanupExpiredExternalReminderData(db, clock());
    summary.purged = cleanupResult.payloadsPurged + cleanupResult.tombstonesPurged + cleanupResult.budgetsPurged;

    if (provider) {
      summary.reconciled = await reconcileAcceptedDeliveryStates({
        db,
        provider,
        runLeaseToken,
        runStarted,
        clock,
      });
    }

    if (!sendEnabled || !provider || !payloadKey) {
      return summary;
    }

    const queryNow = clock();
    const [pendingSnap, retrySnap, expiredSendingSnap] = await Promise.all([
      db.collection('externalReminderJobs')
        .where('state', '==', 'pending')
        .where('nextAttemptAt', '<=', queryNow)
        .orderBy('nextAttemptAt', 'asc')
        .limit(EXTERNAL_REMINDER_QUERY_CANDIDATES_LIMIT)
        .get(),
      db.collection('externalReminderJobs')
        .where('state', '==', 'retry_wait')
        .where('nextAttemptAt', '<=', queryNow)
        .orderBy('nextAttemptAt', 'asc')
        .limit(EXTERNAL_REMINDER_QUERY_CANDIDATES_LIMIT)
        .get(),
      db.collection('externalReminderJobs')
        .where('state', '==', 'sending')
        .where('leaseExpiresAt', '<=', queryNow)
        .orderBy('leaseExpiresAt', 'asc')
        .limit(EXTERNAL_REMINDER_QUERY_CANDIDATES_LIMIT)
        .get(),
    ]);

    // Validate every candidate before any claim or network call; corrupt records fail closed.
    const deduped = new Map<string, ExternalReminderJob>();
    for (const snap of [pendingSnap, retrySnap, expiredSendingSnap]) {
      for (const doc of snap.docs) {
        if (deduped.has(doc.id)) continue;
        deduped.set(doc.id, parseExternalReminderJob(doc.data(), { jobId: doc.id }));
      }
    }
    const ordered = [...deduped.entries()]
      .sort(([idA, a], [idB, b]) => (a.dueAt - b.dueAt) || (idA < idB ? -1 : idA > idB ? 1 : 0))
      .slice(0, EXTERNAL_REMINDER_TICK_MAX_JOBS);

    let lastPostAt: number | null = null;
    let haltDispatch = false;

    for (const [jobId, candidate] of ordered) {
      if (haltDispatch) break;
      if (clock() >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) break;

      const preAuth = await auth.observe(candidate.uid, clock());
      const claimLeaseToken = `job_${randomUUID()}`;

      type ClaimOutcome =
        | { kind: 'skip' }
        | { kind: 'closed'; finalState: 'suppressed' | 'unknown' }
        | { kind: 'claimed'; payload: FrozenExternalEmail; authorityFingerprint: string };

      const claimOutcome = await db.runTransaction<ClaimOutcome>(async tx => {
        const txNow = clock();
        if (txNow >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) return { kind: 'skip' };
        if (!await assertRunLeaseOwned(tx, db, runLeaseToken, txNow)) return { kind: 'skip' };

        const jobRef = db.collection('externalReminderJobs').doc(jobId);
        const businessRef = db.collection('businesses').doc(candidate.businessId);
        const appointmentRef = businessRef.collection('appointments').doc(candidate.appointmentId);
        const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
        const prefRef = businessRef.collection('externalReminderPreferences').doc(externalReminderPreferenceDocId(candidate.businessId, candidate.uid));
        const dayUtc = new Date(txNow).toISOString().slice(0, 10);
        const globalBudgetRef = db.collection('externalReminderControl').doc(dailyBudgetDocId(dayUtc, 'global'));
        const bizBudgetRef = db.collection('externalReminderControl').doc(dailyBudgetDocId(dayUtc, 'business', candidate.businessId));

        const [jobSnap, businessSnap, apptSnap, settingsSnap, prefSnap, policy, globalBudgetSnap, bizBudgetSnap] = await Promise.all([
          tx.get(jobRef),
          tx.get(businessRef),
          tx.get(appointmentRef),
          tx.get(settingsRef),
          tx.get(prefRef),
          readPolicySafe(candidate.businessId, db, tx),
          tx.get(globalBudgetRef),
          tx.get(bizBudgetRef),
        ]);

        if (!jobSnap.exists) return { kind: 'skip' };
        const liveJob = parseExternalReminderJob(jobSnap.data(), { jobId });
        if (
          liveJob.state !== 'pending'
          && liveJob.state !== 'retry_wait'
          && !(liveJob.state === 'sending' && liveJob.leaseExpiresAt !== null && liveJob.leaseExpiresAt <= txNow)
        ) {
          return { kind: 'skip' };
        }

        const business = businessSnap.exists ? ({ ...businessSnap.data(), id: candidate.businessId } as Business) : null;
        const appointment = apptSnap.exists ? (apptSnap.data() as Appointment) : null;
        const settings = parseSettingsRecord(settingsSnap.data(), candidate.businessId);
        const preference = parseExternalReminderPreferenceRecord(prefSnap.data(), candidate.businessId, candidate.uid);
        const anchors = business ? await readAnchorsSafe(candidate.uid, business.ownerUid, business, db, tx) : { ok: false as const };

        const recoveringSending = liveJob.state === 'sending';
        const hadAmbiguous = liveJob.hadAmbiguousAttempt || recoveringSending;
        const jobWithAmbiguity: ExternalReminderJob = { ...liveJob, hadAmbiguousAttempt: hadAmbiguous };

        if (txNow >= liveJob.expiresAt) {
          const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'window_expired', hadAmbiguous);
          tx.set(jobRef, closed);
          return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
        }
        if (liveJob.attempts >= EXTERNAL_REMINDER_MAX_ATTEMPTS) {
          const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, hadAmbiguous ? 'provider_ambiguous' : 'window_expired', hadAmbiguous);
          tx.set(jobRef, closed);
          return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
        }

        const authority = evaluateJobAuthority({
          job: jobWithAmbiguity,
          business,
          appointment,
          settings,
          preference,
          policy,
          anchors,
          authIdentity: preAuth,
          contactSubkey,
        });

        if (!authority.sourceCurrent || !authority.authorityCurrent || !authority.verifiable || !preAuth.ok || !business || !settings || !preference || authority.policyRevision === null) {
          const reason = authority.reason ?? 'policy_unavailable';
          const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, reason, hadAmbiguous);
          tx.set(jobRef, closed);
          return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
        }

        const nextAuthorityFingerprint = computeAuthorityFingerprint({
          from,
          origin,
          slug: business.slug,
          ownerUid: business.ownerUid,
          settingsRevision: settings.revision,
          preferenceRevision: preference.revision,
          policyRevision: authority.policyRevision,
          emailFingerprint: preference.emailFingerprint!,
        });

        let frozenPayload: FrozenExternalEmail;
        let encryptedPayload = liveJob.encryptedPayload;
        let payloadHash = liveJob.payloadHash;
        let payloadPurgeAt = liveJob.payloadPurgeAt ?? liveJob.expiresAt;

        if (encryptedPayload !== null) {
          if (liveJob.authorityFingerprint !== nextAuthorityFingerprint) {
            const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'key_changed', hadAmbiguous);
            tx.set(jobRef, closed);
            return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
          }
          try {
            frozenPayload = decryptExternalReminderPayload(encryptedPayload, `externalReminderJobs/${jobId}`, payloadKey);
          } catch {
            const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'key_changed', hadAmbiguous);
            tx.set(jobRef, closed);
            return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
          }
          if (hashFrozenExternalEmail(frozenPayload) !== payloadHash) {
            const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'key_changed', hadAmbiguous);
            tx.set(jobRef, closed);
            return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
          }
        } else {
          if (liveJob.attempts >= EXTERNAL_REMINDER_MAX_ATTEMPTS) {
            const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'window_expired', hadAmbiguous);
            tx.set(jobRef, closed);
            return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
          }
          frozenPayload = buildFrozenExternalEmail({
            from,
            to: preAuth.canonicalEmail,
            origin,
            businessSlug: business.slug,
          });
          payloadHash = hashFrozenExternalEmail(frozenPayload);
          encryptedPayload = encryptExternalReminderPayload(frozenPayload, `externalReminderJobs/${jobId}`, payloadKey);
          payloadPurgeAt = liveJob.expiresAt;
        }

        // Reserve daily UTC budgets once per logical job (never on retry or crashed-sending recovery)
        const needsBudgetReservation = liveJob.firstAttemptAt === null;
        let nextGlobalCount = 0;
        let nextBizCount = 0;
        if (needsBudgetReservation) {
          if (globalBudgetSnap.exists) {
            const parsedGlobal = externalReminderDailyBudgetSchema.safeParse(globalBudgetSnap.data());
            if (!parsedGlobal.success) throw unavailable();
            nextGlobalCount = parsedGlobal.data.count;
          }
          if (bizBudgetSnap.exists) {
            const parsedBiz = externalReminderDailyBudgetSchema.safeParse(bizBudgetSnap.data());
            if (!parsedBiz.success) throw unavailable();
            nextBizCount = parsedBiz.data.count;
          }
          if (nextGlobalCount >= EXTERNAL_REMINDER_DAILY_GLOBAL_BUDGET || nextBizCount >= EXTERNAL_REMINDER_DAILY_BUSINESS_BUDGET) {
            const closed = closeJobWithoutSend(jobWithAmbiguity, txNow, 'budget_exceeded', hadAmbiguous);
            tx.set(jobRef, closed);
            return { kind: 'closed', finalState: closed.state === 'unknown' ? 'unknown' : 'suppressed' };
          }
        }

        if (clock() >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) {
          return { kind: 'skip' };
        }

        if (needsBudgetReservation) {
          tx.set(globalBudgetRef, externalReminderDailyBudgetSchema.parse({
            version: 1,
            kind: 'daily_budget',
            dayUtc,
            scope: 'global',
            businessId: null,
            count: nextGlobalCount + 1,
            limit: EXTERNAL_REMINDER_DAILY_GLOBAL_BUDGET,
            updatedAt: txNow,
          }));
          tx.set(bizBudgetRef, externalReminderDailyBudgetSchema.parse({
            version: 1,
            kind: 'daily_budget',
            dayUtc,
            scope: 'business',
            businessId: candidate.businessId,
            count: nextBizCount + 1,
            limit: EXTERNAL_REMINDER_DAILY_BUSINESS_BUDGET,
            updatedAt: txNow,
          }));
        }

        tx.set(jobRef, {
          ...jobWithAmbiguity,
          state: 'sending',
          updatedAt: txNow,
          nextAttemptAt: null,
          leaseToken: claimLeaseToken,
          leaseExpiresAt: txNow + EXTERNAL_REMINDER_JOB_LEASE_MS,
          firstAttemptAt: liveJob.firstAttemptAt ?? txNow,
          emailFingerprint: preference.emailFingerprint,
          authorityFingerprint: nextAuthorityFingerprint,
          encryptedPayload,
          payloadHash,
          payloadPurgeAt,
          attempts: liveJob.attempts + 1,
        });

        return {
          kind: 'claimed',
          payload: frozenPayload,
          authorityFingerprint: nextAuthorityFingerprint,
        };
      });

      if (claimOutcome.kind === 'skip') continue;
      if (claimOutcome.kind === 'closed') {
        if (claimOutcome.finalState === 'unknown') summary.unknown++;
        else summary.suppressed++;
        continue;
      }

      if (lastPostAt !== null) {
        const elapsed = clock() - lastPostAt;
        if (elapsed < EXTERNAL_REMINDER_MIN_SEND_SPACING_MS) {
          await sleep(EXTERNAL_REMINDER_MIN_SEND_SPACING_MS - elapsed);
        }
      }

      if (clock() >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) {
        break;
      }

      // Re-observe Auth and re-check read-only state immediately before HTTP POST
      const preIoAuth = await auth.observe(candidate.uid, clock());
      const preIoAllowed = await db.runTransaction(async tx => {
        const txNow = clock();
        if (txNow >= runStarted + EXTERNAL_REMINDER_TICK_DEADLINE_MS) return false;
        if (!await assertRunLeaseOwned(tx, db, runLeaseToken, txNow)) return false;

        const jobRef = db.collection('externalReminderJobs').doc(jobId);
        const businessRef = db.collection('businesses').doc(candidate.businessId);
        const appointmentRef = businessRef.collection('appointments').doc(candidate.appointmentId);
        const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
        const prefRef = businessRef.collection('externalReminderPreferences').doc(externalReminderPreferenceDocId(candidate.businessId, candidate.uid));

        const [jobSnap, businessSnap, apptSnap, settingsSnap, prefSnap, policy] = await Promise.all([
          tx.get(jobRef),
          tx.get(businessRef),
          tx.get(appointmentRef),
          tx.get(settingsRef),
          tx.get(prefRef),
          readPolicySafe(candidate.businessId, db, tx),
        ]);
        if (!jobSnap.exists) return false;
        const liveJob = parseExternalReminderJob(jobSnap.data(), { jobId });
        if (liveJob.state !== 'sending' || liveJob.leaseToken !== claimLeaseToken || txNow >= liveJob.expiresAt) return false;

        const business = businessSnap.exists ? ({ ...businessSnap.data(), id: candidate.businessId } as Business) : null;
        const appointment = apptSnap.exists ? (apptSnap.data() as Appointment) : null;
        const settings = parseSettingsRecord(settingsSnap.data(), candidate.businessId);
        const preference = parseExternalReminderPreferenceRecord(prefSnap.data(), candidate.businessId, candidate.uid);
        const anchors = business ? await readAnchorsSafe(candidate.uid, business.ownerUid, business, db, tx) : { ok: false as const };

        const check = evaluateJobAuthority({
          job: liveJob,
          business,
          appointment,
          settings,
          preference,
          policy,
          anchors,
          authIdentity: preIoAuth,
          contactSubkey,
        });
        if (!check.sourceCurrent || !check.authorityCurrent || !check.verifiable || !business || !settings || !preference || check.policyRevision === null) {
          const closed = closeJobWithoutSend(liveJob, txNow, check.reason ?? 'policy_unavailable', liveJob.hadAmbiguousAttempt);
          tx.set(jobRef, closed);
          return false;
        }
        const currentFp = computeAuthorityFingerprint({
          from,
          origin,
          slug: business.slug,
          ownerUid: business.ownerUid,
          settingsRevision: settings.revision,
          preferenceRevision: preference.revision,
          policyRevision: check.policyRevision,
          emailFingerprint: preference.emailFingerprint!,
        });
        if (currentFp !== claimOutcome.authorityFingerprint) {
          const closed = closeJobWithoutSend(liveJob, txNow, 'key_changed', liveJob.hadAmbiguousAttempt);
          tx.set(jobRef, closed);
          return false;
        }
        return true;
      });

      if (!preIoAllowed) continue;

      lastPostAt = clock();
      summary.attempted++;
      const sendResult = await provider.send(claimOutcome.payload, `sarin-email/${jobId}`);
      const postAuth = sendResult.outcome === 'accepted'
        ? await auth.observe(candidate.uid, clock())
        : preIoAuth;

      const finResult = await db.runTransaction<'accepted' | 'unknown' | 'suppressed' | 'retry_wait' | 'failed' | 'skip'>(async tx => {
        const finNow = clock();
        const jobRef = db.collection('externalReminderJobs').doc(jobId);
        const businessRef = db.collection('businesses').doc(candidate.businessId);
        const appointmentRef = businessRef.collection('appointments').doc(candidate.appointmentId);
        const settingsRef = businessRef.collection('externalReminderSettings').doc('current');
        const prefRef = businessRef.collection('externalReminderPreferences').doc(externalReminderPreferenceDocId(candidate.businessId, candidate.uid));

        const [jobSnap, businessSnap, apptSnap, settingsSnap, prefSnap, policy] = await Promise.all([
          tx.get(jobRef),
          tx.get(businessRef),
          tx.get(appointmentRef),
          tx.get(settingsRef),
          tx.get(prefRef),
          readPolicySafe(candidate.businessId, db, tx),
        ]);
        if (!jobSnap.exists) return 'skip';
        const liveJob = parseExternalReminderJob(jobSnap.data(), { jobId });
        if (liveJob.state !== 'sending' || liveJob.leaseToken !== claimLeaseToken) {
          return 'skip';
        }

        const business = businessSnap.exists ? ({ ...businessSnap.data(), id: candidate.businessId } as Business) : null;
        const appointment = apptSnap.exists ? (apptSnap.data() as Appointment) : null;
        const settings = parseSettingsRecord(settingsSnap.data(), candidate.businessId);
        const preference = parseExternalReminderPreferenceRecord(prefSnap.data(), candidate.businessId, candidate.uid);
        const anchors = business ? await readAnchorsSafe(candidate.uid, business.ownerUid, business, db, tx) : { ok: false as const };

        const check = evaluateJobAuthority({
          job: liveJob,
          business,
          appointment,
          settings,
          preference,
          policy,
          anchors,
          authIdentity: postAuth,
          contactSubkey,
        });

        if (sendResult.outcome === 'accepted') {
          const finalized = finalizeAcceptedExternalReminderJob(liveJob, sendResult.providerId, finNow, {
            sourceCurrent: check.sourceCurrent,
            authorityCurrent: check.authorityCurrent,
            verifiable: check.verifiable,
          });
          tx.set(jobRef, finalized);
          return 'accepted';
        }

        const nextAmbiguous = liveJob.hadAmbiguousAttempt || sendResult.mayHaveAccepted;

        if (sendResult.outcome === 'configuration_error') {
          haltDispatch = true;
          tx.set(jobRef, {
            ...liveJob,
            state: nextAmbiguous ? 'unknown' : 'failed',
            updatedAt: finNow,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            encryptedPayload: null,
            payloadPurgeAt: null,
            reason: 'provider_config_error',
            hadAmbiguousAttempt: nextAmbiguous,
          });
          return nextAmbiguous ? 'unknown' : 'failed';
        }

        if (sendResult.outcome === 'terminal') {
          tx.set(jobRef, {
            ...liveJob,
            state: nextAmbiguous ? 'unknown' : 'failed',
            updatedAt: finNow,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            encryptedPayload: null,
            payloadPurgeAt: null,
            reason: sendResult.code === 'PROVIDER_PAYLOAD_CONFLICT_409' ? 'provider_conflict' : 'provider_rejected',
            hadAmbiguousAttempt: nextAmbiguous,
          });
          return nextAmbiguous ? 'unknown' : 'failed';
        }

        // Retryable failure
        const jobWithAmbiguity: ExternalReminderJob = {
          ...liveJob,
          hadAmbiguousAttempt: nextAmbiguous,
        };
        if (liveJob.invalidatedAt !== null || !check.sourceCurrent || !check.authorityCurrent || !check.verifiable) {
          const closed = closeJobWithoutSend(jobWithAmbiguity, finNow, check.reason ?? 'appointment_cancelled', nextAmbiguous);
          tx.set(jobRef, closed);
          return closed.state === 'unknown' ? 'unknown' : 'suppressed';
        }
        if (liveJob.attempts >= EXTERNAL_REMINDER_MAX_ATTEMPTS) {
          tx.set(jobRef, {
            ...jobWithAmbiguity,
            state: nextAmbiguous ? 'unknown' : 'failed',
            updatedAt: finNow,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            encryptedPayload: null,
            payloadPurgeAt: null,
            reason: 'provider_ambiguous',
          });
          return nextAmbiguous ? 'unknown' : 'failed';
        }

        const backoff = EXTERNAL_REMINDER_RETRY_DELAYS_MS[Math.max(0, liveJob.attempts - 1)] ?? EXTERNAL_REMINDER_RETRY_DELAYS_MS[2];
        const nextAttemptAt = finNow + backoff;
        if (nextAttemptAt >= liveJob.expiresAt) {
          tx.set(jobRef, {
            ...jobWithAmbiguity,
            state: nextAmbiguous ? 'unknown' : 'suppressed',
            updatedAt: finNow,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            encryptedPayload: null,
            payloadPurgeAt: null,
            reason: 'window_expired',
          });
          return nextAmbiguous ? 'unknown' : 'suppressed';
        }

        tx.set(jobRef, {
          ...jobWithAmbiguity,
          state: 'retry_wait',
          updatedAt: finNow,
          nextAttemptAt,
          leaseToken: null,
          leaseExpiresAt: null,
          reason: check.reason ?? 'provider_ambiguous',
        });
        return 'retry_wait';
      });

      if (finResult === 'accepted') summary.accepted++;
      else if (finResult === 'unknown') summary.unknown++;
      else if (finResult === 'suppressed') summary.suppressed++;
    }

    return summary;
  } finally {
    await releaseRunLease(db, runLeaseToken, clock());
  }
}
