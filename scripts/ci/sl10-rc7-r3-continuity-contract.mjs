// Sanitized Authoritative Canonical Continuity Contract for KUSUMA ASSESSMENT SL10-RC7-R3.
// Reuses immutable R2 ledger pins (`DUAL_LEDGER_CONTINUITY_PIN`) and reconciles the 23 core + 4 L44 fence
// schema columns & exact PostgreSQL types, single REPEATABLE READ READ ONLY snapshot contract,
// strict safety-state freshness validation, and byte-level parity with `sl10-rc7-r3-continuity-lib.sh`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DUAL_LEDGER_CONTINUITY_PIN } from './sl10-rc7-r2-continuity-contract.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));

export const SL10_RC7_R3_RUNNER_ID = 'MAS-V4-SL10-RC7-R3-1000U-7200S';

export const CANONICAL_REQUIRED_COLUMNS_23 = Object.freeze([
  ['exam_attempts', 'id', 'uuid'],
  ['exam_attempts', 'mode', 'text'],
  ['exam_attempts', 'status', 'text'],
  ['exam_attempts', 'updated_at', 'timestamp with time zone'],
  ['exam_attempts', 'period_id', 'text'],
  ['exam_sessions', 'sesi_id', 'text'],
  ['exam_sessions', 'status', 'text'],
  ['exam_sessions', 'archived_at', 'timestamp with time zone'],
  ['exam_sessions', 'tanggal', 'date'],
  ['exam_sessions', 'jam_mulai', 'time without time zone'],
  ['exam_sessions', 'jam_selesai', 'time without time zone'],
  ['exam_sessions', 'durasi_menit', 'integer'],
  ['exam_sessions', 'period_id', 'text'],
  ['violation_states', 'attempt_id', 'uuid'],
  ['violation_states', 'last_heartbeat_at', 'timestamp with time zone'],
  ['school_settings', 'key', 'text'],
  ['school_settings', 'value', 'text'],
  ['exam_periods', 'period_id', 'text'],
  ['exam_periods', 'status', 'text'],
  ['exam_periods', 'is_current', 'boolean'],
  ['operational_action_audit', 'id', 'uuid'],
  ['operational_action_audit', 'action_name', 'text'],
  ['operational_action_audit', 'continuity_state_at_exec', 'text'],
]);

export const CANONICAL_FENCE_COLUMNS_4 = Object.freeze([
  ['exam_maintenance_fence', 'singleton', 'boolean'],
  ['exam_maintenance_fence', 'fence_id', 'uuid'],
  ['exam_maintenance_fence', 'actor_user_id', 'uuid'],
  ['exam_maintenance_fence', 'actor_session_id', 'uuid'],
]);

export const R3_CONTINUITY_SAFETY_BOUNDARY = Object.freeze({
  runnerId: SL10_RC7_R3_RUNNER_ID,
  snapshotMode: 'REPEATABLE_READ_READ_ONLY_SINGLE_TX',
  unsupportedLedgersFailClosedAs: 'UNKNOWN',
  periodicWatchdogIsAtomicExclusion: false,
  advisoryLocksMvccNote:
    'pg_locks mencerminkan keadaan kunci advisory langsung pada saat kueri dieksekusi di luar isolasi snapshot MVCC tabel biasa; REPEATABLE READ menyamakan seluruh bacaan tabel dan memaksa snap1 == snap2, tetapi tetap BUKAN penguncian atomik yang mencegah admin memulai ujian resmi sesudah transaksi selesai.',
  explanation:
    'Transaksi tunggal REPEATABLE READ READ ONLY menjamin konsistensi antara klasifikasi skema/ledger dan pembacaan aktivitas lintas periode; batas keselamatan operasional tetap mewajibkan jendela bebas ujian terkoordinasi sekolah, pengecekan ulang pra-fase, dan penghentian unit staging oleh watchdog.',
});

export { DUAL_LEDGER_CONTINUITY_PIN };

export function parseStrictIsoUtcTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    return null;
  }
  return Date.parse(trimmed);
}

