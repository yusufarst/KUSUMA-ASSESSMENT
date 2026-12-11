import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const migrationsDir = path.join(root, 'migrations');
const rehearsalPath = path.join(root, 'tests', 'phase1-security-and-integrity-rehearsal.sql');
const tomlPath = path.join(root, 'insforge.toml');
const authFnPath = path.join(root, 'functions', 'auth-resolve-login', 'index.ts');
const mediaGuardPath = path.join(root, 'functions', 'exam-media-guard', 'core.mjs');
const rtReconcilePath = path.join(root, 'functions', 'realtime-reconcile', 'core.mjs');

const failures = [];
const passes = [];

function check(condition, msg) {
  if (condition) {
    passes.push(`PASS: ${msg}`);
  } else {
    failures.push(`FAIL: ${msg}`);
  }
}

// 1. Check migration filenames match InsForge pattern: 14 digits + lowercase-hyphen name
const files = fs.readdirSync(migrationsDir).sort();
check(files.length === 21, `Expected 21 migration files, found ${files.length}: ${files.join(', ')}`);
for (const f of files) {
  check(/^\d{14}_[a-z0-9-]+\.sql$/.test(f), `Migration filename valid format: ${f}`);
}

const contents = Object.fromEntries(
  files.map((f) => [f, fs.readFileSync(path.join(migrationsDir, f), 'utf8')])
);
const m1 = contents[files[0]] ?? '';
const m2 = contents[files[1]] ?? '';
const m3 = contents[files[2]] ?? '';
const m4 = contents[files[3]] ?? '';
const m5 = contents[files[4]] ?? '';
const m6 = contents[files[5]] ?? '';
const m7 = contents[files[6]] ?? '';
const m8 = contents[files[7]] ?? '';
const m9 = contents[files[8]] ?? '';
const m10 = contents[files[9]] ?? '';
const m11 = contents[files[10]] ?? '';
const m12 = contents[files[11]] ?? '';
const m13 = contents[files[12]] ?? '';
const m14 = contents[files[13]] ?? '';
const m15 = contents[files[14]] ?? '';
const m16 = contents[files[15]] ?? '';
const m17 = contents[files[16]] ?? '';
const m18 = contents[files[17]] ?? '';
const m19 = contents[files[18]] ?? '';
const m20 = contents[files[19]] ?? '';
const m21 = contents[files[20]] ?? '';
const rehearsalSql = fs.readFileSync(rehearsalPath, 'utf8');
const tomlText = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
const authFnText = fs.existsSync(authFnPath) ? fs.readFileSync(authFnPath, 'utf8') : '';
const mediaGuardText = fs.existsSync(mediaGuardPath) ? fs.readFileSync(mediaGuardPath, 'utf8') : '';
const mediaGuardIndexPath = path.join(root, 'functions', 'exam-media-guard', 'index.ts');
const mediaGuardIndexText = fs.existsSync(mediaGuardIndexPath) ? fs.readFileSync(mediaGuardIndexPath, 'utf8') : '';
const rtReconcileText = fs.existsSync(rtReconcilePath) ? fs.readFileSync(rtReconcilePath, 'utf8') : '';
const allCode = [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, m12, m13, m14, m15, m16, m17, m18, m19, m20, m21, rehearsalSql, tomlText, authFnText, mediaGuardText, mediaGuardIndexText, rtReconcileText].join('\n');

// 2. Strip SQL line comments & string literals to check forbidden transaction keywords in migrations/
function stripSqlCommentsAndLiterals(sql) {
  return sql
    .replace(/--.*$/gm, '')
    .replace(/'(?:''|[^'])*'/g, "''");
}

for (const f of files) {
  const cleaned = stripSqlCommentsAndLiterals(contents[f]);
  const hasCommitOrRollback = /\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i.test(cleaned);
  check(!hasCommitOrRollback, `${f} contains no COMMIT/ROLLBACK/SAVEPOINT`);

  const hasBeginTransaction = /\bBEGIN\s*(TRANSACTION|WORK|\s*;|\s*ISOLATION)/i.test(cleaned);
  check(!hasBeginTransaction, `${f} contains no explicit BEGIN TRANSACTION`);

  const dollarCount = (contents[f].match(/\$\$/g) || []).length;
  check(dollarCount % 2 === 0, `${f} has balanced $$ dollar delimiters (${dollarCount})`);
}

