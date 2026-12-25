import { expect, it } from 'vitest';
import { classifyBackupDocument } from '../scripts/lib/recovery-classification.mjs';
import { isDataPath } from '../shared/data-protocol';

it('retains a catalog operation only in its own business, with the exact successor revision', () => {
  const path = 'businesses/demo-shop/catalogOperations/demo-operation';
  const receipt = {
    version: 1, businessId: 'demo-shop', actorUid: 'demo-owner', serviceId: 'demo-service',
    requestId: 'catalog-request', expectedRevision: 0, appliedRevision: 1, recordedAt: 1800000000000,
  };
  expect(isDataPath(path, true)).toBe(true);
  expect(isDataPath('publicBusinesses/demo-shop/catalogOperations/demo-operation', true)).toBe(false);
  for (const action of ['archive', 'restore']) {
    const proof = { ...receipt, action };
    const check = (extra = {}) => classifyBackupDocument(path, { ...proof, ...extra }, 1800000000001);
    expect(check()).toMatchObject({ kind: 'retain', data: proof });
    for (const extra of [{ businessId: 'elsewhere' }, { action: 'delete' }, { appliedRevision: 3 }, { note: 'private' }]) {
      expect(() => check(extra)).toThrow();
    }
  }
});
