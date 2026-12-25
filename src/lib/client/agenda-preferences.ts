import { z } from 'zod';

const preference = z.object({
  mode: z.enum(['day', 'week']),
  resourceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).nullable(),
}).strict();
type Preference = z.infer<typeof preference>;
const storageKey = (uid: string, businessId: string) => 'agendia.agenda.v1.' + JSON.stringify([uid, businessId]);

export function readAgendaPreference(uid: string, businessId: string): Preference | null {
  if (!uid || !businessId) return null;
  try {
    const value = localStorage.getItem(storageKey(uid, businessId));
    return value ? preference.parse(JSON.parse(value)) : null;
  } catch { return null; }
}

export function saveAgendaPreference(uid: string, businessId: string, value: Preference) {
  if (!uid || !businessId) return;
  try {
    localStorage.setItem(storageKey(uid, businessId), JSON.stringify(preference.parse(value)));
  } catch { /* Calendar controls remain usable when browser storage is unavailable. */ }
}
