/**
 * SL9 time-independent acceptance fixtures - midnight-safe planning of the synthetic exam-session windows of the native PostgreSQL suites.
 *
 * Product rule (UNCHANGED; migrations 0013 and the emergency session resolution): a session row carries ONE WIB date. Its official end is
 * `tanggal + jam_selesai` only when `jam_selesai > jam_mulai` (explicit-end branch); otherwise it is `official_start + durasi_menit` (duration
 * branch, which may cross WIB midnight). Check-in opens 15 minutes before the official start. The server's now() is the only clock.
 *
 * Root cause of the former wall-clock dependency: the SL8-F1 / SL8-F2 suites anchored explicit-end windows on the real now() with FIXED real-scale
 * margins (up to 100 minutes before and 150 minutes after now) and SKIPPED, or for SL8F1-PG-01 silently FAILED, whenever such a window crossed WIB
 * midnight - hence the artificial 02:00-21:00 WIB execution window of the acceptance tooling.
 *
 * This planner keeps every scenario's ORIGINAL offsets whenever they fit one WIB date. Otherwise it shortens ONLY the side that meets the date
 * boundary and never below the scenario's semantic floor; a future window moves to the next date and a past window to the previous date (no wait).
 * Only a window that must CONTAIN now and cannot keep its floors on one date needs a single bounded wait until just after WIB midnight
 * (requiredWaitSec). The planner is pure and total; sl9-time-independent-fixtures.unit.test.ts proves its invariants for every second of the WIB day.
 */

export const DAY_SEC = 86_400;
/** Distance kept from WIB midnight at both ends of a planned window: absorbs time(0) rounding (<= 0.5 s) and statement latency. */
export const EDGE_MARGIN_SEC = 5;
/** Check-in opens this long before the official start (product rule). */
export const CHECKIN_LEAD_SEC = 15 * 60;

export type DurasiRule =
  /** the authorized duration is independent of the window */
  | { readonly kind: 'fixed'; readonly minutes: number }
  /** the authorized duration IS the whole window (window length a whole number of minutes) */
  | { readonly kind: 'window' }
  /** the authorized duration is shorter than the remaining window by at least slackSec (at most `minutes`, at least 1 minute) */
  | { readonly kind: 'shorter'; readonly minutes: number; readonly slackSec: number };

/** A window that starts in the future (official start = now + lead). */
export interface FutureWindowSpec {
  readonly kind: 'future';
  readonly leadSec: number;
  readonly minLeadSec: number;
  readonly maxLeadSec: number;
  readonly lengthSec: number;
  readonly minLengthSec: number;
  readonly durasiMenit: number;
}
/** A window that contains now (official start = now - before, official end = now + after). */
export interface RunningWindowSpec {
  readonly kind: 'running';
  readonly beforeSec: number;
  readonly minBeforeSec: number;
  readonly afterSec: number;
  readonly minAfterSec: number;
  readonly durasi: DurasiRule;
  /** room after now that must exist before planning (covers the dependent scenarios that follow in the same suite) */
  readonly horizonSec?: number;
}
/** A window that has ended (official end = now - endAgo). */
export interface PastWindowSpec {
  readonly kind: 'past';
  readonly endAgoSec: number;
  readonly minEndAgoSec: number;
  readonly lengthSec: number;
  readonly minLengthSec: number;
  readonly durasiMenit: number;
}
export type WindowSpec = FutureWindowSpec | RunningWindowSpec | PastWindowSpec;

export interface WindowPlan {
  /** official start relative to the planning transaction's now() (integer seconds) */
  readonly startOffsetSec: number;
  /** official end relative to the planning transaction's now() (integer seconds) */
  readonly endOffsetSec: number;
  readonly durasiMenit: number;
  /** WIB date of the window relative to now's WIB date */
  readonly dayOffset: number;
  /** true when the scenario's original offsets were used unchanged */
  readonly original: boolean;
}

const dayIndex = (pos: number): number => Math.floor(pos / DAY_SEC);
const inDay = (pos: number): number => pos - dayIndex(pos) * DAY_SEC;

