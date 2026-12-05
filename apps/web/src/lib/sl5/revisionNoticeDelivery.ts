import { isUuid, type Sl5RequestFn } from '@/lib/sl5/studentNotices';
import { sl5Request } from '@/lib/sl5/sl5Http';

/**
 * SL6 — read-only staff view of F30 notice delivery ("Status pemberitahuan").
 *
 * `GET /api/lcr/revisions/:revisionId/delivery` is allowed for ADMIN, GURU and PENGAWAS (apps/server/src/lcr/routes.ts
 * `staffCtx`); for a proctor without subject capability the SQL returns NEUTRAL counts for the proctor's own rooms
 * only (`scope = PROCTOR_ASSIGNED_ROOMS`, no `change_kind`). There is no "list revisions" endpoint for proctors, so the
 * revision ids come from the staff realtime event `question_revised_staff` that the proctor dashboard's existing
 * outbox poll already receives. Only the totals are kept here; per-student rows and `change_kind` are ignored.
 */

export interface StaffRevisionRef {
  revisionId: string;
  paketId: string | null;
  idSoal: string | null;
  revisionNo: number | null;
  seenAt: string | null;
}

export interface RevisionDeliveryTotals {
  notices: number;
  retrieved: number;
  acknowledged: number;
  dismissed: number;
  unresolved: number;
}

const MAX_REVISIONS = 10;
const STORAGE_KEY = 'mas_v4_sl6_staff_revision_refs';
const SEG_RE = /^[A-Za-z0-9_.-]{1,128}$/;

let revisions: StaffRevisionRef[] | null = null;
const listeners = new Set<() => void>();

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function readRef(raw: unknown): StaffRevisionRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = o.revisionId ?? o.revision_id;
  if (!isUuid(id)) return null;
  const paket = o.paketId ?? o.paket_id;
  const soal = o.idSoal ?? o.id_soal;
  const no = o.revisionNo ?? o.revision_no;
  const seen = o.seenAt ?? o.created_at;
  return {
    revisionId: id.trim().toLowerCase(),
    paketId: typeof paket === 'string' && SEG_RE.test(paket) ? paket : null,
    idSoal: typeof soal === 'string' && SEG_RE.test(soal) ? soal : null,
    revisionNo: typeof no === 'number' && Number.isInteger(no) && no > 0 && no < 100_000 ? no : null,
    seenAt: typeof seen === 'string' && seen.length <= 40 ? seen : null,
  };
}

function load(): StaffRevisionRef[] {
  if (revisions) return revisions;
  revisions = [];
  const storage = safeStorage();
  if (!storage) return revisions;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(arr)) {
      revisions = arr
        .map(readRef)
        .filter((r): r is StaffRevisionRef => r !== null)
        .slice(0, MAX_REVISIONS);
    }
  } catch {
    revisions = [];
  }
  return revisions;
}

function persist(list: StaffRevisionRef[]): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // storage restricted; in-memory list still works for this tab
  }
}

export function getKnownStaffRevisions(): readonly StaffRevisionRef[] {
  return load();
}

export function subscribeKnownStaffRevisions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Feeds raw outbox events from the proctor poll. New `question_revised_staff` revision ids are remembered (newest
 * first, bounded); repeated events are ignored. Returns true when the list changed.
 */
export function recordStaffRevisionEvents(
  events: ReadonlyArray<{ event_name?: unknown; payload?: unknown; created_at?: unknown }> | null | undefined
): boolean {
  if (!events || events.length === 0) return false;
  const current = load();
  const known = new Set(current.map((r) => r.revisionId));
  const added: StaffRevisionRef[] = [];
  for (const ev of events.slice(0, 200)) {
    if (!ev || ev.event_name !== 'question_revised_staff') continue;
    const payload = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null;
    if (!payload) continue;
    const ref = readRef({ ...payload, created_at: ev.created_at });
    if (!ref || known.has(ref.revisionId)) continue;
    known.add(ref.revisionId);
    added.push(ref);
  }
  if (added.length === 0) return false;
  revisions = [...added.reverse(), ...current].slice(0, MAX_REVISIONS);
  persist(revisions);
  for (const l of [...listeners]) l();
  return true;
}

/**
 * Remembers a revision this staff member just committed (Bank Soal / LCR) so the delivery monitor survives a page reload
 * in the same browser tab. Only the revision reference is kept (sessionStorage); delivery counts are always re-fetched.
 */
export function rememberCommittedStaffRevision(ref: {
  revisionId: string;
  paketId?: string | null;
  idSoal?: string | null;
  revisionNo?: number | null;
}): boolean {
  const parsed = readRef({ ...ref, created_at: new Date().toISOString() });
  if (!parsed) return false;
  const current = load();
  revisions = [parsed, ...current.filter((r) => r.revisionId !== parsed.revisionId)].slice(0, MAX_REVISIONS);
  persist(revisions);
  for (const l of [...listeners]) l();
  return true;
}

export function __resetStaffRevisionsForTests(): void {
  revisions = null;
  listeners.clear();
}

function count(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/** Parses only the neutral totals of the delivery status (rows, change_kind and other fields are ignored). */
export function parseRevisionDeliveryTotals(body: unknown): RevisionDeliveryTotals | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  if (obj.ok === false) return null;
  const t = obj.totals;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const tot = t as Record<string, unknown>;
  return {
    notices: count(tot.notices),
    retrieved: count(tot.retrieved_by_client),
    acknowledged: count(tot.acknowledged_by_student),
    dismissed: count(tot.dismissed_by_student),
    unresolved: count(tot.unresolved),
  };
}

export async function fetchRevisionDeliveryTotals(
  accessToken: string,
  revisionId: string,
  request: Sl5RequestFn = sl5Request
): Promise<RevisionDeliveryTotals | null> {
  if (!isUuid(revisionId)) return null;
  const body = await request<unknown>({
    method: 'GET',
    path: `/api/lcr/revisions/${encodeURIComponent(revisionId.trim().toLowerCase())}/delivery`,
    accessToken,
    transientRetries: 1,
  });
  return parseRevisionDeliveryTotals(body);
}
