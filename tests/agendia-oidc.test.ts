import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { workerCredential } from '@/lib/firebase/worker-credential';

const require = createRequire(import.meta.url);
const { Gaxios } = createRequire(require.resolve('google-auth-library'))('gaxios');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('exchanges only the private Worker assertion through Google for a short-lived AgendIA identity', async () => {
  const identity = vi.fn(async () => Response.json({ token: 'demo.subject.signature' }));
  vi.stubGlobal('fetch', identity);
  const calls: string[] = [];
  vi.spyOn(Gaxios.prototype, 'request').mockImplementation(async (...args: unknown[]) => {
    const config = args[0] as { url: string; data: unknown };
    const url = String(config.url);
    calls.push(url);
    let data: unknown;
    if (url === 'https://sts.googleapis.com/v1/token') {
      expect(String(config.data)).toContain('demo.subject.signature');
      expect(decodeURIComponent(String(config.data))).toContain('/agendia-workers/providers/agendia-api');
      data = { access_token: 'temporary', token_type: 'Bearer', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' };
    } else {
      expect(url).toBe('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/agendia-runtime@agendia-als.iam.gserviceaccount.com:generateAccessToken');
      data = { accessToken: 'test-short-lived', expireTime: new Date(Date.now() + 3600000).toISOString() };
    }
    return { data, status: 200, statusText: 'OK', headers: new Headers(), config };
  });
  const client = workerCredential();
  const first = await client.getAccessToken();
  expect(first.access_token).toBe('test-short-lived');
  expect(first.expires_in).toBeGreaterThan(3500);
  expect((await client.getAccessToken()).access_token).toBe(first.access_token);
  expect(calls).toHaveLength(2);
  expect(identity).toHaveBeenCalledExactlyOnceWith('http://agendia-data.internal/identity', expect.objectContaining({ method: 'POST', cache: 'no-store', redirect: 'error' }));
});

it('rejects invalid credentials locally without exposing responses', async () => {
  const request = vi.spyOn(Gaxios.prototype, 'request').mockRejectedValue(new Error('sensitive-details'));
  vi.stubGlobal('fetch', async () => Response.json({ token: 'redacted' }));
  await expect(workerCredential().getAccessToken()).rejects.toThrow('No se pudo verificar la identidad');
  expect(request).not.toHaveBeenCalled();
  vi.stubGlobal('fetch', async () => Response.json({ token: 'demo.subject.signature' }));
  await expect(workerCredential().getAccessToken()).rejects.toThrow('No se pudo verificar la identidad');
  expect(request).toHaveBeenCalledTimes(1);
});
