import assert from 'node:assert/strict';
import test from 'node:test';
import { isUiRequest, isAgendiaApiRequest, PUBLIC_ORIGIN } from '../worker.mjs';

const request = (path, method = 'GET') => new Request(PUBLIC_ORIGIN + path, { method });

test('allows the owner time editor and only its reviewed read and write methods', () => {
  const rules = '/api/businesses/demo-shop/booking-time-rules';
  assert.ok(isUiRequest(request('/dashboard/booking-rules')));
  assert.ok(isUiRequest(request('/dashboard/manual-appointment')));
  assert.equal(isUiRequest(request('/dashboard/manual-appointment/admin')), false);
  assert.equal(isUiRequest(request('/dashboard/booking-rules/admin')), false);
  for (const method of ['GET', 'PUT']) assert.ok(isAgendiaApiRequest(request(rules, method)));
  assert.ok(isAgendiaApiRequest(request(rules + '/summary')));
  for (const method of ['PUT', 'POST', 'DELETE']) assert.equal(isAgendiaApiRequest(request(rules + '/summary', method)), false);
  assert.equal(isAgendiaApiRequest(request(rules, 'PATCH')), false);
});

test('accepts only the exact catalog page', () => {
  assert.ok(isUiRequest(request('/dashboard/catalog')));
  assert.equal(isUiRequest(request('/dashboard/catalog/admin')), false);
});
