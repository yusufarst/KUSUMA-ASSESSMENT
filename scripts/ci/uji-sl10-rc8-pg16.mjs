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
  APPROVED_MIGRATION_MANIFEST,
  PRODUCTION_MIGRATION_MANIFEST,
  computeLedgerPrefixDigest,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/dist/db/migrationManifest.js';
import { createRuntimePool } from '../../apps/server/dist/db/pool.js';
import { LocalMediaStore } from '../../apps/server/dist/media/localStore.js';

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
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
if (hosted && process.env.GITHUB_SHA !== revision) {
  throw new Error('Commit checkout GITHUB_SHA berbeda.');
}

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PG/i.test(k)));
const runDir = resolveSafe(path.join(directory, '.pg16-sl10-rc8-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster-staging');
const dataDirProd = path.join(runDir, 'cluster-prod');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-rc8-media-'));
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres-staging.log');
const pgLogProd = path.join(runDir, 'postgres-prod.log');
const port = 55432;
const portProd = 55436;
const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};

const cmd = (exe, args) => execFileAsync(exe, args, { cwd: root, env: cleanEnv, windowsHide: true, timeout: 45_000 });
const openClients = new Set();

async function connectDb(targetPort, database = 'postgres', user = 'postgres', pw = pgPassword) {
  const c = new Client({
    host: '127.0.0.1',
    port: targetPort,
    database,
    user,
    password: pw,
    connectionTimeoutMillis: 6_000,
    statement_timeout: 25_000,
    application_name: 'kusuma-sl10-rc8-pg16',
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

function loadManifestFiles(manifest, limit = manifest.length) {
  return manifest.slice(0, limit).map((entry, idx) => {
    assert.equal(entry.seqNo, idx + 1);
    const abs = resolveSafe(entry.relativePath);
    const bytes = fs.readFileSync(abs);
    assert.equal(sha(bytes), entry.sha256, `SHA mismatch for ${entry.migrationName}`);
    assert.equal(bytes.length, entry.byteSize, `Byte size mismatch for ${entry.migrationName}`);
    return { entry, sql: bytes.toString('utf8') };
  });
}

async function applyMigrationStep(client, item) {
  await client.query('BEGIN');
  try {
    await client.query(item.sql);
    await client.query(
      `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
       VALUES ($1, $2, $3, $4, $5);`,
      [item.entry.seqNo, item.entry.migrationName, item.entry.sourceCategory, item.entry.sha256, item.entry.byteSize]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    err.migrationStep = item.entry.seqNo;
    throw err;
  }
}

async function bootstrapDatabase(targetPort, dbName, manifest, limit = manifest.length) {
  const su = await connectDb(targetPort, 'postgres', 'postgres', pgPassword);
  try {
    await su.query(`CREATE DATABASE ${dbName};`);
  } finally {
    await closeDb(su);
  }
  const items = loadManifestFiles(manifest, limit);
  const boot = await connectDb(targetPort, dbName, 'postgres', pgPassword);
  await applyMigrationStep(boot, items[0]);
  for (const [roleName, pw] of Object.entries(rolePasswords)) {
    await boot.query(`ALTER ROLE ${roleName} PASSWORD ${boot.escapeLiteral(pw)};`);
  }
  const migrator = await connectDb(targetPort, dbName, 'mas_migrator', rolePasswords.mas_migrator);
  for (const item of items.slice(1)) {
    await applyMigrationStep(migrator, item);
  }
  await verifyDatabaseLedgerAgainstManifest(boot, {
    requireComplete: limit === manifest.length,
    manifest: manifest.slice(0, limit),
  });
  return { boot, migrator, items };
}

function assertNoKeyLeak(obj, contextLabel) {
  const s = JSON.stringify(obj);
  assert.equal(/kunci_jawaban/i.test(s) && !/"excluded_restricted_fields"/.test(s), false, `${contextLabel} leaked kunci_jawaban`);
  assert.equal(/"pembahasan"\s*:\s*"[^"]/.test(s), false, `${contextLabel} leaked non-null pembahasan`);
  assert.equal(/question_seed"\s*:\s*"/.test(s), false, `${contextLabel} leaked question_seed value`);
}

const results = [];
let currentPhase = 'init';
let startIssuedStg = false;
let startIssuedProd = false;
let stoppedStg = false;
let stoppedProd = false;
let completed = false;
let pgVersionOut = null;
let failureDetail = null;

try {
  fs.mkdirSync(runDir, { recursive: true });
  cleanEnv.TEMP = runDir;
  cleanEnv.TMP = runDir;

  const initCluster = async (dir) => {
    fs.writeFileSync(passFile, pgPassword + '\n', { flag: 'wx', mode: 0o600 });
    try {
      await cmd(pgExe('initdb'), [
        '-D',
        dir,
        '-U',
        'postgres',
        '-A',
        'scram-sha-256',
        '--pwfile=' + passFile,
        '--locale=C',
        '--encoding=UTF8',
      ]);
    } finally {
      if (fs.existsSync(passFile)) fs.unlinkSync(passFile);
    }
  };

  await initCluster(dataDir);
  startIssuedStg = true;
  await cmd(pgExe('pg_ctl'), [
    'start',
    '-D',
    dataDir,
    '-l',
    pgLog,
    '-w',
    '-t',
    '25',
    '-o',
    `-h 127.0.0.1 -p ${port} -c unix_socket_directories='' -c max_connections=25 -c shared_buffers=32MB`,
  ]);

  const probe = await connectDb(port, 'postgres', 'postgres', pgPassword);
  pgVersionOut = (await probe.query('SHOW server_version;')).rows[0].server_version;
  assert.match(pgVersionOut, /^16\./);
  await closeDb(probe);

  // ==========================================================================
  // R01 (T08): Dual Bootstrap 0->48 (Staging & Prod 0003p), L42->48, L44->48,
  //            0017 Zero-Recursion & _sl10_* Privilege/search_path Audit
  // ==========================================================================
  currentPhase = 'R01';
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 49);
  assert.equal(PRODUCTION_MIGRATION_MANIFEST.length, 49);

  const prefix44Actual = computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 44, 'SQL_STRING_AGG');
  const prefix44Expected = '7d2963d418a7c603ae3a067da0a4d6298058ffd3a95522a4037cbeb12c56e426';
  assert.equal(prefix44Actual, prefix44Expected);

  const mainDbName = 'mas_v4_sl2_test_rc8_main';
  const mainCtx = await bootstrapDatabase(port, mainDbName, APPROVED_MIGRATION_MANIFEST, 49);

  // Catalog audit: 0017 helper + _sl10_* functions + internal trigger revocation
  const helperAudit = await mainCtx.boot.query(`
    SELECT p.proname, p.prosecdef, COALESCE(array_to_string(p.proconfig, ','), '') AS cfg,
           has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'auth')
      AND (
        p.proname LIKE '\\_sl10\\_%' ESCAPE '\\'
        OR p.proname IN ('_sl5_lcr_display_number', '_grade_and_finalize_attempt', 'current_teacher_allowed_package_ids')
      );
  `);
  assert.ok(helperAudit.rows.length >= 15);
  for (const row of helperAudit.rows) {
    assert.equal(row.pub_exec, false, `${row.proname} must not grant EXECUTE to PUBLIC`);
    assert.equal(row.anon_exec, false, `${row.proname} must not grant EXECUTE to anon`);
    if (row.prosecdef) {
      assert.match(row.cfg, /search_path=pg_catalog/, `${row.proname} SECURITY DEFINER must pin search_path`);
    }
    if (
      row.proname === '_sl10_track_answer_transition' ||
      row.proname === '_sl10_pin_attempt_presentation_row' ||
      row.proname === '_sl10_block_append_only_mutation' ||
      row.proname === '_sl10_merge_answer_payload_v2' ||
      row.proname === '_grade_and_finalize_attempt' ||
      row.proname === '_sl5_lcr_display_number'
    ) {
      assert.equal(row.auth_exec, false, `internal helper/trigger ${row.proname} must deny authenticated`);
    }
  }

  // Upgrade L42 -> 48 & L44 -> 48 preserving pre-existing rows
  for (const startStep of [42, 44]) {
    const upgDb = `mas_v4_sl2_test_rc8_upg${startStep}`;
    const upg = await bootstrapDatabase(port, upgDb, APPROVED_MIGRATION_MANIFEST, startStep);
    const seedAttId = randomUUID();
    await upg.boot.query(`
      INSERT INTO public.students (id_siswa, nama, kelas, username, credential_state)
      VALUES ('SIS-UPG-${startStep}', 'Siswa Upgrade', 'X-1', 'sis_upg_${startStep}', 'ACTIVE');
      INSERT INTO public.question_packages (paket_id, nama_paket, mapel, mode_default)
      VALUES ('PKT-UPG-${startStep}', 'Paket Upgrade', 'MTK', 'PRACTICE');
      INSERT INTO public.exam_attempts (id, attempt_code, mode, paket_id, id_siswa, status)
      VALUES ('${seedAttId}', 'ATT-UPG-${startStep}', 'PRACTICE', 'PKT-UPG-${startStep}', 'SIS-UPG-${startStep}', 'IN_PROGRESS');
      INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, revision)
      VALUES ('${seedAttId}', 'SOAL-UPG-1', '{"selected":"A"}', 'A', 4);
    `);
    const fullItems = loadManifestFiles(APPROVED_MIGRATION_MANIFEST, 49);
    for (const item of fullItems.slice(startStep)) {
      await applyMigrationStep(upg.migrator, item);
    }
    const ver = await verifyDatabaseLedgerAgainstManifest(upg.boot, {
      requireComplete: true,
      manifest: APPROVED_MIGRATION_MANIFEST,
    });
    assert.equal(ver.appliedCount, 49);
    const preserved = (await upg.boot.query('SELECT legacy_answer, revision, change_count FROM public.exam_answers WHERE attempt_id = $1;', [seedAttId])).rows[0];
    assert.equal(preserved.legacy_answer, 'A');
    assert.equal(preserved.revision, 4);
    assert.equal(preserved.change_count, 0);
    await closeDb(upg.migrator);
    await closeDb(upg.boot);
  }

  // Production variant 0003p 0->48 bootstrap on isolated cluster 16/mas_v4_prod
  await initCluster(dataDirProd);
  fs.appendFileSync(path.join(dataDirProd, 'postgresql.conf'), "\ncluster_name = '16/mas_v4_prod'\n", 'utf8');
  startIssuedProd = true;
  await cmd(pgExe('pg_ctl'), [
    'start',
    '-D',
    dataDirProd,
    '-l',
    pgLogProd,
    '-w',
    '-t',
    '25',
    '-o',
    `-h 127.0.0.1 -p ${portProd} -c unix_socket_directories='' -c max_connections=15 -c shared_buffers=24MB`,
  ]);
  const prodCtx = await bootstrapDatabase(portProd, 'mas_v4_prod', PRODUCTION_MIGRATION_MANIFEST, 49);
  const prodIdent = (await prodCtx.boot.query('SELECT environment_class, database_name, allow_synthetic_fixtures FROM mas_meta.environment_identity WHERE singleton_id = 1;')).rows[0];
  assert.equal(prodIdent.environment_class, 'MAS_V4_PRODUCTION');
  assert.equal(prodIdent.database_name, 'mas_v4_prod');
  assert.equal(prodIdent.allow_synthetic_fixtures, false);
  await closeDb(prodCtx.migrator);
  await closeDb(prodCtx.boot);
  await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirProd, '-m', 'fast', '-w', '-t', '15']);
  stoppedProd = true;
  results.push({ id: 'R01', suite: 'T08 dual 0->48 bootstrap, L42/L44->48 upgrades & helper privilege audit', status: 'PASS' });

  // ==========================================================================
  // Seed Real Synthetic Exam Cohort on mainDbName for R02..R06 via buildApp()
  // ==========================================================================
  const { boot, migrator } = mainCtx;
  const serverConfig = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: String(port),
    MAS_DB_NAME: mainDbName,
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: rolePasswords.mas_app_runtime,
    MAS_DB_POOL_MAX: '8',
    MAS_TRUST_PROXY_HOPS: '1',
    MAS_MEDIA_ROOT: mediaRoot,
    MAS_MEDIA_DELIVERY: 'node-stream',
  });
  const runtimePool = createRuntimePool(serverConfig.db);

  const RUN = 'RC8-' + randomBytes(2).toString('hex').toUpperCase();
  const PASS_ALL = 'SyntetisRc8#2026!';
  const pwHash = await hashPasswordArgon2id(PASS_ALL);
  const users = {
    adm: randomUUID(),
    guru1: randomUUID(),
    guru2: randomUUID(),
    proc1: randomUUID(),
    proc2: randomUUID(),
    stu1: randomUUID(),
    stu2: randomUUID(),
    stu3: randomUUID(),
    stu4: randomUUID(),
    stu5: randomUUID(),
    stu6: randomUUID(),
  };

  const periodId = (await migrator.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE LIMIT 1;")).rows[0].period_id;
  const PR1 = `${RUN}-PR1`;
  const PR2 = `${RUN}-PR2`;
  const R1 = `${RUN}-R1`;
  const R2 = `${RUN}-R2`;
  const SESI = `${RUN}-SESI`;
  const SESI_TOK = 'K8' + RUN.slice(-4);
  const PKG_OFF = `${RUN}-OFF`;
  const PKG_PRAC = `${RUN}-PRAC`;
  const PKG_AN = `${RUN}-AN`;

  await migrator.query('BEGIN');
  for (const [k, id] of Object.entries(users)) {
    await migrator.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
       VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [id, `${RUN.toLowerCase()}-${k}@example.invalid`, pwHash]
    );
  }
  await migrator.query(
    `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
     ($1, 'ADMIN', $2, TRUE, FALSE),
     ($3, 'GURU', $4, TRUE, FALSE),
     ($5, 'GURU', $6, TRUE, FALSE),
     ($7, 'PENGAWAS', $8, TRUE, FALSE),
     ($9, 'PENGAWAS', $10, TRUE, FALSE),
     ($11, 'SISWA', $12, TRUE, FALSE),
     ($13, 'SISWA', $14, TRUE, FALSE),
     ($15, 'SISWA', $16, TRUE, FALSE),
     ($17, 'SISWA', $18, TRUE, FALSE),
     ($19, 'SISWA', $20, TRUE, FALSE),
     ($21, 'SISWA', $22, TRUE, FALSE);`,
    [
      users.adm, `${RUN}-ADM`,
      users.guru1, `${RUN}-G1`,
      users.guru2, `${RUN}-G2`,
      users.proc1, `${RUN}-P1`,
      users.proc2, `${RUN}-P2`,
      users.stu1, `${RUN}-S1`,
      users.stu2, `${RUN}-S2`,
      users.stu3, `${RUN}-S3`,
      users.stu4, `${RUN}-S4`,
      users.stu5, `${RUN}-S5`,
      users.stu6, `${RUN}-S6`,
    ]
  );
  await migrator.query(
    `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status) VALUES
     ($1, $3, 9401, $1, 'Ruang Fisik 1', 36, 'AKTIF'),
     ($2, $3, 9402, $2, 'Ruang Fisik 2', 36, 'AKTIF');`,
    [PR1, PR2, periodId]
  );
  await migrator.query(
    `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status) VALUES
     ($1, $1, 'Ruang R1', 20, $3, $5, 'A', 'AKTIF'),
     ($2, $2, 'Ruang R2', 20, $4, $5, 'A', 'AKTIF');`,
    [R1, R2, PR1, PR2, periodId]
  );
  await migrator.query(
    `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES
     ($1, $2, 'Guru MTK', $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK']::text[]),
     ($4, $5, 'Guru BIO', $6, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['BIO']::text[]),
     ($7, $8, 'Pengawas 1', $9, 'AKTIF', 'ACTIVE', FALSE, TRUE, '{}'::text[]),
     ($10, $11, 'Pengawas 2', $12, 'AKTIF', 'ACTIVE', FALSE, TRUE, '{}'::text[]);`,
    [
      users.guru1, `${RUN}-G1`, `${RUN.toLowerCase()}_g1`,
      users.guru2, `${RUN}-G2`, `${RUN.toLowerCase()}_g2`,
      users.proc1, `${RUN}-P1`, `${RUN.toLowerCase()}_p1`,
      users.proc2, `${RUN}-P2`, `${RUN.toLowerCase()}_p2`,
    ]
  );
  const stuInsertRows = [
    [users.stu1, `${RUN}-S1`, `${RUN}-N1`, 'Siswa 1', `${RUN.toLowerCase()}_s1`, R1, PR1],
    [users.stu2, `${RUN}-S2`, `${RUN}-N2`, 'Siswa 2', `${RUN.toLowerCase()}_s2`, R1, PR1],
    [users.stu3, `${RUN}-S3`, `${RUN}-N3`, 'Siswa 3', `${RUN.toLowerCase()}_s3`, R2, PR2],
    [users.stu4, `${RUN}-S4`, `${RUN}-N4`, 'Siswa 4', `${RUN.toLowerCase()}_s4`, R1, PR1],
    [users.stu5, `${RUN}-S5`, `${RUN}-N5`, 'Siswa 5', `${RUN.toLowerCase()}_s5`, R1, PR1],
    [users.stu6, `${RUN}-S6`, `${RUN}-N6`, 'Siswa 6', `${RUN.toLowerCase()}_s6`, R1, PR1],
  ];
  for (const r of stuInsertRows) {
    await migrator.query(
      `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
       VALUES ($1, $2, $3, $4, 'XII-1', $5, 'AKTIF', 'ACTIVE', $6, $7);`,
      r
    );
  }
  await migrator.query(
    `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id, allow_practice_review, show_score_after_submit) VALUES
     ($1, 'Paket Resmi RC8', 'MTK', 120, 'OFFICIAL', 'AKTIF', $4, $5, FALSE, FALSE),
     ($2, 'Paket Latihan RC8', 'MTK', 60, 'PRACTICE', 'AKTIF', $4, $5, TRUE, TRUE),
     ($3, 'Paket Analitik RC8', 'MTK', 90, 'OFFICIAL', 'AKTIF', $4, $5, FALSE, FALSE);`,
    [PKG_OFF, PKG_PRAC, PKG_AN, periodId, `${RUN}-G1`]
  );
  await migrator.query(
    `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, pembahasan, poin, status, option_shuffle_mode, stimulus_group_id, stimulus_order) VALUES
     ($1, 'Q-PG1', 1, 'PG', '<p>Soal PG acak satu?</p>', 'Opsi 1', 'Opsi 2', 'Opsi 3', 'Opsi 4', 'B', 'Pembahasan rahasia Q1', 25, 'AKTIF', 'SHUFFLE', NULL, 0),
     ($1, 'Q-PG2', 2, 'PG', '<p>Soal posisi tetap?</p>', 'Merah', 'Biru', 'Hijau', 'Semua jawaban benar', 'D', 'Pembahasan rahasia Q2', 25, 'AKTIF', 'AUTO', NULL, 0),
     ($1, 'Q-STIM-1', 3, 'PG', '<p>Teks stimulus bagian 1</p>', 'Alpha', 'Beta', 'Gamma', 'Delta', 'A', 'Rahasia STIM1', 25, 'AKTIF', 'AUTO', 'GRP-A', 1),
     ($1, 'Q-STIM-2', 4, 'PGK', '<p>Teks stimulus bagian 2</p>', 'P1', 'P2', 'P3', 'P4', 'A,C', 'Rahasia STIM2', 25, 'AKTIF', 'FIXED', 'GRP-A', 2),
     ($1, 'Q-INACT', 5, 'PG', '<p>Tidak aktif</p>', 'A', 'B', 'C', 'D', 'A', 'Rahasia INACT', 10, 'NONAKTIF', 'AUTO', NULL, 0),
     ($2, 'QP-OVERLAP', 1, 'PG', '<p>Soal PG acak satu?</p>', 'Opsi 1', 'Opsi 2', 'Opsi 3', 'Opsi 4', 'B', 'Harus disembunyikan!', 10, 'AKTIF', 'AUTO', NULL, 0),
     ($2, 'QP-DIST', 2, 'PG', '<p>Soal latihan unik?</p>', 'Satu', 'Dua', 'Tiga', 'Empat', 'C', 'Penjelasan latihan unik sah', 10, 'AKTIF', 'AUTO', NULL, 0),
     ($3, 'QA-1', 1, 'PG', '<p>Analitik 1</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'B', 'Rahasia QA1', 20, 'AKTIF', 'AUTO', NULL, 0),
     ($3, 'QA-2', 2, 'PG', '<p>Analitik 2</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'C', 'Rahasia QA2', 20, 'AKTIF', 'AUTO', NULL, 0),
     ($3, 'QA-3', 3, 'PG', '<p>Analitik 3</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'A', 'Rahasia QA3', 20, 'AKTIF', 'AUTO', NULL, 0),
     ($3, 'QA-4', 4, 'PG', '<p>Analitik 4</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'B', 'Rahasia QA4', 20, 'AKTIF', 'AUTO', NULL, 0),
     ($3, 'QA-5', 5, 'PG', '<p>Analitik 5</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'C', 'Rahasia QA5', 20, 'AKTIF', 'AUTO', NULL, 0);`,
    [PKG_OFF, PKG_PRAC, PKG_AN]
  );
  await migrator.query(
    `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES
     ($1, $1, 'Sesi Resmi RC8',
      ((now() - interval '3 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
      ((now() - interval '3 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
      ((now() + interval '117 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
      120, $2, FALSE, 'AKTIF', $3);`,
    [SESI, SESI_TOK, periodId]
  );
  await migrator.query(
    `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES
     ($1, $2, $3, $4, 'AKTIF', $5),
     ($6, $2, $7, $8, 'AKTIF', $5);`,
    [`${RUN}-PA1`, SESI, `${RUN}-P1`, R1, periodId, `${RUN}-PA2`, `${RUN}-P2`, R2]
  );
  await migrator.query(
    `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES
     ($1, $2, $3, $4, 'MTK', $5, 'AKTIF', 'AKTIF', $6),
     ($7, $2, $8, $4, 'MTK', $5, 'AKTIF', 'AKTIF', $6),
     ($9, $2, $10, $4, 'MTK', $11, 'AKTIF', 'AKTIF', $6);`,
    [
      `${RUN}-EP1`, SESI, `${RUN}-S1`, PKG_OFF, R1, periodId,
      `${RUN}-EP2`, `${RUN}-S2`,
      `${RUN}-EP3`, `${RUN}-S3`, R2,
    ]
  );
  await migrator.query(
    `INSERT INTO public.practice_package_assignments (id_penugasan, id_siswa, paket_id) VALUES
     ($1, $2, $3);`,
    [`${RUN}-PPA1`, `${RUN}-S1`, PKG_PRAC]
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

  const login = async (id, roleHint, devId) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: id, password: PASS_ALL, role_hint: roleHint, client_type: 'WEB_BROWSER', device_id: devId },
    });
    assert.equal(r.statusCode, 200, `Login failed for ${id}: ${r.body}`);
    return r.json().accessToken;
  };
  const rpc = (tok, fn, payload, extraHeaders = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/database/rpc/${fn}`,
      headers: { authorization: `Bearer ${tok}`, ...extraHeaders },
      payload,
    });
  const staffMutate = (tok, fn, payload) =>
    rpc(tok, fn, payload, {
      'x-action-confirmed': 'true',
      'idempotency-key': randomUUID(),
      'x-reauth-password': PASS_ALL,
    });

  const tokAdm = await login(`${RUN}-ADM`, 'ADMIN', 'd-adm');
  const tokG1 = await login(`${RUN}-G1`, 'GURU', 'd-g1');
  const tokG2 = await login(`${RUN}-G2`, 'GURU', 'd-g2');
  const tokP1 = await login(`${RUN}-P1`, 'PENGAWAS', 'd-p1');
  const tokP2 = await login(`${RUN}-P2`, 'PENGAWAS', 'd-p2');
  const tokS1 = await login(`${RUN}-S1`, 'SISWA', 'd-s1');
  const tokS2 = await login(`${RUN}-S2`, 'SISWA', 'd-s2');
  const tokS3 = await login(`${RUN}-S3`, 'SISWA', 'd-s3');

  // ==========================================================================
  // R02 (T02-T05, T07): 0025 Answer Integrity, Epoch/Reset, Incident Ties, F22
  // ==========================================================================
  currentPhase = 'R02';
  const n1 = randomBytes(24).toString('base64url');
  const s1Start = await rpc(tokS1, 'rpc_start_official_exam', {
    p_sesi_id: SESI, p_paket_id: PKG_OFF, p_session_token: SESI_TOK, p_continuity_nonce: n1, p_identity_confirmed: true,
  });
  assert.equal(s1Start.statusCode, 200);
  const att1 = s1Start.json().attempt_id;
  assert.ok(att1);
  assert.match(String(s1Start.json().participant_watermark_code ?? ''), /^MK-[A-F0-9]{8}$/);

  // Missing reset generation fails closed
  const noGen = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: att1,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
  });
  assert.equal(noGen.statusCode, 200);
  assert.equal(noGen.json().saved, false);
  assert.equal(noGen.json().reason, 'RESET_GENERATION_REQUIRED');

  // Mixed batch with inactive question rejects atomically without writing Q-PG1
  const mixedBad = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: att1,
    p_answers: [
      { id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' },
      { id_soal: 'Q-INACT', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' },
    ],
    p_expected_reset_count: 0,
    p_continuity_nonce: n1,
  });
  assert.equal(mixedBad.statusCode, 200);
  assert.equal(mixedBad.json().saved, false);
  assert.equal(mixedBad.json().reason, 'INVALID_QUESTION_IN_BATCH');
  assert.deepEqual(mixedBad.json().invalid_question_ids, ['Q-INACT']);
  assert.equal((await migrator.query('SELECT count(*)::int AS c FROM public.exam_answers WHERE attempt_id=$1;', [att1])).rows[0].c, 0);

  // Valid item-level ACK + idempotent replay + equal-revision conflict
  const okSave = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: att1,
    p_answers: [
      { id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' },
      { id_soal: 'Q-PG2', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' },
    ],
    p_expected_reset_count: 0,
    p_continuity_nonce: n1,
    p_operation_id: randomUUID(),
  });
  assert.equal(okSave.statusCode, 200);
  assert.equal(okSave.json().saved, true);
  assert.equal(okSave.json().upserted_count, 2);
  assert.equal(okSave.json().item_acks.length, 2);

  const replaySame = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: att1,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n1,
  });
  assert.equal(replaySame.json().saved, true);
  assert.equal(replaySame.json().idempotent_replays, 1);

  const eqConflict = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: att1,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n1,
  });
  assert.equal(eqConflict.json().saved, false);
  assert.equal(eqConflict.json().error_code, 'EQUAL_REVISION_CONFLICT');

  // F02: Absent incident finalize yields NO_ACTIVE_INCIDENT; pending->release inside grace+3s releases 0 strikes
  const noIncFin = await rpc(tokS1, 'rpc_finalize_violation_grace', {
    p_attempt_id: att1, p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  assert.equal(noIncFin.json().action, 'NO_ACTIVE_INCIDENT');
  assert.equal(noIncFin.json().violation_count, 0);

  const pend1 = await rpc(tokS1, 'rpc_report_violation_pending', {
    p_attempt_id: att1, p_reason: 'TAB_HIDDEN', p_event_uuid: randomUUID(), p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  const inc1 = pend1.json().incident_id;
  assert.equal(pend1.json().pending, true);
  assert.ok(inc1);
  const pendDup = await rpc(tokS1, 'rpc_report_violation_pending', {
    p_attempt_id: att1, p_reason: 'TAB_HIDDEN', p_event_uuid: randomUUID(), p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  assert.equal(pendDup.json().deduplicated, true);
  assert.equal(pendDup.json().incident_id, inc1);

  const wrongIncRel = await rpc(tokS1, 'rpc_release_violation_grace', {
    p_attempt_id: att1, p_incident_id: randomUUID(), p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  assert.equal(wrongIncRel.json().released, false);
  assert.equal(wrongIncRel.json().reason, 'INCIDENT_MISMATCH');

  const okRel = await rpc(tokS1, 'rpc_release_violation_grace', {
    p_attempt_id: att1, p_incident_id: inc1, p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  assert.equal(okRel.json().released, true);
  assert.equal(okRel.json().violation_count, 0);

  // Stale finalize after release must not strike
  const afterRelFin = await rpc(tokS1, 'rpc_finalize_violation_grace', {
    p_attempt_id: att1, p_incident_id: inc1, p_expected_reset_count: 0, p_continuity_nonce: n1,
  });
  assert.equal(afterRelFin.json().action, 'NO_ACTIVE_INCIDENT');
  assert.equal(afterRelFin.json().violation_count, 0);

  // Staff cannot inject student answers into submit
  const staffDeltaSubmit = await staffMutate(tokAdm, 'rpc_submit_exam_attempt', {
    p_attempt_id: att1,
    p_final_answers: [{ id_soal: 'Q-STIM-1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1 }],
    p_status: 'SELESAI',
  });
  assert.equal(staffDeltaSubmit.statusCode, 403);

  // Submit STU1 cleanly & test F22 (stop after already SUBMITTED preserves is_stopped=false & zero STOP log)
  const sub1 = await rpc(tokS1, 'rpc_submit_exam_attempt', {
    p_attempt_id: att1,
    p_final_answers: [{ id_soal: 'Q-STIM-1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1, source: 'FINAL_SUBMIT' }],
    p_status: 'SELESAI',
    p_expected_reset_count: 0,
    p_continuity_nonce: n1,
  });
  assert.equal(sub1.statusCode, 200);
  const sub1Json = sub1.json();
  assert.equal(sub1Json.submitted, true);
  assert.equal(sub1Json.show_score, false);
  assert.equal(sub1Json.nilai, null);
  assert.equal(sub1Json.jumlah_benar, null);
  assert.equal(sub1Json.jumlah_salah, null);
  assert.equal(sub1Json.tidak_dijawab, null);
  assert.match(String(sub1Json.receipt_verification_code ?? ''), /^RCP-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);

  const stopAfterSub = await staffMutate(tokAdm, 'rpc_stop_participant_attempt', { p_attempt_id: att1, p_reason: 'Terlambat stop race test' });
  assert.equal(stopAfterSub.statusCode, 200);
  assert.equal(stopAfterSub.json().already_finalized, true);
  assert.equal(stopAfterSub.json().stopped, false);
  const vs1After = (await migrator.query('SELECT is_blocked, is_stopped FROM public.violation_states WHERE attempt_id=$1;', [att1])).rows[0];
  assert.equal(vs1After.is_blocked, false);
  assert.equal(vs1After.is_stopped, false);
  const stopLogCnt = (await migrator.query("SELECT count(*)::int AS c FROM public.violation_logs WHERE attempt_id=$1 AND jenis LIKE 'STOP_%';", [att1])).rows[0].c;
  assert.equal(stopLogCnt, 0);

  // STU2: Reset epoch (F03), 4 strikes (F01/F02 blocked no merge + 4th auto stop), deadline +15s boundary (F05)
  const n2 = randomBytes(24).toString('base64url');
  const s2Start = await rpc(tokS2, 'rpc_start_official_exam', {
    p_sesi_id: SESI, p_paket_id: PKG_OFF, p_session_token: SESI_TOK, p_continuity_nonce: n2,
  });
  const att2 = s2Start.json().attempt_id;
  await rpc(tokS2, 'rpc_save_answer_batch', {
    p_attempt_id: att2,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n2,
  });

  const resetRes = await staffMutate(tokP1, 'rpc_reset_participant_attempt', { p_attempt_id: att2, p_reason: 'Uji reset generasi RC8' });
  assert.equal(resetRes.statusCode, 200);
  const n2b = randomBytes(24).toString('base64url');
  const s2Restart = await rpc(tokS2, 'rpc_start_official_exam', {
    p_sesi_id: SESI, p_paket_id: PKG_OFF, p_session_token: SESI_TOK, p_continuity_nonce: n2b,
  });
  assert.equal(s2Restart.json().reset_count, 1);
  const resetAt2 = s2Restart.json().answer_reset_at;
  assert.ok(resetAt2);

  const staleResetSave = await rpc(tokS2, 'rpc_save_answer_batch', {
    p_attempt_id: att2,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n2b,
  });
  assert.equal(staleResetSave.json().saved, false);
  assert.equal(staleResetSave.json().reason, 'RESET_GENERATION_MISMATCH');
  assert.equal((await migrator.query('SELECT count(*)::int AS c FROM public.exam_answers WHERE attempt_id=$1;', [att2])).rows[0].c, 0);

  // Save valid answer in epoch 1
  const okS2 = await rpc(tokS2, 'rpc_save_answer_batch', {
    p_attempt_id: att2,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
    p_expected_reset_count: 1,
    p_expected_answer_reset_at: resetAt2,
    p_continuity_nonce: n2b,
  });
  assert.equal(okS2.json().saved, true);

  // Trigger 4 strikes; on strike 1 test blocked no-merge & mandatory unlock reason (#097)
  let logForReviewId = null;
  let lastIncId = null;
  for (let strike = 1; strike <= 4; strike += 1) {
    const rep = await rpc(tokS2, 'rpc_report_violation_pending', {
      p_attempt_id: att2, p_reason: 'FOCUS_LOST', p_event_uuid: randomUUID(), p_expected_reset_count: 1, p_expected_answer_reset_at: resetAt2, p_continuity_nonce: n2b,
    });
    const incId = rep.json().incident_id;
    lastIncId = incId;
    await migrator.query(
      `UPDATE public.exam_violation_incidents
       SET nominal_expires_at = clock_timestamp() - interval '15 seconds',
           release_margin_until = clock_timestamp() - interval '10 seconds'
       WHERE id = $1;`,
      [incId]
    );
    await migrator.query(
      `UPDATE public.violation_states
       SET pending_grace_until = clock_timestamp() - interval '15 seconds',
           active_incident_expires_at = clock_timestamp() - interval '15 seconds',
           active_incident_release_margin_until = clock_timestamp() - interval '10 seconds'
       WHERE attempt_id = $1;`,
      [att2]
    );
    const fin = await rpc(tokS2, 'rpc_finalize_violation_grace', {
      p_attempt_id: att2,
      p_incident_id: incId,
      p_final_answers: [{ id_soal: 'Q-PG2', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1 }],
      p_expected_reset_count: 1,
      p_expected_answer_reset_at: resetAt2,
      p_continuity_nonce: n2b,
    });
    assert.equal(fin.json().merged_answers, 0);
    assert.equal(fin.json().delta_rejected, true);
    if (strike < 4) {
      assert.equal(fin.json().action, 'BLOCKED_NEED_TOKEN');
      if (strike === 1) {
        // Blank reason fails (#097)
        const badUnlock = await staffMutate(tokP1, 'rpc_sl6_issue_exam_unlock', {
          p_attempt_id: att2, p_purpose: 'VIOLATION', p_ttl_seconds: 90, p_reason_code: ' ', p_reason_note: '',
        });
        assert.equal(badUnlock.statusCode, 400);
        // Blocked autosave rejects delta before merge & does not finalize attempt
        const blkSave = await rpc(tokS2, 'rpc_save_answer_batch', {
          p_attempt_id: att2,
          p_answers: [{ id_soal: 'Q-PG2', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 1 }],
          p_expected_reset_count: 1,
          p_expected_answer_reset_at: resetAt2,
          p_continuity_nonce: n2b,
        });
        assert.equal(blkSave.json().saved, false);
        assert.equal(blkSave.json().error_code, 'ATTEMPT_BLOCKED');
        logForReviewId = (await migrator.query('SELECT id FROM public.violation_logs WHERE attempt_id=$1 ORDER BY created_at DESC LIMIT 1;', [att2])).rows[0]?.id;
      }
      const unl = await staffMutate(tokP1, 'rpc_sl6_issue_exam_unlock', {
        p_attempt_id: att2, p_purpose: 'VIOLATION', p_ttl_seconds: 90, p_reason_code: 'PROCTOR_INSPECTION_CLEARED', p_reason_note: 'Dicek pengawas ruang',
      });
      assert.equal(unl.statusCode, 200);
      const tokenCode = unl.json().token_code;
      const red = await rpc(tokS2, 'rpc_redeem_proctor_token', {
        p_attempt_id: att2, p_token_code: tokenCode, p_new_continuity_nonce: n2b,
      });
      assert.equal(red.statusCode, 200);
      assert.equal(red.json().redeemed, true);
    } else {
      assert.equal(fin.json().action, 'AUTO_SUBMITTED_STOPPED');
      assert.equal(fin.json().violation_count, 4);
      // Verify real earned score from Q-PG1=B (25 out of 100 points, NOT academic zero)
      const er2 = (await migrator.query('SELECT status, nilai FROM public.exam_results WHERE attempt_id=$1;', [att2])).rows[0];
      assert.equal(er2.status, 'DIBERHENTIKAN');
      assert.ok(Number(er2.nilai) > 0, `Expected preserved non-zero score for Q-PG1, got ${er2.nilai}`);
      assert.equal((await migrator.query("SELECT count(*)::int AS c FROM public.exam_answers WHERE attempt_id=$1 AND id_soal='Q-PG2';", [att2])).rows[0].c, 0);
    }
  }

  // F05 deadline +15s boundary on STU3 (Room R2)
  const n3 = randomBytes(24).toString('base64url');
  const s3Start = await rpc(tokS3, 'rpc_start_official_exam', {
    p_sesi_id: SESI, p_paket_id: PKG_OFF, p_session_token: SESI_TOK, p_continuity_nonce: n3,
  });
  const att3 = s3Start.json().attempt_id;
  await migrator.query("UPDATE public.exam_attempts SET deadline_at = clock_timestamp() - interval '10 seconds' WHERE id = $1;", [att3]);
  const withinTol = await rpc(tokS3, 'rpc_save_answer_batch', {
    p_attempt_id: att3,
    p_answers: [{ id_soal: 'Q-PG1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1 }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n3,
  });
  assert.equal(withinTol.json().saved, true);

  await migrator.query("UPDATE public.exam_attempts SET deadline_at = clock_timestamp() - interval '20 seconds' WHERE id = $1;", [att3]);
  const pastTolSave = await rpc(tokS3, 'rpc_save_answer_batch', {
    p_attempt_id: att3,
    p_answers: [{ id_soal: 'Q-PG2', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: 1 }],
    p_expected_reset_count: 0,
    p_continuity_nonce: n3,
  });
  assert.equal(pastTolSave.json().saved, false);
  assert.equal(pastTolSave.json().reason, 'DEADLINE_EXPIRED');

  const pastTolSubmit = await rpc(tokS3, 'rpc_submit_exam_attempt', {
    p_attempt_id: att3,
    p_final_answers: [{ id_soal: 'Q-PG2', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: 1 }],
    p_status: 'SELESAI',
    p_expected_reset_count: 0,
    p_continuity_nonce: n3,
  });
  assert.equal(pastTolSubmit.json().submitted, true);
  assert.equal(pastTolSubmit.json().merged_answers, 0);
  assert.equal(pastTolSubmit.json().delta_rejected, true);
  const att3Db = (await migrator.query('SELECT status FROM public.exam_attempts WHERE id=$1;', [att3])).rows[0];
  assert.equal(att3Db.status, 'TIMED_OUT');
  results.push({ id: 'R02', suite: 'T02/T03/T04/T05/T07 0025 integrity, epoch, F02 ties, F22 & deadline +15s', status: 'PASS' });

  // ==========================================================================
  // R03 (T20, T23-T25): 0026 Disclosure, Append-Only, Review, BAP, Help, Audit
  // ==========================================================================
  currentPhase = 'R03';
  const rcpOk = await rpc(tokP1, 'rpc_staff_verify_submission_receipt', { p_verification_code: sub1Json.receipt_verification_code });
  assert.equal(rcpOk.statusCode, 200, `rcpOk got ${rcpOk.statusCode}: ${rcpOk.body.slice(0, 180)}`);
  assert.equal(rcpOk.json().valid, true);
  assert.equal(rcpOk.json().attempt_id, att1);
  const rcpWrongRoom = await rpc(tokP2, 'rpc_staff_verify_submission_receipt', { p_verification_code: sub1Json.receipt_verification_code });
  assert.equal(rcpWrongRoom.statusCode, 403, `rcpWrongRoom got ${rcpWrongRoom.statusCode}: ${rcpWrongRoom.body.slice(0, 180)}`);
  const rcpGuruOk = await rpc(tokG1, 'rpc_staff_verify_submission_receipt', { p_verification_code: sub1Json.receipt_verification_code });
  assert.equal(rcpGuruOk.statusCode, 200, `rcpGuruOk got ${rcpGuruOk.statusCode}: ${rcpGuruOk.body.slice(0, 180)}`);
  assert.equal(rcpGuruOk.json().valid, true);
  assert.equal(rcpGuruOk.json().attempt_id, att1);
  const rcpGuruWrong = await rpc(tokG2, 'rpc_staff_verify_submission_receipt', { p_verification_code: sub1Json.receipt_verification_code });
  assert.equal(rcpGuruWrong.statusCode, 403, `rcpGuruWrong got ${rcpGuruWrong.statusCode}: ${rcpGuruWrong.body.slice(0, 180)}`);

  // Append-only mutation block (#057) under runtime role
  const rtConn = await connectDb(port, mainDbName, 'mas_app_runtime', rolePasswords.mas_app_runtime);
  try {
    await rtConn.query('BEGIN');
    await rtConn.query("SELECT set_config('request.jwt.claims', $1, true);", [JSON.stringify({ role: 'authenticated', app_role: 'ADMIN', env: 'OFFICIAL', sub: users.adm })]);
    await rtConn.query('SET LOCAL ROLE authenticated;');
    await assert.rejects(rtConn.query('DELETE FROM public.violation_logs;'), { code: '42501' });
    await rtConn.query('ROLLBACK');
  } finally {
    await closeDb(rtConn);
  }
  // #086 non-destructive flag review reversal preserves violation_logs & exam_answers + append-only delete/truncate block (#057)
  const vCountBefore = (await migrator.query('SELECT count(*)::int AS c FROM public.violation_logs WHERE attempt_id=$1;', [att2])).rows[0].c;
  const revRes = await staffMutate(tokP1, 'rpc_staff_record_flag_review', {
    p_attempt_id: att2,
    p_decision_type: 'FLAG_REVERSED_FALSE_POSITIVE',
    p_reason_code: 'OS_DIALOG_CONFIRMED',
    p_reason_note: 'Terbukti popup sistem OS oleh pengawas',
    p_violation_log_id: logForReviewId,
    p_incident_id: lastIncId,
  });
  assert.equal(revRes.statusCode, 200, `revRes got ${revRes.statusCode}: ${revRes.body.slice(0, 180)}`);
  assert.equal(revRes.json().recorded, true);
  const vCountAfter = (await migrator.query('SELECT count(*)::int AS c FROM public.violation_logs WHERE attempt_id=$1;', [att2])).rows[0].c;
  assert.equal(vCountAfter, vCountBefore);
  await assert.rejects(migrator.query('DELETE FROM public.exam_flag_reviews;'), /APPEND_ONLY/i);
  await assert.rejects(migrator.query('TRUNCATE public.exam_flag_reviews;'), /APPEND_ONLY/i);

  // #082 BAP lock + addendum
  const bapFin = await staffMutate(tokP1, 'rpc_upsert_room_minutes', {
    p_sesi_id: SESI, p_ruang_id: R1, p_room_condition: 'TERTIB_DENGAN_CATATAN', p_general_notes: 'BAP awal', p_finalize: true,
  });
  assert.equal(bapFin.statusCode, 200, `bapFin got ${bapFin.statusCode}: ${bapFin.body.slice(0, 180)}`);
  const bapEditLocked = await staffMutate(tokP1, 'rpc_upsert_room_minutes', {
    p_sesi_id: SESI, p_ruang_id: R1, p_room_condition: 'TERTIB', p_general_notes: 'Coba ubah final', p_finalize: false, p_expected_version: 1,
  });
  assert.notEqual(bapEditLocked.statusCode, 200, `bapEditLocked unexpected 200: ${bapEditLocked.body.slice(0, 180)}`);
  const addRes = await staffMutate(tokP1, 'rpc_append_room_minutes_addendum', {
    p_sesi_id: SESI, p_ruang_id: R1, p_addendum_note: 'Adendum resmi pengawas ruang 1',
  });
  assert.equal(addRes.statusCode, 200, `addRes got ${addRes.statusCode}: ${addRes.body.slice(0, 180)}`);
  assert.equal(addRes.json().ok, true);

  // #075/#076/#079/#100/#058/qbank audit + F12 practice redaction
  const accomRes = await staffMutate(tokP1, 'rpc_staff_manage_accommodation', {
    p_id_siswa: `${RUN}-S1`, p_attempt_id: att1, p_extra_grace_seconds: 15, p_fullscreen_exempt: true, p_reason: 'Pembaca layar terverifikasi',
  });
  assert.equal(accomRes.statusCode, 200, `accomRes got ${accomRes.statusCode}: ${accomRes.body.slice(0, 180)}`);
  assert.equal(accomRes.json().ok, true);

  const warnOk = await staffMutate(tokP1, 'rpc_send_directed_warning', {
    p_sesi_id: SESI, p_ruang_id: R1, p_message_text: 'Harap fokus pada layar ujian.', p_severity: 'PERINGATAN',
  });
  assert.equal(warnOk.statusCode, 200, `warnOk got ${warnOk.statusCode}: ${warnOk.body.slice(0, 180)}`);
  const warnCross = await staffMutate(tokP2, 'rpc_send_directed_warning', {
    p_sesi_id: SESI, p_ruang_id: R1, p_message_text: 'Lintas ruang terlarang.', p_severity: 'PERINGATAN',
  });
  assert.equal(warnCross.statusCode, 403, `warnCross got ${warnCross.statusCode}: ${warnCross.body.slice(0, 180)}`);

  const ckptCreate = await staffMutate(tokAdm, 'rpc_admin_create_audit_checkpoint', { p_stream_name: 'activity' });
  assert.equal(ckptCreate.statusCode, 200, `ckptCreate got ${ckptCreate.statusCode}: ${ckptCreate.body.slice(0, 180)}`);
  const ckptVerify = await rpc(tokAdm, 'rpc_admin_verify_audit_checkpoints', { p_stream_name: 'activity' });
  assert.equal(ckptVerify.statusCode, 200, `ckptVerify got ${ckptVerify.statusCode}: ${ckptVerify.body.slice(0, 180)}`);
  assert.equal(ckptVerify.json().ok, true);

  // F12 practice review overlap redaction + help request + qbank audit
  const pracStart = await rpc(tokS1, 'rpc_start_practice_exam', { p_paket_id: PKG_PRAC });
  assert.equal(pracStart.statusCode, 200, `pracStart got ${pracStart.statusCode}: ${pracStart.body.slice(0, 180)}`);
  const attPrac = pracStart.json().attempt_id;
  const hlp1 = await rpc(tokS1, 'rpc_student_request_help', { p_attempt_id: attPrac, p_category: 'TEKNIS', p_message_text: 'Hanya official' });
  assert.equal(hlp1.statusCode, 400, `hlp1 got ${hlp1.statusCode}: ${hlp1.body.slice(0, 180)}`);

  const pracSave = await rpc(tokS1, 'rpc_save_answer_batch', {
    p_attempt_id: attPrac,
    p_answers: [
      { id_soal: 'QP-OVERLAP', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1 },
      { id_soal: 'QP-DIST', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: 1 },
    ],
  });
  assert.equal(pracSave.statusCode, 200, `pracSave got ${pracSave.statusCode}: ${pracSave.body.slice(0, 180)}`);
  const pracSub = await rpc(tokS1, 'rpc_submit_exam_attempt', { p_attempt_id: attPrac, p_status: 'SELESAI' });
  assert.equal(pracSub.statusCode, 200, `pracSub got ${pracSub.statusCode}: ${pracSub.body.slice(0, 180)}`);
  const pracRev = await rpc(tokS1, 'rpc_get_student_practice_review', { p_attempt_id: attPrac });
  assert.equal(pracRev.statusCode, 200, `pracRev got ${pracRev.statusCode}: ${pracRev.body.slice(0, 180)}`);
  const prJson = pracRev.json();
  assert.equal(prJson.summary_withheld, true);
  assert.equal(prJson.nilai, null);
  const overlapItem = prJson.items.find((i) => i.id_soal === 'QP-OVERLAP');
  const distItem = prJson.items.find((i) => i.id_soal === 'QP-DIST');
  assert.equal(overlapItem.is_redacted, true);
  assert.equal(overlapItem.kunci_jawaban, null);
  assert.equal(overlapItem.student_answer, null);
  assert.equal(distItem.is_redacted, false);
  assert.equal(distItem.kunci_jawaban, 'C');
  results.push({ id: 'R03', suite: 'T20/T23/T24/T25 0026 F12 disclosure, F14 governance, BAP & checkpoints', status: 'PASS' });

  // ==========================================================================
  // R04 (T21, T22): 0027 Deterministic Option Shuffle, Stimulus, Seed Guard, LCR
  // ==========================================================================
  currentPhase = 'R04';
  const qRes1 = await rpc(tokS1, 'rpc_get_attempt_questions', { p_attempt_id: att1 });
  // att1 is already SUBMITTED so SISWA cannot re-read; test via ADMIN projection + active attempt below!
  assert.equal(qRes1.statusCode, 403, `qRes1 got ${qRes1.statusCode}: ${qRes1.body.slice(0, 180)}`);
  const qAdm1 = await rpc(tokAdm, 'rpc_get_attempt_questions', { p_attempt_id: att1 });
  assert.equal(qAdm1.statusCode, 200, `qAdm1 got ${qAdm1.statusCode}: ${qAdm1.body.slice(0, 180)}`);
  assertNoKeyLeak(qAdm1.json(), 'rpc_get_attempt_questions');
  const qs = qAdm1.json().questions;
  assert.equal(qs.length, 4);
  const posDep = qs.find((q) => q.id_soal === 'Q-PG2');
  assert.equal(posDep.option_shuffle_applied, false);
  assert.deepEqual(posDep.option_order, ['A', 'B', 'C', 'D']);
  const stim1Idx = qs.findIndex((q) => q.id_soal === 'Q-STIM-1');
  const stim2Idx = qs.findIndex((q) => q.id_soal === 'Q-STIM-2');
  assert.equal(stim2Idx, stim1Idx + 1, 'Stimulus group items must remain contiguous in stimulus_order');
  assert.equal(qs[stim2Idx].option_shuffle_applied, false, 'FIXED PGK option order stays canonical');

  // Lockstep LCR display number check
  const seedAtt1 = (await migrator.query('SELECT question_seed FROM public.exam_attempts WHERE id=$1;', [att1])).rows[0].question_seed;
  for (let i = 0; i < qs.length; i += 1) {
    const dispNum = (await migrator.query('SELECT public._sl5_lcr_display_number($1, $2, $3) AS n;', [seedAtt1, PKG_OFF, qs[i].id_soal])).rows[0].n;
    assert.equal(dispNum, i + 1);
  }
  const setPresOk = await staffMutate(tokG1, 'rpc_staff_set_question_presentation', {
    p_question_id: qs[0].id, p_option_shuffle_mode: 'SHUFFLE',
  });
  assert.equal(setPresOk.statusCode, 200, `setPresOk got ${setPresOk.statusCode}: ${setPresOk.body.slice(0, 180)}`);
  const setPresDeny = await staffMutate(tokG2, 'rpc_staff_set_question_presentation', {
    p_question_id: qs[0].id, p_option_shuffle_mode: 'FIXED',
  });
  assert.equal(setPresDeny.statusCode, 403, `setPresDeny got ${setPresDeny.statusCode}: ${setPresDeny.body.slice(0, 180)}`);
  results.push({ id: 'R04', suite: 'T21/T22 0027 option shuffle, position opt-out, stimulus grouping & LCR order', status: 'PASS' });

  // ==========================================================================
  // R05 (T26): 0028 Transition Trigger, Small-Cell n<5 Suppression & n>=5 Pairs
  // ==========================================================================
  currentPhase = 'R05';
  const sIds = [`${RUN}-S1`, `${RUN}-S2`, `${RUN}-S3`, `${RUN}-S4`, `${RUN}-S5`];
  const anAttemptIds = [];
  await migrator.query('BEGIN');
  for (let i = 0; i < 5; i += 1) {
    const aId = randomUUID();
    anAttemptIds.push(aId);
    const rId = i === 2 ? R2 : R1;
    await migrator.query(
      `INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, submitted_at)
       VALUES ($1, $2, 'OFFICIAL', $3, $4, $5, $6, 'SUBMITTED', now() - interval '15 minutes', now() - interval '5 minutes');`,
      [aId, `AN-${i}-${RUN}`, SESI, PKG_AN, sIds[i], rId]
    );
    // Test change_count trigger on attempt 0: insert A -> doubt-only update -> genuine change D -> retry D
    const a1Val = i < 2 ? 'D' : i === 4 ? 'A' : 'B';
    const a2Val = i < 2 ? 'D' : i === 4 ? 'A' : 'C';
    await migrator.query(
      `INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, is_doubt, revision, source) VALUES
       ($1, 'QA-1', $2::jsonb, $3, FALSE, 1, 'CLIENT_AUTOSAVE'),
       ($1, 'QA-2', $4::jsonb, $5, FALSE, 1, $6),
       ($1, 'QA-3', '{"type":"PG","value":"A"}'::jsonb, 'A', FALSE, 1, 'FINAL_SUBMIT'),
       ($1, 'QA-4', '{"type":"PG","value":"B"}'::jsonb, 'B', FALSE, 1, 'FINAL_SUBMIT'),
       ($1, 'QA-5', '{"type":"PG","value":"C"}'::jsonb, 'C', FALSE, 1, 'FINAL_SUBMIT');`,
      [
        aId,
        JSON.stringify({ type: 'PG', value: 'A' }),
        'A',
        JSON.stringify({ type: 'PG', value: a2Val }),
        a2Val,
        i === 0 ? 'BEACON_FLUSH' : 'FINAL_SUBMIT',
      ]
    );
    if (i === 0) {
      await migrator.query('UPDATE public.exam_answers SET is_doubt = TRUE, revision = 2 WHERE attempt_id=$1 AND id_soal=$2;', [aId, 'QA-1']);
      await migrator.query("UPDATE public.exam_answers SET answer_json = '{\"type\":\"PG\",\"value\":\"D\"}'::jsonb, legacy_answer = 'D', revision = 3 WHERE attempt_id=$1 AND id_soal=$2;", [aId, 'QA-1']);
      await migrator.query("UPDATE public.exam_answers SET answer_json = '{\"type\":\"PG\",\"value\":\"D\"}'::jsonb, legacy_answer = 'D', revision = 3 WHERE attempt_id=$1 AND id_soal=$2;", [aId, 'QA-1']);
      const cc = (await migrator.query('SELECT change_count FROM public.exam_answers WHERE attempt_id=$1 AND id_soal=$2;', [aId, 'QA-1'])).rows[0].change_count;
      assert.equal(cc, 1, 'Only actual content transition (A->D) increments change_count');
    } else if (a1Val !== 'A') {
      await migrator.query('UPDATE public.exam_answers SET answer_json = $3::jsonb, legacy_answer = $4, revision = 2 WHERE attempt_id=$1 AND id_soal=$2;', [
        aId, 'QA-1', JSON.stringify({ type: 'PG', value: a1Val }), a1Val,
      ]);
    }
    const benar = (i === 2 || i === 3) ? 5 : 3;
    const salah = 5 - benar;
    const nilai = benar * 20;
    await migrator.query(
      `INSERT INTO public.exam_results (id_hasil, attempt_id, mode, sesi_id, paket_id, id_siswa, nis, nama, kelas, mapel, ruang_id, waktu_mulai, waktu_selesai, jumlah_benar, jumlah_salah, tidak_dijawab, nilai, status)
       VALUES ($1, $2, 'OFFICIAL', $3, $4, $5, 'N', 'Siswa Analitik', 'XII-1', 'MTK', $6, now() - interval '15 minutes', now() - interval '5 minutes', $7, $8, 0, $9, 'SELESAI');`,
      [`HSL-AN-${i}-${RUN}`, aId, SESI, PKG_AN, sIds[i], rId, benar, salah, nilai]
    );
  }
  await migrator.query('COMMIT');

  // Small cohort (< 5) on PKG_OFF -> suppressed
  const smallAn = await rpc(tokG1, 'rpc_staff_get_post_exam_review_analytics', { p_paket_id: PKG_OFF });
  assert.equal(smallAn.statusCode, 200, `smallAn got ${smallAn.statusCode}: ${smallAn.body.slice(0, 180)}`);
  assert.equal(smallAn.json().similarity_suppressed, true);
  assert.equal(smallAn.json().suppression_reason, 'SMALL_COHORT_N_LT_5');
  assertNoKeyLeak(smallAn.json(), 'small cohort analytics');

  // Full n = 5 cohort on PKG_AN -> computes canonical & rare-wrong pairs, enforces role scope
  const bigAn = await rpc(tokG1, 'rpc_staff_get_post_exam_review_analytics', { p_paket_id: PKG_AN });
  assert.equal(bigAn.statusCode, 200, `bigAn got ${bigAn.statusCode}: ${bigAn.body.slice(0, 180)}`);
  const bigJson = bigAn.json();
  assert.equal(bigJson.sample_size, 5);
  assert.equal(bigJson.similarity_suppressed, false);
  assert.ok(bigJson.canonical_similarity_pairs.length >= 1);
  assert.ok(bigJson.rare_wrong_overlap_pairs.length >= 1);
  assert.equal(bigJson.automated_penalty_applied, false);
  assertNoKeyLeak(bigJson, 'full cohort analytics');

  const guruWrongMapel = await rpc(tokG2, 'rpc_staff_get_post_exam_review_analytics', { p_paket_id: PKG_AN });
  assert.equal(guruWrongMapel.statusCode, 403, `guruWrongMapel got ${guruWrongMapel.statusCode}: ${guruWrongMapel.body.slice(0, 180)}`);
  const procWrongRoom = await rpc(tokP2, 'rpc_staff_get_post_exam_review_analytics', { p_paket_id: PKG_AN, p_sesi_id: SESI, p_ruang_id: R1 });
  assert.equal(procWrongRoom.statusCode, 403, `procWrongRoom got ${procWrongRoom.statusCode}: ${procWrongRoom.body.slice(0, 180)}`);

  const forensicOk = await rpc(tokP1, 'rpc_staff_get_attempt_forensic_report', { p_attempt_id: anAttemptIds[0] });
  assert.equal(forensicOk.statusCode, 200, `forensicOk got ${forensicOk.statusCode}: ${forensicOk.body.slice(0, 180)}`);
  assert.equal(forensicOk.json().report_version, 'SL10-RC8-FORENSIC-V1');
  assert.equal(forensicOk.json().answer_transition_summary.total_answer_changes, 1);
  assertNoKeyLeak(forensicOk.json(), 'forensic report');
  const forensicDeny = await rpc(tokP2, 'rpc_staff_get_attempt_forensic_report', { p_attempt_id: anAttemptIds[0] });
  assert.equal(forensicDeny.statusCode, 403, `forensicDeny got ${forensicDeny.statusCode}: ${forensicDeny.body.slice(0, 180)}`);
  results.push({ id: 'R05', suite: 'T26 0028 change_count trigger, small-cell n<5 & n>=5 analytics + forensics', status: 'PASS' });

  // ==========================================================================
  // R06 (T09, T10, T18): Real Fastify Admission 429, #142 Network Allowlist, SSE
  // ==========================================================================
  currentPhase = 'R06';
  const strictNetCfg = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3101',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3101',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: String(port),
    MAS_DB_NAME: mainDbName,
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: rolePasswords.mas_app_runtime,
    MAS_DB_POOL_MAX: '4',
    MAS_TRUST_PROXY_HOPS: '1',
    MAS_TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    MAS_EXAM_NETWORK_ALLOWLIST: '10.20.0.0/16',
    MAS_MEDIA_ROOT: mediaRoot,
    MAS_MEDIA_DELIVERY: 'node-stream',
  });
  const appStrict = buildApp({
    config: strictNetCfg,
    pool: runtimePool,
    mediaStore,
    logger: false,
    realtime: { notifications: false },
  });
  try {
    // 1. #142 Allowlist blocks untrusted XFF on resume/start, allows CIDR peer
    const blockedStart = await appStrict.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_start_official_exam',
      headers: { authorization: `Bearer ${tokS1}`, 'x-forwarded-for': '203.0.113.88' },
      payload: { p_sesi_id: SESI, p_paket_id: PKG_OFF, p_session_token: SESI_TOK },
    });
    assert.equal(blockedStart.statusCode, 403, `blockedStart got ${blockedStart.statusCode}: ${blockedStart.body.slice(0, 180)}`);
    assert.equal(blockedStart.json().error, 'NETWORK_NOT_ALLOWED');

    const blockedResume = await appStrict.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_resume_official_exam',
      headers: { authorization: `Bearer ${tokS1}`, 'x-forwarded-for': '203.0.113.88' },
      payload: { p_sesi_id: SESI, p_paket_id: PKG_OFF, p_continuity_nonce: n1 },
    });
    assert.equal(blockedResume.statusCode, 403, `blockedResume got ${blockedResume.statusCode}: ${blockedResume.body.slice(0, 180)}`);
    assert.equal(blockedResume.json().error, 'NETWORK_NOT_ALLOWED');

    // 2. UNKNOWN_RPC burst hits bounded limiter -> 429 + Retry-After, peer unaffected
    let saw429 = false;
    let sawRetryAfter = false;
    for (let i = 0; i < 16; i += 1) {
      const unk = await appStrict.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_nonexistent_probe_' + i,
        headers: { authorization: `Bearer ${tokS1}`, 'x-forwarded-for': '10.20.1.50' },
        payload: {},
      });
      if (unk.statusCode === 429) {
        saw429 = true;
        sawRetryAfter = Boolean(unk.headers['retry-after']);
        break;
      }
    }
    assert.equal(saw429, true);
    assert.equal(sawRetryAfter, true);

    // 3. Real SSE HTTP listener verifies scope: cross-room PENGAWAS rejected 403, assigned PENGAWAS opens stream
    const baseUrl = await appStrict.listen({ port: 0, host: '127.0.0.1' });
    const sseDeny = await fetch(`${baseUrl}/api/realtime/stream?channel=${encodeURIComponent(`exam_session:${SESI}:${R1}`)}&cursor=HEAD`, {
      headers: { authorization: `Bearer ${tokP2}` },
    });
    assert.equal(sseDeny.status, 403, `sseDeny got ${sseDeny.status}`);
    await sseDeny.body?.cancel().catch(() => undefined);

    const ac = new AbortController();
    const sseOk = await fetch(`${baseUrl}/api/realtime/stream?channel=${encodeURIComponent(`exam_session:${SESI}:${R1}`)}&cursor=HEAD`, {
      headers: { authorization: `Bearer ${tokP1}` },
      signal: ac.signal,
    });
    assert.equal(sseOk.status, 200, `sseOk got ${sseOk.status}`);
    assert.match(String(sseOk.headers.get('content-type') ?? ''), /text\/event-stream/i);
    await sseOk.body?.cancel().catch(() => undefined);
    ac.abort();
  } finally {
    await appStrict.close().catch(() => undefined);
  }
  results.push({ id: 'R06', suite: 'T09/T10/T18 bounded 429 + #142 allowlist + scoped SSE stream', status: 'PASS' });

  await app.close().catch(() => undefined);
  await runtimePool.end().catch(() => undefined);
  await closeDb(migrator);
  await closeDb(boot);
  completed = true;
} catch (err) {
  failureDetail = {
    phase: currentPhase,
    code: String(err?.code ?? 'CI_SL10_RC8_FAILED'),
    message: String(err?.message ?? '').replace(/\s+/g, ' ').slice(0, 320),
    completedSuites: results.length,
  };
  console.error(JSON.stringify(failureDetail));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(Array.from(openClients, (c) => closeDb(c)));
  try {
    if (startIssuedProd && !stoppedProd) {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirProd, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
      stoppedProd = !fs.existsSync(path.join(dataDirProd, 'postmaster.pid'));
    } else {
      stoppedProd = true;
    }
    if (startIssuedStg && fs.existsSync(path.join(dataDir, 'postmaster.pid'))) {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']);
    }
    stoppedStg = !fs.existsSync(path.join(dataDir, 'postmaster.pid'));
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
      suitesPassed: results.filter((r) => r.status === 'PASS').length,
      totalSuites: 6,
      results,
      failureDetail,
      completed,
      stopped: stoppedStg && stoppedProd,
    };
    const outPath = hosted ? resolveSafe('bukti-sl10-rc8-pg16.json', false) : path.join(runDir, 'hasil-sl10-rc8.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(report));
    if (hosted) {
      if (completed && report.suitesPassed === 6) {
        console.log('::notice title=SL10_RC8_PG16_SUMMARY::' + JSON.stringify({
          suitesPassed: report.suitesPassed,
          totalSuites: 6,
          postgresVersion: pgVersionOut,
        }));
      } else {
        console.log('::error title=SL10_RC8_PG16_FAIL::' + JSON.stringify({
          failureDetail,
          suitesPassed: report.suitesPassed,
        }));
      }
    }
  }
  if (!(stoppedStg && stoppedProd)) process.exitCode = 1;
}