check((rehearsalSql.match(/\$\$/g) || []).length % 2 === 0, 'Rehearsal SQL has balanced $$ delimiters');
check(/RAISE EXCEPTION 'REHEARSAL_PASSED_AND_ROLLED_BACK:/i.test(rehearsalSql), 'Rehearsal SQL ends with rollback RAISE EXCEPTION');

// 3. Verify all 18 normalized tables & RLS activation
const expectedTables = [
  'school_settings',
  'rooms',
  'user_roles',
  'students',
  'proctors',
  'question_packages',
  'questions',
  'exam_sessions',
  'exam_participants',
  'proctor_session_assignments',
  'practice_package_assignments',
  'practice_proctor_assignments',
  'exam_attempts',
  'exam_answers',
  'violation_states',
  'exam_results',
  'violation_logs',
  'activity_logs',
];

for (const tbl of expectedTables) {
  check(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${tbl}\\b`).test(m1),
    `Migration 1 defines public.${tbl}`
  );
  check(
    new RegExp(`ALTER TABLE public\\.${tbl} ENABLE ROW LEVEL SECURITY;`).test(m2),
    `Migration 2 enables RLS on public.${tbl}`
  );
}

// 4. Verify NO plaintext password column in students or proctors
check(!/\bpassword\b/i.test(stripSqlCommentsAndLiterals(m1)), 'Migration 1 contains ZERO password columns');

// 5. Verify column privilege exclusions (questions.kunci_jawaban, violation_states.active_token_hash)
const qGrantMatch = m2.match(/GRANT SELECT\s*\(([^)]+)\)\s*ON public\.questions TO authenticated;/);
check(Boolean(qGrantMatch), 'Migration 2 uses explicit column-level GRANT SELECT on public.questions');
if (qGrantMatch) {
  check(!/\bkunci_jawaban\b/.test(qGrantMatch[1]), 'public.questions GRANT SELECT excludes kunci_jawaban');
}

const vsGrantMatch = m2.match(/GRANT SELECT\s*\(([^)]+)\)\s*ON public\.violation_states TO authenticated;/);
check(Boolean(vsGrantMatch), 'Migration 2 uses explicit column-level GRANT SELECT on public.violation_states');
if (vsGrantMatch) {
  check(!/\bactive_token_hash\b/.test(vsGrantMatch[1]), 'public.violation_states GRANT SELECT excludes active_token_hash');
}

// 6. Verify every SECURITY DEFINER function has SET search_path = pg_catalog, public, pg_temp
for (const [name, sql] of Object.entries(contents)) {
  const fnBlocks = sql.split(/CREATE OR REPLACE FUNCTION\s+/g).slice(1);
  for (const blk of fnBlocks) {
    const fnName = blk.split('(')[0].trim();
    const header = blk.slice(0, blk.indexOf('AS $$'));
    if (/SECURITY DEFINER/i.test(header)) {
      check(
        /SET search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i.test(header),
        `${name} SECURITY DEFINER function ${fnName} pins search_path`
      );
    }
  }
}

// 7. Verify all required Phase 1 RPCs & helpers exist and are REVOKEd from anon / GRANTed to authenticated
const expectedFunctions = [
  'normalize_answer_key',
  'normalize_student_answer',
  'is_answer_blank',
  'rpc_get_server_time',
  'rpc_start_official_exam',
  'rpc_start_practice_exam',
  'rpc_get_attempt_questions',
  'rpc_admin_list_questions',
  'rpc_save_answer_batch',
  'rpc_get_attempt_state',
  'rpc_report_violation_pending',
  'rpc_release_violation_grace',
  'rpc_finalize_violation_grace',
  'rpc_issue_proctor_token',
  'rpc_redeem_proctor_token',
  'rpc_reset_participant_attempt',
  'rpc_stop_participant_attempt',
  'rpc_submit_exam_attempt',
];

for (const fn of expectedFunctions) {
  check(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`).test(m3), `Migration 3 defines public.${fn}`);
  check(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon;`).test(m3), `Migration 3 revokes anon/PUBLIC on public.${fn}`);
  check(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO authenticated;`).test(m3), `Migration 3 grants authenticated on public.${fn}`);
}

// 8. Verify zero legacy hardcoded secrets or real PII patterns in migrations + tests + functions + insforge.toml
const secretRegex = /mlatij4y4|AIzaSy|uak_|BELAJARID_2025/i;
check(!secretRegex.test(allCode), 'No hardcoded legacy passwords or API keys in migrations/tests/functions');

// 9. Verify Approval Gate 1A hardening invariants across Migrations 1, 2, 3
check(
  /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon;/i.test(m2) &&
    /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;/i.test(m2),
  'Migration 2 locks future schema default privileges against PUBLIC/anon'
);
check(
  /ea\.deadline_at IS NULL OR now\(\) <= ea\.deadline_at/.test(m2) &&
    /vs\.pending_grace_until IS NULL OR now\(\) <= vs\.pending_grace_until/.test(m2),
  'Migration 2 enforces server deadline_at & grace window inside questions_select_policy'
);
check(
  /VIOLATION_TOKEN_REQUIRED/.test(m3) &&
    /GRACE_EXPIRED_MUST_FINALIZE/.test(m3) &&
    /duplicate_while_blocked/.test(m3) &&
    /NOT_STARTED/.test(m3) &&
    /pilihan_status/.test(m3) &&
    /current_app_role\(\) IS NULL/.test(m3),
  'Migration 3 includes REV-CRIT-01, REV-HIGH-01..04, REV-MED-01 & REV-LOW-01 security guards'
);

// 10. Verify Phase 1B Final Hardening Invariants (No direct auth.users DML, no silent insufficient_privilege catches, fail-closed storage & realtime)
check(
  /disable_signup\s*=\s*true/.test(tomlText) &&
    /require_email_verification\s*=\s*false/.test(tomlText) &&
    /min_length\s*=\s*8/.test(tomlText) &&
    /max_file_size_mb\s*=\s*5/.test(tomlText) &&
    /retention_days\s*=\s*7/.test(tomlText),
  'insforge.toml sets closed signup, internal email verification bypass, 8-char password, 5MB cap, 7d retention'
);

