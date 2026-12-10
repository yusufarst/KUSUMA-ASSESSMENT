#!/usr/bin/env bash
# SL10-RC11-R1 Multi-Ledger Read-Only Continuity Library (L42/L44/L48; pure ASCII, LF-only, zero mktemp).
if [ "${R10_CONTINUITY_LIB_LOADED:-0}" != "1" ]; then
R10_CONTINUITY_LIB_LOADED=1

R10_CONT_RUNNER_ID="MAS-V4-SL10-RC11-R1-1000U-7200S"
R10_L35_STAGING_SQL_SHA256="6814316c37a78e9a0974817aa822b674e50be6f75525928271d155255b1cd0cc"
R10_L42_PROD_SQL_SHA256="6448ef5f66490730926bf6513318053a7722290ca48ef258f1ee230ef0da16ee"
R10_L42_STAGING_SQL_SHA256="50de095acd98820b3f1644feebf591521eaff813a366202d0a5861dca78e8932"
R10_L44_PROD_SQL_SHA256="e75d3a482fe74458e2afd34650ec49ae889609fc96e83bfa79cfb773880a5bc1"
R10_L44_STAGING_SQL_SHA256="7d2963d418a7c603ae3a067da0a4d6298058ffd3a95522a4037cbeb12c56e426"
R10_L48_PROD_SQL_SHA256="0912f9045275e41bf997d444ff7f972fa696e154fd86db223978d16a6f801e5a"
R10_L48_STAGING_SQL_SHA256="87f0c57e06c9e3962b8512568015e6a2c4990aba1945cc377d9e6b581b517827"
R10_L49_PROD_SQL_SHA256="13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8"
R10_L49_STAGING_SQL_SHA256="74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86"

r10_cont_reset() {
  R10_CONT_STATE="UNKNOWN"
  R10_CONT_REASON="NOT_EVALUATED"
  R10_CONT_CONTRACT="UNKNOWN"
  R10_CONT_PROFILE="UNKNOWN"
  R10_CONT_STEPS=""
  R10_CONT_LEDGER_SHA256=""
  R10_CONT_DB=""
  R10_CONT_PORT=""
  R10_CONT_PG_VER=""
  R10_CONT_SYSID=""
  R10_CONT_USER=""
  R10_CONT_SNAP1=""
  R10_CONT_SNAP2=""
  R10_CONT_SERVER_NOW=""
  R10_CONT_OBSERVED_AT_UTC=""
  R10_CONT_EXPECTED_COLS=""
  R10_CONT_MATCHED_COLS=""
  R10_CONT_MISSING_COLS=""
  R10_CONT_TYPE_MISMATCHES=""
  R10_CONT_ALL_P="0"
  R10_CONT_OFF_P="0"
  R10_CONT_ST20="0"
  R10_CONT_ST3H="0"
  R10_CONT_OPEN_S="0"
  R10_CONT_HB_C="0"
  R10_CONT_MAL_S="0"
  R10_CONT_LEG_G="0"
  R10_CONT_ADV_L="0"
  R10_CONT_F_ROWS="null"
  R10_CONT_DETAIL=""
  R10_CONT_ERR=""
  R10_CONT_AUTH_MODE=""
}

r10_json_escape() {
  local s="${1-}"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/ }"; s="${s//$'\r'/ }"; s="${s//$'\t'/ }"
  printf '%s' "$s"
}

r10_is_nonneg_int() { [[ "${1-}" =~ ^[0-9]+$ ]]; }

