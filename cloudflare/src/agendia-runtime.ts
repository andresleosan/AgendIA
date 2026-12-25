import { INDEPENDENT_ORIGIN, isAgendiaApiRequest, privateHeaders, rejected, serviceResponse } from '../../pages-gateway/worker.mjs';
import { serveDataCommand } from './data.ts';

export interface ApiEnvironment {
  AGENDIA_DB: D1Database;
  AGENDIA_FILES: R2Bucket;
  AGENDIA_PUBLIC_ORIGIN: string;
  AGENDIA_FIREBASE_PROJECT_ID: string;
  AGENDIA_IDENTITY: { getToken(): Promise<string> };
  AGENDIA_ADMIN_UID?: string;
  AGENDIA_SUPPORT_KEY?: string;
  AGENDIA_INBOX_KEY_BASE64?: string;
  AGENDIA_DEEPSEEK_API_KEY?: string;
  AGENDIA_API_CONTAINER: Pick<DurableObjectNamespace, 'idFromName'>;
}

export const apiName = 'agendia-api';

export function apiEnvironment(env: ApiEnvironment): Record<string, string> {
  const project = env.AGENDIA_FIREBASE_PROJECT_ID;
  if (project !== 'agendia-als' || typeof env.AGENDIA_IDENTITY?.getToken !== 'function'
    || 'AGENDIA_FIREBASE_CLIENT_EMAIL' in env || 'AGENDIA_FIREBASE_PRIVATE_KEY' in env
    || env.AGENDIA_PUBLIC_ORIGIN !== INDEPENDENT_ORIGIN || !env.AGENDIA_DB || !env.AGENDIA_FILES
    || 'SARIN_DB' in env || 'SARIN_FILES' in env || 'SARIN_API' in env || 'SUPERADMIN_UID' in env
    || env.AGENDIA_ADMIN_UID && !/^[^\s/]{1,128}$/.test(env.AGENDIA_ADMIN_UID)) {
    throw new Error('Falta configurar exclusivamente los recursos de AgendIA.');
  }
  return {
    NODE_ENV: 'production', PORT: '3000', HOSTNAME: '0.0.0.0', NEXT_TELEMETRY_DISABLED: '1',
    AGENDIA_API_RUNTIME: 'independent', AGENDIA_FIREBASE_PROJECT_ID: project,
    FIREBASE_ADMIN_PROJECT_ID: project, FIREBASE_ADMIN_CREDENTIAL_MODE: 'worker-oidc',
    AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN,
    SARIN_DATA_BACKEND: 'd1', SARIN_PUBLIC_BOOKING_ORIGIN: INDEPENDENT_ORIGIN,
    SARIN_TEAM_ACCESS_ENABLED: 'true', SARIN_RESOURCE_SCHEDULE_WRITES_ENABLED: 'true',
    SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: 'true', SARIN_WAITLIST_OFFERS_ENABLED: 'true',
    ...(env.AGENDIA_ADMIN_UID ? { AGENDIA_ADMIN_UID: env.AGENDIA_ADMIN_UID } : {}),
    // Inbox remains unavailable without its own key. Never fall back to a support credential.
    ...(env.AGENDIA_INBOX_KEY_BASE64 && env.AGENDIA_INBOX_KEY_BASE64 !== env.AGENDIA_SUPPORT_KEY
      && env.AGENDIA_INBOX_KEY_BASE64 !== env.AGENDIA_DEEPSEEK_API_KEY
      ? { AGENDIA_INBOX_KEY_BASE64: env.AGENDIA_INBOX_KEY_BASE64 } : {}),
    ...(env.AGENDIA_SUPPORT_KEY ? { PLATFORM_SUPPORT_KEY: env.AGENDIA_SUPPORT_KEY } : {}),
    ...(env.AGENDIA_DEEPSEEK_API_KEY ? { SARIN_CHAT_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: env.AGENDIA_DEEPSEEK_API_KEY } : {}),
  };
}

export async function handleAgendiaData(request: Request, env: ApiEnvironment, ctx: { className: string; containerId: string }) {
  if (ctx.className !== 'AgendiaApi' || ctx.containerId !== env.AGENDIA_API_CONTAINER.idFromName(apiName).toString()) return rejected(request, 403);
  // Only the outbound proxy of the private API singleton may request this assertion.
  if (request.url === 'http://agendia-data.internal/identity') {
    if (request.method !== 'POST') return rejected(request, 405);
    if ((request.headers.get('Content-Length') ?? '0') !== '0') return rejected(request, 400);
    try {
      // A bodyless POST can arrive as an empty stream from the container proxy.
      if (request.body) {
        const reader = request.body.getReader();
        if (!(await reader.read()).done) {
          await reader.cancel();
          return rejected(request, 400);
        }
      }
      apiEnvironment(env);
      const token = await env.AGENDIA_IDENTITY.getToken();
      if (typeof token !== 'string' || !token || /\s/.test(token)) return rejected(request, 503);
      return Response.json({ token }, { headers: privateHeaders() });
    } catch { return rejected(request, 503); }
  }
  if (request.url !== 'http://agendia-data.internal/execute') return rejected(request);
  return serveDataCommand(request, { SARIN_DB: env.AGENDIA_DB, SARIN_FILES: env.AGENDIA_FILES });
}

export async function handleApiRequest(request: Request, env: ApiEnvironment, get: () => { fetch(request: Request): Promise<Response> }) {
  if (new URL(request.url).origin !== INDEPENDENT_ORIGIN || !isAgendiaApiRequest(request)) return rejected(request);
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== INDEPENDENT_ORIGIN) return rejected(request, 403);
  try {
    apiEnvironment(env);
    return await serviceResponse(request, get(), INDEPENDENT_ORIGIN);
  } catch { return rejected(request, 503); }
}
