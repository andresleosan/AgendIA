/**
 * Acceptance model only. Inputs are local, fully expanded occurrences and effective
 * windows in epoch milliseconds. No scheduler, routes or persistence use this model.
 */
import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const instant = z.number().int().safe().nonnegative();
const count = z.number().int().safe().positive();
const interval = z.object({ startAt: instant, endAt: instant }).strict();
const windowSchema = interval.refine(window => window.startAt < window.endAt);
const segment = interval.extend({ resourceIds: z.array(id).min(1).refine(ids => new Set(ids).size === ids.length) });
const service = segment.extend({ serviceId: id, bufferMinutes: z.number().int().safe().nonnegative() });
const part = z.discriminatedUnion('kind', [
  segment.extend({ kind: z.literal('block') }),
  service.extend({ kind: z.literal('individual') }),
  service.extend({ kind: z.literal('group'), sessionId: id, capacity: count, seats: count }),
]).refine(value => value.startAt < value.endAt);
const occurrence = z.object({ id, seriesId: id.optional(), parts: z.array(part).min(1) }).strict();
const resource = z.object({ id, capacity: count, windows: z.array(windowSchema) }).strict();
const revision = z.number().int().safe().nonnegative();
const stateSchema = z.object({ businessId: id, revision, resources: z.array(resource), occurrences: z.array(occurrence) }).strict();
const scope = z.object({ businessId: id, expectedRevision: revision }).strict();
const changeSchema = z.discriminatedUnion('kind', [
  scope.extend({ kind: z.literal('reserve'), occurrences: z.array(occurrence).min(1) }),
  scope.extend({ kind: z.literal('moveOne'), seriesId: id, occurrenceId: id, startAt: instant }),
  scope.extend({ kind: z.literal('availability'), resourceId: id, windows: z.array(windowSchema) }),
]);

export type CapacityPart = z.infer<typeof part>;
export type CapacityOccurrence = z.infer<typeof occurrence>;
export type CapacityState = z.infer<typeof stateSchema>;
export type CapacityChange = z.infer<typeof changeSchema>;
type Window = z.infer<typeof windowSchema>;

function check(condition: unknown, code = 'INVALID'): asserts condition {
  if (!condition) throw new Error(code);
}

function disjoint(windows: Window[], code: string) {
  const ordered = [...windows].sort((a, b) => a.startAt - b.startAt);
  for (let i = 1; i < ordered.length; i++) check(ordered[i - 1].endAt <= ordered[i].startAt, code);
}

/** Each shared session occupies each of its resources exactly once, including cleanup. */
function checkCapacity(state: CapacityState) {
  const resources = new Map(state.resources.map(value => [value.id, { ...value, busy: [] as Window[] }]));
  check(resources.size === state.resources.length);
  for (const value of resources.values()) disjoint(value.windows, 'INVALID');
  const sessions = new Map<string, { signature: string; occupied: number }>();
  check(new Set(state.occurrences.map(row => row.id)).size === state.occurrences.length);

  for (const row of state.occurrences) {
    let previousEnd = 0;
    for (const piece of row.parts) {
      // The client may move to the next resource while the previous one is cleaned.
      check(piece.startAt >= previousEnd, 'OVERLAP');
      previousEnd = piece.endAt;
      const endAt = piece.endAt + (piece.kind === 'block' ? 0 : piece.bufferMinutes * 60_000);
      check(Number.isSafeInteger(endAt));
      let shared = false;
      let occupied = 1;
      if (piece.kind === 'group') {
        const signature = JSON.stringify([piece.serviceId, [...piece.resourceIds].sort(),
          piece.startAt, piece.endAt, piece.bufferMinutes, piece.capacity]);
        const session = sessions.get(piece.sessionId);
        check(!session || session.signature === signature, 'SESSION_MISMATCH');
        shared = Boolean(session);
        occupied = (session?.occupied ?? 0) + piece.seats;
        check(occupied <= piece.capacity, 'CAPACITY');
        sessions.set(piece.sessionId, { signature, occupied });
      }
      for (const resourceId of piece.resourceIds) {
        const target = resources.get(resourceId);
        check(target, 'UNKNOWN_RESOURCE');
        check(occupied <= target.capacity, 'CAPACITY');
        if (shared) continue;
        check(target.windows.some(window => window.startAt <= piece.startAt && endAt <= window.endAt), 'UNAVAILABLE');
        target.busy.push({ startAt: piece.startAt, endAt });
      }
    }
  }
  for (const target of resources.values()) disjoint(target.busy, 'OVERLAP');
}

/** Simulate one atomic change. Parsing makes a fresh copy, including nested resource windows. */
export function previewCapacity(current: CapacityState, input: CapacityChange): CapacityState {
  const source = stateSchema.safeParse(current);
  const command = changeSchema.safeParse(input);
  check(source.success && command.success);
  const next = source.data;
  const change = command.data;
  check(change.businessId === next.businessId, 'SCOPE');
  check(change.expectedRevision === next.revision, 'STALE');
  check(next.revision < Number.MAX_SAFE_INTEGER);
  checkCapacity(next);

  if (change.kind === 'reserve') {
    const seriesId = change.occurrences[0].seriesId;
    check(change.occurrences.length === 1 || (seriesId && change.occurrences.every(row => row.seriesId === seriesId)));
    next.occurrences.push(...change.occurrences);
  } else if (change.kind === 'moveOne') {
    const row = next.occurrences.find(item => item.id === change.occurrenceId && item.seriesId === change.seriesId);
    check(row, 'OCCURRENCE_NOT_FOUND');
    const shift = change.startAt - row.parts[0].startAt;
    for (const piece of row.parts) {
      piece.startAt += shift;
      piece.endAt += shift;
      check(Number.isSafeInteger(piece.startAt) && Number.isSafeInteger(piece.endAt));
    }
  } else {
    const target = next.resources.find(item => item.id === change.resourceId);
    check(target, 'UNKNOWN_RESOURCE');
    target.windows = change.windows;
  }
  checkCapacity(next);
  next.revision++;
  return next;
}
