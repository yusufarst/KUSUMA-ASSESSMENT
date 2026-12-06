// Sanitized PostgreSQL 16.16 Native CI Verification for SL10-RC7-R2:
// Proves BOTH corrected real host-session lifecycle (create -> approved 0->44 bootstrap -> ledger 44 verify ->
// synthetic fixtures -> worker -> 20 real-app scenarios + achieved concurrency -> fail-loud cleanup)
// AND defect reproduction, collision/prod/dev/test rejections, bootstrap-failure cleanup,
// Ledger 35 explicit rejection, Dual-Ledger 42 & 44 compatibility, and strict malformed-row rejections.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  SL10_RC7_R2_RUNNER_ID,
  assertFailClosedTargetIsolation,
  evaluateStopConditions,
  queryAuthoritativeExamContinuity,
  runAdapterSelfTest,
} from './sl10-rc7-r2-adapter.mjs';
import {
  CONTINUITY_SAFETY_BOUNDARY,
  DUAL_LEDGER_CONTINUITY_PIN,
  decideDualLedgerContinuityOutcome,
} from './sl10-rc7-r2-continuity-contract.mjs';
import {
  RC7_RELEASE_PIN,
  runSl10Rc7R2SessionCore,
} from './sl10-rc7-r2-session-core.mjs';
import {
  createVerifiedDisposableTestDatabase,
  dropVerifiedDisposableTestDatabase,
} from '../../apps/server/dist/db/disposableTestDb.js';
import { NATIVE_STAGING_PROFILE } from '../../apps/server/dist/db/isolationGuard.js';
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
const runHex = randomBytes(4).toString('hex');
const dbL42Stage = `mas_v4_sl2_test_run_${runHex}42`;
const dbL44Probe = `mas_v4_sl2_test_run_${runHex}44`;
const runDir = resolveSafe(path.join(directory, '.pg16-sl10-rc7-r2-' + randomUUID()), false);
const dataDir = path.join(runDir, 'cluster');
const dataDirL42Prod = path.join(runDir, 'cluster-l42p');
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-sl10rc7r2-media-'));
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
    application_name: 'kusuma-sl10-rc7-r2-ci',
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
  await superClient.query(`CREATE DATABASE ${superClient.escapeIdentifier(targetDbName)};`);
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
      await bootstrap.query(`ALTER ROLE ${roleName} WITH LOGIN PASSWORD ${bootstrap.escapeLiteral(pw)};`);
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

async function fingerprintDatabase(dbName) {
  const c = await connectDb(dbName, 'mas_migrator', rolePasswords.mas_migrator, port);
  try {
    const r = await c.query(`
      SELECT
        count(*)::int AS steps,
        encode(
          pg_catalog.sha256(
            convert_to(
              string_agg(seq_no::text || '|' || migration_name || '|' || source_category || '|' || sha256_hex || '|' || byte_size::text, E'\\n' ORDER BY seq_no ASC),
              'UTF8'
            )
          ),
          'hex'
        ) AS sql_digest,
        (SELECT count(*)::int FROM public.exam_attempts) AS attempts,
        (SELECT count(*)::int FROM public.students) AS students
      FROM mas_meta.schema_migrations;
    `);
    return r.rows[0];
  } finally {
    await closeDb(c);
  }
}

