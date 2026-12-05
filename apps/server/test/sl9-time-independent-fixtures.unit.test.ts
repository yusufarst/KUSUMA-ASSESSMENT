import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHECKIN_LEAD_SEC,
  DAY_SEC,
  EDGE_MARGIN_SEC,
  SL8_F1_CHAIN_HORIZON_SEC,
  SL8_F1_MAX_SETTLE_WAIT_SEC,
  SL8_F1_WINDOW_SPECS,
  planWindow,
  requiredWaitSec,
  type WindowPlan,
  type WindowSpec,
} from './support/wibSessionWindow.js';

/**
 * SL9 time-independent acceptance fixtures - proof of the midnight-safe session-window planner used by the SL8-F1 native PostgreSQL suite, for
 * EVERY second of the WIB day (three sub-second phases each: the database clock carries microseconds), plus static guards that no native
 * PostgreSQL suite gates on the wall clock any more and that the planner mirrors the unchanged product timing rule.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');

const SPECS = SL8_F1_WINDOW_SPECS;
type Name = keyof typeof SPECS;
const NAMES = Object.keys(SPECS) as Name[];
const SODS: number[] = [];
for (let t = 0; t < DAY_SEC; t += 1) SODS.push(t, t + 0.5, t + 0.999);

const dayIndex = (pos: number) => Math.floor(pos / DAY_SEC);
const inDay = (pos: number) => pos - dayIndex(pos) * DAY_SEC;
/** PostgreSQL time(0): round half up to the second (24:00:00 is representable). */
const timeOfDay0 = (pos: number) => Math.floor(inDay(pos) + 0.5);
/** The ORIGINAL offsets of the accepted ledger-33 SL8-F1 suite (startOffsetSec, endOffsetSec, durasi). */
const ORIGINAL: Record<Name, readonly [number, number, number]> = {
  PRE_BEFORE_CHECKIN: [40 * 60, 130 * 60, 90],
  PRE_IN_CHECKIN: [8 * 60, 98 * 60, 90],
  ONT: [-60, 89 * 60, 90],
  LATE: [-40 * 60, 50 * 60, 90],
  SHORT: [-10 * 60, 80 * 60, 30],
  AFT: [-100 * 60, -10 * 60, 90],
  NE: [-3600, 40, 90],
};

/** The window PostgreSQL realises from a plan (tanggal = date of the start; jam_* = time(0) of each end), relative to now in seconds. */
function realise(plan: WindowPlan, sod: number) {
  const startPos = sod + plan.startOffsetSec;
  const endPos = sod + plan.endOffsetSec;
  const tanggal = dayIndex(startPos);
  const jamMulai = timeOfDay0(startPos);
  const jamSelesai = timeOfDay0(endPos);
  return {
    sameDate: dayIndex(endPos) === tanggal,
    explicitEnd: jamSelesai > jamMulai,
    jamMulai,
    jamSelesai,
    startRel: tanggal * DAY_SEC + jamMulai - sod,
    endRel: tanggal * DAY_SEC + jamSelesai - sod,
  };
}

