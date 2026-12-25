import assert from 'node:assert/strict';
import test from 'node:test';
import { PUBLIC_ORIGIN, isCommercialApiRequest, isAgendiaApiRequest } from '../worker.mjs';

test('leaves the inbox and cancellation proof outside the transition API', () => {
  for (const [path, allowed] of [['inbox', ['GET','POST']], ['catalog', ['GET','PATCH']], ['manual-appointments', ['GET','POST']], ['appointments/demo-appointment/cancellation',['GET']], ['appointments/demo-appointment/visit',['PATCH']]]) {
    for (const method of ['GET','POST','PUT','DELETE','PATCH']) {
      const request = new Request(PUBLIC_ORIGIN + '/api/businesses/demo-shop/' + path,{method});
      assert.equal(isAgendiaApiRequest(request),allowed.includes(method));
      assert.equal(isCommercialApiRequest(request), false);
      request.headers.set('Next-Action','demo');
      assert.equal(isAgendiaApiRequest(request),false);
    }
  }
});