const m4Clean = stripSqlCommentsAndLiterals(m4);
check(
  !/insufficient_privilege/i.test(m4),
  'Migration 4 contains ZERO silent EXCEPTION WHEN insufficient_privilege blocks'
);
check(
  !/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+auth\.users\b/i.test(m4Clean),
  'Migration 4 performs ZERO direct SQL INSERT/UPDATE/DELETE mutations on auth.users'
);
check(
  !/CREATE\s+POLICY\b[\s\S]*?\bON\s+(storage\.objects|realtime\.channels|realtime\.messages)\b/i.test(m4Clean),
  'Migration 4 does not install policies on postgres-owned storage/realtime system tables that fail under project_admin'
);
check(
  /enabled\s*=\s*FALSE/i.test(m4) &&
    /CREATE TABLE IF NOT EXISTS public\.auth_rate_limits/i.test(m4) &&
    /CREATE TABLE IF NOT EXISTS public\.exam_media_assets/i.test(m4) &&
    /CREATE TABLE IF NOT EXISTS public\.realtime_event_outbox/i.test(m4),
  'Migration 4 sets native realtime.channels disabled (fail-closed) and creates rate-limit, media registry, and realtime outbox tables'
);
check(
  /ALTER TABLE public\.auth_rate_limits ENABLE ROW LEVEL SECURITY;/.test(m4) &&
    /REVOKE ALL ON TABLE public\.auth_rate_limits FROM PUBLIC, anon, authenticated;/.test(m4) &&
    /ALTER TABLE public\.exam_media_assets ENABLE ROW LEVEL SECURITY;/.test(m4) &&
    /ALTER TABLE public\.realtime_event_outbox ENABLE ROW LEVEL SECURITY;/.test(m4) &&
    /GRANT SELECT ON TABLE public\.realtime_event_outbox TO authenticated;/.test(m4),
  'Migration 4 locks RLS and grants on auth_rate_limits, exam_media_assets, and realtime_event_outbox'
);
check(
  /AND ur\.must_change_password = FALSE/.test(m4),
  'Migration 4 enforces ur.must_change_password = FALSE server-side inside current_app_role/student/proctor helpers'
);

const m4ServiceOnlyRpcs = [
  { fn: 'rpc_check_and_record_login_attempt', sig: 'TEXT, TEXT, TEXT, INT, INT, INT, INT' },
  { fn: 'rpc_resolve_login_identifier', sig: 'TEXT, TEXT' },
  { fn: 'rpc_service_bootstrap_first_admin', sig: 'UUID, TEXT, TEXT, TEXT' },
  { fn: 'rpc_service_complete_password_change', sig: 'UUID, UUID' },
  { fn: '_dispatch_realtime_delta', sig: 'TEXT, TEXT, TEXT, TEXT, UUID, JSONB' },
];
for (const { fn, sig } of m4ServiceOnlyRpcs) {
  check(
    new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\(${sig}\\) FROM PUBLIC, anon, authenticated;`).test(m4),
    `Migration 4 keeps public.${fn} strictly service-only`
  );
}

const phase1bAuthenticatedRpcs = [
  'safe_try_uuid',
  'is_password_change_required',
  'is_exam_media_storage_enabled',
  'rpc_get_my_auth_context',
  'rpc_verify_admin_caller',
  'rpc_admin_link_provisioned_account',
  'rpc_admin_record_credential_reset',
  'can_write_exam_media_object',
  'can_read_exam_media_object',
  'can_subscribe_realtime_channel',
  'rpc_fetch_realtime_events',
  'rpc_admin_prune_realtime_outbox',
  'rpc_verify_realtime_rls_status',
];
for (const fn of phase1bAuthenticatedRpcs) {
  check(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`).test(m4), `Migration 4 defines public.${fn}`);
  check(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon;`).test(m4), `Migration 4 revokes anon/PUBLIC on public.${fn}`);
  check(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO authenticated;`).test(m4), `Migration 4 grants authenticated on public.${fn}`);
}

check(
  /auth_first_admin_bootstrapped/.test(m4) && /exam_media_storage_enabled/.test(m4),
  'Migration 4 enforces permanent first-admin bootstrap lock and default-disabled fail-closed Storage feature gate'
);

check(
  !/active_token_hash|kunci_jawaban/.test(
    m4.slice(m4.indexOf('CREATE OR REPLACE FUNCTION public.trg_fn_publish_attempt_realtime()'))
      .replace(/--.*$/gm, '')
  ),
  'Migration 4 realtime triggers never leak kunci_jawaban or active_token_hash'
);

check(
  /export default async function handler/.test(authFnText) &&
    /\/api\/auth\/users/.test(authFnText) &&
    /\/api\/auth\/sessions\/current/.test(authFnText) &&
    /rpc_check_and_record_login_attempt/.test(authFnText) &&
    /parts\[parts\.length - 1\]/.test(authFnText) &&
    /CANARY_EMAIL/.test(authFnText) &&
    /waitForConstantFloor/.test(authFnText) &&
    /BOOTSTRAP_DISABLED/.test(authFnText) &&
    !/\/api\/auth\/config|disableSignup/i.test(authFnText) &&
    !/parts\[0\]/.test(authFnText),
  'functions/auth-resolve-login/index.ts never toggles disableSignup, enforces bootstrap lock, uses official Auth API, distributed rate-limit, rightmost IP extraction, and timing equalization'
);

