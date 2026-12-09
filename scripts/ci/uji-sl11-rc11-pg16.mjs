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
 *  - Representative EXPLAIN (ANALYZE, BUFFERS) on synthetic 12-room / 427-student dataset
 *  - Student answer persistence & submission integrity (start -> save batch -> submit -> fail-closed)
 *
 * Outputs sanitized bukti-sl11-rc11-pg16.json.
 * Use --runtime-preflight-only to check the same app startup without starting PostgreSQL.
 */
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
  PRODUCTION_MIGRATION_MANIFEST,
  computeLedgerPrefixDigest,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/dist/db/migrationManifest.js';
import { createRuntimePool } from '../../apps/server/dist/db/pool.js';
import { LocalMediaStore } from '../../apps/server/dist/media/localStore.js';
import { MonitoringProjectionCache } from '../../apps/server/dist/monitoring/projectionCache.js';
import { RC11_RELEASE_PIN } from './sl10-rc11-r1-session-core.mjs';
import {
  applicationTestEnv, assertLoopbackPortAvailable, crashTime, loadRunnerSeeder, loopbackHost, midnight,
  profileCases, safeEnvDiagnostic, seedVerifiedProfile, verifyCacheRace, verifyProfileWindows,
} from './uji-sl11-rc11-fixtures.mjs';

const execFileAsync = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(directory, '../..'));
const hosted =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'linux';

const pgBinArg = process.argv[2];
const preflightOnly = pgBinArg === '--runtime-preflight-only';
const s07Only = pgBinArg === '--studentonly1000-s07';
if (s07Only && (!hosted || process.env.GITHUB_REPOSITORY !== 'yusufarst/KUSUMA-ASSESSMENT' ||
    process.env.GITHUB_REF !== 'refs/heads/codex/studentonly1000-s07-pg16')) {
  throw new Error('Gate S07 hanya diizinkan pada job GitHub-hosted dan cabang CI S07 yang dipatok.');
}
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
const pgBin = preflightOnly ? null : hosted ? '/usr/lib/postgresql/16/bin' : resolveSafe(pgBinArg);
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
const mediaRoot = path.join(runDir, 'media');
const passFile = path.join(runDir, 'initpw.tmp');
const pgLog = path.join(runDir, 'postgres-staging.log');
const pgLogProd = path.join(runDir, 'postgres-prod.log');
const port = ISOLATED_SL2_DB_PORT;
const portProd = 55439;
const pgPassword = randomBytes(24).toString('base64url');
const rolePasswords = {
  mas_migrator: randomBytes(24).toString('base64url'),
  mas_app_runtime: randomBytes(24).toString('base64url'),
  mas_maintenance: randomBytes(24).toString('base64url'),
};
const appEnv = applicationTestEnv({ port, password: rolePasswords.mas_app_runtime, mediaRoot });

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
  suite: s07Only ? 'STUDENTONLY1000-S07-PG16' : 'SL11-RC11-PG16-CI',
  releaseId: s07Only ? 'MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH' : RC11_RELEASE_PIN.releaseId,
  revision,
  hosted,
  mode: preflightOnly ? 'runtime-preflight-only' : s07Only ? 'studentonly1000-s07' : 'postgres16',
  executedAt: new Date().toISOString(),
  pgVersion: null,
  checks: {},
  failures: [],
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
let ownedRunDir = null;

