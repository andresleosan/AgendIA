import assert from 'node:assert/strict';
import test from 'node:test';
import { publicFirebase, verifyIndependent } from '../../scripts/agendia-independent.mjs';
import { handleRequest, INDEPENDENT_ORIGIN as origin, PUBLIC_ORIGIN as previous } from '../worker.mjs';

test('the independent release rejects shared Firebase credentials and isolates the client', async () => {
  await verifyIndependent();
  const input = {
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'agendia-als', NEXT_PUBLIC_FIREBASE_API_KEY: 'AIza' + 'a'.repeat(35),
    NEXT_PUBLIC_FIREBASE_APP_ID: '1:334150154375:web:abcde', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'agendia-als.firebaseapp.com',
  };
  assert.deepEqual(publicFirebase({ ...input, AGENDIA_ADMIN_UID: 'synthetic' }), input);
  for (const key of Object.keys(input)) assert.throws(() => publicFirebase({ ...input, [key]: 'shared' }));
});

test('never forwards requests, redirect targets or origins between the two projects', async () => {
  const service = { async fetch(request) {
    assert.equal(request.headers.get('Host'), new URL(origin).host);
    assert.equal(request.headers.get('X-Forwarded-Host'), new URL(origin).host);
    if (request.url.endsWith('/dashboard')) return Response.redirect(previous + '/dashboard');
    return new Response('ok');
  } };
  const env = { AGENDIA_PUBLIC_ORIGIN: origin, AGENDIA_PROFILE: 'independent', AGENDIA_WEB: service, AGENDIA_API: service };
  assert.equal((await handleRequest(new Request(origin + '/api/session'), env)).status, 200);
  assert.equal((await handleRequest(new Request(previous + '/api/session'), env)).status, 404);
  assert.equal((await handleRequest(new Request(origin + '/api/session', { headers: { Origin: previous } }), env)).status, 403);
  assert.equal((await handleRequest(new Request(origin + '/dashboard'), env)).status, 503);
  assert.equal((await handleRequest(new Request(origin + '/identity'), env)).status, 404);
});