check(
  fs.existsSync(mediaGuardPath) &&
    /MEDIA_STORAGE_DISABLED_FAIL_CLOSED/.test(mediaGuardText) &&
    /UNREGISTERED_ASSET_FAIL_CLOSED/.test(mediaGuardText) &&
    /serveProtectedMediaDownload/.test(mediaGuardText) &&
    fs.existsSync(rtReconcilePath) &&
    /REALTIME_DELIVERY_CLASSIFICATION/.test(rtReconcileText) &&
    /computeOutboxPollSchedule/.test(rtReconcileText) &&
    /verifyRealtimeBackendSecurity/.test(rtReconcileText) &&
    /subscribeWithFailClosedFallback/.test(rtReconcileText),
  'exam-media-guard & realtime-reconcile enforce default-disabled fail-closed media gate, outbox backoff schedule, and protected server fallbacks'
);

check(
  !/CREATE\s+TRIGGER\b[\s\S]*?\bWHEN\s*\([^)]*\bTG_OP\b/i.test(
    m1 + m2 + m3 + m4Clean + stripSqlCommentsAndLiterals(m5) + stripSqlCommentsAndLiterals(m6)
  ),
  'No CREATE TRIGGER SQL WHEN clause illegally references PL/pgSQL TG_OP'
);

check(
  /CREATE TRIGGER trg_guard_school_settings/.test(m5) &&
    /CREATE TRIGGER trg_guard_question_packages/.test(m5) &&
    /CREATE TRIGGER trg_guard_questions/.test(m5) &&
    /CREATE TRIGGER trg_guard_exam_sessions/.test(m5) &&
    /CREATE TRIGGER trg_guard_students/.test(m5) &&
    /is_protected_school_setting_key/.test(m5) &&
    /is_client_jwt_caller/.test(m5) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_school_settings\(\) FROM PUBLIC, anon, authenticated;/.test(m5) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_question_packages\(\) FROM PUBLIC, anon, authenticated;/.test(m5) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_questions\(\) FROM PUBLIC, anon, authenticated;/.test(m5) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_exam_sessions\(\) FROM PUBLIC, anon, authenticated;/.test(m5) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_students\(\) FROM PUBLIC, anon, authenticated;/.test(m5) &&
    !/\b(DROP\s+TABLE|TRUNCATE|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m5)),
  'Migration 5 defines non-destructive PostgreSQL guard triggers with strict REVOKE ALL execute privileges'
);

const m6ExpectedIndexes = [
  'idx_exam_attempts_paket_id',
  'idx_exam_attempts_ruang_id',
  'idx_exam_participants_ruang_id',
  'idx_proctor_session_assignments_ruang_id',
  'idx_activity_logs_actor_user_id',
  'idx_violation_logs_actor_user_id',
  'idx_exam_media_assets_uploaded_by',
  'idx_activity_logs_paket_id',
  'idx_violation_logs_paket_id',
  'idx_exam_results_kelas',
  'idx_exam_results_archived_at',
  'idx_exam_media_assets_bucket',
];
for (const idxName of m6ExpectedIndexes) {
  check(
    new RegExp(`CREATE INDEX IF NOT EXISTS ${idxName}\\b`).test(m6),
    `Migration 6 creates covering index ${idxName}`
  );
}
check(
  /public\.current_app_role\(\) IS NOT NULL/.test(m6) &&
    /REVOKE ALL ON FUNCTION public\.is_exam_media_storage_enabled\(\) FROM PUBLIC, anon;/.test(m6) &&
    /GRANT EXECUTE ON FUNCTION public\.is_exam_media_storage_enabled\(\) TO authenticated;/.test(m6) &&
    /auth_user_id sudah tertaut ke entitas lain/.test(m6) &&
    /auth_user_id pengganti sudah tertaut ke entitas lain/.test(m6) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE)\b/i.test(stripSqlCommentsAndLiterals(m6)) &&
    !/\bCONCURRENTLY\b/i.test(stripSqlCommentsAndLiterals(m6)),
  'Migration 6 hardens media gate & provisioning collision guards and creates non-destructive indexes without CONCURRENTLY'
);

check(
  /idx_exam_media_assets_dedupe/.test(m7) &&
    /idx_exam_answers_attempt_rev/.test(m7) &&
    /jsonb_array_elements\(p_answers\) WITH ORDINALITY/.test(m7) &&
    /interval '15 seconds'/.test(m7) &&
    /to_regclass\('realtime\.channels'\)/.test(m7) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY)\b/i.test(stripSqlCommentsAndLiterals(m7)),
  'Migration 7 applies set-based answer upsert, 15s throttled heartbeat, catalog short-circuit, and non-destructive covering indexes'
);

