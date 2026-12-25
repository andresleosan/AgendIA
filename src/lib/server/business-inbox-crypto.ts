import 'server-only';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './http';

export const unavailable = () => new HttpError(503, 'La bandeja no está disponible en este momento.', 'INBOX_UNAVAILABLE');
export const inboxContentSchema = z.object({
  version: z.literal(1), iv: z.string().length(16), tag: z.string().length(24), data: z.string().min(1).max(6000),
}).strict();

export function inboxCrypto() {
  const encoded = process.env.AGENDIA_INBOX_KEY_BASE64 ?? '';
  const root = Buffer.from(encoded, 'base64');
  if (root.length !== 32 || root.toString('base64') !== encoded) throw unavailable();
  const context = (purpose: string, fields: unknown) => Buffer.from(JSON.stringify(['agendia/inbox', 1, purpose, fields]));
  const derive = (purpose: string) => createHmac('sha256', root).update(context('key', purpose)).digest();
  const encryptionKey = derive('body');
  function digest(purpose: string, value: unknown) {
    return createHmac('sha256', derive(purpose)).update(JSON.stringify(value)).digest('hex');
  }
  function matches(purpose: string, value: unknown, signature: string) {
    const expected = Buffer.from(digest(purpose, value));
    const actual = Buffer.from(signature);
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  }
  function encrypt(text: string, scope: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(context('message', scope));
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return { version: 1 as const, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  }
  function decrypt(content: z.infer<typeof inboxContentSchema>, scope: unknown) {
    try {
      const decode = (encoded: string) => {
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded) throw unavailable();
        return bytes;
      };
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, decode(content.iv), { authTagLength: 16 });
      decipher.setAAD(context('message', scope));
      decipher.setAuthTag(decode(content.tag));
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([decipher.update(decode(content.data)), decipher.final()]));
    } catch { throw unavailable(); }
  }
  return { digest, matches, encrypt, decrypt };
}
