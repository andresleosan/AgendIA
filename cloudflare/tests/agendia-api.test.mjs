import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { apiEnvironment, handleAgendiaData, handleApiRequest } from '../src/agendia-runtime.ts';
import { handleUiRequest } from '../src/agendia-router.ts';
import { handleRequest, INDEPENDENT_ORIGIN, PUBLIC_ORIGIN } from '../../pages-gateway/worker.mjs';

const request = (path, options) => new Request(INDEPENDENT_ORIGIN + path, options);
const env = {
  AGENDIA_DB: {}, AGENDIA_FILES: {}, AGENDIA_API_CONTAINER: { idFromName: name => name + '-id' },
  AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN, AGENDIA_FIREBASE_PROJECT_ID: 'agendia-als',
  AGENDIA_IDENTITY: { getToken: async () => 'synthetic.assertion.only' },
};
const config = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));

test('independent Pages, private API and storage have their own bindings and no scheduled sends', () => {
  const worker = config('../wrangler.agendia-api.jsonc'), pages = config('../../wrangler.agendia.jsonc');
  const web = config('../wrangler.agendia-web.jsonc'), transition = config('../wrangler.jsonc');
  assert.notEqual(INDEPENDENT_ORIGIN, PUBLIC_ORIGIN);
  assert.equal(INDEPENDENT_ORIGIN, 'https://' + pages.name + '.pages.dev');
  assert.equal(pages.vars.AGENDIA_PUBLIC_ORIGIN, INDEPENDENT_ORIGIN);
  assert.equal(worker.vars.AGENDIA_PUBLIC_ORIGIN, INDEPENDENT_ORIGIN);
  assert.equal(web.name, 'agendia-web-als');
  assert.equal(transition.name, 'agendia-web');
  assert.deepEqual(web, { ...transition, name: 'agendia-web-als', vars: { AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN } });
  assert.equal(worker.name, 'agendia-api');
  assert.equal(worker.vars.AGENDIA_FIREBASE_PROJECT_ID, 'agendia-als');
  assert.deepEqual(worker.oidc_tokens, [{
    binding: 'AGENDIA_IDENTITY',
    audience: 'https://iam.googleapis.com/projects/334150154375/locations/global/workloadIdentityPools/agendia-workers/providers/agendia-api',
  }]);
  assert.equal(web.oidc_tokens, undefined);
  assert.equal(pages.oidc_tokens, undefined);
  for (const key of ['AGENDIA_ADMIN_UID', 'AGENDIA_FIREBASE_CLIENT_EMAIL', 'AGENDIA_FIREBASE_PRIVATE_KEY']) {
    assert.equal(Object.hasOwn(worker.vars, key), false);
  }
  assert.equal(pages.vars.AGENDIA_FIREBASE_PROJECT_ID, undefined);
  assert.equal(worker.workers_dev || worker.preview_urls, false);
  assert.equal(worker.triggers, undefined);
  assert.deepEqual(worker.d1_databases.map(db => [db.binding, db.database_name, db.migrations_dir]), [['AGENDIA_DB', 'agendia-data', 'migrations-agendia']]);
  assert.deepEqual(worker.r2_buckets, [{ binding: 'AGENDIA_FILES', bucket_name: 'agendia-files' }]);
  assert.deepEqual(pages.services, [{ binding: 'AGENDIA_API', service: worker.name }, { binding: 'AGENDIA_WEB', service: web.name }]);
  assert.equal(pages.vars.AGENDIA_PROFILE, 'independent');
  assert.equal(config('../../wrangler.jsonc').vars.AGENDIA_PROFILE, undefined);
});

