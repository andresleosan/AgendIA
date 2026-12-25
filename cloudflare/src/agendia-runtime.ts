import { isAgendiaApiRequest, PUBLIC_ORIGIN, rejected, serviceResponse } from '../../pages-gateway/worker.mjs';
import { serveDataCommand } from './data.ts';

export interface ApiEnvironment {
  AGENDIA_DB: D1Database;
  AGENDIA_FILES: R2Bucket;
  AGENDIA_PUBLIC_ORIGIN: string;
  AGENDIA_FIREBASE_PROJECT_ID: string;
  AGENDIA_FIREBASE_CLIENT_EMAIL?: string;
  AGENDIA_FIREBASE_PRIVATE_KEY?: string;
  AGENDIA_ADMIN_UID?: string;
  AGENDIA_SUPPORT_KEY?: string;
  AGENDIA_INBOX_KEY_BASE64?: string;
  AGENDIA_DEEPSEEK_API_KEY?: string;
  AGENDIA_API_CONTAINER: Pick<DurableObjectNamespace, 'idFromName'>;
}

export const apiName = 'agendia-api';

export function apiEnvironment(env: ApiEnvironment): Record<string, string> {
  const project = env.AGENDIA_FIREBASE_PROJECT_ID;
  const email = env.AGENDIA_FIREBASE_CLIENT_EMAIL;
  const key = env.AGENDIA_FIREBASE_PRIVATE_KEY;
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project || '') || project === 'sarinbotsaas' || project.startsWith('demo-')
    || !email?.endsWith('@' + project + '.iam.gserviceaccount.com') || !key
    || env.AGENDIA_PUBLIC_ORIGIN !== PUBLIC_ORIGIN || !env.AGENDIA_DB || !env.AGENDIA_FILES
    || 'SARIN_DB' in env || 'SARIN_FILES' in env || 'SARIN_API' in env || 'SUPERADMIN_UID' in env
    || env.AGENDIA_ADMIN_UID && !/^[^\s/]{1,128}$/.test(env.AGENDIA_ADMIN_UID)) {
    throw new Error('Falta configurar exclusivamente los recursos de AgendIA.');
  }
  return {
    NODE_ENV: 'production', PORT: '3000', HOSTNAME: '0.0.0.0', NEXT_TELEMETRY_DISABLED: '1',
    AGENDIA_API_RUNTIME: 'independent', AGENDIA_FIREBASE_PROJECT_ID: project,
    FIREBASE_ADMIN_PROJECT_ID: project, FIREBASE_ADMIN_CREDENTIAL_MODE: 'cert',
    FIREBASE_ADMIN_CLIENT_EMAIL: email, FIREBASE_ADMIN_PRIVATE_KEY: key,
    SARIN_DATA_BACKEND: 'd1', SARIN_PUBLIC_BOOKING_ORIGIN: PUBLIC_ORIGIN,
    SARIN_TEAM_ACCESS_ENABLED: 'true', SARIN_RESOURCE_SCHEDULE_WRITES_ENABLED: 'true',
    SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: 'true', SARIN_WAITLIST_OFFERS_ENABLED: 'true',
    ...(env.AGENDIA_ADMIN_UID ? { AGENDIA_ADMIN_UID: env.AGENDIA_ADMIN_UID } : {}),
    // Inbox remains unavailable without its own key. Never fall back to a support credential.
    ...(env.AGENDIA_INBOX_KEY_BASE64 && env.AGENDIA_INBOX_KEY_BASE64 !== env.AGENDIA_SUPPORT_KEY
      && env.AGENDIA_INBOX_KEY_BASE64 !== env.AGENDIA_DEEPSEEK_API_KEY && env.AGENDIA_INBOX_KEY_BASE64 !== key
      ? { AGENDIA_INBOX_KEY_BASE64: env.AGENDIA_INBOX_KEY_BASE64 } : {}),
    ...(env.AGENDIA_SUPPORT_KEY ? { PLATFORM_SUPPORT_KEY: env.AGENDIA_SUPPORT_KEY } : {}),
    ...(env.AGENDIA_DEEPSEEK_API_KEY ? { SARIN_CHAT_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: env.AGENDIA_DEEPSEEK_API_KEY } : {}),
  };
}

export async function handleAgendiaData(request: Request, env: ApiEnvironment, ctx: { className: string; containerId: string }) {
  if (ctx.className !== 'AgendiaApi' || ctx.containerId !== env.AGENDIA_API_CONTAINER.idFromName(apiName).toString()) return rejected(request, 403);
  if (request.url !== 'http://agendia-data.internal/execute') return rejected(request);
  return serveDataCommand(request, { SARIN_DB: env.AGENDIA_DB, SARIN_FILES: env.AGENDIA_FILES });
}

export async function handleApiRequest(request: Request, env: ApiEnvironment, get: () => { fetch(request: Request): Promise<Response> }) {
  if (new URL(request.url).origin !== PUBLIC_ORIGIN || !isAgendiaApiRequest(request)) return rejected(request);
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== PUBLIC_ORIGIN) return rejected(request, 403);
  try {
    apiEnvironment(env);
    return await serviceResponse(request, get());
  } catch { return rejected(request, 503); }
}
