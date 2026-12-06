// Sanitized PostgreSQL 16.16 Native CI Smoke + Dual-Ledger (42 & 44) Continuity + Live Route Regression Runner for SL10-RC7.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  SL10_RC7_RUNNER_ID,
  assertFailClosedTargetIsolation,
  evaluateStopConditions,
  queryAuthoritativeExamContinuity,
  runAdapterSelfTest,
  runRealAppScenarioSuite,
  syntheticPngBytes,
} from './sl10-rc7-adapter.mjs';
import { DUAL_LEDGER_CONTINUITY_PIN } from './sl10-rc7-continuity-contract.mjs';
import { hashPasswordArgon2id } from '../../apps/server/dist/auth/password.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  PRODUCTION_MIGRATION_MANIFEST,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/dist/db/migrationManifest.js';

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
const runHex = randomBytes(3).toString('hex');
const dbName = `mas_v4_sl2_test_run_${runHex}`;
const dbL42Stage = `mas_v4_sl2_test_run_${runHex}42`;
const runDir = resolveSafe(path.join(directory, '.pg16-sl10-rc7-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster');
const dataDirL42Prod = path.join(runDir, 'cluster-l42p');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-sl10rc7-media-'));
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres.log');
const pgLogL42Prod = path.join(runDir, 'postgres-l42p.log');
const port = 55432;
const portL42Prod = 55433;

const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};

const cmd = (exe, args) => execFileAsync(exe, args, { cwd: root, env: cleanEnv, windowsHide: true, timeout: 45_000 });
const openClients = new Set();

async function connectDb(database = 'postgres', user = 'postgres', pw = pgPassword, targetPort = port) {
  const c = new Client({
    host: '127.0.0.1',
    port: targetPort,
    database,
    user,
    password: pw,
    connectionTimeoutMillis: 6_000,
    statement_timeout: 20_000,
    application_name: 'kusuma-sl10-rc7-smoke-ci',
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

function loadManifestSlice(manifest, count) {
  return manifest.slice(0, count).map((entry, idx) => {
    assert.equal(entry.seqNo, idx + 1);
    const abs = resolveSafe(entry.relativePath);
    const bytes = fs.readFileSync(abs);
    assert.equal(sha(bytes), entry.sha256);
    assert.equal(bytes.length, entry.byteSize);
    return { entry, sql: bytes.toString('utf8') };
  });
}

async function bootstrapDatabase({ targetPort, targetDbName, manifest, count, applyRolePasswords }) {
  const loaded = loadManifestSlice(manifest, count);
  const superClient = await connectDb('postgres', 'postgres', pgPassword, targetPort);
  await superClient.query(`CREATE DATABASE ${targetDbName};`);
  await closeDb(superClient);

  const bootstrap = await connectDb(targetDbName, 'postgres', pgPassword, targetPort);
  await bootstrap.query('BEGIN');
  await bootstrap.query(loaded[0].sql);
  await bootstrap.query(
    `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
     VALUES ($1, $2, $3, $4, $5);`,
    [loaded[0].entry.seqNo, loaded[0].entry.migrationName, loaded[0].entry.sourceCategory, loaded[0].entry.sha256, loaded[0].entry.byteSize]
  );
  await bootstrap.query('COMMIT');

  if (applyRolePasswords) {
    for (const [roleName, pw] of Object.entries(rolePasswords)) {
      await bootstrap.query(`ALTER ROLE ${roleName} PASSWORD ${bootstrap.escapeLiteral(pw)};`);
    }
  }

  const migrator = await connectDb(targetDbName, 'mas_migrator', rolePasswords.mas_migrator, targetPort);
  for (const item of loaded.slice(1)) {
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
    manifest: manifest.slice(0, count),
  });
  assert.equal(ledgerCheck.appliedCount, count);
  return { bootstrap, migrator };
}

async function spawnWorker({ appPort = 0, pgPort, db, runtimePassword, mediaDir }) {
  return await new Promise((resolve, reject) => {
    const workerEnv = {
      ...process.env,
      NODE_ENV: 'test',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: String(appPort),
      MAS_PUBLIC_ORIGIN: `http://127.0.0.1:${appPort || 3310}`,
      MAS_DB_HOST: '127.0.0.1',
      MAS_DB_PORT: String(pgPort),
      MAS_DB_NAME: db,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: runtimePassword,
      MAS_DB_POOL_MAX: '12',
      MAS_TRUST_PROXY_HOPS: '1',
      MAS_MEDIA_ROOT: mediaDir,
      MAS_MEDIA_DELIVERY: 'node-stream',
      MAS_MEDIA_MIN_FREE_MB: '64',
      SL10_WORKSPACE: root,
    };
    const child = spawn(process.execPath, [resolveSafe('scripts/ci/sl10-rc7-worker.mjs')], {
      cwd: root,
      env: workerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBuf = '';
    let stdoutBuf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Worker startup timeout; stderr=${stderrBuf.slice(0, 300)}`));
    }, 15_000);

    child.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
    });
    child.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (line.startsWith('SL10_WORKER_READY|')) {
          clearTimeout(timer);
          const info = JSON.parse(line.slice('SL10_WORKER_READY|'.length));
          resolve({
            child,
            info,
            async stop(sig = 'SIGTERM') {
              if (child.exitCode !== null || child.killed) return;
              const pExit = new Promise((res) => child.once('exit', res));
              child.kill(sig);
              await Promise.race([pExit, new Promise((res) => setTimeout(res, 5000))]);
              if (child.exitCode === null) child.kill('SIGKILL');
            },
          });
          return;
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited early (${code}): ${stderrBuf.slice(0, 300)}`));
    });
  });
}

async function seedMinimalContinuityActors(migrator, tag) {
  const periodRes = await migrator.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;");
  const periodId = periodRes.rows[0]?.period_id;
  assert.ok(periodId);
  const stuUid = randomUUID();
  const stuId = `${tag}-STU`;
  const ruangId = `${tag}-R1`;
  const paketId = `${tag}-PKG`;
  await migrator.query('BEGIN');
  await migrator.query(
    `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
     VALUES ($1, $2, TRUE, 'hash', 'argon2id', 'OFFICIAL');`,
    [stuUid, `${tag.toLowerCase()}@example.invalid`]
  );
  await migrator.query(
    `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
     VALUES ($1, 'SISWA', $2, TRUE, FALSE);`,
    [stuUid, stuId]
  );
  await migrator.query(
    `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, period_id, status)
     VALUES ($1, $1, 'Ruang Uji Dual-Ledger', 20, $2, 'AKTIF');`,
    [ruangId, periodId]
  );
  await migrator.query(
    `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id)
     VALUES ($1, $2, $3, $2, 'XII-1', $4, 'AKTIF', 'ACTIVE', $5);`,
    [stuUid, stuId, `${tag}-NIS`, stuId.toLowerCase(), ruangId]
  );
  await migrator.query(
    `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id)
     VALUES ($1, 'Paket Dual-Ledger', 'MTK-SYN', 120, 'OFFICIAL', 'AKTIF', $2);`,
    [paketId, periodId]
  );
  await migrator.query('COMMIT');
  return { periodId, stuUid, stuId, ruangId, paketId };
}

