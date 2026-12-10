#!/usr/bin/env node
// Focused derivative of uji-sl11-rc11-pg16.mjs. Runs only in authorized GitHub-hosted CI.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildApp } from '../../apps/server/dist/app.js';
import { hashPasswordArgon2id } from '../../apps/server/dist/auth/password.js';
import { EnvValidationError, ISOLATED_SL2_DB_PORT, validateEnv } from '../../apps/server/dist/config/env.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  computeLedgerPrefixDigest,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/dist/db/migrationManifest.js';
import { createRuntimePool } from '../../apps/server/dist/db/pool.js';
import { LocalMediaStore } from '../../apps/server/dist/media/localStore.js';
import { verifyEnduranceAuthentication } from './uji-endurance-auth-live-fixture.mjs';
import { RC11_RELEASE_PIN, resolveSyntheticRoomTopology, computeSyntheticExamSessionWindow } from './sl10-rc11-r1-session-core.mjs';
import {
  applicationTestEnv, assertLoopbackPortAvailable, loadRunnerSeeder, loopbackHost,
  safeEnvDiagnostic,
} from './uji-sl11-rc11-fixtures.mjs';

const execFileAsync = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(directory, '../..'));
const hosted =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'linux';

if (!hosted || process.env.GITHUB_REF !== 'refs/heads/codex/endurance-auth-pg16' || process.argv.length !== 2) throw new Error('Gate autentikasi hanya untuk CI GitHub-hosted Linux yang diotorisasi.');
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
const pgBin = '/usr/lib/postgresql/16/bin';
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
const mediaRoot = path.join(runDir, 'media');
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres-staging.log');
const port = ISOLATED_SL2_DB_PORT;
const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};
const appEnv = {
  ...applicationTestEnv({ port, password: rolePasswords.mas_app_runtime, mediaRoot }),
  MAS_ACCESS_TOKEN_TTL_SECONDS: '60',
  MAS_REFRESH_TOKEN_TTL_SECONDS: '300',
  MAS_JWT_SECRET: randomBytes(32).toString('base64url'),
  MAS_COOKIE_SECRET: randomBytes(32).toString('base64url'),
};

const cmd = (exe, args) => execFileAsync(exe, args, { cwd: root, env: cleanEnv, windowsHide: true, timeout: 60_000 });
const openClients = new Set();

