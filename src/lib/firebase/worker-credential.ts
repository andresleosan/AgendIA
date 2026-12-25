import 'server-only';
import type { Credential } from 'firebase-admin/app';
import { IdentityPoolClient } from 'google-auth-library';

const audience = '//iam.googleapis.com/projects/334150154375/locations/global/workloadIdentityPools/agendia-workers/providers/agendia-api';
const account = 'agendia-runtime@agendia-als.iam.gserviceaccount.com';
const rejected = () => new Error('No se pudo verificar la identidad de la API de AgendIA.');

async function workerAssertion(): Promise<string> {
  const response = await fetch('http://agendia-data.internal/identity', {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw rejected();
  const { token } = await response.json() as { token?: unknown };
  if (typeof token !== 'string' || token.length > 16384 || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(token)) throw rejected();
  return token;
}

export function workerCredential(): Credential {
  const client = new IdentityPoolClient({
    audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    subject_token_supplier: { getSubjectToken: workerAssertion },
    service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + account + ':generateAccessToken',
    scopes: ['https://www.googleapis.com/auth/identitytoolkit'],
  });
  return {
    async getAccessToken() {
      try {
        const { token } = await client.getAccessToken();
        const seconds = Math.floor(((client.credentials.expiry_date ?? 0) - Date.now()) / 1000);
        if (!token || !Number.isFinite(seconds) || seconds <= 0) throw rejected();
        return { access_token: token, expires_in: seconds };
      } catch {
        // SDK errors can contain request headers and token exchange payloads.
        throw rejected();
      }
    },
  };
}