function recordFailure(phase, err) {
  // SQL errors can carry synthetic credentials in their detail fields. Record metadata only.
  const failure = { phase, type: err.name, code: err.code ?? null, constraint: err.constraint ?? null };
  if (err instanceof EnvValidationError) Object.assign(failure, safeEnvDiagnostic(err.message, appEnv));
  if (err.address === loopbackHost && [port, portProd].includes(err.port)) failure.port = err.port;
  if (err instanceof CiLoginError) Object.assign(failure, err.diagnostic);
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

async function verifySeedInDatabase(db, databaseName, test, nowMs, seed) {
  const authDb = await connectDb(port, databaseName, 'mas_app_runtime', rolePasswords.mas_app_runtime);
  try {
    return await seedVerifiedProfile({ db, authDb, databaseName, port, test, nowMs, hashPasswordArgon2id, seed });
  } finally {
    await closeDb(authDb);
  }
}

class CiLoginError extends Error {
  constructor(role, httpStatus, applicationCode) {
    super('Synthetic actor login failed');
    this.name = 'CiLoginError';
    this.diagnostic = { role, httpStatus, applicationCode };
  }
}

async function verifyLiveApplication({ mig, fixture }) {
  const { SESI, SESI_TOK, PKG, tag, PASS_ALL, room1, room2, admins, proctors, teachers, studentCount } = fixture;
  const studentId = `${tag}-STU-0001`;
  const origin = await app.listen({ host: loopbackHost, port: 0 });

  async function login(id, roleHint, devId) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: id, password: PASS_ALL, role_hint: roleHint, client_type: 'WEB_BROWSER', device_id: devId },
    });
    let payload;
    try {
      payload = res.json();
    } catch {
      throw new CiLoginError(roleHint, res.statusCode, 'INVALID_LOGIN_RESPONSE');
    }
    if (res.statusCode !== 200) {
      const code = payload?.error;
      const applicationCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)
        ? code : 'UNCLASSIFIED_LOGIN_FAILURE';
      throw new CiLoginError(roleHint, res.statusCode, applicationCode);
    }
    if (typeof payload?.accessToken !== 'string' || !payload.accessToken.trim()) {
      throw new CiLoginError(roleHint, res.statusCode, 'MISSING_ACCESS_TOKEN');
    }
    return payload.accessToken;
  }
  const rpc = async (tok, fn, payload) => {
    const response = await fetch(`${origin}/api/database/rpc/${fn}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      json: () => JSON.parse(text),
    };
  };
  const requireStatus = (res, status, label) => {
    assert.equal(res.statusCode, status, `${label}: HTTP ${res.statusCode}, expected ${status}`);
    return res.json();
  };
  const adminTokens = [];
  for (const [index, admin] of admins.entries()) {
    adminTokens.push(await phase(`http-login-admin-${index + 1}`, () => login(admin.id, 'ADMIN', `rc11-adm-${index + 1}`)));
  }
  const proctorTokens = [];
  for (const [index, proctor] of proctors.entries()) {
    proctorTokens.push(await phase(`http-login-proctor-${index + 1}`, () => login(proctor.id, 'PENGAWAS', `rc11-p${index + 1}-dev`)));
  }
  const teacherTokens = [];
  for (const [index, teacher] of teachers.entries()) {
    teacherTokens.push(await phase(`http-login-teacher-${index + 1}`, () => login(teacher.id, 'GURU', `rc11-t${index + 1}-dev`)));
  }
  const tokAdm = adminTokens[0];
  const [tokPgw1, tokPgw2] = proctorTokens;
  const tokStu = await phase('http-login-student', () => login(studentId, 'SISWA', 'rc11-s1-dev'));
  if (![...adminTokens, ...proctorTokens, ...teacherTokens, tokStu].every(Boolean)) {
    return { status: 'BLOCKED', prerequisite: 'authenticated-logins' };
  }

  const proctorPayload = { p_sesi_id: SESI, p_ruang_id: room1 };
  const adminPayload = {
    p_sesi_id: SESI, p_physical_room_id: null, p_ruang_id: null,
    p_status_filter: 'ALL', p_search: null, p_limit: 50, p_offset: 0,
  };
  const headers = (res) => res.headers['x-mas-monitoring-cache'];
  const monitoring = await phase('http-monitoring-cache-rbac', async () => {
    requireStatus(await rpc(tokAdm, 'rpc_verify_monitoring_scope', proctorPayload), 403, 'Internal RPC');
    requireStatus(await rpc(tokPgw1, 'rpc_get_admin_monitoring_snapshot', adminPayload), 403, 'Proctor admin RPC');
    requireStatus(await rpc(tokStu, 'rpc_get_proctor_room_snapshot', proctorPayload), 403, 'Student proctor RPC');
    requireStatus(await rpc(tokStu, 'rpc_get_admin_monitoring_snapshot', adminPayload), 403, 'Student admin RPC');

    const [roomSnapshots, adminSnapshots, catalogs] = await Promise.all([
      Promise.all(proctors.map(({ room }, index) =>
        rpc(proctorTokens[index], 'rpc_get_proctor_room_snapshot', { ...proctorPayload, p_ruang_id: room }))),
      Promise.all(adminTokens.map((token) => rpc(token, 'rpc_get_admin_monitoring_snapshot', adminPayload))),
      Promise.all(teacherTokens.map(async (token) => {
        const response = await fetch(`${origin}/api/admin/catalog/packages?page=1&pageSize=25`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
        const body = await response.json();
        return { statusCode: response.status, json: () => body };
      })),
    ]);
    for (const catalog of catalogs) {
      assert.ok(Array.isArray(requireStatus(catalog, 200, 'Teacher catalog in mixed burst').rows));
    }
    const [pgwMiss, ...otherRooms] = roomSnapshots;
    const seats = requireStatus(pgwMiss, 200, 'Assigned proctor snapshot').participants;
    assert.equal(seats.length, proctors[0].seats, 'Operational seats in the first room');
    assert.equal(headers(pgwMiss), 'MISS', 'Proctor cold cache');
    const pgwHit = await rpc(tokPgw1, 'rpc_get_proctor_room_snapshot', proctorPayload);
    requireStatus(pgwHit, 200, 'Assigned proctor cached snapshot');
    assert.equal(headers(pgwHit), 'HIT', 'Proctor warm cache');
    // Request the already cached room with a different proctor to verify authorization before cache.
    requireStatus(await rpc(tokPgw2, 'rpc_get_proctor_room_snapshot', proctorPayload), 403, 'Cross-room cached snapshot');
    requireStatus(await rpc(tokPgw1, 'rpc_get_proctor_room_snapshot', { ...proctorPayload, p_ruang_id: room2 }),
      403, 'Cross-room uncached snapshot');

    for (const [index, res] of otherRooms.entries()) {
      const body = requireStatus(res, 200, 'Assigned proctor snapshot across the operational rooms');
      assert.equal(body.participants.length, proctors[index + 1].seats, 'Operational seats in the assigned room');
    }

    for (const result of adminSnapshots) requireStatus(result, 200, 'Authorized admin in mixed burst');
    const adminMisses = adminSnapshots.filter((result) => headers(result) === 'MISS');
    assert.equal(adminMisses.length, 1, 'One cold admin computation in the mixed burst');
    const [admMiss] = adminMisses;
    const page1 = requireStatus(admMiss, 200, 'Admin first page');
    assert.equal(headers(admMiss), 'MISS', 'Admin cold cache');
    assert.equal(page1.total_matching, studentCount, 'Admin complete match count');
    assert.equal(page1.participants.length, 50, 'Admin bounded page size');
    const admHit = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayload);
    requireStatus(admHit, 200, 'Admin cached snapshot');
    assert.equal(headers(admHit), 'HIT', 'Admin warm cache');

    assert.equal(new Set(adminTokens).size, admins.length, 'Operational admin actors must have distinct sessions');
    const burst = await Promise.all(adminTokens.map((token) =>
      rpc(token, 'rpc_get_admin_monitoring_snapshot', { ...adminPayload, p_offset: 50 })));
    const firstIds = new Set(page1.participants.map((row) => row.id_siswa));
    assert.equal(firstIds.size, 50, 'Unique identities on admin page 1');
    for (const res of burst) {
      const page2 = requireStatus(res, 200, 'Admin second page burst');
      assert.equal(page2.participants.length, 50, 'Admin second page size');
      const ids = new Set(page2.participants.map((row) => row.id_siswa));
      assert.ok(ids.size === 50 && [...ids].every((id) => id && !firstIds.has(id)), 'Nonoverlapping admin pages');
    }
    const burstHeaders = burst.map(headers);
    assert.equal(burstHeaders.filter((status) => status === 'MISS').length, 1, 'One cold computation per burst');
    assert.ok(burstHeaders.every((status) => ['MISS', 'COALESCED', 'HIT'].includes(status)), 'Admin burst cache outcomes');
    return {
      proctorCache: ['MISS', 'HIT'], adminCache: ['MISS', 'HIT'], burstHeaders, crossRoomDenied: 403,
      monitoredRooms: otherRooms.length + 1, concurrentAdminActors: adminTokens.length,
      mixedAdmission: { catalogs: catalogs.length, proctors: roomSnapshots.length, admins: adminSnapshots.length },
    };
  });

  const admission = await phase('http-student-start-and-autosave', async () => {
    const nonce = randomBytes(24).toString('base64url');
    const start = requireStatus(await rpc(tokStu, 'rpc_start_official_exam', {
      p_sesi_id: SESI, p_paket_id: PKG, p_session_token: SESI_TOK,
      p_continuity_nonce: nonce, p_identity_confirmed: true,
    }), 200, 'Start official exam');
    assert.match(start.attempt_id ?? '', /^[a-f0-9-]{36}$/i, 'Admission attempt ID');
    assert.equal(start.reset_count, 0, 'Initial attempt generation');
    const binding = {
      p_attempt_id: start.attempt_id, p_expected_reset_count: start.reset_count, p_continuity_nonce: nonce,
    };
    const answers = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B',
      is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }];
    const stale = requireStatus(await rpc(tokStu, 'rpc_save_answer_batch', {
      ...binding, p_expected_reset_count: 1, p_answers: answers,
    }), 200, 'Reject wrong autosave generation');
    assert.equal(stale.saved, false, 'Wrong generation did not save');
    assert.equal(stale.reason, 'RESET_GENERATION_MISMATCH', 'Wrong generation rejection reason');
    const save = requireStatus(await rpc(tokStu, 'rpc_save_answer_batch', {
      ...binding, p_answers: answers, p_operation_id: randomUUID(),
    }), 200, 'Student autosave');
    assert.equal(save.saved, true, 'Autosave accepted');
    assert.equal(save.upserted_count, 1, 'Autosave persisted one item');
    assert.equal(save.item_acks.length, 1, 'Autosave per-item ACK');
    return binding;
  });

  let history = null;
  let submitted = null;
  if (admission) {
    history = await phase('http-incident-history', async () => {
      for (let i = 1; i <= 5; i++) {
        await mig.query(
          `INSERT INTO public.violation_logs
           (id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, mapel, ruang_id,
            jenis, tingkat, keterangan, tindakan, actor_role, created_at)
           VALUES ($1, $2, $3, $4, $5, 'Peserta Sintetis', 'XII-1', 'MTK-SYN', $6,
            'TAB_SWITCH', 'SEDANG', 'Kejadian sintetis', 'PERINGATAN', 'SISWA', $7)`,
          [`RC11-VL-${i}`, admission.p_attempt_id, SESI, PKG, studentId, room1, new Date(Date.now() - (6 - i) * 1000)],
        );
      }
      const payload = { p_attempt_id: admission.p_attempt_id, p_limit: 2, p_offset: 0 };
      const p1 = requireStatus(await rpc(tokAdm, 'rpc_get_attempt_violation_history', payload), 200, 'Admin history');
      const p2 = requireStatus(await rpc(tokPgw1, 'rpc_get_attempt_violation_history', { ...payload, p_offset: 2 }),
        200, 'Assigned proctor history');
      const p3 = requireStatus(await rpc(tokAdm, 'rpc_get_attempt_violation_history', { ...payload, p_offset: 4 }),
        200, 'Admin last history page');
      for (const page of [p1, p2, p3]) assert.equal(page.total, 5, 'Incident total across pages');
      assert.deepEqual([p1.has_more, p2.has_more, p3.has_more], [true, true, false], 'Incident page boundaries');
      assert.deepEqual([p1, p2, p3].flatMap((page) => page.logs.map((log) => log.id_pelanggaran)),
        ['RC11-VL-5', 'RC11-VL-4', 'RC11-VL-3', 'RC11-VL-2', 'RC11-VL-1'], 'Complete chronological incident history');
      requireStatus(await rpc(tokPgw2, 'rpc_get_attempt_violation_history', payload), 403, 'Cross-room incident history');
      return { total: 5, crossRoomDenied: 403 };
    });

    submitted = await phase('http-student-submit-and-cache-invalidation', async () => {
      // Start/autosave can invalidate cache. Rewarm the same page immediately before submit.
      requireStatus(await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayload), 200, 'Prime page before submit');
      const warm = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayload);
      requireStatus(warm, 200, 'Warm page before submit');
      assert.equal(headers(warm), 'HIT', 'Admin page cached before mutation');
      assert.equal(warm.json().summary.completed, 0, 'No completed attempt before submit');
      const sub = requireStatus(await rpc(tokStu, 'rpc_submit_exam_attempt', admission), 200, 'Student submit');
      assert.equal(sub.submitted, true, 'Submission accepted');
      const after = await rpc(tokAdm, 'rpc_get_admin_monitoring_snapshot', adminPayload);
      assert.equal(requireStatus(after, 200, 'Admin after submit').summary.completed, 1, 'Completed summary after submit');
      assert.equal(headers(after), 'MISS', 'Submit invalidated the warm admin page');
      const postSubmitSave = requireStatus(await rpc(tokStu, 'rpc_save_answer_batch', {
        ...admission,
        p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A',
          is_doubt: false, revision: 2, source: 'CLIENT_AUTOSAVE' }],
      }), 200, 'Reject post-submit save');
      assert.equal(postSubmitSave.saved, false, 'Post-submit write refused');
      assert.equal(postSubmitSave.reason, 'ALREADY_FINALIZED', 'Post-submit rejection reason');
      const persisted = (await mig.query(`
        SELECT ea.status, ans.legacy_answer, ans.revision, ea.reset_count
        FROM public.exam_attempts ea JOIN public.exam_answers ans ON ans.attempt_id = ea.id
        WHERE ea.id = $1 AND ea.sesi_id = $2 AND ea.id_siswa = $3 AND ans.id_soal = 'Q1'
      `, [admission.p_attempt_id, SESI, studentId])).rows[0];
      assert.deepEqual(persisted, { status: 'SUBMITTED', legacy_answer: 'B', revision: 1, reset_count: 0 },
        'Submitted attempt preserved the acknowledged answer');
      return { attemptPersisted: true, postSubmitWriteFailedClosed: true, adminAfterSubmit: 'MISS' };
    });
  }
  return {
    status: monitoring && history && submitted ? 'PASS' : 'FAIL',
    monitoring, admissionAndAutosave: admission ? 'PASS' : 'FAIL',
    history: history ?? { status: admission ? 'FAIL' : 'BLOCKED' },
    submitted: submitted ?? { status: admission ? 'FAIL' : 'BLOCKED' },
  };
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
  const serverConfig = validateEnv(appEnv);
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

  // ---------------------------------------------------------------------------
  // 1. Fresh 49-step Staging, Fresh 49-step Production, L42->49 & L48->49 Upgrades
  // ---------------------------------------------------------------------------
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 49);
  assert.equal(PRODUCTION_MIGRATION_MANIFEST.length, 49);

  const expectedStg49 = '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86';
  const expectedProd49 = '13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8';
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST), expectedStg49);
  assert.equal(computeLedgerPrefixDigest(PRODUCTION_MIGRATION_MANIFEST), expectedProd49);

  const mainCtx = await bootstrapDatabase(port, mainDbName, APPROVED_MIGRATION_MANIFEST, 49);
  if (s07Only) {
    setupPhase = 'studentonly1000-s07';
    await app.close();
    app = null;
    await runtimePool.end();
    runtimePool = null;
    const { runFocusedS07 } = await import('./uji-studentonly1000-s07-pg16.mjs');
    const { rows: [cluster] } = await mainCtx.boot.query(
      "SELECT current_setting('data_directory') AS directory, oid::text AS oid FROM pg_database WHERE datname = current_database();",
    );
    assert.equal(cluster.directory, dataDir, 'Owned isolated PostgreSQL data directory');
    assert.match(mainDbName, /^mas_v4_sl2_test_rc11_main$/);
    evidence.focusedS07 = {};
    try {
      await runFocusedS07({
        root, runDir, appEnv, db: mainCtx.migrator, hashPassword: hashPasswordArgon2id,
        evidence: evidence.focusedS07,
      });
    } finally {
      await closeDb(mainCtx.migrator);
      await closeDb(mainCtx.boot);
      const sys = await connectDb(port);
      try {
        const ownership = await sys.query(
          "SELECT current_setting('data_directory') AS directory, oid::text AS oid FROM pg_database WHERE datname = $1;",
          [mainDbName],
        );
        assert.deepEqual(ownership.rows, [cluster], 'Owned S07 database identity before drop');
        await sys.query('DROP DATABASE ' + sys.escapeIdentifier(mainDbName));
        const absent = await sys.query('SELECT count(*)::int AS count FROM pg_database WHERE datname = $1;', [mainDbName]);
        const system = await sys.query("SELECT count(*)::int AS count FROM pg_database WHERE datname = 'postgres';");
        assert.equal(absent.rows[0].count, 0, 'Owned S07 database was removed');
        assert.equal(system.rows[0].count, 1, 'System database remains present');
        evidence.focusedS07.cases ??= {};
        evidence.focusedS07.cases['18_OWNED_DATABASE_CLEANUP'] = {
          result: 'PASS', databaseDropped: true, systemDatabasePresent: true,
        };
      } finally {
        await closeDb(sys);
      }
    }
    return;
  }
  await closeDb(mainCtx.boot);
  const runtimeReady = await phase('fastify-db-readiness', () => verifyRuntimeDatabase(mainDbName));
  evidence.checks.runtimeDatabase = runtimeReady ?? { status: 'FAIL' };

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
  setupPhase = 'production-manifest-port-preflight';
  await assertLoopbackPortAvailable(portProd);
  evidence.checks.productionManifestPortPreflight = { status: 'PASS', port: portProd };
  setupPhase = 'required-setup';
  await initCluster(dataDirProd);
  fs.appendFileSync(path.join(dataDirProd, 'postgresql.conf'), "\ncluster_name = '16/mas_v4_prod'\n", 'utf8');
  setupPhase = 'production-manifest-port-before-start';
  await assertLoopbackPortAvailable(portProd);
  setupPhase = 'required-setup';
  startIssuedProd = true;
  await cmd(pgExe('pg_ctl'), [
    'start', '-D', dataDirProd, '-l', pgLogProd, '-w', '-t', '25',
    '-o', `-h ${loopbackHost} -p ${portProd} -c unix_socket_directories='' -c max_connections=15 -c shared_buffers=24MB`,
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


  const profileWindows = [];
  for (const test of profileCases) {
    const result = await phase(`helpers/${test.profile}`, () => verifyProfileWindows(test));
    if (result) profileWindows.push(result);
  }
  evidence.checks.profileWindows = {
    status: profileWindows.length === profileCases.length ? 'PASS' : 'FAIL',
    profiles: profileWindows,
    windowCases: profileWindows.reduce((n, test) => n + test.windowCases, 0),
  };

  const seed = await phase('runner-seeder-contract', loadRunnerSeeder);
  if (seed) {
    const cases = profileCases.map((test) => ({ test, nowMs: test.profile === 'Ramp427' ? crashTime : midnight }));
    cases.push({ test: profileCases.find((test) => test.profile === 'Ramp427'), nowMs: midnight });
    const fixtures = [];
    const catalog = await connectDb(port);
    for (const [index, { test, nowMs }] of cases.entries()) {
      const databaseName = `mas_v4_sl2_test_rc11_seed_${index}`;
      const label = `${test.profile}/${new Date(nowMs).toISOString()}`;
      const result = await phase(`fixtures/${label}`, async () => {
        const ctx = await bootstrapDatabase(port, databaseName, APPROVED_MIGRATION_MANIFEST);
        try {
          const fixture = await verifySeedInDatabase(ctx.migrator, databaseName, test, nowMs, seed);
          return {
            profile: test.profile, timestampUtc: fixture.seedWindowUtc, actors: test.counts,
            rooms: fixture.rooms.length, proctorsAuthorized: fixture.assigned.length,
            placements: test.counts.students, preExistingAttempts: 0,
          };
        } finally {
          await closeDb(ctx.migrator);
          await closeDb(ctx.boot);
        }
      });
      // Only this unique name in the already verified ephemeral loopback cluster.
      const removed = await phase(`fixture-cleanup/${label}`, async () => {
        await catalog.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
        const exists = (await catalog.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName])).rowCount;
        assert.equal(exists, 0, 'Fixture database remains after cleanup');
        return true;
      });
      if (result) fixtures.push({ ...result, cleanup: removed === true });
    }
    await closeDb(catalog);
    evidence.checks.persistedRunnerFixtures = {
      status: fixtures.length === cases.length && fixtures.every((fixture) => fixture.cleanup) ? 'PASS' : 'FAIL',
      cases: fixtures,
    };
  } else {
    evidence.checks.persistedRunnerFixtures = { status: 'BLOCKED', prerequisite: 'runner-seeder-contract' };
  }

  const mig = mainCtx.migrator;
  const negative = await phase('exam-sessions-negative-window', async () => {
    const period = (await mig.query("SELECT period_id FROM public.exam_periods WHERE is_current AND status = 'AKTIF'")).rows[0];
    await mig.query('BEGIN');
    try {
      await assert.rejects(
        mig.query(
          `INSERT INTO public.exam_sessions
           (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, status, period_id)
           VALUES ('SYN-BAD-CHK', 'SYN-BAD-CHK', 'Bad Window', '2026-12-08', '23:30:35', '02:32:35', 180, 'BAD123', 'AKTIF', $1)`,
          [period.period_id],
        ),
        { code: '23514', constraint: 'exam_sessions_check' },
      );
    } finally {
      await mig.query('ROLLBACK');
    }
    return true;
  });
  evidence.checks.examSessionsCheck = { status: negative ? 'PASS' : 'FAIL' };

  const operational = profileCases.find((test) => test.profile === 'Operational12Room');
  const liveFixture = seed && await phase('operational-fixture', () =>
    verifySeedInDatabase(mig, mainDbName, operational, Date.now(), seed));
  evidence.checks.operationalFixture = {
    status: liveFixture ? 'PASS' : seed ? 'FAIL' : 'BLOCKED',
    ...(liveFixture && { actors: operational.counts, rooms: liveFixture.rooms.length,
      proctorsAuthorized: liveFixture.assigned.length }),
  };
  if (liveFixture) {
    const { SESI, TOK: SESI_TOK, PKG_MAIN: PKG, tag, runPassword: PASS_ALL, assigned } = liveFixture;
    const room1 = liveFixture.rooms.find((room) => room.ruang_id === `${tag}-R1A`).ruang_id;
    const room2 = liveFixture.rooms.find((room) => room.ruang_id === `${tag}-R2A`).ruang_id;
    const staff = (await mig.query(
      `SELECT user_id AS uid, linked_entity_id AS id FROM public.user_roles
       WHERE role IN ('ADMIN', 'PENGAWAS', 'GURU') AND active AND linked_entity_id LIKE $1`,
      [`${tag}-%`],
    )).rows;
    const admins = Array.from({ length: operational.counts.admins }, (_, index) =>
      staff.find((actor) => actor.id === `${tag}-ADM-${index + 1}`));
    assert.ok(admins.every(Boolean), 'Operational admin identities missing');
    const teachers = Array.from({ length: operational.counts.teachers }, (_, index) =>
      staff.find((actor) => actor.id === `${tag}-GUR-${index + 1}`));
    assert.ok(teachers.every(Boolean), 'Operational teacher identities missing');
    const proctors = Array.from({ length: operational.counts.proctors }, (_, index) => {
      const actor = staff.find((row) => row.id === `${tag}-PRW-${index + 1}`);
      const assignment = assigned.find((row) => row.auth_user_id === actor?.uid);
      const room = liveFixture.rooms.find((row) => row.ruang_id === assignment?.ruang_id);
      assert.ok(actor && room, 'Operational proctor or assigned room missing');
      return { ...actor, room: room.ruang_id, seats: room.seats };
    });
    assert.equal(new Set(proctors.map((actor) => actor.room)).size, operational.roomCount, 'Exactly one proctor per room');
    const [admin] = admins;
    const [proctor1, proctor2] = proctors;
    assert.ok(assigned.some((actor) => actor.auth_user_id === proctor1.uid && actor.ruang_id === room1) &&
      assigned.some((actor) => actor.auth_user_id === proctor2.uid && actor.ruang_id === room2), 'Operational proctor placement');

    const explain = await phase('explain-monitoring', async () => {
      const rt = await connectDb(port, mainDbName, 'mas_app_runtime', rolePasswords.mas_app_runtime);
      try {
        await rt.query('BEGIN');
        await rt.query('SET LOCAL ROLE authenticated');
        await rt.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ sub: admin.uid, role: 'authenticated', app_role: 'ADMIN', env: 'OFFICIAL' }),
        ]);
        const expAdmin = await rt.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT public.rpc_get_admin_monitoring_snapshot($1, NULL, NULL, 'ALL', NULL, 50, 0)",
          [SESI],
        );
        await rt.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ sub: proctor1.uid, role: 'authenticated', app_role: 'PENGAWAS', env: 'OFFICIAL' }),
        ]);
        const expProctor = await rt.query(
          'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT public.rpc_get_proctor_room_snapshot($1, $2)',
          [SESI, room1],
        );
        const times = {
          adminMonitoringMs: expAdmin.rows[0]['QUERY PLAN'][0]['Execution Time'],
          proctorSnapshotMs: expProctor.rows[0]['QUERY PLAN'][0]['Execution Time'],
        };
        assert.ok(Object.values(times).every((ms) => Number.isFinite(ms) && ms >= 0), 'EXPLAIN timing is missing');
        return times;
      } finally {
        await closeDb(rt);
      }
    });
    if (explain) evidence.explainPlans = explain;

    if (runtimeReady) {
      const monitoring = await phase('fastify-monitoring-rbac-and-integrity', () => verifyLiveApplication({
        mig, fixture: { SESI, SESI_TOK, PKG, tag, PASS_ALL, room1, room2, admins, proctors, teachers, studentCount: operational.counts.students },
      }));
      evidence.checks.monitoringRbacCacheAndStudentIntegrity = monitoring ?? { status: 'FAIL' };
    } else {
      evidence.checks.monitoringRbacCacheAndStudentIntegrity = { status: 'BLOCKED', prerequisite: 'fastify-db-readiness' };
    }
  } else {
    evidence.checks.monitoringRbacCacheAndStudentIntegrity = { status: 'BLOCKED', prerequisite: 'operational-fixture' };
  }

  const race = await phase('cache-single-flight-and-invalidation-race', () => verifyCacheRace(MonitoringProjectionCache));
  evidence.checks.cacheSingleFlightAndRace = { status: race ? 'PASS' : 'FAIL' };
}

try {
  const serverConfig = await runRuntimePreflight();
  if (!preflightOnly) await runPostgresSuite(serverConfig);
  evidence.passed = evidence.failures.length === 0;
} catch (err) {
  recordFailure(setupPhase, err);
} finally {
  if (app) await phase('close-fastify', () => app.close());
  if (runtimePool) await phase('close-runtime-pool', () => runtimePool.end());
  for (const c of Array.from(openClients)) await closeDb(c);
  if (startIssuedProd && !stoppedProd) {
    stoppedProd = await phase('stop-production-manifest-test-cluster', async () => {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDirProd, '-m', 'fast', '-w', '-t', '15']);
      return true;
    });
  }
  if (startIssuedStg && !stoppedStg) {
    stoppedStg = await phase('stop-staging-test-cluster', async () => {
      await cmd(pgExe('pg_ctl'), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '15']);
      return true;
    });
  }
  if (ownedRunDir && (!startIssuedProd || stoppedProd) && (!startIssuedStg || stoppedStg)) {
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
  if (!preflightOnly) {
    const evidenceFile = s07Only ? 'bukti-studentonly1000-s07-pg16.json' : 'bukti-sl11-rc11-pg16.json';
    fs.writeFileSync(path.join(root, evidenceFile), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  }
}

console.log(JSON.stringify(evidence, null, 2));
if (!evidence.passed) process.exitCode = 1;