check(
  /CREATE OR REPLACE FUNCTION public\.can_read_exam_media_object/.test(m8) &&
    /CREATE OR REPLACE FUNCTION public\.can_subscribe_realtime_channel/.test(m8) &&
    /split_part\(p_key, '\/', 1\)/.test(m8) &&
    /REVOKE ALL ON FUNCTION public\.can_read_exam_media_object\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(m8) &&
    /REVOKE ALL ON FUNCTION public\.can_subscribe_realtime_channel\(TEXT\) FROM PUBLIC, anon;/.test(m8) &&
    /GRANT EXECUTE ON FUNCTION public\.can_read_exam_media_object\(TEXT, TEXT\) TO authenticated;/.test(m8) &&
    /GRANT EXECUTE ON FUNCTION public\.can_subscribe_realtime_channel\(TEXT\) TO authenticated;/.test(m8) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY)\b/i.test(stripSqlCommentsAndLiterals(m8)),
  'Migration 8 optimizes can_read_exam_media_object and can_subscribe_realtime_channel into single-pass non-destructive functions with pinned privileges'
);

check(
  /CREATE TABLE IF NOT EXISTS public\.staff_identity_reconciliation_queue/.test(m9) &&
    /ALTER TABLE public\.staff_identity_reconciliation_queue ENABLE ROW LEVEL SECURITY;/.test(m9) &&
    /CREATE TRIGGER trg_guard_last_active_admin/.test(m9) &&
    /CREATE OR REPLACE FUNCTION public\.is_teacher\(\)/.test(m9) &&
    /CREATE OR REPLACE FUNCTION public\.is_teacher_for_package/.test(m9) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_set_staff_capabilities/.test(m9) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_switch_my_staff_role/.test(m9) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_set_admin_account_status/.test(m9) &&
    /REVOKE ALL ON FUNCTION public\.rpc_resolve_login_identifier\(TEXT, TEXT\) FROM PUBLIC, anon, authenticated;/.test(m9) &&
    /REVOKE ALL ON FUNCTION public\.rpc_service_complete_password_change\(UUID, UUID\) FROM PUBLIC, anon, authenticated;/.test(m9) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY)\b/i.test(stripSqlCommentsAndLiterals(m9)),
  'Migration 9 adds unified GURU/PENGAWAS capability authorization, reconciliation queue, and last-admin protection without destructive DDL'
);

check(
  /GRANT SELECT \(archived_at, archived_previous_status\) ON public\.questions TO authenticated;/.test(m10) &&
    !/\bkunci_jawaban\b/.test(m10.slice(0, m10.indexOf('-- 2.'))) &&
    /CREATE OR REPLACE FUNCTION public\.current_app_role\(\)/.test(m10) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_my_auth_context\(\)/.test(m10) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_archive_operational_exam_data/.test(m10) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_restore_archived_exam_item/.test(m10) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_archive_operational_exam_data\(TEXT\) FROM PUBLIC, anon;/.test(m10) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_archive_operational_exam_data\(TEXT\) TO authenticated;/.test(m10) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_restore_archived_exam_item\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(m10) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_restore_archived_exam_item\(TEXT, TEXT\) TO authenticated;/.test(m10) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m10)),
  'Migration 10 adds reversible archived_at columns/indexes, enforces active status/capabilities in auth helpers, and provides safe non-destructive archival RPCs'
);

check(
  /CREATE OR REPLACE FUNCTION public\.trg_fn_block_delete_archived_operational_row\(\)/.test(m11) &&
    /CREATE OR REPLACE FUNCTION public\.trg_fn_guard_archived_parent_links\(\)/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_question_packages/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_questions/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_rooms/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_exam_sessions/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_exam_participants/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_proctor_session_assignments/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_practice_package_assignments/.test(m11) &&
    /CREATE TRIGGER trg_block_delete_archived_practice_proctor_assignments/.test(m11) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_block_delete_archived_operational_row\(\) FROM PUBLIC, anon, authenticated;/.test(m11) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_guard_archived_parent_links\(\) FROM PUBLIC, anon, authenticated;/.test(m11) &&
    /CREATE POLICY question_packages_teacher_select_policy ON public\.question_packages/.test(m11) &&
    /CREATE POLICY exam_sessions_admin_update_policy ON public\.exam_sessions/.test(m11) &&
    /archived_at IS NULL AND archived_previous_status IS NULL/.test(m11) &&
    !/\bset_config\b/i.test(stripSqlCommentsAndLiterals(m11)) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m11)),
  'Migration 11 enforces archived-row RLS immutability, delete-lock triggers, referential archived-parent guards, and teacher archived-row exclusion'
);

