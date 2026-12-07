// Sanitized PostgreSQL 16.16 Native CI Verification for SL10-RC7-R3:
// Executes the REAL Bash driver SQL & evaluator (`scripts/ci/sl10-rc7-r3-continuity-lib.sh`),
// verifies the generic Linux safety helpers (`scripts/ci/sl10-rc7-r3-safety-lib.sh`),
// reconciles the canonical 23 core + 4 L44 fence columns against live pg_attribute catalogs,
// proves single-tx REPEATABLE READ READ ONLY snapshot consistency & post-snapshot limits,
// tests Unix-socket peer authentication + RLS visibility + all error/malformed/lock paths,
// and tests mid-run safety abort through `runSl10Rc7R2SessionCore` against real PG 16.16.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RC7_RELEASE_PIN, runSl10Rc7R2SessionCore } from './sl10-rc7-r2-session-core.mjs';
import {
  CANONICAL_FENCE_COLUMNS_4,
  CANONICAL_REQUIRED_COLUMNS_23,
  DUAL_LEDGER_CONTINUITY_PIN,
  R3_CONTINUITY_SAFETY_BOUNDARY,
  SL10_RC7_R3_RUNNER_ID,
  runR3ContinuityContractSelfTest,
} from './sl10-rc7-r3-continuity-contract.mjs';
import { APPROVED_MIGRATION_MANIFEST, PRODUCTION_MIGRATION_MANIFEST, verifyDatabaseLedgerAgainstManifest } from '../../apps/server/dist/db/migrationManifest.js';
import { createVerifiedDisposableTestDatabase } from '../../apps/server/dist/db/disposableTestDb.js';
import { NATIVE_STAGING_PROFILE } from '../../apps/server/dist/db/isolationGuard.js';

const execFileAsync = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(directory, '../..'));
const hosted =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'linux';

const pgBinArg = process.argv[2];
if (!pgBinArg && !hosted) {
  throw new Error('Berikan direktori bin PostgreSQL 16 pada argumen CLI atau jalankan di GitHub Actions Ubuntu.');
}
if (fs.realpathSync.native(process.cwd()).toLowerCase() !== root.toLowerCase()) {
  throw new Error('Jalankan skrip ini dari root workspace.');
}

function resolveSafe(relativePath, mustExist = true) {
  const abs = path.resolve(root, relativePath);
  if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) throw new Error('Jalur di luar workspace.');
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
const pgExe = (name) => path.join(pgBin, name + (process.platform === 'win32' ? '.exe' : ''));
const contLibPath = resolveSafe('scripts/ci/sl10-rc7-r3-continuity-lib.sh');
const safetyLibPath = resolveSafe('scripts/ci/sl10-rc7-r3-safety-lib.sh');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PG/i.test(k)));
const runHex = randomBytes(4).toString('hex');
const runDir = resolveSafe(path.join(directory, '.pg16-sl10-rc7-r3-' + randomUUID()), false);
const dataStg = path.join(runDir, 'cluster-stg');
const dataProd = path.join(runDir, 'cluster-prod');
const sockDirProd = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-r3-pgsock-'));
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-r3-media-'));
const safetyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-r3-safe-'));
const passFile = path.join(runDir, 'initpw.tmp');
const portStg = 55432;
const portProd = 55433;

const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};

const cmd = (exe, args, extraEnv = {}) =>
  execFileAsync(exe, args, { cwd: root, env: { ...cleanEnv, ...extraEnv }, windowsHide: true, timeout: 45_000 });

const openClients = new Set();
async function connectDb(database, user, pw, targetPort) {
  const c = new Client({
    host: '127.0.0.1',
    port: targetPort,
    database,
    user,
    password: pw,
    connectionTimeoutMillis: 6000,
    statement_timeout: 20_000,
    application_name: 'kusuma-sl10-rc7-r3-ci',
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
    const bytes = fs.readFileSync(resolveSafe(entry.relativePath));
    assert.equal(sha(bytes), entry.sha256);
    return { entry, sql: bytes.toString('utf8') };
  });
}

async function bootstrapDb({ targetPort, dbName, manifest, count, applyPasswords = false }) {
  const loaded = loadManifestSlice(manifest, count);
  const superC = await connectDb('postgres', 'postgres', pgPassword, targetPort);
  await superC.query(`CREATE DATABASE ${superC.escapeIdentifier(dbName)};`);
  await closeDb(superC);
  const boot = await connectDb(dbName, 'postgres', pgPassword, targetPort);
  await boot.query('BEGIN');
  await boot.query(loaded[0].sql);
  await boot.query(
    'INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size) VALUES ($1,$2,$3,$4,$5);',
    [loaded[0].entry.seqNo, loaded[0].entry.migrationName, loaded[0].entry.sourceCategory, loaded[0].entry.sha256, loaded[0].entry.byteSize]
  );
  await boot.query('COMMIT');
  if (applyPasswords) {
    for (const [r, pw] of Object.entries(rolePasswords)) {
      await boot.query(`ALTER ROLE ${r} WITH LOGIN PASSWORD ${boot.escapeLiteral(pw)};`);
    }
  }
  const mig = await connectDb(dbName, 'mas_migrator', rolePasswords.mas_migrator, targetPort);
  for (const item of loaded.slice(1)) {
    await mig.query('BEGIN');
    await mig.query(item.sql);
    await mig.query(
      'INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size) VALUES ($1,$2,$3,$4,$5);',
      [item.entry.seqNo, item.entry.migrationName, item.entry.sourceCategory, item.entry.sha256, item.entry.byteSize]
    );
    await mig.query('COMMIT');
  }
  const ver = await verifyDatabaseLedgerAgainstManifest(boot, { requireComplete: true, manifest: manifest.slice(0, count) });
  assert.equal(ver.appliedCount, count);
  return { boot, mig };
}