r10_parse_iso_utc_epoch() {
  local ts="${1-}" ep="" back=""
  [[ "$ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$ ]] || return 1
  [ "$((10#${ts:5:2}))" -ge 1 ] && [ "$((10#${ts:5:2}))" -le 12 ] && [ "$((10#${ts:8:2}))" -ge 1 ] && [ "$((10#${ts:8:2}))" -le 31 ] && \
    [ "$((10#${ts:11:2}))" -le 23 ] && [ "$((10#${ts:14:2}))" -le 59 ] && [ "$((10#${ts:17:2}))" -le 59 ] || return 1
  ep="$(date -u -d "$ts" '+%s' 2>/dev/null || true)"; [[ "$ep" =~ ^[0-9]+$ ]] || return 1
  back="$(date -u -d "@${ep}" '+%Y-%m-%dT%H:%M:%S' 2>/dev/null || true)"; [ "$back" = "${ts:0:19}" ] || return 1
  printf '%s' "$ep"
}

r10_build_single_tx_continuity_sql() {
  local lookahead="${1:-15}"
  local stmt_ms="${2:-3000}"
  local lock_ms="${3:-1500}"
  local sleep_sec="${4:-0}"
  r10_is_nonneg_int "$lookahead" || lookahead=15
  r10_is_nonneg_int "$stmt_ms" || stmt_ms=3000
  r10_is_nonneg_int "$lock_ms" || lock_ms=1500
  if ! [[ "$sleep_sec" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then sleep_sec="0"; fi

  cat <<EOF
\\set ON_ERROR_STOP 1
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '${stmt_ms}ms';
SET LOCAL lock_timeout = '${lock_ms}ms';
SET LOCAL idle_in_transaction_session_timeout = '5000ms';
SET LOCAL row_security = off;
WITH ledger AS (
  SELECT
    count(*)::int AS steps,
    min(seq_no)::int AS min_seq,
    max(seq_no)::int AS max_seq,
    count(DISTINCT seq_no)::int AS distinct_seq,
    encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(seq_no::text || '|' || migration_name || '|' || source_category || '|' || sha256_hex || '|' || byte_size::text, E'\n' ORDER BY seq_no ASC), ''), 'UTF8')), 'hex') AS ledger_sha256_sql
  FROM mas_meta.schema_migrations
),
req_tbls(tbl) AS (
  VALUES
    ('public.exam_attempts'),
    ('public.exam_sessions'),
    ('public.violation_states'),
    ('public.school_settings'),
    ('public.exam_periods'),
    ('public.operational_action_audit')
),
tbl_resolved AS (
  SELECT
    rt.tbl,
    c.oid AS oid,
    c.relowner AS relowner,
    COALESCE(c.relrowsecurity, FALSE) AS relrowsecurity,
    COALESCE(c.relforcerowsecurity, FALSE) AS relforcerowsecurity
  FROM req_tbls rt
  LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = split_part(rt.tbl, '.', 1)
  LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = split_part(rt.tbl, '.', 2) AND c.relkind IN ('r', 'p')
),
role_info AS (
  SELECT
    current_user::text AS db_user,
    COALESCE(r.rolsuper, FALSE) AS is_super,
    COALESCE(r.rolbypassrls, FALSE) AS can_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user
),
tbl_check AS (
  SELECT
    bool_and(tr.oid IS NOT NULL) AS all_present,
    bool_and(tr.oid IS NOT NULL AND has_table_privilege(current_user, tr.oid, 'SELECT')) AS all_readable,
    bool_or(tr.relrowsecurity) AS any_rls_enabled,
    bool_and(
      tr.oid IS NOT NULL AND (
        NOT tr.relrowsecurity
        OR ri.is_super
        OR ri.can_bypass_rls
        OR (pg_has_role(current_user, tr.relowner, 'MEMBER') AND NOT tr.relforcerowsecurity)
      )
    ) AS core_full_visibility
  FROM tbl_resolved tr
  CROSS JOIN role_info ri
),
expected_core_cols(tbl_name, col_name, expected_type) AS (
  VALUES
    ('exam_attempts', 'id', 'uuid'),
    ('exam_attempts', 'mode', 'text'),
    ('exam_attempts', 'status', 'text'),
    ('exam_attempts', 'updated_at', 'timestamp with time zone'),
    ('exam_attempts', 'period_id', 'text'),
    ('exam_sessions', 'sesi_id', 'text'),
    ('exam_sessions', 'status', 'text'),
    ('exam_sessions', 'archived_at', 'timestamp with time zone'),
    ('exam_sessions', 'tanggal', 'date'),
    ('exam_sessions', 'jam_mulai', 'time without time zone'),
    ('exam_sessions', 'jam_selesai', 'time without time zone'),
    ('exam_sessions', 'durasi_menit', 'integer'),
    ('exam_sessions', 'period_id', 'text'),
    ('violation_states', 'attempt_id', 'uuid'),
    ('violation_states', 'last_heartbeat_at', 'timestamp with time zone'),
    ('school_settings', 'key', 'text'),
    ('school_settings', 'value', 'text'),
    ('exam_periods', 'period_id', 'text'),
    ('exam_periods', 'status', 'text'),
    ('exam_periods', 'is_current', 'boolean'),
    ('operational_action_audit', 'id', 'uuid'),
    ('operational_action_audit', 'action_name', 'text'),
    ('operational_action_audit', 'continuity_state_at_exec', 'text')
),
core_col_join AS (
  SELECT
    ec.tbl_name,
    ec.col_name,
    ec.expected_type,
    a.attname AS actual_col,
    CASE WHEN a.attname IS NOT NULL THEN pg_catalog.format_type(a.atttypid, a.atttypmod) ELSE '' END AS actual_type
  FROM expected_core_cols ec
  LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = ec.tbl_name AND c.relkind IN ('r', 'p')
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = ec.col_name AND a.attnum > 0 AND NOT a.attisdropped
),
col_check AS (
  SELECT
    count(*)::int AS expected_cols,
    count(*) FILTER (WHERE actual_col IS NOT NULL AND actual_type = expected_type)::int AS matched_cols,
    COALESCE(string_agg(tbl_name || '.' || col_name, ',' ORDER BY tbl_name, col_name) FILTER (WHERE actual_col IS NULL), '') AS missing_cols_csv,
    COALESCE(string_agg(tbl_name || '.' || col_name || '=' || actual_type || '!=' || expected_type, ',' ORDER BY tbl_name, col_name) FILTER (WHERE actual_col IS NOT NULL AND actual_type <> expected_type), '') AS type_mismatches_csv
  FROM core_col_join
),
expected_fence_cols(col_name, expected_type) AS (
  VALUES
    ('singleton', 'boolean'),
    ('fence_id', 'uuid'),
    ('actor_user_id', 'uuid'),
    ('actor_session_id', 'uuid')
),
fence_col_join AS (
  SELECT
    ef.col_name,
    ef.expected_type,
    a.attname AS actual_col,
    CASE WHEN a.attname IS NOT NULL THEN pg_catalog.format_type(a.atttypid, a.atttypmod) ELSE '' END AS actual_type
  FROM expected_fence_cols ef
  LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = 'exam_maintenance_fence' AND c.relkind IN ('r', 'p')
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = ef.col_name AND a.attnum > 0 AND NOT a.attisdropped
),
fence_col_check AS (
  SELECT
    count(*)::int AS fence_expected,
    count(*) FILTER (WHERE actual_col IS NOT NULL AND actual_type = expected_type)::int AS fence_matched
  FROM fence_col_join
),
fn_check AS (
  SELECT
    (to_regprocedure('public.get_operational_setting_int(text,integer,integer,integer)') IS NOT NULL) AS op_setting_fn_present,
    CASE WHEN to_regprocedure('public.get_operational_setting_int(text,integer,integer,integer)') IS NOT NULL
         THEN has_function_privilege(current_user, 'public.get_operational_setting_int(text,integer,integer,integer)', 'EXECUTE') ELSE FALSE END AS can_exec_op_setting_fn,
    (to_regprocedure('public.rpc_get_exam_continuity_status(text)') IS NOT NULL) AS has_rpc_fn,
    (to_regclass('public.exam_maintenance_fence') IS NOT NULL) AS has_fence_tbl,
    CASE WHEN to_regclass('public.exam_maintenance_fence') IS NOT NULL
         THEN has_table_privilege(current_user, 'public.exam_maintenance_fence', 'SELECT') ELSE FALSE END AS can_read_fence_tbl,
    COALESCE((SELECT relrowsecurity FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='exam_maintenance_fence'), FALSE) AS fence_rls_enabled,
    COALESCE((SELECT (NOT c.relrowsecurity OR ri.is_super OR ri.can_bypass_rls OR (pg_has_role(current_user, c.relowner, 'MEMBER') AND NOT c.relforcerowsecurity)) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace CROSS JOIN role_info ri WHERE n.nspname='public' AND c.relname='exam_maintenance_fence'), TRUE) AS fence_full_visibility,
    (to_regprocedure('public.rpc_lock_exam_maintenance(uuid)') IS NOT NULL) AS has_lock_fn
),
sys_meta AS (
  SELECT
    current_database()::text AS cur_db,
    COALESCE(NULLIF(current_setting('port', TRUE), ''), '') AS cur_port,
    current_setting('server_version_num')::text AS ver_num,
    pg_current_snapshot()::text AS snap1,
    CASE WHEN has_function_privilege(current_user, 'pg_catalog.pg_control_system()', 'EXECUTE')
         THEN (SELECT system_identifier::text FROM pg_catalog.pg_control_system())
         ELSE '' END AS sys_id
),
classified AS (
  SELECT
    sm.cur_db, sm.cur_port, sm.ver_num, sm.snap1, sm.sys_id,
    ri.db_user, ri.is_super, ri.can_bypass_rls,
    tc.any_rls_enabled, tc.all_present, tc.all_readable, tc.core_full_visibility,
    cc.expected_cols, cc.matched_cols, cc.missing_cols_csv, cc.type_mismatches_csv,
    fc.fence_expected, fc.fence_matched,
    fn.op_setting_fn_present, fn.can_exec_op_setting_fn, fn.has_rpc_fn,
    fn.has_fence_tbl, fn.can_read_fence_tbl, fn.fence_rls_enabled, fn.fence_full_visibility, fn.has_lock_fn,
    ledger.steps, ledger.ledger_sha256_sql,
    CASE
      WHEN ledger.steps=35 AND ledger.min_seq=1 AND ledger.max_seq=35 AND ledger.distinct_seq=35 AND ledger.ledger_sha256_sql='${R10_L35_STAGING_SQL_SHA256}' THEN 'L35_STAGING_LEGACY'
      WHEN ledger.steps=42 AND ledger.min_seq=1 AND ledger.max_seq=42 AND ledger.distinct_seq=42 AND ledger.ledger_sha256_sql='${R10_L42_PROD_SQL_SHA256}' THEN 'L42_PROD'
      WHEN ledger.steps=42 AND ledger.min_seq=1 AND ledger.max_seq=42 AND ledger.distinct_seq=42 AND ledger.ledger_sha256_sql='${R10_L42_STAGING_SQL_SHA256}' THEN 'L42_STAGING'
      WHEN ledger.steps=44 AND ledger.min_seq=1 AND ledger.max_seq=44 AND ledger.distinct_seq=44 AND ledger.ledger_sha256_sql='${R10_L44_PROD_SQL_SHA256}' THEN 'L44_PROD'
      WHEN ledger.steps=44 AND ledger.min_seq=1 AND ledger.max_seq=44 AND ledger.distinct_seq=44 AND ledger.ledger_sha256_sql='${R10_L44_STAGING_SQL_SHA256}' THEN 'L44_STAGING'
      WHEN ledger.steps=48 AND ledger.min_seq=1 AND ledger.max_seq=48 AND ledger.distinct_seq=48 AND ledger.ledger_sha256_sql='${R10_L48_PROD_SQL_SHA256}' THEN 'L48_PROD'
      WHEN ledger.steps=48 AND ledger.min_seq=1 AND ledger.max_seq=48 AND ledger.distinct_seq=48 AND ledger.ledger_sha256_sql='${R10_L48_STAGING_SQL_SHA256}' THEN 'L48_STAGING'
      WHEN ledger.steps=49 AND ledger.min_seq=1 AND ledger.max_seq=49 AND ledger.distinct_seq=49 AND ledger.ledger_sha256_sql='${R10_L49_PROD_SQL_SHA256}' THEN 'L49_PROD'
      WHEN ledger.steps=49 AND ledger.min_seq=1 AND ledger.max_seq=49 AND ledger.distinct_seq=49 AND ledger.ledger_sha256_sql='${R10_L49_STAGING_SQL_SHA256}' THEN 'L49_STAGING'
      ELSE 'UNSUPPORTED'
    END AS ledger_profile
  FROM sys_meta sm, role_info ri, tbl_check tc, col_check cc, fence_col_check fc, fn_check fn, ledger
),
evaluated AS (
  SELECT
    c.*,
    (COALESCE(c.core_full_visibility, FALSE) AND (c.ledger_profile NOT IN ('L44_PROD','L44_STAGING','L48_PROD','L48_STAGING','L49_PROD','L49_STAGING') OR COALESCE(c.fence_full_visibility, FALSE))) AS full_visibility,
    CASE
      WHEN c.ledger_profile = 'L35_STAGING_LEGACY' THEN 'UNSUPPORTED_LEDGER_35'
      WHEN NOT COALESCE(c.all_present, FALSE) OR NOT COALESCE(c.op_setting_fn_present, FALSE) OR NOT COALESCE(c.has_rpc_fn, FALSE) THEN 'MISSING_REQUIRED_OBJECT'
      WHEN c.ledger_profile = 'UNSUPPORTED' THEN 'UNSUPPORTED_SCHEMA'
      WHEN NOT COALESCE(c.all_readable, FALSE) OR NOT COALESCE(c.can_exec_op_setting_fn, FALSE) THEN 'INSUFFICIENT_PRIVILEGES'
      WHEN NOT COALESCE(c.core_full_visibility, FALSE) THEN 'INSUFFICIENT_VISIBILITY'
      WHEN COALESCE(c.matched_cols, 0) <> c.expected_cols OR c.missing_cols_csv <> '' OR c.type_mismatches_csv <> '' THEN 'INCONSISTENT_SCHEMA'
      WHEN c.ledger_profile IN ('L42_PROD', 'L42_STAGING') THEN
        CASE WHEN c.has_fence_tbl OR c.has_lock_fn THEN 'INCONSISTENT_SCHEMA' ELSE 'OK_LEDGER_42' END
      WHEN c.ledger_profile IN ('L44_PROD', 'L44_STAGING', 'L48_PROD', 'L48_STAGING', 'L49_PROD', 'L49_STAGING') THEN
        CASE
          WHEN NOT c.has_fence_tbl OR NOT c.has_lock_fn THEN 'MISSING_REQUIRED_OBJECT'
          WHEN NOT c.can_read_fence_tbl THEN 'INSUFFICIENT_PRIVILEGES'
          WHEN NOT COALESCE(c.fence_full_visibility, FALSE) THEN 'INSUFFICIENT_VISIBILITY'
          WHEN c.fence_matched <> c.fence_expected THEN 'INCONSISTENT_SCHEMA'
          ELSE CASE WHEN c.ledger_profile IN ('L44_PROD','L44_STAGING') THEN 'OK_LEDGER_44' WHEN c.ledger_profile IN ('L48_PROD','L48_STAGING') THEN 'OK_LEDGER_48' ELSE 'OK_LEDGER_49' END
        END
      ELSE 'UNSUPPORTED_SCHEMA'
    END AS contract_status
  FROM classified c
)
SELECT
  'R9S1|' || cur_db || '|' || cur_port || '|' || ver_num || '|' || sys_id || '|' || db_user || '|' ||
  CASE WHEN is_super THEN '1' ELSE '0' END || '|' || CASE WHEN can_bypass_rls THEN '1' ELSE '0' END || '|' ||
  CASE WHEN any_rls_enabled THEN '1' ELSE '0' END || '|' || CASE WHEN full_visibility THEN '1' ELSE '0' END || '|' ||
  snap1 || '|' || COALESCE(steps::text, '') || '|' || COALESCE(ledger_sha256_sql, '') || '|' ||
  ledger_profile || '|' || contract_status || '|' ||
  expected_cols::text || '|' || matched_cols::text || '|' || missing_cols_csv || '|' || type_mismatches_csv || '|__END__' AS r10_s1_row,
  (contract_status = 'OK_LEDGER_42')::text AS r10_is_l42,
  (contract_status IN ('OK_LEDGER_44', 'OK_LEDGER_48'))::text AS r10_is_fenced
FROM evaluated
\\gset
SELECT :'r10_s1_row';
\\if :r10_is_l42
$( [ "$sleep_sec" != "0" ] && printf 'SELECT pg_sleep(%s);\n' "$sleep_sec" )
WITH cfg AS (
  SELECT now() AS seen_at,
         public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240) AS lead
),
att AS (
  SELECT
    count(*)::int AS all_in_progress,
    count(*) FILTER (WHERE ea.mode = 'OFFICIAL')::int AS official_in_progress,
    count(*) FILTER (WHERE ea.updated_at < cfg.seen_at - interval '20 minutes' AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '20 minutes'))::int AS stale_gt_20m_in_progress,
    count(*) FILTER (WHERE ea.updated_at < cfg.seen_at - interval '3 hours' AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '3 hours'))::int AS stale_gt_3h_in_progress
  FROM public.exam_attempts ea CROSS JOIN cfg LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
  WHERE ea.status = 'IN_PROGRESS'
),
sess AS (
  SELECT count(*)::int AS open_active_sessions
  FROM public.exam_sessions es CROSS JOIN cfg
  WHERE es.status = 'AKTIF' AND es.archived_at IS NULL
    AND cfg.seen_at + make_interval(mins => ${lookahead}::int) >= ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - make_interval(mins => cfg.lead)
    AND cfg.seen_at <= (CASE WHEN es.jam_selesai > es.jam_mulai THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta' ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 120)) END) + interval '15 minutes'
),
hb_contra AS (
  SELECT count(*)::int AS contradictory_heartbeats
  FROM public.violation_states vs CROSS JOIN cfg LEFT JOIN public.exam_attempts ea ON ea.id = vs.attempt_id
  WHERE vs.last_heartbeat_at >= cfg.seen_at - interval '5 minutes' AND (ea.id IS NULL OR ea.status <> 'IN_PROGRESS')
),
malformed_sess AS (
  SELECT count(*)::int AS malformed_active_sessions
  FROM public.exam_sessions es
  WHERE es.status = 'AKTIF' AND es.archived_at IS NULL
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
  FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND classid = 1296126798 AND objid = 43
)
SELECT
  'R9S2|' ||
  to_char(cfg.seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' ||
  floor(extract(epoch from cfg.seen_at))::bigint::text || '|' ||
  pg_current_snapshot()::text || '|' ||
  att.all_in_progress::text || '|' || att.official_in_progress::text || '|' ||
  att.stale_gt_20m_in_progress::text || '|' || att.stale_gt_3h_in_progress::text || '|' ||
  sess.open_active_sessions::text || '|' || hb_contra.contradictory_heartbeats::text || '|' ||
  malformed_sess.malformed_active_sessions::text || '|' || legacy_guard.legacy_maintenance_guard::text || '|' ||
  adv_locks.maintenance_advisory_locks::text || '||' || '__END__'
FROM cfg, att, sess, hb_contra, malformed_sess, legacy_guard, adv_locks;
\\elif :r10_is_fenced
$( [ "$sleep_sec" != "0" ] && printf 'SELECT pg_sleep(%s);\n' "$sleep_sec" )
WITH cfg AS (
  SELECT now() AS seen_at,
         public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240) AS lead
),
att AS (
  SELECT
    count(*)::int AS all_in_progress,
    count(*) FILTER (WHERE ea.mode = 'OFFICIAL')::int AS official_in_progress,
    count(*) FILTER (WHERE ea.updated_at < cfg.seen_at - interval '20 minutes' AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '20 minutes'))::int AS stale_gt_20m_in_progress,
    count(*) FILTER (WHERE ea.updated_at < cfg.seen_at - interval '3 hours' AND (vs.last_heartbeat_at IS NULL OR vs.last_heartbeat_at < cfg.seen_at - interval '3 hours'))::int AS stale_gt_3h_in_progress
  FROM public.exam_attempts ea CROSS JOIN cfg LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
  WHERE ea.status = 'IN_PROGRESS'
),
sess AS (
  SELECT count(*)::int AS open_active_sessions
  FROM public.exam_sessions es CROSS JOIN cfg
  WHERE es.status = 'AKTIF' AND es.archived_at IS NULL
    AND cfg.seen_at + make_interval(mins => ${lookahead}::int) >= ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - make_interval(mins => cfg.lead)
    AND cfg.seen_at <= (CASE WHEN es.jam_selesai > es.jam_mulai THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta' ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 120)) END) + interval '15 minutes'
),
hb_contra AS (
  SELECT count(*)::int AS contradictory_heartbeats
  FROM public.violation_states vs CROSS JOIN cfg LEFT JOIN public.exam_attempts ea ON ea.id = vs.attempt_id
  WHERE vs.last_heartbeat_at >= cfg.seen_at - interval '5 minutes' AND (ea.id IS NULL OR ea.status <> 'IN_PROGRESS')
),
malformed_sess AS (
  SELECT count(*)::int AS malformed_active_sessions
  FROM public.exam_sessions es
  WHERE es.status = 'AKTIF' AND es.archived_at IS NULL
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
  FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND classid = 1296126798 AND objid = 43
),
fence AS (
  SELECT count(*)::int AS fence_rows FROM public.exam_maintenance_fence
)
SELECT
  'R9S2|' ||
  to_char(cfg.seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' ||
  floor(extract(epoch from cfg.seen_at))::bigint::text || '|' ||
  pg_current_snapshot()::text || '|' ||
  att.all_in_progress::text || '|' || att.official_in_progress::text || '|' ||
  att.stale_gt_20m_in_progress::text || '|' || att.stale_gt_3h_in_progress::text || '|' ||
  sess.open_active_sessions::text || '|' || hb_contra.contradictory_heartbeats::text || '|' ||
  malformed_sess.malformed_active_sessions::text || '|' || legacy_guard.legacy_maintenance_guard::text || '|' ||
  adv_locks.maintenance_advisory_locks::text || '|' || fence.fence_rows::text || '|__END__'
FROM cfg, att, sess, hb_contra, malformed_sess, legacy_guard, adv_locks, fence;
\\endif
COMMIT;
EOF
}

r10_classify_psql_failure() {
  local raw="${1-}"
  local rc="${2:-1}"
  if [ "$rc" -eq 124 ]; then printf 'EXECUTION_TIMEOUT'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'canceling statement due to lock timeout'; then printf 'LOCK_TIMEOUT'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'canceling statement due to statement timeout|idle-in-transaction timeout'; then printf 'STATEMENT_TIMEOUT'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'row-level security|insufficient_visibility|row_security'; then printf 'INSUFFICIENT_VISIBILITY'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'permission denied|insufficient privilege'; then printf 'INSUFFICIENT_PRIVILEGES'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'does not exist|undefined_table|undefined_function|undefined_column'; then printf 'MISSING_REQUIRED_OBJECT'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'fe_sendauth|no password supplied|password authentication failed|Peer authentication failed|authentication failed'; then printf 'AUTHENTICATION_FAILED'; return 0; fi
  if printf '%s' "$raw" | grep -qiE 'could not connect|Connection refused|timeout expired|could not translate host|server closed the connection'; then printf 'CONNECTION_FAILED'; return 0; fi
  printf 'QUERY_ERROR'
}

r10_evaluate_single_tx_output() {
  local raw_out="$1"
  local expected_profile="${2:-ANY}"
  local expected_db="${3:-}"
  local expected_port="${4:-}"
  local expected_pg_major="${5:-16}"
  local forbidden_sysid="${6:-}"
  local max_skew_sec="${7:-300}"
  local host_epoch_override="${8:-}"

  r10_cont_reset

  local s1_count=0 s1_line="" s2_count=0 s2_line="" line=""
  while IFS= read -r line; do
    case "$line" in
      R9S1\|*\|__END__) s1_count=$((s1_count + 1)); s1_line="$line" ;;
      R9S2\|*\|__END__) s2_count=$((s2_count + 1)); s2_line="$line" ;;
    esac
  done <<<"$raw_out"

  if [ "$s1_count" -eq 0 ]; then R10_CONT_REASON="MISSING_SCHEMA_ROW"; R10_CONT_CONTRACT="UNSUPPORTED_SCHEMA"; return 22; fi
  if [ "$s1_count" -gt 1 ]; then R10_CONT_REASON="DUPLICATE_SCHEMA_ROW"; R10_CONT_CONTRACT="UNSUPPORTED_SCHEMA"; return 22; fi

  local tag="" s1_db="" s1_port="" s1_ver="" s1_sysid="" s1_user="" s1_super="" s1_bypass="" s1_rls="" s1_vis=""
  local s1_snap="" s1_steps="" s1_hash="" s1_prof="" s1_contract="" s1_exp_cols="" s1_mat_cols="" s1_miss_cols="" s1_type_mm="" s1_end="" s1_extra=""
  IFS='|' read -r tag s1_db s1_port s1_ver s1_sysid s1_user s1_super s1_bypass s1_rls s1_vis \
    s1_snap s1_steps s1_hash s1_prof s1_contract s1_exp_cols s1_mat_cols s1_miss_cols s1_type_mm s1_end s1_extra <<<"$s1_line"

  if [ "$tag" != "R9S1" ] || [ "$s1_end" != "__END__" ] || [ -n "$s1_extra" ]; then
    R10_CONT_REASON="MALFORMED_SCHEMA_ROW"; R10_CONT_CONTRACT="UNSUPPORTED_SCHEMA"; return 22
  fi

  R10_CONT_DB="$s1_db"; R10_CONT_PORT="$s1_port"; R10_CONT_PG_VER="$s1_ver"
  R10_CONT_SYSID="$s1_sysid"; R10_CONT_USER="$s1_user"; R10_CONT_SNAP1="$s1_snap"
  R10_CONT_LEDGER_SHA256="$s1_hash"
  R10_CONT_PROFILE="${s1_prof:-UNSUPPORTED}"; R10_CONT_CONTRACT="${s1_contract:-UNSUPPORTED_SCHEMA}"
  R10_CONT_EXPECTED_COLS="$s1_exp_cols"; R10_CONT_MATCHED_COLS="$s1_mat_cols"
  R10_CONT_MISSING_COLS="$s1_miss_cols"; R10_CONT_TYPE_MISMATCHES="$s1_type_mm"
  if r10_is_nonneg_int "$s1_steps"; then R10_CONT_STEPS="$s1_steps"; fi

  if [ -n "$expected_db" ] && [ "$s1_db" != "$expected_db" ]; then R10_CONT_REASON="DB_IDENTITY_MISMATCH"; return 22; fi
  if [ -n "$expected_port" ] && [ -n "$s1_port" ] && [ "$s1_port" != "$expected_port" ]; then R10_CONT_REASON="PORT_IDENTITY_MISMATCH"; return 22; fi
  if [ -n "$expected_pg_major" ]; then
    if ! r10_is_nonneg_int "$s1_ver" || [ "$((s1_ver / 10000))" -ne "$expected_pg_major" ]; then
      R10_CONT_REASON="PG_VERSION_MISMATCH"; return 22
    fi
  fi
  if [ -n "$forbidden_sysid" ] && [ -n "$s1_sysid" ] && [ "$s1_sysid" = "$forbidden_sysid" ]; then
    R10_CONT_REASON="FORBIDDEN_CLUSTER_SYSTEM_ID"; return 22
  fi
  if [ "$R10_CONT_CONTRACT" != "OK_LEDGER_42" ] && [ "$R10_CONT_CONTRACT" != "OK_LEDGER_44" ] && [ "$R10_CONT_CONTRACT" != "OK_LEDGER_48" ]; then
    R10_CONT_STATE="UNKNOWN"; R10_CONT_REASON="$R10_CONT_CONTRACT"; return 22
  fi
  if [ "$expected_profile" != "ANY" ] && [ "$R10_CONT_PROFILE" != "$expected_profile" ]; then
    R10_CONT_REASON="TARGET_PROFILE_MISMATCH"; R10_CONT_DETAIL="expected=${expected_profile},actual=${R10_CONT_PROFILE}"; return 22
  fi
  if [ "$s1_vis" != "1" ]; then R10_CONT_REASON="INSUFFICIENT_VISIBILITY"; return 22; fi

  if [ "$s2_count" -eq 0 ]; then R10_CONT_REASON="MISSING_CONTINUITY_ROW"; return 22; fi
  if [ "$s2_count" -gt 1 ]; then R10_CONT_REASON="DUPLICATE_CONTINUITY_ROW"; return 22; fi

  local t2="" s2_now="" s2_epoch="" s2_snap="" all_p="" off_p="" st20="" st3h="" open_s="" hb_c="" mal_s="" leg_g="" adv_l="" f_rows="" s2_end="" s2_extra=""
  IFS='|' read -r t2 s2_now s2_epoch s2_snap all_p off_p st20 st3h open_s hb_c mal_s leg_g adv_l f_rows s2_end s2_extra <<<"$s2_line"
  if [ "$t2" != "R9S2" ] || [ "$s2_end" != "__END__" ] || [ -n "$s2_extra" ]; then
    R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="row_field_count_mismatch"; return 22
  fi
  if [ -z "$s1_snap" ] || [ -z "$s2_snap" ] || [ "$s1_snap" != "$s2_snap" ]; then
    R10_CONT_REASON="SNAPSHOT_INCONSISTENT"; R10_CONT_SNAP2="$s2_snap"; return 22
  fi
  R10_CONT_SNAP2="$s2_snap"

  local parsed_ep=""
  parsed_ep="$(r10_parse_iso_utc_epoch "$s2_now" || true)"
  if [ -z "$parsed_ep" ] || ! r10_is_nonneg_int "$s2_epoch"; then
    R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="server_now"; return 22
  fi
  local ep_diff=$((parsed_ep - s2_epoch)); [ "$ep_diff" -lt 0 ] && ep_diff=$((-ep_diff))
  if [ "$ep_diff" -gt 1 ]; then R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="server_now_epoch_mismatch"; return 22; fi
  if [ "$max_skew_sec" != "0" ] && r10_is_nonneg_int "$max_skew_sec"; then
    local now_host="${host_epoch_override:-$(date -u '+%s')}"
    local skew=$((now_host - parsed_ep)); [ "$skew" -lt 0 ] && skew=$((-skew))
    if [ "$skew" -gt "$max_skew_sec" ]; then R10_CONT_REASON="STALE_OR_SKEWED_SERVER_TIMESTAMP"; return 22; fi
  fi
  R10_CONT_SERVER_NOW="$s2_now"
  R10_CONT_OBSERVED_AT_UTC="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

  local pair="" fn="" fv=""
  for pair in \
    "all_in_progress:$all_p" \
    "official_in_progress:$off_p" \
    "stale_gt_20m_in_progress:$st20" \
    "stale_gt_3h_in_progress:$st3h" \
    "open_active_sessions:$open_s" \
    "contradictory_heartbeats:$hb_c" \
    "malformed_active_sessions:$mal_s" \
    "legacy_maintenance_guard:$leg_g" \
    "maintenance_advisory_locks:$adv_l"; do
    fn="${pair%%:*}"; fv="${pair#*:}"
    if ! r10_is_nonneg_int "$fv"; then R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="$fn"; return 22; fi
  done

  local f_num=0 has_fence_contract=0
  if [ "$R10_CONT_CONTRACT" = "OK_LEDGER_44" ] || [ "$R10_CONT_CONTRACT" = "OK_LEDGER_48" ]; then
    has_fence_contract=1
    if ! r10_is_nonneg_int "$f_rows"; then R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="fence_rows"; return 22; fi
    f_num="$f_rows"
  elif [ -n "$f_rows" ] && [ "$f_rows" != "null" ] && [ "$f_rows" != "NULL" ]; then
    R10_CONT_REASON="MALFORMED_ACTIVITY_ROW"; R10_CONT_DETAIL="fence_rows_unexpected_under_l42"; return 22
  fi

  if [ "$off_p" -gt "$all_p" ] || [ "$st20" -gt "$all_p" ] || [ "$st3h" -gt "$st20" ]; then
    R10_CONT_REASON="INCONSISTENT_ACTIVITY_METRICS"; return 22
  fi

  R10_CONT_ALL_P="$all_p"; R10_CONT_OFF_P="$off_p"; R10_CONT_ST20="$st20"; R10_CONT_ST3H="$st3h"
  R10_CONT_OPEN_S="$open_s"; R10_CONT_HB_C="$hb_c"; R10_CONT_MAL_S="$mal_s"; R10_CONT_LEG_G="$leg_g"
  R10_CONT_ADV_L="$adv_l"; R10_CONT_F_ROWS="${f_rows:-null}"
  R10_CONT_DETAIL="all=${all_p},official=${off_p},open_sess=${open_s},hb_contra=${hb_c},mal_sess=${mal_s},legacy_guard=${leg_g},adv_locks=${adv_l},fence_rows=${f_rows:-null},snap=${s1_snap}"

  if [ "$((all_p + open_s))" -gt 0 ]; then
    R10_CONT_STATE="ACTIVE"
    R10_CONT_REASON=$([ "$all_p" -gt 0 ] && printf 'ACTIVE_ATTEMPTS_PRESENT' || printf 'OPEN_OFFICIAL_SESSIONS_PRESENT')
    return 20
  fi
  if [ "$hb_c" -gt 0 ]; then R10_CONT_REASON="CONTRADICTORY_HEARTBEAT_SIGNAL"; return 22; fi
  if [ "$mal_s" -gt 0 ]; then R10_CONT_REASON="CONTRADICTORY_SESSION_SCHEDULE"; return 22; fi
  if [ "$leg_g" -gt 0 ]; then R10_CONT_REASON="LEGACY_MAINTENANCE_GUARD_ACTIVE"; return 22; fi
  if [ "$adv_l" -gt 0 ]; then R10_CONT_REASON="MAINTENANCE_ADVISORY_LOCK_ACTIVE"; return 22; fi
  if [ "$has_fence_contract" -eq 1 ] && [ "$f_num" -gt 0 ]; then R10_CONT_REASON="EXAM_MAINTENANCE_FENCE_ACTIVE"; return 22; fi

  R10_CONT_STATE="INACTIVE"
  case "$R10_CONT_CONTRACT" in
    OK_LEDGER_42) R10_CONT_REASON="VERIFIED_INACTIVE_L42" ;;
    OK_LEDGER_44) R10_CONT_REASON="VERIFIED_INACTIVE_L44" ;;
    OK_LEDGER_48) R10_CONT_REASON="VERIFIED_INACTIVE_L48" ;;
  esac
  return 0
}

