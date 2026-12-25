import assert from 'node:assert/strict';
import test from 'node:test';
import { isAgendiaApiRequest, PUBLIC_ORIGIN } from '../worker.mjs';

test('only the scoped owner receipt lookup reaches the independent API', () => {
  const path = PUBLIC_ORIGIN + '/api/businesses/demo-shop/appointments/demo-slot/cancellation';
  const read = (method = 'GET', suffix = '') => isAgendiaApiRequest(new Request(path + suffix, { method }));
  assert.ok(read('GET', '?requestId=demo-cancel-01'));
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(read(method), false);
  assert.equal(read('GET', '/events'), false);
});
