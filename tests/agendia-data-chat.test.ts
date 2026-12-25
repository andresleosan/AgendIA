import { afterEach, expect, it, vi } from 'vitest';
import { withAgendiaTestStorage } from '../scripts/agendia-data-local.mjs';
import { createCloudflareDatabase, type DataTransport } from '@/lib/storage/database';
import { BOOKING_ADMISSION_RELEASE } from '@/lib/booking-admission-release';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { getResponseQuota } from '@/lib/server/response-quota';
import { runSarinChat } from '@/lib/server/chat';
import { ownerRescheduleBusiness as business, ownerRescheduleNow as now, seedOwnerRescheduleScenario } from './owner-rescheduling-contract';

const state = vi.hoisted(() => {
  vi.stubEnv('AGENDIA_API_RUNTIME', 'independent');
  vi.stubEnv('SARIN_CHAT_PROVIDER', 'ollama');
  return { db: null as unknown, reply: vi.fn() };
});
vi.mock('@/lib/firebase/admin', () => ({ getAdminDb: () => state.db }));
vi.mock('@/lib/sarin/engine', async original => ({
  ...await original<typeof import('@/lib/sarin/engine')>(),
  completeChat: async (_messages: unknown, _tools: unknown, options: {
    beforeDispatch?: (context: { provider: 'ollama'; providerCallId: null }) => Promise<void>;
  }) => {
    await options.beforeDispatch?.({ provider: 'ollama', providerCallId: null });
    return state.reply();
  },
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('answers a web question as Sarin Bot on independent D1 and uses one quota unit across retries', async () => {
  expect(BOOKING_ADMISSION_RELEASE).toBe('enforce');
  await withAgendiaTestStorage(async (execute: DataTransport) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const db = createCloudflareDatabase(execute);
    state.db = db;
    await seedOwnerRescheduleScenario(db);
    await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
      version: 2, businessId: business.id, revision: 1, dataMode: 'general', representedMinorsEnabled: false,
      status: 'active', origin: 'admin', updatedBy: 'demo-admin', updatedAt: now, reason: 'demo', declaration: null,
    });
    state.reply.mockResolvedValue({
      role: 'assistant', content: null, tool_calls: [{
        id: 'demo-call', type: 'function',
        function: { name: 'interpretar_solicitud', arguments: JSON.stringify({ intent: 'services', selection: {} }) },
      }],
    });
    const request = {
      user: { uid: 'demo-client' },
      body: { mode: 'sarin_client' as const, tenantId: business.id, requestId: 'demo-agendia-local',
        messages: [{ role: 'user' as const, content: '¿Qué servicios ofrecen?' }] },
    };
    const answer = await runSarinChat(request);
    expect(answer.reply).toContain(business.services[0].name);
    expect(await runSarinChat(request)).toEqual(answer);
    clock.mockReturnValue(now + 16 * 60_000);
    await expect(runSarinChat(request)).rejects.toMatchObject({ code: 'REQUEST_ALREADY_COMPLETED' });
    expect(state.reply).toHaveBeenCalledOnce();
    expect((await getResponseQuota(business.id, db)).currentPeriod).toMatchObject({ usedResponses: 1, reservedResponses: 0 });
    expect((await db.collection('responseQuotaReceipts').get()).size).toBe(1);
    expect((await db.collection('whatsappOutbox').get()).size).toBe(0);
  });
}, 45_000);