async function connectDb(targetPort, database = 'postgres', user = 'postgres', pw = pgPassword) {
  const c = new Client({
    host: loopbackHost,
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
  suite: 'ENDURANCE-AUTH-LIFECYCLE-PG16-SHORT-FIXTURE',
  releaseId: RC11_RELEASE_PIN.releaseId,
  revision,
  hosted,
  mode: 'postgres16-auth-short-fixture',
  executedAt: new Date().toISOString(),
  pgVersion: null,
  checks: {},
  failures: [],
  explainPlans: {},
  passed: false,
  failureDetail: null,
};

let startIssuedStg = false;
let stoppedStg = false;
let runtimePool = null;
let app = null;
let ownedRunDir = null;

function recordFailure(phase, err) {
  // SQL errors can carry synthetic credentials in their detail fields. Record metadata only.
  const failure = { phase, type: err.name, code: err.code ?? null, constraint: err.constraint ?? null };
  if (err instanceof EnvValidationError) Object.assign(failure, safeEnvDiagnostic(err.message, appEnv));
  if (err.address === loopbackHost && err.port === port) failure.port = err.port;
  if (err.code === 'ERR_ASSERTION') {
    // Only the explicit assertion label, never serialized actual/expected rows.
    failure.assertion = err.message.split('\n', 1)[0].slice(0, 180);
  }
  evidence.failures.push(failure);
  console.error(JSON.stringify(failure));
}

async function phase(name, run) {
  try {
    return await run();
  } catch (err) {
    recordFailure(name, err);
    return null;
  }
}

let setupPhase = 'fastify-config-preflight';

function realDirectory(dir) {
  const stat = fs.lstatSync(resolveSafe(dir), { bigint: true });
  assert.ok(stat.isDirectory(), 'CI directory must be a real directory');
  return stat;
}

function checkPrivateDirectory(stat) {
  if (process.platform === 'win32') return;
  assert.equal(stat.mode & 0o777n, 0o700n, 'CI directory must have mode 0700');
  assert.equal(stat.uid, BigInt(process.getuid()), 'CI directory must be owned by the test process');
}

async function runRuntimePreflight() {
  assert.equal(appEnv.NODE_ENV, 'test', 'fixture is test-only');
  assert.equal(new URL(appEnv.MAS_PUBLIC_ORIGIN).hostname, '127.0.0.1', 'fixture uses explicit loopback origin');
  assert.equal(appEnv.MAS_DB_HOST, '127.0.0.1', 'fixture database bind is loopback');
  const serverConfig = validateEnv(appEnv);
  assert.equal(serverConfig.nodeEnv, 'test', 'effective node environment');
  assert.equal(serverConfig.auth.accessTokenTtlSeconds, 60, 'effective access TTL');
  assert.equal(serverConfig.auth.refreshTokenTtlSeconds, 300, 'effective refresh TTL');
  evidence.checks.fastifyConfiguration = {
    status: 'PASS',
    nodeEnv: serverConfig.nodeEnv,
    dbHost: serverConfig.db.host,
    dbPort: serverConfig.db.port,
    database: serverConfig.db.database,
    runtimeRole: serverConfig.db.user,
    mediaDelivery: serverConfig.media.delivery,
    trustProxyHops: serverConfig.server.trustProxyHops,
  };

  setupPhase = 'owned-run-directory-preflight';
  fs.mkdirSync(runDir, { mode: 0o700 });
  ownedRunDir = realDirectory(runDir);
  checkPrivateDirectory(ownedRunDir);

  setupPhase = 'fastify-media-preflight';
  const media = serverConfig.media;
  assert.equal(path.relative(runDir, media.rootDir), 'media', 'Configured media root must belong to this CI run');
  const mediaStore = new LocalMediaStore({
    rootDir: media.rootDir,
    minFreeBytes: media.minFreeBytes,
    maxConcurrentUploads: media.maxConcurrentUploads,
    reconcileGraceMs: media.reconcileGraceMs,
  });
  const unavailable = { name: 'MediaStoreError', code: 'MEDIA_ROOT_UNAVAILABLE' };
  const unsafe = { name: 'MediaStoreError', code: 'MEDIA_ROOT_UNSAFE' };
  await assert.rejects(() => mediaStore.init(), unavailable, 'Missing configured media directory must be rejected');
  const unsafeFile = path.join(runDir, 'unsafe-media-file');
  fs.writeFileSync(unsafeFile, '', { flag: 'wx', mode: 0o600 });
  await assert.rejects(() => new LocalMediaStore({ rootDir: unsafeFile }).init(), unsafe,
    'A regular file must be rejected as a media root');
  const posix = process.platform !== 'win32';
  if (posix) {
    const unsafeMode = path.join(runDir, 'unsafe-media-mode');
    fs.mkdirSync(unsafeMode, { mode: 0o700 });
    fs.chmodSync(resolveSafe(unsafeMode), 0o702);
    await assert.rejects(() => new LocalMediaStore({ rootDir: unsafeMode }).init(), unsafe,
      'A world-writable media root must be rejected');
  }
  fs.mkdirSync(media.rootDir, { mode: 0o700 });
  checkPrivateDirectory(realDirectory(media.rootDir));
  await mediaStore.init();
  const mediaDirectories = ['objects/exam-media', 'staging', 'journal', 'quarantine', 'retired/exam-media'];
  for (const child of mediaDirectories) realDirectory(path.join(media.rootDir, child));
  evidence.checks.mediaInitialization = {
    status: 'PASS', root: 'media', subdirectories: mediaDirectories.length,
    missingRoot: unavailable.code, regularFileRoot: unsafe.code,
    posixOwnerAndMode: posix ? 'PASS' : 'NOT_APPLICABLE',
    posixWorldWritableRoot: posix ? unsafe.code : 'NOT_APPLICABLE',
  };

  setupPhase = 'fastify-runtime-preflight';
  const db = serverConfig.db;
  runtimePool = createRuntimePool(db);
  const poolOptions = runtimePool.options;
  assert.ok(
    poolOptions.host === loopbackHost && poolOptions.port === port && poolOptions.database === db.database &&
    poolOptions.user === 'mas_app_runtime' && poolOptions.max === db.poolMax && poolOptions.password === db.password &&
    poolOptions.statement_timeout === db.statementTimeoutMs && poolOptions.idleTimeoutMillis === db.idleTimeoutMs &&
    poolOptions.connectionTimeoutMillis === db.connectTimeoutMs,
    'Fastify runtime pool disagrees with the isolated test configuration',
  );
  app = buildApp({ config: serverConfig, pool: runtimePool, mediaStore, logger: false,
    realtime: { notifications: false } });
  await app.ready();
  const health = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(health.statusCode, 200, 'Fastify health preflight HTTP status');
  assert.equal(health.json().status, 'ok', 'Fastify health preflight response');
  assert.equal(runtimePool.totalCount, 0, 'Runtime preflight must not open a database connection');
  evidence.checks.runtimeInitialization = { status: 'PASS', healthHttp: health.statusCode, dbConnections: 0, poolMax: db.poolMax };
  return serverConfig;
}

async function verifyRuntimeDatabase(mainDbName) {
  const { rows: [identity] } = await runtimePool.query(`
    SELECT current_database() AS db_name, current_user AS db_role,
      host(inet_server_addr()) AS db_host, inet_server_port() AS db_port,
      has_schema_privilege('auth', 'USAGE')
        AND has_function_privilege('auth.rpc_internal_login_prepare(text,text,text,text,text,int,int,int,int)', 'EXECUTE')
        AND has_function_privilege('auth.rpc_internal_session_lifecycle(text,jsonb)', 'EXECUTE')
        AND has_function_privilege('auth.rpc_internal_verify_session_and_credentials(text,jsonb)', 'EXECUTE')
        AS auth_ready
  `);
  assert.deepEqual(identity, {
    db_name: mainDbName, db_role: 'mas_app_runtime', db_host: loopbackHost, db_port: port, auth_ready: true,
  }, 'Runtime PostgreSQL identity and authentication RPC privileges');
  const ready = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(ready.statusCode, 200, `Database readiness HTTP ${ready.statusCode}`);
  const payload = ready.json();
  assert.equal(payload.readiness, 'ready', 'Fastify readiness state');
  assert.equal(payload.database, 'ok', 'Fastify readiness database state');
  return { status: 'PASS', readyHttp: ready.statusCode, runtimeRole: identity.db_role, authRpcPrivileges: true };
}

async function runPostgresSuite(serverConfig) {
  const { database: mainDbName } = serverConfig.db;
  setupPhase = 'staging-port-preflight';
  await assertLoopbackPortAvailable(port);
  evidence.checks.stagingPortPreflight = { status: 'PASS', port };

  setupPhase = 'required-setup';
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
  setupPhase = 'staging-port-before-start';
  await assertLoopbackPortAvailable(port);
  setupPhase = 'required-setup';
  startIssuedStg = true;
  await cmd(pgExe('pg_ctl'), [
    'start', '-D', dataDir, '-l', pgLog, '-w', '-t', '25',
    '-o', `-h ${loopbackHost} -p ${port} -c unix_socket_directories='' -c max_connections=40 -c shared_buffers=32MB`,
  ]);

  const probe = await connectDb(port, 'postgres', 'postgres', pgPassword);
  evidence.pgVersion = (await probe.query('SHOW server_version;')).rows[0].server_version;
  assert.match(evidence.pgVersion, /^16\./, `Expected PG 16, got ${evidence.pgVersion}`);
  await closeDb(probe);

  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 49);
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST), RC11_RELEASE_PIN.stagingLedger49Sql);
  const mainCtx = await bootstrapDatabase(port, mainDbName, APPROVED_MIGRATION_MANIFEST);
  evidence.checks.ledger = { status: 'PASS', steps: 49, digest: RC11_RELEASE_PIN.stagingLedger49Sql };
  await closeDb(mainCtx.boot);
  await verifyRuntimeDatabase(mainDbName);
  await app.close();
  app = null;
  await runtimePool.end();
  runtimePool = null;
  const seed = await loadRunnerSeeder();
  evidence.checks.authDiagnostics = {};
  evidence.checks.authLifecycle = await verifyEnduranceAuthentication({
    root, workerEnv: appEnv, mig: mainCtx.migrator, seed, continuity: { continuityState: 'INACTIVE' },
    topology: resolveSyntheticRoomTopology, window: computeSyntheticExamSessionWindow,
    hashPassword: hashPasswordArgon2id, crypto, dbName: mainDbName, evidence: evidence.checks.authDiagnostics,
  });
  await closeDb(mainCtx.migrator);
}

