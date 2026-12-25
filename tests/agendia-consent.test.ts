import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryFirestore } from './memoryFirestore';

const business = { id: 'shop', name: 'Negocio Uno', phoneWhatsApp: '573001234567' };
const actor = { uid: 'demo-consent', email: 'demo-consent@example.test' };
const scopes = ['account', 'business_client', 'platform_support'] as const;
const previous = {
  account: '2773d7bda70fa0dbebbfe04b46a71baf2acd849b6096537fd2f5800ed7c1ff11',
  business_client: '42d76908b9308d03e822176370bb42d547a707d8ddadce4b1ae9bf482ec559b2',
  platform_support: '479bce3f5a6ac07a2df7b41001bd5160116938ed884241a8e7bffb5a4ca8c4a3',
};

async function profile(runtime?: string, project?: string) {
  vi.stubEnv('AGENDIA_API_RUNTIME', runtime);
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', project);
  vi.resetModules();
  return { ...await import('@/lib/legal'), ...await import('@/lib/server/consent') };
}
type Profile = Awaited<ReturnType<typeof profile>>;
function decision(api: Profile, scope: typeof scopes[number], expectedRevision: number) {
  const fingerprint = api.consentDocuments(scope, scope === 'business_client' ? business : undefined).fingerprint;
  return {
    scope, action: 'accept' as const, expectedRevision, requestId: 'accept-' + scope + '-' + expectedRevision,
    termsAccepted: true, dataAuthorized: true, fingerprint,
    ...(scope === 'business_client' ? { businessId: business.id } : {}),
    ...(scope === 'account' ? { preauthorization: api.preauthorizeAccount({ fingerprint, termsAccepted: true, dataAuthorized: true }).token } : {}),
  };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('AgendIA consent isolation', () => {
  it('preserves the exact legacy fingerprints and uses identical AgendIA notices on API and UI', async () => {
    const legacy = await profile(undefined, 'sarinbotsaas');
    const api = await profile('independent');
    const ui = await profile(undefined, 'demo-agendia');
    expect(api.legalContact).not.toHaveProperty('phone');
    for (const scope of scopes) {
      const shop = scope === 'business_client' ? business : undefined;
      expect(legacy.consentDocuments(scope, shop).fingerprint).toBe(previous[scope]);
      const doc = api.consentDocuments(scope, shop);
      expect(doc).toEqual(ui.consentDocuments(scope, shop));
      expect(doc.version).not.toBe(legacy.consentDocuments(scope, shop).version);
      expect(doc.fingerprint).not.toBe(previous[scope]);
      expect(doc.termsAcceptance).toContain('AgendIA');
      expect([doc.terms, doc.privacy, doc.termsAcceptance, doc.dataAuthorization, doc.notice].join(' ')).not.toMatch(/SarinBot|WhatsApp|YCloud|314\s*643\s*2135/i);
      if (shop) expect(doc.notice).toContain(shop.phoneWhatsApp);
    }
    const support = api.consentDocuments('platform_support');
    expect(support.purposes).not.toContain('platform_support_text_audio');
    expect(support.dataAuthorization).toContain('texto');
    expect(api.consentDocuments('account').terms).toContain('Sarin Bot');
  });

  it('keeps the business contact and separate decisions for a represented booking', async () => {
    const booking = { subjectKind: 'represented_minor', representativeRole: 'parent', bookingRequestId: 'demo-request' } as const;
    const rules = { configured: true, revision: 1, dataMode: 'health', representedMinorsEnabled: true } as const;
    await profile(undefined, '');
    const original = (await import('@/lib/booking-subject-legal')).bookingSubjectContent(business, booking, rules);
    await profile('independent', 'sarinbotsaas');
    const current = (await import('@/lib/booking-subject-legal')).bookingSubjectContent(business, booking, rules);
    expect(current.version).not.toBe(original.version);
    expect(current.notice).toContain('AgendIA');
    expect(current.notice).not.toContain('SarinBot');
    expect(current.alternative).toContain(business.phoneWhatsApp);
    expect(current.requirements).toEqual({ dataAuthorized: true, sensitiveDataAuthorized: true, representationDeclared: true });
  });

  it('keeps old decisions readable but inactive and requires new explicit decisions in every scope', async () => {
    const { db, rows } = memoryFirestore({ 'businesses/shop': business });
    const legacy = await profile(undefined, 'sarinbotsaas');
    const decisions = scopes.map(scope => decision(legacy, scope, 0));
    for (const input of decisions) await legacy.updateConsent(actor, input, db);
    const before = structuredClone(rows);
    const api = await profile('independent');
    expect(() => api.preauthorizeAccount({ fingerprint: previous.account, termsAccepted: true, dataAuthorized: true })).toThrow();
    for (const input of decisions) {
      const shop = input.scope === 'business_client' ? business : undefined;
      expect(await api.readConsent(actor.uid, input.scope, shop, db)).toMatchObject({
        active: false, revision: 1, receipt: { action: 'accept', documents: { fingerprint: previous[input.scope] } },
      });
      await expect(api.assertConsent(actor.uid, input.scope, shop, db)).rejects.toMatchObject({ status: 428 });
      expect(await api.updateConsent(actor, input, db)).toMatchObject({ active: false, revision: 1 });
      await expect(api.updateConsent(actor, { ...input, requestId: 'stale-' + input.scope, expectedRevision: 1 }, db)).rejects.toMatchObject({ status: 428 });
    }
    expect(rows).toEqual(before);
    const collection = vi.spyOn(db, 'collection');
    vi.stubEnv('PLATFORM_WHATSAPP_PROCESSING_ENABLED', 'true');
    for (const scope of scopes) {
      const input = decision(api, scope, 1);
      expect(await api.updateConsent(actor, input, db)).toMatchObject({ active: true, revision: 2, receipt: { documents: { fingerprint: input.fingerprint } } });
    }
    expect(await api.updateConsent(actor, { scope: 'platform_support', requestId: 'withdraw-support', expectedRevision: 2, action: 'revoke' }, db)).toMatchObject({ active: false, revision: 3 });
    expect(collection.mock.calls.some(([name]) => name.startsWith('platformWhatsApp'))).toBe(false);
    for (const [path, row] of before) if (path.startsWith('serverSettings/consent_receipt_')) expect(rows.get(path)).toEqual(row);
  });
});
