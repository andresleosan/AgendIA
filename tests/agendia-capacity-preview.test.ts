import { describe, expect, it } from 'vitest';
import {
  previewCapacity, type CapacityOccurrence, type CapacityPart, type CapacityState,
} from '@/lib/capacity-preview';

const day = Date.parse('2030-01-07T08:00:00-05:00');
const at = (minute: number) => day + minute * 60_000;
const interval = (start: number, end: number) => ({ startAt: at(start), endAt: at(end) });
const base: CapacityState = {
  businessId: 'demo-shop', revision: 7, occurrences: [],
  resources: ['room', 'instructor', 'equipment'].map(id => ({
    id, capacity: id === 'room' ? 3 : 6, windows: [interval(0, 240), interval(300, 480)],
  })),
};
const service = (start: number, resources = ['room'], bufferMinutes = 0): CapacityPart => ({
  kind: 'individual', serviceId: 'demo-session', resourceIds: resources, ...interval(start, start + 30), bufferMinutes,
});
const block = (start: number, end: number, id: string): CapacityPart => ({
  kind: 'block', resourceIds: [id], ...interval(start, end),
});
const group = (seats: number, capacity = 4) => ({
  ...interval(60, 120), kind: 'group' as const, serviceId: 'demo-class', sessionId: 'demo-class-1',
  resourceIds: ['instructor', 'room'], bufferMinutes: 15, capacity, seats,
});
const item = (id: string, ...parts: CapacityPart[]): CapacityOccurrence => ({ id, parts });
const version = (state: CapacityState) => ({ businessId: state.businessId, expectedRevision: state.revision });
const reserve = (state: CapacityState, ...occurrences: CapacityOccurrence[]) =>
  previewCapacity(state, { ...version(state), kind: 'reserve', occurrences });