function verifySealedRuntimeParity() {
  const expected = {
    'app.js': '8474476c72f4894e488eb083a2a8a04973a75900639a4e91fd1518796284be31',
    'auth/service.js': '1c3c0de039e58bc3ef695df8dc277720240de36acfddc3fe18c8fad7f22e6776',
    'auth/routes.js': '0478be8992bd4af2962c5b37f0ad009fe1477e48041bccd0672f261de44f8f5b',
    'auth/jwt.js': '60effc6374a265597bd4baf1990cabf837071d8e427d8975aec043d066d4bae6',
    'gateway/routes.js': 'd01db89eb5429b492c56096892eadf8249d9d3171661c01c277356d4fd58ce7e',
    'ops/healthRoutes.js': 'f662b1e1c699a00663e0ebb3af8dbc4ca94803ae82748695aa4798a39741f2b3',
    'security/apiAdmissionLimiter.js': 'bd59b8b21c2ee886364b7f69e04c71a44d3c5f8fa1094ae6587c69114f2eae71',
    'db/migrationManifest.js': '2d133c73db3967db5cb523fd5d4b198abdaddadd6692c5d78d7c2364688a46bf',
  };
  const moduleHashes = Object.fromEntries(Object.keys(expected).map((file) =>
    [file, sha(fs.readFileSync(resolveSafe('apps/server/dist/' + file)))]));
  const configPublicSha256 = sha(fs.readFileSync(resolveSafe('apps/server/dist/config/env.js')));
  const configSealedSha256 = 'f9fcb1004316107ac30c0ad06a37ac325aadbca43c3635ede22f736a67cc9f8c';
  const parity = evidence.checks.runtimeProvenance = {
    status: 'FAIL', moduleHashes, configPublicSha256, configSealedSha256,
    authorizedDelta: 'DEFAULT_PRODUCTION_ORIGIN|JS_LINE_28|TS_LINE_29',
    sealedArchiveExecuted: false,
  };
  assert.deepEqual(moduleHashes, expected, 'Eight critical runtime modules must match the seal');
  assert.equal(configPublicSha256, 'b170483996659bc095d5d5b25aa273b987bc0c1937310c42e14c9319ae867d87', 'Only the approved public env.js hash may differ');
  parity.status = 'PASS';
  parity.marker = 'RUNTIME_PARITY|8_EXACT_PLUS_1_AUTHORIZED_SANITIZATION';
  console.log(parity.marker);
}

