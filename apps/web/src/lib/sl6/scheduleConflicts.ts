import { fetchAllInsforgeRecords } from '@/lib/insforge';

/**
 * SL6 F16 — schedule conflict detection (read only, deterministic). A session occupies
 * [tanggal jam_mulai, max(jam_selesai, jam_mulai + durasi_menit)). Mixed-grade physical rooms are respected: the two
 * placement groups (A/B) of ONE physical room in the same session are normal, and one proctor supervising both groups
 * of the same physical room is normal.
 */
export interface ConflictSession {
  sesi_id: string;
  nama_sesi: string;
  tanggal: string;
  jam_mulai: string;
  jam_selesai: string;
  durasi_menit: number;
}
export interface ConflictParticipant {
  sesi_id: string;
  id_siswa: string;
  ruang_id: string;
}
export interface ConflictAssignment {
  sesi_id: string;
  id_pengawas: string;
  ruang_id: string;
}
export interface ConflictRoom {
  ruang_id: string;
  physical_room_id: string | null;
}

export type ConflictKind = 'STUDENT_DOUBLE_BOOKED' | 'PROCTOR_DOUBLE_BOOKED' | 'ROOM_DOUBLE_BOOKED';

export interface ScheduleConflict {
  kind: ConflictKind;
  subject: string;
  sessions: [string, string];
  detail: string;
}

function minutes(hhmm: string): number {
  const [h, m] = String(hhmm ?? '0:0').split(':');
  return (Number(h) || 0) * 60 + (Number(m) || 0);
}

export function sessionWindow(s: ConflictSession): { day: string; start: number; end: number } {
  const start = minutes(s.jam_mulai);
  const end = Math.max(minutes(s.jam_selesai), start + Math.max(1, Number(s.durasi_menit) || 1));
  return { day: s.tanggal, start, end };
}

export function sessionsOverlap(a: ConflictSession, b: ConflictSession): boolean {
  if (a.sesi_id === b.sesi_id) return false;
  const x = sessionWindow(a);
  const y = sessionWindow(b);
  return x.day === y.day && x.start < y.end && y.start < x.end;
}

export function detectScheduleConflicts(input: {
  sessions: readonly ConflictSession[];
  participants: readonly ConflictParticipant[];
  assignments: readonly ConflictAssignment[];
  rooms: readonly ConflictRoom[];
  maxResults?: number;
}): ScheduleConflict[] {
  const byId = new Map(input.sessions.map((s) => [s.sesi_id, s]));
  const physical = new Map(input.rooms.map((r) => [r.ruang_id, r.physical_room_id ?? r.ruang_id]));
  const overlapCache = new Map<string, boolean>();
  const overlaps = (a: string, b: string) => {
    const k = a < b ? `${a}|${b}` : `${b}|${a}`;
    let v = overlapCache.get(k);
    if (v === undefined) {
      const sa = byId.get(a);
      const sb = byId.get(b);
      v = Boolean(sa && sb && sessionsOverlap(sa, sb));
      overlapCache.set(k, v);
    }
    return v;
  };
  const out: ScheduleConflict[] = [];
  const max = input.maxResults ?? 300;
  const label = (id: string) => byId.get(id)?.nama_sesi ?? id;

  const scan = <T,>(rows: readonly T[], keyOf: (r: T) => string, sessOf: (r: T) => string, isConflict: (a: T, b: T) => boolean, make: (a: T, b: T) => ScheduleConflict) => {
    const groups = new Map<string, T[]>();
    for (const r of rows) {
      if (!byId.has(sessOf(r))) continue;
      const k = keyOf(r);
      const g = groups.get(k);
      if (g) g.push(r);
      else groups.set(k, [r]);
    }
    for (const g of groups.values()) {
      for (let i = 0; i < g.length && out.length < max; i += 1) {
        for (let j = i + 1; j < g.length && out.length < max; j += 1) {
          const a = g[i]!;
          const b = g[j]!;
          if (overlaps(sessOf(a), sessOf(b)) && isConflict(a, b)) out.push(make(a, b));
        }
      }
    }
  };

  scan(
    input.participants,
    (p) => p.id_siswa,
    (p) => p.sesi_id,
    () => true,
    (a, b) => ({
      kind: 'STUDENT_DOUBLE_BOOKED',
      subject: a.id_siswa,
      sessions: [a.sesi_id, b.sesi_id],
      detail: `Siswa ${a.id_siswa} terjadwal di ${label(a.sesi_id)} dan ${label(b.sesi_id)} pada jam yang bertumpuk.`,
    })
  );
  scan(
    input.assignments,
    (a) => a.id_pengawas,
    (a) => a.sesi_id,
    (a, b) => physical.get(a.ruang_id) !== physical.get(b.ruang_id),
    (a, b) => ({
      kind: 'PROCTOR_DOUBLE_BOOKED',
      subject: a.id_pengawas,
      sessions: [a.sesi_id, b.sesi_id],
      detail: `Pengawas ${a.id_pengawas} ditugaskan di dua ruang fisik berbeda (${a.ruang_id}, ${b.ruang_id}) pada jam yang bertumpuk.`,
    })
  );
  // Same placement room used by two different overlapping sessions (one room cannot host two sessions at once).
  const roomUse = new Map<string, ConflictParticipant>();
  for (const p of input.participants) {
    const k = `${p.ruang_id}|${p.sesi_id}`;
    if (!roomUse.has(k)) roomUse.set(k, p);
  }
  scan(
    [...roomUse.values()],
    (p) => p.ruang_id,
    (p) => p.sesi_id,
    () => true,
    (a, b) => ({
      kind: 'ROOM_DOUBLE_BOOKED',
      subject: a.ruang_id,
      sessions: [a.sesi_id, b.sesi_id],
      detail: `Ruang ${a.ruang_id} dipakai ${label(a.sesi_id)} dan ${label(b.sesi_id)} pada jam yang bertumpuk.`,
    })
  );
  return out;
}

export async function loadScheduleConflictInputs(accessToken: string, periodId: string | null) {
  const periodFilter = periodId ? `&period_id=eq.${encodeURIComponent(periodId)}` : '';
  const [sessions, participants, assignments, rooms] = await Promise.all([
    fetchAllInsforgeRecords<ConflictSession>(`exam_sessions?select=sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit&archived_at=is.null&status=neq.NONAKTIF${periodFilter}`, accessToken),
    fetchAllInsforgeRecords<ConflictParticipant>(`exam_participants?select=sesi_id,id_siswa,ruang_id&archived_at=is.null&status=eq.AKTIF${periodFilter}`, accessToken),
    fetchAllInsforgeRecords<ConflictAssignment>(`proctor_session_assignments?select=sesi_id,id_pengawas,ruang_id&archived_at=is.null&status=eq.AKTIF${periodFilter}`, accessToken),
    fetchAllInsforgeRecords<ConflictRoom>('rooms?select=ruang_id,physical_room_id&archived_at=is.null', accessToken),
  ]);
  return { sessions, participants, assignments, rooms };
}
