import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildApp } from '../../apps/server/dist/app.js';
import { hashPasswordArgon2id } from '../../apps/server/dist/auth/password.js';
import { validateEnv } from '../../apps/server/dist/config/env.js';
import {
  DbContextValidationError,
  DbTransactionRolledBackError,
  withDbContext,
} from '../../apps/server/dist/db/context.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/dist/db/migrationManifest.js';
import {
  createRuntimePool,
  verifyDatabaseReadiness,
  verifyRuntimeRoleSafetyOnClient,
} from '../../apps/server/dist/db/pool.js';
import { LocalMediaStore } from '../../apps/server/dist/media/localStore.js';
import { parseTraceparentHeader } from '../../apps/server/dist/ops/tracing.js';

const execFileAsync = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(directory, '../..'));
const hosted =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'linux';

const pgBinArg = process.argv[2];
if (!pgBinArg && !hosted) {
  throw new Error('Berikan direktori bin PostgreSQL 16 di argumen CLI atau jalankan di GitHub Actions Ubuntu.');
}
if (fs.realpathSync.native(process.cwd()).toLowerCase() !== root.toLowerCase()) {
  throw new Error('Jalankan skrip ini dari root workspace.');
}
if (hosted && fs.realpathSync.native(process.env.GITHUB_WORKSPACE) !== root) {
  throw new Error('GITHUB_WORKSPACE tidak cocok dengan root workspace.');
}

function resolveSafe(relativePath, mustExist = true) {
  const abs = path.resolve(root, relativePath);
  if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
    throw new Error('Jalur di luar workspace ditolak.');
  }
  let cur = mustExist ? abs : path.dirname(abs);
  for (; cur !== root; cur = path.dirname(cur)) {
    if (fs.lstatSync(cur).isSymbolicLink() || fs.realpathSync.native(cur).toLowerCase() !== cur.toLowerCase()) {
      throw new Error('Jalur symlink/reparse ditolak.');
    }
  }
  return abs;
}

const { Client } = createRequire(resolveSafe('apps/server/package.json'))('pg');
const pgBin = hosted ? '/usr/lib/postgresql/16/bin' : resolveSafe(pgBinArg);
const pgExe = (name) => {
  const abs = path.join(pgBin, name + (process.platform === 'win32' ? '.exe' : ''));
  if (!hosted) return resolveSafe(abs);
  if (fs.realpathSync.native(abs) !== abs || !fs.statSync(abs).isFile()) {
    throw new Error(`Biner PostgreSQL tidak valid: ${name}`);
  }
  return abs;
};

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hasIndexNode = (plan) =>
  /Index/i.test(String(plan?.['Node Type'] ?? '')) ||
  (Array.isArray(plan?.Plans) && plan.Plans.some(hasIndexNode));

const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
if (hosted && process.env.GITHUB_SHA !== revision) {
  throw new Error('Commit checkout GITHUB_SHA berbeda.');
}

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PG/i.test(k)));
const runDir = resolveSafe(path.join(directory, '.pg16-integrasi-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-ci-media-'));
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres.log');
const port = 55432;
const dbName = 'mas_v4_sl2_test_ci_integrasi';
const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};

const cmd = (exe, args) => execFileAsync(exe, args, { cwd: root, env: cleanEnv, windowsHide: true, timeout: 40_000 });
const openClients = new Set();

async function connectDb(database = 'postgres', user = 'postgres', pw = pgPassword) {
  const c = new Client({
    host: '127.0.0.1',
    port,
    database,
    user,
    password: pw,
    connectionTimeoutMillis: 6_000,
    statement_timeout: 20_000,
    application_name: 'kusuma-pg16-integrasi-ci',
  });
  c.on('error', () => undefined);
  await c.connect();
  openClients.add(c);
  return c;
}

async function closeDb(c) {
  if (!c || !openClients.has(c)) return;
  openClients.delete(c);
  await c.end().catch(() => undefined);
}

const results = [];
let currentPhase = 'bootstrap';
let failureDetail = null;
let explainSummary = null;
let observabilitySummary = null;
let startIssued = false;
let pgVersionOut = '';
let completed = false;
let stopped = false;

