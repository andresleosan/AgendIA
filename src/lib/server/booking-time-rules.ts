import 'server-only';
import { createHash } from 'node:crypto';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { z } from 'zod';
import type { Business } from '@/types/firestore';
import type { Database, Transaction } from '@/lib/storage/types';
import { getAdminDb } from '@/lib/firebase/admin';
import { StorageError } from '@/lib/storage/database';
import { isSubscriptionAllowed } from '@/lib/sarin/subscription';
import {
  BOOKING_TIME_POLICY_MAX_REVISION,
  BookingTimeRulesError,
  DEFAULT_BOOKING_TIME_RULES,
  bookingTimeFingerprintSchema,
  bookingTimePolicyFingerprint,
  bookingTimePolicyCommandCanonicalString as serializeBookingTimeCommand,
  bookingTimeRulesSchema,
  type BookingTimePolicy,
  type BookingTimeRulesErrorCode,
} from '@/lib/booking-time-rules';
import { assertOwner, stableDocumentId } from './businesses';
import { readBookingDataPolicy } from './booking-data-policy';
import { readVerifiedConsentAnchor } from './consent';
import { HttpError } from './http';
import { documentIdSchema, requestIdSchema } from './schemas';

export const BOOKING_TIME_POLICY_MAX_COMMAND_BYTES = 4096;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const safeNonNegativeInt = z.number().int().nonnegative().safe();
const revisionSchema = safeNonNegativeInt.max(BOOKING_TIME_POLICY_MAX_REVISION);

export const bookingTimeBusinessIdSchema = documentIdSchema.refine(
  (value) => !['__proto__', 'prototype', 'constructor'].includes(value) && !/[\x00-\x1f\x7f]/.test(value),
);
export const bookingTimeRequestIdSchema = requestIdSchema.refine((value) => !/[\x00-\x1f\x7f]/.test(value));
export const bookingTimeActorUidSchema = z.string().min(1).max(128).refine((value) => !/[\x00-\x1f\x7f]/.test(value));

export const bookingTimePolicyCommandSchema = z.object({
  requestId: bookingTimeRequestIdSchema,
  expectedRevision: revisionSchema,
  expectedBookingDataRevision: revisionSchema,
  rules: bookingTimeRulesSchema,
  reviewed: z.literal(true),
}).strict();

export const storedBookingTimePolicyRecordSchema = z.object({
  version: z.literal(1),
  businessId: bookingTimeBusinessIdSchema,
  revision: revisionSchema,
  rules: bookingTimeRulesSchema,
  updatedAt: safeNonNegativeInt,
}).strict();

export const storedBookingTimePolicyOperationSchema = z.object({
  version: z.literal(1),
  businessId: bookingTimeBusinessIdSchema,
  actorUid: bookingTimeActorUidSchema,
  requestId: bookingTimeRequestIdSchema,
  commandFingerprint: bookingTimeFingerprintSchema,
  appliedRevision: z.number().int().min(1).max(BOOKING_TIME_POLICY_MAX_REVISION),
  appliedAt: safeNonNegativeInt,
}).strict();

export type BookingTimePolicyCommand = z.infer<typeof bookingTimePolicyCommandSchema>;

export type BookingTimePolicyOperationView = {
  requestId: string;
  commandFingerprint: string;
  appliedRevision: number;
  appliedAt: number;
};

export type BookingTimePolicyView = {
  businessId: string;
  ownerUid: string;
  policy: BookingTimePolicy;
  policyFingerprint: string;
  bookingDataRevision: number;
  writesEnabled: boolean;
  eligible: boolean;
  serverNow: number;
  operation: BookingTimePolicyOperationView | null;
};

export type BookingTimePolicySaveResult = Omit<BookingTimePolicyView, 'operation'> & {
  operation: BookingTimePolicyOperationView;
  replayed: boolean;
};

export type BookingTimeSummaryView = {
  businessId: string;
  policy: BookingTimePolicy;
  policyFingerprint: string;
  serverNow: number;
};

const unavailable = () =>
  new HttpError(503, 'No se pudieron verificar los plazos de reserva. Inténtalo de nuevo.', 'BOOKING_TIME_RULES_UNAVAILABLE');

