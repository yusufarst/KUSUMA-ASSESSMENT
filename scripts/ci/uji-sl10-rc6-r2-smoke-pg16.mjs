// Sanitized PostgreSQL 16.16 Native CI Smoke Runner for SL10-RC6-R2 (20 Real-Application Scenarios).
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
  SL10_RC6_R2_RUNNER_ID,
  assertFailClosedTargetIsolation,
  evaluateStopConditions,
  queryAuthoritativeExamContinuity,
  runAdapterSelfTest,
  runRealAppScenarioSuite,
  syntheticPngBytes,
} from './sl10-rc6-r2-adapter.mjs';
import { hashPasswordArgon2id } from '../../apps/server/dist/auth/password.js';
import {
  APPROVED_MIGRATION_MANIFEST,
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
const runDir = resolveSafe(path.join(directory, '.pg16-sl10-r2-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-sl10r2-media-'));
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres.log');
const port = 55432;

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
    application_name: 'kusuma-sl10-r2-smoke-ci',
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
    const child = spawn(process.execPath, [resolveSafe('scripts/ci/sl10-rc6-r2-worker.mjs')], {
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

let startIssued = false;
let stopped = false;
let completed = false;
let pgVersionOut = '';
let failureDetail = null;
let smokeResult = null;
let studentOnlyResult = null;
let continuityVerification = null;
let isolationVerification = null;
let knownRc6DefectProbes = null;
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
    `-h 127.0.0.1 -p ${port} -c unix_socket_directories='' -c max_connections=40 -c shared_buffers=64MB`,
  ]);

  const superClient = await connectDb('postgres', 'postgres', pgPassword);
  await superClient.query(`CREATE DATABASE ${dbName};`);
  await closeDb(superClient);

  const bootstrap = await connectDb(dbName, 'postgres', pgPassword);
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 44);
  const loadedMigrations = APPROVED_MIGRATION_MANIFEST.map((entry, idx) => {
    assert.equal(entry.seqNo, idx + 1);
    const abs = resolveSafe(entry.relativePath);
    const bytes = fs.readFileSync(abs);
    assert.equal(sha(bytes), entry.sha256);
    assert.equal(bytes.length, entry.byteSize);
    return { entry, sql: bytes.toString('utf8') };
  });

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
  assert.equal(ledgerCheck.appliedCount, 44);

  const prRes = await migrator.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;");
  const periodId = prRes.rows[0]?.period_id;
  assert.ok(periodId);

  // Seed representative synthetic identities + packages + questions (before active session to verify preflight continuity guard)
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

  const admin = { id: `${RUN_TAG}-ADM-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-adm1@example.invalid`, password: runtimeAccountPassword };
  const teacher = { id: `${RUN_TAG}-GURU-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-guru1@example.invalid`, password: runtimeAccountPassword };
  const teacherOther = { id: `${RUN_TAG}-GURU-2`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-guru2@example.invalid`, password: runtimeAccountPassword };
  const proctor = { id: `${RUN_TAG}-PROC-1`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-proc1@example.invalid`, password: runtimeAccountPassword, ruangId: R1A };
  const proctorB = { id: `${RUN_TAG}-PROC-2`, uid: randomUUID(), email: `${RUN_TAG.toLowerCase()}-proc2@example.invalid`, password: runtimeAccountPassword, ruangId: R1B };

  const mixedStudents = Array.from({ length: 12 }, (_, i) => {
    const id = `${RUN_TAG}-STU-${String(i + 1).padStart(3, '0')}`;
    return { id, uid: randomUUID(), nis: `${RUN_TAG}-NIS-${i + 1}`, email: `${id.toLowerCase()}@example.invalid`, password: runtimeAccountPassword, ruangId: i % 2 === 0 ? R1A : R1B };
  });
  const soloStudents = Array.from({ length: 4 }, (_, i) => {
    const id = `${RUN_TAG}-SOLO-${String(i + 1).padStart(3, '0')}`;
    return { id, uid: randomUUID(), nis: `${RUN_TAG}-NIS-S${i + 1}`, email: `${id.toLowerCase()}@example.invalid`, password: runtimeAccountPassword, ruangId: i % 2 === 0 ? R1A : R1B };
  });

  await migrator.query('BEGIN');
  for (const [role, acc] of [['ADMIN', admin], ['GURU', teacher], ['GURU', teacherOther], ['PENGAWAS', proctor], ['PENGAWAS', proctorB]]) {
    await migrator.query(
      `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
       VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');`,
      [acc.uid, acc.email, pwHash]
    );
    await migrator.query(
      `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
       VALUES ($1, $2, $3, TRUE, FALSE);`,
      [acc.uid, role, acc.id]
    );
  }
  await migrator.query(
    `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status)
     VALUES ($1, $2, 9401, $1, 'Ruang Uji SL10-RC6-R2', 40, 'AKTIF');`,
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
     VALUES ($1, $2, 'Guru MTK SL10R2', $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-SYN']::text[]),
            ($4, $5, 'Guru BIN SL10R2', $6, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['BIN-SYN']::text[]),
            ($7, $8, 'Pengawas A SL10R2', $9, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-SYN']::text[]),
            ($10, $11, 'Pengawas B SL10R2', $12, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-SYN']::text[]);`,
    [
      teacher.uid, teacher.id, teacher.id.toLowerCase(),
      teacherOther.uid, teacherOther.id, teacherOther.id.toLowerCase(),
      proctor.uid, proctor.id, proctor.id.toLowerCase(),
      proctorB.uid, proctorB.id, proctorB.id.toLowerCase(),
    ]
  );

  for (const st of [...mixedStudents, ...soloStudents]) {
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
     VALUES ($1, 'Paket Utama MTK SL10-RC6-R2', 'MTK-SYN', 120, 'OFFICIAL', 'AKTIF', $3, $4),
            ($2, 'Paket Terbatas BIN SL10-RC6-R2', 'BIN-SYN', 120, 'OFFICIAL', 'AKTIF', $3, $5);`,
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
     VALUES ('exam_media_storage_enabled', 'true', 'SL10-RC6-R2 synthetic CI smoke')
     ON CONFLICT (key) DO UPDATE SET value = 'true';`
  );
  await migrator.query('COMMIT');

  // Verify strengthened Authoritative Continuity Guard WITHOUT 20-minute window loophole!
  const contCleanBefore = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(contCleanBefore.continuityState, 'INACTIVE');
  assert.equal(contCleanBefore.disruptiveOpsBlocked, false);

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
  const contStale3h = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(contStale3h.continuityState, 'ACTIVE');
  assert.equal(contStale3h.openActiveSessions, 0);
  assert.equal(contStale3h.disruptiveOpsBlocked, true);
  assert.equal(contStale3h.staleGt20mInProgressAttempts >= 1, true);
  await migrator.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [staleAttemptId]);
  await migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [SESI_STALE]);

  await migrator.query(
    `INSERT INTO public.exam_maintenance_fence (actor_user_id, actor_session_id) VALUES ($1::uuid, $2::uuid);`,
    [admin.uid, randomUUID()]
  );
  const contFence = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(contFence.continuityState, 'UNKNOWN');
  assert.equal(contFence.disruptiveOpsBlocked, true);
  await migrator.query('DELETE FROM public.exam_maintenance_fence;');

  const contCleanAfter = await queryAuthoritativeExamContinuity(migrator);
  assert.equal(contCleanAfter.continuityState, 'INACTIVE');

  continuityVerification = {
    emptyBeforeState: contCleanBefore.continuityState,
    stale3hAttemptState: contStale3h.continuityState,
    staleGt20mCount: contStale3h.staleGt20mInProgressAttempts,
    stale3hBlocked: contStale3h.disruptiveOpsBlocked,
    maintenanceFenceState: contFence.continuityState,
    maintenanceFenceBlocked: contFence.disruptiveOpsBlocked,
    restoredCleanState: contCleanAfter.continuityState,
  };

  // Seed active synthetic sessions for Mixed & StudentOnly cohorts
  await migrator.query('BEGIN');
  await migrator.query(
    `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
     VALUES
       ($1, $1, 'Sesi Mixed SL10-RC6-R2', ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date, ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), 120, $3, FALSE, 'AKTIF', $5),
       ($2, $2, 'Sesi StudentOnly SL10-RC6-R2', ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date, ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), ((now() - interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0), 120, $4, FALSE, 'AKTIF', $5);`,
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

  // Spawn real RC6 Fastify HTTP worker on loopback
  workerHandle = await spawnWorker({
    appPort: 3310,
    pgPort: port,
    db: dbName,
    runtimePassword: rolePasswords.mas_app_runtime,
    mediaDir: mediaRoot,
  });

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

  // Run 20 real-application scenario adapters (bounded smoke profile)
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

  // Assert all 20 scenarios passed in smoke mode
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

  // Separate bounded StudentOnly smoke pass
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

  // Non-blocking transparent diagnostic probe for immutable RC6 pre-existing defect on GET /api/exam/continuity/status
  const admProbeLogin = await fetch(`${workerHandle.info.origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.2.99.2' },
    body: JSON.stringify({
      identifier: admin.id,
      password: admin.password,
      role_hint: 'ADMIN',
      client_type: 'WEB_BROWSER',
      device_id: 'probe-defect-adm',
    }),
  });
  const admProbeTok = (await admProbeLogin.json())?.accessToken;
  const contRouteProbe = await fetch(`${workerHandle.info.origin}/api/exam/continuity/status`, {
    headers: { authorization: `Bearer ${admProbeTok}` },
  });
  knownRc6DefectProbes = {
    getExamContinuityStatusRoute: {
      endpoint: 'GET /api/exam/continuity/status',
      observedHttpStatus: contRouteProbe.status,
      reproduced: contRouteProbe.status === 500,
      defectCode: 'RC6_DEFECT_EXAM_CONTINUITY_ROUTE_MISSING_SESSION_IN_CLAIM_ONLY',
      location: 'apps/server/src/exam/routes.ts:318 -> apps/server/src/gateway/acxGuard.ts:191',
      frontendUsed: false,
      acxBlockingAffected: false,
      workingAuthoritativeRpc: 'POST /api/database/rpc/rpc_get_exam_continuity_status',
      rc6PreservedUntouched: true,
    },
  };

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
      runnerId: SL10_RC6_R2_RUNNER_ID,
      revision,
      postgresVersion: pgVersionOut,
      node: process.version,
      ledgerSteps: 44,
      usesRealAppEndpoints: true,
      hostExecutionOccurred: false,
      acceptanceEligible: false,
      enduranceAccepted: false,
      scaleLimitNote: 'Bounded CI PG16 native smoke test (12 Mixed students + staff + 4 StudentOnly students, 5s endurance loop); NOT 1,000-user or 7,200s staging acceptance.',
      continuityVerification,
      isolationVerification,
      knownRc6DefectProbes,
      smokeResult,
      studentOnlyResult,
      failureDetail,
      cleanupVerified: stopped && !fs.existsSync(mediaRoot),
      completed,
      stopped,
    };
    const outPath = hosted ? resolveSafe('bukti-sl10-rc6-r2-smoke-pg16.json', false) : path.join(runDir, 'hasil-smoke-sl10-rc6-r2.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (hosted) {
      if (completed && smokeResult?.scenariosExecuted === 20) {
        console.log(
          '::notice title=SL10_RC6_R2_SMOKE_SUMMARY::' +
            JSON.stringify({
              runnerId: SL10_RC6_R2_RUNNER_ID,
              postgresVersion: pgVersionOut,
              scenariosExecuted: smokeResult.scenariosExecuted,
              ordinaryScenarios: smokeResult.ordinaryScenariosCount,
              faultSeparated: smokeResult.faultSeparatedCount,
              studentOnlyScenarios: studentOnlyResult?.scenariosExecuted ?? 0,
              usesRealAppEndpoints: smokeResult.usesRealAppEndpoints,
              hostExecutionOccurred: false,
              acceptanceEligible: false,
              enduranceAccepted: false,
              continuityVerification,
              knownRc6DefectProbes,
              integrity: smokeResult.integrity,
              s18RecoveryTimeMs: smokeResult.faultEvidence?.S18_CONTROLLED_WORKER_FAULT?.details?.recoveryTimeMs ?? null,
              cleanupVerified: report.cleanupVerified,
            })
        );
      } else {
        console.log('::error title=SL10_RC6_R2_SMOKE_FAIL::' + JSON.stringify({ failureDetail, completed, stopped }));
      }
    }
  }
  if (!stopped) process.exitCode = 1;
}
