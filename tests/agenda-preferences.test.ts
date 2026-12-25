import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readAgendaPreference, saveAgendaPreference } from '@/lib/client/agenda-preferences';

const rows = new Map<string, string>();
beforeEach(() => {
  rows.clear();
  vi.stubGlobal('localStorage', { getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value) });
});
afterEach(() => { vi.unstubAllGlobals(); });
it('remembers only the view and resource selected by the same user for the same business on this device', () => {
  const value = { mode: 'week' as const, resourceId: 'demo-chair' };
  saveAgendaPreference('owner', 'demo-shop', value);
  expect(readAgendaPreference('owner', 'demo-shop')).toEqual(value);
  expect(readAgendaPreference('other', 'demo-shop')).toBeNull();
  expect(readAgendaPreference('owner', 'other-shop')).toBeNull();
  expect(JSON.parse([...rows.values()][0])).toEqual(value);
  saveAgendaPreference('owner', 'demo-shop', { mode: 'day', resourceId: null });
  expect(readAgendaPreference('owner', 'demo-shop')).toEqual({ mode: 'day', resourceId: null });
});
it('does not break navigation when storage is corrupt, disabled or the session is missing', () => {
  saveAgendaPreference('', 'demo-shop', { mode: 'day', resourceId: null });
  expect(rows.size).toBe(0);
  vi.stubGlobal('localStorage', { getItem: () => '{"mode":"agenda","resourceId":[]}', setItem: () => { throw Error(); } });
  expect(readAgendaPreference('owner', 'demo-shop')).toBeNull();
  expect(() => saveAgendaPreference('owner', 'demo-shop', { mode: 'week', resourceId: null })).not.toThrow();
});
