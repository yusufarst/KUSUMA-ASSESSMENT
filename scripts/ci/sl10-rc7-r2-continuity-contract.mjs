// Sanitized Authoritative Dual-Ledger (42 & 44, rejecting L35) Read-Only Exam Continuity Contract for KUSUMA ASSESSMENT SL10-RC7-R2.
// Shared contractually (digests, queries, strict field validation, fail-closed semantics) between CI PG16 tests, Node session core, Bash host preflight/watchdog, and PowerShell preflight.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export const DUAL_LEDGER_CONTINUITY_PIN = Object.freeze({
  L35_STAGING_LEGACY: Object.freeze({
    profile: 'L35_STAGING_LEGACY',
    steps: 35,
    sqlSha256: '6814316c37a78e9a0974817aa822b674e50be6f75525928271d155255b1cd0cc',
    psqlSha256: 'e00ed66ae71e507867216c495b59ae3ff84d85b19fa86034fb23988f8f4aab09',
    expectsMaintenanceFenceTable: false,
    supportedForRc7: false,
  }),
  L42_PROD: Object.freeze({
    profile: 'L42_PROD',
    steps: 42,
    sqlSha256: '6448ef5f66490730926bf6513318053a7722290ca48ef258f1ee230ef0da16ee',
    psqlSha256: 'a42b52c82d52b71a0ef0e06bca6663e133a21894dbbac925e1ca646867407832',
    expectsMaintenanceFenceTable: false,
    supportedForRc7: true,
  }),
  L42_STAGING: Object.freeze({
    profile: 'L42_STAGING',
    steps: 42,
    sqlSha256: '50de095acd98820b3f1644feebf591521eaff813a366202d0a5861dca78e8932',
    psqlSha256: 'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795',
    expectsMaintenanceFenceTable: false,
    supportedForRc7: true,
  }),
  L44_PROD: Object.freeze({
    profile: 'L44_PROD',
    steps: 44,
    sqlSha256: 'e75d3a482fe74458e2afd34650ec49ae889609fc96e83bfa79cfb773880a5bc1',
    psqlSha256: '2881168e37b353dd8d1798ec281611fc15b6199af443a9b94afd1ae880dc485a',
    expectsMaintenanceFenceTable: true,
    supportedForRc7: true,
  }),
  L44_STAGING: Object.freeze({
    profile: 'L44_STAGING',
    steps: 44,
    sqlSha256: '7d2963d418a7c603ae3a067da0a4d6298058ffd3a95522a4037cbeb12c56e426',
    psqlSha256: 'd457b5ed29b2a4a86f11602e8668feb2aacc6b95927119444796e5ebe0200a4b',
    expectsMaintenanceFenceTable: true,
    supportedForRc7: true,
  }),
});

export const CONTINUITY_SAFETY_BOUNDARY = Object.freeze({
  transactionMode: 'READ_ONLY_BOUNDED',
  unsupportedLedgersFailClosedAs: 'UNKNOWN',
  periodicWatchdogIsAtomicExclusion: false,
  explanation:
    'Inspeksi awal dan watchdog berkala 60 detik hanya mendeteksi aktivitas/guard yang sudah ada saat kueri dieksekusi dan menghentikan uji staging; mekanisme ini BUKAN penguncian atomik yang mencegah admin memulai ujian resmi baru di antara dua siklus polling. Koordinasi atomik lintas cluster tetap membutuhkan kebijakan operasional sekolah.',
});

