import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isDataPath } from '../shared/data-protocol';
import { classifyBackupDocument } from '../scripts/lib/recovery-classification.mjs';
const fixture = vi.hoisted(() => ({
  read: vi.fn(), act: vi.fn(), ack: vi.fn(), user: vi.fn(), independent: vi.fn(),
}));
vi.mock('@/lib/server/business-inbox', () => ({
  readBusinessInbox: fixture.read, actOnBusinessInbox: fixture.act, acknowledgeInboxMessage: fixture.ack,
}));
vi.mock('@/lib/server/auth', () => ({ independentApi: fixture.independent, requireUser: fixture.user }));
import { GET, POST } from '@/app/api/businesses/[id]/inbox/route';
import { HttpError } from '@/lib/server/http';
const thread = { id:'demo-thread', state:'assistant', createdAt:1000, updatedAt:2500, expiresAt:100000, revision:2 };
const ctx = { params: Promise.resolve({ id:'demo-shop' }) };
const url = 'https://demo.invalid/api/businesses/demo-shop/inbox';
const send = { kind:'send', threadId:thread.id, requestId:'demo-message', text:'Hola', expectedRevision:1 };
const post = (data:unknown) => POST(new Request(url,{ method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify(data) }),ctx);
beforeEach(() => {
  vi.resetAllMocks();
  fixture.independent.mockReturnValue(true);
  fixture.user.mockResolvedValue({uid:'demo-user'});
  fixture.read.mockResolvedValue({ threads:[], thread, messages:[], nextBefore:null, nextCursor:null });
  fixture.act.mockResolvedValue({ thread, replayed:false });
});
afterEach(() => { vi.restoreAllMocks(); });
it('authenticates before reading and does not send malformed, duplicate or private fields to the domain', async () => {
  for (const query of ['?role=client&role=owner','?role=client&uid=other','?role=owner&before=12', '?role=client&cursor=other', '?role=client&threadId=demo-thread&before=Infinity']) {
    expect((await GET(new Request(url+query),ctx)).status).toBe(400);
  }
  for (const body of [{ ...send, actor:'owner' }, { ...send, text:' ' }, {kind:'open',noticeVersion:1,requestId:'demo-request',accepted:false}]) {
    expect((await post(body)).status).toBe(400);
  }
  fixture.user.mockRejectedValue(new HttpError(401,'Inicia sesión.'));
  expect((await post(send)).status).toBe(401);
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.act).not.toHaveBeenCalled();
});
it('restricts this API to the independent profile and scoped reads without caching', async () => {
  fixture.independent.mockReturnValueOnce(false);
  expect((await post(send)).status).toBe(404);
  const response = await GET(new Request(url+'?role=client&threadId=demo-thread&before=21'),ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(fixture.read).toHaveBeenCalledWith({uid:'demo-user'},'demo-shop',{role:'client',threadId:thread.id,before:21});
});
it('preserves a saved message when a late assistant acknowledgement becomes unavailable', async () => {
  fixture.ack.mockRejectedValue(new Error('demo-unavailable'));
  const result = await post(send);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ thread, replayed:false });
  expect(fixture.ack).toHaveBeenCalledWith('demo-shop',thread.id,2);
  fixture.act.mockResolvedValueOnce({ thread, replayed:true });
  await post(send);
  fixture.act.mockResolvedValueOnce({ thread:{...thread,state:'owner'},replayed:false });
  await post(send);
  expect(fixture.ack).toHaveBeenCalledTimes(1);
});
it('keeps private inbox ciphertext, access proofs and operations out of backups', () => {
  for (const collection of ['inboxThreads','inboxMessages','inboxOperations']) {
    const path = 'businesses/demo-shop/'+collection+'/demo-inbox';
    expect(isDataPath(path,true)).toBe(true);
    expect(isDataPath('users/other/'+collection+'/demo-inbox',true)).toBe(false);
    const result = classifyBackupDocument(path,{ privateValue:'demo-secret' },1000);
    expect(result).toMatchObject({kind:'exclude',data:null});
    expect(JSON.stringify(result)).not.toContain('demo-secret');
  }
});
