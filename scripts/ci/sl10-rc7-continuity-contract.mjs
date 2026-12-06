// Sanitized Authoritative Dual-Ledger (42 & 44) Read-Only Exam Continuity Contract for KUSUMA ASSESSMENT SL10-RC7.
// Shared contractually (digests, queries, fail-closed semantics) between CI PG16 tests, Node staging session, and Bash host preflight/watchdog.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export const DUAL_LEDGER_CONTINUITY_PIN = Object.freeze({
  L42_PROD: Object.freeze({
    profile: 'L42_PROD',
    steps: 42,
    sqlSha256: '6448ef5f66490730926bf6513318053a7722290ca48ef258f1ee230ef0da16ee',
    psqlSha256: 'a42b52c82d52b71a0ef0e06bca6663e133a21894dbbac925e1ca646867407832',
    expectsMaintenanceFenceTable: false,
  }),
  L42_STAGING: Object.freeze({
    profile: 'L42_STAGING',
    steps: 42,
    sqlSha256: '50de095acd98820b3f1644feebf591521eaff813a366202d0a5861dca78e8932',
    psqlSha256: 'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795',
    expectsMaintenanceFenceTable: false,
  }),
  L44_PROD: Object.freeze({
    profile: 'L44_PROD',
    steps: 44,
    sqlSha256: 'e75d3a482fe74458e2afd34650ec49ae889609fc96e83bfa79cfb773880a5bc1',
    psqlSha256: '2881168e37b353dd8d1798ec281611fc15b6199af443a9b94afd1ae880dc485a',
    expectsMaintenanceFenceTable: true,
  }),
  L44_STAGING: Object.freeze({
    profile: 'L44_STAGING',
    steps: 44,
    sqlSha256: '7d2963d418a7c603ae3a067da0a4d6298058ffd3a95522a4037cbeb12c56e426',
    psqlSha256: 'd457b5ed29b2a4a86f11602e8668feb2aacc6b95927119444796e5ebe0200a4b',
    expectsMaintenanceFenceTable: true,
  }),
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