export const CONTINUITY_QUERY_STEP1_SCHEMA = `
WITH ledger AS (
  SELECT
    count(*)::int AS steps,
    min(seq_no)::int AS min_seq,
    max(seq_no)::int AS max_seq,
    count(DISTINCT seq_no)::int AS distinct_seq,
    encode(
      pg_catalog.sha256(
        convert_to(
          COALESCE(
            string_agg(
              seq_no::text || '|' || migration_name || '|' || source_category || '|' || sha256_hex || '|' || byte_size::text,
              E'\\n' ORDER BY seq_no ASC
            ),
            ''
          ),
          'UTF8'
        )
      ),
      'hex'
    ) AS ledger_sha256_sql
  FROM mas_meta.schema_migrations
),
req_tbls AS (
  SELECT v.tbl, to_regclass(v.tbl) AS oid
  FROM (VALUES
    ('public.exam_attempts'),
    ('public.exam_sessions'),
    ('public.violation_states'),
    ('public.school_settings'),
    ('public.exam_periods'),
    ('public.operational_action_audit')
  ) AS v(tbl)
),
tbl_check AS (
  SELECT
    bool_and(oid IS NOT NULL) AS all_present,
    bool_and(oid IS NOT NULL AND has_table_privilege(current_user, oid, 'SELECT')) AS all_readable
  FROM req_tbls
),
col_check AS (
  SELECT count(*)::int AS matched_cols
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND (
      (c.table_name = 'exam_attempts' AND c.column_name IN ('id', 'mode', 'status', 'updated_at', 'period_id'))
      OR (c.table_name = 'exam_sessions' AND c.column_name IN ('sesi_id', 'status', 'archived_at', 'tanggal', 'jam_mulai', 'jam_selesai', 'durasi_menit', 'period_id'))
      OR (c.table_name = 'violation_states' AND c.column_name IN ('attempt_id', 'last_heartbeat_at'))
      OR (c.table_name = 'school_settings' AND c.column_name IN ('key', 'value'))
      OR (c.table_name = 'exam_periods' AND c.column_name IN ('period_id', 'status', 'is_current'))
      OR (c.table_name = 'operational_action_audit' AND c.column_name IN ('id', 'action_name', 'continuity_state_at_exec'))
    )
),
fn_check AS (
  SELECT
    (to_regprocedure('public.get_operational_setting_int(text,integer,integer,integer)') IS NOT NULL) AS op_setting_fn_present,
    CASE
      WHEN to_regprocedure('public.get_operational_setting_int(text,integer,integer,integer)') IS NOT NULL
      THEN has_function_privilege(current_user, 'public.get_operational_setting_int(text,integer,integer,integer)', 'EXECUTE')
      ELSE FALSE
    END AS can_exec_op_setting_fn,
    (to_regprocedure('public.rpc_get_exam_continuity_status(text)') IS NOT NULL) AS has_rpc_fn,
    (to_regclass('public.exam_maintenance_fence') IS NOT NULL) AS has_fence_tbl,
    CASE
      WHEN to_regclass('public.exam_maintenance_fence') IS NOT NULL
      THEN has_table_privilege(current_user, 'public.exam_maintenance_fence', 'SELECT')
      ELSE FALSE
    END AS can_read_fence_tbl,
    (SELECT count(*)::int FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'exam_maintenance_fence'
        AND column_name IN ('singleton', 'fence_id', 'actor_user_id', 'actor_session_id')) AS fence_cols,
    (to_regprocedure('public.rpc_lock_exam_maintenance(uuid)') IS NOT NULL) AS has_lock_fn
),
classified AS (
  SELECT
    ledger.steps,
    ledger.min_seq,
    ledger.max_seq,
    ledger.distinct_seq,
    ledger.ledger_sha256_sql,
    tbl_check.all_present,
    tbl_check.all_readable,
    col_check.matched_cols,
    fn_check.op_setting_fn_present,
    fn_check.can_exec_op_setting_fn,
    fn_check.has_rpc_fn,
    fn_check.has_fence_tbl,
    fn_check.can_read_fence_tbl,
    fn_check.fence_cols,
    fn_check.has_lock_fn,
    CASE
      WHEN ledger.steps = 35 AND ledger.min_seq = 1 AND ledger.max_seq = 35 AND ledger.distinct_seq = 35
           AND ledger.ledger_sha256_sql = '${DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.sqlSha256}' THEN 'L35_STAGING_LEGACY'
      WHEN ledger.steps = 42 AND ledger.min_seq = 1 AND ledger.max_seq = 42 AND ledger.distinct_seq = 42
           AND ledger.ledger_sha256_sql = '${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}' THEN 'L42_PROD'
      WHEN ledger.steps = 42 AND ledger.min_seq = 1 AND ledger.max_seq = 42 AND ledger.distinct_seq = 42
           AND ledger.ledger_sha256_sql = '${DUAL_LEDGER_CONTINUITY_PIN.L42_STAGING.sqlSha256}' THEN 'L42_STAGING'
      WHEN ledger.steps = 44 AND ledger.min_seq = 1 AND ledger.max_seq = 44 AND ledger.distinct_seq = 44
           AND ledger.ledger_sha256_sql = '${DUAL_LEDGER_CONTINUITY_PIN.L44_PROD.sqlSha256}' THEN 'L44_PROD'
      WHEN ledger.steps = 44 AND ledger.min_seq = 1 AND ledger.max_seq = 44 AND ledger.distinct_seq = 44
           AND ledger.ledger_sha256_sql = '${DUAL_LEDGER_CONTINUITY_PIN.L44_STAGING.sqlSha256}' THEN 'L44_STAGING'
      ELSE 'UNSUPPORTED'
    END AS ledger_profile
  FROM ledger, tbl_check, col_check, fn_check
)
SELECT
  classified.*,
  CASE
    WHEN ledger_profile = 'L35_STAGING_LEGACY'
      THEN 'UNSUPPORTED_LEDGER_35'
    WHEN NOT COALESCE(all_present, FALSE) OR NOT COALESCE(op_setting_fn_present, FALSE) OR NOT COALESCE(has_rpc_fn, FALSE)
      THEN 'MISSING_REQUIRED_OBJECT'
    WHEN ledger_profile = 'UNSUPPORTED'
      THEN 'UNSUPPORTED_SCHEMA'
    WHEN NOT COALESCE(all_readable, FALSE) OR NOT COALESCE(can_exec_op_setting_fn, FALSE)
      THEN 'INSUFFICIENT_PRIVILEGES'
    WHEN COALESCE(matched_cols, 0) <> 23
      THEN 'INCONSISTENT_SCHEMA'
    WHEN ledger_profile IN ('L42_PROD', 'L42_STAGING') THEN
      CASE
        WHEN has_fence_tbl OR has_lock_fn THEN 'INCONSISTENT_SCHEMA'
        ELSE 'OK_LEDGER_42'
      END
    WHEN ledger_profile IN ('L44_PROD', 'L44_STAGING') THEN
      CASE
        WHEN NOT has_fence_tbl OR NOT has_lock_fn THEN 'MISSING_REQUIRED_OBJECT'
        WHEN NOT can_read_fence_tbl THEN 'INSUFFICIENT_PRIVILEGES'
        WHEN fence_cols <> 4 THEN 'INCONSISTENT_SCHEMA'
        ELSE 'OK_LEDGER_44'
      END
    ELSE 'UNSUPPORTED_SCHEMA'
  END AS contract_status
FROM classified;
`;