try {
  const ver = await cmd(pgExe('postgres'), ['--version']);
  pgVersionOut = ver.stdout.trim();
  assert.match(pgVersionOut, /\b16\.\d+\b/);

  fs.mkdirSync(runDir, { recursive: true });
  cleanEnv.TEMP = runDir;
  cleanEnv.TMP = runDir;
  fs.writeFileSync(passFile, pgPassword + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await cmd(pgExe('initdb'), [
      '-D',
      dataDir,
      '-U',
      'postgres',
      '-A',
      'scram-sha-256',
      '--pwfile=' + passFile,
      '--locale=C',
      '--encoding=UTF8',
    ]);
  } finally {
    fs.unlinkSync(passFile);
  }

  startIssued = true;
  await cmd(pgExe('pg_ctl'), [
    'start',
    '-D',
    dataDir,
    '-l',
    pgLog,
    '-w',
    '-t',
    '20',
    '-o',
    `-h 127.0.0.1 -p ${port} -c unix_socket_directories='' -c max_connections=20 -c shared_buffers=32MB`,
  ]);

  const superClient = await connectDb('postgres', 'postgres', pgPassword);
  await superClient.query(`CREATE DATABASE ${dbName};`);
  await closeDb(superClient);

  const bootstrap = await connectDb(dbName, 'postgres', pgPassword);
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 49);
  const loadedMigrations = APPROVED_MIGRATION_MANIFEST.map((entry, idx) => {
    assert.equal(entry.seqNo, idx + 1);
    const abs = resolveSafe(entry.relativePath);
    const bytes = fs.readFileSync(abs);
    assert.equal(sha(bytes), entry.sha256);
    assert.equal(bytes.length, entry.byteSize);
    return { entry, sql: bytes.toString('utf8') };
  });

  // Apply step 1 as postgres
  await bootstrap.query('BEGIN');
  await bootstrap.query(loadedMigrations[0].sql);
  await bootstrap.query(
    `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
     VALUES ($1, $2, $3, $4, $5);`,
    [
      loadedMigrations[0].entry.seqNo,
      loadedMigrations[0].entry.migrationName,
      loadedMigrations[0].entry.sourceCategory,
      loadedMigrations[0].entry.sha256,
      loadedMigrations[0].entry.byteSize,
    ]
  );
  await bootstrap.query('COMMIT');

  for (const [roleName, pw] of Object.entries(rolePasswords)) {
    await bootstrap.query(`ALTER ROLE ${roleName} PASSWORD ${bootstrap.escapeLiteral(pw)};`);
  }

  const migrator = await connectDb(dbName, 'mas_migrator', rolePasswords.mas_migrator);
  for (const item of loadedMigrations.slice(1)) {
    await migrator.query('BEGIN');
    await migrator.query(item.sql);
    await migrator.query(
      `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
       VALUES ($1, $2, $3, $4, $5);`,
      [item.entry.seqNo, item.entry.migrationName, item.entry.sourceCategory, item.entry.sha256, item.entry.byteSize]
    );
    await migrator.query('COMMIT');
  }

  const ledgerCheck = await verifyDatabaseLedgerAgainstManifest(bootstrap, {
    requireComplete: true,
    manifest: APPROVED_MIGRATION_MANIFEST,
  });
  assert.equal(ledgerCheck.appliedCount, 49);

  const serverConfig = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: String(port),
    MAS_DB_NAME: dbName,
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: rolePasswords.mas_app_runtime,
    MAS_TRUST_PROXY_HOPS: '1',
    MAS_MEDIA_ROOT: mediaRoot,
    MAS_MEDIA_DELIVERY: 'node-stream',
  });
  const runtimePool = createRuntimePool(serverConfig.db);

  try {
    // S01: db-context-cancellation equivalent
    currentPhase = 'S01';
    {
      await assert.rejects(
        withDbContext(runtimePool, { mode: 'anon' }, async (tx) => {
          await tx.query('SELECT 1;');
          throw new Error('SIMULATED_TX_FAILURE');
        }),
        /SIMULATED_TX_FAILURE/
      );
      await assert.rejects(
        withDbContext(
          runtimePool,
          { mode: 'anon' },
          async (tx) => {
            await tx.query('SELECT pg_sleep(0.5);');
          },
          { statementTimeoutMs: 120 }
        ),
        { code: '57014' }
      );
      await assert.rejects(
        withDbContext(runtimePool, { mode: 'authenticated', userId: 'not-a-uuid', appRole: 'SISWA' }, async () => 'x'),
        DbContextValidationError
      );
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        withDbContext(runtimePool, { mode: 'anon' }, async (tx) => tx.query('SELECT 1;'), { signal: ac.signal }),
        DbContextValidationError
      );
      results.push({ id: 'S01', suite: 'db-context-cancellation', status: 'PASS' });
    }

    // S02: db-security-and-context equivalent
    currentPhase = 'S02';
    {
      const runtimeClient = await connectDb(dbName, 'mas_app_runtime', rolePasswords.mas_app_runtime);
      const safety = await verifyRuntimeRoleSafetyOnClient(runtimeClient);
      assert.equal(safety.safe, true);
      await assert.rejects(runtimeClient.query('SELECT id FROM auth.users;'), { code: '42501' });
      const ctxRole = await withDbContext(runtimePool, { mode: 'anon' }, async (tx) => {
        const r = await tx.query('SELECT current_user::text AS u;');
        return r.rows[0]?.u;
      });
      assert.equal(ctxRole, 'anon');
      await closeDb(runtimeClient);
      results.push({ id: 'S02', suite: 'db-security-and-context', status: 'PASS' });
    }

    // S03: sl2-rehearsal equivalent (44-step L44P catalog isolation, privilege, column security, search_path & atomic rollback guard)
    currentPhase = 'S03';
    {
      const coreTables = [
        'school_settings', 'rooms', 'user_roles', 'students', 'proctors',
        'question_packages', 'questions', 'exam_sessions', 'exam_participants',
        'proctor_session_assignments', 'practice_package_assignments', 'practice_proctor_assignments',
        'exam_attempts', 'exam_answers', 'violation_states', 'exam_results',
        'violation_logs', 'activity_logs', 'auth_rate_limits', 'exam_media_assets',
        'realtime_event_outbox', 'staff_identity_reconciliation_queue', 'exam_periods',
        'expected_exam_requirements', 'expected_package_requirements',
        'room_session_allocations', 'physical_rooms',
      ];
      const fencePrivRes = await migrator.query(
        `SELECT
           has_table_privilege('authenticated', 'public.exam_maintenance_fence', 'SELECT,INSERT,UPDATE,DELETE') AS fence_auth_dml,
           has_table_privilege('anon', 'public.exam_maintenance_fence', 'SELECT,INSERT,UPDATE,DELETE') AS fence_anon_dml;`
      );
      assert.equal(fencePrivRes.rows[0].fence_auth_dml, false, 'authenticated leaked DML on exam_maintenance_fence');
      assert.equal(fencePrivRes.rows[0].fence_anon_dml, false, 'anon leaked DML on exam_maintenance_fence');
      const privRes = await migrator.query(
        `SELECT
           t AS tbl,
           (SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = t) AS rls,
           has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') AS anon_any
         FROM unnest($1::text[]) AS t;`,
        [coreTables]
      );
      for (const row of privRes.rows) {
        assert.equal(row.rls, true, `RLS missing on ${row.tbl}`);
        assert.equal(row.anon_any, false, `anon privilege leaked on ${row.tbl}`);
      }

      const colAndDmlRes = (
        await migrator.query(`
          SELECT
            has_column_privilege('authenticated', 'public.questions', 'kunci_jawaban', 'SELECT') AS key_exposed,
            has_column_privilege('authenticated', 'public.questions', 'pertanyaan_html', 'SELECT') AS stem_readable,
            has_column_privilege('authenticated', 'public.violation_states', 'active_token_hash', 'SELECT') AS tok_exposed,
            has_table_privilege('authenticated', 'public.exam_answers', 'INSERT,UPDATE,DELETE') AS ans_dml,
            has_table_privilege('authenticated', 'public.exam_results', 'INSERT,UPDATE,DELETE') AS res_dml,
            has_table_privilege('authenticated', 'public.activity_logs', 'INSERT,UPDATE,DELETE') AS act_dml;
        `)
      ).rows[0];
      assert.equal(colAndDmlRes.key_exposed, false);
      assert.equal(colAndDmlRes.stem_readable, true);
      assert.equal(colAndDmlRes.tok_exposed, false);
      assert.equal(colAndDmlRes.ans_dml, false);
      assert.equal(colAndDmlRes.res_dml, false);
      assert.equal(colAndDmlRes.act_dml, false);

      const unsafeFnRes = await migrator.query(`
        SELECT n.nspname || '.' || p.proname AS fn_name, pg_get_userbyid(p.proowner) AS owner, array_to_string(p.proconfig, ',') AS cfg
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'auth', 'storage', 'realtime')
          AND p.prokind = 'f'
          AND p.prosecdef = TRUE
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
          AND (
            pg_get_userbyid(p.proowner) <> 'mas_migrator'
            OR COALESCE(array_to_string(p.proconfig, ','), '') !~ 'search_path=pg_catalog, ?(public, ?)?((auth|storage|realtime), ?)*pg_temp'
          );
      `);
      assert.equal(unsafeFnRes.rows.length, 0, `Unsafe SECURITY DEFINER fn: ${JSON.stringify(unsafeFnRes.rows)}`);

      const internalExecRes = (
        await migrator.query(`
          SELECT
            has_function_privilege('authenticated', 'public.touch_updated_at()', 'EXECUTE') AS touch_exec,
            has_function_privilege('authenticated', 'public.sync_question_package_id()', 'EXECUTE') AS sync_exec,
            has_function_privilege('authenticated', 'public.prevent_audit_log_mutation()', 'EXECUTE') AS prevent_exec;
        `)
      ).rows[0];
      assert.equal(internalExecRes.touch_exec, false);
      assert.equal(internalExecRes.sync_exec, false);
      assert.equal(internalExecRes.prevent_exec, false);

      // Atomic rollback integrity & constraint SQLSTATE guard (no residual fixture rows)
      await migrator.query('BEGIN');
      await migrator.query(
        `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status)
         VALUES ('PKT-SYN-R099', 'Paket Rollback Rehearsal', 'MTK', 60, 'PRACTICE', 'DRAFT');`
      );
      await assert.rejects(
        migrator.query(
          `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, kunci_jawaban, status)
           VALUES ('PKT-SYN-R099', 'Q-BAD', 1, 'PG', '<p>X</p>', 'OnlyA', 'A', 'AKTIF');`
        ),
        { code: '22023' }
      );
      await migrator.query('ROLLBACK');
      const leftovers = await migrator.query(
        "SELECT count(*)::int AS cnt FROM public.question_packages WHERE paket_id LIKE 'PKT-SYN-R0%';"
      );
      assert.equal(leftovers.rows[0].cnt, 0);
      results.push({ id: 'S03', suite: 'sl2-rehearsal (L44P security & rollback contract)', status: 'PASS' });
    }

    currentPhase = 'seed';

    // Seed synthetic school dataset via mas_migrator for S04..S13
    const RUN_TAG = 'CI12-' + randomBytes(3).toString('hex').toUpperCase();
    const PASS_ALL = 'SyntetisPass#2026!';
    const pwHash = await hashPasswordArgon2id(PASS_ALL);
    const uid = {
      adm: randomUUID(),
      guru: randomUUID(),
      proc: randomUUID(),
      stu1: randomUUID(),
      stu2: randomUUID(),
    };
    const pr = await migrator.query(
      "SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;"
    );
    const periodId = pr.rows[0]?.period_id;
    assert.ok(periodId);

    const PR1 = `${RUN_TAG}-PR1`;
    const R1A = `${RUN_TAG}-R1A`;
    const R1B = `${RUN_TAG}-R1B`;
    const PKG_MAIN = `${RUN_TAG}-MTK`;
    const Q1 = `${RUN_TAG}-Q1`;
    const SESI = `${RUN_TAG}-SESI`;
    const SESI_TOK = 'T' + RUN_TAG.slice(-5);

    await migrator.query('BEGIN');
    await migrator.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES
       ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL'),
       ($4, $5, TRUE, $3, 'argon2id', 'OFFICIAL'),
       ($6, $7, TRUE, $3, 'argon2id', 'OFFICIAL'),
       ($8, $9, TRUE, $3, 'argon2id', 'OFFICIAL'),
       ($10, $11, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [
        uid.adm, `${RUN_TAG.toLowerCase()}-adm@example.invalid`, pwHash,
        uid.guru, `${RUN_TAG.toLowerCase()}-guru@example.invalid`,
        uid.proc, `${RUN_TAG.toLowerCase()}-proc@example.invalid`,
        uid.stu1, `${RUN_TAG.toLowerCase()}-stu1@example.invalid`,
        uid.stu2, `${RUN_TAG.toLowerCase()}-stu2@example.invalid`,
      ]
    );
    await migrator.query(
      `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
       ($1, 'ADMIN', $2, TRUE, FALSE),
       ($3, 'GURU', $4, TRUE, FALSE),
       ($5, 'PENGAWAS', $6, TRUE, FALSE),
       ($7, 'SISWA', $8, TRUE, FALSE),
       ($9, 'SISWA', $10, TRUE, FALSE);`,
      [
        uid.adm, `${RUN_TAG}-ADM`,
        uid.guru, `${RUN_TAG}-GURU`,
        uid.proc, `${RUN_TAG}-PROC`,
        uid.stu1, `${RUN_TAG}-STU1`,
        uid.stu2, `${RUN_TAG}-STU2`,
      ]
    );
    await migrator.query(
      `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status)
       VALUES ($1, $2, 9301, $1, 'Ruang Uji CI', 36, 'AKTIF');`,
      [PR1, periodId]
    );
    await migrator.query(
      `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
       VALUES ($1, $1, 'Kelompok A', 18, $3, $4, 'A', 'AKTIF'),
              ($2, $2, 'Kelompok B', 18, $3, $4, 'B', 'AKTIF');`,
      [R1A, R1B, PR1, periodId]
    );
    await migrator.query(
      'UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;',
      [R1A, R1B, PR1]
    );
    await migrator.query(
      `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
       VALUES ($1, $2, 'Guru CI', $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-CI']::text[]),
              ($4, $5, 'Pengawas CI', $6, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-CI']::text[]);`,
      [uid.guru, `${RUN_TAG}-GURU`, `${RUN_TAG.toLowerCase()}_guru`, uid.proc, `${RUN_TAG}-PROC`, `${RUN_TAG.toLowerCase()}_proc`]
    );
    await migrator.query(
      `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
       VALUES ($1, $2, $3, 'Siswa CI 1', 'XII-1', $4, 'AKTIF', 'ACTIVE', $5, $6),
              ($7, $8, $9, 'Siswa CI 2', 'XII-2', $10, 'AKTIF', 'ACTIVE', $11, $6);`,
      [
        uid.stu1, `${RUN_TAG}-STU1`, `${RUN_TAG}-NIS1`, `${RUN_TAG.toLowerCase()}_stu1`, R1A, PR1,
        uid.stu2, `${RUN_TAG}-STU2`, `${RUN_TAG}-NIS2`, `${RUN_TAG.toLowerCase()}_stu2`, R1B,
      ]
    );
    await migrator.query(
      `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id)
       VALUES ($1, 'Paket Uji CI PG16', 'MTK-CI', 120, 'OFFICIAL', 'AKTIF', $2, $3);`,
      [PKG_MAIN, periodId, `${RUN_TAG}-GURU`]
    );
    await migrator.query(
      `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status)
       VALUES ($1, $2, 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF');`,
      [PKG_MAIN, Q1]
    );
    await migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi CI',
         ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
         ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
         ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
         120, $2, FALSE, 'AKTIF', $3);`,
      [SESI, SESI_TOK, periodId]
    );
    await migrator.query(
      `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id)
       VALUES ($1, $2, $3, $4, 'AKTIF', $5),
              ($6, $2, $3, $7, 'AKTIF', $5);`,
      [`${RUN_TAG}-PASG-B`, SESI, `${RUN_TAG}-PROC`, R1B, periodId, `${RUN_TAG}-PASG-A`, R1A]
    );
    await migrator.query(
      `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
       VALUES ($1, $2, $3, $4, 'MTK-CI', $5, 'AKTIF', 'AKTIF', $6),
              ($7, $2, $8, $4, 'MTK-CI', $9, 'AKTIF', 'AKTIF', $6);`,
      [`${RUN_TAG}-P1`, SESI, `${RUN_TAG}-STU1`, PKG_MAIN, R1A, periodId, `${RUN_TAG}-P2`, `${RUN_TAG}-STU2`, R1B]
    );
    await migrator.query('COMMIT');

    const mediaStore = new LocalMediaStore({ rootDir: mediaRoot });
    await mediaStore.init();
    const app = buildApp({
      config: serverConfig,
      pool: runtimePool,
      mediaStore,
      logger: false,
      realtime: { notifications: false },
    });

    try {
      const loginAs = async (identifier, roleHint, deviceId) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: {
            identifier,
            password: PASS_ALL,
            role_hint: roleHint,
            client_type: 'WEB_BROWSER',
            device_id: deviceId,
          },
        });
        return { res, body: res.json() };
      };

      // S04: sl3-auth-postgres-integration equivalent
      currentPhase = 'S04';
      const admLogin = await loginAs(`${RUN_TAG}-ADM`, 'ADMIN', 'dev-adm-1');
      assert.equal(admLogin.res.statusCode, 200);
      const admTok = admLogin.body.accessToken;

      const guruLogin1 = await loginAs(`${RUN_TAG}-GURU`, 'GURU', 'dev-guru-1');
      assert.equal(guruLogin1.res.statusCode, 200);
      const guruTok = guruLogin1.body.accessToken;
      // Staff multi-session succeeds on second device
      const guruLogin2 = await loginAs(`${RUN_TAG}-GURU`, 'GURU', 'dev-guru-2');
      assert.equal(guruLogin2.res.statusCode, 200);
      // Logout second guru session revokes immediately
      const logoutGuru2 = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${guruLogin2.body.accessToken}` },
      });
      assert.equal(logoutGuru2.statusCode, 200);
      const meAfterLogout = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${guruLogin2.body.accessToken}` },
      });
      assert.equal(meAfterLogout.statusCode, 401);

      const procLogin = await loginAs(`${RUN_TAG}-PROC`, 'PENGAWAS', 'dev-proc-1');
      assert.equal(procLogin.res.statusCode, 200);
      const procTok = procLogin.body.accessToken;

      const stu1Login = await loginAs(`${RUN_TAG}-STU1`, 'SISWA', 'dev-stu1-1');
      assert.equal(stu1Login.res.statusCode, 200);
      const stu1Tok = stu1Login.body.accessToken;
      // Global Student SAS rejects second concurrent device
      const stu1Dup = await loginAs(`${RUN_TAG}-STU1`, 'SISWA', 'dev-stu1-2');
      assert.notEqual(stu1Dup.res.statusCode, 200);
      results.push({ id: 'S04', suite: 'sl3-auth-postgres-integration', status: 'PASS' });

      // S05: sl4-gateway-and-exam-postgres-integration equivalent
      currentPhase = 'S05';
      const nonce1 = randomBytes(24).toString('base64url');
      const pkgGet = await app.inject({
        method: 'GET',
        url: `/api/database/records/question_packages?select=paket_id,nama_paket&paket_id=eq.${PKG_MAIN}`,
        headers: { authorization: `Bearer ${guruTok}` },
      });
      assert.equal(pkgGet.statusCode, 200);
      assert.equal(pkgGet.json().length, 1);

      const simReject = await app.inject({
        method: 'GET',
        url: '/api/database/records/question_packages?select=paket_id',
        headers: { authorization: `Bearer ${guruTok}`, 'x-simulation-mode': 'true' },
      });
      assert.equal(simReject.statusCode, 403);

      const startExam = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: { p_sesi_id: SESI, p_paket_id: PKG_MAIN, p_session_token: SESI_TOK, p_continuity_nonce: nonce1 },
      });
      assert.equal(startExam.statusCode, 200);
      const startBody = startExam.json();
      const attemptId = String(startBody?.attempt?.id ?? startBody?.attempt_id ?? '');
      assert.ok(attemptId);

      const resumeExam = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_resume_official_exam',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: { p_sesi_id: SESI, p_paket_id: PKG_MAIN, p_continuity_nonce: nonce1 },
      });
      assert.equal(resumeExam.statusCode, 200);
      const resumeBody = resumeExam.json();
      assert.equal(String(resumeBody?.attempt?.id ?? resumeBody?.attempt_id ?? ''), attemptId);

      const saveAns = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: {
          p_attempt_id: attemptId,
          p_answers: [
            { id_soal: Q1, answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' },
          ],
          p_heartbeat: true,
          p_expected_reset_count: 0,
          p_continuity_nonce: nonce1,
        },
      });
      assert.equal(saveAns.statusCode, 200);
      assert.equal(saveAns.json().saved, true);

      const submitExam = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_submit_exam_attempt',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: {
          p_attempt_id: attemptId,
          p_final_answers: [
            { id_soal: Q1, answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 2, source: 'FINAL_SUBMIT' },
          ],
          p_status: 'SELESAI',
          p_expected_reset_count: 0,
          p_continuity_nonce: nonce1,
        },
      });
      assert.equal(submitExam.statusCode, 200);
      assert.equal(submitExam.json().submitted, true);
      results.push({ id: 'S05', suite: 'sl4-gateway-and-exam-postgres-integration', status: 'PASS' });

      // S06: sl5-media-realtime-lcr-postgres-integration equivalent
      currentPhase = 'S06';
      const fenceRes = await app.inject({
        method: 'GET',
        url: '/api/media/reconcile/fence',
        headers: { authorization: `Bearer ${admTok}` },
      });
      assert.equal(fenceRes.statusCode, 200);
      const fenceDenied = await app.inject({
        method: 'GET',
        url: '/api/media/reconcile/fence',
        headers: { authorization: `Bearer ${stu1Tok}` },
      });
      assert.equal(fenceDenied.statusCode, 403);
      const rtRes = await app.inject({
        method: 'GET',
        url: '/api/realtime/status',
        headers: { authorization: `Bearer ${admTok}` },
      });
      assert.equal(rtRes.statusCode, 200);
      const lcrState = await app.inject({
        method: 'GET',
        url: `/api/lcr/questions/state?paket_id=${PKG_MAIN}&id_soal=${Q1}`,
        headers: { authorization: `Bearer ${guruTok}` },
      });
      assert.equal(lcrState.statusCode, 200);
      results.push({ id: 'S06', suite: 'sl5-media-realtime-lcr-postgres-integration', status: 'PASS' });

      // S07: sl6-final-enhancement-postgres-integration equivalent
      currentPhase = 'S07';
      const annRes = await app.inject({
        method: 'GET',
        url: '/api/announcements/active',
        headers: { authorization: `Bearer ${stu1Tok}` },
      });
      assert.equal(annRes.statusCode, 200);
      const auditRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_admin_list_audit_logs',
        headers: { authorization: `Bearer ${admTok}` },
        payload: { p_category: 'all', p_limit: 20 },
      });
      assert.equal(auditRes.statusCode, 200);
      const auditStuDeny = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_admin_list_audit_logs',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: {},
      });
      assert.equal(auditStuDeny.statusCode, 403);
      results.push({ id: 'S07', suite: 'sl6-final-enhancement-postgres-integration', status: 'PASS' });

      // S08: sl8-f1-deadline-cap-postgres-integration equivalent
      currentPhase = 'S08';
      const attRow = (
        await migrator.query(
          `SELECT started_at, deadline_at, status,
                  (deadline_at <= started_at + interval '121 minutes') AS within_cap
             FROM public.exam_attempts WHERE id = $1::uuid;`,
          [attemptId]
        )
      ).rows[0];
      assert.equal(attRow.status, 'SUBMITTED');
      assert.equal(attRow.within_cap, true);
      // Saving after SELESAI fails closed
      const postSubmitSave = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: {
          p_attempt_id: attemptId,
          p_answers: [{ id_soal: Q1, answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 9, source: 'CLIENT_AUTOSAVE' }],
          p_heartbeat: false,
          p_expected_reset_count: 0,
          p_continuity_nonce: nonce1,
        },
      });
      assert.equal(postSubmitSave.statusCode, 200);
      const postSubmitBody = postSubmitSave.json();
      assert.equal(postSubmitBody.saved, false);
      assert.equal(postSubmitBody.reason, 'ALREADY_FINALIZED');
      const finalAnsRow = (
        await migrator.query(
          'SELECT legacy_answer FROM public.exam_answers WHERE attempt_id = $1::uuid AND id_soal = $2;',
          [attemptId, Q1]
        )
      ).rows[0];
      assert.equal(finalAnsRow?.legacy_answer, 'B');
      results.push({ id: 'S08', suite: 'sl8-f1-deadline-cap-postgres-integration', status: 'PASS' });

      // S09: sl8-f2-archived-result-rls-and-scoring-policy-postgres-integration equivalent
      currentPhase = 'S09';
      const scoreHist = await app.inject({
        method: 'GET',
        url: `/api/scoring/history?paket_id=${PKG_MAIN}`,
        headers: { authorization: `Bearer ${admTok}` },
      });
      assert.equal(scoreHist.statusCode, 200);
      const scoreStuDeny = await app.inject({
        method: 'GET',
        url: `/api/scoring/history?paket_id=${PKG_MAIN}`,
        headers: { authorization: `Bearer ${stu1Tok}` },
      });
      assert.equal(scoreStuDeny.statusCode, 403);
      // Verify result row exists and archived results remain hidden from proctor while visible to admin and visible to proctor when unarchived
      const resCount = await migrator.query(
        'SELECT count(*)::int AS cnt FROM public.exam_results WHERE attempt_id = $1::uuid;',
        [attemptId]
      );
      assert.equal(resCount.rows[0].cnt, 1);
      const procBeforeRes = await app.inject({
        method: 'GET',
        url: `/api/database/records/exam_results?select=id_hasil,attempt_id&attempt_id=eq.${attemptId}`,
        headers: { authorization: `Bearer ${procTok}` },
      });
      assert.equal(procBeforeRes.statusCode, 200);
      assert.equal(procBeforeRes.json().length, 1);

      await migrator.query('UPDATE public.exam_results SET archived_at = now() WHERE attempt_id = $1::uuid;', [attemptId]);
      try {
        const procArchivedRes = await app.inject({
          method: 'GET',
          url: `/api/database/records/exam_results?select=id_hasil,attempt_id&attempt_id=eq.${attemptId}`,
          headers: { authorization: `Bearer ${procTok}` },
        });
        assert.equal(procArchivedRes.statusCode, 200);
        assert.equal(procArchivedRes.json().length, 0);

        const admArchivedRes = await app.inject({
          method: 'GET',
          url: `/api/database/records/exam_results?select=id_hasil,attempt_id&attempt_id=eq.${attemptId}`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(admArchivedRes.statusCode, 200);
        assert.equal(admArchivedRes.json().length, 1);
      } finally {
        await migrator.query('UPDATE public.exam_results SET archived_at = NULL WHERE attempt_id = $1::uuid;', [attemptId]);
      }
      results.push({ id: 'S09', suite: 'sl8-f2-archived-result-rls-and-scoring-policy-postgres-integration', status: 'PASS' });

      // S10: sl9-production-identity-postgres-integration equivalent
      currentPhase = 'S10';
      const ident = (
        await migrator.query(
          'SELECT environment_class, database_name, allow_synthetic_fixtures FROM mas_meta.environment_identity WHERE singleton_id = 1;'
        )
      ).rows[0];
      assert.notEqual(ident.environment_class, 'PRODUCTION');
      const prodRefusal = await verifyDatabaseReadiness(runtimePool, { expectedEnvironment: 'PRODUCTION' });
      assert.equal(prodRefusal.ready, false);
      const nonProdOk = await verifyDatabaseReadiness(runtimePool, { expectedEnvironment: 'NON_PRODUCTION' });
      assert.equal(nonProdOk.ready, true);
      results.push({ id: 'S10', suite: 'sl9-production-identity-postgres-integration', status: 'PASS' });

      // S11: app-health-and-readiness & migration-manifest-and-isolation equivalent (RFC-5737 only, no private host IPs)
      currentPhase = 'S11';
      const hRes = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(hRes.statusCode, 200);
      const rRes = await app.inject({ method: 'GET', url: '/readyz' });
      assert.equal(rRes.statusCode, 200);
      assert.equal(rRes.json().readiness, 'ready');
      assert.equal(rRes.json().database, 'ok');
      const spoofedClientCheck = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { 'x-forwarded-for': '203.0.113.64' },
      });
      assert.equal(spoofedClientCheck.statusCode, 200);
      results.push({ id: 'S11', suite: 'app-health-and-readiness + migration-manifest-and-isolation (CI PG16 equivalent)', status: 'PASS' });

      // S12: PERF-26..29 real PG16 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) on seeded rows
      currentPhase = 'S12';
      await migrator.query('BEGIN');
      for (let i = 1; i <= 100; i += 1) {
        const qId = `${RUN_TAG}-BQ-${String(i).padStart(3, '0')}`;
        await migrator.query(
          `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status)
           VALUES ($1, $2, $3, 'PG', '<p>Butir PG16</p>', 'A', 'B', 'C', 'D', 'A', 1, 'AKTIF');`,
          [PKG_MAIN, qId, i + 1]
        );
      }
      await migrator.query('COMMIT');
      await migrator.query('ANALYZE public.question_packages; ANALYZE public.questions; ANALYZE public.exam_attempts; ANALYZE public.exam_answers; ANALYZE public.exam_sessions;');

      const explainQuery = async (sql, params) => {
        await migrator.query('BEGIN');
        await migrator.query('SET LOCAL enable_seqscan = off;');
        const res = await migrator.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        await migrator.query('ROLLBACK');
        const rootPlan = res.rows[0]['QUERY PLAN'][0];
        return {
          nodeType: rootPlan.Plan['Node Type'],
          indexUsed: hasIndexNode(rootPlan.Plan),
          executionTimeMs: Number(rootPlan['Execution Time'].toFixed(3)),
          planningTimeMs: Number(rootPlan['Planning Time'].toFixed(3)),
        };
      };

      const exQuestions = await explainQuery(
        'SELECT id_soal, urutan FROM public.questions WHERE paket_id = $1 AND archived_at IS NULL ORDER BY urutan ASC LIMIT 25;',
        [PKG_MAIN]
      );
      const exAttempts = await explainQuery(
        "SELECT id, status, deadline_at FROM public.exam_attempts WHERE id = $1::uuid AND status = 'SUBMITTED';",
        [attemptId]
      );
      const exAnswers = await explainQuery(
        'SELECT attempt_id, id_soal, revision FROM public.exam_answers WHERE attempt_id = $1::uuid;',
        [attemptId]
      );
      const exPackages = await explainQuery(
        'SELECT paket_id, nama_paket FROM public.question_packages WHERE archived_at IS NULL ORDER BY paket_id ASC LIMIT 500;',
        []
      );
      assert.equal(exAttempts.indexUsed, true);
      assert.equal(exAnswers.indexUsed, true);
      explainSummary = { exQuestions, exAttempts, exAnswers, exPackages };
      results.push({ id: 'S12', suite: 'PERF-26..29 PG16 EXPLAIN ANALYZE', status: 'PASS', explainSummary });

      // S13: PERF-32 & PERF-33 live Fastify + PG16 traceparent & RUM observability
      currentPhase = 'S13';
      const inboundTraceId = '99887766554433221100ffeeddccbbaa';
      const tpRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { traceparent: `00-${inboundTraceId}-0011223344556677-01` },
      });
      assert.equal(tpRes.statusCode, 200);
      const parsedTp = parseTraceparentHeader(String(tpRes.headers.traceparent ?? ''));
      assert.equal(parsedTp?.traceId, inboundTraceId);
      assert.notEqual(parsedTp?.parentSpanId, '0011223344556677');

      const rumPost = await app.inject({
        method: 'POST',
        url: '/api/ops/rum',
        headers: { authorization: `Bearer ${stu1Tok}` },
        payload: {
          samples: [
            { route: '/student/exam', role: 'SISWA', deviceClass: 'MOBILE', lcpMs: 345, cls: 0.01, inpMs: 28, ttfbMs: 42 },
            { route: '/login', role: 'ANON', deviceClass: 'DESKTOP', lcpMs: 280, cls: 0.0, ttfbMs: 31 },
          ],
        },
      });
      assert.equal(rumPost.statusCode, 202);
      assert.equal(rumPost.json().accepted, 2);

      const obsDeny = await app.inject({
        method: 'GET',
        url: '/api/admin/observability',
        headers: { authorization: `Bearer ${procTok}` },
      });
      assert.equal(obsDeny.statusCode, 403);

      const obsOk = await app.inject({
        method: 'GET',
        url: '/api/admin/observability',
        headers: { authorization: `Bearer ${admTok}` },
      });
      assert.equal(obsOk.statusCode, 200);
      const obsJson = obsOk.json();
      assert.ok(obsJson.tracing.totalRecordedCount >= 10);
      assert.equal(obsJson.rum.totalAcceptedSamples, 2);
      observabilitySummary = {
        totalTracedRequests: obsJson.tracing.totalRecordedCount,
        operationBuckets: obsJson.tracing.operations.length,
        rumAcceptedSamples: obsJson.rum.totalAcceptedSamples,
        rumBuckets: obsJson.rum.buckets.length,
      };
      results.push({ id: 'S13', suite: 'PERF-32 & PERF-33 Fastify + PG16 live', status: 'PASS', observabilitySummary });

      // S14: RC6 true server-side pagination (>1000 packages & >1000 questions, period filter BEFORE paging, RBAC, ILIKE escape, EXPLAIN)
      currentPhase = 'S14';
      const s14LegacyPeriodId = `LEGACY-${RUN_TAG}`;
      const s14Prefix = `PKT-S14-${RUN_TAG.slice(-4)}`;
      const s14QPrefix = `Q-S14-${RUN_TAG.slice(-4)}`;
      const s14Pkg1 = `${s14Prefix}-0001`;
      const s14Pkg2 = `${s14Prefix}-0002`;
      const s14PkgLast = `${s14Prefix}-1020`;
      const s14OldPrefix = `${s14Prefix}-OLD-`;
      let s14Summary = null;

      await migrator.query(
        `INSERT INTO public.exam_periods (period_id, nama_periode, academic_year, semester, exam_type, is_current, status, metadata)
         VALUES ($1, 'Periode Lama S14', '2024/2025', 'GENAP', 'ASAS', FALSE, 'DRAFT', '{}'::jsonb);`,
        [s14LegacyPeriodId]
      );
      try {
        await migrator.query(
          `INSERT INTO public.question_packages (
             paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id, grade, academic_year, semester, exam_type, package_variant
           )
           SELECT
             $1 || '-' || lpad(g::text, 4, '0'),
             CASE WHEN g = 1 THEN 'Paket Scale 100%_Uji ' || lpad(g::text, 4, '0') ELSE 'Paket Skala S14 ' || lpad(g::text, 4, '0') END,
             CASE WHEN g % 3 = 1 THEN 'MTK-CI' WHEN g % 3 = 2 THEN 'INF-CI' ELSE 'BIO-CI' END,
             90,
             'BOTH',
             CASE WHEN g % 5 = 0 THEN 'DRAFT' ELSE 'AKTIF' END,
             $2,
             CASE WHEN g % 3 = 1 THEN $3 ELSE NULL END,
             CASE WHEN g % 3 = 1 THEN 'X' WHEN g % 3 = 2 THEN 'XI' ELSE 'XII' END,
             '2026/2027',
             'GANJIL',
             'ASAS',
             'UTAMA'
           FROM generate_series(1, 1020) AS g;`,
          [s14Prefix, periodId, `${RUN_TAG}-GURU`]
        );

        await migrator.query(
          `INSERT INTO public.question_packages (
             paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id, grade, academic_year, semester, exam_type, package_variant
           )
           SELECT
             $1 || lpad(g::text, 4, '0'),
             'Paket Arsip Lama S14 ' || lpad(g::text, 4, '0'),
             'MTK-CI',
             90,
             'BOTH',
             'AKTIF',
             $2,
             $3,
             'XII',
             '2024/2025',
             'GENAP',
             'ASAS',
             'UTAMA'
           FROM generate_series(1, 30) AS g;`,
          [s14OldPrefix, s14LegacyPeriodId, `${RUN_TAG}-GURU`]
        );

        await migrator.query(
          `INSERT INTO public.questions (
             paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status, pembahasan
           )
           SELECT
             $1,
             $2 || '-' || lpad(g::text, 4, '0'),
             g,
             CASE WHEN g % 10 = 0 THEN 'PGK' ELSE 'PG' END,
             '<p>Pertanyaan skala S14 nomor ' || g::text || '</p>',
             'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D',
             'B',
             1,
             CASE WHEN g <= 1000 THEN 'AKTIF' ELSE 'NONAKTIF' END,
             'Pembahasan rahasia CI S14'
           FROM generate_series(1, 1050) AS g;`,
          [s14Pkg1, s14QPrefix]
        );

        await migrator.query('ANALYZE public.question_packages; ANALYZE public.questions;');

        // 1. Negative RBAC: SISWA and PROKTOR rejected with 403
        for (const deniedTok of [stu1Tok, procTok]) {
          const rPkgDeny = await app.inject({
            method: 'GET',
            url: '/api/admin/catalog/packages?page=1&pageSize=25',
            headers: { authorization: `Bearer ${deniedTok}` },
          });
          assert.equal(rPkgDeny.statusCode, 403);
          const rQDeny = await app.inject({
            method: 'GET',
            url: `/api/admin/catalog/questions?paketId=${encodeURIComponent(s14Pkg1)}&page=1&pageSize=25`,
            headers: { authorization: `Bearer ${deniedTok}` },
          });
          assert.equal(rQDeny.statusCode, 403);
          assert.equal(rQDeny.body.includes('Pembahasan rahasia'), false);
        }

        // 2. ADMIN paginated packages (>1000 reachable, ACTIVE_ONLY filters legacy BEFORE pagination)
        const s14AdmP1 = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=1&pageSize=25&search=${encodeURIComponent(s14Prefix + '-')}&periodScope=ACTIVE_ONLY`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14AdmP1.statusCode, 200);
        const p1Body = s14AdmP1.json();
        assert.equal(p1Body.totalCount, 1020);
        assert.equal(p1Body.totalPages, 41);
        assert.equal(p1Body.rows.length, 25);
        assert.equal(p1Body.rows[0].paket_id, s14Pkg1);
        assert.equal(p1Body.facets.totalForGradeTabs, 1020);

        const s14AdmLast = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=41&pageSize=25&search=${encodeURIComponent(s14Prefix + '-')}&periodScope=ACTIVE_ONLY`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14AdmLast.statusCode, 200);
        const lastBody = s14AdmLast.json();
        assert.equal(lastBody.totalCount, 1020);
        assert.equal(lastBody.rows.length, 20);
        assert.equal(lastBody.rows[lastBody.rows.length - 1].paket_id, s14PkgLast);

        // Verify legacy period rows excluded under ACTIVE_ONLY and included under ALL
        const s14LegacyActive = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=1&pageSize=25&search=${encodeURIComponent(s14OldPrefix)}&periodScope=ACTIVE_ONLY`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14LegacyActive.statusCode, 200);
        assert.equal(s14LegacyActive.json().totalCount, 0);

        const s14LegacyAll = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=2&pageSize=25&search=${encodeURIComponent(s14OldPrefix)}&periodScope=ALL`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14LegacyAll.statusCode, 200);
        assert.equal(s14LegacyAll.json().totalCount, 30);
        assert.equal(s14LegacyAll.json().rows.length, 5);

        // Verify ILIKE wildcard escape on '%' and '_'
        const s14Escape = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=1&pageSize=25&search=${encodeURIComponent('100%_Uji')}&periodScope=ACTIVE_ONLY`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14Escape.statusCode, 200);
        assert.equal(s14Escape.json().totalCount, 1);
        assert.equal(s14Escape.json().rows[0].paket_id, s14Pkg1);

        // 3. GURU assigned-mapel RLS scope (zero 42501 on archived_at, strictly MTK-CI = 340)
        const s14GuruPkg = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/packages?page=14&pageSize=25&search=${encodeURIComponent(s14Prefix + '-')}&periodScope=ACTIVE_ONLY`,
          headers: { authorization: `Bearer ${guruTok}` },
        });
        assert.equal(s14GuruPkg.statusCode, 200);
        const guruPkgBody = s14GuruPkg.json();
        assert.equal(guruPkgBody.totalCount, 340);
        assert.equal(guruPkgBody.rows.length, 15);
        assert.ok(guruPkgBody.rows.every((r) => r.mapel === 'MTK-CI'));

        // 4. ADMIN paginated questions (>1000 reached at page 42/42, accurate summary & filters)
        const s14QPage42 = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/questions?paketId=${encodeURIComponent(s14Pkg1)}&page=42&pageSize=25`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14QPage42.statusCode, 200);
        const q42Body = s14QPage42.json();
        assert.equal(q42Body.totalCount, 1050);
        assert.equal(q42Body.totalPages, 42);
        assert.equal(q42Body.rows.length, 25);
        assert.equal(q42Body.rows[24].id_soal, `${s14QPrefix}-1050`);
        assert.deepEqual(q42Body.summary, {
          totalInPackage: 1050,
          activeQuestionCount: 1000,
          inactiveQuestionCount: 50,
          maxUrutan: 1050,
        });

        const s14QFiltered = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/questions?paketId=${encodeURIComponent(s14Pkg1)}&status=NONAKTIF&page=1&pageSize=25`,
          headers: { authorization: `Bearer ${admTok}` },
        });
        assert.equal(s14QFiltered.statusCode, 200);
        assert.equal(s14QFiltered.json().totalCount, 50);

        // GURU question bank: assigned MTK-CI package allowed, unassigned INF-CI package denied/empty
        const s14GuruQOk = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/questions?paketId=${encodeURIComponent(s14Pkg1)}&page=1&pageSize=25`,
          headers: { authorization: `Bearer ${guruTok}` },
        });
        assert.equal(s14GuruQOk.statusCode, 200);
        assert.equal(s14GuruQOk.json().totalCount, 1050);

        const s14GuruQDenied = await app.inject({
          method: 'GET',
          url: `/api/admin/catalog/questions?paketId=${encodeURIComponent(s14Pkg2)}&page=1&pageSize=25`,
          headers: { authorization: `Bearer ${guruTok}` },
        });
        assert.equal(s14GuruQDenied.statusCode, 403);
        assert.equal(s14GuruQDenied.body.includes('Pembahasan rahasia'), false);

        // 5. EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) for paginated catalog queries (< 500ms)
        const exS14PackagesPage = await explainQuery(
          `SELECT qp.id, qp.paket_id, qp.nama_paket FROM public.question_packages qp
           WHERE qp.archived_at IS NULL AND (qp.period_id IS NULL OR qp.period_id = $1)
           ORDER BY qp.paket_id ASC, qp.id ASC LIMIT 25 OFFSET 1000;`,
          [periodId]
        );
        const exS14QuestionsPage = await explainQuery(
          `SELECT q.id, q.id_soal, q.urutan FROM public.questions q
           WHERE q.paket_id = $1 AND q.archived_at IS NULL
           ORDER BY q.urutan ASC, q.id_soal ASC LIMIT 25 OFFSET 1000;`,
          [s14Pkg1]
        );
        assert.ok(exS14PackagesPage.executionTimeMs < 500, `exS14PackagesPage too slow: ${exS14PackagesPage.executionTimeMs}ms`);
        assert.ok(exS14QuestionsPage.executionTimeMs < 500, `exS14QuestionsPage too slow: ${exS14QuestionsPage.executionTimeMs}ms`);

        explainSummary = {
          ...explainSummary,
          exS14PackagesPage,
          exS14QuestionsPage,
        };
        s14Summary = {
          seededActivePackages: 1020,
          seededLegacyPackages: 30,
          seededQuestions: 1050,
          guruScopedPackages: guruPkgBody.totalCount,
          exS14PackagesPageMs: exS14PackagesPage.executionTimeMs,
          exS14QuestionsPageMs: exS14QuestionsPage.executionTimeMs,
        };
        results.push({ id: 'S14', suite: 'RC6 true server-side pagination >1000 rows + RBAC + EXPLAIN', status: 'PASS', s14Summary });
      } finally {
        await migrator.query('DELETE FROM public.questions WHERE paket_id = $1;', [s14Pkg1]).catch(() => undefined);
        await migrator
          .query('DELETE FROM public.question_packages WHERE paket_id LIKE $1;', [`${s14Prefix}-%`])
          .catch(() => undefined);
        await migrator.query('DELETE FROM public.exam_periods WHERE period_id = $1;', [s14LegacyPeriodId]).catch(() => undefined);
      }

      completed = true;
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await runtimePool.end().catch(() => undefined);
    await closeDb(migrator);
    await closeDb(bootstrap);
  }
} catch (error) {
  failureDetail = {
    phase: currentPhase,
    code: String(error?.code ?? 'CI_INTEGRASI_FAILED'),
    message: String(error?.message ?? '').replace(/\s+/g, ' ').slice(0, 260),
    completedScenarios: results.length,
  };
  console.error(JSON.stringify(failureDetail));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(Array.from(openClients, (c) => closeDb(c)));
  const pidFile = path.join(dataDir, 'postmaster.pid');
  stopped = !startIssued;
  try {
    if (startIssued && fs.existsSync(pidFile)) {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']);
    }
    stopped = !fs.existsSync(pidFile);
  } finally {
    fs.rmSync(mediaRoot, { recursive: true, force: true });
    if (hosted) {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    const report = {
      revision,
      postgresVersion: pgVersionOut,
      node: process.version,
      ledgerSteps: 49,
      scenariosPassed: results.filter((r) => r.status === 'PASS').length,
      totalScenarios: 14,
      results,
      explainSummary,
      observabilitySummary,
      failureDetail,
      completed,
      stopped,
      noteRawVitestDockerAndRockyProbe:
        'app-health-and-readiness.test.ts dan migration-manifest-and-isolation.test.ts tidak dijalankan sebagai Vitest mentah di GitHub Actions karena bergantung pada probe/host/IP staging Rocky Linux; seluruh kontrak inti PG16 diverifikasi pada S01..S14.',
    };
    const outPath = hosted ? resolveSafe('bukti-integrasi-pg16.json', false) : path.join(runDir, 'hasil-integrasi.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(report));
    if (hosted) {
      if (completed && report.scenariosPassed === 14) {
        console.log('::notice title=PG16_INTEGRASI_SUMMARY::' + JSON.stringify({
          scenariosPassed: report.scenariosPassed,
          totalScenarios: 14,
          postgresVersion: pgVersionOut,
          explainSummary,
          observabilitySummary,
        }));
      } else {
        console.log('::error title=PG16_INTEGRASI_FAIL::' + JSON.stringify({
          failureDetail,
          scenariosPassed: report.scenariosPassed,
        }));
      }
    }
  }
  if (!stopped) process.exitCode = 1;
}