function isConflictError(error: unknown): boolean {
  return (error instanceof StorageError && error.code === 'DATA_CONFLICT')
    || Boolean(error && typeof error === 'object' && 'code' in error && error.code === 10);
}

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

export const bookingTimePolicyOperationDocId = (businessId: string, actorUid: string, requestId: string): string =>
  stableDocumentId('booking-time-policy', businessId, actorUid, requestId);

export function bookingTimePolicyCommandCanonicalString(command: BookingTimePolicyCommand): string {
  return serializeBookingTimeCommand(bookingTimePolicyCommandSchema.parse(command));
}

export const bookingTimePolicyCommandFingerprint = (command: BookingTimePolicyCommand): string =>
  sha256Hex(bookingTimePolicyCommandCanonicalString(command));

export const serverBookingTimePolicyFingerprint = (policy: BookingTimePolicy): string =>
  bookingTimePolicyFingerprint(policy, sha256Hex);

export function isBookingTimeRulesWritesEnabled(): boolean {
  return process.env.SARIN_BOOKING_TIME_RULES_WRITES_ENABLED === 'true';
}

const BOOKING_TIME_ERROR_MAP: Record<BookingTimeRulesErrorCode, { status: number; message: string }> = {
  CLIENT_CANCEL_DEADLINE_PASSED: {
    status: 409,
    message: 'El plazo para cancelar esta cita ya cerró según las condiciones registradas.',
  },
  CLIENT_RESCHEDULE_DEADLINE_PASSED: {
    status: 409,
    message: 'El plazo para cambiar esta cita ya cerró según las condiciones registradas.',
  },
  BOOKING_ADVANCE_REQUIRED: {
    status: 409,
    message: 'Este horario no cumple la antelación mínima vigente para reservar.',
  },
  BOOKING_HORIZON_EXCEEDED: {
    status: 409,
    message: 'La fecha elegida supera el horizonte disponible para reservar.',
  },
  BOOKING_TIME_TERMS_UNAVAILABLE: {
    status: 503,
    message: 'No pudimos comprobar los plazos de esta cita. Inténtalo de nuevo.',
  },
  BOOKING_TIME_RULES_UNAVAILABLE: {
    status: 503,
    message: 'No pudimos comprobar los plazos de reserva. Inténtalo de nuevo.',
  },
};

/** Maps only known BookingTimeRulesError instances to HttpError; returns other errors untouched. */
export function mapBookingTimeRulesError(error: unknown): unknown {
  if (!(error instanceof BookingTimeRulesError)) return error;
  if (!Object.hasOwn(BOOKING_TIME_ERROR_MAP, error.code)) return error;
  const spec = BOOKING_TIME_ERROR_MAP[error.code];
  return new HttpError(spec.status, spec.message, error.code);
}

/** Reads and validates the persisted booking time policy using only the supplied transaction/database. */
export async function readBookingTimePolicy(
  tx: Transaction,
  businessId: string,
  db: Database,
): Promise<BookingTimePolicy> {
  bookingTimeBusinessIdSchema.parse(businessId);
  try {
    const snapshot = await tx.get(
      db.collection('businesses').doc(businessId).collection('bookingTimePolicies').doc('current'),
    );
    if (!snapshot.exists) {
      return { version: 1, revision: 0, rules: { ...DEFAULT_BOOKING_TIME_RULES } };
    }
    const parsed = storedBookingTimePolicyRecordSchema.safeParse(snapshot.data());
    if (!parsed.success || parsed.data.businessId !== businessId) throw unavailable();
    return {
      version: 1,
      revision: parsed.data.revision,
      rules: { ...parsed.data.rules },
    };
  } catch (error) {
    if (isConflictError(error)) throw error;
    throw unavailable();
  }
}

function isBusinessConfigured(business: Business): boolean {
  return business.sarinConfig?.onboardingCompleted === true && SLUG_PATTERN.test(business.slug);
}

function isPolicyEligible(capability: Awaited<ReturnType<typeof readBookingDataPolicy>>['capability']): boolean {
  return capability.admission === 'active'
    && capability.dataMode === 'general'
    && !capability.representedMinorsEnabled;
}

