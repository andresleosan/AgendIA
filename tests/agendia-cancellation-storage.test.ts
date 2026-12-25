import { expect, it } from 'vitest';
import { isDataPath } from '../shared/data-protocol';
import { classifyBackupDocument } from '../scripts/lib/recovery-classification.mjs';

it('retains structured cancellation evidence only under its business and excludes free text', () => {
  const path = 'businesses/demo-business/cancellationEvents/demo-event';
  const receipt = {
    version: 1, businessId: 'demo-business', appointmentId: 'demo-appointment', actorUid: 'demo-owner',
    requestId: 'demo-request', reviewed: true, reason: 'client_requested',
    expectedStartAt: 1900000000000, expectedAttendanceRevision: 0, expectedRescheduleRevision: 1, recordedAt: 1800000000000,
  };
  expect(isDataPath(path, true)).toBe(true);
  expect(isDataPath('users/demo-user/cancellationEvents/demo-event', true)).toBe(false);
  expect(classifyBackupDocument(path, receipt, 1850000000000)).toMatchObject({ kind: 'retain', data: receipt });
  for (const bad of [{ reason: 'other' }, { note: 'demo' }, { reviewed: false }, { businessId: 'demo-foreign' }]) {
    expect(() => classifyBackupDocument(path, { ...receipt, ...bad }, 1850000000000)).toThrow();
  }
});
