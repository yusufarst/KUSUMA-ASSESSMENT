import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import {
  DbContextValidationError,
  withDbContext,
  type DbIdentityContext,
} from '../src/db/context.js';
import {
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
} from '../src/db/isolationGuard.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL2_BASELINE_COUNT,
  HISTORICAL_SL2_BASELINE_MANIFEST,
} from '../src/db/migrationManifest.js';
import { createRuntimePool, verifyRuntimeRoleSafety } from '../src/db/pool.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
loadLocalEnvFileIfPresent(serverRoot);

// Synthetic fixtures run EXCLUSIVELY against disposable `mas_v4_sl2_test` (never `mas_v4_sl2_dev`)
const dbConfig = validateEnv({
  ...process.env,
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_NAME: 'mas_v4_sl2_test',
}).db;

const ADMIN_UID = '00000000-0000-4000-8000-000000000001';
const PROCTOR_UID = crypto.randomUUID();
const STU1_UID = crypto.randomUUID();
const STU2_UID = crypto.randomUUID();

const RUN_PREFIX = `SL2SYN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
const PKG_ID = `${RUN_PREFIX}-PKG`;
const SES_ID = `${RUN_PREFIX}-SES`;
const ROOM1_ID = `${RUN_PREFIX}-R1`;
const ROOM2_ID = `${RUN_PREFIX}-R2`;
const STU1_ID = `${RUN_PREFIX}-SIS1`;
const STU2_ID = `${RUN_PREFIX}-SIS2`;
const PGW_ID = `${RUN_PREFIX}-PGW1`;

describe('SL2 Isolated PostgreSQL 16 Roles, Global Default Privileges, RLS & Pool Safety', () => {
  let runtimePool: PgPool;
  let migratorClient: PgClient;

  beforeAll(async () => {
    runtimePool = createRuntimePool(dbConfig);
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    if (!migratorPassword) {
      throw new Error('MAS_PG_MIGRATOR_PASSWORD diperlukan di .env.local untuk seeding data uji sintetis SL2.');
    }

    migratorClient = new Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: 'mas_migrator',
      password: migratorPassword,
      connectionTimeoutMillis: 5000,
    });
    await migratorClient.connect();

    const provider = resolveConfiguredClusterProvider();
    await verifyIsolatedPostgres16Target(migratorClient, {
      requireDisposableTestDb: true,
      bootstrapMode: 'EXISTING_DATABASE',
      ...(provider === 'NATIVE_PG16_STAGING'
        ? {
            nativeClusterBinding: {
              host: dbConfig.host,
              port: dbConfig.port,
              expectedDatabase: dbConfig.database,
            },
          }
        : {
            dockerClusterBinding: {
              host: dbConfig.host,
              port: dbConfig.port,
              expectedDatabase: dbConfig.database,
            },
          }),
    });

    await migratorClient.query('BEGIN');
    try {
      await migratorClient.query(
        `INSERT INTO auth.users (id, email, email_verified, profile) VALUES
          ($1, 'sl2-syn-admin-anchor@mas.sman1mlati.local', TRUE, '{"name":"Admin Sintetis SL2"}'::jsonb)
         ON CONFLICT (id) DO NOTHING;`,
        [ADMIN_UID]
      );
      await migratorClient.query(
        `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
          ($1, 'ADMIN', 'SL2-SYN-ADM-ANCHOR', TRUE, FALSE)
         ON CONFLICT (user_id) DO NOTHING;`,
        [ADMIN_UID]
      );

      await migratorClient.query(
        `INSERT INTO auth.users (id, email, email_verified, profile) VALUES
          ($1, $4, TRUE, '{"name":"Pengawas Sintetis SL2"}'::jsonb),
          ($2, $5, TRUE, '{"name":"Siswa Satu Sintetis SL2"}'::jsonb),
          ($3, $6, TRUE, '{"name":"Siswa Dua Sintetis SL2"}'::jsonb);`,
        [
          PROCTOR_UID,
          STU1_UID,
          STU2_UID,
          `${RUN_PREFIX.toLowerCase()}.pgw@mas.sman1mlati.local`,
          `${RUN_PREFIX.toLowerCase()}.stu1@mas.sman1mlati.local`,
          `${RUN_PREFIX.toLowerCase()}.stu2@mas.sman1mlati.local`,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
          ($1, 'PENGAWAS', $4, TRUE, FALSE),
          ($2, 'SISWA', $5, TRUE, FALSE),
          ($3, 'SISWA', $6, TRUE, FALSE);`,
        [PROCTOR_UID, STU1_UID, STU2_UID, PGW_ID, STU1_ID, STU2_ID]
      );

      await migratorClient.query(
        `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES
          ($1, 'Ruang Uji SL2 1', 30, 'AKTIF'),
          ($2, 'Ruang Uji SL2 2', 30, 'AKTIF');`,
        [ROOM1_ID, ROOM2_ID]
      );

      await migratorClient.query(
        `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state) VALUES
          ($1, $2, $3, 'Siswa Sintetis Satu', 'X/SYN-1', $4, 'AKTIF', 'ACTIVE'),
          ($5, $6, $7, 'Siswa Sintetis Dua', 'X/SYN-2', $8, 'AKTIF', 'ACTIVE');`,
        [
          STU1_UID,
          STU1_ID,
          `${RUN_PREFIX}-01`,
          `${RUN_PREFIX.toLowerCase()}_s1`,
          STU2_UID,
          STU2_ID,
          `${RUN_PREFIX}-02`,
          `${RUN_PREFIX.toLowerCase()}_s2`,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_proctor) VALUES
          ($1, $2, 'Pengawas Sintetis SL2', $3, 'AKTIF', 'ACTIVE', TRUE);`,
        [PROCTOR_UID, PGW_ID, `${RUN_PREFIX.toLowerCase()}_pgw`]
      );

      await migratorClient.query(
        `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status) VALUES
          ($1, 'Paket Sintetis SL2', 'SIMULASI-SL2', 60, 'BOTH', 'AKTIF');`,
        [PKG_ID]
      );

      await migratorClient.query(
        `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
          ($1, $2, 1, 'PG', '<p>Uji Sintetis</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'B', 1, 'AKTIF');`,
        [PKG_ID, `${RUN_PREFIX}-Q1`]
      );

      await migratorClient.query(
        `INSERT INTO public.exam_sessions (sesi_id, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, status) VALUES
          ($1, 'Sesi Sintetis SL2', CURRENT_DATE, TIME '07:00', TIME '17:00', 60, 'SL2TKN', 'AKTIF');`,
        [SES_ID]
      );

      await migratorClient.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status) VALUES
          ($1, $2, $3, $4, 'SIMULASI-SL2', $5, 'AKTIF', 'AKTIF'),
          ($6, $2, $7, $4, 'SIMULASI-SL2', $8, 'AKTIF', 'AKTIF');`,
        [`${RUN_PREFIX}-P1`, SES_ID, STU1_ID, PKG_ID, ROOM1_ID, `${RUN_PREFIX}-P2`, STU2_ID, ROOM2_ID]
      );

      await migratorClient.query('COMMIT');
    } catch (err) {
      await migratorClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });

  afterAll(async () => {
    if (migratorClient) {
      await migratorClient.query('BEGIN').catch(() => undefined);
      try {
        await migratorClient.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id = $1 AND status='AKTIF'", [SES_ID]);
        await migratorClient.query(`DELETE FROM public.exam_participants WHERE sesi_id = $1`, [SES_ID]);
        await migratorClient.query(`DELETE FROM public.exam_sessions WHERE sesi_id = $1`, [SES_ID]);
        await migratorClient.query(`DELETE FROM public.questions WHERE paket_id = $1`, [PKG_ID]);
        await migratorClient.query(`DELETE FROM public.question_packages WHERE paket_id = $1`, [PKG_ID]);
        await migratorClient.query(`DELETE FROM public.proctors WHERE id_pengawas = $1`, [PGW_ID]);
        await migratorClient.query(`DELETE FROM public.students WHERE id_siswa IN ($1, $2)`, [STU1_ID, STU2_ID]);
        await migratorClient.query(`DELETE FROM public.rooms WHERE ruang_id IN ($1, $2)`, [ROOM1_ID, ROOM2_ID]);
        await migratorClient.query(`DELETE FROM public.user_roles WHERE user_id IN ($1, $2, $3)`, [
          PROCTOR_UID,
          STU1_UID,
          STU2_UID,
        ]);
        await migratorClient.query(`DELETE FROM auth.users WHERE id IN ($1, $2, $3)`, [
          PROCTOR_UID,
          STU1_UID,
          STU2_UID,
        ]);
        await migratorClient.query('COMMIT');
      } finally {
        await migratorClient.end().catch(() => undefined);
      }
    }
    await runtimePool?.end();
  });

  it('SL2-R05: proves global default function privileges deny PUBLIC/anon/authenticated/runtime automatically on newly created functions', async () => {
    // 1. Inspect pg_default_acl for global function entry (defaclnamespace = 0)
    const defAclRes = await migratorClient.query<{
      owner_role: string;
      defaclnamespace: number;
      defaclobjtype: string;
      acl_text: string;
    }>(`
      SELECT
        pg_get_userbyid(defaclrole) AS owner_role,
        defaclnamespace::int AS defaclnamespace,
        defaclobjtype,
        defaclacl::text AS acl_text
      FROM pg_default_acl
      WHERE defaclrole = 'mas_migrator'::regrole
        AND defaclobjtype = 'f'
        AND defaclnamespace = 0;
    `);
    expect(defAclRes.rows).toHaveLength(1);
    expect(defAclRes.rows[0]?.acl_text).toBe('{mas_migrator=X/mas_migrator}');

    // 2. Create a disposable function WITHOUT any REVOKE statement inside a transaction and verify zero EXECUTE
    await migratorClient.query('BEGIN');
    try {
      await migratorClient.query(
        `CREATE FUNCTION public._sl2_r05_disposable_fn() RETURNS TEXT LANGUAGE sql AS $$ SELECT 'ok'::text $$;`
      );
      const privRes = await migratorClient.query<{
        pub_exec: boolean;
        anon_exec: boolean;
        auth_exec: boolean;
        runtime_exec: boolean;
        maint_exec: boolean;
        migrator_exec: boolean;
      }>(`
        SELECT
          has_function_privilege('public', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS pub_exec,
          has_function_privilege('anon', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS anon_exec,
          has_function_privilege('authenticated', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS auth_exec,
          has_function_privilege('mas_app_runtime', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS runtime_exec,
          has_function_privilege('mas_maintenance', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS maint_exec,
          has_function_privilege('mas_migrator', 'public._sl2_r05_disposable_fn()'::regprocedure, 'EXECUTE') AS migrator_exec;
      `);
      expect(privRes.rows[0]).toEqual({
        pub_exec: false,
        anon_exec: false,
        auth_exec: false,
        runtime_exec: false,
        maint_exec: false,
        migrator_exec: true,
      });

      await migratorClient.query(`CREATE TABLE public._sl2_r05_disposable_tbl (id INT);`);
      const tblPriv = await migratorClient.query<{
        pub_sel: boolean;
        anon_sel: boolean;
        auth_sel: boolean;
        runtime_sel: boolean;
      }>(`
        SELECT
          has_table_privilege('public', 'public._sl2_r05_disposable_tbl', 'SELECT') AS pub_sel,
          has_table_privilege('anon', 'public._sl2_r05_disposable_tbl', 'SELECT') AS anon_sel,
          has_table_privilege('authenticated', 'public._sl2_r05_disposable_tbl', 'SELECT') AS auth_sel,
          has_table_privilege('mas_app_runtime', 'public._sl2_r05_disposable_tbl', 'SELECT') AS runtime_sel;
      `);
      expect(tblPriv.rows[0]).toEqual({
        pub_sel: false,
        anon_sel: false,
        auth_sel: false,
        runtime_sel: false,
      });
    } finally {
      await migratorClient.query('ROLLBACK');
    }

    // 3. Inspect PG 16 role memberships (`admin_option=false`, `inherit_option=false`, `set_option=true`)
    const membersRes = await migratorClient.query<{
      role_name: string;
      member_name: string;
      admin_option: boolean;
      inherit_option: boolean;
      set_option: boolean;
    }>(`
      SELECT
        r.rolname AS role_name,
        m.rolname AS member_name,
        am.admin_option,
        am.inherit_option,
        am.set_option
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      WHERE m.rolname IN ('mas_app_runtime', 'mas_migrator', 'mas_maintenance', 'anon', 'authenticated')
         OR r.rolname IN ('mas_app_runtime', 'mas_migrator', 'mas_maintenance', 'anon', 'authenticated')
      ORDER BY role_name, member_name;
    `);
    expect(membersRes.rows).toEqual([
      { role_name: 'anon', member_name: 'mas_app_runtime', admin_option: false, inherit_option: false, set_option: true },
      { role_name: 'authenticated', member_name: 'mas_app_runtime', admin_option: false, inherit_option: false, set_option: true },
    ]);

    // 4. Verify ZERO public app functions allow EXECUTE to `public` or `anon`, and verify effective `authenticated` privileges
    const fnAudit = await migratorClient.query<{
      pub_exec_cnt: number;
      anon_exec_cnt: number;
      internal_auth_exec_cnt: number;
      bad_owner_cnt: number;
      missing_sp_cnt: number;
      definer_missing_role_guard: number;
    }>(`
      SELECT
        count(*) FILTER (WHERE has_function_privilege('public', p.oid, 'EXECUTE'))::int AS pub_exec_cnt,
        count(*) FILTER (WHERE has_function_privilege('anon', p.oid, 'EXECUTE'))::int AS anon_exec_cnt,
        count(*) FILTER (
          WHERE (p.proname LIKE '\\_%' OR p.proname LIKE 'trg\\_fn\\_%' OR pg_get_function_result(p.oid) = 'trigger')
            AND p.oid <> 'public._sl10_record_qbank_access_audit(text,text,text,integer,text)'::regprocedure
            AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
        )::int AS internal_auth_exec_cnt,
        count(*) FILTER (WHERE p.prosecdef = TRUE AND pg_get_userbyid(p.proowner) <> 'mas_migrator')::int AS bad_owner_cnt,
        count(*) FILTER (
          WHERE p.prosecdef = TRUE
            AND NOT (COALESCE(p.proconfig, ARRAY[]::text[]) && ARRAY['search_path=pg_catalog, public, pg_temp','search_path=pg_catalog, public, auth, pg_temp'])
        )::int AS missing_sp_cnt,
        count(*) FILTER (
          WHERE p.prosecdef = TRUE
            AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
            AND p.proname LIKE 'rpc\\_%'
            AND pg_get_functiondef(p.oid) !~* '(current_app_role|current_student_id|can_subscribe_realtime_channel|is_admin|is_student|is_teacher|is_proctor|auth\\.uid|rpc_verify_admin_caller|rpc_get_my_auth_context|rpc_get_server_time|auth[.]internal_assert_exam_execution|public[.]student_owns_exam_content|public[.]_l41_can_view_subject_analytics|public[.]exam_maintenance_archive_impl|public[.]exam_maintenance_retire_media_impl)'
        )::int AS definer_missing_role_guard
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.prokind = 'f'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');
    `);
    const auditWriter = await migratorClient.query<{ body: string }>(
      "SELECT pg_get_functiondef('public._sl10_record_qbank_access_audit(text,text,text,integer,text)'::regprocedure) AS body"
    );
    expect(auditWriter.rows[0]?.body).toContain("v_role NOT IN ('ADMIN', 'GURU')");
    expect(auditWriter.rows[0]?.body).toContain('public.sl5_is_assigned_teacher_subject(v_mapel)');
    expect(auditWriter.rows[0]?.body).toContain('public.assert_official_jwt_env()');
    expect(fnAudit.rows[0]).toEqual({
      pub_exec_cnt: 0,
      anon_exec_cnt: 0,
      internal_auth_exec_cnt: 0,
      bad_owner_cnt: 0,
      missing_sp_cnt: 0,
      definer_missing_role_guard: 0,
    });
  });

  it('proves PG 16 version, pinned migration ledger (>=23 historical + SL3 step 24), auth RPC isolation, and mas_maintenance boundaries', async () => {
    const verRes = await runtimePool.query<{ version: string }>('SELECT version();');
    expect(verRes.rows[0]?.version).toMatch(/^PostgreSQL 16\./);

    const safety = await verifyRuntimeRoleSafety(runtimePool);
    expect(safety).toEqual({
      safe: true,
      currentUser: 'mas_app_runtime',
      reasons: [],
    });

    const ledgerRes = await migratorClient.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM mas_meta.schema_migrations;`
    );
    expect(ledgerRes.rows[0]?.cnt).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(ledgerRes.rows[0]?.cnt).toBeGreaterThanOrEqual(HISTORICAL_SL2_BASELINE_COUNT);

    const histRowsRes = await migratorClient.query<{
      seq_no: number;
      migration_name: string;
      sha256_hex: string;
      byte_size: number;
    }>(
      `SELECT seq_no, migration_name, sha256_hex, byte_size FROM mas_meta.schema_migrations WHERE seq_no <= $1 ORDER BY seq_no ASC;`,
      [HISTORICAL_SL2_BASELINE_COUNT]
    );
    expect(histRowsRes.rows).toHaveLength(HISTORICAL_SL2_BASELINE_COUNT);
    for (let i = 0; i < HISTORICAL_SL2_BASELINE_COUNT; i += 1) {
      const row = histRowsRes.rows[i]!;
      const exp = HISTORICAL_SL2_BASELINE_MANIFEST[i]!;
      expect(row.seq_no).toBe(exp.seqNo);
      expect(row.migration_name).toBe(exp.migrationName);
      expect(row.sha256_hex).toBe(exp.sha256);
      expect(row.byte_size).toBe(exp.byteSize);
    }

    // Audit internal auth schema SECURITY DEFINER functions (owner=mas_migrator, pinned search_path, EXECUTE isolated to mas_app_runtime)
    const authFnAudit = await migratorClient.query<{
      pub_exec_cnt: number;
      anon_exec_cnt: number;
      auth_exec_cnt: number;
      maint_exec_cnt: number;
      bad_owner_cnt: number;
      missing_sp_cnt: number;
      internal_rpc_cnt: number;
      legacy_helper_cnt: number;
      legacy_bad_cnt: number;
      bad_runtime_cnt: number;
    }>(`
      SELECT
        count(*) FILTER (WHERE has_function_privilege('public', p.oid, 'EXECUTE'))::int AS pub_exec_cnt,
        count(*) FILTER (WHERE has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT (p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')))::int AS anon_exec_cnt,
        count(*) FILTER (WHERE has_function_privilege('authenticated', p.oid, 'EXECUTE') AND NOT (p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')))::int AS auth_exec_cnt,
        count(*) FILTER (WHERE has_function_privilege('mas_maintenance', p.oid, 'EXECUTE') AND NOT (p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')))::int AS maint_exec_cnt,
        count(*) FILTER (WHERE p.prosecdef = TRUE AND pg_get_userbyid(p.proowner) <> 'mas_migrator')::int AS bad_owner_cnt,
        count(*) FILTER (
          WHERE p.prosecdef = TRUE
            AND NOT (COALESCE(p.proconfig, ARRAY[]::text[]) && ARRAY['search_path=pg_catalog, public, pg_temp','search_path=pg_catalog, public, auth, pg_temp'])
        )::int AS missing_sp_cnt,
        count(*) FILTER (WHERE p.proname LIKE 'rpc\\_internal\\_%')::int AS internal_rpc_cnt,
        count(*) FILTER (WHERE (p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')))::int AS legacy_helper_cnt,
        count(*) FILTER (WHERE (p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')) AND NOT (
          has_function_privilege('anon', p.oid, 'EXECUTE') AND
          has_function_privilege('authenticated', p.oid, 'EXECUTE') AND
          has_function_privilege('mas_maintenance', p.oid, 'EXECUTE')
        ))::int AS legacy_bad_cnt,
        count(*) FILTER (WHERE has_function_privilege('mas_app_runtime', p.oid, 'EXECUTE')
          IS DISTINCT FROM ((p.pronargs = 0 AND p.proname IN ('jwt', 'role', 'uid')) OR p.proname IN (
            'rpc_internal_login_prepare', 'rpc_internal_session_lifecycle',
            'rpc_internal_refresh_rotate', 'rpc_internal_verify_session_and_credentials',
            'rpc_internal_batch_validate_sessions', 'rpc_internal_device_binding', 'rpc_internal_list_active_sessions_filtered'
          )))::int AS bad_runtime_cnt
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'auth'
        AND p.prokind = 'f';
    `);
    expect(authFnAudit.rows[0]).toEqual({
      pub_exec_cnt: 0,
      anon_exec_cnt: 0,
      auth_exec_cnt: 0,
      maint_exec_cnt: 0,
      bad_owner_cnt: 0,
      missing_sp_cnt: 0,
      internal_rpc_cnt: 9,
      legacy_helper_cnt: 3,
      legacy_bad_cnt: 0,
      bad_runtime_cnt: 0,
    });

    const maintPassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;
    expect(maintPassword).toBeTruthy();
    const maintClient = new Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: 'mas_maintenance',
      password: maintPassword,
    });
    await maintClient.connect();
    try {
      const mRes = await maintClient.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM mas_meta.schema_migrations;`);
      expect(mRes.rows[0]?.cnt).toBe(APPROVED_MIGRATION_MANIFEST.length);
      await expect(maintClient.query('SELECT password_hash FROM auth.users LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        maintClient.query("SELECT auth.rpc_internal_login_prepare('CHECK', 'probe')")
      ).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        maintClient.query("SELECT auth.rpc_internal_session_lifecycle('LIST_ACTIVE_SESSIONS', '{}'::jsonb)")
      ).rejects.toMatchObject({
        code: '42501',
      });
      await expect(maintClient.query('SET ROLE mas_migrator')).rejects.toMatchObject({ code: '42501' });
      await expect(
        maintClient.query('INSERT INTO public.rooms (ruang_id, nama_ruang) VALUES ($1, $2)', [`${RUN_PREFIX}-MAINT`, 'Deny'])
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await maintClient.end();
    }
  });

  it('denies raw runtime queries without transaction SET LOCAL ROLE and blocks every unauthorized privilege escalation', async () => {
    await expect(runtimePool.query(`SELECT count(*) FROM public.students`)).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query(`SELECT count(*) FROM auth.users`)).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query(`SELECT public.rpc_get_server_time()`)).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query('SET ROLE postgres')).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query('SET ROLE mas_migrator')).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query('SET ROLE mas_maintenance')).rejects.toMatchObject({ code: '42501' });

    const stuCtx: DbIdentityContext = { mode: 'authenticated', userId: STU1_UID, appRole: 'SISWA' };

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query('SET LOCAL ROLE mas_migrator'))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query('CREATE TABLE public.should_fail_table (id INT)'))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) =>
        c.query(`SELECT kunci_jawaban FROM public.questions WHERE paket_id = $1`, [PKG_ID])
      )
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query(`SELECT active_token_hash FROM public.violation_states LIMIT 1`))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query('SELECT * FROM auth.users LIMIT 1'))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query('SELECT * FROM public.auth_rate_limits LIMIT 1'))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) => c.query(`SELECT public.rpc_resolve_login_identifier('x', 'SISWA')`))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, stuCtx, (c) =>
        c.query(`SELECT public._merge_answer_payload($1::uuid, $2, '[]'::jsonb, 'TEST')`, [ADMIN_UID, PKG_ID])
      )
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('enforces anon lockout and strict cross-user RLS isolation including non-recursive rooms_select_policy', async () => {
    await expect(
      withDbContext(runtimePool, null as unknown as DbIdentityContext, async () => true)
    ).rejects.toBeInstanceOf(DbContextValidationError);

    await withDbContext(runtimePool, { mode: 'anon' }, async (client) => {
      const idRes = await client.query<{ cur: string; uid: string | null; role: string | null }>(
        `SELECT current_user AS cur, auth.uid() AS uid, auth.role() AS role;`
      );
      expect(idRes.rows[0]).toEqual({ cur: 'anon', uid: null, role: 'anon' });
    });

    await expect(
      withDbContext(runtimePool, { mode: 'anon' }, (c) => c.query(`SELECT id_siswa FROM public.students LIMIT 1`))
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withDbContext(runtimePool, { mode: 'anon' }, (c) => c.query(`SELECT public.rpc_get_my_auth_context()`))
    ).rejects.toMatchObject({ code: '42501' });

    await withDbContext(runtimePool, { mode: 'authenticated', userId: STU1_UID, appRole: 'SISWA' }, async (client) => {
      const stuRows = await client.query<{ id_siswa: string }>(
        `SELECT id_siswa FROM public.students WHERE id_siswa IN ($1, $2)`,
        [STU1_ID, STU2_ID]
      );
      expect(stuRows.rows.map((r) => r.id_siswa)).toEqual([STU1_ID]);

      const partRows = await client.query<{ id_siswa: string }>(
        `SELECT id_siswa FROM public.exam_participants WHERE sesi_id = $1`,
        [SES_ID]
      );
      expect(partRows.rows.map((r) => r.id_siswa)).toEqual([STU1_ID]);

      const roomRows = await client.query<{ ruang_id: string }>(
        `SELECT ruang_id FROM public.rooms WHERE ruang_id IN ($1, $2)`,
        [ROOM1_ID, ROOM2_ID]
      );
      expect(roomRows.rows.map((r) => r.ruang_id)).toEqual([ROOM1_ID]);

      const ctxRes = await client.query<{ ctx: { role: string; linked_entity_id: string } }>(
        `SELECT public.rpc_get_my_auth_context() AS ctx`
      );
      expect(ctxRes.rows[0]?.ctx.role).toBe('SISWA');
      expect(ctxRes.rows[0]?.ctx.linked_entity_id).toBe(STU1_ID);
    });

    await withDbContext(runtimePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (client) => {
      const stuRows = await client.query<{ id_siswa: string }>(
        `SELECT id_siswa FROM public.students WHERE id_siswa IN ($1, $2) ORDER BY id_siswa`,
        [STU1_ID, STU2_ID]
      );
      expect(stuRows.rows.map((r) => r.id_siswa)).toEqual([STU1_ID, STU2_ID].sort());
    });
  });

  it('verifies PG 16 scoring helpers, atomic rollback, and 30-request concurrent pool isolation', async () => {
    await migratorClient.query('BEGIN');
    try {
      const fnCheck = await migratorClient.query<{ pgk: string; bs_blank: boolean }>(
        `SELECT public.normalize_answer_key('PGK', ' c , A , a ') AS pgk, public.is_answer_blank('BS', '-,-,-') AS bs_blank;`
      );
      expect(fnCheck.rows[0]).toEqual({ pgk: 'A,C', bs_blank: true });
    } finally {
      await migratorClient.query('ROLLBACK');
    }

    await expect(
      withDbContext(runtimePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (client) => {
        await client.query(
          `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Harus Rollback', 25, 'AKTIF')`,
          [`${RUN_PREFIX}-ROLLBACK`]
        );
        throw new Error('SIMULATED_TX_FAILURE');
      })
    ).rejects.toThrow('SIMULATED_TX_FAILURE');

    await withDbContext(runtimePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (client) => {
      const checkRb = await client.query(`SELECT 1 FROM public.rooms WHERE ruang_id = $1`, [`${RUN_PREFIX}-ROLLBACK`]);
      expect(checkRb.rowCount).toBe(0);
    });

    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    try {
      await expect(
        withDbContext(singlePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (client) => {
          await client.query('SELECT invalid_column_does_not_exist FROM public.rooms');
        })
      ).rejects.toBeDefined();

      await withDbContext(singlePool, { mode: 'authenticated', userId: STU2_UID, appRole: 'SISWA' }, async (client) => {
        const res = await client.query<{ uid: string | null; id_siswa: string }>(
          `SELECT auth.uid() AS uid, s.id_siswa FROM public.students s WHERE s.id_siswa IN ($1, $2)`,
          [STU1_ID, STU2_ID]
        );
        expect(res.rows).toEqual([{ uid: STU2_UID, id_siswa: STU2_ID }]);
      });
    } finally {
      await singlePool.end();
    }

    const concPool = createRuntimePool({ ...dbConfig, poolMax: 4 });
    try {
      const tasks = Array.from({ length: 30 }, (_, idx) => {
        const slot = idx % 5;
        if (slot === 0) {
          return withDbContext(concPool, { mode: 'authenticated', userId: STU1_UID, appRole: 'SISWA' }, async (c) => {
            const r = await c.query<{ uid: string; role: string; count: number }>(
              `SELECT auth.uid()::text AS uid, public.current_app_role() AS role, (SELECT count(*)::int FROM public.students WHERE id_siswa IN ($1, $2)) AS count`,
              [STU1_ID, STU2_ID]
            );
            expect(r.rows[0]).toEqual({ uid: STU1_UID, role: 'SISWA', count: 1 });
          });
        }
        if (slot === 1) {
          return withDbContext(concPool, { mode: 'authenticated', userId: STU2_UID, appRole: 'SISWA' }, async (c) => {
            const r = await c.query<{ uid: string; role: string; count: number }>(
              `SELECT auth.uid()::text AS uid, public.current_app_role() AS role, (SELECT count(*)::int FROM public.students WHERE id_siswa IN ($1, $2)) AS count`,
              [STU1_ID, STU2_ID]
            );
            expect(r.rows[0]).toEqual({ uid: STU2_UID, role: 'SISWA', count: 1 });
          });
        }
        if (slot === 2) {
          return withDbContext(concPool, { mode: 'authenticated', userId: PROCTOR_UID, appRole: 'PENGAWAS' }, async (c) => {
            const r = await c.query<{ uid: string; role: string }>(
              `SELECT auth.uid()::text AS uid, public.current_app_role() AS role`
            );
            expect(r.rows[0]).toEqual({ uid: PROCTOR_UID, role: 'PENGAWAS' });
          });
        }
        if (slot === 3) {
          return withDbContext(concPool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (c) => {
            const r = await c.query<{ uid: string; role: string; count: number }>(
              `SELECT auth.uid()::text AS uid, public.current_app_role() AS role, (SELECT count(*)::int FROM public.students WHERE id_siswa IN ($1, $2)) AS count`,
              [STU1_ID, STU2_ID]
            );
            expect(r.rows[0]).toEqual({ uid: ADMIN_UID, role: 'ADMIN', count: 2 });
          });
        }
        return withDbContext(concPool, { mode: 'anon' }, async (c) => {
          const r = await c.query<{ cur: string; uid: string | null; role: string | null }>(
            `SELECT current_user AS cur, auth.uid() AS uid, auth.role() AS role`
          );
          expect(r.rows[0]).toEqual({ cur: 'anon', uid: null, role: 'anon' });
        });
      });

      await Promise.all(tasks);
    } finally {
      await concPool.end();
    }
  });
});