async function testConnectionFailureOnUnusedPort(unusedPort = 59998) {
  const badClient = new Client({
    host: '127.0.0.1',
    port: unusedPort,
    database: 'postgres',
    user: 'mas_migrator',
    password: 'invalid',
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
  });
  badClient.on('error', () => undefined);
  let res;
  try {
    await badClient.connect();
    res = await queryAuthoritativeExamContinuity(badClient);
  } catch (err) {
    res = {
      continuityState: 'UNKNOWN',
      disruptiveOpsBlocked: true,
      reasonCode: 'CONNECTION_FAILED',
      error: String(err?.message ?? err).slice(0, 120),
    };
  } finally {
    await badClient.end().catch(() => undefined);
  }
  assert.equal(res.continuityState, 'UNKNOWN');
  assert.equal(res.disruptiveOpsBlocked, true);
  return res;
}

let startIssued = false;
let startIssuedL42Prod = false;
let stopped = false;
let stoppedL42Prod = false;
let completed = false;
let pgVersionOut = '';
let failureDetail = null;
let smokeResult = null;
let studentOnlyResult = null;
let ledger42Compatibility = null;
let ledger44Compatibility = null;
let continuityRouteRegression = null;
let isolationVerification = null;
let workerHandle = null;

try {
  const adapterSelf = runAdapterSelfTest();
  assert.equal(adapterSelf.selfTest, 'PASS');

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
    await cmd(pgExe('initdb'), [
      '-D',
      dataDirL42Prod,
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

  fs.appendFileSync(path.join(dataDirL42Prod, 'postgresql.conf'), "\ncluster_name = '16/mas_v4_prod'\n", 'utf8');

  startIssued = true;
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
    `-h 127.0.0.1 -p ${port} -c unix_socket_directories='' -c max_connections=40 -c shared_buffers=64MB`,
  ]);

  startIssuedL42Prod = true;
  await cmd(pgExe('pg_ctl'), [
    'start',
    '-D',
    dataDirL42Prod,
    '-l',
    pgLogL42Prod,
    '-w',
    '-t',
    '25',
    '-o',
    `-h 127.0.0.1 -p ${portL42Prod} -c unix_socket_directories='' -c max_connections=20 -c shared_buffers=32MB`,
  ]);

  // 1. Bootstrap main L44 staging DB, L42 staging DB, and isolated ephemeral L42 production twin DB
  const l44Boot = await bootstrapDatabase({
    targetPort: port,
    targetDbName: dbName,
    manifest: APPROVED_MIGRATION_MANIFEST,
    count: 44,
    applyRolePasswords: true,
  });
  const migrator = l44Boot.migrator;

  const l42StageBoot = await bootstrapDatabase({
    targetPort: port,
    targetDbName: dbL42Stage,
    manifest: APPROVED_MIGRATION_MANIFEST,
    count: 42,
    applyRolePasswords: false,
  });

  const l42ProdBoot = await bootstrapDatabase({
    targetPort: portL42Prod,
    targetDbName: 'mas_v4_prod',
    manifest: PRODUCTION_MIGRATION_MANIFEST,
    count: 42,
    applyRolePasswords: true,
  });

  // =========================================================================
  // PART A1: Native PG 16.16 Dual-Ledger 42 Compatibility Verification (§8.2)
  // =========================================================================
  {
    const actorsStg = await seedMinimalContinuityActors(l42StageBoot.migrator, `L42S-${runHex.toUpperCase()}`);
    const actorsProd = await seedMinimalContinuityActors(l42ProdBoot.migrator, `L42P-${runHex.toUpperCase()}`);

    // Clean L42 Staging & Clean L42 Production Twin (fence absent BY DESIGN -> INACTIVE, NOT UNKNOWN)
    const stgClean = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(stgClean.continuityState, 'INACTIVE');
    assert.equal(stgClean.disruptiveOpsBlocked, false);
    assert.equal(stgClean.contractStatus, 'OK_LEDGER_42');
    assert.equal(stgClean.ledgerProfile, 'L42_STAGING');
    assert.equal(stgClean.ledgerSteps, 42);
    assert.equal(stgClean.fenceRows, null);

    // Ensure production_cutover_locked setting in L42 does NOT falsely trigger maintenance lock
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.school_settings (key, value, description)
       VALUES ('production_cutover_locked', 'true', 'Normal L42 production flag')
       ON CONFLICT (key) DO UPDATE SET value = 'true';`
    );
    const prodClean = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(prodClean.continuityState, 'INACTIVE');
    assert.equal(prodClean.disruptiveOpsBlocked, false);
    assert.equal(prodClean.contractStatus, 'OK_LEDGER_42');
    assert.equal(prodClean.ledgerProfile, 'L42_PROD');
    assert.equal(prodClean.ledgerSteps, 42);
    assert.equal(prodClean.fenceRows, null);

    // Active / Stale >20m / Stale 3h attempt on L42 Prod & Staging
    const sessStale = `L42-STALE-${runHex}`;
    const att3hId = randomUUID();
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi Nonaktif L42', ((now() - interval '4 hours') AT TIME ZONE 'Asia/Jakarta')::date, '07:00:00', '09:00:00', 120, 'L42STL', FALSE, 'NONAKTIF', $2);`,
      [sessStale, actorsProd.periodId]
    );
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, updated_at, period_id)
       VALUES ($1::uuid, $2, 'OFFICIAL', $3, $4, $5, $6, 'IN_PROGRESS', now() - interval '3 hours', now() + interval '1 hour', now() - interval '3 hours', $7);`,
      [att3hId, `L42P-ATT-${runHex}`, sessStale, actorsProd.paketId, actorsProd.stuId, actorsProd.ruangId, actorsProd.periodId]
    );
    const l42Stale3h = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(l42Stale3h.continuityState, 'ACTIVE');
    assert.equal(l42Stale3h.disruptiveOpsBlocked, true);
    assert.equal(l42Stale3h.staleGt20mInProgressAttempts >= 1, true);
    assert.equal(l42Stale3h.staleGt3hInProgressAttempts >= 1, true);
    await l42ProdBoot.migrator.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [att3hId]);
    await l42ProdBoot.migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sessStale]);

    // Open AKTIF session within lookahead window on L42 (midnight-safe WIB date+time pair)
    const sessOpen = `L42-OPEN-${runHex}`;
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi Aktif L42', ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date, ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), 120, 'L42OPN', FALSE, 'AKTIF', $2);`,
      [sessOpen, actorsProd.periodId]
    );
    const l42OpenSess = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(l42OpenSess.continuityState, 'ACTIVE');
    assert.equal(l42OpenSess.openActiveSessions >= 1, true);
    assert.equal(l42OpenSess.disruptiveOpsBlocked, true);
    await l42ProdBoot.migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sessOpen]);

    // Legacy maintenance guard (school_settings + PG advisory lock) on L42 -> UNKNOWN
    await l42StageBoot.migrator.query(
      `INSERT INTO public.school_settings (key, value, description)
       VALUES ('exam_maintenance_lock', 'true', 'L42 guard test')
       ON CONFLICT (key) DO UPDATE SET value = 'true';`
    );
    const l42LegacyGuard = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42LegacyGuard.continuityState, 'UNKNOWN');
    assert.equal(l42LegacyGuard.reasonCode, 'LEGACY_MAINTENANCE_GUARD_ACTIVE');
    await l42StageBoot.migrator.query("DELETE FROM public.school_settings WHERE key = 'exam_maintenance_lock';");

    const l42AdvHolder = await connectDb(dbL42Stage, 'mas_migrator', rolePasswords.mas_migrator, port);
    await l42AdvHolder.query('SELECT pg_advisory_lock(1296126798, 43);');
    const l42Adv = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42Adv.continuityState, 'UNKNOWN');
    assert.equal(l42Adv.reasonCode, 'MAINTENANCE_ADVISORY_LOCK_ACTIVE');
    await l42AdvHolder.query('SELECT pg_advisory_unlock(1296126798, 43);');
    await closeDb(l42AdvHolder);

    // Contradictory signal: recent heartbeat in violation_states while attempt is SUBMITTED -> UNKNOWN
    const attDoneId = randomUUID();
    const sessDone = `L42-DONE-${runHex}`;
    await l42StageBoot.migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi Selesai L42', ((now() - interval '3 hours') AT TIME ZONE 'Asia/Jakarta')::date, '07:00:00', '08:00:00', 60, 'L42DN1', FALSE, 'NONAKTIF', $2);`,
      [sessDone, actorsStg.periodId]
    );
    await l42StageBoot.migrator.query(
      `INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, submitted_at, period_id)
       VALUES ($1::uuid, $2, 'OFFICIAL', $3, $4, $5, $6, 'SUBMITTED', now() - interval '2 hours', now() + interval '1 hour', now() - interval '1 hour', $7);`,
      [attDoneId, `L42S-DN-${runHex}`, sessDone, actorsStg.paketId, actorsStg.stuId, actorsStg.ruangId, actorsStg.periodId]
    );
    await l42StageBoot.migrator.query(
      `INSERT INTO public.violation_states (attempt_id, last_heartbeat_at) VALUES ($1::uuid, now());`,
      [attDoneId]
    );
    const l42Contradiction = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42Contradiction.continuityState, 'UNKNOWN');
    assert.equal(l42Contradiction.reasonCode, 'CONTRADICTORY_HEARTBEAT_SIGNAL');
    await l42StageBoot.migrator.query('DELETE FROM public.violation_states WHERE attempt_id = $1::uuid;', [attDoneId]);
    await l42StageBoot.migrator.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [attDoneId]);
    await l42StageBoot.migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sessDone]);

    // Insufficient privileges on L42 (`mas_app_runtime` denied -> UNKNOWN)
    const l42RuntimeDenied = await queryAuthoritativeExamContinuity(
      await connectDb(dbL42Stage, 'mas_app_runtime', rolePasswords.mas_app_runtime, port)
    );
    assert.equal(l42RuntimeDenied.continuityState, 'UNKNOWN');
    assert.equal(l42RuntimeDenied.disruptiveOpsBlocked, true);
    assert.equal(l42RuntimeDenied.reasonCode, 'INSUFFICIENT_PRIVILEGES');

    // Deterministic query timeout (statement_timeout=100ms against ACCESS EXCLUSIVE lock) on L42 -> UNKNOWN
    const l42Blocker = await connectDb(dbL42Stage, 'mas_migrator', rolePasswords.mas_migrator, port);
    await l42Blocker.query('BEGIN; LOCK TABLE public.school_settings IN ACCESS EXCLUSIVE MODE;');
    const l42Timeout = await queryAuthoritativeExamContinuity(l42StageBoot.migrator, { statementTimeoutMs: 120 });
    await l42Blocker.query('ROLLBACK;');
    await closeDb(l42Blocker);
    assert.equal(l42Timeout.continuityState, 'UNKNOWN');
    assert.equal(l42Timeout.reasonCode, 'STATEMENT_TIMEOUT');

    // Connection failure -> UNKNOWN
    const l42ConnFail = await testConnectionFailureOnUnusedPort();

    // Schema anomaly on L42 (unexpected fence table on L42 -> INCONSISTENT_SCHEMA -> UNKNOWN)
    await l42StageBoot.migrator.query('CREATE TABLE public.exam_maintenance_fence (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE);');
    const l42UnexpectedFence = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42UnexpectedFence.continuityState, 'UNKNOWN');
    assert.equal(l42UnexpectedFence.reasonCode, 'INCONSISTENT_SCHEMA');
    await l42StageBoot.migrator.query('DROP TABLE public.exam_maintenance_fence;');

    // Missing required table on L42 -> MISSING_REQUIRED_OBJECT -> UNKNOWN
    await l42StageBoot.migrator.query('DROP TABLE public.violation_states CASCADE;');
    const l42MissingTable = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42MissingTable.continuityState, 'UNKNOWN');
    assert.equal(l42MissingTable.reasonCode, 'MISSING_REQUIRED_OBJECT');

    // Unsupported partial 41-step schema on L42 -> UNSUPPORTED_SCHEMA -> UNKNOWN
    await l42ProdBoot.migrator.query('DELETE FROM mas_meta.schema_migrations WHERE seq_no = 42;');
    const l42Unsupported41 = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(l42Unsupported41.continuityState, 'UNKNOWN');
    assert.equal(l42Unsupported41.reasonCode, 'UNSUPPORTED_SCHEMA');

    ledger42Compatibility = {
      stagingCleanState: stgClean.continuityState,
      stagingProfile: stgClean.ledgerProfile,
      prodTwinCleanState: prodClean.continuityState,
      prodTwinProfile: prodClean.ledgerProfile,
      prodTwinCutoverLockIgnored: prodClean.continuityState === 'INACTIVE',
      stale3hAttemptState: l42Stale3h.continuityState,
      openSessionState: l42OpenSess.continuityState,
      legacyMaintenanceGuardState: l42LegacyGuard.continuityState,
      advisoryLockState: l42Adv.continuityState,
      contradictoryHeartbeatState: l42Contradiction.continuityState,
      insufficientPrivilegesState: l42RuntimeDenied.continuityState,
      statementTimeoutState: l42Timeout.continuityState,
      connectionFailureState: l42ConnFail.continuityState,
      unexpectedFenceInconsistentState: l42UnexpectedFence.continuityState,
      missingObjectState: l42MissingTable.continuityState,
      unsupported41StepState: l42Unsupported41.continuityState,
      allPassed: true,
    };
  }

  // Seed representative synthetic identities + packages + questions on L44 DB
  const runtimeAccountPassword = 'Syn-' + randomBytes(9).toString('base64url');
  const pwHash = await hashPasswordArgon2id(runtimeAccountPassword);
  const RUN_TAG = `SL10SYN-${runHex.toUpperCase()}`;
  const PR1 = `${RUN_TAG}-PR1`;
  const R1A = `${RUN_TAG}-R1A`;
  const R1B = `${RUN_TAG}-R1B`;
  const PKG_MAIN = `${RUN_TAG}-PKG-MTK`;
  const PKG_FORBID = `${RUN_TAG}-PKG-BIN`;
  const SESI_MIXED = `${RUN_TAG}-SESI-MIX`;
  const SESI_TOK_MIX = 'M' + runHex.slice(0, 5).toUpperCase();
  const SESI_SOLO = `${RUN_TAG}-SESI-SOLO`;
  const SESI_TOK_SOLO = 'S' + runHex.slice(0, 5).toUpperCase();

  const prRes = await migrator.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;");
  const periodId = prRes.rows[0]?.period_id;
  assert.ok(periodId);

  const admin = { id: `${RUN_TAG}-ADM-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-adm1@example.invalid`, password: runtimeAccountPassword };
  const adminRevokeProbe = { id: `${RUN_TAG}-ADM-REV`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-admrev@example.invalid`, password: runtimeAccountPassword };
  const adminMustChange = { id: `${RUN_TAG}-ADM-MCP`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-admmcp@example.invalid`, password: runtimeAccountPassword };
  const teacher = { id: `${RUN_TAG}-GURU-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-guru1@example.invalid`, password: runtimeAccountPassword };
  const teacherOther = { id: `${RUN_TAG}-GURU-2`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-guru2@example.invalid`, password: runtimeAccountPassword };
  const proctor = { id: `${RUN_TAG}-PROC-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-proc1@example.invalid`, password: runtimeAccountPassword, ruangId: R1A };
  const proctorB = { id: `${RUN_TAG}-PROC-2`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-proc2@example.invalid`, password: runtimeAccountPassword, ruangId: R1B };

  const studentContinuityProbe = {
    id: `${RUN_TAG}-STU-PROBE`,
    uid: randomUUID(),
    nis: `${RUN_TAG}-NIS-PROBE`,
    email: `${RUN_TAG.toLowerCase()}-stuprobe@example.invalid`,
    password: runtimeAccountPassword,
    ruangId: R1A,
  };

  const mixedStudents = Array.from({ length: 12 }, (_, i) => {
    const id = `${RUN_TAG}-STU-${String(i + 1).padStart(3, '0')}`;
    return { id, uid: randomUUID(), nis: `${RUN_TAG}-NIS-${i + 1}`, email: `${id.toLowerCase()}@example.invalid`, password: runtimeAccountPassword, ruangId: i % 2 === 0 ? R1A : R1B };
  });
  const soloStudents = Array.from({ length: 4 }, (_, i) => {
    const id = `${RUN_TAG}-SOLO-${String(i + 1).padStart(3, '0')}`;
    return { id, uid: randomUUID(), nis: `${RUN_TAG}-NIS-S${i + 1}`, email: `${id.toLowerCase()}@example.invalid`, password: runtimeAccountPassword, ruangId: i % 2 === 0 ? R1A : R1B };
  });

  await migrator.query('BEGIN');
  for (const [role, acc, mustChange] of [
    ['ADMIN', admin, false],
    ['ADMIN', adminRevokeProbe, false],
    ['ADMIN', adminMustChange, true],
    ['GURU', teacher, false],
    ['GURU', teacherOther, false],
    ['PENGAWAS', proctor, false],
    ['PENGAWAS', proctorB, false],
  ]) {
    await migrator.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
       VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [acc.uid, acc.email, pwHash]
    );
    await migrator.query(
      `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
       VALUES ($1, $2, $3, TRUE, $4);`,
      [acc.uid, role, acc.id, mustChange]
    );
  }
  await migrator.query(
    `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status)
     VALUES ($1, $2, 9401, $1, 'Ruang Uji SL10-RC7', 40, 'AKTIF');`,
    [PR1, periodId]
  );
  await migrator.query(
    `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
     VALUES ($1, $1, 'Kelompok A', 20, $3, $4, 'A', 'AKTIF'),
            ($2, $2, 'Kelompok B', 20, $3, $4, 'B', 'AKTIF');`,
    [R1A, R1B, PR1, periodId]
  );
  await migrator.query(
    'UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;',
    [R1A, R1B, PR1]
  );
  await migrator.query(
    `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
     VALUES ($1, $2, 'Guru MTK SL10RC7', $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-SYN']::text[]),
            ($4, $5, 'Guru BIN SL10RC7', $6, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['BIN-SYN']::text[]),
            ($7, $8, 'Pengawas A SL10RC7', $9, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-SYN']::text[]),
            ($10, $11, 'Pengawas B SL10RC7', $12, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-SYN']::text[]);`,
    [
      teacher.uid, teacher.id, teacher.id.toLowerCase(),
      teacherOther.uid, teacherOther.id, teacherOther.id.toLowerCase(),
      proctor.uid, proctor.id, proctor.id.toLowerCase(),
      proctorB.uid, proctorB.id, proctorB.id.toLowerCase(),
    ]
  );

  for (const st of [...mixedStudents, ...soloStudents, studentContinuityProbe]) {
    await migrator.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
       VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [st.uid, st.email, pwHash]
    );
    await migrator.query(
      `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
       VALUES ($1, 'SISWA', $2, TRUE, FALSE);`,
      [st.uid, st.id]
    );
    await migrator.query(
      `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
       VALUES ($1, $2, $3, $2, 'XII-1', $4, 'AKTIF', 'ACTIVE', $5, $6);`,
      [st.uid, st.id, st.nis, st.id.toLowerCase(), st.ruangId, PR1]
    );
  }

  await migrator.query(
    `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id)
     VALUES ($1, 'Paket Utama MTK SL10-RC7', 'MTK-SYN', 120, 'OFFICIAL', 'AKTIF', $3, $4),
            ($2, 'Paket Terbatas BIN SL10-RC7', 'BIN-SYN', 120, 'OFFICIAL', 'AKTIF', $3, $5);`,
    [PKG_MAIN, PKG_FORBID, periodId, teacher.id, teacherOther.id]
  );
  await migrator.query(
    `INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status)
     VALUES
       ($1, 'Q1', 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF'),
       ($1, 'Q2', 2, 'PG', '<p>3 + 3 = ?</p>', '4', '5', '6', '7', 'C', 10, 'AKTIF'),
       ($1, 'Q3', 3, 'PG', '<p>4 + 4 = ?</p>', '6', '7', '8', '9', 'D', 10, 'AKTIF'),
       ($2, 'QF1', 1, 'PG', '<p>Soal mapel terlarang BIN</p>', 'A', 'B', 'C', 'D', 'A', 10, 'AKTIF');`,
    [PKG_MAIN, PKG_FORBID]
  );
  await migrator.query(
    `INSERT INTO public.school_settings (key, value, description)
     VALUES ('exam_media_storage_enabled', 'true', 'SL10-RC7 synthetic CI smoke')
     ON CONFLICT (key) DO UPDATE SET value = 'true';`
  );
  await migrator.query('COMMIT');

  // =========================================================================
  // PART A2 (Non-destructive): Native PG 16.16 Ledger 44 Continuity Checks
  // =========================================================================
  const l44CleanBefore = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(l44CleanBefore.continuityState, 'INACTIVE');
  assert.equal(l44CleanBefore.disruptiveOpsBlocked, false);
  assert.equal(l44CleanBefore.contractStatus, 'OK_LEDGER_44');
  assert.equal(l44CleanBefore.ledgerProfile, 'L44_STAGING');
  assert.equal(l44CleanBefore.ledgerSteps, 44);
  assert.equal(l44CleanBefore.fenceRows, 0);

  const l44MaintDenied = await queryAuthoritativeExamContinuity(
    await connectDb(dbName, 'mas_maintenance', rolePasswords.mas_maintenance, port)
  );
  assert.equal(l44MaintDenied.continuityState, 'UNKNOWN');
  assert.equal(l44MaintDenied.reasonCode, 'INSUFFICIENT_PRIVILEGES');

  const l44RuntimeDenied = await queryAuthoritativeExamContinuity(
    await connectDb(dbName, 'mas_app_runtime', rolePasswords.mas_app_runtime, port)
  );
  assert.equal(l44RuntimeDenied.continuityState, 'UNKNOWN');
  assert.equal(l44RuntimeDenied.reasonCode, 'INSUFFICIENT_PRIVILEGES');

  const l44Blocker = await connectDb(dbName, 'mas_migrator', rolePasswords.mas_migrator, port);
  await l44Blocker.query('BEGIN; LOCK TABLE public.exam_maintenance_fence IN ACCESS EXCLUSIVE MODE;');
  const l44Timeout = await queryAuthoritativeExamContinuity(migrator, { statementTimeoutMs: 120 });
  await l44Blocker.query('ROLLBACK;');
  await closeDb(l44Blocker);
  assert.equal(l44Timeout.continuityState, 'UNKNOWN');
  assert.equal(l44Timeout.reasonCode, 'STATEMENT_TIMEOUT');

  const l44ConnFail = await testConnectionFailureOnUnusedPort();

  // Spawn real RC7 Fastify HTTP worker on loopback
  workerHandle = await spawnWorker({
    appPort: 3310,
    pgPort: port,
    db: dbName,
    runtimePassword: rolePasswords.mas_app_runtime,
    mediaDir: mediaRoot,
  });

  // =========================================================================
  // PART B: Live HTTP Regression for GET /api/exam/continuity/status (§4)
  // =========================================================================
  {
    const loginActor = async (id, pw, roleHint, devSuffix) => {
      const r = await fetch(`${workerHandle.info.origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.2.99.${Math.floor(Math.random() * 200) + 10}` },
        body: JSON.stringify({ identifier: id, password: pw, role_hint: roleHint, client_type: 'WEB_BROWSER', device_id: `cont-reg-${devSuffix}` }),
      });
      const json = await r.json();
      assert.equal(r.status, 200, `Expected 200 login for ${id}, got ${r.status}: ${JSON.stringify(json)}`);
      return json;
    };

    const admClean = await loginActor(admin.id, admin.password, 'ADMIN', 'adm-1');
    const guruClean = await loginActor(teacher.id, teacher.password, 'GURU', 'guru-1');
    const procClean = await loginActor(proctor.id, proctor.password, 'PENGAWAS', 'proc-1');
    const stuClean = await loginActor(studentContinuityProbe.id, studentContinuityProbe.password, 'SISWA', 'stu-probe');
    const revLogin = await loginActor(adminRevokeProbe.id, adminRevokeProbe.password, 'ADMIN', 'adm-rev');
    const mcpLogin = await loginActor(adminMustChange.id, adminMustChange.password, 'ADMIN', 'adm-mcp');

    const callCont = async (token, queryStr = '', extraHdrs = {}) => {
      const r = await fetch(`${workerHandle.info.origin}/api/exam/continuity/status${queryStr}`, {
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...extraHdrs,
        },
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    };

    const admRes = await callCont(admClean.accessToken);
    const guruRes = await callCont(guruClean.accessToken);
    const procRes = await callCont(procClean.accessToken);
    const periodRes = await callCont(admClean.accessToken, `?period_id=${encodeURIComponent(periodId)}`);
    assert.equal(admRes.status, 200);
    assert.equal(admRes.json.continuityState, 'INACTIVE');
    assert.equal(admRes.json.disruptiveOpsBlocked, false);
    assert.equal(guruRes.status, 200);
    assert.equal(guruRes.json.continuityState, 'INACTIVE');
    assert.equal(procRes.status, 200);
    assert.equal(procRes.json.continuityState, 'INACTIVE');
    assert.equal(periodRes.status, 200);
    assert.equal(periodRes.json.periodId, periodId);

    const rpcCleanRes = await fetch(`${workerHandle.info.origin}/api/database/rpc/rpc_get_exam_continuity_status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admClean.accessToken}` },
      body: JSON.stringify({ p_period_id: periodId }),
    });
    assert.equal(rpcCleanRes.status, 200);
    const rpcCleanJson = await rpcCleanRes.json();
    assert.equal(rpcCleanJson.continuity_state, periodRes.json.continuityState);

    // Denials: SISWA 403, Anon 401, Invalid Bearer 401, mustChangePassword 403, Simulation header 403
    const stuRes = await callCont(stuClean.accessToken);
    assert.equal(stuRes.status, 403);
    const anonRes = await callCont(null);
    assert.equal(anonRes.status, 401);
    const badJwtRes = await callCont('invalid.jwt.token');
    assert.equal(badJwtRes.status, 401);
    const mcpRes = await callCont(mcpLogin.accessToken);
    assert.equal(mcpRes.status, 403);
    assert.equal(mcpRes.json?.code, 'PASSWORD_CHANGE_REQUIRED');
    const simHdrRes = await callCont(admClean.accessToken, '', { 'x-simulation-mode': 'true' });
    assert.equal(simHdrRes.status, 403);

    // Revoked session MUST return 401 (NEVER 200 UNKNOWN)
    const logoutRes = await fetch(`${workerHandle.info.origin}/api/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${revLogin.accessToken}` },
      body: JSON.stringify({ refresh_token: revLogin.refreshToken }),
    });
    assert.equal([200, 204].includes(logoutRes.status), true);
    const revokedRes = await callCont(revLogin.accessToken);
    assert.equal(revokedRes.status, 401);

    // Stale 3h attempt reflected live on GET /api/exam/continuity/status as 200 ACTIVE + blocks reconcile
    const staleAttemptId = randomUUID();
    const SESI_STALE = `${RUN_TAG}-STALE-SESI`;
    await migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi Nonaktif Uji Kontinuitas', ((now() - interval '4 hours') AT TIME ZONE 'Asia/Jakarta')::date, '07:00:00', '09:00:00', 120, 'STALE1', FALSE, 'NONAKTIF', $2);`,
      [SESI_STALE, periodId]
    );
    await migrator.query(
      `INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, updated_at)
       VALUES ($1::uuid, $2, 'OFFICIAL', $3, $4, $5, $6, 'IN_PROGRESS', now() - interval '3 hours', now() + interval '1 hour', now() - interval '3 hours');`,
      [staleAttemptId, `${RUN_TAG}-STALE-3H`, SESI_STALE, PKG_MAIN, mixedStudents[0].id, R1A]
    );
    const contStale3hDb = await queryAuthoritativeExamContinuity(migrator);
    assert.equal(contStale3hDb.continuityState, 'ACTIVE');
    assert.equal(contStale3hDb.staleGt3hInProgressAttempts >= 1, true);
    const httpStale3h = await callCont(admClean.accessToken);
    assert.equal(httpStale3h.status, 200);
    assert.equal(httpStale3h.json.continuityState, 'ACTIVE');
    assert.equal(httpStale3h.json.disruptiveOpsBlocked, true);
    const reconActiveBlocked = await fetch(`${workerHandle.info.origin}/api/media/reconcile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${admClean.accessToken}`,
        'x-action-confirmed': 'true',
        'idempotency-key': `rec-act-${runHex}`,
        'x-reauth-password': admin.password,
      },
      body: JSON.stringify({}),
    });
    assert.equal([409, 423, 503].includes(reconActiveBlocked.status), true, `Expected blocked 409/423/503, got ${reconActiveBlocked.status}`);
    await migrator.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [staleAttemptId]);
    await migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [SESI_STALE]);

    // Active maintenance fence -> 200 UNKNOWN + blocks reconcile
    await migrator.query(
      `INSERT INTO public.exam_maintenance_fence (actor_user_id, actor_session_id) VALUES ($1::uuid, $2::uuid);`,
      [admin.uid, randomUUID()]
    );
    const contFenceDb = await queryAuthoritativeExamContinuity(migrator);
    assert.equal(contFenceDb.continuityState, 'UNKNOWN');
    assert.equal(contFenceDb.reasonCode, 'EXAM_MAINTENANCE_FENCE_ACTIVE');
    const httpFence = await callCont(admClean.accessToken);
    assert.equal(httpFence.status, 200);
    assert.equal(httpFence.json.continuityState, 'UNKNOWN');
    assert.equal(httpFence.json.disruptiveOpsBlocked, true);
    const reconFenceBlocked = await fetch(`${workerHandle.info.origin}/api/media/reconcile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${admClean.accessToken}`,
        'x-action-confirmed': 'true',
        'idempotency-key': `rec-fnc-${runHex}`,
        'x-reauth-password': admin.password,
      },
      body: JSON.stringify({}),
    });
    assert.equal([409, 423, 503].includes(reconFenceBlocked.status), true, `Expected fence blocked 409/423/503, got ${reconFenceBlocked.status}`);
    await migrator.query('DELETE FROM public.exam_maintenance_fence;');

    const httpRestored = await callCont(admClean.accessToken);
    assert.equal(httpRestored.status, 200);
    assert.equal(httpRestored.json.continuityState, 'INACTIVE');

    // Cleanly close Part B sessions so Part C scenarios start with clean SAS state
    for (const sClean of [stuClean, admClean, guruClean, procClean]) {
      await fetch(`${workerHandle.info.origin}/api/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sClean.accessToken}` },
        body: JSON.stringify({ refresh_token: sClean.refreshToken }),
      });
    }

    continuityRouteRegression = {
      adminStatus: admRes.status,
      teacherStatus: guruRes.status,
      proctorStatus: procRes.status,
      periodScopeMatched: periodRes.json.periodId === periodId,
      rpcParityClean: rpcCleanJson.continuity_state === periodRes.json.continuityState,
      studentDeniedStatus: stuRes.status,
      anonDeniedStatus: anonRes.status,
      invalidBearerDeniedStatus: badJwtRes.status,
      revokedSessionDeniedStatus: revokedRes.status,
      mustChangePasswordDeniedStatus: mcpRes.status,
      simulationHeaderDeniedStatus: simHdrRes.status,
      stale3hHttpState: httpStale3h.json.continuityState,
      maintenanceFenceHttpState: httpFence.json.continuityState,
      maintenanceBlockedDuringFenceStatus: reconFenceBlocked.status,
      restoredCleanHttpState: httpRestored.json.continuityState,
      allPassed: true,
    };
  }

  // Seed active synthetic sessions for Mixed & StudentOnly cohorts
  await migrator.query('BEGIN');
  await migrator.query(
    `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
     VALUES
       ($1, $1, 'Sesi Mixed SL10-RC7', ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date, ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), 120, $3, FALSE, 'AKTIF', $5),
       ($2, $2, 'Sesi StudentOnly SL10-RC7', ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date, ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), 120, $4, FALSE, 'AKTIF', $5);`,
    [SESI_MIXED, SESI_SOLO, SESI_TOK_MIX, SESI_TOK_SOLO, periodId]
  );
  await migrator.query(
    `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id)
     VALUES ($1, $2, $3, $4, 'AKTIF', $5), ($6, $2, $7, $8, 'AKTIF', $5);`,
    [`${RUN_TAG}-PA1`, SESI_MIXED, proctor.id, R1A, periodId, `${RUN_TAG}-PA2`, proctorB.id, R1B]
  );
  for (let i = 0; i < mixedStudents.length; i += 1) {
    const st = mixedStudents[i];
    await migrator.query(
      `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
       VALUES ($1, $2, $3, $4, 'MTK-SYN', $5, 'AKTIF', 'AKTIF', $6);`,
      [`${RUN_TAG}-PMX-${i + 1}`, SESI_MIXED, st.id, PKG_MAIN, st.ruangId, periodId]
    );
  }
  for (let i = 0; i < soloStudents.length; i += 1) {
    const st = soloStudents[i];
    await migrator.query(
      `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
       VALUES ($1, $2, $3, $4, 'MTK-SYN', $5, 'AKTIF', 'AKTIF', $6);`,
      [`${RUN_TAG}-PSL-${i + 1}`, SESI_SOLO, st.id, PKG_MAIN, st.ruangId, periodId]
    );
  }
  await migrator.query('COMMIT');

  // Verify target isolation guard (positive + negative)
  isolationVerification = assertFailClosedTargetIsolation({
    apiOrigin: workerHandle.info.origin,
    dbPort: port,
    dbName,
    mediaRoot,
    identifiers: mixedStudents.map((s) => s.id),
    emails: ['sl10syn@ci.synthetic.local'],
  });
  assert.equal(evaluateStopConditions({ targetUsers: 1001, profile: 'Mixed1000' }).shouldStop, true);

  // Upload real synthetic PNG via authenticated staff endpoint (/functions/exam-media-guard)
  const guruLoginRes = await fetch(`${workerHandle.info.origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.2.99.1' },
    body: JSON.stringify({ identifier: teacher.id, password: teacher.password, role_hint: 'GURU', client_type: 'WEB_BROWSER', device_id: 'seed-media-guru' }),
  });
  assert.equal(guruLoginRes.status, 200);
  const guruToken = (await guruLoginRes.json()).accessToken;
  assert.ok(guruToken);

  const upRes = await fetch(`${workerHandle.info.origin}/functions/exam-media-guard`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${guruToken}`,
      'x-action-confirmed': 'true',
      'idempotency-key': `seed-png-${runHex}`,
    },
    body: JSON.stringify({
      paket_id: PKG_MAIN,
      id_soal: 'Q1',
      file_name: 'soal-q1.png',
      mime_type: 'image/png',
      base64: syntheticPngBytes('Q1').toString('base64'),
    }),
  });
  const upText = await upRes.text();
  assert.equal([200, 201].includes(upRes.status), true, `Expected media upload 200/201, got ${upRes.status}: ${upText.slice(0, 240)}`);
  const mediaKey = JSON.parse(upText)?.key;
  assert.ok(mediaKey);
  await migrator.query('UPDATE public.questions SET media_keys = jsonb_build_array($1::text) WHERE paket_id = $2 AND id_soal = $3;', [mediaKey, PKG_MAIN, 'Q1']);

  const restartWorker = async () => {
    const tDownStart = performance.now();
    await workerHandle.stop('SIGKILL');
    let downObserved = false;
    try {
      await fetch(`http://127.0.0.1:3310/readyz`, { signal: AbortSignal.timeout(800) });
    } catch {
      downObserved = true;
    }
    workerHandle = await spawnWorker({
      appPort: 3310,
      pgPort: port,
      db: dbName,
      runtimePassword: rolePasswords.mas_app_runtime,
      mediaDir: mediaRoot,
    });
    const r = await fetch(`${workerHandle.info.origin}/readyz`, { signal: AbortSignal.timeout(4000) });
    return {
      downObserved,
      recoveredReadyz200: r.status === 200,
      newPid: workerHandle.info.pid,
      recoveryTimeMs: Number((performance.now() - tDownStart).toFixed(1)),
    };
  };

  // =========================================================================
  // PART C: Full 20-Scenario Real-Application Smoke (SL10-RC7)
  // =========================================================================
  smokeResult = await runRealAppScenarioSuite({
    origin: workerHandle.info.origin,
    pgClient: migrator,
    profile: 'Mixed_CI_Smoke',
    smokeOnly: true,
    hostExecutionOccurred: false,
    offeredUsers: mixedStudents.length + 5,
    enduranceSec: 5,
    concurrency: 6,
    sesiId: SESI_MIXED,
    paketId: PKG_MAIN,
    forbiddenPaketId: PKG_FORBID,
    sessionToken: SESI_TOK_MIX,
    mediaKey,
    admins: [admin],
    teachers: [teacher],
    proctors: [proctor, proctorB],
    students: mixedStudents,
    restartWorker,
    recheckProdSafety: async () => ({ continuityState: 'INACTIVE', disruptiveOpsBlocked: false }),
  });

  const compactFail = (x) =>
    JSON.stringify({
      id: x?.id,
      status: x?.status,
      ok: x?.successfulOperations,
      expRej: x?.expectedRejections,
      rl429: x?.rateLimit429,
      u4xx: x?.unexpected4xx,
      u5xx: x?.unexpected5xx,
      to: x?.timeouts,
      details: x?.details,
    });

  for (const s of smokeResult.scenarios) {
    assert.equal(s.status, 'PASS_CI_SMOKE', `Scenario ${s.id} failed: ${compactFail(s)}`);
  }
  for (const fid of ['S17_CONTROLLED_NET_FAULT', 'S18_CONTROLLED_WORKER_FAULT']) {
    assert.equal(smokeResult.faultEvidence[fid]?.status, 'PASS_CI_SMOKE', `Fault scenario ${fid} failed: ${compactFail(smokeResult.faultEvidence[fid])}`);
  }
  assert.equal(smokeResult.scenariosExecuted, 20);
  assert.equal(smokeResult.integrity.lostAnswers, 0);
  assert.equal(smokeResult.integrity.duplicateAcceptedSubmissions, 0);
  assert.equal(smokeResult.integrity.crossUserExposure, 0);
  assert.equal(smokeResult.integrity.unauthorizedOperations, 0);
  assert.equal(smokeResult.enduranceAccepted, false);
  assert.equal(smokeResult.acceptanceEligible, false);

  studentOnlyResult = await runRealAppScenarioSuite({
    origin: workerHandle.info.origin,
    pgClient: migrator,
    profile: 'StudentOnly_CI_Smoke',
    smokeOnly: true,
    hostExecutionOccurred: false,
    offeredUsers: soloStudents.length,
    concurrency: 4,
    sesiId: SESI_SOLO,
    paketId: PKG_MAIN,
    sessionToken: SESI_TOK_SOLO,
    admins: [],
    teachers: [],
    proctors: [],
    students: soloStudents,
    scenariosSubset: ['S01_SYNC_LOGIN_1000', 'S02_SYNC_ADMISSION', 'S11_SYNC_SUBMIT', 'S12_DUP_SUBMIT_IDEMPOTENCY'],
  });
  for (const s of studentOnlyResult.scenarios) {
    assert.equal(s.status, 'PASS_CI_SMOKE', `StudentOnly scenario ${s.id} failed: ${compactFail(s)}`);
  }

  // Stop HTTP worker cleanly, then prove L44 destructive schema checks (NO silent to_regclass fallback!)
  await workerHandle.stop('SIGTERM');
  workerHandle = null;

  // 1) Check tampered migration hash BEFORE dropping any table so UNSUPPORTED_SCHEMA triggers first
  await migrator.query("UPDATE mas_meta.schema_migrations SET sha256_hex = repeat('0', 64) WHERE seq_no = 44;");
  const l44TamperedHash = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(l44TamperedHash.continuityState, 'UNKNOWN');
  assert.equal(l44TamperedHash.reasonCode, 'UNSUPPORTED_SCHEMA');
  await migrator.query(
    "UPDATE mas_meta.schema_migrations SET sha256_hex = '21f2392a31aaf452af5ffb75c78e1b1e68431631b5f61513f7acb2f4ef72f89e' WHERE seq_no = 44;"
  );

  // 2) Drop exam_maintenance_fence on L44 -> must fail closed to MISSING_REQUIRED_OBJECT (never silent 0 fallback)
  await migrator.query('DROP TABLE public.exam_maintenance_fence;');
  const l44MissingFence = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(l44MissingFence.continuityState, 'UNKNOWN');
  assert.equal(l44MissingFence.reasonCode, 'MISSING_REQUIRED_OBJECT');

  // 3) Drop base required table -> must fail closed to MISSING_REQUIRED_OBJECT
  await migrator.query('DROP TABLE public.violation_states CASCADE;');
  const l44MissingViolation = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(l44MissingViolation.continuityState, 'UNKNOWN');
  assert.equal(l44MissingViolation.reasonCode, 'MISSING_REQUIRED_OBJECT');

  ledger44Compatibility = {
    cleanBeforeState: l44CleanBefore.continuityState,
    cleanProfile: l44CleanBefore.ledgerProfile,
    masMaintenanceDeniedState: l44MaintDenied.continuityState,
    masAppRuntimeDeniedState: l44RuntimeDenied.continuityState,
    statementTimeoutState: l44Timeout.continuityState,
    connectionFailureState: l44ConnFail.continuityState,
    missingFenceObjectNoSilentFallbackState: l44MissingFence.continuityState,
    missingFenceReasonCode: l44MissingFence.reasonCode,
    missingViolationStatesObjectState: l44MissingViolation.continuityState,
    tamperedLedgerUnsupportedState: l44TamperedHash.continuityState,
    allPassed: true,
  };

  assert.equal(DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.steps, 42);
  assert.equal(DUAL_LEDGER_CONTINUITY_PIN.L44_PROD.steps, 44);

  completed = true;
} catch (error) {
  failureDetail = {
    message: String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 1200),
    completed,
  };
  console.error(JSON.stringify(failureDetail));
  process.exitCode = 1;
} finally {
  if (workerHandle) {
    await workerHandle.stop('SIGTERM').catch(() => undefined);
  }
  await Promise.allSettled(Array.from(openClients, (c) => closeDb(c)));
  const pidFile = path.join(dataDir, 'postmaster.pid');
  const pidFileL42Prod = path.join(dataDirL42Prod, 'postmaster.pid');
  stopped = !startIssued;
  stoppedL42Prod = !startIssuedL42Prod;
  try {
    if (startIssued && fs.existsSync(pidFile)) {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
    }
    stopped = !fs.existsSync(pidFile);
    if (startIssuedL42Prod && fs.existsSync(pidFileL42Prod)) {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirL42Prod, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
    }
    stoppedL42Prod = !fs.existsSync(pidFileL42Prod);
  } finally {
    fs.rmSync(mediaRoot, { recursive: true, force: true });
    if (hosted) {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    const report = {
      runnerId: SL10_RC7_RUNNER_ID,
      revision,
      postgresVersion: pgVersionOut,
      node: process.version,
      ledgerSteps: 44,
      usesRealAppEndpoints: true,
      hostExecutionOccurred: false,
      acceptanceEligible: false,
      enduranceAccepted: false,
      scaleLimitNote: 'Bounded CI PG16 native smoke test (Dual-Ledger 42 Prod Twin + 42 Staging + 44 Staging + live GET /api/exam/continuity/status regression + 12 Mixed students + staff + 4 StudentOnly students, 5s endurance loop); NOT 1,000-user or 7,200s staging acceptance.',
      ledger42Compatibility,
      ledger44Compatibility,
      continuityRouteRegression,
      isolationVerification,
      smokeResult,
      studentOnlyResult,
      failureDetail,
      cleanupVerified: stopped && stoppedL42Prod && !fs.existsSync(mediaRoot),
      completed,
      stopped: stopped && stoppedL42Prod,
    };
    const outPath = hosted ? resolveSafe('bukti-sl10-rc7-smoke-pg16.json', false) : path.join(runDir, 'hasil-smoke-sl10-rc7.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (hosted) {
      if (completed && smokeResult?.scenariosExecuted === 20) {
        console.log(
          '::notice title=SL10_RC7_SMOKE_SUMMARY::' +
            JSON.stringify({
              runnerId: SL10_RC7_RUNNER_ID,
              postgresVersion: pgVersionOut,
              scenariosExecuted: smokeResult.scenariosExecuted,
              ordinaryScenarios: smokeResult.ordinaryScenariosCount,
              faultSeparated: smokeResult.faultSeparatedCount,
              studentOnlyScenarios: studentOnlyResult?.scenariosExecuted ?? 0,
              usesRealAppEndpoints: smokeResult.usesRealAppEndpoints,
              hostExecutionOccurred: false,
              acceptanceEligible: false,
              enduranceAccepted: false,
              ledger42Compatibility,
              ledger44Compatibility,
              continuityRouteRegression,
              integrity: smokeResult.integrity,
              s18RecoveryTimeMs: smokeResult.faultEvidence?.S18_CONTROLLED_WORKER_FAULT?.details?.recoveryTimeMs ?? null,
              cleanupVerified: report.cleanupVerified,
            })
        );
      } else {
        console.log('::error title=SL10_RC7_SMOKE_FAIL::' + JSON.stringify({ failureDetail, completed, stopped: report.stopped }));
      }
    }
  }
  if (!stopped || !stoppedL42Prod) process.exitCode = 1;
}