function semanticViolation(name: Name, plan: WindowPlan, sod: number): string | null {
  const r = realise(plan, sod);
  if (!r.sameDate || !r.explicitEnd) return 'not a same-date explicit-end window';
  if (r.jamMulai < EDGE_MARGIN_SEC - 1 || r.jamSelesai > DAY_SEC - EDGE_MARGIN_SEC + 1) return 'closer than the edge margin to WIB midnight';
  if (Math.abs(r.startRel - plan.startOffsetSec) > 0.5 || Math.abs(r.endRel - plan.endOffsetSec) > 0.5) return 'realised window differs from the plan';
  // window length floor of the scenario itself: future / past windows their minimum length, running windows both of their floors
  const spec: WindowSpec = SPECS[name];
  const minLength = spec.kind === 'running' ? spec.minBeforeSec + spec.minAfterSec : spec.minLengthSec;
  if (r.endRel - r.startRel < minLength) return `window shorter than the scenario floor (${minLength} s)`;
  const D = plan.durasiMenit * 60;
  switch (name) {
    case 'PRE_BEFORE_CHECKIN':
      return r.startRel - CHECKIN_LEAD_SEC >= 60 ? null : 'check-in would already be open';
    case 'PRE_IN_CHECKIN':
      return r.startRel >= 60 && r.startRel - CHECKIN_LEAD_SEC <= -60 ? null : 'not strictly inside the check-in phase';
    case 'ONT':
      // entered after the official start; the authorized duration IS the window; the session end binds strictly
      return r.startRel <= -(SPECS.ONT.minBeforeSec - 0.5) && r.endRel - r.startRel === D && plan.durasiMenit >= 2 && r.endRel >= SPECS.ONT.minAfterSec - 0.5 ? null : 'on-time relation broken';
    case 'LATE':
      // entered after the official start; the remaining window is shorter than the authorized duration (no extra time possible)
      return r.startRel <= -(SPECS.LATE.minBeforeSec - 0.5) && r.endRel >= SPECS.LATE.minAfterSec - 0.5 && D > r.endRel && D >= r.endRel - r.startRel ? null : 'late-entry relation broken';
    case 'SHORT':
      // the authorized duration is shorter than the remaining window by at least the slack: the duration binds
      return r.startRel <= -(SPECS.SHORT.minBeforeSec - 0.5) && plan.durasiMenit >= 1 && r.endRel - D >= SPECS.SHORT.durasi.slackSec - 0.5 ? null : 'short-duration relation broken';
    case 'AFT':
      return r.endRel <= -(SPECS.AFT.minEndAgoSec - 0.5) ? null : 'the official end is not in the past';
    case 'NE':
      return r.startRel <= -(SPECS.NE.minBeforeSec - 0.5) && r.endRel >= SPECS.NE.minAfterSec - 0.5 && r.endRel <= SPECS.NE.afterSec + 0.5 && D > r.endRel ? null : 'near-end relation broken';
  }
}

