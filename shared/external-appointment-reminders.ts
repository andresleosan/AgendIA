import { z } from 'zod';

export const EXTERNAL_REMINDER_CHANNEL = 'email' as const;
export const EXTERNAL_REMINDER_PURPOSE = 'appointment_reminder' as const;
export const EXTERNAL_REMINDER_OFFSET_MINUTES = 1440 as const;
export const EXTERNAL_REMINDER_LEAD_MS = 86_400_000;
export const EXTERNAL_REMINDER_WINDOW_MS = 1_800_000;
export const EXTERNAL_REMINDER_NOTICE_VERSION = 'external_email_service_v1' as const;
export const EXTERNAL_REMINDER_CONTACT_HKDF_INFO = 'external-email-contact-v1' as const;
export const EXTERNAL_REMINDER_PAYLOAD_HKDF_INFO = 'external-email-payload-v1' as const;

export const EXTERNAL_REMINDER_JOB_STATES = [
  'pending',
  'sending',
  'retry_wait',
  'suppressed',
  'failed',
  'accepted',
  'accepted_obsolete',
  'accepted_unverified',
  'unknown',
] as const;

export const EXTERNAL_REMINDER_DELIVERY_STATES = [
  'unverified',
  'delivered',
  'bounced',
  'complained',
  'failed',
  'suppressed',
] as const;

export const EXTERNAL_REMINDER_PUBLIC_STATES = [
  'not_prepared',
  'scheduled',
  'processing_unverified',
  'not_sent',
  'accepted',
  'accepted_obsolete',
  'accepted_unverified',
  'delivered',
  'delivery_failed',
  'unknown',
] as const;

export const EXTERNAL_REMINDER_JOB_REASONS = [
  'disabled',
  'unsubscribed',
  'owner_disabled',
  'owner_changed',
  'policy_ineligible',
  'policy_unavailable',
  'consent_changed',
  'email_changed',
  'auth_cutoff_changed',
  'user_disabled',
  'auth_unavailable',
  'appointment_cancelled',
  'appointment_completed',
  'appointment_no_show',
  'appointment_rescheduled',
  'appointment_missing',
  'window_expired',
  'budget_exceeded',
  'key_changed',
  'provider_rejected',
  'provider_config_error',
  'provider_conflict',
  'provider_ambiguous',
  'corrupt_record',
  'maintenance',
] as const;

export type ExternalReminderJobState = typeof EXTERNAL_REMINDER_JOB_STATES[number];
export type ExternalReminderDeliveryState = typeof EXTERNAL_REMINDER_DELIVERY_STATES[number];
export type ExternalReminderPublicState = typeof EXTERNAL_REMINDER_PUBLIC_STATES[number];
export type ExternalReminderJobReason = typeof EXTERNAL_REMINDER_JOB_REASONS[number];

const docIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const externalReminderRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
export const externalReminderUidSchema = z.string().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/);
const countSchema = z.number().int().nonnegative().safe();
const revisionLimitSchema = countSchema.max(Number.MAX_SAFE_INTEGER - 1);
const hex64Schema = z.string().regex(/^[a-f0-9]{64}$/);
const noticeVersionInputSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const externalReminderOccurrenceSchema = z.object({
  appointmentId: docIdSchema,
  sourceRevision: revisionLimitSchema,
  sourceStartAt: countSchema,
  offsetMinutes: z.literal(EXTERNAL_REMINDER_OFFSET_MINUTES),
}).strict();

export const externalReminderAnchorSchema = z.object({
  revision: countSchema.min(1),
  fingerprint: hex64Schema,
  receiptId: docIdSchema,
}).strict();

export const externalReminderAnchorsSchema = z.object({
  account: externalReminderAnchorSchema,
  business: externalReminderAnchorSchema,
}).strict();

export const externalReminderSettingsCommandSchema = z.object({
  requestId: externalReminderRequestIdSchema,
  expectedRevision: revisionLimitSchema,
  enabled: z.boolean(),
  noticeVersion: noticeVersionInputSchema,
  reviewed: z.boolean(),
}).strict();

export const externalReminderPreferenceCommandSchema = z.object({
  requestId: externalReminderRequestIdSchema,
  expectedRevision: revisionLimitSchema,
  enabled: z.boolean(),
  noticeVersion: noticeVersionInputSchema,
  reviewed: z.boolean(),
}).strict();

export const externalReminderAppliedSchema = z.object({
  requestId: externalReminderRequestIdSchema,
  revision: countSchema.min(1),
  commandFingerprint: hex64Schema,
}).strict();