export function decideDualLedgerContinuityOutcome(schemaRow, activityRow) {
  const contractStatus = String(schemaRow?.contract_status ?? 'UNKNOWN');
  const ledgerProfile = String(schemaRow?.ledger_profile ?? 'UNSUPPORTED');
  const ledgerSteps = Number.isFinite(Number(schemaRow?.steps)) ? Number(schemaRow.steps) : null;

  if (contractStatus !== 'OK_LEDGER_42' && contractStatus !== 'OK_LEDGER_44') {
    return {
      continuityState: 'UNKNOWN',
      disruptiveOpsBlocked: true,
      reasonCode: contractStatus || 'UNSUPPORTED_SCHEMA',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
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

  if (!activityRow || activityRow.all_in_progress === null || activityRow.open_active_sessions === null) {
    return {
      continuityState: 'UNKNOWN',
      disruptiveOpsBlocked: true,
      reasonCode: 'MISSING_CONTINUITY_ROW',
      contractStatus,
      ledgerProfile,
      ledgerSteps,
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

  const allInProg = Number(activityRow.all_in_progress);
  const officialInProg = Number(activityRow.official_in_progress ?? 0);
  const staleGt20m = Number(activityRow.stale_gt_20m_in_progress ?? 0);
  const staleGt3h = Number(activityRow.stale_gt_3h_in_progress ?? 0);
  const openSess = Number(activityRow.open_active_sessions);
  const contraHb = Number(activityRow.contradictory_heartbeats ?? 0);
  const malformedSess = Number(activityRow.malformed_active_sessions ?? 0);
  const legacyGuard = Number(activityRow.legacy_maintenance_guard ?? 0);
  const advLocks = Number(activityRow.maintenance_advisory_locks ?? 0);
  const fenceRows = contractStatus === 'OK_LEDGER_44' ? Number(activityRow.fence_rows) : null;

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
  } else if (contractStatus === 'OK_LEDGER_44' && (!Number.isFinite(fenceRows) || fenceRows > 0)) {
    continuityState = 'UNKNOWN';
    reasonCode = 'EXAM_MAINTENANCE_FENCE_ACTIVE';
  } else {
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
    serverNow:
      activityRow.server_now instanceof Date
        ? activityRow.server_now.toISOString()
        : String(activityRow.server_now),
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
      return {
        continuityState: 'UNKNOWN',
        disruptiveOpsBlocked: true,
        reasonCode: 'MISSING_SCHEMA_ROW',
        contractStatus: 'UNSUPPORTED_SCHEMA',
        ledgerProfile: 'UNSUPPORTED',
        ledgerSteps: null,
      };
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
      continuityState: 'UNKNOWN',
      disruptiveOpsBlocked: true,
      reasonCode: classified.reasonCode,
      contractStatus: 'ERROR',
      ledgerProfile: 'UNKNOWN',
      ledgerSteps: null,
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
      error: classified.message,
    };
  }
}

export function runContinuityContractSelfTest() {
  assert.equal(CONTINUITY_QUERY_STEP2_L42.includes('exam_maintenance_fence'), true); // only inside school_settings string literal list, zero table reference!
  assert.equal(/FROM\s+public\.exam_maintenance_fence/i.test(CONTINUITY_QUERY_STEP2_L42), false);
  assert.equal(/FROM\s+public\.exam_maintenance_fence/i.test(CONTINUITY_QUERY_STEP2_L44), true);

  const l42Clean = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
    {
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
      server_now: '2026-12-06T18:00:00.000Z',
    }
  );
  assert.equal(l42Clean.continuityState, 'INACTIVE');
  assert.equal(l42Clean.disruptiveOpsBlocked, false);
  assert.equal(l42Clean.reasonCode, 'VERIFIED_INACTIVE_L42');

  const l44MissingFence = decideDualLedgerContinuityOutcome(
    { contract_status: 'MISSING_REQUIRED_OBJECT', ledger_profile: 'L44_PROD', steps: 44 },
    null
  );
  assert.equal(l44MissingFence.continuityState, 'UNKNOWN');
  assert.equal(l44MissingFence.disruptiveOpsBlocked, true);
  assert.equal(l44MissingFence.reasonCode, 'MISSING_REQUIRED_OBJECT');

  const l44FenceActive = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_44', ledger_profile: 'L44_STAGING', steps: 44 },
    {
      all_in_progress: 0,
      official_in_progress: 0,
      stale_gt_20m_in_progress: 0,
      stale_gt_3h_in_progress: 0,
      open_active_sessions: 0,
      contradictory_heartbeats: 0,
      malformed_active_sessions: 0,
      legacy_maintenance_guard: 0,
      maintenance_advisory_locks: 0,
      fence_rows: 1,
      server_now: '2026-12-06T18:00:00.000Z',
    }
  );
  assert.equal(l44FenceActive.continuityState, 'UNKNOWN');
  assert.equal(l44FenceActive.disruptiveOpsBlocked, true);
  assert.equal(l44FenceActive.reasonCode, 'EXAM_MAINTENANCE_FENCE_ACTIVE');

  const contra = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_STAGING', steps: 42 },
    {
      all_in_progress: 0,
      official_in_progress: 0,
      stale_gt_20m_in_progress: 0,
      stale_gt_3h_in_progress: 0,
      open_active_sessions: 0,
      contradictory_heartbeats: 2,
      malformed_active_sessions: 0,
      legacy_maintenance_guard: 0,
      maintenance_advisory_locks: 0,
      fence_rows: null,
      server_now: '2026-12-06T18:00:00.000Z',
    }
  );
  assert.equal(contra.continuityState, 'UNKNOWN');
  assert.equal(contra.disruptiveOpsBlocked, true);
  assert.equal(contra.reasonCode, 'CONTRADICTORY_HEARTBEAT_SIGNAL');

  const stale3h = decideDualLedgerContinuityOutcome(
    { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
    {
      all_in_progress: 1,
      official_in_progress: 1,
      stale_gt_20m_in_progress: 1,
      stale_gt_3h_in_progress: 1,
      open_active_sessions: 0,
      contradictory_heartbeats: 0,
      malformed_active_sessions: 0,
      legacy_maintenance_guard: 0,
      maintenance_advisory_locks: 0,
      fence_rows: null,
      server_now: '2026-12-06T18:00:00.000Z',
    }
  );
  assert.equal(stale3h.continuityState, 'ACTIVE');
  assert.equal(stale3h.disruptiveOpsBlocked, true);

  return {
    selfTest: 'PASS',
    pinnedProfiles: Object.keys(DUAL_LEDGER_CONTINUITY_PIN),
    failClosedVerified: true,
    noSilentToRegclassFallback: true,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  console.log(JSON.stringify(runContinuityContractSelfTest(), null, 2));
}