describe('SL9 time-independent acceptance fixtures - midnight-safe session windows for the SL8-F1 native PostgreSQL suite', () => {
  it('SL9-TIF-01: at every second of the WIB day every scenario plans (after its bounded wait) a same-date explicit-end window that keeps its timing relation', () => {
    const failures: string[] = [];
    for (const name of NAMES) {
      const spec: WindowSpec = SPECS[name];
      for (const sod of SODS) {
        const wait = requiredWaitSec(spec, sod);
        const at = (sod + wait) % DAY_SEC;
        const plan = planWindow(spec, at);
        const why = plan ? semanticViolation(name, plan, at) : 'no plan after the wait';
        if (why && failures.length < 10) failures.push(`${name}@${sod}+${wait}s: ${why}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('SL9-TIF-02: the ORIGINAL offsets of the accepted suite are used unchanged, without waiting, whenever they fit one WIB date', () => {
    let fitting = 0;
    const failures: string[] = [];
    for (const name of NAMES) {
      const spec: WindowSpec = SPECS[name];
      const [s0, e0, d0] = ORIGINAL[name];
      for (const sod of SODS) {
        // independent naive predicate: the original window lies on one WIB date, EDGE_MARGIN_SEC away from both midnights
        const fits = dayIndex(sod + s0) === dayIndex(sod + e0) && inDay(sod + s0) >= EDGE_MARGIN_SEC && inDay(sod + e0) <= DAY_SEC - EDGE_MARGIN_SEC;
        if (!fits) continue;
        fitting += 1;
        const plan = planWindow(spec, sod);
        const ok = requiredWaitSec(spec, sod) === 0 && plan !== null && plan.original && plan.startOffsetSec === s0 && plan.endOffsetSec === e0 && plan.durasiMenit === d0;
        if (!ok && failures.length < 10) failures.push(`${name}@${sod}: ${JSON.stringify(plan)}`);
      }
    }
    expect(failures).toEqual([]);
    // the original windows fit for (almost) the whole day: compression is the exception next to WIB midnight
    expect(fitting).toBeGreaterThan(NAMES.length * SODS.length * 0.9);
  });

  it('SL9-TIF-03: future and past windows never wait; a running window waits only next to WIB midnight and never longer than the proven bound', () => {
    const maxWait: Partial<Record<Name, number>> = {};
    const failures: string[] = [];
    for (const name of NAMES) {
      const spec: WindowSpec = SPECS[name];
      for (const sod of SODS) {
        const wait = requiredWaitSec(spec, sod);
        maxWait[name] = Math.max(maxWait[name] ?? 0, wait);
        if (wait === 0) continue;
        if (spec.kind !== 'running') {
          failures.push(`${name}@${sod}: a ${spec.kind} window waited ${wait}s`);
          continue;
        }
        const need = Math.max(spec.minAfterSec, spec.horizonSec ?? 0) + 60;
        const nearMidnight = sod > DAY_SEC - EDGE_MARGIN_SEC - need || sod < spec.minBeforeSec + EDGE_MARGIN_SEC + 1;
        if (!nearMidnight || wait > SL8_F1_MAX_SETTLE_WAIT_SEC) failures.push(`${name}@${sod}: waited ${wait}s`);
      }
    }
    expect(failures).toEqual([]);
    expect(maxWait.PRE_BEFORE_CHECKIN).toBe(0);
    expect(maxWait.PRE_IN_CHECKIN).toBe(0);
    expect(maxWait.AFT).toBe(0);
    // the largest wait is the one of SL8F1-PG-02 (chain horizon), bounded well below the per-test allowance
    expect(maxWait.ONT).toBeLessThanOrEqual(SL8_F1_CHAIN_HORIZON_SEC + 2 * EDGE_MARGIN_SEC + SPECS.ONT.minBeforeSec + 2);
    for (const name of NAMES) expect(maxWait[name]!, name).toBeLessThanOrEqual(maxWait.ONT!);
  });

  it('SL9-TIF-04: the suite waits at most ONCE - after SL8F1-PG-02 the rest of the chain plans without waiting and the on-time attempt still runs at its reconnect', () => {
    const failures: string[] = [];
    const SLACK_SEC = 25; // time SL8F1-PG-03..PG-07 may take to reach their own planning after SL8F1-PG-02 (normally 1-10 s)
    for (const sod of SODS) {
      const t2 = sod + requiredWaitSec(SPECS.ONT, sod);
      const ont = planWindow(SPECS.ONT, t2 % DAY_SEC);
      if (!ont) {
        failures.push(`ONT@${sod}: no plan`);
        continue;
      }
      for (let dt = 0; dt <= SLACK_SEC; dt += 1) {
        const at = (t2 + dt) % DAY_SEC;
        for (const name of ['LATE', 'SHORT', 'NE'] as const) {
          if (requiredWaitSec(SPECS[name], at) !== 0 && failures.length < 10) failures.push(`${name}@${sod}+${dt}s waits`);
        }
        if (ont.endOffsetSec - dt < 15 && failures.length < 10) failures.push(`ONT@${sod}: ends ${ont.endOffsetSec}s after planning, before its reconnect at +${dt}s`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('SL9-TIF-05: the planner mirrors the UNCHANGED product timing rule (explicit end only when jam_selesai > jam_mulai, else start + duration; check-in 15 min; deadline cap)', () => {
    const start = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations/0013_sl8_f1_cap_official_deadline_at_session_end.sql'), 'utf8');
    const emergency = fs.readFileSync(path.join(repoRoot, 'migrations/20261126010000_emergency-session-resolution-timing-and-participant-editor.sql'), 'utf8');
    const between = (text: string, from: string, to: string) => {
      const i = text.indexOf(from);
      const j = text.indexOf(to, i);
      expect(i, from).toBeGreaterThanOrEqual(0);
      expect(j, to).toBeGreaterThan(i);
      return text.slice(i, j);
    };
    const startFn = between(start, 'CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(', 'REVOKE ALL ON FUNCTION public.rpc_start_official_exam');
    const resolveFn = between(emergency, 'CREATE OR REPLACE FUNCTION public.rpc_resolve_student_session_token(', 'REVOKE ALL ON FUNCTION public.rpc_resolve_student_session_token');
    const BRANCH =
      /v_official_start\s*:=\s*\(v_sesi\.tanggal \+ v_sesi\.jam_mulai\) AT TIME ZONE 'Asia\/Jakarta';[\s\S]{0,120}?IF v_sesi\.jam_selesai IS NOT NULL AND v_sesi\.jam_selesai > v_sesi\.jam_mulai THEN\s+v_official_end\s*:=\s*\(v_sesi\.tanggal \+ v_sesi\.jam_selesai\) AT TIME ZONE 'Asia\/Jakarta';\s+ELSE\s+v_official_end\s*:=\s*v_official_start \+ make_interval\(mins => COALESCE\(v_sesi\.durasi_menit, 90\)\);\s+END IF;/;
    for (const [label, body] of [['rpc_start_official_exam (0013)', startFn], ['rpc_resolve_student_session_token (emergency)', resolveFn]] as const) {
      expect(BRANCH.test(body), label).toBe(true);
      // no calendar-day filter: a session is resolved by its own date and times against the server's now() only
      expect(/CURRENT_DATE|current_date|localtimestamp|LOCALTIMESTAMP/.test(body), label).toBe(false);
    }
    expect(resolveFn).toContain("v_checkin_opens  := v_official_start - interval '15 minutes';");
    expect(CHECKIN_LEAD_SEC).toBe(15 * 60);
    expect(startFn).toContain('LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)');
  });

  it('SL9-TIF-06: no native PostgreSQL suite gates on the wall clock - no skip API, no client-clock WIB arithmetic; SL8-F1 plans every window, SL8-F2 uses the duration branch', () => {
    const dir = path.join(serverRoot, 'test');
    const suites = fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts') && f !== path.basename(__filename));
    expect(suites.filter((f) => f.includes('postgres-integration')).length).toBeGreaterThanOrEqual(7);
    for (const f of suites) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(/\bctx\.skip\(|\.(?:skip|skipIf|runIf|todo|only)\(/.test(text), `${f} uses a skip/only API`).toBe(false);
      expect(/sameWibDay|getUTCHours\(\)|windowOk/.test(text), `${f} gates on the client WIB clock`).toBe(false);
    }
    const f1 = fs.readFileSync(path.join(dir, 'sl8-f1-deadline-cap-postgres-integration.test.ts'), 'utf8');
    expect(f1).toContain("from './support/wibSessionWindow.js'");
    const calls = [...f1.matchAll(/await schedule\('([A-Z]+)', ([^)]*)\)/g)];
    expect(calls.length).toBe(7);
    for (const c of calls) expect(c[2], c[0]).toMatch(/^SL8_F1_WINDOW_SPECS\.[A-Z_]+$/);
    const f2 = fs.readFileSync(path.join(dir, 'sl8-f2-archived-result-rls-and-scoring-policy-postgres-integration.test.ts'), 'utf8');
    // every SL8-F2 session: start = now() - 180 s and jam_selesai = jam_mulai (duration branch: official end = start + 90 min, valid across WIB midnight)
    expect(f2.match(/\(\(now\(\) - interval '180 seconds'\) AT TIME ZONE 'Asia\/Jakarta'\)::time\(0\)/g)?.length).toBe(2);
    expect(f2).not.toMatch(/make_interval\(secs => \$5::int\)/);
  });
});