test('a missing OIDC binding, foreign identity or shared binding cannot start the API', async () => {
  let starts = 0;
  for (const extra of [
    { AGENDIA_IDENTITY: undefined }, { AGENDIA_IDENTITY: {} }, { AGENDIA_IDENTITY: { getToken: 'invalid' } },
    { AGENDIA_FIREBASE_PROJECT_ID: 'sarinbotsaas' }, { AGENDIA_FIREBASE_PROJECT_ID: 'foreign' },
    { AGENDIA_FIREBASE_CLIENT_EMAIL: 'test@agendia-als.iam.gserviceaccount.com' }, { AGENDIA_FIREBASE_PRIVATE_KEY: 'legacy' },
    { AGENDIA_PUBLIC_ORIGIN: PUBLIC_ORIGIN }, { SARIN_DB: {} }, { SUPERADMIN_UID: 'legacy' }, { AGENDIA_FILES: null },
  ]) {
    const result = await handleApiRequest(request('/api/session'), { ...env, ...extra }, () => {
      starts++;
      return { fetch: async () => new Response('unexpected') };
    });
    assert.equal(result.status, 503);
  }
  assert.equal(starts, 0);
  const actual = apiEnvironment({ ...env, WHATSAPP_ENABLED: 'true', DEEPSEEK_API_KEY: 'old', FIREBASE_ADMIN_PROJECT_ID: 'old' });
  assert.equal(actual.FIREBASE_ADMIN_PROJECT_ID, env.AGENDIA_FIREBASE_PROJECT_ID);
  assert.equal(actual.AGENDIA_FIREBASE_PROJECT_ID, env.AGENDIA_FIREBASE_PROJECT_ID);
  assert.equal(actual.FIREBASE_ADMIN_CREDENTIAL_MODE, 'worker-oidc');
  assert.equal(actual.AGENDIA_API_RUNTIME, 'independent');
  assert.equal(actual.AGENDIA_PUBLIC_ORIGIN, INDEPENDENT_ORIGIN);
  assert.equal(actual.SARIN_PUBLIC_BOOKING_ORIGIN, INDEPENDENT_ORIGIN);
  assert.equal(actual.SARIN_DATA_BACKEND, 'd1');
  for (const name of ['WHATSAPP_ENABLED', 'ADMIN_PAYMENT_ACTION_KEY', 'DEEPSEEK_API_KEY', 'SUPERADMIN_UID', 'AGENDIA_ADMIN_UID',
    'AGENDIA_IDENTITY', 'FIREBASE_ADMIN_CLIENT_EMAIL', 'FIREBASE_ADMIN_PRIVATE_KEY']) assert.ok(!(name in actual));
});