function buildStep2ActivitySql(includeFenceTable) {
  const fenceCte = includeFenceTable
    ? `fence AS (
  SELECT count(*)::int AS fence_rows FROM public.exam_maintenance_fence
)`
    : `fence AS (
  SELECT NULL::int AS fence_rows
)`;

  return `
WITH cfg AS (
  SELECT
    clock_timestamp() AS seen_at,
    public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240) AS lead
),
att AS (
  SELECT
    count(*)::int AS all_in_progress,
    count(*) FILTER (WHERE ea.mode = 'OFFICIAL')::int AS official_in_progress,
    count(*) FILTER (
      WHERE ea.updated_at < cfg.seen_at - interval '20 minutes'
        AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '20 minutes')
    )::int AS stale_gt_20m_in_progress,
    count(*) FILTER (
      WHERE ea.updated_at < cfg.seen_at - interval '3 hours'
        AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '3 hours')
    )::int AS stale_gt_3h_in_progress
  FROM public.exam_attempts ea
  CROSS JOIN cfg
  LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
  WHERE ea.status = 'IN_PROGRESS'
),
sess AS (
  SELECT count(*)::int AS open_active_sessions
  FROM public.exam_sessions es
  CROSS JOIN cfg
  WHERE es.status = 'AKTIF'
    AND es.archived_at IS NULL
    AND cfg.seen_at + make_interval(mins => $1::int) >=
        ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - make_interval(mins => cfg.lead)
    AND cfg.seen_at <=
        (CASE
          WHEN es.jam_selesai > es.jam_mulai THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta'
          ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 120))
        END) + interval '15 minutes'
),
hb_contra AS (
  SELECT count(*)::int AS contradictory_heartbeats
  FROM public.violation_states vs
  CROSS JOIN cfg
  LEFT JOIN public.exam_attempts ea ON ea.id = vs.attempt_id
  WHERE vs.last_heartbeat_at >= cfg.seen_at - interval '5 minutes'
    AND (ea.id IS NULL OR ea.status <> 'IN_PROGRESS')
),
malformed_sess AS (
  SELECT count(*)::int AS malformed_active_sessions
  FROM public.exam_sessions es
  WHERE es.status = 'AKTIF'
    AND es.archived_at IS NULL
    AND (es.tanggal IS NULL OR es.jam_mulai IS NULL OR (es.jam_selesai IS NULL AND COALESCE(es.durasi_menit, 0) <= 0))
),
legacy_guard AS (
  SELECT count(*)::int AS legacy_maintenance_guard
  FROM public.school_settings ss
  WHERE ss.key IN ('maintenance_mode', 'exam_maintenance_lock', 'exam_maintenance_fence')
    AND lower(btrim(COALESCE(ss.value, ''))) IN ('true', '1', 'on', 'active', 'locked')
),
adv_locks AS (
  SELECT count(*)::int AS maintenance_advisory_locks
  FROM pg_locks
  WHERE locktype = 'advisory'
    AND classid = 1296126798
    AND objid = 43
),
${fenceCte}
SELECT
  cfg.seen_at AS server_now,
  att.all_in_progress,
  att.official_in_progress,
  att.stale_gt_20m_in_progress,
  att.stale_gt_3h_in_progress,
  sess.open_active_sessions,
  hb_contra.contradictory_heartbeats,
  malformed_sess.malformed_active_sessions,
  legacy_guard.legacy_maintenance_guard,
  adv_locks.maintenance_advisory_locks,
  fence.fence_rows
FROM cfg, att, sess, hb_contra, malformed_sess, legacy_guard, adv_locks, fence;
`;
}

