#!/usr/bin/env node
/**
 * KUSUMA ASSESSMENT — SL11 / RC11 Real PostgreSQL 16 CI Verification Suite
 *
 * Exercises ACTUAL PostgreSQL 16 (Ubuntu 24.04 GitHub Actions) and REAL RC11
 * compiled server + SQL 0029 + RC11 session-core seeder/window/topology modules.
 *
 * Mandatory coverage:
 *  - Fresh 49-step staging migration (APPROVED_MIGRATION_MANIFEST)
 *  - Fresh 49-step production-manifest migration on isolated synthetic cluster (16/mas_v4_prod)
 *  - Upgrade L42P-R2 (42 steps) -> 49 steps preserving pre-existing data
 *  - Upgrade L48 (48 steps) -> 49 steps preserving pre-existing data
 *  - Actual RC11 fixture topology & window validation across ALL 10 approved load profiles
 *    (Ramp100, Ramp250, Ramp427, Ramp500, Ramp750, Ramp850, Ramp1000, Mixed1000,
 *     StudentOnly1000, Endurance7200s) + Operational12Room
 *  - Midnight & Asia/Jakarta date-boundary regression + exact exam_sessions_check regression
 *  - Actual Admin (rpc_get_admin_monitoring_snapshot) & Pengawas (rpc_get_proctor_room_snapshot)
 *    RPCs matching exact frontend request contracts
 *  - Real RBAC & cross-room 403 denial + internal-only rpc_verify_monitoring_scope 403 denial
 *  - Cache MISS, HIT, single-flight COALESCED, invalidation, and stale-in-flight race protection
 *  - Actual authorized incident-history pagination (rpc_get_attempt_violation_history)
 *  - Representative EXPLAIN (ANALYZE, BUFFERS) on synthetic 12-room / 360-student dataset
 *  - Student answer persistence & submission integrity (start -> save batch -> submit -> fail-closed)
 *
 * Outputs sanitized bukti-sl11-rc11-pg16.json.
 */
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
import { MonitoringProjectionCache } from '../../apps/server/dist/monitoring/projectionCache.js';
import {
  RC11_RELEASE_PIN,
  computeSyntheticExamSessionWindow,
  resolveProfileStageCounts,
  resolveSyntheticRoomTopology,
} from './sl10-rc11-r1-session-core.mjs';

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
const runDir = resolveSafe(path.join(directory, '.pg16-sl11-rc11-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster-staging');
const dataDirProd = path.join(runDir, 'cluster-prod');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-rc11-media-'));
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres-staging.log');
const pgLogProd = path.join(runDir, 'postgres-prod.log');
const port = 55438;
const portProd = 55439;
const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};

const cmd = (exe, args) => execFileAsync(exe, args, { cwd: root, env: cleanEnv, windowsHide: true, timeout: 60_000 });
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
    application_name: 'kusuma-sl11-rc11-pg16',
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
  const ver = await verifyDatabaseLedgerAgainstManifest(boot, {
    requireComplete: limit === manifest.length,
    manifest: manifest.slice(0, limit),
  });
  assert.equal(ver.appliedCount, limit);
  return { boot, migrator, items };
}

const evidence = {
  suite: 'SL11-RC11-PG16-CI',
  releaseId: RC11_RELEASE_PIN.releaseId,
  revision,
  hosted,
  executedAt: new Date().toISOString(),
  pgVersion: null,
  checks: {},
  explainPlans: {},
  passed: false,
  failureDetail: null,
};

let startIssuedStg = false;
let startIssuedProd = false;
let stoppedStg = false;
let stoppedProd = false;
let runtimePool = null;
let app = null;