function assertSod(sod: number): void {
  if (!Number.isFinite(sod) || sod < 0 || sod >= DAY_SEC) throw new RangeError(`WIB second-of-day out of range: ${sod}`);
}

function planFuture(spec: FutureWindowSpec, sod: number): WindowPlan | null {
  let s = spec.leadSec;
  let p = inDay(sod + s);
  // too close after a WIB midnight: start a little later
  if (p < EDGE_MARGIN_SEC) {
    s += Math.ceil(EDGE_MARGIN_SEC - p);
    p = inDay(sod + s);
  }
  // not enough room before the next WIB midnight: start just after it (the next date)
  if (Math.floor(DAY_SEC - EDGE_MARGIN_SEC - p) < spec.minLengthSec) {
    s += Math.ceil(DAY_SEC - p + EDGE_MARGIN_SEC);
    p = inDay(sod + s);
  }
  const len = Math.min(spec.lengthSec, Math.floor(DAY_SEC - EDGE_MARGIN_SEC - p));
  if (s < spec.minLeadSec || s > spec.maxLeadSec || len < spec.minLengthSec) return null;
  return { startOffsetSec: s, endOffsetSec: s + len, durasiMenit: spec.durasiMenit, dayOffset: dayIndex(sod + s), original: s === spec.leadSec && len === spec.lengthSec };
}

function planRunning(spec: RunningWindowSpec, sod: number): WindowPlan | null {
  const availBefore = Math.floor(sod - EDGE_MARGIN_SEC);
  const availAfter = Math.floor(DAY_SEC - EDGE_MARGIN_SEC - sod);
  if (availBefore < spec.minBeforeSec || availAfter < Math.max(spec.minAfterSec, spec.horizonSec ?? 0)) return null;
  let before = Math.min(spec.beforeSec, availBefore);
  let after = Math.min(spec.afterSec, availAfter);
  let durasi: number;
  const rule = spec.durasi;
  if (rule.kind === 'fixed') {
    durasi = rule.minutes;
  } else if (rule.kind === 'window') {
    const d = (before + after) % 60;
    if (d > 0) {
      // keep the side that met the date boundary; shorten the other one by less than a minute
      const canBefore = before - d >= spec.minBeforeSec;
      const canAfter = after - d >= spec.minAfterSec;
      if (after < spec.afterSec && canBefore) before -= d;
      else if (canAfter) after -= d;
      else if (canBefore) before -= d;
      else return null;
    }
    durasi = (before + after) / 60;
  } else {
    durasi = Math.min(rule.minutes, Math.floor((after - rule.slackSec) / 60));
    if (durasi < 1) return null;
  }
  return { startOffsetSec: -before, endOffsetSec: after, durasiMenit: durasi, dayOffset: 0, original: before === spec.beforeSec && after === spec.afterSec };
}

function planPast(spec: PastWindowSpec, sod: number): WindowPlan | null {
  let e = -spec.endAgoSec;
  let p = inDay(sod + e);
  // too close before a WIB midnight: end a little earlier
  if (p > DAY_SEC - EDGE_MARGIN_SEC) {
    e -= Math.ceil(p - (DAY_SEC - EDGE_MARGIN_SEC));
    p = inDay(sod + e);
  }
  // not enough room after the WIB midnight before the end: end just before it (the previous date)
  if (Math.floor(p - EDGE_MARGIN_SEC) < spec.minLengthSec) {
    e -= Math.ceil(p + EDGE_MARGIN_SEC);
    p = inDay(sod + e);
  }
  const len = Math.min(spec.lengthSec, Math.floor(p - EDGE_MARGIN_SEC));
  if (-e < spec.minEndAgoSec || len < spec.minLengthSec) return null;
  return { startOffsetSec: e - len, endOffsetSec: e, durasiMenit: spec.durasiMenit, dayOffset: dayIndex(sod + e), original: e === -spec.endAgoSec && len === spec.lengthSec };
}

/** The window for `spec` at WIB second-of-day `sod` (database clock), or null when it cannot keep its floors on one WIB date right now. */
export function planWindow(spec: WindowSpec, sod: number): WindowPlan | null {
  assertSod(sod);
  if (spec.kind === 'future') return planFuture(spec, sod);
  if (spec.kind === 'past') return planPast(spec, sod);
  return planRunning(spec, sod);
}