export const externalReminderSettingsRecordSchema = z.object({
  version: z.literal(1),
  businessId: docIdSchema,
  revision: countSchema.min(1),
  enabled: z.boolean(),
  updatedAt: countSchema,
  ownerUid: externalReminderUidSchema,
  noticeVersion: noticeVersionInputSchema.nullable(),
}).strict().refine(value => !value.enabled || value.noticeVersion !== null);

export const externalReminderPreferenceRecordSchema = z.object({
  version: z.literal(1),
  businessId: docIdSchema,
  uid: externalReminderUidSchema,
  revision: countSchema.min(1),
  enabled: z.boolean(),
  channel: z.literal(EXTERNAL_REMINDER_CHANNEL),
  purpose: z.literal(EXTERNAL_REMINDER_PURPOSE),
  offsetMinutes: z.literal(EXTERNAL_REMINDER_OFFSET_MINUTES),
  emailFingerprint: hex64Schema.nullable(),
  authCutoff: countSchema.nullable(),
  anchors: externalReminderAnchorsSchema.nullable(),
  noticeVersion: noticeVersionInputSchema.nullable(),
  acceptedAt: countSchema.nullable(),
  updatedAt: countSchema,
}).strict().refine(value =>
  !value.enabled || (value.emailFingerprint !== null && value.anchors !== null && value.noticeVersion !== null && value.acceptedAt !== null),
);

export const externalReminderEncryptedPayloadSchema = z.object({
  version: z.literal(1),
  iv: z.string().min(1).max(32),
  tag: z.string().min(1).max(32),
  data: z.string().min(1).max(131072),
}).strict();

export const externalReminderJobSchema = z.object({
  version: z.literal(1),
  businessId: docIdSchema,
  appointmentId: docIdSchema,
  uid: externalReminderUidSchema,
  occurrence: externalReminderOccurrenceSchema,
  dueAt: countSchema,
  expiresAt: countSchema,
  state: z.enum(EXTERNAL_REMINDER_JOB_STATES),
  createdAt: countSchema,
  updatedAt: countSchema,
  nextAttemptAt: countSchema.nullable(),
  attempts: countSchema.max(4),
  leaseToken: z.string().min(1).max(128).nullable(),
  leaseExpiresAt: countSchema.nullable(),
  invalidatedAt: countSchema.nullable(),
  firstAttemptAt: countSchema.nullable(),
  emailFingerprint: hex64Schema.nullable().optional(),
  authorityFingerprint: hex64Schema.nullable(),
  encryptedPayload: externalReminderEncryptedPayloadSchema.nullable(),
  payloadHash: hex64Schema.nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  acceptedAt: countSchema.nullable(),
  checkAttempts: countSchema.max(2),
  nextCheckAt: countSchema.nullable(),
  reason: z.enum(EXTERNAL_REMINDER_JOB_REASONS).nullable(),
  deliveryState: z.enum(EXTERNAL_REMINDER_DELIVERY_STATES),
  deliveryUpdatedAt: countSchema.nullable(),
  hadAmbiguousAttempt: z.boolean(),
  payloadPurgeAt: countSchema.nullable(),
  purgeAt: countSchema,
}).strict();

export const externalReminderCommandReceiptSchema = z.object({
  version: z.literal(1),
  kind: z.literal('command_receipt'),
  purpose: z.enum(['settings', 'preference']),
  businessId: docIdSchema,
  actorUid: externalReminderUidSchema,
  requestId: externalReminderRequestIdSchema,
  commandFingerprint: hex64Schema,
  applied: externalReminderAppliedSchema,
  createdAt: countSchema,
}).strict().refine(value =>
  value.requestId === value.applied.requestId && value.commandFingerprint === value.applied.commandFingerprint,
);

export const externalReminderRunLeaseSchema = z.object({
  version: z.literal(1),
  kind: z.literal('run_lease'),
  runId: z.string().min(1).max(128),
  leaseToken: z.string().min(1).max(128),
  acquiredAt: countSchema,
  expiresAt: countSchema,
  updatedAt: countSchema,
}).strict();

export const externalReminderDailyBudgetSchema = z.object({
  version: z.literal(1),
  kind: z.literal('daily_budget'),
  dayUtc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  scope: z.enum(['global', 'business']),
  businessId: docIdSchema.nullable(),
  count: countSchema,
  limit: countSchema.min(1),
  updatedAt: countSchema,
}).strict().refine(value => (value.scope === 'global') === (value.businessId === null));

export const externalReminderControlRecordSchema = z.discriminatedUnion('kind', [
  externalReminderCommandReceiptSchema,
  externalReminderRunLeaseSchema,
  externalReminderDailyBudgetSchema,
]);

