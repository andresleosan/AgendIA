import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestTeamAccess, decideTeamAccess } from '@/lib/server/business-team';
import { readTeamAssignedAgenda } from '@/lib/server/team-agenda';
import { readAvailability } from '@/lib/server/bookings';
import { createBookingProposal } from '@/lib/server/booking-proposals';
import type { Database } from '@/lib/storage/types';
import type { ResourceSchedulePolicy } from '@/lib/resource-schedules';
import { memoryFirestore } from './memoryFirestore';
import { teamFixture, teamNow } from './business-team-contract';
import { scheduleNow, seedScheduleFixture } from './resource-schedules-fixture';
import { acceptSyntheticConsent } from './consent-fixtures';

const dateKey = '2030-01-07';
const admin = { uid: 'demo-platform-admin' };
beforeEach(() => {
  vi.stubEnv('SARIN_TEAM_ACCESS_ENABLED', 'true');
  vi.stubEnv('SUPERADMIN_UID', admin.uid);
  vi.spyOn(Date, 'now').mockReturnValue(teamNow);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('checks the live assignment even after a successful read and an owner-initiated revocation', async () => {
  const db = memoryFirestore().db as unknown as Database;
  const first = await teamFixture(db);
  const second = await teamFixture(db, 'demo-other-business', { uid: 'demo-other-owner' });
  const { owner, business, member, request } = first;
  const { current } = await requestTeamAccess(member, request, db);
  await decideTeamAccess(owner, business.id, current.membershipId, {
    action: 'approve', expectedTeamRevision: 1, expectedMembershipRevision: 1,
    requestId: 'approve-local', resourceId: 'demo-chair',
  }, db);
  const view = () => readTeamAssignedAgenda(member, business.id, dateKey, db);
  await expect(view()).resolves.toMatchObject({ membershipRevision: 2, resource: { id: 'demo-chair' } });
  // The same resource ID on another business cannot confer access.
  await expect(readTeamAssignedAgenda(member, second.business.id, dateKey, db)).rejects.toMatchObject({ status: 403 });
  for (const person of [admin, owner, second.owner]) {
    await expect(readTeamAssignedAgenda(person, business.id, dateKey, db)).rejects.toMatchObject({ status: 403 });
  }
  const revoke = { action: 'revoke' as const, expectedTeamRevision: 2, expectedMembershipRevision: 2, requestId: 'revoke-local' };
  await expect(decideTeamAccess(admin, business.id, current.membershipId, revoke, db)).rejects.toMatchObject({ status: 403 });
  await expect(view()).resolves.toMatchObject({ membershipRevision: 2 });
  await decideTeamAccess(owner, business.id, current.membershipId, revoke, db);
  await expect(view()).rejects.toMatchObject({ status: 403, code: 'TEAM_AGENDA_DENIED' });
});

it('limits a 30 + 15 minute booking to the whole shift, subtracts leave and rechecks archived resources', async () => {
  vi.mocked(Date.now).mockReturnValue(scheduleNow);
  const db = memoryFirestore().db as unknown as Database;
  const { owner, business, ref, policyRef } = await seedScheduleFixture(db);
  await acceptSyntheticConsent(db, owner.uid, business);
  const policy: ResourceSchedulePolicy = {
    version: 1, businessId: business.id, revision: 1, updatedAt: scheduleNow,
    rules: {
      weekly: [], exceptions: [{ resourceId: 'a', dateKey, day: {
        isOpen: true, intervals: [{ start: '09:30', end: '11:45' }],
      } }],
      closures: [{ id: 'short-leave', scope: 'resource', resourceId: 'a', label: '',
        fromDateKey: dateKey, throughDateKey: dateKey, interval: { start: '10:15', end: '11:00' } }],
    },
  };
  await policyRef.set(policy);
  const times = (id: string) => readAvailability(business, dateKey, 's', id, db);
  expect((await times('a'))[0].slots).toEqual(['09:30', '11:00']);
  expect((await times('b'))[0].slots).toContain('10:15');
  const offer = (time: string) => createBookingProposal(owner, business.id, {
    dateKey, startTimeStr: time, resourceId: 'a', serviceId: 's',
  }, 'test-shift-' + time.replace(':', ''), db);
  for (const start of ['09:15', '09:45', '10:15', '10:45', '11:15']) {
    await expect(offer(start)).rejects.toMatchObject({ status: 409 });
  }
  await ref.set({ ...business, resources: business.resources.map(r => r.id === 'a' ? { ...r, active: false } : r) });
  expect(await times('a')).toEqual([]);
  await expect(offer('09:30')).rejects.toMatchObject({ status: 400 });
  expect((await times('b'))[0].slots).toContain('09:30');
});