export function validateSafetyStatePayload(
  rawObj,
  { expectedRunId, maxStaleSec = 180, nowMs = Date.now(), maxServerSkewSec = 300 } = {}
) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('SAFETY_STATE_MALFORMED: objek JSON state keselamatan tidak valid.');
  }
  if (expectedRunId && rawObj.runId !== expectedRunId) {
    throw new Error(`SAFETY_STATE_RUN_MISMATCH: expected=${expectedRunId}, actual=${String(rawObj.runId ?? '')}`);
  }
  const checkedMs = parseStrictIsoUtcTimestamp(rawObj.checkedAtUtc);
  if (checkedMs === null) {
    throw new Error(`SAFETY_STATE_MALFORMED_TIMESTAMP: checkedAtUtc=${String(rawObj.checkedAtUtc ?? '')}`);
  }
  const ageSec = (nowMs - checkedMs) / 1000;
  if (!Number.isFinite(ageSec) || ageSec < -5 || ageSec > maxStaleSec) {
    throw new Error(`SAFETY_STATE_STALE: ageSec=${Math.round(ageSec)} > maxStaleSec=${maxStaleSec}`);
  }
  if (rawObj.serverNow !== undefined && rawObj.serverNow !== null && rawObj.serverNow !== '') {
    const srvMs = parseStrictIsoUtcTimestamp(rawObj.serverNow);
    if (srvMs === null) {
      throw new Error(`SAFETY_STATE_MALFORMED_SERVER_NOW: ${String(rawObj.serverNow)}`);
    }
    const skewSec = Math.abs(checkedMs - srvMs) / 1000;
    if (skewSec > maxServerSkewSec) {
      throw new Error(`SAFETY_STATE_SERVER_SKEW: skewSec=${Math.round(skewSec)} > ${maxServerSkewSec}`);
    }
  }
  if (rawObj.periodicWatchdogIsAtomicExclusion !== false) {
    throw new Error('SAFETY_STATE_CONTRADICTORY_BOUNDARY: periodicWatchdogIsAtomicExclusion harus false.');
  }
  if (rawObj.continuityState !== 'INACTIVE' || rawObj.disruptiveOpsBlocked !== false) {
    throw new Error(
      `PROD_CONTINUITY_ABORT: state=${String(rawObj.continuityState ?? 'UNKNOWN')}, reason=${String(rawObj.reasonCode ?? 'UNKNOWN')}`
    );
  }
  return { valid: true, ageSec: Number(ageSec.toFixed(2)), reasonCode: String(rawObj.reasonCode ?? '') };
}

export function verifyBashLibParity(libPath = path.join(__dir, 'sl10-rc7-r3-continuity-lib.sh')) {
  const txt = fs.readFileSync(libPath, 'utf8');
  assert.equal(txt.includes('\r'), false, 'Bash continuity lib must be LF-only.');
  const nonCommentLines = txt.split('\n').filter((line) => !line.trimStart().startsWith('#'));
  assert.equal(
    nonCommentLines.some((line) => /\bmktemp\b/.test(line)),
    false,
    'Bash continuity lib must NOT invoke mktemp.'
  );
  assert.equal(txt.includes('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;'), true);
  assert.equal(txt.includes('SET LOCAL row_security = off;'), true);
  assert.equal(txt.includes('core_full_visibility'), true);
  for (const profile of Object.values(DUAL_LEDGER_CONTINUITY_PIN)) {
    assert.equal(txt.includes(profile.sqlSha256), true, `Missing ledger digest pin for ${profile.profile}`);
  }
  for (const [tbl, col, typ] of CANONICAL_REQUIRED_COLUMNS_23) {
    const pattern = `('${tbl}', '${col}', '${typ}')`;
    assert.equal(txt.includes(pattern), true, `Missing canonical column tuple in Bash lib: ${pattern}`);
  }
  assert.equal(txt.includes("c.relname = 'exam_maintenance_fence'"), true);
  for (const [, col, typ] of CANONICAL_FENCE_COLUMNS_4) {
    const pattern = `('${col}', '${typ}')`;
    assert.equal(txt.includes(pattern), true, `Missing fence column tuple in Bash lib: ${pattern}`);
  }
  return {
    libExists: true,
    lfOnly: true,
    zeroMktemp: true,
    coreColumnCount: CANONICAL_REQUIRED_COLUMNS_23.length,
    fenceColumnCount: CANONICAL_FENCE_COLUMNS_4.length,
    pinnedDigestsVerified: Object.keys(DUAL_LEDGER_CONTINUITY_PIN).length,
  };
}