export type ExternalReminderOccurrence = z.infer<typeof externalReminderOccurrenceSchema>;
export type ExternalReminderAnchor = z.infer<typeof externalReminderAnchorSchema>;
export type ExternalReminderAnchors = z.infer<typeof externalReminderAnchorsSchema>;
export type ExternalReminderSettingsCommand = z.infer<typeof externalReminderSettingsCommandSchema>;
export type ExternalReminderPreferenceCommand = z.infer<typeof externalReminderPreferenceCommandSchema>;
export type ExternalReminderApplied = z.infer<typeof externalReminderAppliedSchema>;
export type ExternalReminderSettingsRecord = z.infer<typeof externalReminderSettingsRecordSchema>;
export type ExternalReminderPreferenceRecord = z.infer<typeof externalReminderPreferenceRecordSchema>;
export type ExternalReminderJob = z.infer<typeof externalReminderJobSchema>;
export type ExternalReminderControlRecord = z.infer<typeof externalReminderControlRecordSchema>;

export type ExternalReminderSettingsSuspendReason =
  | 'infra_off'
  | 'owner_changed'
  | 'policy_ineligible'
  | 'policy_unavailable'
  | 'consent_changed'
  | 'plan_inactive'
  | 'business_unconfigured';

export type ExternalReminderPreferenceSuspendReason =
  | 'infra_off'
  | 'owner_disabled'
  | 'owner_changed'
  | 'policy_ineligible'
  | 'policy_unavailable'
  | 'consent_changed'
  | 'email_unverified'
  | 'email_changed'
  | 'auth_cutoff_changed'
  | 'key_changed'
  | 'business_unconfigured';

export type ExternalReminderSettingsView = {
  businessId: string;
  enabled: boolean;
  revision: number;
  status: 'disabled' | 'active' | 'suspended';
  suspendReason: ExternalReminderSettingsSuspendReason | null;
  infraReady: boolean;
  eligible: boolean;
  canEnable: boolean;
  canDisable: boolean;
  noticeVersion: string;
  updatedAt: number | null;
};

export type ExternalReminderPreferenceView = {
  businessId: string;
  enabled: boolean;
  revision: number;
  status: 'disabled' | 'active' | 'suspended';
  suspendReason: ExternalReminderPreferenceSuspendReason | null;
  channel: typeof EXTERNAL_REMINDER_CHANNEL;
  purpose: typeof EXTERNAL_REMINDER_PURPOSE;
  offsetMinutes: typeof EXTERNAL_REMINDER_OFFSET_MINUTES;
  noticeVersion: string;
  maskedEmail: string | null;
  emailVerified: boolean;
  ownerOfferEnabled: boolean;
  infraReady: boolean;
  eligible: boolean;
  canEnable: boolean;
  canDisable: boolean;
  updatedAt: number | null;
};

export type ExternalReminderSaveResult<T> = {
  applied: ExternalReminderApplied | null;
  current: T;
  replayed: boolean;
};

export const EXTERNAL_REMINDER_SETTINGS_SUSPEND_REASONS = [
  'infra_off',
  'owner_changed',
  'policy_ineligible',
  'policy_unavailable',
  'consent_changed',
  'plan_inactive',
  'business_unconfigured',
] as const;

export const EXTERNAL_REMINDER_PREFERENCE_SUSPEND_REASONS = [
  'infra_off',
  'owner_disabled',
  'owner_changed',
  'policy_ineligible',
  'policy_unavailable',
  'consent_changed',
  'email_unverified',
  'email_changed',
  'auth_cutoff_changed',
  'key_changed',
  'business_unconfigured',
] as const;

export const externalReminderSettingsViewSchema = z.object({
  businessId: docIdSchema,
  enabled: z.boolean(),
  revision: revisionLimitSchema,
  status: z.enum(['disabled', 'active', 'suspended']),
  suspendReason: z.enum(EXTERNAL_REMINDER_SETTINGS_SUSPEND_REASONS).nullable(),
  infraReady: z.boolean(),
  eligible: z.boolean(),
  canEnable: z.boolean(),
  canDisable: z.boolean(),
  noticeVersion: noticeVersionInputSchema,
  updatedAt: countSchema.nullable(),
}).strict();

export const externalReminderPreferenceViewSchema = z.object({
  businessId: docIdSchema,
  enabled: z.boolean(),
  revision: revisionLimitSchema,
  status: z.enum(['disabled', 'active', 'suspended']),
  suspendReason: z.enum(EXTERNAL_REMINDER_PREFERENCE_SUSPEND_REASONS).nullable(),
  channel: z.literal(EXTERNAL_REMINDER_CHANNEL),
  purpose: z.literal(EXTERNAL_REMINDER_PURPOSE),
  offsetMinutes: z.literal(EXTERNAL_REMINDER_OFFSET_MINUTES),
  noticeVersion: noticeVersionInputSchema,
  maskedEmail: z.string().min(3).max(254).nullable(),
  emailVerified: z.boolean(),
  ownerOfferEnabled: z.boolean(),
  infraReady: z.boolean(),
  eligible: z.boolean(),
  canEnable: z.boolean(),
  canDisable: z.boolean(),
  updatedAt: countSchema.nullable(),
}).strict();