async function readOwnerContext(
  tx: Transaction,
  actorUid: string,
  businessId: string,
  requestId: string | undefined,
  db: Database,
) {
  const businessRef = db.collection('businesses').doc(businessId);
  const operationRef = requestId
    ? businessRef.collection('bookingTimePolicyOperations').doc(
        bookingTimePolicyOperationDocId(businessId, actorUid, requestId),
      )
    : null;

  const [businessSnapshot, policy, bookingAdmission, operationSnapshot] = await Promise.all([
    tx.get(businessRef),
    readBookingTimePolicy(tx, businessId, db),
    readBookingDataPolicy(businessId, db, tx),
    operationRef ? tx.get(operationRef) : Promise.resolve(null),
  ]);

  if (!businessSnapshot.exists) throw new HttpError(404, 'El negocio no existe.');
  const business = businessSnapshot.data() as Business;
  if (business.id !== businessId) throw unavailable();
  assertOwner(business, actorUid);

  const ownerAccount = await readVerifiedConsentAnchor(business.ownerUid, 'account', undefined, db, tx);

  let operation: BookingTimePolicyOperationView | null = null;
  if (operationSnapshot?.exists) {
    const parsed = storedBookingTimePolicyOperationSchema.safeParse(operationSnapshot.data());
    if (
      !parsed.success
      || parsed.data.actorUid !== actorUid
      || parsed.data.businessId !== businessId
      || parsed.data.requestId !== requestId
      || parsed.data.appliedRevision > policy.revision
    ) {
      throw unavailable();
    }
    operation = {
      requestId: parsed.data.requestId,
      commandFingerprint: parsed.data.commandFingerprint,
      appliedRevision: parsed.data.appliedRevision,
      appliedAt: parsed.data.appliedAt,
    };
  }

  return {
    business,
    businessRef,
    policy,
    bookingDataRevision: bookingAdmission.capability.revision,
    policyEligible: isPolicyEligible(bookingAdmission.capability),
    ownerConsentActive: ownerAccount.active,
    operation,
    operationRef,
  };
}

function buildOwnerView(
  context: Awaited<ReturnType<typeof readOwnerContext>>,
  now: number,
): BookingTimePolicyView {
  const eligible =
    context.policyEligible
    && isBusinessConfigured(context.business)
    && isSubscriptionAllowed(context.business, now)
    && context.ownerConsentActive;

  return {
    businessId: context.business.id,
    ownerUid: context.business.ownerUid,
    policy: context.policy,
    policyFingerprint: serverBookingTimePolicyFingerprint(context.policy),
    bookingDataRevision: context.bookingDataRevision,
    writesEnabled: isBookingTimeRulesWritesEnabled(),
    eligible,
    serverNow: now,
    operation: context.operation,
  };
}

export async function readOwnerBookingTimePolicy(
  actor: Pick<DecodedIdToken, 'uid'>,
  businessId: string,
  requestId?: string,
  db: Database = getAdminDb(),
): Promise<BookingTimePolicyView> {
  const actorUid = bookingTimeActorUidSchema.parse(actor?.uid);
  bookingTimeBusinessIdSchema.parse(businessId);
  if (requestId !== undefined) bookingTimeRequestIdSchema.parse(requestId);
  return db.runTransaction(async (tx) => {
    const context = await readOwnerContext(tx, actorUid, businessId, requestId, db);
    return buildOwnerView(context, Date.now());
  });
}