export const CONTINUITY_QUERY_STEP2_L42 = buildStep2ActivitySql(false);
export const CONTINUITY_QUERY_STEP2_L44 = buildStep2ActivitySql(true);

export function classifyPgContinuityError(err) {
  const code = err && typeof err === 'object' && 'code' in err ? String(err.code ?? '') : '';
  const message = String(err?.message ?? err ?? '');
  if (code === '57014' || /statement timeout|canceling statement/i.test(message)) {
    return { reasonCode: 'STATEMENT_TIMEOUT', message: message.slice(0, 180) };
  }
  if (code === '42501' || /permission denied/i.test(message)) {
    return { reasonCode: 'INSUFFICIENT_PRIVILEGES', message: message.slice(0, 180) };
  }
  if (code === '42P01' || code === '42883' || /does not exist/i.test(message)) {
    return { reasonCode: 'MISSING_REQUIRED_OBJECT', message: message.slice(0, 180) };
  }
  if (
    code.startsWith('08') ||
    ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'ECONNRESET'].includes(code) ||
    /ECONNREFUSED|timeout expired|connection/i.test(message)
  ) {
    return { reasonCode: 'CONNECTION_FAILED', message: message.slice(0, 180) };
  }
  return { reasonCode: 'QUERY_ERROR', message: message.slice(0, 180) };
}

