import type { LiveOfficialAssignment } from '@/types/domain';

export interface SessionWindowCandidate {
  sesi_id?: string | null;
  sesiId?: string | null;
  tanggal?: string | null;
  exam_date?: string | null;
  jam_mulai?: string | null;
  jamMulai?: string | null;
  jam_selesai?: string | null;
  jamSelesai?: string | null;
  officialStartAt?: string | null;
  officialEndAt?: string | null;
  official_start_at?: string | null;
  official_end_at?: string | null;
  status?: string | null;
  session_status?: string | null;
}

const CHECKIN_PREWINDOW_MS = 30 * 60_000;

function formatDateInTimeZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/** Returns current calendar date (YYYY-MM-DD) in WIB (Asia/Jakarta, UTC+7). */
export function getWibTodayDateString(nowMs = Date.now()): string {
  return formatDateInTimeZone(nowMs, 'Asia/Jakarta');
}

function normalizeTimeHhMmSs(raw: string | null | undefined, fallback: string): string {
  const clean = String(raw ?? '').trim();
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(clean);
  if (!match) return fallback;
  return `${match[1]}:${match[2]}:${match[3] ?? '00'}`;
}

export function parseWibSessionWindow(item: SessionWindowCandidate): {
  tanggal: string | null;
  startMs: number | null;
  endMs: number | null;
  isActive: boolean;
} {
  const statusRaw = String(item.session_status ?? item.status ?? '')
    .trim()
    .toUpperCase();
  const isActive = statusRaw === '' || statusRaw === 'AKTIF';

  const isoStart = item.officialStartAt ?? item.official_start_at ?? null;
  const isoEnd = item.officialEndAt ?? item.official_end_at ?? null;
  const parsedIsoStart = isoStart ? Date.parse(isoStart) : Number.NaN;
  const parsedIsoEnd = isoEnd ? Date.parse(isoEnd) : Number.NaN;

  const tanggalRaw = String(item.tanggal ?? item.exam_date ?? '').trim();
  const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(tanggalRaw);
  const tanggal = hasDate
    ? tanggalRaw
    : Number.isFinite(parsedIsoStart)
      ? formatDateInTimeZone(parsedIsoStart, 'Asia/Jakarta')
      : null;

  let startMs: number | null = Number.isFinite(parsedIsoStart) ? parsedIsoStart : null;
  if (startMs === null && hasDate) {
    const startTime = normalizeTimeHhMmSs(item.jam_mulai ?? item.jamMulai, '00:00:00');
    const parsed = Date.parse(`${tanggalRaw}T${startTime}+07:00`);
    if (Number.isFinite(parsed)) startMs = parsed;
  }

  let endMs: number | null = Number.isFinite(parsedIsoEnd) ? parsedIsoEnd : null;
  if (endMs === null && hasDate) {
    const endTime = normalizeTimeHhMmSs(item.jam_selesai ?? item.jamSelesai, '23:59:59');
    const parsed = Date.parse(`${tanggalRaw}T${endTime}+07:00`);
    if (Number.isFinite(parsed)) endMs = parsed;
  }
  if (endMs !== null && startMs !== null && endMs < startMs) {
    endMs = startMs;
  }

  return { tanggal, startMs, endMs, isActive };
}

/**
 * Picks the most operationally relevant default official session (in WIB / Asia/Jakarta):
 *  1. Currently running active session or active check-in window (within 30m before start)
 *  2. Next upcoming active session today (WIB)
 *  3. Nearest upcoming active future session (e.g. tomorrow Sesi15 when today's are finished)
 *  4. Most recent past active session (never jumping back to day 1 Nov 26!)
 *  5. Same ranking across non-active items or first item fallback
 */
export function selectDefaultOfficialSession<T extends SessionWindowCandidate>(
  items: readonly T[],
  nowMs = Date.now()
): T | null {
  if (!items || items.length === 0) return null;

  const todayWib = getWibTodayDateString(nowMs);
  const scored = items.map((item, idx) => {
    const win = parseWibSessionWindow(item);
    let tier = 5;
    let secondarySort = idx;

    if (win.startMs !== null && win.endMs !== null) {
      if (nowMs >= win.startMs - CHECKIN_PREWINDOW_MS && nowMs <= win.endMs) {
        // Tier 0: live now or check-in open within 30 mins
        tier = nowMs >= win.startMs ? 0 : 1;
        secondarySort = win.startMs;
      } else if (nowMs < win.startMs) {
        if (win.tanggal === todayWib) {
          // Tier 2: upcoming later today (WIB)
          tier = 2;
          secondarySort = win.startMs;
        } else {
          // Tier 3: nearest upcoming future day
          tier = 3;
          secondarySort = win.startMs;
        }
      } else {
        // Tier 4: already ended -> prefer most recently ended (descending endMs/startMs)
        tier = 4;
        secondarySort = -win.endMs;
      }
    }

    return {
      item,
      idx,
      isActive: win.isActive,
      tier,
      secondarySort,
    };
  });

  scored.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.secondarySort !== b.secondarySort) return a.secondarySort - b.secondarySort;
    return a.idx - b.idx;
  });

  return scored[0]?.item ?? null;
}

/**
 * Orders student official assignments for dashboard visibility so active in-progress exams,
 * today's running/upcoming WIB sessions, and tomorrow's next session appear at the top instead
 * of buried below past days.
 */
export function sortStudentOfficialAssignmentsForDisplay(
  assignments: readonly LiveOfficialAssignment[],
  nowMs = Date.now()
): LiveOfficialAssignment[] {
  if (assignments.length <= 1) return [...assignments];
  const todayWib = getWibTodayDateString(nowMs);

  const rankItem = (a: LiveOfficialAssignment, idx: number) => {
    const win = parseWibSessionWindow(a);
    const isFinalized =
      a.attemptStatus === 'SUBMITTED' ||
      a.attemptStatus === 'STOPPED' ||
      a.attemptStatus === 'TIMED_OUT' ||
      a.isStopped;

    let group = 4;
    let order = win.startMs ?? idx;

    if (!isFinalized && (a.attemptStatus === 'IN_PROGRESS' || a.isBlocked)) {
      group = 0;
    } else if (!isFinalized && win.startMs !== null && win.endMs !== null && nowMs >= win.startMs - CHECKIN_PREWINDOW_MS && nowMs <= win.endMs) {
      group = 1;
    } else if (!isFinalized && win.startMs !== null && win.startMs > nowMs && win.tanggal === todayWib) {
      group = 2;
    } else if (!isFinalized && win.startMs !== null && win.startMs > nowMs) {
      group = 3;
    } else {
      group = isFinalized ? 5 : 4;
      if (win.endMs !== null) order = -win.endMs;
    }

    return { a, idx, group, order };
  };

  return assignments
    .map(rankItem)
    .sort((x, y) => {
      if (x.group !== y.group) return x.group - y.group;
      if (x.order !== y.order) return x.order - y.order;
      return x.idx - y.idx;
    })
    .map((x) => x.a);
}
