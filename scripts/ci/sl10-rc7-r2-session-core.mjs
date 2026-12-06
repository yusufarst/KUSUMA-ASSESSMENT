// Sanitized SL10-RC7-R2 Shared Lifecycle Session Core (Node.js 24 + Immutable RC7 Compiled Dist + Approved Staging Bootstrap).
// Replaces defective empty-DB ledger verification with:
//   1. Explicit staging cluster identity verification + unique run-scoped disposable DB creation (no collision drop),
//   2. Approved 44-step staging migration bootstrap via `runStandaloneMigrations(..., allowInitialBootstrap: true)` (never production manifest, never Ledger 35 DBs),
//   3. Strict 44-step ledger + exact SQL/PSQL digest verification BEFORE fixture creation or worker launch,
//   4. Loopback worker launch & 20-scenario real-app execution measuring actual achieved concurrency,
//   5. Explicit fail-loud teardown of ONLY current-run owned DB + run-scoped media dir.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  RC7_R2_RESOURCE_BUDGET,
  SL10_RC7_R2_RUNNER_ID,
  assertFailClosedTargetIsolation,
  runRealAppScenarioSuite,
  syntheticPngBytes,
} from './sl10-rc7-r2-adapter.mjs';
import { DUAL_LEDGER_CONTINUITY_PIN } from './sl10-rc7-r2-continuity-contract.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));