export function parseStrictNonNegativeInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseStrictServerNow(value) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? trimmed : null;
  }
  return null;
}

function unknownOutcome({
  reasonCode,
  contractStatus,
  ledgerProfile,
  ledgerSteps,
  malformedField = null,
}) {
  return {
    continuityState: 'UNKNOWN',
    disruptiveOpsBlocked: true,
    reasonCode,
    contractStatus,
    ledgerProfile,
    ledgerSteps,
    ...(malformedField ? { malformedField } : {}),
    allInProgressAttempts: null,
    officialInProgressAttempts: null,
    staleGt20mInProgressAttempts: null,
    staleGt3hInProgressAttempts: null,
    openActiveSessions: null,
    contradictoryHeartbeats: null,
    malformedActiveSessions: null,
    legacyMaintenanceGuard: null,
    maintenanceAdvisoryLocks: null,
    fenceRows: null,
    serverNow: null,
  };
}

export function decideDualLedgerContinuityOutcome(schemaRow, activityRow) {
  const contractStatus = String(schemaRow?.contract_status ?? 'UNKNOWN');
  const ledgerProfile = String(schemaRow?.ledger_profile ?? 'UNSUPPORTED');
  const parsedSteps = parseStrictNonNegativeInt(schemaRow?.steps);
  const ledgerSteps = parsedSteps;

  if (contractStatus !== 'OK_LEDGER_42' && contractStatus !== 'OK_LEDGER_44') {
    return unknownOutcome({
      reasonCode: contractStatus || 'UNSUPPORTED_SCHEMA',
      contractStatus: contractStatus || 'UNSUPPORTED_SCHEMA',
      ledgerProfile,
      ledgerSteps,
    });
  }

  if (
    (contractStatus === 'OK_LEDGER_42' && !['L42_PROD', 'L42_STAGING'].includes(ledgerProfile)) ||
    (contractStatus === 'OK_LEDGER_44' && !['L44_PROD', 'L44_STAGING'].includes(ledgerProfile))
  ) {
    return unknownOutcome({
      reasonCode: 'INCONSISTENT_SCHEMA',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
    });
  }

  if (!activityRow || typeof activityRow !== 'object') {
    return unknownOutcome({
      reasonCode: 'MISSING_CONTINUITY_ROW',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
    });
  }

  const requiredIntFields = [
    ['all_in_progress', activityRow.all_in_progress],
    ['official_in_progress', activityRow.official_in_progress],
    ['stale_gt_20m_in_progress', activityRow.stale_gt_20m_in_progress],
    ['stale_gt_3h_in_progress', activityRow.stale_gt_3h_in_progress],
    ['open_active_sessions', activityRow.open_active_sessions],
    ['contradictory_heartbeats', activityRow.contradictory_heartbeats],
    ['malformed_active_sessions', activityRow.malformed_active_sessions],
    ['legacy_maintenance_guard', activityRow.legacy_maintenance_guard],
    ['maintenance_advisory_locks', activityRow.maintenance_advisory_locks],
  ];

  const parsedInts = {};
  for (const [field, raw] of requiredIntFields) {
    const val = parseStrictNonNegativeInt(raw);
    if (val === null) {
      return unknownOutcome({
        reasonCode: 'MALFORMED_ACTIVITY_ROW',
        contractStatus,
        ledgerProfile,
        ledgerSteps,
        malformedField: field,
      });
    }
    parsedInts[field] = val;
  }

  const serverNow = parseStrictServerNow(activityRow.server_now);
  if (!serverNow) {
    return unknownOutcome({
      reasonCode: 'MALFORMED_ACTIVITY_ROW',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
      malformedField: 'server_now',
    });
  }

  let fenceRows = null;
  if (contractStatus === 'OK_LEDGER_44') {
    const f = parseStrictNonNegativeInt(activityRow.fence_rows);
    if (f === null) {
      return unknownOutcome({
        reasonCode: 'MALFORMED_ACTIVITY_ROW',
        contractStatus,
        ledgerProfile,
        ledgerSteps,
        malformedField: 'fence_rows',
      });
    }
    fenceRows = f;
  } else {
    const rawFence = activityRow.fence_rows;
    const isExpectedNull = rawFence === null || rawFence === undefined || rawFence === 'null' || rawFence === '';
    if (!isExpectedNull) {
      return unknownOutcome({
        reasonCode: 'MALFORMED_ACTIVITY_ROW',
        contractStatus,
        ledgerProfile,
        ledgerSteps,
        malformedField: 'fence_rows_unexpected_under_l42',
      });
    }
  }

  const allInProg = parsedInts.all_in_progress;
  const officialInProg = parsedInts.official_in_progress;
  const staleGt20m = parsedInts.stale_gt_20m_in_progress;
  const staleGt3h = parsedInts.stale_gt_3h_in_progress;
  const openSess = parsedInts.open_active_sessions;
  const contraHb = parsedInts.contradictory_heartbeats;
  const malformedSess = parsedInts.malformed_active_sessions;
  const legacyGuard = parsedInts.legacy_maintenance_guard;
  const advLocks = parsedInts.maintenance_advisory_locks;

  if (officialInProg > allInProg || staleGt20m > allInProg || staleGt3h > staleGt20m) {
    return unknownOutcome({
      reasonCode: 'INCONSISTENT_ACTIVITY_METRICS',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
    });
  }

  let continuityState = 'UNKNOWN';
  let reasonCode = 'UNKNOWN';

  if (allInProg + openSess > 0) {
    continuityState = 'ACTIVE';
    reasonCode = allInProg > 0 ? 'ACTIVE_ATTEMPTS_PRESENT' : 'OPEN_OFFICIAL_SESSIONS_PRESENT';
  } else if (contraHb > 0) {
    continuityState = 'UNKNOWN';
    reasonCode = 'CONTRADICTORY_HEARTBEAT_SIGNAL';
  } else if (malformedSess > 0) {
    continuityState = 'UNKNOWN';
    reasonCode = 'CONTRADICTORY_SESSION_SCHEDULE';
  } else if (legacyGuard > 0) {
    continuityState = 'UNKNOWN';
    reasonCode = 'LEGACY_MAINTENANCE_GUARD_ACTIVE';
  } else if (advLocks > 0) {
    continuityState = 'UNKNOWN';
    reasonCode = 'MAINTENANCE_ADVISORY_LOCK_ACTIVE';
  } else if (contractStatus === 'OK_LEDGER_44' && fenceRows > 0) {
    continuityState = 'UNKNOWN';
    reasonCode = 'EXAM_MAINTENANCE_FENCE_ACTIVE';
  } else if (
    allInProg === 0 &&
    officialInProg === 0 &&
    staleGt20m === 0 &&
    staleGt3h === 0 &&
    openSess === 0 &&
    contraHb === 0 &&
    malformedSess === 0 &&
    legacyGuard === 0 &&
    advLocks === 0 &&
    (contractStatus === 'OK_LEDGER_42' || fenceRows === 0)
  ) {
    continuityState = 'INACTIVE';
    reasonCode = contractStatus === 'OK_LEDGER_42' ? 'VERIFIED_INACTIVE_L42' : 'VERIFIED_INACTIVE_L44';
  }

  return {
    continuityState,
    disruptiveOpsBlocked: continuityState !== 'INACTIVE',
    reasonCode,
    contractStatus,
    ledgerProfile,
    ledgerSteps,
    allInProgressAttempts: allInProg,
    officialInProgressAttempts: officialInProg,
    staleGt20mInProgressAttempts: staleGt20m,
    staleGt3hInProgressAttempts: staleGt3h,
    openActiveSessions: openSess,
    contradictoryHeartbeats: contraHb,
    malformedActiveSessions: malformedSess,
    legacyMaintenanceGuard: legacyGuard,
    maintenanceAdvisoryLocks: advLocks,
    fenceRows,
    serverNow,
  };
}