check(
  /idx_staff_reconciliation_matched_proctor_id/.test(m12) &&
    /idx_staff_reconciliation_resolved_by/.test(m12) &&
    /idx_question_packages_mapel/.test(m12) &&
    /DROP INDEX IF EXISTS public\.idx_exam_answers_attempt_revision/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.is_admin\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.is_student\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.is_teacher\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.is_proctor\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.can_write_exam_media_object[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_server_time\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_verify_admin_caller\(\)[\s\S]*SECURITY INVOKER/.test(m12) &&
    /CREATE OR REPLACE FUNCTION public\.can_subscribe_realtime_channel\(p_channel_name TEXT\)/.test(m12) &&
    /REVOKE ALL ON FUNCTION public\.can_subscribe_realtime_channel\(TEXT\) FROM PUBLIC, anon;/.test(m12) &&
    /GRANT EXECUTE ON FUNCTION public\.can_subscribe_realtime_channel\(TEXT\) TO authenticated;/.test(m12) &&
    !/\bset_config\b/i.test(m12) &&
    !/\b(DROP\s+TABLE|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m12)),
  'Migration 12 remediates FK/RLS indexes, prunes duplicate exam_answers index, converts safe wrappers to SECURITY INVOKER, and hardens single-pass RLS helpers'
);

check(
  /CREATE TABLE IF NOT EXISTS public\.exam_periods\b/.test(m13) &&
    /ALTER TABLE public\.exam_periods ENABLE ROW LEVEL SECURITY;/.test(m13) &&
    /CREATE TABLE IF NOT EXISTS public\.expected_exam_requirements\b/.test(m13) &&
    /ALTER TABLE public\.expected_exam_requirements ENABLE ROW LEVEL SECURITY;/.test(m13) &&
    /CREATE TABLE IF NOT EXISTS public\.expected_package_requirements\b/.test(m13) &&
    /ALTER TABLE public\.expected_package_requirements ENABLE ROW LEVEL SECURITY;/.test(m13) &&
    /CREATE OR REPLACE FUNCTION public\.current_exam_period_id\(\)[\s\S]*SECURITY INVOKER/.test(m13) &&
    /REVOKE ALL ON FUNCTION public\.current_exam_period_id\(\) FROM PUBLIC, anon;/.test(m13) &&
    /GRANT EXECUTE ON FUNCTION public\.current_exam_period_id\(\) TO authenticated;/.test(m13) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_exam_readiness\(/.test(m13) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) FROM PUBLIC, anon;/.test(m13) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) TO authenticated;/.test(m13) &&
    /CREATE POLICY exam_results_select_policy ON public\.exam_results/.test(m13) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(
      m13.slice(m13.indexOf('CREATE OR REPLACE FUNCTION public.rpc_admin_exam_readiness'))
        .replace(/--.*$/gm, '')
    ) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m13)),
  'Migration 13 establishes exam_periods, grade/period metadata, expected_exam_requirements, teacher exam_results scoping, and non-secret rpc_admin_exam_readiness'
);

check(
  /CREATE OR REPLACE FUNCTION public\.trg_fn_default_operational_period\(\)/.test(m14) &&
    /to_jsonb\(NEW\)/.test(m14) &&
    /REVOKE ALL ON FUNCTION public\.trg_fn_default_operational_period\(\) FROM PUBLIC, anon, authenticated;/.test(m14) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m14)),
  'Migration 14 uses safe to_jsonb(NEW) cross-table period defaulting with strict REVOKE ALL privileges'
);

check(
  /CREATE OR REPLACE FUNCTION public\.rpc_admin_exam_readiness\(/.test(m15) &&
    /jsonb_array_elements_text\(q\.media_keys\)/.test(m15) &&
    /WITH date_agg AS/.test(m15) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) FROM PUBLIC, anon;/.test(m15) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) TO authenticated;/.test(m15) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(m15.replace(/--.*$/gm, '')) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m15)),
  'Migration 15 fixes rpc_admin_exam_readiness JSONB media_keys inspection and date aggregation while preserving REVOKE ALL / non-secret contract'
);

check(
  /CREATE TABLE IF NOT EXISTS public\.room_session_allocations\b/.test(m16) &&
    /ALTER TABLE public\.room_session_allocations ENABLE ROW LEVEL SECURITY;/.test(m16) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_set_room_session_allocation\(/.test(m16) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_set_room_session_allocation\(TEXT, TEXT, INTEGER, TEXT, TEXT\) FROM PUBLIC, anon;/.test(m16) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_set_room_session_allocation\(TEXT, TEXT, INTEGER, TEXT, TEXT\) TO authenticated;/.test(m16) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_exam_readiness\(/.test(m16) &&
    /room_session_slots/.test(m16) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) FROM PUBLIC, anon;/.test(m16) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_exam_readiness\(TEXT\) TO authenticated;/.test(m16) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(m16.replace(/--.*$/gm, '')) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m16)),
  'Migration 16 decouples physical capacity vs session required/allocated seats cleanly with RLS, non-secret RPCs, and single-pass hygiene'
);