test('gateway only reaches authorized UI and API routes and preserves bearer credentials', async () => {
  const visits = [];
  const service = name => ({ fetch: async req => {
    visits.push(name);
    assert.equal(req.headers.get('x-agendia-admin'), null);
    assert.equal(req.headers.get('cookie'), null);
    assert.equal(req.headers.get('x-forwarded-host'), new URL(INDEPENDENT_ORIGIN).host);
    assert.equal(req.headers.get('host'), new URL(INDEPENDENT_ORIGIN).host);
    assert.equal(req.headers.get('origin'), INDEPENDENT_ORIGIN);
    if (name === 'api') assert.equal(req.headers.get('authorization'), 'Bearer synthetic');
    return new Response(name);
  } });
  const bindings = {
    AGENDIA_PUBLIC_ORIGIN: INDEPENDENT_ORIGIN, AGENDIA_PROFILE: 'independent',
    AGENDIA_API: { fetch: req => handleApiRequest(req, env, () => service('api')) },
    AGENDIA_WEB: { fetch: req => handleUiRequest(req, () => service('web'), INDEPENDENT_ORIGIN) },
  };
  for (const [path, method, name] of [['/admin/agendia','GET','web'],['/dashboard','GET','web'],['/api/session','GET','api'],['/api/admin','GET','api'],['/api/admin/payment-accounts','PATCH','api'],['/api/admin/booking-data-policy','PATCH','api'],['/api/admin/platform-support/conversations/abc/messages','POST','api'],['/api/businesses/a/availability','POST','api']]) {
    const result = await handleRequest(request(path, { method, headers: { authorization: 'Bearer synthetic', 'x-agendia-admin': 'yes', cookie: 'test=x', origin: INDEPENDENT_ORIGIN } }), bindings);
    assert.equal(await result.text(), name);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  const count = visits.length;
  for (const path of ['/admin', '/api/admin/users', '/api/%61dmin', '/api/internal/run', '/api/platform-whatsapp/link', '/api/admin/platform-support/notifications', '/api/whatsapp/webhook', '/api/identity', '/identity']) {
    assert.equal((await handleRequest(request(path), bindings)).status, 404);
    assert.equal((await handleApiRequest(request(path), env, () => assert.fail())).status, 404);
  }
  assert.equal((await handleRequest(request('/api/admin', { method: 'POST' }), bindings)).status, 404);
  for (const path of ['/identity', '/api/identity', '/api/internal/identity']) {
    const post = request(path, { method: 'POST' });
    assert.equal((await handleRequest(post, bindings)).status, 404);
    assert.equal((await handleApiRequest(post, env, () => assert.fail())).status, 404);
  }
  assert.equal((await handleRequest(request('/api/admin', { headers: { Origin: 'https://example.org' } }), bindings)).status, 403);
  assert.equal((await handleApiRequest(new Request(PUBLIC_ORIGIN + '/api/session'), env, () => assert.fail())).status, 404);
  assert.equal((await handleApiRequest(request('/api/session', { headers: { Origin: PUBLIC_ORIGIN } }), env, () => assert.fail())).status, 403);
  assert.equal((await handleRequest(request('/api/admin'), { ...bindings, SARIN_API: service('old') })).status, 503);
  assert.equal((await handleRequest(request('/api/admin'), { ...bindings, AGENDIA_API: undefined })).status, 503);
  assert.equal(visits.length, count);
});

test('private storage validates the sender and destination before the data command', async () => {
  const ctx = { className: 'AgendiaApi', containerId: 'agendia-api-id' };
  const url = 'http://agendia-data.internal/execute';
  for (const override of [{ className: 'SarinApp' }, { containerId: 'other' }]) {
    assert.equal((await handleAgendiaData(new Request(url), env, { ...ctx, ...override })).status, 403);
  }
  assert.equal((await handleAgendiaData(new Request('http://sarin-data.internal/execute'), env, ctx)).status, 404);
  assert.equal((await handleAgendiaData(new Request(url), env, ctx)).status, 405);
  assert.equal((await handleAgendiaData(new Request(url, { method: 'POST', body: '{}' }), env, ctx)).status, 400);
});

test('only the API singleton can request a fresh uncached OIDC token over the internal channel', async () => {
  const ctx = { className: 'AgendiaApi', containerId: 'agendia-api-id' };
  const url = 'http://agendia-data.internal/identity';
  let calls = 0;
  const bindings = { ...env, AGENDIA_IDENTITY: { getToken: async (...args) => {
    assert.deepEqual(args, []);
    calls++;
    return 'synthetic.opaque.' + calls;
  } } };
  const issue = (target = url, init = {}, sender = ctx) =>
    handleAgendiaData(new Request(target, { method: 'POST', ...init }), bindings, sender);
  for (const invalid of [{ ...ctx, className: 'AgendiaWeb' }, { ...ctx, containerId: 'different' }]) {
    assert.equal((await issue(url, {}, invalid)).status, 403);
  }
  for (const target of [url + '?', url + '?a=1', url + '/', url + '#fragment', url.replace('http:', 'https:'), INDEPENDENT_ORIGIN + '/identity']) {
    assert.equal((await issue(target)).status, 404);
  }
  assert.equal((await issue(url, { method: 'GET' })).status, 405);
  assert.equal((await issue(url, { body: 'payload' })).status, 400);
  assert.equal((await issue(url, { headers: { 'Content-Length': '42' } })).status, 400);
  assert.equal(calls, 0);
  for (const count of [1, 2]) {
    const response = await issue(url, { headers: { 'Content-Length': '0' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    assert.deepEqual(await response.json(), { token: 'synthetic.opaque.' + count });
  }
  assert.equal(calls, 2);
});

test('OIDC failures do not reveal token material or provider errors', async () => {
  const ctx = { className: 'AgendiaApi', containerId: 'agendia-api-id' };
  for (const binding of [null, { getToken: async () => { throw new Error('synthetic.private.provider'); } },
    { getToken: async () => '' }, { getToken: async () => ({ token: 'synthetic.private.provider' }) }]) {
    const result = await handleAgendiaData(new Request('http://agendia-data.internal/identity', { method: 'POST' }),
      { ...env, AGENDIA_IDENTITY: binding }, ctx);
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.doesNotMatch(await result.text(), /synthetic|provider|token/i);
  }
});

test('passes only a dedicated inbox key to the independent API', () => {
  const demoKey = Buffer.alloc(32, 17).toString('base64');
  assert.equal(apiEnvironment(env).AGENDIA_INBOX_KEY_BASE64, undefined);
  assert.equal(apiEnvironment({ ...env, AGENDIA_INBOX_KEY_BASE64: demoKey }).AGENDIA_INBOX_KEY_BASE64, demoKey);
  assert.equal(apiEnvironment({ ...env, AGENDIA_SUPPORT_KEY: demoKey, AGENDIA_INBOX_KEY_BASE64: demoKey }).AGENDIA_INBOX_KEY_BASE64, undefined);
  assert.equal(apiEnvironment({ ...env, AGENDIA_SUPPORT_KEY: demoKey }).AGENDIA_INBOX_KEY_BASE64, undefined);
});