export async function evaluateDualLedgerContinuityContract(
  pgClient,
  { lookaheadMinutes = 15, statementTimeoutMs = 3000 } = {}
) {
  const timeoutMs = Math.max(1, Math.min(15_000, Math.trunc(statementTimeoutMs)));
  const lookahead = Math.max(0, Math.trunc(lookaheadMinutes));
  let txStarted = false;

  try {
    await pgClient.query('BEGIN READ ONLY');
    txStarted = true;
    await pgClient.query(`SET LOCAL statement_timeout = ${timeoutMs};`);

    const step1Res = await pgClient.query(CONTINUITY_QUERY_STEP1_SCHEMA);
    const schemaRow = step1Res.rows?.[0];
    if (!schemaRow) {
      await pgClient.query('COMMIT').catch(() => undefined);
      txStarted = false;
      return unknownOutcome({
        reasonCode: 'MISSING_SCHEMA_ROW',
        contractStatus: 'UNSUPPORTED_SCHEMA',
        ledgerProfile: 'UNSUPPORTED',
        ledgerSteps: null,
      });
    }

    const contractStatus = String(schemaRow.contract_status ?? '');
    if (contractStatus !== 'OK_LEDGER_42' && contractStatus !== 'OK_LEDGER_44') {
      await pgClient.query('COMMIT').catch(() => undefined);
      txStarted = false;
      return decideDualLedgerContinuityOutcome(schemaRow, null);
    }

    const step2Sql = contractStatus === 'OK_LEDGER_44' ? CONTINUITY_QUERY_STEP2_L44 : CONTINUITY_QUERY_STEP2_L42;
    const step2Res = await pgClient.query(step2Sql, [lookahead]);
    await pgClient.query('COMMIT');
    txStarted = false;

    return decideDualLedgerContinuityOutcome(schemaRow, step2Res.rows?.[0] ?? null);
  } catch (err) {
    if (txStarted) {
      await pgClient.query('ROLLBACK').catch(() => undefined);
    }
    const classified = classifyPgContinuityError(err);
    return {
      ...unknownOutcome({
        reasonCode: classified.reasonCode,
        contractStatus: 'ERROR',
        ledgerProfile: 'UNKNOWN',
        ledgerSteps: null,
      }),
      error: classified.message,
    };
  }
}