async function verifyCanonicalClosure() {
  const { RC11_R1_PIN_META, writeAllPins, buildRunnerOnlyBundleBuffer, verifyInstalledRunnerClosure } =
    await import('../ops/school-local/sl10/sl10-rc11-r1-pins.mjs');
  const materialized = path.join(runDir, 'closure-source');
  const extracted = path.join(runDir, 'closure-extracted');
  fs.mkdirSync(extracted, { mode: 0o700 });
  for (const spec of [...RC11_R1_PIN_META.installedRunnerSpec, ...RC11_R1_PIN_META.workstationSpec]) {
    const output = path.join(materialized, spec.relativePath);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.copyFileSync(resolveSafe(spec.relativePath), output, fs.constants.COPYFILE_EXCL);
  }
  const pin = writeAllPins(materialized);
  assert.equal(pin.pinSha256, '6b6f699cb6ea4c069d0d32c647b49d9b4d570067f4d86d6b8d2cfee8a8cae321', 'Canonical closure pin');
  const synthetic = path.join(runDir, 'local-fixture-authority.json');
  fs.writeFileSync(synthetic, '{"purpose":"MODE_FIXTURE_NOT_AUTHORITY"}', { flag: 'wx', mode: 0o600 });
  const bundle = buildRunnerOnlyBundleBuffer(synthetic, materialized);
  const tar = path.join(runDir, 'local-closure.tar.gz');
  fs.writeFileSync(tar, bundle.gzBuffer, { flag: 'wx', mode: 0o600 });
  const listing = execFileSync('/usr/bin/tar', ['-tzf', tar], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(listing, [...RC11_R1_PIN_META.installedRunnerSpec.map((spec) => spec.relativePath), RC11_R1_PIN_META.runnerPinRelativePath, 'window-authority.json'], 'Exact closure tar members');
  execFileSync('/usr/bin/tar', ['--same-permissions', '-xzf', tar, '-C', extracted]);
  const extractedPin = path.join(extracted, RC11_R1_PIN_META.runnerPinRelativePath);
  assert.equal(sha(fs.readFileSync(extractedPin)), pin.pinSha256, 'Extracted pin integrity');
  assert.equal(fs.statSync(extractedPin).mode & 0o777, 0o640, 'Extracted pin mode');
  assert.equal(fs.statSync(path.join(extracted, 'window-authority.json')).mode & 0o777, 0o600, 'Extracted fixture mode');
  const check = await verifyInstalledRunnerClosure(extracted, { checkPosixModes: true });
  assert.ok(check.valid && check.runtimeImportOk && check.checkedFiles === 10, 'Linux closure hashes, modes and runtime imports');
  evidence.checks.linuxClosure = { status: 'PASS', checkedFiles: check.checkedFiles, extractedMembers: listing.length,
    runtimeImportOk: check.runtimeImportOk, posixModesVerified: true, pinSha256: pin.pinSha256 };
}

try {
  verifySealedRuntimeParity();
  const serverConfig = await runRuntimePreflight();
  await verifyCanonicalClosure();
  await runPostgresSuite(serverConfig);
  evidence.passed = evidence.failures.length === 0;
} catch (err) {
  recordFailure(setupPhase, err);
} finally {
  if (app) await phase('close-fastify', () => app.close());
  if (runtimePool) await phase('close-runtime-pool', () => runtimePool.end());
  for (const c of Array.from(openClients)) await closeDb(c);
  if (startIssuedStg && !stoppedStg) {
    stoppedStg = await phase('stop-staging-test-cluster', async () => {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']);
      evidence.checks.databaseCleanup = { status: 'PASS', disposableClusterStopped: true };
      return true;
    });
  }
  if (ownedRunDir && (!startIssuedStg || stoppedStg)) {
    const removed = await phase('remove-ci-owned-run-directory', () => {
      const actual = realDirectory(runDir);
      assert.ok(actual.dev === ownedRunDir.dev && actual.ino === ownedRunDir.ino,
        'CI run directory identity changed before cleanup');
      fs.rmSync(runDir, { recursive: true });
      return true;
    });
    evidence.checks.runDirectoryCleanup = { status: removed ? 'PASS' : 'FAIL' };
  }
  evidence.passed = evidence.passed && evidence.failures.length === 0;
  evidence.failureDetail = evidence.failures[0] ?? null;
  const report = resolveSafe('bukti-endurance-auth-pg16.json', false);
  fs.writeFileSync(report, JSON.stringify(evidence, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
}

console.log(JSON.stringify(evidence, null, 2));
if (!evidence.passed) process.exitCode = 1;
