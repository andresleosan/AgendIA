import { expect, it } from 'vitest';
import { classifyBackupDocument } from '../scripts/lib/recovery-classification.mjs';
import { isDataPath } from '../shared/data-protocol';

it('retains a private bounded manual operation receipt without fields for a fictitious client', () => {
  const path = 'businesses/demo-shop/manualAppointmentOperations/demo-operation';
  const proof = { version: 1, businessId: 'demo-shop', actorUid: 'demo-owner', appointmentId: 'demo-appointment',
    requestId: 'demo-request', reviewed: true, reviewKey: 'a'.repeat(64), recordedAt: 1800000000000,
    serviceId: 'demo-service', resourceId: 'demo-chair', dateKey: '2030-01-07', startTimeStr: '10:00' };
  expect(isDataPath(path, true)).toBe(true);
  expect(isDataPath('users/demo/manualAppointmentOperations/demo-operation', true)).toBe(false);
  expect(classifyBackupDocument(path, proof, 1800000000001)).toMatchObject({ kind: 'retain', data: proof });
  for (const extra of [{ businessId: 'demo-other' }, { client: { uid: 'demo' } }, { reviewed: false }, { reviewKey: null }]) {
    expect(() => classifyBackupDocument(path, { ...proof, ...extra }, 1800000000001)).toThrow();
  }
});