export const RC7_RELEASE_PIN = Object.freeze({
  runnerId: SL10_RC7_R2_RUNNER_ID,
  releaseId: 'MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7',
  manifestSha256: 'dfdcf3cda7959929b8e8b562c621a25c084c989ca603f9b988e2af407a21576a',
  envTsSha256: 'a387afff441bee8c648c9e9e5a3967a266fc289b294406a676bc2788ff581c72',
  sanitizedPublicMirrorEnvTsSha256: '0c411c1909275b694c8037ae8896c4ddc5565e5735b0ba27d06d052d664839ea',
  expectedManifestSteps: 44,
  stagingLedger44Sql: DUAL_LEDGER_CONTINUITY_PIN.L44_STAGING.sqlSha256,
  stagingLedger44Psql: DUAL_LEDGER_CONTINUITY_PIN.L44_STAGING.psqlSha256,
  maxConcurrentCeiling: 1000,
  enduranceDurationSec: 7200,
  sustained500Status: 'OWNER WAIVED / NOT TESTED',
  allowedProfiles: Object.freeze([
    'Ramp100',
    'Ramp250',
    'Ramp427',
    'Ramp500',
    'Ramp750',
    'Ramp850',
    'Ramp1000',
    'Mixed1000',
    'StudentOnly1000',
    'Endurance7200s',
  ]),
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function pickAvailableLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function assertRc7R2SessionConstraints(opts = {}) {
  const profile = opts.profile ?? process.env.SL10_PROFILE ?? 'Ramp100';
  if (profile === 'Sustained500_90m') {
    throw new Error(`Profil Sustained500_90m tetap ${RC7_RELEASE_PIN.sustained500Status}; ditolak otomatis.`);
  }
  if (!RC7_RELEASE_PIN.allowedProfiles.includes(profile)) {
    throw new Error(`Profil staging tidak diizinkan untuk SL10-RC7-R2: ${profile}`);
  }
  const ceiling = Number(opts.ceiling ?? process.env.SL10_MAX_USERS ?? RC7_RELEASE_PIN.maxConcurrentCeiling);
  if (!Number.isFinite(ceiling) || ceiling < 1 || ceiling > RC7_RELEASE_PIN.maxConcurrentCeiling) {
    throw new Error(`SL10_MAX_USERS di luar batas 1..${RC7_RELEASE_PIN.maxConcurrentCeiling}: ${ceiling}`);
  }
  const smokeOnly = opts.smokeOnly === true;
  const minEnduranceSec = smokeOnly ? 1 : 60;
  const enduranceSec = Number(opts.enduranceSec ?? process.env.SL10_ENDURANCE_SEC ?? (smokeOnly ? 5 : RC7_RELEASE_PIN.enduranceDurationSec));
  if (!Number.isFinite(enduranceSec) || enduranceSec < minEnduranceSec || enduranceSec > RC7_RELEASE_PIN.enduranceDurationSec) {
    throw new Error(`SL10_ENDURANCE_SEC di luar batas aman (${minEnduranceSec}..${RC7_RELEASE_PIN.enduranceDurationSec}): ${enduranceSec}`);
  }
  const expectedRel = opts.expectedRelease ?? process.env.SL10_EXPECTED_RELEASE ?? RC7_RELEASE_PIN.releaseId;
  if (expectedRel !== RC7_RELEASE_PIN.releaseId) {
    throw new Error(`SL10_EXPECTED_RELEASE menyimpang (${expectedRel} != ${RC7_RELEASE_PIN.releaseId})`);
  }

  const dbHost = opts.dbHost ?? '127.0.0.1';
  const dbPort = Number(opts.dbPort ?? 55432);
  if (dbHost !== '127.0.0.1' || dbPort !== 55432) {
    throw new Error(`Endpoint database staging terisolasi wajib 127.0.0.1:55432 (aktual=${dbHost}:${dbPort})`);
  }

  const ws = opts.workspaceDir ?? process.env.SL10_WORKSPACE;
  if (!ws) throw new Error('workspaceDir / SL10_WORKSPACE wajib diisi.');
  const absWs = path.resolve(ws);

  const manifestPath = path.join(absWs, 'RELEASE-MANIFEST.json');
  if (fs.existsSync(manifestPath)) {
    const mHash = sha256(fs.readFileSync(manifestPath));
    if (mHash !== RC7_RELEASE_PIN.manifestSha256) {
      throw new Error(`RELEASE-MANIFEST.json tidak cocok pin RC7 (${mHash})`);
    }
  }
  const envTsPath = path.join(absWs, 'apps/server/src/config/env.ts');
  if (fs.existsSync(envTsPath)) {
    const eHash = sha256(fs.readFileSync(envTsPath));
    const allowedHashes =
      smokeOnly && opts.hostExecutionOccurred !== true
        ? [RC7_RELEASE_PIN.envTsSha256, RC7_RELEASE_PIN.sanitizedPublicMirrorEnvTsSha256]
        : [RC7_RELEASE_PIN.envTsSha256];
    if (!allowedHashes.includes(eHash)) {
      throw new Error(`env.ts termodifikasi (${eHash})`);
    }
  }

  const requiredDistFiles = [
    'apps/server/dist/app.js',
    'apps/server/dist/config/env.js',
    'apps/server/dist/db/disposableTestDb.js',
    'apps/server/dist/db/isolationGuard.js',
    'apps/server/dist/db/migrationManifest.js',
    'apps/server/dist/scripts/migrate.js',
    'apps/server/dist/auth/password.js',
    'apps/server/dist/exam/routes.js',
    'apps/server/dist/gateway/acxGuard.js',
    'apps/server/dist/catalog/routes.js',
    'apps/server/dist/ops/tracing.js',
    'apps/server/dist/ops/rumRoutes.js',
  ];
  for (const rel of requiredDistFiles) {
    if (!fs.existsSync(path.join(absWs, rel))) {
      throw new Error(`Kompilasi backend RC7 hilang pada workspace: ${rel}`);
    }
  }

  const appPort = Number(opts.appPort ?? 3310);
  const runDir = path.resolve(opts.runDir ?? process.env.SL10_RUN_DIR ?? path.join(absWs, '.sl10-rc7-r2-run'));
  const mediaRoot = path.resolve(opts.mediaRoot ?? path.join(runDir, 'media'));
  const dbName = opts.databaseName ?? 'mas_v4_sl2_test_run_0000c7a2';
  const syntheticEmailSuffix = opts.syntheticEmailSuffix ?? '.ci.synthetic.local';

  const isolation = assertFailClosedTargetIsolation({
    apiOrigin: `http://127.0.0.1:${appPort || 3310}`,
    authOrigin: `http://127.0.0.1:${appPort || 3310}`,
    mediaOrigin: `http://127.0.0.1:${appPort || 3310}`,
    realtimeSseUrl: `http://127.0.0.1:${appPort || 3310}/api/realtime/stream`,
    serviceWorkerScopeUrl: `http://127.0.0.1:${appPort || 3310}/`,
    backgroundAllowlistOrigins: [`http://127.0.0.1:${appPort || 3310}`],
    dbPort,
    dbName,
    mediaRoot,
    identifiers: ['SL10SYN-RC7R2-CANARY'],
    emails: [`sl10syn-rc7r2@siswa${syntheticEmailSuffix}`],
    forbiddenOrigins: opts.forbiddenOrigins ?? ['assessment.example.invalid'],
    syntheticEmailSuffix,
  });

  return {
    profile,
    ceiling,
    smokeOnly,
    enduranceSec,
    dbHost,
    dbPort,
    appPort,
    workspaceDir: absWs,
    runDir,
    mediaRoot,
    dbName,
    syntheticEmailSuffix,
    isolation,
  };
}

export async function runSl10Rc7R2SessionCore(opts = {}) {
  const checked = assertRc7R2SessionConstraints(opts);
  const log = opts.log ?? (() => undefined);

  const bootstrapPassword = opts.bootstrapPassword ?? process.env.MAS_PG_BOOTSTRAP_PASSWORD;
  const migratorPassword = opts.migratorPassword ?? process.env.MAS_PG_MIGRATOR_PASSWORD;
  const runtimePassword = opts.runtimePassword ?? process.env.MAS_DB_RUNTIME_PASSWORD ?? process.env.MAS_PG_RUNTIME_PASSWORD;
  const maintenancePassword = opts.maintenancePassword ?? process.env.MAS_PG_MAINTENANCE_PASSWORD;
  if (!bootstrapPassword || !migratorPassword || !runtimePassword || !maintenancePassword) {
    throw new Error(
      'SL10_RC7_R2_MISSING_ROLE_PASSWORDS: keempat kata sandi (bootstrap, migrator, runtime, maintenance) wajib tersedia.'
    );
  }

  const ws = checked.workspaceDir;
  const requireWs = createRequire(path.join(ws, 'apps/server/package.json'));
  const { Client } = requireWs('pg');
  const imp = (rel) => import(pathToFileURL(path.join(ws, 'apps/server/dist', rel)).href);
  const [dispMod, manifestMod, migMod, pwMod] = await Promise.all([
    imp('db/disposableTestDb.js'),
    imp('db/migrationManifest.js'),
    imp('scripts/migrate.js'),
    imp('auth/password.js'),
  ]);

  // Phase 1: Enforce immutable approved staging manifest BEFORE touching any cluster/DB
  const manifest = manifestMod.APPROVED_MIGRATION_MANIFEST;
  manifestMod.assertStagingManifestContract(manifest);
  manifestMod.validateManifestStructure(manifest);
  assert.equal(manifest.length, RC7_RELEASE_PIN.expectedManifestSteps);
  assert.equal(manifestMod.isProductionBootstrapManifest(manifest), false);
  const expectedPsqlDigest = manifestMod.computeLedgerPrefixDigest(
    manifest,
    RC7_RELEASE_PIN.expectedManifestSteps,
    'PSQL_TERMINAL_NEWLINE'
  );
  const expectedSqlDigest = manifestMod.computeLedgerPrefixDigest(
    manifest,
    RC7_RELEASE_PIN.expectedManifestSteps,
    'SQL_STRING_AGG'
  );
  assert.equal(expectedPsqlDigest, RC7_RELEASE_PIN.stagingLedger44Psql);
  assert.equal(expectedSqlDigest, RC7_RELEASE_PIN.stagingLedger44Sql);

  const dbName = opts.databaseName ?? dispMod.generateRunScopedDisposableTestDbName();
  // Re-validate final chosen DB name fail-closed
  assertRc7R2SessionConstraints({ ...opts, databaseName: dbName });

  const workerScriptPath = opts.workerPath ?? path.join(__dir, 'sl10-rc7-r2-worker.mjs');
  if (!fs.existsSync(workerScriptPath)) {
    throw new Error(`Worker SL10-RC7-R2 tidak ditemukan: ${workerScriptPath}`);
  }

  const nativeOverrides = {
    clusterProvider: 'NATIVE_PG16_STAGING',
    ...(opts.nativeCluster ? { nativeCluster: opts.nativeCluster } : {}),
    ...(opts.nativeRunner ? { nativeRunner: opts.nativeRunner } : {}),
    ...(opts.nativeActivityVerifier ? { nativeActivityVerifier: opts.nativeActivityVerifier } : {}),
    ...(opts.nativeProcessParentVerifier ? { nativeProcessParentVerifier: opts.nativeProcessParentVerifier } : {}),
  };

  let createdDb = null;
  let createdMediaRootByThisRun = false;
  let migratorDb = null;
  let workerProc = null;
  let primaryError = null;
  let runResult = null;
  const bootstrapSteps = {
    clusterValidatedBeforeDbCreate: false,
    disposableDbCreated: false,
    migrationsAppliedCount: 0,
    migrationsTotalSteps: 0,
    ledgerVerifiedCount: 0,
    ledgerSqlSha256: null,
    ledgerPsqlSha256: null,
    fixturesSeeded: false,
    workerStarted: false,
  };

  const fixedWorkerPort =
    Number.isInteger(opts.appPort) && opts.appPort > 0
      ? opts.appPort
      : opts.appPort === 0
        ? await pickAvailableLoopbackPort()
        : 3310;
  const sessionJwtSecret = opts.jwtSecret ?? crypto.randomBytes(32).toString('base64url');
  const sessionCookieSecret = opts.cookieSecret ?? crypto.randomBytes(32).toString('base64url');

  const startWorker = async () => {
    const child = spawn(process.execPath, [workerScriptPath], {
      cwd: ws,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        MAS_SERVER_HOST: '127.0.0.1',
        MAS_SERVER_PORT: String(fixedWorkerPort),
        MAS_PUBLIC_ORIGIN: `http://127.0.0.1:${fixedWorkerPort}`,
        MAS_DB_HOST: checked.dbHost,
        MAS_DB_PORT: String(checked.dbPort),
        MAS_DB_NAME: dbName,
        MAS_DB_RUNTIME_USER: 'mas_app_runtime',
        MAS_DB_RUNTIME_PASSWORD: runtimePassword,
        MAS_DB_POOL_MAX: String(opts.workerPoolMax ?? RC7_R2_RESOURCE_BUDGET.serverPoolMax),
        MAS_TRUST_PROXY_HOPS: '1',
        MAS_MEDIA_ROOT: checked.mediaRoot,
        MAS_MEDIA_DELIVERY: 'node-stream',
        MAS_MEDIA_MIN_FREE_MB: '64',
        MAS_BOOTSTRAP_SECRET: 'DISABLED',
        MAS_JWT_SECRET: sessionJwtSecret,
        MAS_COOKIE_SECRET: sessionCookieSecret,
        SL10_WORKSPACE: ws,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const readyInfo = await new Promise((resolve, reject) => {
      let buf = '';
      let err = '';
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Worker startup timeout: ${err.slice(0, 400)}`));
      }, 15000);
      child.stderr.on('data', (d) => {
        err += d.toString('utf8');
      });
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        for (const line of buf.split(/\r?\n/)) {
          if (line.startsWith('SL10_RC7_R2_WORKER_READY|')) {
            clearTimeout(t);
            resolve(JSON.parse(line.slice('SL10_RC7_R2_WORKER_READY|'.length)));
            return;
          }
        }
      });
      child.once('exit', (c) => {
        clearTimeout(t);
        reject(new Error(`Worker exited early (${c}): ${err.slice(0, 400)}`));
      });
    });
    workerProc = child;
    return {
      child,
      origin: readyInfo.origin,
      port: readyInfo.port,
      pid: readyInfo.pid,
      async stop(sig = 'SIGTERM') {
        if (child.exitCode !== null || child.killed) return;
        const pExit = new Promise((res) => child.once('exit', res));
        child.kill(sig);
        await Promise.race([pExit, new Promise((res) => setTimeout(res, 5000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      },
    };
  };

  try {
    // Phase 2: Explicitly verify staging cluster identity & create ONLY uniquely owned disposable DB
    // Never drops existing colliding DBs (createVerifiedDisposableTestDatabase throws DISPOSABLE_DB_ALREADY_EXISTS).
    createdDb = await dispMod.createVerifiedDisposableTestDatabase({
      host: checked.dbHost,
      port: checked.dbPort,
      bootstrapPassword,
      databaseName: dbName,
      ...nativeOverrides,
    });
    bootstrapSteps.clusterValidatedBeforeDbCreate = true;
    bootstrapSteps.disposableDbCreated = true;

    if (!fs.existsSync(checked.mediaRoot)) {
      fs.mkdirSync(checked.mediaRoot, { recursive: true, mode: 0o750 });
      createdMediaRootByThisRun = true;
    }

    if (opts.injectFailureStage === 'AFTER_DB_CREATE_BEFORE_MIGRATE') {
      throw new Error('INJECTED_BOOTSTRAP_FAILURE_AFTER_DB_CREATE');
    }

    // Phase 3: Apply COMPLETE immutable staging migration manifest (0 -> 44) using approved migration runner
    const migRes = await migMod.runStandaloneMigrations({
      host: checked.dbHost,
      port: checked.dbPort,
      database: createdDb.databaseName,
      bootstrapPassword,
      migratorPassword,
      runtimePassword,
      maintenancePassword,
      migrationsDir: opts.migrationsDir ?? path.join(ws, 'migrations'),
      standaloneMigrationsDir: opts.standaloneMigrationsDir ?? path.join(ws, 'apps/server/db/standalone-migrations'),
      manifest,
      allowInitialBootstrap: true,
      ...nativeOverrides,
      log,
    });
    bootstrapSteps.migrationsAppliedCount = migRes.appliedCount;
    bootstrapSteps.migrationsTotalSteps = migRes.totalSteps;
    if (migRes.appliedCount !== RC7_RELEASE_PIN.expectedManifestSteps || migRes.totalSteps !== RC7_RELEASE_PIN.expectedManifestSteps) {
      throw new Error(
        `BOOTSTRAP_INCOMPLETE: diharapkan ${RC7_RELEASE_PIN.expectedManifestSteps}/${RC7_RELEASE_PIN.expectedManifestSteps}, aktual=${migRes.appliedCount}/${migRes.totalSteps}`
      );
    }

    // Phase 4: Verify all 44 ledger rows & exact SQL digest BEFORE creating synthetic fixtures or starting app
    migratorDb = new Client({
      host: checked.dbHost,
      port: checked.dbPort,
      database: createdDb.databaseName,
      user: 'mas_migrator',
      password: migratorPassword,
      connectionTimeoutMillis: 5000,
    });
    await migratorDb.connect();

    const ledgerRes = await manifestMod.verifyDatabaseLedgerAgainstManifest(migratorDb, {
      requireComplete: true,
      manifest,
    });
    const sqlDigestRes = await migratorDb.query(`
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
        ) AS ledger_sha256_sql
      FROM mas_meta.schema_migrations;
    `);
    const actualSqlDigest = sqlDigestRes.rows[0]?.ledger_sha256_sql;
    if (ledgerRes.appliedCount !== RC7_RELEASE_PIN.expectedManifestSteps || actualSqlDigest !== RC7_RELEASE_PIN.stagingLedger44Sql) {
      throw new Error(
        `LEDGER_DIGEST_MISMATCH: applied=${ledgerRes.appliedCount}, actualSql=${actualSqlDigest}, expected=${RC7_RELEASE_PIN.stagingLedger44Sql}`
      );
    }
    bootstrapSteps.ledgerVerifiedCount = ledgerRes.appliedCount;
    bootstrapSteps.ledgerSqlSha256 = actualSqlDigest;
    bootstrapSteps.ledgerPsqlSha256 = expectedPsqlDigest;

    if (opts.injectFailureStage === 'AFTER_LEDGER_VERIFY_BEFORE_FIXTURES') {
      throw new Error('INJECTED_FAILURE_AFTER_LEDGER_VERIFY');
    }

    // Phase 5: Seed purely synthetic fixtures + start app worker
    const stageCounts =
      opts.stageCounts ??
      (checked.profile === 'StudentOnly1000'
        ? { students: checked.ceiling, teachers: 0, proctors: 0, admins: 0 }
        : {
            students: Math.max(1, Math.round(checked.ceiling * 0.96)),
            teachers: Math.max(1, Math.round(checked.ceiling * 0.02)),
            proctors: Math.max(1, Math.round(checked.ceiling * 0.015)),
            admins: Math.max(
              1,
              checked.ceiling - Math.round(checked.ceiling * 0.96) - Math.round(checked.ceiling * 0.02) - Math.round(checked.ceiling * 0.015)
            ),
          });

    const dbHex = crypto.createHash('sha256').update(dbName).digest('hex').slice(0, 6);
    const runPassword = 'SynRc7R2-' + crypto.randomBytes(8).toString('base64url');
    const pwHash = await pwMod.hashPasswordArgon2id(runPassword);
    const pr = await migratorDb.query("SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;");
    const periodId = pr.rows[0]?.period_id;
    assert.ok(periodId);

    const tag = `SL10SYN-R2${dbHex.toUpperCase()}`;
    const PR1 = `${tag}-PR1`;
    const R1A = `${tag}-R1A`;
    const PKG_MAIN = `${tag}-PKG-MTK`;
    const PKG_FORBID = `${tag}-PKG-BIN`;
    const SESI = `${tag}-SESI`;
    const TOK = 'R' + dbHex.slice(0, 5).toUpperCase();
    const suf = checked.syntheticEmailSuffix;

    const admins = Array.from({ length: stageCounts.admins }, (_, i) => ({
      id: `${tag}-ADM-${i + 1}`,
      uid: crypto.randomUUID(),
      email: `${tag.toLowerCase()}-adm${i + 1}@staff${suf}`,
      password: runPassword,
    }));
    const teachers = Array.from({ length: stageCounts.teachers }, (_, i) => ({
      id: `${tag}-GUR-${i + 1}`,
      uid: crypto.randomUUID(),
      email: `${tag.toLowerCase()}-gur${i + 1}@staff${suf}`,
      password: runPassword,
    }));
    const proctors = Array.from({ length: stageCounts.proctors }, (_, i) => ({
      id: `${tag}-PRW-${i + 1}`,
      uid: crypto.randomUUID(),
      email: `${tag.toLowerCase()}-prw${i + 1}@staff${suf}`,
      password: runPassword,
      ruangId: R1A,
    }));
    const students = Array.from({ length: stageCounts.students }, (_, i) => ({
      id: `${tag}-STU-${String(i + 1).padStart(4, '0')}`,
      uid: crypto.randomUUID(),
      nis: `${tag}-NIS-${i + 1}`,
      email: `${tag.toLowerCase()}-stu${i + 1}@siswa${suf}`,
      password: runPassword,
      ruangId: R1A,
    }));

    await migratorDb.query('BEGIN');
    for (const [role, arr] of [
      ['ADMIN', admins],
      ['GURU', teachers],
      ['PENGAWAS', proctors],
    ]) {
      for (const acc of arr) {
        await migratorDb.query(
          "INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');",
          [acc.uid, acc.email, pwHash]
        );
        await migratorDb.query(
          'INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, $2, $3, TRUE, FALSE);',
          [acc.uid, role, acc.id]
        );
      }
    }
    await migratorDb.query(
      "INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status) VALUES ($1, $2, 9502, $1, 'Ruang Staging SL10-RC7-R2', 1100, 'AKTIF');",
      [PR1, periodId]
    );
    await migratorDb.query(
      "INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status) VALUES ($1, $1, 'Kelompok A', 1100, $2, $3, 'A', 'AKTIF');",
      [R1A, PR1, periodId]
    );
    for (const t of teachers) {
      await migratorDb.query(
        "INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES ($1, $2, $2, $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-SYN']::text[]);",
        [t.uid, t.id, t.id.toLowerCase()]
      );
    }
    for (const p of proctors) {
      await migratorDb.query(
        "INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES ($1, $2, $2, $3, 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY['MTK-SYN']::text[]);",
        [p.uid, p.id, p.id.toLowerCase()]
      );
    }
    for (const st of students) {
      await migratorDb.query(
        "INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');",
        [st.uid, st.email, pwHash]
      );
      await migratorDb.query(
        "INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, 'SISWA', $2, TRUE, FALSE);",
        [st.uid, st.id]
      );
      await migratorDb.query(
        "INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id) VALUES ($1, $2, $3, $2, 'XII-1', $4, 'AKTIF', 'ACTIVE', $5, $6);",
        [st.uid, st.id, st.nis, st.id.toLowerCase(), R1A, PR1]
      );
    }
    await migratorDb.query(
      "INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id) VALUES ($1, 'Paket Utama Host SL10-RC7-R2', 'MTK-SYN', 120, 'OFFICIAL', 'AKTIF', $3), ($2, 'Paket Terbatas Host', 'BIN-SYN', 120, 'OFFICIAL', 'AKTIF', $3);",
      [PKG_MAIN, PKG_FORBID, periodId]
    );
    await migratorDb.query(
      "INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES ($1,'Q1',1,'PG','<p>Q1</p>','A','B','C','D','B',10,'AKTIF'),($1,'Q2',2,'PG','<p>Q2</p>','A','B','C','D','C',10,'AKTIF'),($1,'Q3',3,'PG','<p>Q3</p>','A','B','C','D','D',10,'AKTIF');",
      [PKG_MAIN]
    );
    await migratorDb.query(
      "INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES ($1,$1,'Sesi Staging SL10-RC7-R2',((now()-interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::date,((now()-interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),((now()-interval '2 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),120,$2,FALSE,'AKTIF',$3);",
      [SESI, TOK, periodId]
    );
    for (let i = 0; i < proctors.length; i += 1) {
      await migratorDb.query(
        "INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES ($1,$2,$3,$4,'AKTIF',$5);",
        [`${tag}-PA-${i + 1}`, SESI, proctors[i].id, R1A, periodId]
      );
    }
    for (let i = 0; i < students.length; i += 1) {
      await migratorDb.query(
        "INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES ($1,$2,$3,$4,'MTK-SYN',$5,'AKTIF','AKTIF',$6);",
        [`${tag}-EP-${i + 1}`, SESI, students[i].id, PKG_MAIN, R1A, periodId]
      );
    }
    await migratorDb.query(
      "INSERT INTO public.school_settings (key, value, description) VALUES ('exam_media_storage_enabled', 'true', 'SL10-RC7-R2 staging synthetic') ON CONFLICT (key) DO UPDATE SET value = 'true';"
    );
    await migratorDb.query('COMMIT');
    bootstrapSteps.fixturesSeeded = true;

    let currentWorker = await startWorker();
    bootstrapSteps.workerStarted = true;

    let mediaKey = null;
    const mediaActor = teachers[0] || admins[0];
    if (mediaActor) {
      const gLogin = await fetch(`${currentWorker.origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.2.99.5' },
        body: JSON.stringify({
          identifier: mediaActor.id,
          password: runPassword,
          role_hint: teachers[0] ? 'GURU' : 'ADMIN',
          client_type: 'WEB_BROWSER',
          device_id: 'host-media-seed-r2',
        }),
      });
      const gTok = (await gLogin.json())?.accessToken;
      const up = await fetch(`${currentWorker.origin}/functions/exam-media-guard`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${gTok}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `host-img-r2-${dbHex}`,
        },
        body: JSON.stringify({
          paket_id: PKG_MAIN,
          id_soal: 'Q1',
          file_name: 'q1.png',
          mime_type: 'image/png',
          base64: syntheticPngBytes('HOST_R2').toString('base64'),
        }),
      });
      mediaKey = (await up.json())?.key ?? null;
      if (mediaKey) {
        await migratorDb.query('UPDATE public.questions SET media_keys = jsonb_build_array($1::text) WHERE paket_id = $2 AND id_soal = $3;', [
          mediaKey,
          PKG_MAIN,
          'Q1',
        ]);
      }
    }

    const restartWorker = async () => {
      const t0 = performance.now();
      const prevOrigin = currentWorker.origin;
      if (currentWorker.child && currentWorker.child.exitCode === null) {
        currentWorker.child.kill('SIGKILL');
        await new Promise((res) => currentWorker.child.once('exit', res));
      }
      let downObserved = false;
      try {
        await fetch(`${prevOrigin}/readyz`, { signal: AbortSignal.timeout(800) });
      } catch {
        downObserved = true;
      }
      currentWorker = await startWorker();
      const rd = await fetch(`${currentWorker.origin}/readyz`, { signal: AbortSignal.timeout(4000) });
      return {
        downObserved,
        recoveredReadyz200: rd.status === 200,
        newPid: currentWorker.pid,
        newOrigin: currentWorker.origin,
        recoveryTimeMs: Number((performance.now() - t0).toFixed(1)),
      };
    };

    const suiteResult = await runRealAppScenarioSuite({
      origin: currentWorker.origin,
      pgClient: migratorDb,
      profile: checked.profile,
      smokeOnly: checked.smokeOnly,
      hostExecutionOccurred: Boolean(opts.hostExecutionOccurred),
      executionMode: opts.executionMode,
      offeredUsers: checked.ceiling,
      enduranceSec: checked.enduranceSec,
      concurrency: opts.concurrency ?? Math.min(48, Math.max(8, Math.floor(checked.ceiling / 10))),
      sesiId: SESI,
      paketId: PKG_MAIN,
      forbiddenPaketId: PKG_FORBID,
      sessionToken: TOK,
      mediaKey,
      admins,
      teachers,
      proctors,
      students,
      restartWorker,
      recheckProdSafety: opts.recheckProdSafety,
      scenariosSubset: opts.scenariosSubset ?? (checked.profile === 'StudentOnly1000' ? ['S01_SYNC_LOGIN_1000', 'S02_SYNC_ADMISSION', 'S11_SYNC_SUBMIT', 'S12_DUP_SUBMIT_IDEMPOTENCY'] : null),
    });

    runResult = {
      runnerId: SL10_RC7_R2_RUNNER_ID,
      releaseId: RC7_RELEASE_PIN.releaseId,
      databaseName: createdDb.databaseName,
      bootstrapSteps,
      suiteResult,
    };
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
  } finally {
    const cleanupErrors = [];
    const cleanupReport = {
      databaseName: createdDb?.databaseName ?? null,
      droppedDb: false,
      removedMediaRoot: false,
      errors: cleanupErrors,
      ok: false,
    };

    if (workerProc && workerProc.exitCode === null) {
      try {
        const pExit = new Promise((res) => workerProc.once('exit', res));
        workerProc.kill('SIGTERM');
        await Promise.race([pExit, new Promise((res) => setTimeout(res, 4000))]);
        if (workerProc.exitCode === null) workerProc.kill('SIGKILL');
      } catch (err) {
        cleanupErrors.push(`worker_stop: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (migratorDb) {
      try {
        await migratorDb.end();
      } catch (err) {
        cleanupErrors.push(`migrator_end: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (createdDb) {
      try {
        await dispMod.dropVerifiedDisposableTestDatabase({
          host: checked.dbHost,
          port: checked.dbPort,
          bootstrapPassword,
          databaseName: createdDb.databaseName,
          ...nativeOverrides,
        });
        cleanupReport.droppedDb = true;
      } catch (err) {
        cleanupErrors.push(`drop_disposable_db(${createdDb.databaseName}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (createdMediaRootByThisRun && fs.existsSync(checked.mediaRoot)) {
      try {
        fs.rmSync(checked.mediaRoot, { recursive: true, force: true });
        cleanupReport.removedMediaRoot = true;
      } catch (err) {
        cleanupErrors.push(`remove_media_root: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (opts.injectCleanupFailureForTest === true) {
      cleanupErrors.push('INJECTED_CLEANUP_FAILURE_REPORTING_CHECK');
    }

    cleanupReport.ok = cleanupErrors.length === 0;
    if (runResult) {
      runResult.cleanupReport = cleanupReport;
    }

    if (!cleanupReport.ok) {
      const cleanupErr = new Error(`SL10_RC7_R2_CLEANUP_FAILED: ${cleanupErrors.join('; ')}`);
      cleanupErr.cleanupReport = cleanupReport;
      cleanupErr.bootstrapSteps = bootstrapSteps;
      cleanupErr.primaryError = primaryError;
      throw cleanupErr;
    }
    if (primaryError) {
      primaryError.cleanupReport = cleanupReport;
      primaryError.bootstrapSteps = bootstrapSteps;
      throw primaryError;
    }
  }

  return runResult;
}