export const externalReminderPublicStatusSchema = z.object({
  state: z.enum(EXTERNAL_REMINDER_PUBLIC_STATES),
  currentness: z.enum(['current', 'obsolete', 'unverified']).nullable(),
  updatedAt: countSchema.nullable(),
}).strict();

export type ExternalReminderPublicStatus = z.infer<typeof externalReminderPublicStatusSchema>;

export function parseExternalReminderResponse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('No se pudo verificar la respuesta de recordatorios. Vuelve a intentarlo.');
  return parsed.data;
}

export function externalReminderSaveResultSchema<T extends z.ZodTypeAny>(viewSchema: T) {
  return z.object({
    applied: externalReminderAppliedSchema.nullable(),
    current: viewSchema,
    replayed: z.boolean(),
  }).strict();
}

export function externalReminderSettingsCommandCanonicalString(command: ExternalReminderSettingsCommand): string {
  const value = externalReminderSettingsCommandSchema.parse(command);
  return JSON.stringify({
    purpose: 'settings',
    requestId: value.requestId,
    expectedRevision: value.expectedRevision,
    enabled: value.enabled,
    noticeVersion: value.noticeVersion,
    reviewed: value.reviewed,
  });
}

export function externalReminderPreferenceCommandCanonicalString(command: ExternalReminderPreferenceCommand): string {
  const value = externalReminderPreferenceCommandSchema.parse(command);
  return JSON.stringify({
    purpose: 'preference',
    requestId: value.requestId,
    expectedRevision: value.expectedRevision,
    enabled: value.enabled,
    noticeVersion: value.noticeVersion,
    reviewed: value.reviewed,
  });
}

export function externalReminderJobIdCanonicalString(businessId: string, occurrence: ExternalReminderOccurrence): string {
  docIdSchema.parse(businessId);
  const parsed = externalReminderOccurrenceSchema.parse(occurrence);
  return JSON.stringify([
    'email_reminder_v1',
    businessId,
    parsed.appointmentId,
    parsed.sourceRevision,
    parsed.sourceStartAt,
    EXTERNAL_REMINDER_OFFSET_MINUTES,
  ]);
}

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Lowercases only the domain; preserves localpart case, dots and +aliases. */
export function canonicalizeVerifiedEmail(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 3 || value.length > 254) return null;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return null;
  const parts = value.split('@');
  if (parts.length !== 2) return null;
  const [local, rawDomain] = parts;
  if (!local || local.length > 64 || !rawDomain || rawDomain.length > 253) return null;
  const domain = rawDomain.toLowerCase();
  if (!DOMAIN_PATTERN.test(domain)) return null;
  return `${local}@${domain}`;
}

export function maskVerifiedEmail(canonicalEmail: string): string {
  const atIndex = canonicalEmail.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = canonicalEmail.slice(0, atIndex);
  const domain = canonicalEmail.slice(atIndex + 1);
  if (local.length === 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

export function projectExternalReminderPublicState(job: ExternalReminderJob | null): {
  state: ExternalReminderPublicState;
  currentness: 'current' | 'obsolete' | 'unverified' | null;
  updatedAt: number | null;
} {
  if (!job) return { state: 'not_prepared', currentness: null, updatedAt: null };
  if (job.state === 'accepted' || job.state === 'accepted_obsolete' || job.state === 'accepted_unverified') {
    const currentness =
      job.state === 'accepted' ? 'current'
        : job.state === 'accepted_obsolete' ? 'obsolete'
          : 'unverified';
    if (job.deliveryState === 'delivered') return { state: 'delivered', currentness, updatedAt: job.deliveryUpdatedAt ?? job.updatedAt };
    if (job.deliveryState === 'bounced' || job.deliveryState === 'complained' || job.deliveryState === 'failed' || job.deliveryState === 'suppressed') {
      return { state: 'delivery_failed', currentness, updatedAt: job.deliveryUpdatedAt ?? job.updatedAt };
    }
    return { state: job.state, currentness, updatedAt: job.updatedAt };
  }
  if (job.state === 'pending') return { state: 'scheduled', currentness: null, updatedAt: job.updatedAt };
  if (job.state === 'sending' || job.state === 'retry_wait') return { state: 'processing_unverified', currentness: null, updatedAt: job.updatedAt };
  if (job.state === 'unknown' || job.hadAmbiguousAttempt) return { state: 'unknown', currentness: null, updatedAt: job.updatedAt };
  return { state: 'not_sent', currentness: null, updatedAt: job.updatedAt };
}