export function runR3ContinuityContractSelfTest() {
  assert.equal(CANONICAL_REQUIRED_COLUMNS_23.length, 23);
  const perTableCounts = CANONICAL_REQUIRED_COLUMNS_23.reduce((acc, [tbl]) => {
    acc[tbl] = (acc[tbl] ?? 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(perTableCounts, {
    exam_attempts: 5,
    exam_sessions: 8,
    violation_states: 2,
    school_settings: 2,
    exam_periods: 3,
    operational_action_audit: 3,
  });

  // Strict timestamp calendar validation
  assert.notEqual(parseStrictIsoUtcTimestamp('2026-12-07T03:00:00.123456Z'), null);
  assert.equal(parseStrictIsoUtcTimestamp('2026-02-30T00:00:00Z'), null);
  assert.equal(parseStrictIsoUtcTimestamp('2026-12-07-not-a-ts'), null);
  assert.equal(parseStrictIsoUtcTimestamp('2026-12-07T25:00:00Z'), null);

  // Strict safety-state validation
  const nowMs = Date.parse('2026-12-07T03:10:00Z');
  const validState = {
    runId: 'RUN-R3-01',
    checkedAtUtc: '2026-12-07T03:09:30Z',
    serverNow: '2026-12-07T03:09:29.500000Z',
    continuityState: 'INACTIVE',
    disruptiveOpsBlocked: false,
    reasonCode: 'VERIFIED_INACTIVE_L42',
    periodicWatchdogIsAtomicExclusion: false,
  };
  assert.equal(validateSafetyStatePayload(validState, { expectedRunId: 'RUN-R3-01', nowMs }).valid, true);
  assert.throws(() => validateSafetyStatePayload({ ...validState, runId: 'OTHER' }, { expectedRunId: 'RUN-R3-01', nowMs }), /RUN_MISMATCH/);
  assert.throws(() => validateSafetyStatePayload({ ...validState, checkedAtUtc: '2026-12-07T03:00:00Z' }, { expectedRunId: 'RUN-R3-01', maxStaleSec: 180, nowMs }), /STALE/);
  assert.throws(() => validateSafetyStatePayload({ ...validState, serverNow: '2026-02-30T00:00:00Z' }, { expectedRunId: 'RUN-R3-01', nowMs }), /SERVER_NOW/);
  assert.throws(() => validateSafetyStatePayload({ ...validState, continuityState: 'ACTIVE' }, { expectedRunId: 'RUN-R3-01', nowMs }), /PROD_CONTINUITY_ABORT/);
  assert.throws(() => validateSafetyStatePayload({ ...validState, disruptiveOpsBlocked: true }, { expectedRunId: 'RUN-R3-01', nowMs }), /PROD_CONTINUITY_ABORT/);
  assert.throws(() => validateSafetyStatePayload({ ...validState, periodicWatchdogIsAtomicExclusion: true }, { expectedRunId: 'RUN-R3-01', nowMs }), /BOUNDARY/);

  const bashParity = verifyBashLibParity();

  return {
    selfTest: 'PASS',
    runnerId: SL10_RC7_R3_RUNNER_ID,
    perTableColumnCounts: perTableCounts,
    totalCoreColumns: CANONICAL_REQUIRED_COLUMNS_23.length,
    totalFenceColumns: CANONICAL_FENCE_COLUMNS_4.length,
    bashParity,
    safetyBoundary: R3_CONTINUITY_SAFETY_BOUNDARY,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  console.log(JSON.stringify(runR3ContinuityContractSelfTest(), null, 2));
}