check(
  /CREATE TABLE IF NOT EXISTS public\.physical_rooms\b/.test(m17) &&
    /ALTER TABLE public\.physical_rooms ENABLE ROW LEVEL SECURITY;/.test(m17) &&
    /CREATE OR REPLACE FUNCTION public\.are_rooms_in_same_physical_room\(/.test(m17) &&
    /REVOKE ALL ON FUNCTION public\.are_rooms_in_same_physical_room\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(m17) &&
    /GRANT EXECUTE ON FUNCTION public\.are_rooms_in_same_physical_room\(TEXT, TEXT\) TO authenticated;/.test(m17) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_move_student_stable_placement\(/.test(m17) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_update_physical_room\(/.test(m17) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_set_physical_room_session_allocation\(/.test(m17) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_exam_readiness\(/.test(m17) &&
    /physical_room_session_slots/.test(m17) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(m17.replace(/--.*$/gm, '')) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m17)),
  'Migration 17 establishes physical_rooms, placement-group metadata, physical-room proctor scope, stable move RPC, and non-secret readiness RPC'
);

check(
  /CREATE OR REPLACE FUNCTION public\.is_client_jwt_caller\(\)/.test(m18) &&
    /current_user IN \('authenticated', 'anon'\)/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.are_rooms_in_same_physical_room\(/.test(m18) &&
    /public\.current_app_role\(\) IS NULL/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.can_read_exam_media_object\(/.test(m18) &&
    /ep\.status = 'AKTIF'/.test(m18) &&
    /es\.status = 'AKTIF'/.test(m18) &&
    /rm\.status = 'AKTIF'/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_verify_realtime_rls_status\(\)/.test(m18) &&
    /NOT IN \('ADMIN', 'GURU', 'PENGAWAS'\)/.test(m18) &&
    /production_cutover_locked/.test(m18) &&
    /REVOKE ALL ON FUNCTION public\._merge_answer_payload\(UUID, TEXT, JSONB, TEXT\) FROM PUBLIC, anon, authenticated;/.test(m18) &&
    /REVOKE ALL ON FUNCTION public\._grade_and_finalize_attempt\(UUID, TEXT, TEXT, TEXT\) FROM PUBLIC, anon, authenticated;/.test(m18) &&
    /AND q\.archived_at IS NULL/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_attempt_questions\(p_attempt_id UUID\)/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_attempt_state\(p_attempt_id UUID\)/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_save_answer_batch\(/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_report_violation_pending\(/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_release_violation_grace\(p_attempt_id UUID\)/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_finalize_violation_grace\(/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_redeem_proctor_token\(/.test(m18) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_submit_exam_attempt\(/.test(m18) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m18)),
  'Migration 18 hardens all identified SECURITY DEFINER helper/RPC guards without opening RLS or altering data'
);

check(
  /CREATE OR REPLACE FUNCTION public\.rpc_get_student_official_schedule\(\)/.test(m19) &&
    /REVOKE ALL ON FUNCTION public\.rpc_get_student_official_schedule\(\) FROM PUBLIC, anon;/.test(m19) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_get_student_official_schedule\(\) TO authenticated;/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_resolve_student_session_token\(/.test(m19) &&
    /REVOKE ALL ON FUNCTION public\.rpc_resolve_student_session_token\(TEXT\) FROM PUBLIC, anon;/.test(m19) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_resolve_student_session_token\(TEXT\) TO authenticated;/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_start_official_exam\(/.test(m19) &&
    /REVOKE ALL ON FUNCTION public\.rpc_start_official_exam\(TEXT, TEXT, TEXT, TEXT\) FROM PUBLIC, anon;/.test(m19) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_start_official_exam\(TEXT, TEXT, TEXT, TEXT\) TO authenticated;/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_attempt_questions\(p_attempt_id UUID\)/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.can_read_exam_media_object\(/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_list_participants\(/.test(m19) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_list_participants\(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER\) FROM PUBLIC, anon;/.test(m19) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_list_participants\(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER\) TO authenticated;/.test(m19) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_admin_update_exam_participant\(/.test(m19) &&
    /REVOKE ALL ON FUNCTION public\.rpc_admin_update_exam_participant\(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ\) FROM PUBLIC, anon;/.test(m19) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_admin_update_exam_participant\(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ\) TO authenticated;/.test(m19) &&
    /AT TIME ZONE 'Asia\/Jakarta'/.test(m19) &&
    /interval '15 minutes'/.test(m19) &&
    /ADMIN_EDIT_PARTICIPANT/.test(m19) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(m19.replace(/--.*$/gm, '')) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m19)),
  'Migration 19 enforces authoritative token-to-session resolution, C1/C2 server timing guards, canonical pagination, and safe transactional participant editor with strict privileges'
);

check(
  /CREATE OR REPLACE FUNCTION public\.rpc_prepare_login_attempt\(/.test(m20) &&
    /REVOKE ALL ON FUNCTION public\.rpc_prepare_login_attempt\(TEXT, TEXT, TEXT, TEXT, INT, INT\) FROM PUBLIC, anon, authenticated;/.test(m20) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_get_proctor_room_snapshot\(/.test(m20) &&
    /REVOKE ALL ON FUNCTION public\.rpc_get_proctor_room_snapshot\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(m20) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_get_proctor_room_snapshot\(TEXT, TEXT\) TO authenticated;/.test(m20) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_authorize_exam_media_read\(/.test(m20) &&
    /REVOKE ALL ON FUNCTION public\.rpc_authorize_exam_media_read\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(m20) &&
    /GRANT EXECUTE ON FUNCTION public\.rpc_authorize_exam_media_read\(TEXT, TEXT\) TO authenticated;/.test(m20) &&
    /CREATE OR REPLACE FUNCTION public\.rpc_start_official_exam\(/.test(m20) &&
    /\^\[A-Za-z0-9_-\]\{32,128\}\$/.test(m20) &&
    !/interval '120 seconds'/.test(m20) &&
    !/\b(kunci_jawaban|password_hash|active_token_hash)\b/i.test(m20.replace(/--.*$/gm, '')) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m20)),
  'Migration 20 implements P0-1..P0-4 single-hop RPCs, set-based RLS, covering indexes, and strict cryptographic initial handshake binding without blind time-window bypass'
);

check(
  /Cache-Control':\s*'private,\s*no-store,\s*no-cache,\s*must-revalidate'/.test(mediaGuardIndexText) &&
    /Vary:\s*'Authorization'/.test(mediaGuardIndexText) &&
    /Cache-Control':\s*'private,\s*no-store,\s*no-cache,\s*must-revalidate'/.test(mediaGuardText) &&
    /Vary:\s*'Authorization'/.test(mediaGuardText),
  'exam-media-guard enforces private no-store caching and Vary: Authorization against same-browser cross-account exposure'
);

check(
  /DROP POLICY IF EXISTS rooms_select_policy ON public\.rooms;/.test(m21) &&
    /are_rooms_in_same_physical_room\(ep\.ruang_id,\s*rooms\.ruang_id\)/.test(m21) &&
    !/JOIN public\.rooms r_ep/.test(stripSqlCommentsAndLiterals(m21)) &&
    /mas_storage_objects_deny_client_select ON storage\.objects/.test(m21) &&
    /mas_storage_objects_deny_client_insert ON storage\.objects/.test(m21) &&
    /mas_storage_objects_deny_client_update ON storage\.objects/.test(m21) &&
    /mas_storage_objects_deny_client_delete ON storage\.objects/.test(m21) &&
    /REVOKE INSERT, UPDATE, DELETE ON TABLE storage\.objects FROM PUBLIC, anon, authenticated;/.test(m21) &&
    !/\b(DROP\s+TABLE|DROP\s+INDEX|TRUNCATE|CONCURRENTLY|DELETE\s+FROM)\b/i.test(stripSqlCommentsAndLiterals(m21)),
  'Migration 21 fixes rooms_select_policy recursion with SECURITY DEFINER helper and closes InsForge storage.objects client bypass fail-closed'
);

const standalone0017Path = path.join(root, 'apps', 'server', 'db', 'standalone-migrations', '0017_sl9_zero_recursion_rls_helpers_for_questions_and_exam_state.sql');
const standalone0017Text = fs.existsSync(standalone0017Path) ? fs.readFileSync(standalone0017Path, 'utf8') : '';
const standalone0017Cleaned = standalone0017Text.replace(/^--.*$/gm, '');
const anySublinkRe = /=\s*(?:ANY|ALL)\s*\(\s*\(\s*SELECT\b/i;
const allSqlFilesForSublinkCheck = [
  ...files.map((f) => ({ name: f, text: contents[f] ?? '' })),
  ...fs.readdirSync(path.join(root, 'apps', 'server', 'db', 'standalone-migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ name: f, text: fs.readFileSync(path.join(root, 'apps', 'server', 'db', 'standalone-migrations', f), 'utf8') })),
];
const anySublinkViolators = allSqlFilesForSublinkCheck
  .filter((x) => anySublinkRe.test(x.text.replace(/^--.*$/gm, '')))
  .map((x) => x.name);

check(
  anySublinkViolators.length === 0 &&
    /COALESCE\(\(SELECT public\.current_student_active_question_package_ids\(\)\),\s*'\{\}'::text\[\]\)/.test(standalone0017Cleaned) &&
    (standalone0017Cleaned.match(/COALESCE\(\(SELECT public\.current_teacher_allowed_package_ids\(\)\),\s*'\{\}'::text\[\]\)/g) || []).length === 2 &&
    /COALESCE\(\(SELECT public\.current_proctor_official_session_room_keys\(\)\),\s*'\{\}'::text\[\]\)/.test(standalone0017Cleaned) &&
    /COALESCE\(\(SELECT public\.current_proctor_practice_attempt_ids\(\)\),\s*'\{\}'::uuid\[\]\)/.test(standalone0017Cleaned) &&
    /COALESCE\(\(SELECT public\.current_student_attempt_ids\(\)\),\s*'\{\}'::uuid\[\]\)/.test(standalone0017Cleaned) &&
    /COALESCE\(\(SELECT public\.current_proctor_visible_attempt_ids\(\)\),\s*'\{\}'::uuid\[\]\)/.test(standalone0017Cleaned) &&
    /IF NOT public\.is_teacher\(\) THEN/.test(standalone0017Cleaned) &&
    (standalone0017Cleaned.match(/IF NOT public\.is_student\(\) THEN/g) || []).length === 2 &&
    (standalone0017Cleaned.match(/IF NOT public\.is_proctor\(\) THEN/g) || []).length === 3,
  `Zero PG16 ANY_SUBLINK defects across all migrations and all 7 COALESCE scalar-array policies + 6 role guards valid in standalone 0017 (violators: ${anySublinkViolators.join(',') || 'none'})`
);

console.log(`Static Validation Summary: ${passes.length} checks passed, ${failures.length} failed.`);
if (failures.length > 0) {
  for (const f of failures) console.error(f);
  process.exit(1);
}
