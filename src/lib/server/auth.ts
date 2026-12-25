import 'server-only';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { getAdminAuth } from '@/lib/firebase/admin';
import { HttpError } from './http';

export function independentApi(): boolean { return process.env.AGENDIA_API_RUNTIME === 'independent'; }

export function isSuperadmin(uid: string): boolean {
  const admin = independentApi() ? process.env.AGENDIA_ADMIN_UID : process.env.SUPERADMIN_UID;
  return Boolean(admin) && uid === admin;
}

export async function requireUser(request: Request): Promise<DecodedIdToken> {
  const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) throw new HttpError(401, 'Inicia sesión para continuar.');
  const auth = getAdminAuth();
  try {
    const token = await auth.verifyIdToken(match[1], true);
    if (independentApi()) {
      const project = process.env.AGENDIA_FIREBASE_PROJECT_ID;
      if (!project || project !== process.env.FIREBASE_ADMIN_PROJECT_ID || project === 'sarinbotsaas'
        || token.aud !== project || token.iss !== 'https://securetoken.google.com/' + project
        || !token.uid || token.uid !== token.sub || (isSuperadmin(token.uid) && token.email_verified !== true)) {
        throw new Error('Identidad inválida.');
      }
    }
    return token;
  }
  catch { throw new HttpError(401, 'La sesión expiró. Vuelve a iniciar sesión.'); }
}

export async function requireSuperadmin(request: Request): Promise<DecodedIdToken> {
  const user = await requireUser(request);
  if (!isSuperadmin(user.uid)) throw new HttpError(403, 'Forbidden');
  return user;
}