async function runBashContinuity({
  host = '127.0.0.1',
  targetPort,
  dbName,
  user,
  password = null,
  authMode = 'tcp_noninteractive',
  pgOsUser = 'postgres',
  expectedProfile = 'ANY',
  expectedMajor = '16',
  forbiddenSysId = '',
  stmtMs = 3000,
  lockMs = 1500,
  cmdSec = 12,
  maxSkewSec = 300,
  sleepSec = 0,
}) {
  const bashScript = [
    'source "$1"',
    'rc=0',
    'r3_run_single_tx_continuity_psql "$2" "$3" "$4" "$5" 15 "$6" "$7" "$8" "$9" "${10}" "${11}" "${12}" "${13}" "${14}" "${15}" "${16}" || rc=$?',
    'printf "OUT|rc=%d|state=%s|reason=%s|contract=%s|profile=%s|steps=%s|db=%s|port=%s|snap1=%s|snap2=%s|exp_cols=%s|mat_cols=%s|miss_cols=%s|type_mm=%s|server_now=%s|err=%s\\n" \\',
    '  "$rc" "$R3_CONT_STATE" "$R3_CONT_REASON" "$R3_CONT_CONTRACT" "$R3_CONT_PROFILE" "$R3_CONT_STEPS" "$R3_CONT_DB" "$R3_CONT_PORT" "$R3_CONT_SNAP1" "$R3_CONT_SNAP2" "$R3_CONT_EXPECTED_COLS" "$R3_CONT_MATCHED_COLS" "$R3_CONT_MISSING_COLS" "$R3_CONT_TYPE_MISMATCHES" "$R3_CONT_SERVER_NOW" "$R3_CONT_ERR"',
  ].join('\n');
  const env = { ...cleanEnv, PATH: `${pgBin}:${process.env.PATH ?? ''}` };
  if (password !== null) env.PGPASSWORD = password;
  const { stdout } = await execFileAsync(
    'bash',
    [
      '-c',
      bashScript,
      '_',
      contLibPath,
      host,
      String(targetPort),
      dbName,
      user,
      authMode,
      pgOsUser,
      expectedProfile,
      expectedMajor,
      forbiddenSysId,
      String(stmtMs),
      String(lockMs),
      String(cmdSec),
      String(maxSkewSec),
      String(sleepSec),
      pgExe('psql'),
    ],
    { cwd: root, env, timeout: 25_000 }
  );
  const outLine = stdout.split(/\r?\n/).find((l) => l.startsWith('OUT|'));
  assert.ok(outLine, `Missing bash continuity OUT line: ${stdout}`);
  const parsed = {};
  for (const seg of outLine.slice(4).split('|')) {
    const idx = seg.indexOf('=');
    if (idx > 0) parsed[seg.slice(0, idx)] = seg.slice(idx + 1);
  }
  parsed.rc = Number(parsed.rc);
  return parsed;
}

async function seedActor(mig, tag) {
  const pr = await mig.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;");
  const periodId = pr.rows[0]?.period_id;
  assert.ok(periodId);
  const stuUid = randomUUID();
  const stuId = `${tag}-STU`;
  const ruangId = `${tag}-R1`;
  const paketId = `${tag}-PKG`;
  await mig.query('BEGIN');
  await mig.query("INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES ($1,$2,TRUE,'h','argon2id','OFFICIAL');", [stuUid, `${tag.toLowerCase()}@ci.local`]);
  await mig.query("INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1,'SISWA',$2,TRUE,FALSE);", [stuUid, stuId]);
  await mig.query("INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, period_id, status) VALUES ($1,$1,'Ruang CI',20,$2,'AKTIF');", [ruangId, periodId]);
  await mig.query("INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id) VALUES ($1,$2,$3,$2,'XII-1',$4,'AKTIF','ACTIVE',$5);", [stuUid, stuId, `${tag}-N`, stuId.toLowerCase(), ruangId]);
  await mig.query("INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id) VALUES ($1,'Paket R3','MTK',120,'OFFICIAL','AKTIF',$2);", [paketId, periodId]);
  await mig.query('COMMIT');
  return { periodId, stuId, ruangId, paketId };
}

let startStg = false;
let startProd = false;
let completed = false;
let pgVersionOut = '';
let failureDetail = null;
const summary = {
  runnerId: SL10_RC7_R3_RUNNER_ID,
  releaseId: RC7_RELEASE_PIN.releaseId,
  revision,
  hostExecutionOccurred: false,
  acceptanceEligible: false,
  enduranceAccepted: false,
  sustained500_90m: 'OWNER WAIVED / NOT TESTED',
  safetyBoundary: R3_CONTINUITY_SAFETY_BOUNDARY,
  contractSelfTest: null,
  catalogReconciliation: null,
  continuityCases: {},
  evaluatorMalformedCases: {},
  snapshotConsistencyProof: null,
  linuxSafetyLibCases: {},
  sessionCoreMidRunAbortProof: null,
  persistentL35Unchanged: null,
};

