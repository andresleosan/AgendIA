import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { apiEnvironment, handleAgendiaData, handleApiRequest } from '../src/agendia-runtime.ts';
import { handleUiRequest } from '../src/agendia-router.ts';
import { handleRequest, PUBLIC_ORIGIN } from '../../pages-gateway/worker.mjs';

const request = (path, options) => new Request(PUBLIC_ORIGIN + path, options);
const env = {
  AGENDIA_DB: {}, AGENDIA_FILES: {}, AGENDIA_API_CONTAINER: { idFromName: name => name + '-id' },
  AGENDIA_PUBLIC_ORIGIN: PUBLIC_ORIGIN, AGENDIA_FIREBASE_PROJECT_ID: 'agendia-fixture',
  AGENDIA_FIREBASE_CLIENT_EMAIL: 'api@agendia-fixture.iam.gserviceaccount.com',
  AGENDIA_FIREBASE_PRIVATE_KEY: 'synthetic-only',
};
const config = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));

test('independent Pages, private API and storage have their own bindings and no scheduled sends', () => {
  const worker = config('../wrangler.agendia-api.jsonc'), pages = config('../../wrangler.agendia.jsonc');
  assert.equal(worker.name, 'agendia-api');
  assert.equal(worker.vars.AGENDIA_FIREBASE_PROJECT_ID, 'agendia-als');
  for (const key of ['AGENDIA_ADMIN_UID', 'AGENDIA_FIREBASE_CLIENT_EMAIL', 'AGENDIA_FIREBASE_PRIVATE_KEY']) {
    assert.equal(Object.hasOwn(worker.vars, key), false);
  }
  assert.equal(pages.vars.AGENDIA_FIREBASE_PROJECT_ID, undefined);
  assert.equal(worker.workers_dev || worker.preview_urls, false);
  assert.equal(worker.triggers, undefined);
  assert.deepEqual(worker.d1_databases.map(db => [db.binding, db.database_name, db.migrations_dir]), [['AGENDIA_DB', 'agendia-data', 'migrations-agendia']]);
  assert.deepEqual(worker.r2_buckets, [{ binding: 'AGENDIA_FILES', bucket_name: 'agendia-files' }]);
  assert.deepEqual(pages.services, [{ binding: 'AGENDIA_API', service: 'agendia-api' }, { binding: 'AGENDIA_WEB', service: 'agendia-web' }]);
  assert.equal(pages.vars.AGENDIA_PROFILE, 'independent');
  assert.equal(config('../../wrangler.jsonc').vars.AGENDIA_PROFILE, undefined);
});

test('a missing secret, foreign identity or shared binding cannot start the API', async () => {
  for (const extra of [{ AGENDIA_FIREBASE_PRIVATE_KEY: '' }, { AGENDIA_FIREBASE_PROJECT_ID: 'sarinbotsaas', AGENDIA_FIREBASE_CLIENT_EMAIL: 'test@sarinbotsaas.iam.gserviceaccount.com' }, { AGENDIA_FIREBASE_PROJECT_ID: 'foreign' }, { SARIN_DB: {} }, { SUPERADMIN_UID: 'legacy' }, { AGENDIA_FILES: null }]) {
    assert.equal((await handleApiRequest(request('/api/session'), { ...env, ...extra }, () => assert.fail())).status, 503);
  }
  const actual = apiEnvironment({ ...env, WHATSAPP_ENABLED: 'true', DEEPSEEK_API_KEY: 'old', FIREBASE_ADMIN_PROJECT_ID: 'old' });
  assert.equal(actual.FIREBASE_ADMIN_PROJECT_ID, env.AGENDIA_FIREBASE_PROJECT_ID);
  assert.equal(actual.AGENDIA_API_RUNTIME, 'independent');
  assert.equal(actual.SARIN_DATA_BACKEND, 'd1');
  for (const name of ['WHATSAPP_ENABLED', 'ADMIN_PAYMENT_ACTION_KEY', 'DEEPSEEK_API_KEY', 'SUPERADMIN_UID', 'AGENDIA_ADMIN_UID']) assert.ok(!(name in actual));
});

test('gateway only reaches authorized UI and API routes and preserves bearer credentials', async () => {
  const visits = [];
  const service = name => ({ fetch: async req => {
    visits.push(name);
    assert.equal(req.headers.get('x-agendia-admin'), null);
    assert.equal(req.headers.get('cookie'), null);
    if (name === 'api') assert.equal(req.headers.get('authorization'), 'Bearer synthetic');
    return new Response(name);
  } });
  const bindings = {
    AGENDIA_PUBLIC_ORIGIN: PUBLIC_ORIGIN, AGENDIA_PROFILE: 'independent',
    AGENDIA_API: { fetch: req => handleApiRequest(req, env, () => service('api')) },
    AGENDIA_WEB: { fetch: req => handleUiRequest(req, () => service('web')) },
  };
  for (const [path, method, name] of [['/admin/agendia','GET','web'],['/dashboard','GET','web'],['/api/session','GET','api'],['/api/admin','GET','api'],['/api/admin/payment-accounts','PATCH','api'],['/api/admin/booking-data-policy','PATCH','api'],['/api/admin/platform-support/conversations/abc/messages','POST','api'],['/api/businesses/a/availability','POST','api']]) {
    const result = await handleRequest(request(path, { method, headers: { authorization: 'Bearer synthetic', 'x-agendia-admin': 'yes', cookie: 'test=x', origin: PUBLIC_ORIGIN } }), bindings);
    assert.equal(await result.text(), name);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  const count = visits.length;
  for (const path of ['/admin', '/api/admin/users', '/api/%61dmin', '/api/internal/run', '/api/platform-whatsapp/link', '/api/admin/platform-support/notifications', '/api/whatsapp/webhook']) {
    assert.equal((await handleRequest(request(path), bindings)).status, 404);
    assert.equal((await handleApiRequest(request(path), env, () => assert.fail())).status, 404);
  }
  assert.equal((await handleRequest(request('/api/admin', { method: 'POST' }), bindings)).status, 404);
  assert.equal((await handleRequest(request('/api/admin', { headers: { Origin: 'https://example.org' } }), bindings)).status, 403);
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

test('passes only a dedicated inbox key to the independent API', () => {
  const demoKey = Buffer.alloc(32, 17).toString('base64');
  assert.equal(apiEnvironment(env).AGENDIA_INBOX_KEY_BASE64, undefined);
  assert.equal(apiEnvironment({ ...env, AGENDIA_INBOX_KEY_BASE64: demoKey }).AGENDIA_INBOX_KEY_BASE64, demoKey);
  assert.equal(apiEnvironment({ ...env, AGENDIA_SUPPORT_KEY: demoKey, AGENDIA_INBOX_KEY_BASE64: demoKey }).AGENDIA_INBOX_KEY_BASE64, undefined);
  assert.equal(apiEnvironment({ ...env, AGENDIA_SUPPORT_KEY: demoKey }).AGENDIA_INBOX_KEY_BASE64, undefined);
});