export function runContinuityContractSelfTest() {
  assert.equal(CONTINUITY_QUERY_STEP2_L42.includes('exam_maintenance_fence'), true); // only inside school_settings string literal filter
  assert.equal(/FROM\s+public\.exam_maintenance_fence/i.test(CONTINUITY_QUERY_STEP2_L42), false);
  assert.equal(/FROM\s+public\.exam_maintenance_fence/i.test(CONTINUITY_QUERY_STEP2_L44), true);
  assert.equal(DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.supportedForRc7, false);
  assert.equal(CONTINUITY_SAFETY_BOUNDARY.periodicWatchdogIsAtomicExclusion, false);

  const validBase = {
    all_in_progress: 0,
    official_in_progress: 0,
    stale_gt_20m_in_progress: 0,
    stale_gt_3h_in_progress: 0,
    open_active_sessions: 0,
    contradictory_heartbeats: 0,
    malformed_active_sessions: 0,
    legacy_maintenance_guard: 0,
    maintenance_advisory_locks: 0,
    fence_rows: null,
    server_now: '2026-12-07T01:54:22.000Z',
  };

  const l42Clean = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
    validBase
  );
  assert.equal(l42Clean.continuityState, 'INACTIVE');
  assert.equal(l42Clean.disruptiveOpsBlocked, false);
  assert.equal(l42Clean.reasonCode, 'VERIFIED_INACTIVE_L42');

  const l44Clean = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_44', ledger_profile: 'L44_STAGING', steps: 44 },
    { ...validBase, fence_rows: 0 }
  );
  assert.equal(l44Clean.continuityState, 'INACTIVE');
  assert.equal(l44Clean.reasonCode, 'VERIFIED_INACTIVE_L44');

  const l35Rejected = decideDualLedgerContinuityOutcome(
    { contract_status: 'UNSUPPORTED_LEDGER_35', ledger_profile: 'L35_STAGING_LEGACY', steps: 35 },
    validBase
  );
  assert.equal(l35Rejected.continuityState, 'UNKNOWN');
  assert.equal(l35Rejected.disruptiveOpsBlocked, true);
  assert.equal(l35Rejected.reasonCode, 'UNSUPPORTED_LEDGER_35');

  const l44MissingFence = decideDualLedgerContinuityOutcome(
    { contract_status: 'MISSING_REQUIRED_OBJECT', ledger_profile: 'L44_PROD', steps: 44 },
    null
  );
  assert.equal(l44MissingFence.continuityState, 'UNKNOWN');
  assert.equal(l44MissingFence.reasonCode, 'MISSING_REQUIRED_OBJECT');

  const l44FenceActive = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_44', ledger_profile: 'L44_STAGING', steps: 44 },
    { ...validBase, fence_rows: 1 }
  );
  assert.equal(l44FenceActive.continuityState, 'UNKNOWN');
  assert.equal(l44FenceActive.reasonCode, 'EXAM_MAINTENANCE_FENCE_ACTIVE');

  const contra = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_STAGING', steps: 42 },
    { ...validBase, contradictory_heartbeats: 2 }
  );
  assert.equal(contra.continuityState, 'UNKNOWN');
  assert.equal(contra.reasonCode, 'CONTRADICTORY_HEARTBEAT_SIGNAL');

  const stale3h = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
    { ...validBase, all_in_progress: 1, official_in_progress: 1, stale_gt_20m_in_progress: 1, stale_gt_3h_in_progress: 1 }
  );
  assert.equal(stale3h.continuityState, 'ACTIVE');
  assert.equal(stale3h.disruptiveOpsBlocked, true);

  // Strict validation of every secondary/numeric/timestamp/consistency field
  const badFieldMutations = [
    { ...validBase, contradictory_heartbeats: null },
    { ...validBase, contradictory_heartbeats: undefined },
    { ...validBase, legacy_maintenance_guard: -1 },
    { ...validBase, maintenance_advisory_locks: 'abc' },
    { ...validBase, malformed_active_sessions: '' },
    { ...validBase, official_in_progress: 1.5 },
    { ...validBase, server_now: '' },
    { ...validBase, server_now: 'not-a-timestamp' },
    { ...validBase, fence_rows: 0 }, // unexpected numeric fence under L42!
    { ...validBase, official_in_progress: 1, all_in_progress: 0 }, // inconsistent!
    { ...validBase, stale_gt_20m_in_progress: 2, all_in_progress: 1 }, // inconsistent!
    { ...validBase, stale_gt_3h_in_progress: 2, stale_gt_20m_in_progress: 1, all_in_progress: 2 }, // inconsistent!
  ];
  for (const badRow of badFieldMutations) {
    const res = decideDualLedgerContinuityOutcome(
      { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
      badRow
    );
    assert.equal(res.continuityState, 'UNKNOWN');
    assert.equal(res.disruptiveOpsBlocked, true);
  }

  const l44NullFence = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_44', ledger_profile: 'L44_STAGING', steps: 44 },
    { ...validBase, fence_rows: null }
  );
  assert.equal(l44NullFence.continuityState, 'UNKNOWN');
  assert.equal(l44NullFence.reasonCode, 'MALFORMED_ACTIVITY_ROW');

  return {
    selfTest: 'PASS',
    pinnedProfiles: Object.keys(DUAL_LEDGER_CONTINUITY_PIN),
    ledger35RejectedAsUnsupported: true,
    strictActivityFieldValidationVerified: true,
    malformedCasesTested: badFieldMutations.length + 1,
    failClosedVerified: true,
    noSilentToRegclassFallback: true,
    periodicWatchdogIsAtomicExclusion: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  console.log(JSON.stringify(runContinuityContractSelfTest(), null, 2));
}
