import 'server-only';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  EXTERNAL_REMINDER_PAYLOAD_HKDF_INFO,
  canonicalizeVerifiedEmail,
  externalReminderEncryptedPayloadSchema,
} from '../../../shared/external-appointment-reminders';
import { HttpError } from './http';

export const EXTERNAL_REMINDER_RESEND_SEND_URL = 'https://api.resend.com/emails' as const;
export const EXTERNAL_REMINDER_RESEND_EMAIL_BASE_URL = 'https://api.resend.com/emails' as const;
export const EXTERNAL_REMINDER_PROVIDER_TIMEOUT_MS = 10_000;
export const EXTERNAL_REMINDER_PROVIDER_MAX_RESPONSE_BYTES = 65_536;
export const EXTERNAL_REMINDER_FIXED_SUBJECT = 'Recordatorio de tu cita en Sarin' as const;

export type FrozenExternalEmail = {
  from: string;
  to: [string];
  subject: typeof EXTERNAL_REMINDER_FIXED_SUBJECT;
  text: string;
};

export type ExternalProviderResult =
  | { outcome: 'accepted'; providerId: string; mayHaveAccepted: true }
  | { outcome: 'retryable'; code: string; mayHaveAccepted: boolean }
  | { outcome: 'terminal'; code: string; mayHaveAccepted: boolean }
  | { outcome: 'configuration_error'; code: string; mayHaveAccepted: false };

export type ExternalProviderEvent =
  | { outcome: 'known'; providerId: string; deliveryState: 'delivered' | 'bounced' | 'complained' | 'suppressed' | 'failed' }
  | { outcome: 'unverified'; code: string };

export type ExternalReminderProvider = {
  send: (payload: FrozenExternalEmail, idempotencyKey: string) => Promise<ExternalProviderResult>;
  readEvent: (providerId: string) => Promise<ExternalProviderEvent>;
};

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[^\s\x00-\x1f\x7f]{1,256}$/;

const frozenEmailSchema = z.object({
  from: z.string().min(3).max(254).regex(/^[^\r\n\x00-\x1f\x7f]+$/),
  to: z.tuple([z.string().min(3).max(254)]),
  subject: z.literal(EXTERNAL_REMINDER_FIXED_SUBJECT),
  text: z.string().min(1).max(1024),
}).strict();

const configInvalid = () => new HttpError(503, 'La configuración de recordatorios por correo no es válida.', 'EXTERNAL_REMINDER_CONFIG_INVALID');
const cryptoFailed = () => new HttpError(503, 'No se pudo procesar el contenido protegido del recordatorio.', 'EXTERNAL_REMINDER_CRYPTO_ERROR');

export function isExternalEmailSendEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.SARIN_EXTERNAL_EMAIL_SEND_ENABLED;
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw configInvalid();
}

export function readExternalEmailOrigin(env: Record<string, string | undefined> = process.env): string {
  const raw = env.SARIN_EXTERNAL_EMAIL_ORIGIN?.trim();
  if (!raw) throw configInvalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw configInvalid();
  }
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw configInvalid();
  }
  return url.origin;
}

export function readExternalEmailFrom(env: Record<string, string | undefined> = process.env): string {
  const raw = env.SARIN_EXTERNAL_EMAIL_FROM?.trim();
  if (!raw || raw.length > 254 || /[\r\n\x00-\x1f\x7f]/.test(raw) || !raw.includes('@')) {
    throw configInvalid();
  }
  return raw;
}

export function readResendApiKey(env: Record<string, string | undefined> = process.env): string {
  const raw = env.SARIN_RESEND_API_KEY?.trim();
  if (!raw || raw.length > 256 || /[\s\x00-\x1f\x7f]/.test(raw)) {
    throw configInvalid();
  }
  return raw;
}

export function deriveExternalEmailPayloadKey(env: Record<string, string | undefined> = process.env): Buffer {
  const encoded = env.SARIN_EXTERNAL_EMAIL_CONTENT_KEY;
  if (typeof encoded !== 'string' || !encoded) throw configInvalid();
  const master = Buffer.from(encoded, 'base64');
  if (master.length !== 32 || master.toString('base64') !== encoded) throw configInvalid();
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from(EXTERNAL_REMINDER_PAYLOAD_HKDF_INFO, 'utf8'), 32));
}

