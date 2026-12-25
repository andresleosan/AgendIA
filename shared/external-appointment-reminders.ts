// Contrato público de recordatorios por correo de Sarin Bot (R1-S11-04).

import { z } from 'zod';

export const EXTERNAL_REMINDER_CHANNEL = 'email' as const;
export const EXTERNAL_REMINDER_PURPOSE = 'appointment_reminder' as const;
export const EXTERNAL_REMINDER_OFFSET_MINUTES = 1440 as const;

export const EXTERNAL_REMINDER_NOTICE_VERSION = 'external_email_service_v1' as const;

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

const docIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const externalReminderRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
const countSchema = z.number().int().nonnegative().safe();
const revisionLimitSchema = countSchema.max(Number.MAX_SAFE_INTEGER - 1);
const hex64Schema = z.string().regex(/^[a-f0-9]{64}$/);
const noticeVersionInputSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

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

export type ExternalReminderSettingsCommand = z.infer<typeof externalReminderSettingsCommandSchema>;
export type ExternalReminderPreferenceCommand = z.infer<typeof externalReminderPreferenceCommandSchema>;
export type ExternalReminderApplied = z.infer<typeof externalReminderAppliedSchema>;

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