/** Seconds to wait from WIB second-of-day `sod` until planWindow(spec) succeeds: 0 when it fits now; otherwise until just after WIB midnight. */
export function requiredWaitSec(spec: WindowSpec, sod: number): number {
  if (planWindow(spec, sod)) return 0;
  if (spec.kind !== 'running') throw new Error('a future or past window never waits (it moves to the adjacent WIB date)');
  const target = spec.minBeforeSec + EDGE_MARGIN_SEC + 1;
  return Math.ceil(sod < target ? target - sod : DAY_SEC - sod + target);
}

/**
 * Room the rest of the SL8-F1 timing chain needs AFTER SL8F1-PG-02 plans: SL8F1-PG-04 needs >= 70 s of remaining window when it plans (normally
 * 1-3 s later), SL8F1-PG-06 reconnects while the SL8F1-PG-02 attempt still runs and SL8F1-PG-07 needs >= 20 s. 100 s leaves ~30 s of slack, so the
 * suite waits at most ONCE, in SL8F1-PG-02, and only when it reaches that test within ~105 s before WIB midnight.
 */
export const SL8_F1_CHAIN_HORIZON_SEC = 100;
/** Upper bound of any single settle wait of the SL8-F1 scenarios (proven by the unit suite); the per-test timeouts add it. */
export const SL8_F1_MAX_SETTLE_WAIT_SEC = 120;

/** The SL8-F1 scenario windows: the ORIGINAL offsets (used unchanged whenever they fit one WIB date) and their semantic floors. */
export const SL8_F1_WINDOW_SPECS = {
  /** SL8F1-PG-01 phase 1: official start 40 min ahead (check-in not yet open), 90-min window */
  PRE_BEFORE_CHECKIN: { kind: 'future', leadSec: 40 * 60, minLeadSec: CHECKIN_LEAD_SEC + 60, maxLeadSec: 42 * 60, lengthSec: 90 * 60, minLengthSec: 60, durasiMenit: 90 },
  /** SL8F1-PG-01 phase 2: official start 8 min ahead (inside the 15-min check-in), 90-min window */
  PRE_IN_CHECKIN: { kind: 'future', leadSec: 8 * 60, minLeadSec: 60, maxLeadSec: CHECKIN_LEAD_SEC - 60, lengthSec: 90 * 60, minLengthSec: 60, durasiMenit: 90 },
  /** SL8F1-PG-02: entry 60 s after the official start; the authorized duration IS the window (90 min) */
  ONT: { kind: 'running', beforeSec: 60, minBeforeSec: 5, afterSec: 89 * 60, minAfterSec: 60, durasi: { kind: 'window' }, horizonSec: SL8_F1_CHAIN_HORIZON_SEC },
  /** SL8F1-PG-03: entry 40 min after the official start, 50 min left; authorized 90 min */
  LATE: { kind: 'running', beforeSec: 40 * 60, minBeforeSec: 5, afterSec: 50 * 60, minAfterSec: 30, durasi: { kind: 'fixed', minutes: 90 } },
  /** SL8F1-PG-04: window 10 min before / 80 min after now; authorized 30 min (shorter than the remaining window) */
  SHORT: { kind: 'running', beforeSec: 10 * 60, minBeforeSec: 5, afterSec: 80 * 60, minAfterSec: 70, durasi: { kind: 'shorter', minutes: 30, slackSec: 10 } },
  /** SL8F1-PG-05: official end 10 min ago, 90-min window */
  AFT: { kind: 'past', endAgoSec: 10 * 60, minEndAgoSec: 60, lengthSec: 90 * 60, minLengthSec: 60, durasiMenit: 90 },
  /** SL8F1-PG-07: started 60 min ago, official end 40 s from now; authorized 90 min (the session end binds) */
  NE: { kind: 'running', beforeSec: 3600, minBeforeSec: 5, afterSec: 40, minAfterSec: 20, durasi: { kind: 'fixed', minutes: 90 } },
} as const satisfies Record<string, WindowSpec>;