try {
  fs.mkdirSync(runDir, { recursive: true });
  cleanEnv.TEMP = runDir;
  cleanEnv.TMP = runDir;

  const initCluster = async (dir) => {
    fs.writeFileSync(passFile, pgPassword + '\n', { flag: 'wx', mode: 0o600 });
    try {
      await cmd(pgExe('initdb'), [
        '-D', dir, '-U', 'postgres', '-A', 'scram-sha-256',
        '--pwfile=' + passFile, '--locale=C', '--encoding=UTF8',
      ]);
    } finally {
      if (fs.existsSync(passFile)) fs.unlinkSync(passFile);
    }
  };

  await initCluster(dataDir);
  startIssuedStg = true;
  await cmd(pgExe('pg_ctl'), [
    'start', '-D', dataDir, '-l', pgLog, '-w', '-t', '25',
    '-o', `-h 127.0.0.1 -p ${port} -c unix_socket_directories='' -c max_connections=40 -c shared_buffers=32MB`,
  ]);

  const probe = await connectDb(port, 'postgres', 'postgres', pgPassword);
  evidence.pgVersion = (await probe.query('SHOW server_version;')).rows[0].server_version;
  assert.match(evidence.pgVersion, /^16\./, `Expected PG 16, got ${evidence.pgVersion}`);
  await closeDb(probe);

  // ---------------------------------------------------------------------------
  // 1. Fresh 49-step Staging, Fresh 49-step Production, L42->49 & L48->49 Upgrades
  // ---------------------------------------------------------------------------
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 49);
  assert.equal(PRODUCTION_MIGRATION_MANIFEST.length, 49);

  const expectedStg49 = '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86';
  const expectedProd49 = '13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8';
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST), expectedStg49);
  assert.equal(computeLedgerPrefixDigest(PRODUCTION_MIGRATION_MANIFEST), expectedProd49);

  const mainDbName = 'mas_v4_sl2_test_rc11_main';
  const mainCtx = await bootstrapDatabase(port, mainDbName, APPROVED_MIGRATION_MANIFEST, 49);

  // Upgrade L42 -> 49 and L48 -> 49 preserving existing data
  for (const startStep of [42, 48]) {
    const upgDb = `mas_v4_sl2_test_rc11_upg${startStep}`;
    const upg = await bootstrapDatabase(port, upgDb, APPROVED_MIGRATION_MANIFEST, startStep);
    const seedAttId = randomUUID();
    await upg.boot.query(`
      INSERT INTO public.students (id_siswa, nama, kelas, username, credential_state)
      VALUES ('SIS-RC11-UPG-${startStep}', 'Siswa Upgrade RC11', 'X-1', 'sis_rc11_upg_${startStep}', 'ACTIVE');
      INSERT INTO public.question_packages (paket_id, nama_paket, mapel, mode_default)
      VALUES ('PKT-RC11-UPG-${startStep}', 'Paket Upgrade RC11', 'MTK', 'PRACTICE');
      INSERT INTO public.exam_attempts (id, attempt_code, mode, paket_id, id_siswa, status)
      VALUES ('${seedAttId}', 'ATT-RC11-UPG-${startStep}', 'PRACTICE', 'PKT-RC11-UPG-${startStep}', 'SIS-RC11-UPG-${startStep}', 'IN_PROGRESS');
      INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, revision)
      VALUES ('${seedAttId}', 'SOAL-UPG-1', '{"selected":"A"}', 'A', 3);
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
    const preserved = (await upg.boot.query(
      'SELECT legacy_answer, revision FROM public.exam_answers WHERE attempt_id = $1;',
      [seedAttId]
    )).rows[0];
    assert.equal(preserved.legacy_answer, 'A');
    assert.equal(preserved.revision, 3);
    await closeDb(upg.migrator);
    await closeDb(upg.boot);
  }

  // Isolated production-manifest bootstrap (16/mas_v4_prod)
  await initCluster(dataDirProd);
  fs.appendFileSync(path.join(dataDirProd, 'postgresql.conf'), "\ncluster_name = '16/mas_v4_prod'\n", 'utf8');
  startIssuedProd = true;
  await cmd(pgExe('pg_ctl'), [
    'start', '-D', dataDirProd, '-l', pgLogProd, '-w', '-t', '25',
    '-o', `-h 127.0.0.1 -p ${portProd} -c unix_socket_directories='' -c max_connections=15 -c shared_buffers=24MB`,
  ]);
  const prodCtx = await bootstrapDatabase(portProd, 'mas_v4_prod', PRODUCTION_MIGRATION_MANIFEST, 49);
  const prodIdent = (await prodCtx.boot.query(
    'SELECT environment_class, database_name, allow_synthetic_fixtures FROM mas_meta.environment_identity WHERE singleton_id = 1;'
  )).rows[0];
  assert.equal(prodIdent.environment_class, 'MAS_V4_PRODUCTION');
  assert.equal(prodIdent.database_name, 'mas_v4_prod');
  assert.equal(prodIdent.allow_synthetic_fixtures, false);
  await closeDb(prodCtx.migrator);
  await closeDb(prodCtx.boot);
  await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirProd, '-m', 'fast', '-w', '-t', '15']);
  stoppedProd = true;

  evidence.checks.migrationsAndUpgrades49 = {
    status: 'PASS',
    stagingDigest49: expectedStg49,
    productionDigest49: expectedProd49,
    upgradesVerified: ['L42->L49', 'L48->L49'],
  };

  // ---------------------------------------------------------------------------
  // 2. Actual RC11 Fixture Seeder Profiles (ALL 11 Profiles) & Midnight Regression
  // ---------------------------------------------------------------------------
  const mig = mainCtx.migrator;
  const periodId = (await mig.query('SELECT period_id FROM public.exam_periods WHERE is_current = TRUE LIMIT 1;')).rows[0].period_id;

  const all11Profiles = [
    'Ramp100', 'Ramp250', 'Operational12Room', 'Ramp427', 'Ramp500',
    'Ramp750', 'Ramp850', 'Ramp1000', 'Mixed1000', 'StudentOnly1000', 'Endurance7200s',
  ];
  const midnightTimestamps = [
    { label: '2055WIB', iso: '2026-12-08T13:55:00Z' },
    { label: '2332WIB_Crash', iso: '2026-12-08T16:32:35Z' },
    { label: '2355WIB', iso: '2026-12-08T16:55:00Z' },
    { label: '235959WIB', iso: '2026-12-08T16:59:59Z' },
    { label: '0000WIB', iso: '2026-12-08T17:00:00Z' },
    { label: '000130WIB', iso: '2026-12-08T17:01:30Z' },
    { label: '0730WIB', iso: '2026-12-09T00:30:00Z' },
  ];

  let profileCasesPassed = 0;
  for (const prof of all11Profiles) {
    const counts = resolveProfileStageCounts(prof);
    const topo = resolveSyntheticRoomTopology({ students: counts.students, proctors: counts.proctors });
    assert.ok(topo.physicalRoomCount >= 1 && topo.groupRooms.length >= 1, `Invalid topology for ${prof}`);
    const durSec = prof === 'Endurance7200s' ? 7200 : 300;
    for (const ts of midnightTimestamps) {
      const w = computeSyntheticExamSessionWindow({ nowMs: Date.parse(ts.iso), workloadSec: durSec });
      const sid = `SYN-${prof}-${ts.label}`;
      await mig.query(
        `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
         VALUES ($1, $1, $2, $3::date, $4::time, $5::time, $6, 'SYN123', FALSE, 'AKTIF', $7);`,
        [sid, `${prof} ${ts.label}`, w.tanggal, w.jamMulai, w.jamSelesai, w.durasiMenit, periodId]
      );
      await mig.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sid]);
      profileCasesPassed += 1;
    }
  }

  // Negative check: confirm exam_sessions_check actually rejects jam_selesai < jam_mulai
  await assert.rejects(
    mig.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ('SYN-BAD-CHK', 'SYN-BAD-CHK', 'Bad Window', '2026-12-08', '23:30:35', '02:32:35', 180, 'BAD123', FALSE, 'AKTIF', $1);`,
      [periodId]
    ),
    (err) => err && (err.constraint === 'exam_sessions_check' || err.code === '23514')
  );

  evidence.checks.fixtureProfilesAndMidnight = {
    status: 'PASS',
    profilesVerified: all11Profiles.length,
    midnightMatrixCasesPassed: profileCasesPassed,
    negativeConstraintConfirmed: 'exam_sessions_check',
  };

  // ---------------------------------------------------------------------------
  // 3. Seed 12 Physical Rooms (360 Synthetic Students) + Actors & Real Fastify App
  // ---------------------------------------------------------------------------
  const PASS_ALL = 'Rc11Pg16-' + randomBytes(8).toString('base64url');
  const pwHash = await hashPasswordArgon2id(PASS_ALL);
  const admUuid = randomUUID();
  const pgw1Uuid = randomUUID();
  const pgw2Uuid = randomUUID();
  const stu1Uuid = randomUUID();
  const SESI = 'RC11-SESI-01';
  const SESI_TOK = 'RC1199';
  const PKG = 'RC11-PKT-MTK';

  await mig.query('BEGIN');
  for (const [id, mail] of [
    [admUuid, 'rc11-adm@example.invalid'],
    [pgw1Uuid, 'rc11-pgw1@example.invalid'],
    [pgw2Uuid, 'rc11-pgw2@example.invalid'],
    [stu1Uuid, 'rc11-stu1@example.invalid'],
  ]) {
    await mig.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
       VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [id, mail, pwHash]
    );
  }
  await mig.query(
    `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
     ($1, 'ADMIN', 'RC11-ADM', TRUE, FALSE),
     ($2, 'PENGAWAS', 'RC11-PGW1', TRUE, FALSE),
     ($3, 'PENGAWAS', 'RC11-PGW2', TRUE, FALSE),
     ($4, 'SISWA', 'RC11-S0001', TRUE, FALSE);`,
    [admUuid, pgw1Uuid, pgw2Uuid, stu1Uuid]
  );
  await mig.query(
    `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES
     ($1, 'RC11-PGW1', 'Pengawas R01', 'rc11_pgw1', 'AKTIF', 'ACTIVE', FALSE, TRUE, '{}'::text[]),
     ($2, 'RC11-PGW2', 'Pengawas R02', 'rc11_pgw2', 'AKTIF', 'ACTIVE', FALSE, TRUE, '{}'::text[]);`,
    [pgw1Uuid, pgw2Uuid]
  );

  const liveWin = computeSyntheticExamSessionWindow({ nowMs: Date.now(), workloadSec: 600 });
  await mig.query(
    `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id)
     VALUES ($1, 'Paket Matematika RC11', 'Matematika', $2, 'OFFICIAL', 'AKTIF', $3);`,
    [PKG, liveWin.durasiMenit, periodId]
  );
  await mig.query(
    `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, pembahasan, poin, status, option_shuffle_mode)
     VALUES ($1, 'RC11-Q1', 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 'Penjumlahan dasar', 100, 'AKTIF', 'AUTO');`,
    [PKG]
  );
  await mig.query(
    `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
     VALUES ($1, $1, 'Sesi 12 Ruang RC11', $2::date, $3::time, $4::time, $5, $6, FALSE, 'AKTIF', $7);`,
    [SESI, liveWin.tanggal, liveWin.jamMulai, liveWin.jamSelesai, liveWin.durasiMenit, SESI_TOK, periodId]
  );

  for (let r = 1; r <= 12; r++) {
    const rid = `RC11-R${String(r).padStart(2, '0')}`;
    const prId = `RC11-PR${String(r).padStart(2, '0')}`;
    await mig.query(
      `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status)
       VALUES ($1, $2, $3, $1, $4, 30, 'AKTIF');`,
      [prId, periodId, 9600 + r, `Ruang Fisik ${String(r).padStart(2, '0')}`]
    );
    await mig.query(
      `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, nama_ruang_fisik, period_id, group_slot, status)
       VALUES ($1, $1, $2, 30, $3, $4, $5, 'A', 'AKTIF');`,
      [rid, `Kelompok ${r}A`, prId, `Ruang Fisik ${String(r).padStart(2, '0')}`, periodId]
    );
    await mig.query(
      `UPDATE public.physical_rooms SET group_a_ruang_id = $1 WHERE physical_room_id = $2;`,
      [rid, prId]
    );
    for (let s = 1; s <= 30; s++) {
      const idx = (r - 1) * 30 + s;
      const sid = `RC11-S${String(idx).padStart(4, '0')}`;
      const authId = idx === 1 ? stu1Uuid : null;
      await mig.query(
        `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'AKTIF', 'ACTIVE', $7, $8);`,
        [authId, sid, `2611${String(idx).padStart(4, '0')}`, `Peserta RC11 ${String(idx).padStart(4, '0')}`, `X-${r}`, `rc11_s${idx}`, rid, prId]
      );
      await mig.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, period_id)
         VALUES ($1, $2, $3, $4, 'Matematika', $5, 'AKTIF', $6);`,
        [`RC11-EP-${idx}`, SESI, sid, PKG, rid, periodId]
      );
    }
  }
  await mig.query(
    `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES
     ('RC11-ASG-01', $1, 'RC11-PGW1', 'RC11-R01', 'AKTIF', $2),
     ('RC11-ASG-02', $1, 'RC11-PGW2', 'RC11-R02', 'AKTIF', $2);`,
    [SESI, periodId]
  );
  await mig.query('COMMIT');

  // ---------------------------------------------------------------------------
  // 4. Boot Real Fastify App + Test Student Lifecycle + Violation Pagination +
  //    Monitoring RPCs + RBAC + Cache MISS/HIT/COALESCED/Invalidation + EXPLAIN
  // ---------------------------------------------------------------------------
  const serverConfig = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3111',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3111',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: String(port),
    MAS_DB_NAME: mainDbName,
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: rolePasswords.mas_app_runtime,
    MAS_TRUST_PROXY_HOPS: '1',
    MAS_MEDIA_ROOT: mediaRoot,
    MAS_MEDIA_DELIVERY: 'node-stream',
  });
  runtimePool = createRuntimePool(serverConfig.db);
  const mediaStore = new LocalMediaStore({ rootDir: mediaRoot });
  await mediaStore.init();
  app = buildApp({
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
  const rpc = (tok, fn, payload) =>
    app.inject({
      method: 'POST',
      url: `/api/database/rpc/${fn}`,
      headers: { authorization: `Bearer ${tok}` },
      payload,
    });

  const tokAdm = await login('RC11-ADM', 'ADMIN', 'rc11-adm-dev');
  const tokPgw1 = await login('RC11-PGW1', 'PENGAWAS', 'rc11-p1-dev');
  const tokPgw2 = await login('RC11-PGW2', 'PENGAWAS', 'rc11-p2-dev');
  const tokStu1 = await login('RC11-S0001', 'SISWA', 'rc11-s1-dev');

  // 4A. Student answer persistence & submission integrity
  const startRes = await rpc(tokStu1, 'rpc_start_official_exam', {
    p_sesi_id: SESI, p_paket_id: PKG, p_session_token: SESI_TOK,
    p_continuity_nonce: randomBytes(24).toString('base64url'), p_identity_confirmed: true,
  });
  assert.equal(startRes.statusCode, 200, startRes.body);
  const stuAttemptId = startRes.json().attempt_id;
  const resetGeneration = startRes.json().reset_generation ?? 0;
  assert.ok(stuAttemptId);

  const saveRes = await rpc(tokStu1, 'rpc_save_answer_batch', {
    p_attempt_id: stuAttemptId,
    p_reset_generation: resetGeneration,
    p_answers: [{ id_soal: 'RC11-Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }],
  });
  assert.equal(saveRes.statusCode, 200, saveRes.body);
  assert.equal(saveRes.json().saved, true);

  // Seed 5 synthetic violation logs for incident-history pagination test
  for (let i = 1; i <= 5; i++) {
    await mig.query(
      `INSERT INTO public.violation_logs (id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, mapel, ruang_id, jenis, tingkat, keterangan, tindakan, actor_role)
       VALUES ($1, $2, $3, $4, 'RC11-S0001', 'Peserta RC11 0001', 'X-1', 'Matematika', 'RC11-R01', 'TAB_SWITCH', 'SEDANG', $5, 'PERINGATAN', 'SISWA');`,
      [`RC11-VL-${i}`, stuAttemptId, SESI, PKG, `Simulasi kejadian ${i}`]
    );
  }

  // 4B. Incident-history pagination (ADMIN + assigned PENGAWAS R01 PASS; unassigned PENGAWAS R02 403)
  const vhAdmP1 = await rpc(tokAdm, 'rpc_get_attempt_violation_history', { p_attempt_id: stuAttemptId, p_limit: 2, p_offset: 0 });
  assert.equal(vhAdmP1.statusCode, 200, vhAdmP1.body);
  assert.equal(vhAdmP1.json().total, 5);
  assert.equal(vhAdmP1.json().logs.length, 2);
  assert.equal(vhAdmP1.json().has_more, true);

  const vhPgw1 = await rpc(tokPgw1, 'rpc_get_attempt_violation_history', { p_attempt_id: stuAttemptId, p_limit: 2, p_offset: 2 });
  assert.equal(vhPgw1.statusCode, 200, vhPgw1.body);
  assert.equal(vhPgw1.json().logs.length, 2);

  const vhPgw2Denied = await rpc(tokPgw2, 'rpc_get_attempt_violation_history', { p_attempt_id: stuAttemptId, p_limit: 2, p_offset: 0 });
  assert.equal(vhPgw2Denied.statusCode, 403);

  // 4C. Internal-only RPC denial + RBAC + cross-room denial
  assert.equal((await rpc(tokAdm, 'rpc_verify_monitoring_scope', { p_sesi_id: SESI, p_ruang_id: 'RC11-R01' })).statusCode, 403);
  assert.equal((await rpc(tokPgw1, 'rpc_get_admin_monitoring_snapshot', { p_sesi_id: SESI, p_limit: 50, p_offset: 0 })).statusCode, 403);
  assert.equal((await rpc(tokStu1, 'rpc_get_proctor_room_snapshot', { p_sesi_id: SESI, p_ruang_id: 'RC11-R01' })).statusCode, 403);
  assert.equal((await rpc(tokStu1, 'rpc_get_admin_monitoring_snapshot', { p_sesi_id: SESI, p_limit: 50, p_offset: 0 })).statusCode, 403);
  assert.equal((await rpc(tokPgw1, 'rpc_get_proctor_room_snapshot', { p_sesi_id: SESI, p_ruang_id: 'RC11-R02' })).statusCode, 403);

  // 4D. Proctor & Admin monitoring RPCs (exact frontend request contract) + Cache MISS -> HIT -> COALESCED -> Invalidation
  const pgwMiss = await rpc(tokPgw1, 'rpc_get_proctor_room_snapshot', { p_sesi_id: SESI, p_ruang_id: 'RC11-R01' });
  assert.equal(pgwMiss.statusCode, 200, pgwMiss.body);
  assert.equal(pgwMiss.headers['x-mas-monitoring-cache'], 'MISS');
  assert.equal(pgwMiss.json().participants.length, 30);

  const pgwHit = await rpc(tokPgw1, 'rpc_get_proctor_room_snapshot', { p_sesi_id: SESI, p_ruang_id: 'RC11-R01' });
  assert.equal(pgwHit.statusCode, 200);
  assert.equal(pgwHit.headers['x-mas-monitoring-cache'], 'HIT');

  const adminPayloadP1 = {
    p_sesi_id: SESI, p_physical_room_id: null, p_ruang_id: null,
    p_status_filter: 'ALL', p_search: null, p_limit: 50, p_offset: 0,
  };
  const admMiss = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayloadP1);
  assert.equal(admMiss.statusCode, 200, admMiss.body);
  assert.equal(admMiss.headers['x-mas-monitoring-cache'], 'MISS');
  assert.equal(admMiss.json().total_matching, 360);
  assert.equal(admMiss.json().participants.length, 50);

  const admHit = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayloadP1);
  assert.equal(admHit.statusCode, 200);
  assert.equal(admHit.headers['x-mas-monitoring-cache'], 'HIT');

  // Single-flight coalescing burst on fresh page 2 (offset=50)
  const adminPayloadP2 = { ...adminPayloadP1, p_offset: 50 };
  const burstRes = await Promise.all(
    Array.from({ length: 5 }, () => rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayloadP2))
  );
  const burstHeaders = burstRes.map((r) => {
    assert.equal(r.statusCode, 200);
    return r.headers['x-mas-monitoring-cache'];
  });
  assert.ok(burstHeaders.includes('COALESCED') || burstHeaders.includes('HIT'), `Expected coalescing/hit in burst: ${JSON.stringify(burstHeaders)}`);

  // Student submit -> triggers monitoring cache invalidation + verifies DB persistence & post-submit fail-closed
  const subRes = await rpc(tokStu1, 'rpc_submit_exam_attempt', { p_attempt_id: stuAttemptId });
  assert.equal(subRes.statusCode, 200, subRes.body);
  assert.equal(subRes.json().submitted, true);

  const postSubmitSave = await rpc(tokStu1, 'rpc_save_answer_batch', {
    p_attempt_id: stuAttemptId,
    p_reset_generation: resetGeneration,
    p_answers: [{ id_soal: 'RC11-Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 2, source: 'CLIENT_AUTOSAVE' }],
  });
  assert.equal(postSubmitSave.statusCode, 200);
  assert.equal(postSubmitSave.json().saved, false);

  const dbAttemptRow = (await mig.query('SELECT status FROM public.exam_attempts WHERE id = $1;', [stuAttemptId])).rows[0];
  const dbAnswerRow = (await mig.query('SELECT legacy_answer FROM public.exam_answers WHERE attempt_id = $1 AND id_soal = $2;', [stuAttemptId, 'RC11-Q1'])).rows[0];
  assert.equal(dbAttemptRow.status, 'SUBMITTED');
  assert.equal(dbAnswerRow.legacy_answer, 'B');

  // Cache invalidation after submit: next Admin monitoring call must MISS and reflect completed=1
  const admAfterSubmit = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayloadP1);
  assert.equal(admAfterSubmit.statusCode, 200);
  assert.equal(admAfterSubmit.headers['x-mas-monitoring-cache'], 'MISS');
  assert.equal(admAfterSubmit.json().summary.completed, 1);

  // Stale-in-flight race protection check on real compiled MonitoringProjectionCache
  const raceCache = new MonitoringProjectionCache({ ttlMs: 3000 });
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const slowRead = raceCache.getOrLoad({
    key: 'race-test',
    tags: ['session:' + SESI],
    loader: async () => { await slowGate; return { v: 'stale' }; },
  });
  raceCache.invalidateTag('session:' + SESI);
  releaseSlow();
  await slowRead;
  const freshAfterRace = await raceCache.getOrLoad({
    key: 'race-test',
    tags: ['session:' + SESI],
    loader: async () => ({ v: 'fresh' }),
  });
  assert.equal(freshAfterRace.cacheStatus, 'MISS');
  assert.deepEqual(freshAfterRace.value, { v: 'fresh' });

  // 4E. Representative EXPLAIN (ANALYZE, BUFFERS) on 12-room / 360-student dataset
  await mig.query('BEGIN');
  await mig.query(`SELECT set_config('request.jwt.claims', $1, true);`, [JSON.stringify({ sub: admUuid, role: 'ADMIN' })]);
  const expAdmin = await mig.query(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT public.rpc_get_admin_monitoring_snapshot($1, NULL, NULL, 'ALL', NULL, 50, 0);`,
    [SESI]
  );
  const expProctor = await mig.query(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT public.rpc_get_proctor_room_snapshot($1, 'RC11-R01');`,
    [SESI]
  );
  await mig.query('COMMIT');
  evidence.explainPlans.adminMonitoringMs = expAdmin.rows[0]['QUERY PLAN'][0]['Execution Time'];
  evidence.explainPlans.proctorSnapshotMs = expProctor.rows[0]['QUERY PLAN'][0]['Execution Time'];

  evidence.checks.monitoringRbacCacheAndStudentIntegrity = {
    status: 'PASS',
    internalScopeRpcDenied: 403,
    proctorAdminRpcDenied: 403,
    proctorCrossRoomDenied: 403,
    studentMonitoringDenied: 403,
    violationHistoryTotal: 5,
    violationHistoryCrossRoomDenied: 403,
    proctorCacheSequence: [pgwMiss.headers['x-mas-monitoring-cache'], pgwHit.headers['x-mas-monitoring-cache']],
    adminCacheSequence: [admMiss.headers['x-mas-monitoring-cache'], admHit.headers['x-mas-monitoring-cache'], admAfterSubmit.headers['x-mas-monitoring-cache']],
    singleFlightBurstHeaders: burstHeaders,
    staleInFlightProtected: true,
    studentAttemptSubmittedAndPersisted: true,
    postSubmitWriteFailedClosed: true,
  };

  evidence.passed = true;
} catch (err) {
  evidence.failureDetail = String(err?.stack || err?.message || err);
  throw err;
} finally {
  if (app) await app.close().catch(() => undefined);
  if (runtimePool) await runtimePool.end().catch(() => undefined);
  for (const c of Array.from(openClients)) await closeDb(c);
  if (startIssuedProd && !stoppedProd) {
    await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirProd, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
  }
  if (startIssuedStg && !stoppedStg) {
    await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
  }
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.rmSync(mediaRoot, { recursive: true, force: true });
  fs.writeFileSync(path.join(root, 'bukti-sl11-rc11-pg16.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
}

console.log(JSON.stringify(evidence, null, 2));