export function buildFrozenExternalEmail(input: {
  from: string;
  to: string;
  origin: string;
  businessSlug: string;
}): FrozenExternalEmail {
  const from = readExternalEmailFrom({ SARIN_EXTERNAL_EMAIL_FROM: input.from });
  const origin = readExternalEmailOrigin({ SARIN_EXTERNAL_EMAIL_ORIGIN: input.origin });
  const canonicalTo = canonicalizeVerifiedEmail(input.to);
  if (!canonicalTo) throw configInvalid();
  if (!SLUG_PATTERN.test(input.businessSlug)) throw configInvalid();

  const text = `Tienes una cita próxima. Consulta el horario y estado actuales en Mis citas: ${origin}/b/${input.businessSlug}#mis-citas. Puedes desactivar estos correos en esa misma página. Este correo no cambia ni confirma una cita.`;
  return frozenEmailSchema.parse({
    from,
    to: [canonicalTo],
    subject: EXTERNAL_REMINDER_FIXED_SUBJECT,
    text,
  });
}

export function serializeFrozenExternalEmail(payload: FrozenExternalEmail): string {
  const parsed = frozenEmailSchema.parse(payload);
  return JSON.stringify({
    from: parsed.from,
    to: parsed.to,
    subject: parsed.subject,
    text: parsed.text,
  });
}

export function hashFrozenExternalEmail(payload: FrozenExternalEmail): string {
  return createHash('sha256').update(serializeFrozenExternalEmail(payload), 'utf8').digest('hex');
}

function validateJobPath(jobPath: string): Buffer {
  if (typeof jobPath !== 'string' || !/^externalReminderJobs\/[a-f0-9]{64}$/.test(jobPath) && !/^externalReminderJobs\/[A-Za-z0-9_-]{1,128}$/.test(jobPath)) {
    throw cryptoFailed();
  }
  return Buffer.from(jobPath, 'utf8');
}

function decodeExactBase64(value: string, expectedLength: number): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || bytes.length !== expectedLength) throw cryptoFailed();
  return bytes;
}

export function encryptExternalReminderPayload(
  payload: FrozenExternalEmail,
  jobPath: string,
  key: Buffer,
): { version: 1; iv: string; tag: string; data: string } {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw cryptoFailed();
  const aad = validateJobPath(jobPath);
  const plaintext = Buffer.from(serializeFrozenExternalEmail(payload), 'utf8');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return externalReminderEncryptedPayloadSchema.parse({
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  });
}

export function decryptExternalReminderPayload(
  envelope: unknown,
  jobPath: string,
  key: Buffer,
): FrozenExternalEmail {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw cryptoFailed();
  const aad = validateJobPath(jobPath);
  const parsed = externalReminderEncryptedPayloadSchema.safeParse(envelope);
  if (!parsed.success) throw cryptoFailed();
  try {
    const iv = decodeExactBase64(parsed.data.iv, 12);
    const tag = decodeExactBase64(parsed.data.tag, 16);
    const ciphertext = Buffer.from(parsed.data.data, 'base64');
    if (ciphertext.toString('base64') !== parsed.data.data || ciphertext.length === 0) throw cryptoFailed();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
    return frozenEmailSchema.parse(json);
  } catch {
    throw cryptoFailed();
  }
}

async function readBoundedResponseJson(response: Response): Promise<{ ok: true; data: unknown } | { ok: false; code: string }> {
  if (!response.body) {
    return { ok: false, code: 'PROVIDER_EMPTY_BODY' };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > EXTERNAL_REMINDER_PROVIDER_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: 'PROVIDER_RESPONSE_TOO_LARGE' };
      }
      if (value.byteLength > 0) chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, code: 'PROVIDER_STREAM_ERROR' };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, code: 'PROVIDER_RESPONSE_INVALID' };
  }
}