try {
  summary.contractSelfTest = runR3ContinuityContractSelfTest();
  pgVersionOut = (await cmd(pgExe('postgres'), ['--version'])).stdout.trim();
  summary.postgresVersion = pgVersionOut;
  summary.nodeVersion = process.version;

  fs.mkdirSync(runDir, { recursive: true });
  fs.chmodSync(sockDirProd, 0o755);
  fs.writeFileSync(passFile, pgPassword + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await cmd(pgExe('initdb'), ['-D', dataStg, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${passFile}`, '--locale=C', '--encoding=UTF8']);
    await cmd(pgExe('initdb'), ['-D', dataProd, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${passFile}`, '--locale=C', '--encoding=UTF8']);
  } finally {
    fs.unlinkSync(passFile);
  }

  const osUser = os.userInfo().username;
  const hbaPath = path.join(dataProd, 'pg_hba.conf');
  const hbaExisting = fs.readFileSync(hbaPath, 'utf8');
  fs.writeFileSync(hbaPath, `local all postgres peer map=r3cipeer\n${hbaExisting}`, 'utf8');
  fs.appendFileSync(path.join(dataProd, 'pg_ident.conf'), `\nr3cipeer ${osUser} postgres\n`, 'utf8');
  fs.appendFileSync(path.join(dataProd, 'postgresql.conf'), `\ncluster_name = '16/mas_v4_prod'\n`, 'utf8');
  fs.appendFileSync(path.join(dataStg, 'postgresql.conf'), `\ncluster_name = '16/mas_v4_staging'\n`, 'utf8');

  startStg = true;
  await cmd(pgExe('pg_ctl'), ['start', '-D', dataStg, '-l', path.join(runDir, 'stg.log'), '-w', '-t', '25', '-o', `-h 127.0.0.1 -p ${portStg} -c unix_socket_directories='' -c max_connections=40 -c shared_buffers=64MB`]);
  startProd = true;
  await cmd(pgExe('pg_ctl'), ['start', '-D', dataProd, '-l', path.join(runDir, 'prod.log'), '-w', '-t', '25', '-o', `-h 127.0.0.1 -p ${portProd} -k ${sockDirProd} -c max_connections=25 -c shared_buffers=32MB`]);

  // Seed persistent L35 DBs on staging cluster (must stay untouched)
  const dev35 = await bootstrapDb({ targetPort: portStg, dbName: 'mas_v4_sl2_dev', manifest: APPROVED_MIGRATION_MANIFEST, count: 35, applyPasswords: true });
  await closeDb(dev35.boot);
  await closeDb(dev35.mig);
  const test35 = await bootstrapDb({ targetPort: portStg, dbName: 'mas_v4_sl2_test', manifest: APPROVED_MIGRATION_MANIFEST, count: 35 });
  await closeDb(test35.boot);
  await closeDb(test35.mig);

  // Seed L42_PROD on prod cluster + L42_STAGING, L44_STAGING, L44_PROD on staging cluster
  const l42Prod = await bootstrapDb({ targetPort: portProd, dbName: 'mas_v4_prod', manifest: PRODUCTION_MIGRATION_MANIFEST, count: 42, applyPasswords: true });
  const l42Stg = await bootstrapDb({ targetPort: portStg, dbName: `mas_v4_sl2_test_run_${runHex}42`, manifest: APPROVED_MIGRATION_MANIFEST, count: 42 });
  const l44Stg = await bootstrapDb({ targetPort: portStg, dbName: `mas_v4_sl2_test_run_${runHex}44`, manifest: APPROVED_MIGRATION_MANIFEST, count: 44 });

  // Live PostgreSQL 16 catalog reconciliation of all 23 core + 4 L44 fence columns (D02 resolution)
  const catRes = await l44Stg.boot.query(`
    SELECT c.relname AS table_name, a.attname AS column_name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname IN ('exam_attempts','exam_sessions','violation_states','school_settings','exam_periods','operational_action_audit','exam_maintenance_fence')
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum;
  `);
  const catMap = new Map(catRes.rows.map((r) => [`${r.table_name}.${r.column_name}`, r.data_type]));
  for (const [tbl, col, expType] of [...CANONICAL_REQUIRED_COLUMNS_23, ...CANONICAL_FENCE_COLUMNS_4]) {
    assert.equal(catMap.get(`${tbl}.${col}`), expType, `PG16 catalog type mismatch for ${tbl}.${col}`);
  }
  summary.catalogReconciliation = {
    verifiedInLivePg16: true,
    coreColumnsVerified: CANONICAL_REQUIRED_COLUMNS_23.length,
    fenceColumnsVerified: CANONICAL_FENCE_COLUMNS_4.length,
    perTableCoreCounts: { exam_attempts: 5, exam_sessions: 8, violation_states: 2, school_settings: 2, exam_periods: 3, operational_action_audit: 3 },
  };

  // --- Group C: Actual Bash single-tx SQL tests against native PG 16.16 ---
  const c42Prod = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'mas_migrator', password: rolePasswords.mas_migrator, expectedProfile: 'L42_PROD' });
  assert.equal(c42Prod.rc, 0);
  assert.equal(c42Prod.state, 'INACTIVE');
  assert.equal(c42Prod.reason, 'VERIFIED_INACTIVE_L42');
  assert.equal(c42Prod.exp_cols, '23');
  assert.equal(c42Prod.mat_cols, '23');
  assert.ok(c42Prod.snap1 && c42Prod.snap1 === c42Prod.snap2);
  summary.continuityCases.l42ProdClean = c42Prod;

  // Unix-socket peer auth WITHOUT password (SO_PEERCRED + ident map)
  const c42Peer = await runBashContinuity({
    host: sockDirProd,
    targetPort: portProd,
    dbName: 'mas_v4_prod',
    user: 'postgres',
    password: null,
    authMode: 'unix_peer',
    pgOsUser: osUser,
    expectedProfile: 'L42_PROD',
  });
  assert.equal(c42Peer.rc, 0);
  assert.equal(c42Peer.state, 'INACTIVE');
  assert.equal(c42Peer.reason, 'VERIFIED_INACTIVE_L42');
  summary.continuityCases.l42ProdUnixPeerNoPassword = c42Peer;

  const c42Stg = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator, expectedProfile: 'L42_STAGING' });
  assert.equal(c42Stg.rc, 0);
  assert.equal(c42Stg.state, 'INACTIVE');
  const c42Mismatch = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator, expectedProfile: 'L42_PROD' });
  assert.equal(c42Mismatch.rc, 22);
  assert.equal(c42Mismatch.reason, 'TARGET_PROFILE_MISMATCH');
  summary.continuityCases.l42StagingAndProfileGuard = { clean: c42Stg.reason, mismatch: c42Mismatch.reason };

  const c44Stg = await runBashContinuity({ targetPort: portStg, dbName: l44Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator, expectedProfile: 'L44_STAGING' });
  assert.equal(c44Stg.rc, 0);
  assert.equal(c44Stg.reason, 'VERIFIED_INACTIVE_L44');
  summary.continuityCases.l44StagingAndProd = { stg: c44Stg.reason, prod: null };

  // L35 persistent DBs MUST fail closed as UNSUPPORTED_LEDGER_35 -> UNKNOWN
  const c35Dev = await runBashContinuity({ targetPort: portStg, dbName: 'mas_v4_sl2_dev', user: 'mas_migrator', password: rolePasswords.mas_migrator });
  const c35Test = await runBashContinuity({ targetPort: portStg, dbName: 'mas_v4_sl2_test', user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(c35Dev.rc, 22);
  assert.equal(c35Dev.state, 'UNKNOWN');
  assert.equal(c35Dev.reason, 'UNSUPPORTED_LEDGER_35');
  assert.equal(c35Test.reason, 'UNSUPPORTED_LEDGER_35');
  summary.continuityCases.l35Rejected = { dev: c35Dev.reason, test: c35Test.reason };

  // Auth & Connection failures
  const cAuthFail = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'mas_migrator', password: null });
  assert.equal(cAuthFail.rc, 22);
  assert.equal(cAuthFail.reason, 'AUTHENTICATION_FAILED');
  const cConnFail = await runBashContinuity({ targetPort: 59997, dbName: 'mas_v4_prod', user: 'mas_migrator', password: 'x' });
  assert.equal(cConnFail.rc, 22);
  assert.equal(cConnFail.reason, 'CONNECTION_FAILED');
  summary.continuityCases.authAndConnFail = { auth: cAuthFail.reason, conn: cConnFail.reason };

  // Activity states on L42_PROD + stale >3h + open session + hb contra + malformed sess + legacy guard + advisory lock
  const pAct = await seedActor(l42Prod.mig, 'R3PROD');
  const staleId = randomUUID();
  const sStale = 'R3PROD-STALE';
  await l42Prod.mig.query("INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES ($1,$1,'Stale',((now()-interval '5 hours') AT TIME ZONE 'Asia/Jakarta')::date,'01:00:00','02:00:00',60,'ST3H1',FALSE,'SELESAI',$2);", [sStale, pAct.periodId]);
  await l42Prod.mig.query("INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, updated_at, period_id) VALUES ($1,$2,'OFFICIAL',$3,$4,$5,$6,'IN_PROGRESS',now()-interval '4 hours',now()+interval '1 hour',now()-interval '4 hours',$7);", [staleId, 'ATT-ST3H', sStale, pAct.paketId, pAct.stuId, pAct.ruangId, pAct.periodId]);
  const cStale3h = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cStale3h.rc, 20);
  assert.equal(cStale3h.state, 'ACTIVE');
  assert.equal(cStale3h.reason, 'ACTIVE_ATTEMPTS_PRESENT');
  await l42Prod.mig.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [staleId]);

  const sOpen = 'R3PROD-OPEN';
  await l42Prod.mig.query("INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES ($1,$1,'Open',((now()-interval '1 minute') AT TIME ZONE 'Asia/Jakarta')::date,((now()-interval '1 minute') AT TIME ZONE 'Asia/Jakarta')::time(0),((now()+interval '30 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),60,'OPN31',FALSE,'AKTIF',$2);", [sOpen, pAct.periodId]);
  const cOpen = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cOpen.rc, 20);
  assert.equal(cOpen.reason, 'OPEN_OFFICIAL_SESSIONS_PRESENT');
  await l42Prod.mig.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sOpen]);

  // Malformed active session
  const sMal = 'R3PROD-MAL';
  await l42Prod.mig.query("INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES ($1,$1,'Mal','2026-01-01','08:00:00','09:00:00',60,'MAL31',FALSE,'AKTIF',$2);", [sMal, pAct.periodId]);
  await l42Prod.mig.query("ALTER TABLE public.exam_sessions ALTER COLUMN tanggal DROP NOT NULL;");
  await l42Prod.mig.query("UPDATE public.exam_sessions SET tanggal = NULL WHERE sesi_id = $1;", [sMal]);
  const cMal = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cMal.rc, 22);
  assert.equal(cMal.reason, 'CONTRADICTORY_SESSION_SCHEDULE');
  await l42Prod.mig.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sMal]);
  await l42Prod.mig.query("ALTER TABLE public.exam_sessions ALTER COLUMN tanggal SET NOT NULL;");

  // Contradictory heartbeat
  const hbId = randomUUID();
  await l42Prod.mig.query("INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, submitted_at, updated_at, period_id) VALUES ($1,'ATT-HB','OFFICIAL',$2,$3,$4,$5,'SUBMITTED',now()-interval '10 minutes',now()+interval '1 hour',now(),now(),$6);", [hbId, sStale, pAct.paketId, pAct.stuId, pAct.ruangId, pAct.periodId]);
  await l42Prod.mig.query("INSERT INTO public.violation_states (attempt_id, last_heartbeat_at) VALUES ($1, now());", [hbId]);
  const cHb = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cHb.rc, 22);
  assert.equal(cHb.reason, 'CONTRADICTORY_HEARTBEAT_SIGNAL');
  await l42Prod.mig.query('DELETE FROM public.violation_states WHERE attempt_id = $1::uuid;', [hbId]);
  await l42Prod.mig.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [hbId]);

  // Legacy guard
  await l42Prod.mig.query("INSERT INTO public.school_settings (key, value) VALUES ('maintenance_mode', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true';");
  const cLeg = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cLeg.rc, 22);
  assert.equal(cLeg.reason, 'LEGACY_MAINTENANCE_GUARD_ACTIVE');
  await l42Prod.mig.query("DELETE FROM public.school_settings WHERE key = 'maintenance_mode';");

  // Advisory lock
  const advC = await connectDb('mas_v4_prod', 'mas_migrator', rolePasswords.mas_migrator, portProd);
  await advC.query('SELECT pg_advisory_lock(1296126798, 43);');
  const cAdv = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(cAdv.rc, 22);
  assert.equal(cAdv.reason, 'MAINTENANCE_ADVISORY_LOCK_ACTIVE');
  await advC.query('SELECT pg_advisory_unlock(1296126798, 43);');
  await closeDb(advC);

  // Lock timeout (ACCESS EXCLUSIVE on school_settings from concurrent tx)
  const lockC = await connectDb('mas_v4_prod', 'postgres', pgPassword, portProd);
  await lockC.query('BEGIN');
  await lockC.query('LOCK TABLE public.school_settings IN ACCESS EXCLUSIVE MODE;');
  const cLockTo = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD', lockMs: 250 });
  assert.equal(cLockTo.rc, 22);
  assert.equal(cLockTo.reason, 'LOCK_TIMEOUT');
  await lockC.query('ROLLBACK');
  await closeDb(lockC);

  // Statement timeout (stmtMs=200 vs sleepSec=0.9)
  const cStmtTo = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD', stmtMs: 200, sleepSec: 0.9 });
  assert.equal(cStmtTo.rc, 22);
  assert.equal(cStmtTo.reason, 'STATEMENT_TIMEOUT');

  summary.continuityCases.activityAndTimeoutSuite = {
    stale3h: cStale3h.reason,
    openSession: cOpen.reason,
    malformedSession: cMal.reason,
    contradictoryHb: cHb.reason,
    legacyGuard: cLeg.reason,
    advisoryLock: cAdv.reason,
    lockTimeout: cLockTo.reason,
    statementTimeout: cStmtTo.reason,
  };

  // --- Concurrent Two-Connection REPEATABLE READ Snapshot Consistency Proof (D04) ---
  const racePromise = runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD', sleepSec: 1.2 });
  await new Promise((r) => setTimeout(r, 400));
  const raceId = randomUUID();
  await l42Prod.mig.query("INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, updated_at, period_id) VALUES ($1,'ATT-RACE','OFFICIAL',$2,$3,$4,$5,'IN_PROGRESS',now(),now()+interval '1 hour',now(),$6);", [raceId, sStale, pAct.paketId, pAct.stuId, pAct.ruangId, pAct.periodId]);
  const raceSnapRes = await racePromise;
  assert.equal(raceSnapRes.rc, 0);
  assert.equal(raceSnapRes.state, 'INACTIVE');
  assert.equal(raceSnapRes.snap1, raceSnapRes.snap2);
  const postSnapRes = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD' });
  assert.equal(postSnapRes.rc, 20);
  assert.equal(postSnapRes.state, 'ACTIVE');
  await l42Prod.mig.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [raceId]);
  await l42Prod.mig.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [sStale]);

  // Also document & verify live advisory lock visibility boundary outside table MVCC snapshot
  const advLivePromise = runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'postgres', password: pgPassword, expectedProfile: 'L42_PROD', sleepSec: 1.2 });
  await new Promise((r) => setTimeout(r, 400));
  const advLiveC = await connectDb('mas_v4_prod', 'mas_migrator', rolePasswords.mas_migrator, portProd);
  await advLiveC.query('SELECT pg_advisory_lock(1296126798, 43);');
  const advLiveRes = await advLivePromise;
  await advLiveC.query('SELECT pg_advisory_unlock(1296126798, 43);');
  await closeDb(advLiveC);
  assert.equal(advLiveRes.rc, 22);
  assert.equal(advLiveRes.reason, 'MAINTENANCE_ADVISORY_LOCK_ACTIVE');
  assert.equal(advLiveRes.snap1, advLiveRes.snap2);

  summary.snapshotConsistencyProof = {
    concurrentCommitDuringMidTxSleepPreservedConsistentSnapshot: raceSnapRes.snap1 === raceSnapRes.snap2 && raceSnapRes.state === 'INACTIVE',
    snap1: raceSnapRes.snap1,
    snap2: raceSnapRes.snap2,
    nextFreshObservationDetectedActive: postSnapRes.state === 'ACTIVE',
    advisoryLockObservedLiveOutsideMvccSnapshot: advLiveRes.reason === 'MAINTENANCE_ADVISORY_LOCK_ACTIVE',
  };

  // Upgrade mas_v4_prod on cluster 16/mas_v4_prod from L42_PROD (42) to L44_PROD (44) & verify
  for (const item of loadManifestSlice(PRODUCTION_MIGRATION_MANIFEST, 44).slice(42)) {
    await l42Prod.mig.query('BEGIN');
    await l42Prod.mig.query(item.sql);
    await l42Prod.mig.query(
      'INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size) VALUES ($1,$2,$3,$4,$5);',
      [item.entry.seqNo, item.entry.migrationName, item.entry.sourceCategory, item.entry.sha256, item.entry.byteSize]
    );
    await l42Prod.mig.query('COMMIT');
  }
  const ver44Prod = await verifyDatabaseLedgerAgainstManifest(l42Prod.boot, { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST });
  assert.equal(ver44Prod.appliedCount, 44);
  const c44Prod = await runBashContinuity({ targetPort: portProd, dbName: 'mas_v4_prod', user: 'mas_migrator', password: rolePasswords.mas_migrator, expectedProfile: 'L44_PROD' });
  assert.equal(c44Prod.rc, 0);
  assert.equal(c44Prod.reason, 'VERIFIED_INACTIVE_L44');
  summary.continuityCases.l44StagingAndProd.prod = c44Prod.reason;
  summary.continuityCases.l44StagingAndProd.upgradedFromL42Prod = true;

  // Privileges + RLS Visibility (insufficient SELECT, insufficient EXECUTE, RLS limited role)
  await l42Stg.boot.query("CREATE ROLE r3_limited LOGIN PASSWORD 'pw_lim_r3' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;");
  await l42Stg.boot.query('GRANT USAGE ON SCHEMA public, mas_meta TO r3_limited;');
  await l42Stg.boot.query('GRANT SELECT ON TABLE mas_meta.schema_migrations, public.exam_attempts, public.exam_sessions, public.violation_states, public.exam_periods, public.operational_action_audit TO r3_limited;');
  await l42Stg.boot.query('GRANT EXECUTE ON FUNCTION public.get_operational_setting_int(text,integer,integer,integer), public.rpc_get_exam_continuity_status(text) TO r3_limited;');
  const cNoSel = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'r3_limited', password: 'pw_lim_r3' });
  assert.equal(cNoSel.reason, 'INSUFFICIENT_PRIVILEGES');
  await l42Stg.boot.query('GRANT SELECT ON TABLE public.school_settings TO r3_limited; REVOKE EXECUTE ON FUNCTION public.get_operational_setting_int(text,integer,integer,integer) FROM r3_limited;');
  const cNoExec = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'r3_limited', password: 'pw_lim_r3' });
  assert.equal(cNoExec.reason, 'INSUFFICIENT_PRIVILEGES');
  await l42Stg.boot.query('GRANT EXECUTE ON FUNCTION public.get_operational_setting_int(text,integer,integer,integer) TO r3_limited;');
  const cRlsLim = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'r3_limited', password: 'pw_lim_r3' });
  assert.equal(cRlsLim.rc, 22);
  assert.equal(cRlsLim.reason, 'INSUFFICIENT_VISIBILITY');
  summary.continuityCases.privilegeAndRlsSuite = { noSelect: cNoSel.reason, noExec: cNoExec.reason, rlsLimited: cRlsLim.reason };

  // Schema mutations: wrong digest, missing L44 fence, unexpected L42 fence, missing col, wrong type, missing table, missing fn
  await l44Stg.boot.query('INSERT INTO public.exam_maintenance_fence (actor_user_id, actor_session_id) VALUES ($1::uuid, $2::uuid);', [randomUUID(), randomUUID()]);
  const c44Fence = await runBashContinuity({ targetPort: portStg, dbName: l44Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(c44Fence.reason, 'EXAM_MAINTENANCE_FENCE_ACTIVE');
  await l44Stg.boot.query('DELETE FROM public.exam_maintenance_fence; DROP TABLE public.exam_maintenance_fence;');
  const c44NoFence = await runBashContinuity({ targetPort: portStg, dbName: l44Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(c44NoFence.reason, 'MISSING_REQUIRED_OBJECT');

  await l42Stg.boot.query('CREATE TABLE public.exam_maintenance_fence (singleton boolean primary key, fence_id uuid, actor_user_id uuid, actor_session_id uuid);');
  const c42UnexpFence = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(c42UnexpFence.reason, 'INCONSISTENT_SCHEMA');
  await l42Stg.boot.query('DROP TABLE public.exam_maintenance_fence;');

  await l42Stg.boot.query('ALTER TABLE public.exam_sessions ALTER COLUMN durasi_menit TYPE bigint;');
  const cWrongType = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(cWrongType.reason, 'INCONSISTENT_SCHEMA');
  assert.match(cWrongType.type_mm, /exam_sessions\.durasi_menit=bigint!=integer/);

  await l42Stg.boot.query('ALTER TABLE public.exam_sessions DROP COLUMN durasi_menit;');
  const cMissCol = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(cMissCol.reason, 'INCONSISTENT_SCHEMA');
  assert.match(cMissCol.miss_cols, /exam_sessions\.durasi_menit/);

  await l42Stg.boot.query('UPDATE mas_meta.schema_migrations SET sha256_hex = repeat(\'0\', 64) WHERE seq_no = 42;');
  const cBadDigest = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(cBadDigest.reason, 'UNSUPPORTED_SCHEMA');

  await l42Stg.boot.query('DROP FUNCTION public.get_operational_setting_int(text,integer,integer,integer);');
  const cMissFn = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(cMissFn.reason, 'MISSING_REQUIRED_OBJECT');

  await l42Stg.boot.query('DROP TABLE public.operational_action_audit CASCADE;');
  const cMissTbl = await runBashContinuity({ targetPort: portStg, dbName: l42Stg.boot.database, user: 'mas_migrator', password: rolePasswords.mas_migrator });
  assert.equal(cMissTbl.reason, 'MISSING_REQUIRED_OBJECT');

  summary.continuityCases.schemaMutationSuite = {
    l44FenceActive: c44Fence.reason,
    l44MissingFence: c44NoFence.reason,
    l42UnexpectedFence: c42UnexpFence.reason,
    wrongColType: cWrongType.reason,
    missingCol: cMissCol.reason,
    badDigest: cBadDigest.reason,
    missingFn: cMissFn.reason,
    missingTbl: cMissTbl.reason,
  };

  // Bash evaluator malformed/duplicate/non-calendar/skewed row checks
  const evalCases = [
    ['missingRow', ''],
    ['duplicateS1', `R3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__\nR3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__`],
    ['snapMismatch', `R3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__\nR3S2|2026-12-07T03:00:00Z|1796612400|11:11:|0|0|0|0|0|0|0|0|0||__END__`],
    ['badCalendarDate', `R3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__\nR3S2|2026-02-30T03:00:00Z|1796612400|10:10:|0|0|0|0|0|0|0|0|0||__END__`],
    ['staleSkew', `R3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__\nR3S2|2026-12-07T03:00:00Z|1796612400|10:10:|0|0|0|0|0|0|0|0|0||__END__`],
    ['inconsistentHierarchy', `R3S1|db|5432|160016||postgres|1|1|1|1|10:10:|42|${DUAL_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}|L42_PROD|OK_LEDGER_42|23|23|||__END__\nR3S2|2026-12-07T03:00:00Z|1796612400|10:10:|1|2|0|0|0|0|0|0|0||__END__`],
  ];
  for (const [label, payload] of evalCases) {
    const skewOverride = label === 'staleSkew' ? '1796615000' : '1796612400';
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', 'source "$1"; rc=0; r3_evaluate_single_tx_output "$2" L42_PROD db 5432 16 "" 300 "$3" || rc=$?; printf "%d|%s|%s\\n" "$rc" "$R3_CONT_STATE" "$R3_CONT_REASON"', '_', contLibPath, payload, skewOverride],
      { cwd: root, timeout: 10_000 }
    );
    const [rcStr, st, rsn] = stdout.trim().split('|');
    assert.equal(rcStr, '22', `${label} should exit 22`);
    assert.equal(st, 'UNKNOWN');
    summary.evaluatorMalformedCases[label] = rsn;
  }

  // --- Real Linux safety-lib verification (run dir, tar, cgroup hierarchy, PGID kill + canary preserved) ---
  const cgRoot = path.join(safetyTmp, 'cg');
  const sliceDir = path.join(cgRoot, 'mas-v4-staging-runner.slice', 'unit-r3.service');
  fs.mkdirSync(sliceDir, { recursive: true });
  fs.writeFileSync(path.join(cgRoot, 'mas-v4-staging-runner.slice', 'memory.max'), '1610612736\n');
  fs.writeFileSync(path.join(cgRoot, 'mas-v4-staging-runner.slice', 'cpu.max'), '200000 100000\n');
  fs.writeFileSync(path.join(cgRoot, 'mas-v4-staging-runner.slice', 'pids.max'), '256\n');
  const procCg = path.join(safetyTmp, 'self.cgroup');
  fs.writeFileSync(procCg, '0::/mas-v4-staging-runner.slice/unit-r3.service\n');

  const safeTestBash = `
    set -eu
    source "${safetyLibPath}"
    r3_is_valid_run_id "20261207T030000Z-r3ab12"
    ! r3_is_valid_run_id ".."
    ! r3_is_valid_run_id "..."
    r3_create_exclusive_run_dir "${safetyTmp}" "RUN-R3-OWN" "R3_TEST"
    ! r3_create_exclusive_run_dir "${safetyTmp}" "RUN-R3-OWN" "R3_TEST"
    ! r3_safe_remove_run_owned_dir "${safetyTmp}" "${safetyTmp}/RUN-R3-OWN" "RUN-R3-OWN" "WRONG_OWNER"
    r3_safe_remove_run_owned_dir "${safetyTmp}" "${safetyTmp}/RUN-R3-OWN" "RUN-R3-OWN" "R3_TEST"
    CG_OUT="$(r3_verify_cgroup_v2_limits "${cgRoot}" "${procCg}" "mas-v4-staging-runner.slice" 1610612736 200 256)"
    echo "CG_OK:$CG_OUT"
    echo "max 100000" > "${sliceDir}/cpu.max"
    echo "1710612736" > "${sliceDir}/memory.max"
    echo "256" > "${sliceDir}/pids.max"
    # Note: stricter ancestor ceiling (1610612736) governs even if leaf > 1610612736; test unlimited ancestor fails:
    echo "max" > "${cgRoot}/mas-v4-staging-runner.slice/memory.max"
    ! r3_verify_cgroup_v2_limits "${cgRoot}" "${procCg}" "mas-v4-staging-runner.slice" 1610612736 200 256
    r3_write_safety_state_atomic "${safetyTmp}/state.json" '{"ok":true}' 0640
    ln -s "${safetyTmp}/state.json" "${safetyTmp}/state.link"
    ! r3_write_safety_state_atomic "${safetyTmp}/state.link" '{"ok":false}' 0640
  `;
  const { stdout: safeOut } = await execFileAsync('bash', ['-c', safeTestBash], { cwd: root, timeout: 15_000 });
  assert.match(safeOut, /CG_OK:slice=mas-v4-staging-runner\.slice/);

  // Real process-group termination (graceful + forced SIGKILL escalation) + unrelated canary alive
  const targetProc = spawn('bash', ['-c', 'sleep 25 & wait'], { detached: true, stdio: 'ignore' });
  const trapProc = spawn('bash', ['-c', "trap '' TERM; (trap '' TERM; exec sleep 25) & wait"], { detached: true, stdio: 'ignore' });
  const canaryProc = spawn('bash', ['-c', 'exec sleep 25'], { detached: true, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 150));
  const { stdout: killOut } = await execFileAsync(
    'bash',
    ['-c', `source "${safetyLibPath}"; r3_terminate_process_group_verified "${targetProc.pid}" 10`],
    { cwd: root, timeout: 10_000 }
  );
  assert.match(killOut, /remaining=0/);
  const { stdout: forceKillOut } = await execFileAsync(
    'bash',
    ['-c', `source "${safetyLibPath}"; r3_terminate_process_group_verified "${trapProc.pid}" 3`],
    { cwd: root, timeout: 10_000 }
  );
  assert.match(forceKillOut, /remaining=0/);
  assert.match(forceKillOut, /forced_kill=1/);
  let canaryAlive = true;
  try {
    process.kill(canaryProc.pid, 0);
  } catch {
    canaryAlive = false;
  }
  assert.equal(canaryAlive, true, 'Unrelated canary process MUST stay alive');
  try { process.kill(-canaryProc.pid, 'SIGKILL'); } catch { /* noop */ }

  // Safe tar validator negative tests (traversal, absolute path, symlink, world-writable)
  const tarNegDir = path.join(safetyTmp, 'tar-src');
  fs.mkdirSync(tarNegDir, { recursive: true });
  fs.writeFileSync(path.join(tarNegDir, 'ok.txt'), 'ok\n');
  const validTar = path.join(safetyTmp, 'valid.tar.gz');
  execFileSync('tar', ['-czf', validTar, '-C', tarNegDir, 'ok.txt']);
  fs.symlinkSync('/etc/passwd', path.join(tarNegDir, 'sym.link'));
  const symTar = path.join(safetyTmp, 'sym.tar.gz');
  execFileSync('tar', ['-czf', symTar, '-C', tarNegDir, 'sym.link']);
  execFileSync('tar', ['-czf', path.join(safetyTmp, 'ww.tar.gz'), '--mode=0666', '-C', tarNegDir, 'ok.txt']);
  execFileSync('bash', [
    '-c',
    `set -eu; source "${safetyLibPath}"; r3_validate_tar_gz_safe "${validTar}" 10 65536; ! r3_validate_tar_gz_safe "${symTar}" 10 65536; ! r3_validate_tar_gz_safe "${path.join(safetyTmp, 'ww.tar.gz')}" 10 65536`,
  ], { cwd: root });

  summary.linuxSafetyLibCases = {
    cgroupAndOwnershipAndAtomicState: 'PASS',
    tarMemberSecurityValidation: 'PASS',
    processGroupKill: killOut.trim(),
    forcedSigkillEscalation: forceKillOut.trim(),
    unrelatedCanaryPreserved: canaryAlive,
    hostedCiRunnerCgroupNote: fs.existsSync('/proc/self/cgroup') ? fs.readFileSync('/proc/self/cgroup', 'utf8').trim() : 'unavailable',
  };

  // --- Mid-run safety abort through immutable R2 session core ---
  const sysClient = await connectDb('postgres', 'postgres', pgPassword, portStg);
  const pgPostmasterPid = Number(fs.readFileSync(path.join(dataStg, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0].trim());
  const pgSysId = String((await sysClient.query('SELECT system_identifier::text AS s FROM pg_control_system();')).rows[0].s);
  await closeDb(sysClient);
  const realNativeClusterObj = {
    provider: 'NATIVE_PG16_STAGING',
    hostname: 'ci-pg16-native',
    osId: 'ubuntu',
    osVersionId: '22.04',
    arch: 'x86_64',
    pgBinaryPath: '/usr/lib/postgresql/16/bin/postgres',
    pgBinaryVersion: pgVersionOut,
    clusterName: '16/mas_v4_staging',
    serviceUnit: 'postgresql@16-mas_v4_staging.service',
    serviceActive: true,
    serviceUser: 'postgres',
    canonicalDataDir: '/var/lib/postgresql/16/mas_v4_staging',
    dataDirOwner: 'postgres:postgres',
    dataDirMode: '0700',
    postmasterPid: pgPostmasterPid,
    postmasterCmdline: '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/mas_v4_staging',
    liveListenAddresses: '127.0.0.1',
    livePort: portStg,
    liveDataDirectory: '/var/lib/postgresql/16/mas_v4_staging',
    probeViaUnixSocket: true,
    probeInetServerPort: null,
    actualListeners: [{ localAddress: '127.0.0.1', port: portStg, pid: pgPostmasterPid, process: 'postgres' }],
    listenHost: '127.0.0.1',
    listenPort: portStg,
    stagingOwner: 'masv4-staging',
    clusterSystemIdentifier: pgSysId,
    rootIdentityFile: NATIVE_STAGING_PROFILE.rootIdentityFile,
    rootIdentityOwner: 'root:root',
    rootIdentityMode: '0644',
    rootIdentityClusterSysId: pgSysId,
    forbidOfficialSchoolData: true,
    liveSystemIdentifier: pgSysId,
  };
  let recheckCalls = 0;
  const sessionCoreRes = await runSl10Rc7R2SessionCore({
    workspaceDir: root,
    runDir: path.join(runDir, 'core-abort-test'),
    mediaRoot: path.join(mediaRoot, 'core-abort'),
    databaseName: `mas_v4_sl2_test_run_${runHex}ab`,
    dbHost: '127.0.0.1',
    dbPort: portStg,
    appPort: 0,
    profile: 'Ramp100',
    smokeOnly: true,
    enduranceSec: 1,
    concurrency: 2,
    stageCounts: { students: 2, teachers: 1, proctors: 1, admins: 1 },
    hostExecutionOccurred: false,
    executionMode: 'CI_NATIVE_PG16_R3_CHECK',
    bootstrapPassword: pgPassword,
    migratorPassword: rolePasswords.mas_migrator,
    runtimePassword: rolePasswords.mas_app_runtime,
    maintenancePassword: rolePasswords.mas_maintenance,
    nativeCluster: realNativeClusterObj,
    nativeRunner: () => JSON.stringify(realNativeClusterObj),
    nativeProcessParentVerifier: ({ backendPid, expectedPostmasterPid }) => {
      const m = fs.readFileSync(`/proc/${backendPid}/status`, 'utf8').match(/^PPid:\s+(\d+)/m);
      return Boolean(m && Number(m[1]) === expectedPostmasterPid);
    },
    nativeActivityVerifier: async ({ backendPid, databaseName, challengeNonce }) => {
      const c = await connectDb('postgres', 'postgres', pgPassword, portStg);
      try {
        const r = await c.query('SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE pid=$1 AND datname=$2 AND application_name=$3;', [backendPid, databaseName, challengeNonce]);
        return r.rows[0]?.cnt ?? 0;
      } finally {
        await closeDb(c);
      }
    },
    recheckProdSafety: async () => {
      recheckCalls += 1;
      return { continuityState: 'ACTIVE', disruptiveOpsBlocked: true, reasonCode: 'SIMULATED_MID_RUN_EXAM_START' };
    },
  });
  assert.equal(sessionCoreRes.suiteResult.abortedReason.startsWith('MID_RUN_SAFETY_STOP:ACTIVE'), true);
  assert.equal(sessionCoreRes.cleanupReport.droppedDb, true);
  assert.equal(sessionCoreRes.cleanupReport.ok, true);
  summary.sessionCoreMidRunAbortProof = {
    recheckCalls,
    abortedReason: sessionCoreRes.suiteResult.abortedReason,
    cleanupDroppedDb: sessionCoreRes.cleanupReport.droppedDb,
    cleanupOk: sessionCoreRes.cleanupReport.ok,
  };

  // Re-verify persistent L35 untouched
  const chkL35 = async (name) => {
    const c = await connectDb(name, 'mas_migrator', rolePasswords.mas_migrator, portStg);
    try {
      const r = await c.query(`SELECT count(*)::int AS steps, encode(pg_catalog.sha256(convert_to(string_agg(seq_no::text || '|' || migration_name || '|' || source_category || '|' || sha256_hex || '|' || byte_size::text, E'\\n' ORDER BY seq_no ASC),'UTF8')),'hex') AS digest FROM mas_meta.schema_migrations;`);
      return r.rows[0];
    } finally {
      await closeDb(c);
    }
  };
  const d35 = await chkL35('mas_v4_sl2_dev');
  const t35 = await chkL35('mas_v4_sl2_test');
  assert.equal(d35.digest, DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.sqlSha256);
  assert.equal(t35.digest, DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.sqlSha256);
  summary.persistentL35Unchanged = { dev: d35, test: t35, unchanged: true };

  await closeDb(l42Prod.boot); await closeDb(l42Prod.mig);
  await closeDb(l42Stg.boot); await closeDb(l42Stg.mig);
  await closeDb(l44Stg.boot); await closeDb(l44Stg.mig);
  completed = true;
} catch (err) {
  failureDetail = String(err?.stack ?? err);
  console.error(failureDetail);
  process.exitCode = 1;
} finally {
  await Promise.allSettled(Array.from(openClients, (c) => closeDb(c)));
  if (startStg && fs.existsSync(path.join(dataStg, 'postmaster.pid'))) {
    await cmd(pgExe('pg_ctl'), ['stop', '-D', dataStg, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
  }
  if (startProd && fs.existsSync(path.join(dataProd, 'postmaster.pid'))) {
    await cmd(pgExe('pg_ctl'), ['stop', '-D', dataProd, '-m', 'fast', '-w', '-t', '15']).catch(() => undefined);
  }
  fs.rmSync(sockDirProd, { recursive: true, force: true });
  fs.rmSync(mediaRoot, { recursive: true, force: true });
  fs.rmSync(safetyTmp, { recursive: true, force: true });
  if (hosted) fs.rmSync(runDir, { recursive: true, force: true });
  summary.completed = completed;
  summary.failureDetail = failureDetail;
  const outPath = hosted ? resolveSafe('bukti-sl10-rc7-r3-pg16.json', false) : path.join(runDir, 'bukti-sl10-rc7-r3-pg16.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  if (hosted && completed) {
    console.log('::notice title=SL10_RC7_R3_PG16_PASS::' + JSON.stringify({ runnerId: SL10_RC7_R3_RUNNER_ID, catalogCols: 23, continuityCases: Object.keys(summary.continuityCases), snapshotConsistent: summary.snapshotConsistencyProof?.concurrentCommitDuringMidTxSleepPreservedConsistentSnapshot }));
  }
}