async function listDisposableDbs() {
  const c = await connectDb('postgres', 'postgres', pgPassword, port);
  try {
    const r = await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'mas\\_v4\\_sl2\\_test\\_run\\_%' ORDER BY datname;");
    return r.rows.map((x) => x.datname);
  } finally {
    await closeDb(c);
  }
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
    [stuUid, `${tag.toLowerCase()}@ci.synthetic.local`]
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
let emptyDbDefectReproduction = null;
let unsafeTargetRejections = null;
let existingCollisionRejection = null;
let bootstrapFailureCleanup = null;
let cleanupFailurePropagation = null;
let mixedLifecycleResult = null;
let studentOnlyLifecycleResult = null;
let ledger35RejectionProof = null;
let ledger42Compatibility = null;
let ledger44Compatibility = null;
let persistentL35Unchanged = null;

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

  // Build real native cluster binding tied to actual running PG16 postmaster & pg_stat_activity on 55432
  const pgPostmasterPid = Number(fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0].trim());
  assert.ok(Number.isInteger(pgPostmasterPid) && pgPostmasterPid > 0);
  const sysClient = await connectDb('postgres', 'postgres', pgPassword, port);
  const sysIdRow = await sysClient.query('SELECT system_identifier::text AS sysid FROM pg_control_system();');
  const pgSystemIdentifier = String(sysIdRow.rows[0]?.sysid ?? '');
  assert.match(pgSystemIdentifier, /^\d{10,25}$/);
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
    livePort: port,
    liveDataDirectory: '/var/lib/postgresql/16/mas_v4_staging',
    probeViaUnixSocket: true,
    probeInetServerPort: null,
    actualListeners: [{ localAddress: '127.0.0.1', port, pid: pgPostmasterPid, process: 'postgres' }],
    listenHost: '127.0.0.1',
    listenPort: port,
    stagingOwner: 'masv4-staging',
    clusterSystemIdentifier: pgSystemIdentifier,
    rootIdentityFile: NATIVE_STAGING_PROFILE.rootIdentityFile,
    rootIdentityOwner: 'root:root',
    rootIdentityMode: '0644',
    rootIdentityClusterSysId: pgSystemIdentifier,
    forbidOfficialSchoolData: true,
    liveSystemIdentifier: pgSystemIdentifier,
  };
  const nativeRunner = () => JSON.stringify(realNativeClusterObj);
  const nativeProcessParentVerifier = ({ backendPid, expectedPostmasterPid }) => {
    try {
      const statusTxt = fs.readFileSync(`/proc/${backendPid}/status`, 'utf8');
      const m = statusTxt.match(/^PPid:\s+(\d+)/m);
      return Boolean(m && Number(m[1]) === expectedPostmasterPid);
    } catch {
      return false;
    }
  };
  const nativeActivityVerifier = async ({ backendPid, databaseName, challengeNonce }) => {
    const c = await connectDb('postgres', 'postgres', pgPassword, port);
    try {
      const res = await c.query(
        'SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE pid = $1 AND datname = $2 AND application_name = $3;',
        [backendPid, databaseName, challengeNonce]
      );
      return res.rows[0]?.cnt ?? 0;
    } finally {
      await closeDb(c);
    }
  };
  const nativeHooks = {
    nativeCluster: realNativeClusterObj,
    nativeRunner,
    nativeProcessParentVerifier,
    nativeActivityVerifier,
  };

  // Seed persistent Ledger 35 permanent staging databases (mas_v4_sl2_dev & mas_v4_sl2_test) matching actual host
  const dev35Boot = await bootstrapDatabase({
    targetPort: port,
    targetDbName: 'mas_v4_sl2_dev',
    manifest: APPROVED_MIGRATION_MANIFEST,
    count: 35,
    applyRolePasswords: true,
  });
  await closeDb(dev35Boot.bootstrap);
  await closeDb(dev35Boot.migrator);

  const test35Boot = await bootstrapDatabase({
    targetPort: port,
    targetDbName: 'mas_v4_sl2_test',
    manifest: APPROVED_MIGRATION_MANIFEST,
    count: 35,
    applyRolePasswords: false,
  });
  await closeDb(test35Boot.bootstrap);
  await closeDb(test35Boot.migrator);

  const dev35FpBefore = await fingerprintDatabase('mas_v4_sl2_dev');
  const test35FpBefore = await fingerprintDatabase('mas_v4_sl2_test');
  assert.equal(dev35FpBefore.steps, 35);
  assert.equal(dev35FpBefore.sql_digest, DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.sqlSha256);
  assert.equal(test35FpBefore.sql_digest, DUAL_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.sqlSha256);

  // =========================================================================
  // 1. REPRODUCE ORIGINAL EMPTY-DATABASE BOOTSTRAP DEFECT
  // =========================================================================
  {
    const defectDbName = `mas_v4_sl2_test_run_${runHex.slice(0, 6)}ee`;
    const createdEmpty = await createVerifiedDisposableTestDatabase({
      host: '127.0.0.1',
      port,
      bootstrapPassword: pgPassword,
      databaseName: defectDbName,
      clusterProvider: 'NATIVE_PG16_STAGING',
      ...nativeHooks,
    });
    const emptyConn = await connectDb(createdEmpty.databaseName, 'mas_migrator', rolePasswords.mas_migrator, port);
    let reproducedErr = null;
    try {
      await verifyDatabaseLedgerAgainstManifest(emptyConn, {
        requireComplete: true,
        manifest: APPROVED_MIGRATION_MANIFEST,
      });
      throw new Error('UNEXPECTED_PASS_ON_EMPTY_DB');
    } catch (err) {
      reproducedErr = err;
    } finally {
      await closeDb(emptyConn);
      await dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port,
        bootstrapPassword: pgPassword,
        databaseName: createdEmpty.databaseName,
        clusterProvider: 'NATIVE_PG16_STAGING',
        ...nativeHooks,
      });
    }
    assert.ok(reproducedErr);
    assert.notEqual(reproducedErr.message, 'UNEXPECTED_PASS_ON_EMPTY_DB');
    emptyDbDefectReproduction = {
      reproduced: true,
      errorCode: reproducedErr.code ?? 'RELATION_MISSING',
      errorMessage: String(reproducedErr.message).slice(0, 200),
    };
  }

  // =========================================================================
  // 2. VERIFY REJECTION OF PRODUCTION & PERMANENT LEDGER-35 STAGING DATABASES
  // =========================================================================
  {
    const rejectedTargets = [];
    for (const [badDb, badPort] of [
      ['mas_v4_prod', 5432],
      ['mas_v4_prod', port],
      ['mas_v4_sl2_dev', port],
      ['mas_v4_sl2_test', port],
      ['postgres', port],
    ]) {
      let thrownCode = null;
      try {
        await createVerifiedDisposableTestDatabase({
          host: '127.0.0.1',
          port: badPort,
          bootstrapPassword: pgPassword,
          databaseName: badDb,
          clusterProvider: 'NATIVE_PG16_STAGING',
          ...nativeHooks,
        });
      } catch (err) {
        thrownCode = err.code ?? 'REJECTED';
      }
      assert.ok(thrownCode, `Unsafe target was NOT rejected: ${badDb}:${badPort}`);
      rejectedTargets.push({ target: `${badDb}:${badPort}`, code: thrownCode });
    }
    let dropDevRejected = null;
    try {
      await dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port,
        bootstrapPassword: pgPassword,
        databaseName: 'mas_v4_sl2_dev',
        clusterProvider: 'NATIVE_PG16_STAGING',
        ...nativeHooks,
      });
    } catch (err) {
      dropDevRejected = err.code ?? 'REJECTED';
    }
    assert.equal(dropDevRejected, 'DISPOSABLE_DB_DROP_FORBIDDEN');
    unsafeTargetRejections = { rejectedTargets, dropDevRejected, allRejected: true };
  }

  // =========================================================================
  // 3. VERIFY REJECTION OF EXISTING DISPOSABLE DB NAME COLLISION (NO DROP!)
  // =========================================================================
  {
    const collideDbName = `mas_v4_sl2_test_run_${runHex.slice(0, 6)}cc`;
    const adminC = await connectDb('postgres', 'postgres', pgPassword, port);
    await adminC.query(`CREATE DATABASE ${adminC.escapeIdentifier(collideDbName)};`);
    let collisionErr = null;
    try {
      await runSl10Rc7R2SessionCore({
        workspaceDir: root,
        databaseName: collideDbName,
        profile: 'Ramp100',
        ceiling: 4,
        smokeOnly: true,
        enduranceSec: 1,
        bootstrapPassword: pgPassword,
        migratorPassword: rolePasswords.mas_migrator,
        runtimePassword: rolePasswords.mas_app_runtime,
        maintenancePassword: rolePasswords.mas_maintenance,
        ...nativeHooks,
      });
      throw new Error('COLLISION_WAS_NOT_REJECTED');
    } catch (err) {
      collisionErr = err;
    }
    assert.equal(collisionErr?.code, 'DISPOSABLE_DB_ALREADY_EXISTS', `Unexpected collisionErr: ${collisionErr?.message}`);
    const stillThere = await adminC.query('SELECT count(*)::int AS cnt FROM pg_database WHERE datname = $1;', [collideDbName]);
    assert.equal(stillThere.rows[0].cnt, 1, 'Existing colliding DB MUST NOT be deleted!');
    await adminC.query(`DROP DATABASE ${adminC.escapeIdentifier(collideDbName)};`);
    await closeDb(adminC);
    existingCollisionRejection = { rejected: true, errorCode: collisionErr.code, existingDbPreserved: true };
  }

  // =========================================================================
  // 4. VERIFY FAILURE DURING BOOTSTRAP -> SAFE CLEANUP + EXPLICIT ERROR REPORTING
  // =========================================================================
  {
    const failDbName = `mas_v4_sl2_test_run_${runHex.slice(0, 6)}fa`;
    const failMediaRoot = path.join(runDir, 'fail-media-proof');
    let caughtErr = null;
    try {
      await runSl10Rc7R2SessionCore({
        workspaceDir: root,
        databaseName: failDbName,
        runDir: path.join(runDir, 'fail-run'),
        mediaRoot: failMediaRoot,
        profile: 'Ramp100',
        ceiling: 4,
        smokeOnly: true,
        enduranceSec: 1,
        bootstrapPassword: pgPassword,
        migratorPassword: rolePasswords.mas_migrator,
        runtimePassword: rolePasswords.mas_app_runtime,
        maintenancePassword: rolePasswords.mas_maintenance,
        injectFailureStage: 'AFTER_DB_CREATE_BEFORE_MIGRATE',
        ...nativeHooks,
      });
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr);
    assert.match(caughtErr.message, /INJECTED_BOOTSTRAP_FAILURE_AFTER_DB_CREATE/);
    assert.equal(caughtErr.cleanupReport?.droppedDb, true);
    assert.equal(caughtErr.cleanupReport?.removedMediaRoot, true);
    assert.equal(caughtErr.cleanupReport?.ok, true);
    const remaining = await listDisposableDbs();
    assert.equal(remaining.includes(failDbName), false);
    assert.equal(fs.existsSync(failMediaRoot), false);
    bootstrapFailureCleanup = {
      failureTriggered: true,
      droppedDb: caughtErr.cleanupReport.droppedDb,
      removedMediaRoot: caughtErr.cleanupReport.removedMediaRoot,
      cleanupOk: caughtErr.cleanupReport.ok,
    };

    // Also prove cleanup errors are reported explicitly (never suppressed)
    let cleanupErr = null;
    try {
      await runSl10Rc7R2SessionCore({
        workspaceDir: root,
        databaseName: `mas_v4_sl2_test_run_${runHex.slice(0, 6)}fb`,
        runDir: path.join(runDir, 'fail-cleanup-run'),
        profile: 'Ramp100',
        ceiling: 4,
        smokeOnly: true,
        enduranceSec: 1,
        bootstrapPassword: pgPassword,
        migratorPassword: rolePasswords.mas_migrator,
        runtimePassword: rolePasswords.mas_app_runtime,
        maintenancePassword: rolePasswords.mas_maintenance,
        injectFailureStage: 'AFTER_DB_CREATE_BEFORE_MIGRATE',
        injectCleanupFailureForTest: true,
        ...nativeHooks,
      });
    } catch (err) {
      cleanupErr = err;
    }
    assert.match(String(cleanupErr?.message), /SL10_RC7_R2_CLEANUP_FAILED/);
    assert.equal(cleanupErr?.cleanupReport?.ok, false);
    cleanupFailurePropagation = { explicitlyThrown: true, errorPrefix: 'SL10_RC7_R2_CLEANUP_FAILED' };
  }

  // =========================================================================
  // 5. EXECUTE REAL HOST-SESSION LIFECYCLE END-TO-END (Mixed 20 scenarios + StudentOnly)
  // =========================================================================
  {
    const resMix = await runSl10Rc7R2SessionCore({
      workspaceDir: root,
      runDir: path.join(runDir, 'mix-run'),
      mediaRoot: path.join(runDir, 'mix-run', 'media'),
      profile: 'Mixed1000',
      ceiling: 18,
      stageCounts: { students: 12, teachers: 2, proctors: 2, admins: 2 },
      smokeOnly: true,
      hostExecutionOccurred: false,
      enduranceSec: 5,
      appPort: 0,
      concurrency: 6,
      bootstrapPassword: pgPassword,
      migratorPassword: rolePasswords.mas_migrator,
      runtimePassword: rolePasswords.mas_app_runtime,
      maintenancePassword: rolePasswords.mas_maintenance,
      recheckProdSafety: async () => ({ continuityState: 'INACTIVE', reasonCode: 'VERIFIED_INACTIVE_L42' }),
      ...nativeHooks,
    });

    assert.equal(resMix.bootstrapSteps.clusterValidatedBeforeDbCreate, true);
    assert.equal(resMix.bootstrapSteps.disposableDbCreated, true);
    assert.equal(resMix.bootstrapSteps.migrationsAppliedCount, 44);
    assert.equal(resMix.bootstrapSteps.migrationsTotalSteps, 44);
    assert.equal(resMix.bootstrapSteps.ledgerVerifiedCount, 44);
    assert.equal(resMix.bootstrapSteps.ledgerSqlSha256, RC7_RELEASE_PIN.stagingLedger44Sql);
    assert.equal(resMix.bootstrapSteps.fixturesSeeded, true);
    assert.equal(resMix.bootstrapSteps.workerStarted, true);
    assert.equal(resMix.cleanupReport.droppedDb, true);
    assert.equal(resMix.cleanupReport.removedMediaRoot, true);
    assert.equal(resMix.cleanupReport.ok, true);

    const sr = resMix.suiteResult;
    for (const s of sr.scenarios) {
      assert.equal(s.status, 'PASS_CI_SMOKE', `Scenario ${s.id} failed: ${JSON.stringify(s.details)}`);
    }
    for (const fid of ['S17_CONTROLLED_NET_FAULT', 'S18_CONTROLLED_WORKER_FAULT']) {
      assert.equal(sr.faultEvidence[fid]?.status, 'PASS_CI_SMOKE', `Fault ${fid} failed`);
    }
    assert.equal(sr.scenariosExecuted, 20);
    assert.equal(sr.integrity.lostAnswers, 0);
    assert.equal(sr.integrity.duplicateAcceptedSubmissions, 0);
    assert.equal(sr.integrity.crossUserExposure, 0);
    assert.equal(sr.integrity.unauthorizedOperations, 0);
    assert.equal(sr.enduranceAccepted, false);
    assert.equal(sr.acceptanceEligible, false);
    assert.ok(sr.concurrencyTelemetry.achievedPeakInFlightRequests >= 1);
    assert.equal(sr.concurrencyTelemetry.achievedActiveAuthenticatedUsers, 18);

    mixedLifecycleResult = {
      databaseName: resMix.databaseName,
      bootstrapSteps: resMix.bootstrapSteps,
      cleanupReport: resMix.cleanupReport,
      scenariosExecuted: sr.scenariosExecuted,
      ordinaryScenarios: sr.ordinaryScenariosCount,
      faultSeparated: sr.faultSeparatedCount,
      concurrencyTelemetry: sr.concurrencyTelemetry,
      generatorSaturation: sr.generatorSaturation,
      integrity: sr.integrity,
      s18RecoveryTimeMs: sr.faultEvidence?.S18_CONTROLLED_WORKER_FAULT?.details?.recoveryTimeMs ?? null,
    };

    const resSolo = await runSl10Rc7R2SessionCore({
      workspaceDir: root,
      runDir: path.join(runDir, 'solo-run'),
      mediaRoot: path.join(runDir, 'solo-run', 'media'),
      profile: 'StudentOnly1000',
      ceiling: 4,
      stageCounts: { students: 4, teachers: 0, proctors: 0, admins: 0 },
      smokeOnly: true,
      hostExecutionOccurred: false,
      enduranceSec: 1,
      appPort: 0,
      concurrency: 4,
      bootstrapPassword: pgPassword,
      migratorPassword: rolePasswords.mas_migrator,
      runtimePassword: rolePasswords.mas_app_runtime,
      maintenancePassword: rolePasswords.mas_maintenance,
      ...nativeHooks,
    });
    assert.equal(resSolo.cleanupReport.ok, true);
    assert.equal(resSolo.suiteResult.scenariosExecuted, 4);
    for (const s of resSolo.suiteResult.scenarios) {
      assert.equal(s.status, 'PASS_CI_SMOKE', `Solo scenario ${s.id} failed`);
    }
    studentOnlyLifecycleResult = {
      databaseName: resSolo.databaseName,
      scenariosExecuted: resSolo.suiteResult.scenariosExecuted,
      cleanupOk: resSolo.cleanupReport.ok,
      achievedActiveAuthenticatedUsers: resSolo.suiteResult.concurrencyTelemetry.achievedActiveAuthenticatedUsers,
    };

    const remainingDisposable = await listDisposableDbs();
    assert.equal(remainingDisposable.length, 0, `Leaked disposable DBs remain: ${JSON.stringify(remainingDisposable)}`);
  }

  // =========================================================================
  // 6. REAL LEDGER 35 REJECTION + DUAL-LEDGER 42 & 44 + MALFORMED VALIDATION
  // =========================================================================
  {
    const devC = await connectDb('mas_v4_sl2_dev', 'mas_migrator', rolePasswords.mas_migrator, port);
    const testC = await connectDb('mas_v4_sl2_test', 'mas_migrator', rolePasswords.mas_migrator, port);
    const devRes = await queryAuthoritativeExamContinuity(devC);
    const testRes = await queryAuthoritativeExamContinuity(testC);
    await closeDb(devC);
    await closeDb(testC);

    assert.equal(devRes.continuityState, 'UNKNOWN');
    assert.equal(devRes.disruptiveOpsBlocked, true);
    assert.equal(devRes.reasonCode, 'UNSUPPORTED_LEDGER_35');
    assert.equal(devRes.ledgerProfile, 'L35_STAGING_LEGACY');
    assert.equal(devRes.ledgerSteps, 35);

    assert.equal(testRes.continuityState, 'UNKNOWN');
    assert.equal(testRes.disruptiveOpsBlocked, true);
    assert.equal(testRes.reasonCode, 'UNSUPPORTED_LEDGER_35');

    ledger35RejectionProof = {
      masV4Sl2Dev: { state: devRes.continuityState, reason: devRes.reasonCode, profile: devRes.ledgerProfile, steps: devRes.ledgerSteps },
      masV4Sl2Test: { state: testRes.continuityState, reason: testRes.reasonCode, profile: testRes.ledgerProfile, steps: testRes.ledgerSteps },
      allRejectedAsUnknown: true,
    };

    // Dual-Ledger 42 (L42_STAGING & L42_PROD twin)
    const l42StageBoot = await bootstrapDatabase({ targetPort: port, targetDbName: dbL42Stage, manifest: APPROVED_MIGRATION_MANIFEST, count: 42, applyRolePasswords: false });
    const l42ProdBoot = await bootstrapDatabase({ targetPort: portL42Prod, targetDbName: 'mas_v4_prod', manifest: PRODUCTION_MIGRATION_MANIFEST, count: 42, applyRolePasswords: true });
    const actorsProd = await seedMinimalContinuityActors(l42ProdBoot.migrator, `L42P-${runHex.toUpperCase()}`);
    const stgClean = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(stgClean.continuityState, 'INACTIVE');
    assert.equal(stgClean.ledgerProfile, 'L42_STAGING');

    await l42ProdBoot.migrator.query(
      "INSERT INTO public.school_settings (key, value, description) VALUES ('production_cutover_locked', 'true', 'Normal L42 flag') ON CONFLICT (key) DO UPDATE SET value = 'true';"
    );
    const prodClean = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(prodClean.continuityState, 'INACTIVE');
    assert.equal(prodClean.ledgerProfile, 'L42_PROD');

    // Stale 3h attempt on L42 Prod
    const att3h = randomUUID();
    const s3h = `L42-STL-${runHex}`;
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
       VALUES ($1, $1, 'Sesi Stale', ((now() - interval '4 hours') AT TIME ZONE 'Asia/Jakarta')::date, '07:00:00', '09:00:00', 120, 'L42ST1', FALSE, 'NONAKTIF', $2);`,
      [s3h, actorsProd.periodId]
    );
    await l42ProdBoot.migrator.query(
      `INSERT INTO public.exam_attempts (id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status, started_at, deadline_at, updated_at, period_id)
       VALUES ($1::uuid, $2, 'OFFICIAL', $3, $4, $5, $6, 'IN_PROGRESS', now() - interval '3 hours', now() + interval '1 hour', now() - interval '3 hours', $7);`,
      [att3h, `L42P-ATT-${runHex}`, s3h, actorsProd.paketId, actorsProd.stuId, actorsProd.ruangId, actorsProd.periodId]
    );
    const l42Stale3h = await queryAuthoritativeExamContinuity(l42ProdBoot.migrator);
    assert.equal(l42Stale3h.continuityState, 'ACTIVE');
    await l42ProdBoot.migrator.query('DELETE FROM public.exam_attempts WHERE id = $1::uuid;', [att3h]);
    await l42ProdBoot.migrator.query('DELETE FROM public.exam_sessions WHERE sesi_id = $1;', [s3h]);

    // L42 advisory lock + timeout + conn failure
    const l42AdvH = await connectDb(dbL42Stage, 'mas_migrator', rolePasswords.mas_migrator, port);
    await l42AdvH.query('SELECT pg_advisory_lock(1296126798, 43);');
    const l42Adv = await queryAuthoritativeExamContinuity(l42StageBoot.migrator);
    assert.equal(l42Adv.continuityState, 'UNKNOWN');
    assert.equal(l42Adv.reasonCode, 'MAINTENANCE_ADVISORY_LOCK_ACTIVE');
    await l42AdvH.query('SELECT pg_advisory_unlock(1296126798, 43);');
    await closeDb(l42AdvH);

    const l42ConnFail = await testConnectionFailureOnUnusedPort();

    ledger42Compatibility = {
      stagingCleanState: stgClean.continuityState,
      prodTwinCleanState: prodClean.continuityState,
      stale3hState: l42Stale3h.continuityState,
      advisoryLockState: l42Adv.continuityState,
      connectionFailureState: l42ConnFail.continuityState,
      allPassed: true,
    };

    // Dual-Ledger 44 probe (`L44_STAGING`): clean, fence active, missing fence no-silent-fallback
    const l44Boot = await bootstrapDatabase({ targetPort: port, targetDbName: dbL44Probe, manifest: APPROVED_MIGRATION_MANIFEST, count: 44, applyRolePasswords: false });
    const l44Clean = await queryAuthoritativeExamContinuity(l44Boot.migrator);
    assert.equal(l44Clean.continuityState, 'INACTIVE');
    assert.equal(l44Clean.ledgerProfile, 'L44_STAGING');

    await l44Boot.migrator.query('INSERT INTO public.exam_maintenance_fence (actor_user_id, actor_session_id) VALUES ($1::uuid, $2::uuid);', [randomUUID(), randomUUID()]);
    const l44Fence = await queryAuthoritativeExamContinuity(l44Boot.migrator);
    assert.equal(l44Fence.continuityState, 'UNKNOWN');
    assert.equal(l44Fence.reasonCode, 'EXAM_MAINTENANCE_FENCE_ACTIVE');
    await l44Boot.migrator.query('DELETE FROM public.exam_maintenance_fence;');

    await l44Boot.migrator.query('DROP TABLE public.exam_maintenance_fence;');
    const l44MissingFence = await queryAuthoritativeExamContinuity(l44Boot.migrator);
    assert.equal(l44MissingFence.continuityState, 'UNKNOWN');
    assert.equal(l44MissingFence.reasonCode, 'MISSING_REQUIRED_OBJECT');

    // Malformed & inconsistent activity row guard proof
    const badNull = decideDualLedgerContinuityOutcome({ contract_status: 'OK_LEDGER_44', ledger_profile: 'L44_STAGING', steps: 44 }, null);
    const badNeg = decideDualLedgerContinuityOutcome(
      { contract_status: 'OK_LEDGER_42', ledger_profile: 'L42_PROD', steps: 42 },
      { all_in_progress: 0, official_in_progress: 0, stale_gt_20m_in_progress: 0, stale_gt_3h_in_progress: 0, open_active_sessions: 0, contradictory_heartbeats: -1, malformed_active_sessions: 0, legacy_maintenance_guard: 0, maintenance_advisory_locks: 0, fence_rows: null, server_now: new Date().toISOString() }
    );
    assert.equal(badNull.continuityState, 'UNKNOWN');
    assert.equal(badNeg.continuityState, 'UNKNOWN');

    ledger44Compatibility = {
      cleanState: l44Clean.continuityState,
      fenceActiveState: l44Fence.continuityState,
      missingFenceNoSilentFallbackState: l44MissingFence.continuityState,
      missingFenceReasonCode: l44MissingFence.reasonCode,
      malformedNullRejected: badNull.continuityState === 'UNKNOWN',
      malformedNegativeRejected: badNeg.continuityState === 'UNKNOWN',
      allPassed: true,
    };
  }

  // Re-verify both persistent Ledger 35 staging databases remain completely untouched
  const dev35FpAfter = await fingerprintDatabase('mas_v4_sl2_dev');
  const test35FpAfter = await fingerprintDatabase('mas_v4_sl2_test');
  assert.deepEqual(dev35FpAfter, dev35FpBefore);
  assert.deepEqual(test35FpAfter, test35FpBefore);
  persistentL35Unchanged = { dev35: dev35FpAfter, test35: test35FpAfter, unchanged: true };

  completed = true;
} catch (error) {
  failureDetail = {
    message: String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 1200),
    completed,
  };
  console.error(JSON.stringify(failureDetail));
  process.exitCode = 1;
} finally {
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
      runnerId: SL10_RC7_R2_RUNNER_ID,
      releaseId: RC7_RELEASE_PIN.releaseId,
      revision,
      postgresVersion: pgVersionOut,
      node: process.version,
      usesRealAppEndpoints: true,
      hostExecutionOccurred: false,
      acceptanceEligible: false,
      enduranceAccepted: false,
      sustained500_90m: 'OWNER WAIVED / NOT TESTED',
      scaleLimitNote:
        'Bounded CI PG16 native verification of corrected SL10-RC7-R2 host-session bootstrap/cleanup lifecycle, L35/L42/L44 continuity contracts, and 20 real-app scenarios; NOT 1,000-user or 7,200s staging acceptance.',
      continuitySafetyBoundary: CONTINUITY_SAFETY_BOUNDARY,
      emptyDbDefectReproduction,
      unsafeTargetRejections,
      existingCollisionRejection,
      bootstrapFailureCleanup,
      cleanupFailurePropagation,
      mixedLifecycleResult,
      studentOnlyLifecycleResult,
      ledger35RejectionProof,
      ledger42Compatibility,
      ledger44Compatibility,
      persistentL35Unchanged,
      isolationVerification: assertFailClosedTargetIsolation({
        apiOrigin: 'http://127.0.0.1:3310',
        dbPort: port,
        dbName: `mas_v4_sl2_test_run_${runHex}`,
        mediaRoot: '/tmp/sl10rc7r2-media',
        identifiers: ['SL10SYN-001'],
        emails: ['sl10syn@ci.synthetic.local'],
      }),
      stopConditionOverCeiling: evaluateStopConditions({ targetUsers: 1001, profile: 'Mixed1000' }).shouldStop,
      failureDetail,
      cleanupVerified: stopped && stoppedL42Prod && !fs.existsSync(mediaRoot),
      completed,
      stopped: stopped && stoppedL42Prod,
    };
    const outPath = hosted ? resolveSafe('bukti-sl10-rc7-r2-smoke-pg16.json', false) : path.join(runDir, 'hasil-smoke-sl10-rc7-r2.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (hosted) {
      if (completed && mixedLifecycleResult?.scenariosExecuted === 20) {
        console.log(
          '::notice title=SL10_RC7_R2_SMOKE_SUMMARY::' +
            JSON.stringify({
              runnerId: SL10_RC7_R2_RUNNER_ID,
              releaseId: RC7_RELEASE_PIN.releaseId,
              postgresVersion: pgVersionOut,
              emptyDbDefectReproduced: emptyDbDefectReproduction?.reproduced === true,
              freshBootstrap44Applied: mixedLifecycleResult.bootstrapSteps.migrationsAppliedCount,
              freshLedgerSqlSha256: mixedLifecycleResult.bootstrapSteps.ledgerSqlSha256,
              unsafeTargetRejections: unsafeTargetRejections?.allRejected === true,
              existingCollisionRejected: existingCollisionRejection?.rejected === true,
              bootstrapFailureCleanupOk: bootstrapFailureCleanup?.cleanupOk === true,
              cleanupFailurePropagated: cleanupFailurePropagation?.explicitlyThrown === true,
              scenariosExecuted: mixedLifecycleResult.scenariosExecuted,
              ordinaryScenarios: mixedLifecycleResult.ordinaryScenarios,
              faultSeparated: mixedLifecycleResult.faultSeparated,
              studentOnlyScenarios: studentOnlyLifecycleResult?.scenariosExecuted ?? 0,
              concurrencyTelemetry: mixedLifecycleResult.concurrencyTelemetry,
              generatorSaturation: mixedLifecycleResult.generatorSaturation,
              ledger35RejectionProof,
              ledger42Compatibility,
              ledger44Compatibility,
              persistentL35Unchanged: persistentL35Unchanged?.unchanged === true,
              integrity: mixedLifecycleResult.integrity,
              s18RecoveryTimeMs: mixedLifecycleResult.s18RecoveryTimeMs,
              cleanupVerified: report.cleanupVerified,
              hostExecutionOccurred: false,
              acceptanceEligible: false,
              enduranceAccepted: false,
            })
        );
      } else {
        console.log('::error title=SL10_RC7_R2_SMOKE_FAIL::' + JSON.stringify({ failureDetail, completed, stopped: report.stopped }));
      }
    }
  }
  if (!stopped || !stoppedL42Prod) process.exitCode = 1;
}