export async function sendExternalReminder(
  payload: FrozenExternalEmail,
  idempotencyKey: string,
  deps: { fetch: typeof fetch; apiKey: string },
): Promise<ExternalProviderResult> {
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new HttpError(500, 'Clave de idempotencia inválida.');
  }
  const apiKey = readResendApiKey({ SARIN_RESEND_API_KEY: deps.apiKey });
  const body = serializeFrozenExternalEmail(payload);

  let response: Response;
  try {
    response = await deps.fetch(EXTERNAL_REMINDER_RESEND_SEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(EXTERNAL_REMINDER_PROVIDER_TIMEOUT_MS),
    });
  } catch {
    return { outcome: 'retryable', code: 'PROVIDER_NETWORK_OR_TIMEOUT', mayHaveAccepted: true };
  }

  const parsedBody = await readBoundedResponseJson(response);

  if (response.status === 200 || response.status === 201) {
    if (!parsedBody.ok) {
      return { outcome: 'retryable', code: parsedBody.code, mayHaveAccepted: true };
    }
    const obj = parsedBody.data && typeof parsedBody.data === 'object' && !Array.isArray(parsedBody.data)
      ? (parsedBody.data as Record<string, unknown>)
      : null;
    if (obj && typeof obj.id === 'string' && PROVIDER_ID_PATTERN.test(obj.id)) {
      return { outcome: 'accepted', providerId: obj.id, mayHaveAccepted: true };
    }
    return { outcome: 'retryable', code: 'PROVIDER_RESPONSE_INVALID', mayHaveAccepted: true };
  }

  if (response.status === 401 || response.status === 403) {
    return { outcome: 'configuration_error', code: `PROVIDER_AUTH_${response.status}`, mayHaveAccepted: false };
  }

  if (response.status === 409) {
    const name = parsedBody.ok && parsedBody.data && typeof parsedBody.data === 'object' && !Array.isArray(parsedBody.data)
      ? (parsedBody.data as Record<string, unknown>).name
      : null;
    if (name === 'invalid_idempotent_request') {
      return { outcome: 'terminal', code: 'PROVIDER_PAYLOAD_CONFLICT_409', mayHaveAccepted: true };
    }
    if (name === 'concurrent_idempotent_requests') {
      return { outcome: 'retryable', code: 'PROVIDER_CONCURRENT_409', mayHaveAccepted: true };
    }
    return { outcome: 'retryable', code: 'PROVIDER_CONFLICT_409', mayHaveAccepted: true };
  }

  if (response.status === 429) {
    return { outcome: 'retryable', code: 'PROVIDER_RATE_LIMIT', mayHaveAccepted: false };
  }

  if (response.status >= 500 && response.status <= 599) {
    return { outcome: 'retryable', code: `PROVIDER_HTTP_${response.status}`, mayHaveAccepted: true };
  }

  return { outcome: 'terminal', code: `PROVIDER_HTTP_${response.status}`, mayHaveAccepted: false };
}

const KNOWN_DELIVERY_EVENTS = new Set(['delivered', 'bounced', 'complained', 'suppressed', 'failed'] as const);

export async function readExternalEmailEvent(
  providerId: string,
  deps: { fetch: typeof fetch; apiKey: string },
): Promise<ExternalProviderEvent> {
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    return { outcome: 'unverified', code: 'PROVIDER_ID_INVALID' };
  }
  const apiKey = readResendApiKey({ SARIN_RESEND_API_KEY: deps.apiKey });

  let response: Response;
  try {
    response = await deps.fetch(`${EXTERNAL_REMINDER_RESEND_EMAIL_BASE_URL}/${encodeURIComponent(providerId)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(EXTERNAL_REMINDER_PROVIDER_TIMEOUT_MS),
    });
  } catch {
    return { outcome: 'unverified', code: 'PROVIDER_NETWORK_OR_TIMEOUT' };
  }

  const parsedBody = await readBoundedResponseJson(response);
  if (!response.ok || !parsedBody.ok) {
    return { outcome: 'unverified', code: parsedBody.ok ? `PROVIDER_HTTP_${response.status}` : parsedBody.code };
  }

  const obj = parsedBody.data && typeof parsedBody.data === 'object' && !Array.isArray(parsedBody.data)
    ? (parsedBody.data as Record<string, unknown>)
    : null;
  if (!obj || obj.id !== providerId || typeof obj.last_event !== 'string') {
    return { outcome: 'unverified', code: 'PROVIDER_EVENT_INVALID' };
  }
  if (!KNOWN_DELIVERY_EVENTS.has(obj.last_event as 'delivered' | 'bounced' | 'complained' | 'suppressed' | 'failed')) {
    return { outcome: 'unverified', code: 'PROVIDER_EVENT_UNKNOWN' };
  }

  return {
    outcome: 'known',
    providerId,
    deliveryState: obj.last_event as 'delivered' | 'bounced' | 'complained' | 'suppressed' | 'failed',
  };
}

export function createResendExternalReminderProvider(deps: { fetch: typeof fetch; apiKey: string }): ExternalReminderProvider {
  return {
    send: (payload, idempotencyKey) => sendExternalReminder(payload, idempotencyKey, deps),
    readEvent: providerId => readExternalEmailEvent(providerId, deps),
  };
}