describe('isolated capacity preview', () => {
  it('checks every resource of a package and keeps it atomic when its last part hits a block', () => {
    const start = reserve(base, item('maintenance', block(60, 90, 'equipment')));
    const first = service(0, ['room', 'instructor']);
    const second = service(45, ['room', 'equipment']);
    expect(() => reserve(start, item('bundle', first, second))).toThrow('OVERLAP');
    expect(start.occurrences.map(row => row.id)).toEqual(['maintenance']);
    expect(start.revision).toBe(8);
    const valid = reserve(start, item('bundle', first, service(90, ['room', 'equipment'])));
    expect(valid.revision).toBe(9);
    expect(valid.occurrences[1].parts).toHaveLength(2);
    expect(() => reserve(valid, item('other', service(15, ['instructor'])))).toThrow('OVERLAP');
    expect(reserve(valid, item('other', service(15, ['equipment']))).occurrences).toHaveLength(3);
  });

  it('requires a sequential package and retains cleanup on its original resource', () => {
    const first = service(0, ['room'], 15);
    expect(() => reserve(base, item('bundle', first, service(15, ['equipment'])))).toThrow('OVERLAP');
    expect(() => reserve(base, item('bundle', first, service(30)))).toThrow('OVERLAP');
    const state = reserve(base, item('bundle', first, service(30, ['equipment'])));
    expect(() => reserve(state, item('block', block(44, 45, 'room')))).toThrow('OVERLAP');
    expect(reserve(state, item('next', service(45))).revision).toBe(9);
    expect(() => reserve(base, item('late', service(210, ['room'], 1)))).toThrow('UNAVAILABLE');
  });

  it('shares only identical sessions and enforces both the session and smallest resource capacities', () => {
    const state = reserve(base, item('party-a', group(2)));
    const filled = reserve(state, item('party-b', { ...group(1), resourceIds: ['room', 'instructor'] }));
    expect(() => reserve(filled, item('party-c', group(1)))).toThrow('CAPACITY');
    const limited = reserve(base, item('a', group(2, 2)));
    expect(() => reserve(limited, item('b', group(1, 2)))).toThrow('CAPACITY');
    expect(() => reserve(state, item('b', { ...group(1), ...interval(75, 135) }))).toThrow('SESSION_MISMATCH');
    expect(() => reserve(state, item('b', { ...group(1), sessionId: 'another-class' }))).toThrow('OVERLAP');
    expect(() => reserve(state, item('b', service(75)))).toThrow('OVERLAP');
    expect(() => reserve(state, item('b', service(120)))).toThrow('OVERLAP');
    expect(reserve(state, item('b', service(135))).revision).toBe(9);
  });

  it('rejects incompatible group metadata even when the requested seats would fit', () => {
    const state = reserve(base, item('a', group(1)));
    for (const altered of [{ serviceId: 'other' }, { resourceIds: ['equipment'] }, { bufferMinutes: 0 }, { capacity: 5 }]) {
      expect(() => reserve(state, item('b', { ...group(1), ...altered }))).toThrow('SESSION_MISMATCH');
    }
    for (const seats of [0, -1, 1.5]) expect(() => reserve(base, item('bad', group(seats)))).toThrow('INVALID');
  });

  it('moves one occurrence with all of its parts, leaving its series and original snapshot unchanged', () => {
    const first = { ...item('a', service(0), service(45)), seriesId: 'weekly' };
    const second = { ...item('b', service(150), service(195)), seriesId: 'weekly' };
    const series = reserve(base, first, second);
    const move = { ...version(series), kind: 'moveOne' as const, seriesId: 'weekly', occurrenceId: 'a', startAt: at(300) };
    const next = previewCapacity(series, move);
    expect(next.occurrences[0].parts).toEqual([service(300), service(345)]);
    expect(next.occurrences[1]).toEqual(second);
    expect(series.occurrences).toEqual([first, second]);
    expect(() => previewCapacity(series, { ...move, startAt: at(105) })).toThrow('OVERLAP');
    expect(() => previewCapacity(series, { ...move, seriesId: 'other' })).toThrow('OCCURRENCE_NOT_FOUND');
    expect(() => previewCapacity(next, move)).toThrow('STALE');
    expect(() => reserve(base, first, { ...second, parts: [service(230)] })).toThrow('UNAVAILABLE');
    expect(base.occurrences).toEqual([]);
  });

  it('checks schedule changes against reserved time, then invalidates previews from the prior version', () => {
    const busy = reserve(base, item('a', service(0, ['room'], 15)));
    const change = { ...version(busy), kind: 'availability' as const, resourceId: 'room', windows: [interval(0, 45)] };
    expect(() => previewCapacity(busy, { ...change, windows: [interval(0, 44)] })).toThrow('UNAVAILABLE');
    expect(() => previewCapacity(busy, { ...change, windows: [] })).toThrow('UNAVAILABLE');
    const revised = previewCapacity(busy, change);
    expect(revised.revision).toBe(busy.revision + 1);
    expect(revised.occurrences).toEqual(busy.occurrences);
    expect(() => reserve(revised, item('new', service(45)))).toThrow('UNAVAILABLE');
    expect(() => previewCapacity(revised, { ...version(busy), kind: 'reserve', occurrences: [item('new', service(45))] })).toThrow('STALE');
    expect(() => previewCapacity(revised, { ...change, ...version(revised), businessId: 'other' })).toThrow('SCOPE');
  });

  it('rejects duplicate identifiers, invalid resources and overlapping availability', () => {
    expect(() => reserve(base, item('a', service(0, ['missing'])))).toThrow('UNKNOWN_RESOURCE');
    expect(() => reserve(base, item('a', service(0, ['room', 'room'])))).toThrow('INVALID');
    expect(() => reserve(base, item('a', service(0, ['room'], -1)))).toThrow('INVALID');
    expect(() => reserve(base, item('a'))).toThrow('INVALID');
    const state = reserve(base, item('a', service(0)));
    expect(() => reserve(state, item('a', service(60)))).toThrow('INVALID');
    expect(() => previewCapacity(base, {
      ...version(base), kind: 'availability', resourceId: 'room', windows: [interval(0, 90), interval(60, 120)],
    })).toThrow('INVALID');
  });
});