export async function saveOwnerBookingTimePolicy(
  actor: Pick<DecodedIdToken, 'uid'>,
  businessId: string,
  input: BookingTimePolicyCommand,
  db: Database = getAdminDb(),
): Promise<BookingTimePolicySaveResult> {
  const actorUid = bookingTimeActorUidSchema.parse(actor?.uid);
  bookingTimeBusinessIdSchema.parse(businessId);
  const command = bookingTimePolicyCommandSchema.parse(input);
  const commandFingerprint = bookingTimePolicyCommandFingerprint(command);

  return db.runTransaction(async (tx) => {
    const context = await readOwnerContext(tx, actorUid, businessId, command.requestId, db);
    const now = Date.now();

    if (context.operation) {
      if (context.operation.commandFingerprint !== commandFingerprint) {
        throw new HttpError(
          409,
          'Ese identificador ya se usó para otros plazos de reserva.',
          'BOOKING_TIME_REQUEST_REUSED',
        );
      }
      return {
        ...buildOwnerView(context, now),
        operation: context.operation,
        replayed: true,
      };
    }

    if (!isBookingTimeRulesWritesEnabled()) {
      throw new HttpError(
        503,
        'La edición de plazos de reserva todavía no está habilitada.',
        'BOOKING_TIME_RULES_WRITES_DISABLED',
      );
    }
    if (!isBusinessConfigured(context.business)) {
      throw new HttpError(409, 'Completa primero la configuración de tu negocio.', 'BUSINESS_NOT_CONFIGURED');
    }
    if (!isSubscriptionAllowed(context.business, now)) {
      throw new HttpError(402, 'Necesitas acceso vigente para editar plazos de reserva.', 'PAYMENT_REQUIRED');
    }
    if (!context.ownerConsentActive) {
      throw new HttpError(
        428,
        'Revisa y acepta las condiciones y la autorización de tu cuenta antes de nuevas operaciones.',
        'CONSENT_REQUIRED',
      );
    }
    if (!context.policyEligible) {
      throw new HttpError(
        409,
        'Los plazos de reserva solo están disponibles para negocios generales sin menores representados.',
        'BOOKING_TIME_RULES_POLICY_INELIGIBLE',
      );
    }
    if (context.bookingDataRevision !== command.expectedBookingDataRevision) {
      throw new HttpError(
        409,
        'La clasificación de datos del negocio cambió. Actualiza antes de guardar.',
        'BOOKING_TIME_BASIS_CHANGED',
      );
    }
    if (context.policy.revision !== command.expectedRevision) {
      throw new HttpError(409, 'Los plazos de reserva cambiaron. Vuelve a revisarlos.', 'BOOKING_TIME_POLICY_CHANGED');
    }
    if (context.policy.revision >= BOOKING_TIME_POLICY_MAX_REVISION) {
      throw unavailable();
    }

    const nextRevision = context.policy.revision + 1;
    const nextPolicy: BookingTimePolicy = {
      version: 1,
      revision: nextRevision,
      rules: { ...command.rules },
    };
    const operation: BookingTimePolicyOperationView = {
      requestId: command.requestId,
      commandFingerprint,
      appliedRevision: nextRevision,
      appliedAt: now,
    };

    tx.set(context.businessRef.collection('bookingTimePolicies').doc('current'), {
      version: 1,
      businessId,
      revision: nextRevision,
      rules: command.rules,
      updatedAt: now,
    });
    tx.create(context.operationRef!, {
      version: 1,
      businessId,
      actorUid,
      ...operation,
    });

    return {
      ...buildOwnerView({ ...context, policy: nextPolicy }, now),
      operation,
      replayed: false,
    };
  });
}

export async function readClientBookingTimeSummary(
  actor: Pick<DecodedIdToken, 'uid'>,
  businessId: string,
  db: Database = getAdminDb(),
): Promise<BookingTimeSummaryView> {
  bookingTimeActorUidSchema.parse(actor?.uid);
  bookingTimeBusinessIdSchema.parse(businessId);
  return db.runTransaction(async (tx) => {
    const [businessSnapshot, policy] = await Promise.all([
      tx.get(db.collection('businesses').doc(businessId)),
      readBookingTimePolicy(tx, businessId, db),
    ]);
    if (!businessSnapshot.exists) throw new HttpError(404, 'El negocio no existe.');
    const business = businessSnapshot.data() as Business;
    if (business.id !== businessId) throw unavailable();
    if (!isBusinessConfigured(business)) throw new HttpError(404, 'El negocio no está disponible.');
    return {
      businessId,
      policy,
      policyFingerprint: serverBookingTimePolicyFingerprint(policy),
      serverNow: Date.now(),
    };
  });
}