r10_run_single_tx_continuity_psql() {
  local host="$1" port="$2" db="$3" db_user="$4" lookahead="${5:-15}"
  local auth_mode="${6:-tcp_noninteractive}" pg_os_user="${7:-postgres}"
  local expected_profile="${8:-ANY}" expected_pg_major="${9:-16}" forbidden_sysid="${10:-}"
  local stmt_ms="${11:-3000}" lock_ms="${12:-1500}" cmd_sec="${13:-12}" max_skew_sec="${14:-300}" sleep_sec="${15:-0}" psql_bin="${16:-psql}"

  r10_cont_reset
  R10_CONT_DB="$db"; R10_CONT_PORT="$port"; R10_CONT_AUTH_MODE="$auth_mode"

  if ! command -v "$psql_bin" >/dev/null 2>&1; then
    R10_CONT_REASON="PSQL_NOT_FOUND"; R10_CONT_CONTRACT="UNAVAILABLE"; return 22
  fi

  local sql_payload=""
  sql_payload="$(r10_build_single_tx_continuity_sql "$lookahead" "$stmt_ms" "$lock_ms" "$sleep_sec")"

  local raw_out="" psql_rc=0 has_timeout=0
  command -v timeout >/dev/null 2>&1 && r10_is_nonneg_int "$cmd_sec" && [ "$cmd_sec" -gt 0 ] && has_timeout=1

  if [ "$auth_mode" = "unix_peer" ] || [ "$auth_mode" = "sudo_unix_peer" ]; then
    local cur_uid cur_un
    cur_uid="$(id -u 2>/dev/null || echo 1000)"
    cur_un="$(id -un 2>/dev/null || echo unknown)"
    if [ "$cur_un" = "$pg_os_user" ]; then
      if [ "$has_timeout" -eq 1 ]; then
        raw_out="$(PGCONNECT_TIMEOUT=4 timeout -k 2 "$cmd_sec" "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
      else
        raw_out="$(PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
      fi
    elif [ "$cur_uid" = "0" ]; then
      if command -v runuser >/dev/null 2>&1; then
        if [ "$has_timeout" -eq 1 ]; then
          raw_out="$(timeout -k 2 "$cmd_sec" runuser -u "$pg_os_user" -- env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
        else
          raw_out="$(runuser -u "$pg_os_user" -- env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
        fi
      else
        raw_out="$(su -s /bin/sh "$pg_os_user" -c "PGCONNECT_TIMEOUT=4 '$psql_bin' -w -X -q --no-psqlrc -t -A -F '|' -h '$host' -p '$port' -d '$db' -U '$db_user'" 2>&1 <<<"$sql_payload")" || psql_rc=$?
      fi
    elif [ "$auth_mode" = "sudo_unix_peer" ] && command -v sudo >/dev/null 2>&1; then
      local -a sudo_args=("-n" "-u" "$pg_os_user" "--")
      local eff_cmd_sec="$cmd_sec"
      if [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ]; then
        [ -t 0 ] || [ -n "${SSH_TTY:-}" ] || { R10_CONT_REASON="INTERACTIVE_TTY_REQUIRED_FOR_SUDO"; R10_CONT_CONTRACT="ERROR"; return 22; }
        sudo_args=("-u" "$pg_os_user" "--")
        [ "$eff_cmd_sec" -lt 30 ] && eff_cmd_sec=30
      fi
      if [ "$has_timeout" -eq 1 ]; then
        if [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ]; then
          raw_out="$(timeout -k 2 "$eff_cmd_sec" sudo "${sudo_args[@]}" env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" <<<"$sql_payload")" || psql_rc=$?
        else
          raw_out="$(timeout -k 2 "$eff_cmd_sec" sudo "${sudo_args[@]}" env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
        fi
      else
        if [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ]; then
          raw_out="$(sudo "${sudo_args[@]}" env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" <<<"$sql_payload")" || psql_rc=$?
        else
          raw_out="$(sudo "${sudo_args[@]}" env PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
        fi
      fi
    else
      R10_CONT_REASON="PEER_AUTH_PRIVILEGE_UNAVAILABLE"; R10_CONT_CONTRACT="ERROR"
      R10_CONT_ERR="unix_peer_requires_root_or_${pg_os_user}_or_sudo"; return 22
    fi
  else
    if [ "$has_timeout" -eq 1 ]; then
      raw_out="$(PGCONNECT_TIMEOUT=4 timeout -k 2 "$cmd_sec" "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
    else
      raw_out="$(PGCONNECT_TIMEOUT=4 "$psql_bin" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$db_user" 2>&1 <<<"$sql_payload")" || psql_rc=$?
    fi
  fi

  if [ "$psql_rc" -ne 0 ]; then
    R10_CONT_STATE="UNKNOWN"
    R10_CONT_CONTRACT="ERROR"
    R10_CONT_REASON="$(r10_classify_psql_failure "$raw_out" "$psql_rc")"
    R10_CONT_ERR="$(r10_json_escape "${raw_out:0:180}")"
    return 22
  fi

  r10_evaluate_single_tx_output "$raw_out" "$expected_profile" "$db" "$port" "$expected_pg_major" "$forbidden_sysid" "$max_skew_sec"
  return $?
}

fi
