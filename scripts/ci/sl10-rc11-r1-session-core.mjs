// Sanitized SL10-RC11-R1 Shared Lifecycle Session Core (Node.js 24 + Sealed RC10 Dist + 48-Step Staging Bootstrap).
// Strictly pinned to MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH (zero RC8 fallback).
// Enforces pre-phase authoritative continuity rechecks (F02), bounded shutdown & 2-phase DB proof quarantine (F03),
// and strict conjunctive verdict / nested stopEvaluation propagation.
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
  RC11_ADAPTIVE_STAGES,
  RC11_PROFILES,
  RC11_R1_RESOURCE_BUDGET,
  SL10_RC11_R1_RUNNER_ID,
  assertFailClosedTargetIsolation,
  computeRc11RunTimeoutBudget,
  reduceSuiteVerdict,
  runRealAppScenarioSuite,
  sanitizeRampAdmissionEvidence,
  sanitizeRampHttpFailure,
  sanitizeS13WorkerSample,
  syntheticPngBytes,
} from './sl10-rc11-r1-adapter.mjs';
import {
  MULTI_LEDGER_CONTINUITY_PIN,
  RC10_DIST_TREE_SHA256_CONST,
  RC10_MANIFEST_SHA256_CONST,
  RC11_RELEASE_ID_CONST,
  RC10_WEB_ENTRY_BUNDLE_CONST,
  RC10_WEB_SW_VERSION_CONST,
  RC10_WEB_TREE_SHA256_CONST,
  SL10_DEFAULT_SAFETY_MAX_STALE_SEC,
  evaluateDbCleanupAuthorization,
} from './sl10-rc11-r1-continuity-contract.mjs';

export { computeRc11RunTimeoutBudget };

export const RC11_RELEASE_PIN = Object.freeze({
  runnerId: SL10_RC11_R1_RUNNER_ID,
  releaseId: RC11_RELEASE_ID_CONST,
  manifestSha256: RC10_MANIFEST_SHA256_CONST,
  webTreeSha256: RC10_WEB_TREE_SHA256_CONST,
  webEntryBundle: RC10_WEB_ENTRY_BUNDLE_CONST,
  webSwVersion: RC10_WEB_SW_VERSION_CONST,
  distTreeSha256: RC10_DIST_TREE_SHA256_CONST,
  envTsSha256: '06fb0f17c343e953c4984036b69ffe42379e4adc4dd4a41341ce6bc03e10b641',
  pkgJsonSha256: '4eca69c516009c4bfeade2a999448bdc51f34fe6453c5217f4fe658b7b5b4597',
  pkgLockSha256: 'a68a6124709d2b95444b8a2d157d010ad293cfcc45dbcc907cd54aef8e0709e2',
  expectedManifestSteps: 49,
  stagingLedger49Sql: MULTI_LEDGER_CONTINUITY_PIN.L49_STAGING.sqlSha256,
  stagingLedger49Psql: MULTI_LEDGER_CONTINUITY_PIN.L49_STAGING.psqlSha256,
  maxConcurrentCeiling: 1000,
  enduranceDurationSec: 7200,
  sustained500Status: 'OWNER WAIVED / NOT TESTED',
  allowedProfiles: Object.freeze([
    'Ramp100', 'Ramp250', 'Operational12Room', 'Ramp427', 'Ramp500', 'Ramp750', 'Ramp850', 'Ramp1000',
    'Mixed1000', 'StudentOnly1000', 'Endurance7200s',
  ]),
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function writeDbProofAtomic(proofPath, obj) {
  if (!proofPath) return null;
  const dir = path.dirname(path.resolve(proofPath));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${proofPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, proofPath);
  return proofPath;
}

export const RC10_RAMP_CORE_SCENARIOS = Object.freeze([
  'S01_SYNC_LOGIN_1000',
  'S02_SYNC_ADMISSION',
  'S06_SYNC_AUTOSAVE',
  'S20_ENDURANCE_7200S',
  'S11_SYNC_SUBMIT',
]);

export function resolveSyntheticRoomTopology({ students = 0, proctors = 0 } = {}) {
  const s = Math.max(0, Math.floor(Number(students) || 0));
  const p = Math.max(0, Math.floor(Number(proctors) || 0));
  let roomCount = 1;
  if (s > 0) {
    if (p > 0) {
      if (s >= 400) {
        roomCount = Math.max(12, p);
      } else {
        roomCount = Math.max(p, Math.min(12, Math.ceil(s / 40)));
      }
    } else {
      roomCount = Math.min(12, Math.max(1, Math.ceil(s / 84)));
    }
  }
  const capacityPerRoom = Math.max(40, Math.ceil(Math.max(1, s) / roomCount) + 4);
  return { roomCount, capacityPerRoom };
}

function formatJakartaParts(epochMs) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`,
    secOfDay: hour * 3600 + minute * 60 + second,
  };
}

function formatTimeSecOfDay(totalSec) {
  const clamped = Math.max(0, Math.min(86399, Math.floor(totalSec)));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Computes a PostgreSQL-valid (`exam_sessions_check`: jam_selesai >= jam_mulai,
 * `durasi_menit BETWEEN 1 AND 600`) Asia/Jakarta exam session window safe across
 * midnight boundaries (23:xx -> 00:xx WIB) and long endurance workloads (7200s).
 * When the required window crosses midnight in Asia/Jakarta, sets jam_selesai = jam_mulai
 * so PostgreSQL CHECK (jam_selesai >= jam_mulai) holds AND SQL 0007/0013/0020/0026/0027
 * compute v_official_end = v_official_start + make_interval(mins => durasi_menit).
 */
export function computeSyntheticExamSessionWindow({
  nowMs = Date.now(),
  workloadSec = 180,
  leadInMinutes = 2,
  minDurationMinutes = 180,
} = {}) {
  const safeWorkloadSec = Math.max(60, Math.floor(Number(workloadSec) || 180));
  const safeLeadMin = Math.max(1, Math.min(15, Math.floor(Number(leadInMinutes) || 2)));
  const durasiMenit = Math.min(
    600,
    Math.max(minDurationMinutes, Math.ceil((safeWorkloadSec + 2700) / 60))
  );
  const startMs = nowMs - safeLeadMin * 60_000;
  const startWib = formatJakartaParts(startMs);
  const dayEndSec = 23 * 3600 + 59 * 60; // 23:59:00
  const neededRunwaySec = Math.max(3600, safeWorkloadSec + 2400);
  const crossesMidnight = startWib.secOfDay + neededRunwaySec > dayEndSec;
  const jamMulai = startWib.time;
  const jamSelesai = crossesMidnight
    ? jamMulai
    : formatTimeSecOfDay(Math.min(dayEndSec, startWib.secOfDay + durasiMenit * 60));
  return {
    tanggal: startWib.date,
    jamMulai,
    jamSelesai,
    durasiMenit,
    crossesMidnight,
    timezone: 'Asia/Jakarta',
  };
}

export function resolveProfileStageCounts(profile, explicitCeiling = null) {
  const stage = RC11_ADAPTIVE_STAGES.find((s) => s.id === profile);
  const fullProf = RC11_PROFILES[profile];
  const baseTotal = explicitCeiling ?? stage?.totalUsers ?? fullProf?.total ?? RC11_RELEASE_PIN.maxConcurrentCeiling;
  if (profile === 'Operational12Room' && explicitCeiling !== null && explicitCeiling !== stage.totalUsers) {
    throw new Error('Operational12Room requires the full 450-actor composition.');
  }
  if (stage && (explicitCeiling === null || profile === 'Operational12Room')) {
    return {
      students: stage.students,
      teachers: stage.teachers,
      proctors: stage.proctors,
      admins: stage.admins,
      total: stage.totalUsers,
    };
  }
  if (fullProf && explicitCeiling === null) {
    return {
      students: fullProf.students,
      teachers: fullProf.teachers,
      proctors: fullProf.proctors,
      admins: fullProf.admins,
      total: fullProf.total,
    };
  }
  if (profile === 'StudentOnly1000') {
    return { students: baseTotal, teachers: 0, proctors: 0, admins: 0, total: baseTotal };
  }
  const students = Math.max(1, Math.round(baseTotal * 0.96));
  const teachers = baseTotal >= 20 ? Math.max(1, Math.round(baseTotal * 0.02)) : baseTotal >= 4 ? 1 : 0;
  const proctors = baseTotal >= 20 ? Math.max(1, Math.round(baseTotal * 0.015)) : baseTotal >= 4 ? 1 : 0;
  const admins = Math.max(0, baseTotal - students - teachers - proctors);
  return { students, teachers, proctors, admins, total: students + teachers + proctors + admins };
}

export function validatePreDatabaseBootstrap({
  workspaceDir,
  migrationsDir,
  standaloneMigrationsDir,
  manifestMod = null,
  passwords = null,
  skipPasswordCheck = false,
  skipManifestFsCheck = false,
} = {}) {
  const absWs = path.resolve(String(workspaceDir ?? ''));
  const migDir = path.resolve(String(migrationsDir ?? path.join(absWs, 'migrations')));
  const standaloneDir = path.resolve(
    String(standaloneMigrationsDir ?? path.join(absWs, 'apps/server/db/standalone-migrations'))
  );

  const assertReadableDir = (dirPath, code) => {
    if (!fs.existsSync(dirPath)) throw new Error(`${code}:${dirPath}`);
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) throw new Error(`${code}_NOT_DIR:${dirPath}`);
    fs.accessSync(dirPath, fs.constants.R_OK);
  };
  const assertReadableFile = (filePath, code) => {
    if (!fs.existsSync(filePath)) throw new Error(`${code}:${filePath}`);
    const st = fs.statSync(filePath);
    if (!st.isFile()) throw new Error(`${code}_NOT_FILE:${filePath}`);
    fs.accessSync(filePath, fs.constants.R_OK);
  };

  assertReadableDir(migDir, 'BOOTSTRAP_PRECHECK_MIGRATIONS_DIR_MISSING');
  assertReadableDir(standaloneDir, 'BOOTSTRAP_PRECHECK_STANDALONE_MIGRATIONS_DIR_MISSING');
  assertReadableFile(path.join(absWs, 'apps/server/package.json'), 'BOOTSTRAP_PRECHECK_SERVER_PKG_MISSING');
  assertReadableFile(path.join(absWs, 'apps/server/dist/server.js'), 'BOOTSTRAP_PRECHECK_SERVER_DIST_MISSING');

  if (!skipPasswordCheck) {
    const pw = passwords && typeof passwords === 'object' ? passwords : {};
    for (const [k, label] of [
      ['bootstrapPassword', 'MAS_PG_BOOTSTRAP_PASSWORD'],
      ['migratorPassword', 'MAS_PG_MIGRATOR_PASSWORD'],
      ['runtimePassword', 'MAS_DB_RUNTIME_PASSWORD'],
      ['maintenancePassword', 'MAS_PG_MAINTENANCE_PASSWORD'],
    ]) {
      const val = String(pw[k] ?? '');
      if (val.length < 16) {
        throw new Error(`BOOTSTRAP_PRECHECK_MISSING_OR_SHORT_CREDENTIAL:${label}`);
      }
    }
  }

  let verifiedSteps = 0;
  let verifiedSqlDigest = null;
  if (manifestMod && !skipManifestFsCheck) {
    const manifest = manifestMod.APPROVED_MIGRATION_MANIFEST;
    if (typeof manifestMod.assertStagingManifestContract === 'function') {
      manifestMod.assertStagingManifestContract(manifest);
    }
    if (typeof manifestMod.validateManifestStructure === 'function') {
      manifestMod.validateManifestStructure(manifest);
    }
    if (!Array.isArray(manifest) || manifest.length !== RC11_RELEASE_PIN.expectedManifestSteps) {
      throw new Error(
        `BOOTSTRAP_PRECHECK_MANIFEST_STEPS_MISMATCH:expected=${RC11_RELEASE_PIN.expectedManifestSteps},actual=${manifest?.length ?? 0}`
      );
    }
    if (typeof manifestMod.isProductionBootstrapManifest === 'function' && manifestMod.isProductionBootstrapManifest(manifest)) {
      throw new Error('BOOTSTRAP_PRECHECK_PRODUCTION_MANIFEST_FORBIDDEN');
    }
    if (typeof manifestMod.computeLedgerPrefixDigest === 'function') {
      verifiedSqlDigest = manifestMod.computeLedgerPrefixDigest(
        manifest,
        RC11_RELEASE_PIN.expectedManifestSteps,
        'SQL_STRING_AGG'
      );
      if (verifiedSqlDigest !== RC11_RELEASE_PIN.stagingLedger49Sql) {
        throw new Error(`BOOTSTRAP_PRECHECK_MANIFEST_DIGEST_MISMATCH:${verifiedSqlDigest}`);
      }
    }
    if (typeof manifestMod.verifyFilesystemMigrationsAgainstManifest === 'function') {
      manifestMod.verifyFilesystemMigrationsAgainstManifest({
        migrationsDir: migDir,
        standaloneMigrationsDir: standaloneDir,
        manifest,
      });
    }
    verifiedSteps = manifest.length;
  }

  return {
    ok: true,
    migrationsDir: migDir,
    standaloneMigrationsDir: standaloneDir,
    verifiedSteps,
    verifiedSqlDigest,
  };
}

export function assertRc10R1SessionConstraints(opts = {}) {
  const profile = opts.profile ?? process.env.SL10_PROFILE ?? 'Ramp100';
  if (profile === 'Sustained500_90m') {
    throw new Error(`Profil Sustained500_90m tetap ${RC11_RELEASE_PIN.sustained500Status}; ditolak otomatis.`);
  }
  if (!RC11_RELEASE_PIN.allowedProfiles.includes(profile)) {
    throw new Error(`Profil staging tidak diizinkan untuk SL10-RC11-R1: ${profile}`);
  }
  const hasExplicitCeiling = opts.ceiling !== undefined && opts.ceiling !== null
    ? true
    : Boolean(process.env.SL10_MAX_USERS && String(process.env.SL10_MAX_USERS).trim() !== '');
  const stageDefault = RC11_ADAPTIVE_STAGES.find((s) => s.id === profile)?.totalUsers
    ?? RC11_PROFILES[profile]?.total
    ?? RC11_RELEASE_PIN.maxConcurrentCeiling;
  const ceiling = Number(opts.ceiling ?? (process.env.SL10_MAX_USERS || stageDefault));
  if (!Number.isFinite(ceiling) || ceiling < 1 || ceiling > RC11_RELEASE_PIN.maxConcurrentCeiling) {
    throw new Error(`SL10_MAX_USERS di luar batas 1..${RC11_RELEASE_PIN.maxConcurrentCeiling}: ${ceiling}`);
  }
  const stageCounts = resolveProfileStageCounts(profile, hasExplicitCeiling ? ceiling : null);
  const smokeOnly = opts.smokeOnly !== false;
  const minEnduranceSec = smokeOnly ? 1 : 60;
  const enduranceSec = Number(opts.enduranceSec ?? process.env.SL10_ENDURANCE_SEC ?? (smokeOnly ? 2 : RC11_RELEASE_PIN.enduranceDurationSec));
  if (!Number.isFinite(enduranceSec) || enduranceSec < minEnduranceSec || enduranceSec > RC11_RELEASE_PIN.enduranceDurationSec) {
    throw new Error(`SL10_ENDURANCE_SEC di luar batas aman (${minEnduranceSec}..${RC11_RELEASE_PIN.enduranceDurationSec}): ${enduranceSec}`);
  }
  const expectedRel = opts.expectedRelease ?? process.env.SL10_EXPECTED_RELEASE ?? RC11_RELEASE_PIN.releaseId;
  if (expectedRel !== RC11_RELEASE_PIN.releaseId) {
    throw new Error(`SL10_EXPECTED_RELEASE menyimpang (${expectedRel} != ${RC11_RELEASE_PIN.releaseId})`);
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
    if (mHash !== RC11_RELEASE_PIN.manifestSha256) {
      throw new Error(`RELEASE-MANIFEST.json tidak cocok pin RC10 (${mHash})`);
    }
  }
  const envTsPath = path.join(absWs, 'apps/server/src/config/env.ts');
  if (fs.existsSync(envTsPath)) {
    const eHash = sha256(fs.readFileSync(envTsPath));
    if (eHash !== RC11_RELEASE_PIN.envTsSha256) {
      throw new Error(`env.ts tidak cocok pin RC10 (${eHash})`);
    }
  }
  for (const rel of [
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
    'apps/server/dist/security/apiAdmissionLimiter.js',
  ]) {
    if (!fs.existsSync(path.join(absWs, rel))) {
      throw new Error(`Kompilasi backend RC10 hilang pada workspace: ${rel}`);
    }
  }

  const runDir = path.resolve(opts.runDir ?? process.env.SL10_RUN_DIR ?? path.join(absWs, '.sl10-rc11-r1-run'));
  const mediaRoot = path.resolve(opts.mediaRoot ?? path.join(runDir, 'media'));
  const dbName = opts.databaseName ?? 'mas_v4_sl2_test_run_0000c9a1';
  const syntheticEmailSuffix = opts.syntheticEmailSuffix ?? '.synthetic.local';

  const isolation = assertFailClosedTargetIsolation({
    apiOrigin: 'http://127.0.0.1:3310',
    dbPort,
    dbName,
    mediaRoot,
    identifiers: ['SL10SYN-RC10R1-CANARY'],
    emails: [`sl10syn-rc11r1@siswa${syntheticEmailSuffix}`],
    forbiddenOrigins: opts.forbiddenOrigins ?? ['asesmen.sman1mlati.sch.id', 'sman1mlati.sch.id'],
  });
  const timeoutBudget = computeRc11RunTimeoutBudget({ profile, enduranceSec, smokeOnly });
  return {
    profile,
    ceiling,
    stageCounts,
    smokeOnly,
    enduranceSec,
    dbHost,
    dbPort,
    absWs,
    runDir,
    mediaRoot,
    dbName,
    syntheticEmailSuffix,
    isolation,
    resourceBudget: RC11_R1_RESOURCE_BUDGET,
    timeoutBudget,
    safetyMaxStaleSec: SL10_DEFAULT_SAFETY_MAX_STALE_SEC,
  };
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

export function readProcStatInfo(pid, procRoot = '/proc') {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const statPath = path.join(procRoot, String(pid), 'stat');
  try {
    if (!fs.existsSync(statPath)) return null;
    const raw = fs.readFileSync(statPath, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // After ') ': fields[0]=state (field 3), fields[19]=starttime (field 22)
    const state = fields[0] ?? '';
    const startTime = fields[19] ?? '';
    return { pid, state, startTime, isZombie: state === 'Z' };
  } catch {
    return null;
  }
}

export function inspectChildOsState(pid, expectedStartTime = null, procRoot = '/proc') {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { exists: false, isZombie: false, pidReused: false, state: 'NONE' };
  }
  const hasProcFs = process.platform === 'linux' || procRoot !== '/proc';
  if (hasProcFs) {
    const st = readProcStatInfo(pid, procRoot);
    if (!st) return { exists: false, isZombie: false, pidReused: false, state: 'ABSENT' };
    if (expectedStartTime && st.startTime && st.startTime !== expectedStartTime) {
      return { exists: true, isZombie: false, pidReused: true, state: st.state, startTime: st.startTime };
    }
    return { exists: true, isZombie: st.isZombie, pidReused: false, state: st.state, startTime: st.startTime };
  }
  try {
    process.kill(pid, 0);
    return { exists: true, isZombie: false, pidReused: false, state: 'ALIVE' };
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      return { exists: false, isZombie: false, pidReused: false, state: 'ABSENT' };
    }
    return { exists: true, isZombie: false, pidReused: false, state: 'EPERM' };
  }
}

export async function terminateChildBounded(proc, opts = {}) {
  const cfg = typeof opts === 'number' ? { graceMs: opts } : opts;
  const graceMs = Math.max(0, Number(cfg.graceMs ?? 5000));
  const killGraceMs = Math.max(200, Number(cfg.killGraceMs ?? 3000));
  const forceImmediateKill = cfg.forceImmediateKill === true;
  const procRoot = cfg.procRoot ?? '/proc';
  const expectedStartTime = cfg.expectedStartTime ?? (proc?.pid ? readProcStatInfo(proc.pid, procRoot)?.startTime ?? null : null);

  const t0 = performance.now();
  const isSettled = (p) => Boolean(!p || p.exitCode !== null || p.signalCode !== null);

  if (!proc) {
    return {
      pid: null,
      alreadyExited: true,
      gracefulSignal: null,
      forcedKill: false,
      exitCode: null,
      signalCode: null,
      reaped: true,
      zombieDetected: false,
      pidReusedBlockedKill: false,
      remaining: false,
      identityVerified: true,
      stopDurationMs: 0,
    };
  }

  const pid = Number.isInteger(proc.pid) ? proc.pid : null;
  if (isSettled(proc)) {
    const osNow = pid ? inspectChildOsState(pid, expectedStartTime, procRoot) : { exists: false, isZombie: false, pidReused: false };
    return {
      pid,
      alreadyExited: true,
      gracefulSignal: null,
      forcedKill: false,
      exitCode: proc.exitCode,
      signalCode: proc.signalCode,
      reaped: true,
      zombieDetected: osNow.isZombie === true,
      pidReusedBlockedKill: false,
      remaining: Boolean(osNow.exists && !osNow.pidReused && !osNow.isZombie),
      identityVerified: !osNow.pidReused,
      stopDurationMs: Number((performance.now() - t0).toFixed(1)),
    };
  }

  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (isSettled(proc)) {
        resolve(true);
        return;
      }
      let done = false;
      const finish = (settled) => {
        if (done) return;
        done = true;
        clearTimeout(tm);
        proc.off?.('exit', onExit);
        proc.off?.('close', onExit);
        resolve(settled);
      };
      const onExit = () => finish(true);
      const tm = setTimeout(() => finish(isSettled(proc)), timeoutMs);
      proc.once?.('exit', onExit);
      proc.once?.('close', onExit);
    });

  let gracefulSignal = null;
  let forcedKill = false;
  let pidReusedBlockedKill = false;

  if (!forceImmediateKill && graceMs > 0) {
    const osBefore = pid ? inspectChildOsState(pid, expectedStartTime, procRoot) : { exists: true, pidReused: false };
    if (osBefore.pidReused) {
      pidReusedBlockedKill = true;
    } else if (osBefore.exists) {
      gracefulSignal = 'SIGTERM';
      try { proc.kill('SIGTERM'); } catch { /* ignore ESRCH */ }
      await waitForExit(graceMs);
    }
  }

  if (!isSettled(proc)) {
    const osBeforeKill = pid ? inspectChildOsState(pid, expectedStartTime, procRoot) : { exists: true, pidReused: false };
    if (osBeforeKill.pidReused) {
      pidReusedBlockedKill = true;
    } else if (osBeforeKill.exists) {
      forcedKill = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore ESRCH */ }
      await waitForExit(killGraceMs);
    }
  }

  // Release stdio pipes cleanly so closed child never stalls Node streams
  try { proc.stdout?.destroy(); } catch { /* ignore */ }
  try { proc.stderr?.destroy(); } catch { /* ignore */ }

  const reaped = isSettled(proc);
  const osAfter = pid ? inspectChildOsState(pid, expectedStartTime, procRoot) : { exists: false, isZombie: false, pidReused: false };
  const zombieDetected = osAfter.isZombie === true;
  const stillRunningMatchingIdentity = Boolean(osAfter.exists && !osAfter.pidReused && !zombieDetected);
  const remaining = !reaped || stillRunningMatchingIdentity;

  return {
    pid,
    alreadyExited: false,
    gracefulSignal,
    forcedKill,
    exitCode: proc.exitCode,
    signalCode: proc.signalCode,
    reaped,
    zombieDetected,
    pidReusedBlockedKill,
    remaining,
    identityVerified: !osAfter.pidReused,
    stopDurationMs: Number((performance.now() - t0).toFixed(1)),
  };
}

export function buildBoundedEvidenceSummary({ suiteResult, workerLifecycle, cleanupOutcome, databaseName } = {}) {
  if (!suiteResult || typeof suiteResult !== 'object') {
    return {
      schemaVersion: 'sl10-rc11-r1-evidence-summary-v1',
      concurrency: null,
      latenciesMs: null,
      memory: null,
      workerLifecycle: workerLifecycle ?? null,
      postgres: {
        s16PgMetrics: null,
        databaseCleanup: {
          databaseName: databaseName ?? null,
          action: cleanupOutcome?.action ?? 'NONE',
          droppedDb: Boolean(cleanupOutcome?.droppedDb),
          quarantined: Boolean(cleanupOutcome?.quarantined),
          proofRetained: Boolean(cleanupOutcome?.proofRetained),
        },
      },
      integrity: null,
      scenarios: [],
      faultEvidence: {},
    };
  }
  const compactSc = (sc) => ({
    id: sc.id,
    order: sc.order,
    status: sc.status,
    offeredCohortActors: sc.offeredCohortActors ?? sc.offeredConcurrency,
    targetInFlightConcurrency: sc.targetInFlightConcurrency ?? sc.offeredConcurrency,
    offeredConcurrency: sc.offeredConcurrency,
    achievedConcurrency: sc.achievedConcurrency,
    totalOperations: sc.totalOperations,
    successfulOperations: sc.successfulOperations,
    expectedRejections: sc.expectedRejections ?? 0,
    semanticWritesConfirmed: sc.semanticWritesConfirmed ?? 0,
    semanticWritesRejected: sc.semanticWritesRejected ?? 0,
    unexpected4xx: sc.unexpected4xx ?? 0,
    unexpected5xx: sc.unexpected5xx ?? 0,
    timeouts: sc.timeouts ?? 0,
    durationMs: sc.durationMs,
    p50Ms: sc.latencyMs?.p50 ?? 0,
    p95Ms: sc.latencyMs?.p95 ?? 0,
    p99Ms: sc.latencyMs?.p99 ?? 0,
    failedLatencyMs: sc.failedLatencyMs ?? null,
    expectedRejectionLatencyMs: sc.expectedRejectionLatencyMs ?? null,
    ...(sc.order === 13 ? {
      successfulMixedReadLatencyMs: sc.details?.successfulMixedReadLatencyMs ?? null,
      mixedPostgresWaitSamples: sc.details?.mixedPostgresWaitSamples?.slice(0, 8) ?? [],
      ...(sc.details?.s13Diagnostic ? { s13Diagnostic: sc.details.s13Diagnostic } : {}),
    } : {}),
    badRequests: Array.isArray(sc.details?.badRequests)
      ? sc.details.badRequests.slice(0, 6).map((sample) => ({
          ...sanitizeRampHttpFailure(sample?.m, sample?.p, sample?.st, sample?.code),
          ...sanitizeRampAdmissionEvidence(sample?.st, sample, sample?.retryAfterSeconds),
          count: Number.isSafeInteger(sample?.count) && sample.count > 0 ? sample.count : 1,
        }))
      : [],
  });
  const fe = {};
  for (const [k, v] of Object.entries(suiteResult.faultEvidence ?? {})) {
    fe[k] = compactSc(v);
  }
  return {
    schemaVersion: 'sl10-rc11-r1-evidence-summary-v1',
    concurrency: suiteResult.concurrencyTelemetry ?? null,
    ...(suiteResult.authentication ? { authentication: suiteResult.authentication } : {}),
    activeMonitoring: suiteResult.activeMonitoringSummary ?? null,
    actorCoverage: suiteResult.actorCoverage
      ? {
          distinctActiveByRole: suiteResult.actorCoverage.distinctActiveByRole,
          missingRequiredRoles: suiteResult.actorCoverage.missingRequiredRoles,
          totalSemanticWrites: suiteResult.actorCoverage.totalSemanticWrites,
          totalRejectedDomainWrites: suiteResult.actorCoverage.totalRejectedDomainWrites,
          bucketCount: suiteResult.actorCoverage.bucketCount,
        }
      : null,
    latenciesMs: suiteResult.appWorkerTelemetry?.observedLatenciesMs ?? null,
    memory: suiteResult.memoryTelemetry ?? null,
    workerLifecycle: workerLifecycle ?? null,
    postgres: {
      s16PgMetrics: suiteResult.postgresTelemetry?.observedPgMetricsS16 ?? null,
      databaseCleanup: {
        databaseName: databaseName ?? null,
        action: cleanupOutcome?.action ?? 'NONE',
        droppedDb: Boolean(cleanupOutcome?.droppedDb),
        quarantined: Boolean(cleanupOutcome?.quarantined),
        proofRetained: Boolean(cleanupOutcome?.proofRetained),
      },
    },
    integrity: {
      ...(suiteResult.integrity ?? {}),
      rejectedDomainWrites: suiteResult.rejectedDomainWrites ?? 0,
    },
    scenarios: Array.isArray(suiteResult.scenarios) ? suiteResult.scenarios.map(compactSc) : [],
    faultEvidence: fe,
  };
}

// Exercises full lifecycle + pre-DB validation + per-phase continuity rechecks + 2-phase DB catalog proof; never discards primary or cleanup errors.
// Called after database ownership and ledger verification, before the workload sees any actors.
export async function prepareStudentOnlyMediaFixture({
  migratorDb, origin, tag, dbHex, emailSuffix, packageId, hashPassword, http = fetch,
}) {
  const uid = crypto.randomUUID();
  const id = `${tag}-GUR-MEDIA-SEED`;
  const email = `${id.toLowerCase()}@staff${emailSuffix}`;
  const password = 'SynRc11Media-' + crypto.randomBytes(24).toString('base64url');
  const png = syntheticPngBytes('HOST_RC10');
  try {
    const passwordHash = await hashPassword(password);
    await migratorDb.query('BEGIN');
    await migratorDb.query(
      "INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');",
      [uid, email, passwordHash],
    );
    await migratorDb.query(
      "INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, 'GURU', $2, TRUE, FALSE);",
      [uid, id],
    );
    await migratorDb.query(
      "INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES ($1, $2, $2, $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-SYN']::text[]);",
      [uid, id, id.toLowerCase()],
    );
    await migratorDb.query('COMMIT');
  } catch {
    await migratorDb.query('ROLLBACK').catch(() => undefined);
    throw new Error('S07_SETUP_ACCOUNT_SEED_FAILED');
  }

  const headers = { 'content-type': 'application/json', connection: 'close' };
  let accessToken;
  let refreshToken;
  let sessionId;
  let mediaKey;
  let stage = 'LOGIN';
  let failure;
  let logoutVerified = false;
  try {
    const login = await http(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: { ...headers, 'x-forwarded-for': '10.2.99.5' },
      body: JSON.stringify({
        identifier: id, password, role_hint: 'GURU', client_type: 'WEB_BROWSER',
        device_id: `host-media-seed-rc10-${dbHex}`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const auth = await login.json();
    accessToken = auth?.accessToken;
    refreshToken = auth?.refreshToken;
    sessionId = auth?.session?.sessionId;
    if (login.status !== 200 || auth?.authenticated !== true || auth.user?.id !== uid ||
        auth.masProfile?.role !== 'GURU' || !Array.isArray(auth.masProfile.assigned_mapel) ||
        !auth.masProfile.assigned_mapel.includes('MTK-SYN') ||
        typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken ||
        typeof sessionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) {
      throw new Error('MEDIA_SEED_LOGIN_INVALID');
    }

    stage = 'UPLOAD';
    const upload = await http(`${origin}/functions/exam-media-guard`, {
      method: 'POST',
      headers: {
        ...headers, authorization: `Bearer ${accessToken}`,
        'x-action-confirmed': 'true', 'idempotency-key': `host-img-rc10-${dbHex}`,
      },
      body: JSON.stringify({
        paket_id: packageId, id_soal: 'Q1', file_name: 'q1.png', mime_type: 'image/png',
        base64: png.toString('base64'),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const asset = await upload.json();
    if (upload.status !== 201 || asset?.ok !== true || typeof asset.key !== 'string' ||
        !asset.key.startsWith(`packages/${packageId}/Q1/`) || asset.mime_type !== 'image/png' ||
        asset.size_bytes !== png.length || asset.sha256_hex !== sha256(png)) {
      throw new Error('MEDIA_SEED_UPLOAD_INVALID');
    }

    stage = 'REGISTRATION';
    const attached = await migratorDb.query(
      `UPDATE public.questions AS q SET media_keys = jsonb_build_array($1::text)
       WHERE q.paket_id = $2 AND q.id_soal = 'Q1'
         AND EXISTS (SELECT 1 FROM public.exam_media_assets
                     WHERE bucket = 'exam-media' AND object_key = $1 AND paket_id = $2 AND id_soal = 'Q1'
                       AND uploaded_by = $3 AND mime_type = 'image/png' AND sha256_hex = $4 AND size_bytes = $5);`,
      [asset.key, packageId, uid, sha256(png), png.length],
    );
    if (attached.rowCount !== 1) throw new Error('MEDIA_SEED_REGISTRATION_INVALID');
    mediaKey = asset.key;
  } catch {
    failure = `S07_SETUP_${stage}_FAILED`;
  }

  if (typeof accessToken === 'string' && accessToken) {
    try {
      const logout = await http(`${origin}/api/auth/logout`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(10000),
      });
      logoutVerified = logout.status === 200 && (await logout.json())?.loggedOut === true;
    } catch { /* The database isolation check still runs. */ }
  }

  // Keep the account and its references, but disable every login path for the new fixture.
  try {
    await migratorDb.query('BEGIN');
    const disabled = await migratorDb.query(
      `UPDATE auth.users SET disabled_at = now(), auth_version = auth_version + 1, updated_at = now()
       WHERE id = $1 AND email = $2;`, [uid, email],
    );
    const role = await migratorDb.query(
      "UPDATE public.user_roles SET active = FALSE, updated_at = now() WHERE user_id = $1 AND role = 'GURU';", [uid],
    );
    const staff = await migratorDb.query(
      "UPDATE public.proctors SET status = 'NONAKTIF', credential_state = 'LOCKED', updated_at = now() WHERE auth_user_id = $1;", [uid],
    );
    const { rows: [proof] } = await migratorDb.query(
      `SELECT (SELECT count(*)::int FROM auth.sessions WHERE user_id = $1 AND status = 'ACTIVE') AS active_sessions,
         (SELECT count(*)::int FROM auth.refresh_tokens
          WHERE user_id = $1 AND (status = 'ACTIVE' OR (status = 'ROTATED' AND revoked_at IS NULL))) AS usable_refresh_tokens,
         EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = $1 AND id::text = $2
                 AND status = 'LOGGED_OUT' AND revoked_at IS NOT NULL) AS seed_session_closed,
         EXISTS (SELECT 1 FROM auth.refresh_tokens WHERE user_id = $1 AND session_id::text = $2
                 AND status = 'REVOKED' AND revoked_at IS NOT NULL) AS seed_refresh_revoked;`,
      [uid, typeof sessionId === 'string' ? sessionId : null],
    );
    if ([disabled, role, staff].some(({ rowCount }) => rowCount !== 1) ||
        proof?.active_sessions !== 0 || proof.usable_refresh_tokens !== 0) {
      throw new Error('MEDIA_SEED_ISOLATION_INVALID');
    }
    await migratorDb.query('COMMIT');
    if (!failure && (!logoutVerified || proof.seed_session_closed !== true || proof.seed_refresh_revoked !== true)) {
      failure = 'S07_SETUP_LOGOUT_FAILED';
    }
  } catch {
    await migratorDb.query('ROLLBACK').catch(() => undefined);
    throw new Error('S07_SETUP_ACCOUNT_ISOLATION_FAILED');
  }
  if (failure) throw new Error(failure);
  return {
    mediaKey,
    evidence: {
      actor: 'GURU_MEDIA_SEED_SETUP_ONLY', subject: 'MTK-SYN', mediaRegistered: true,
      accountDisabled: true, seedSessionClosed: true, seedRefreshRevoked: true,
      activeSessions: 0, usableRefreshTokens: 0, workloadActorsAdded: 0,
    },
  };
}

export async function runSl10Rc10R1SessionCore(opts = {}) {
  const checked = assertRc10R1SessionConstraints(opts);
  const ws = checked.absWs;
  const runId = String(opts.runId ?? process.env.SL10_RUN_ID ?? 'LOCAL-RUN');
  const runNonce = opts.runNonce ?? crypto.randomBytes(16).toString('hex');
  const dbProofFile = opts.dbProofFile ?? path.join(checked.runDir, '.sl10-rc10-db-proof.json');
  const migrationsDir = opts.migrationsDir ?? path.join(ws, 'migrations');
  const standaloneMigrationsDir = opts.standaloneMigrationsDir ?? path.join(ws, 'apps/server/db/standalone-migrations');

  const deps = opts.nativeTestDrivers ?? null;
  let dispMod;
  let migMod;
  let manifestMod;
  let pwMod;
  let Client;
  const bootstrapPassword = opts.bootstrapPassword ?? process.env.MAS_PG_BOOTSTRAP_PASSWORD ?? '';
  const migratorPassword = opts.migratorPassword ?? process.env.MAS_PG_MIGRATOR_PASSWORD ?? '';
  const runtimePassword =
    opts.runtimePassword ?? process.env.MAS_DB_RUNTIME_PASSWORD ?? process.env.MAS_PG_RUNTIME_PASSWORD ?? '';
  const maintenancePassword = opts.maintenancePassword ?? process.env.MAS_PG_MAINTENANCE_PASSWORD ?? '';

  if (!deps) {
    const req = createRequire(path.join(ws, 'apps/server/package.json'));
    const pg = req('pg');
    Client = pg.Client;
    dispMod = await import(pathToFileURL(path.join(ws, 'apps/server/dist/db/disposableTestDb.js')).href);
    migMod = await import(pathToFileURL(path.join(ws, 'apps/server/dist/scripts/migrate.js')).href);
    manifestMod = await import(pathToFileURL(path.join(ws, 'apps/server/dist/db/migrationManifest.js')).href);
    pwMod = await import(pathToFileURL(path.join(ws, 'apps/server/dist/auth/password.js')).href);
  } else if (opts.manifestMod) {
    manifestMod = opts.manifestMod;
  }

  let workerProc = null;
  let workerStartTime = null;
  let workerLifecycle = null;
  const workerRestarts = [];
  let migratorDb = null;
  const expectedCommentTag = `SL10_RC11_R1_DISPOSABLE|run=${runId}|nonce=${runNonce}`;
  let dbProof = {
    schemaVersion: 'sl10-rc11-r1-db-proof-v1',
    phase: 'RESERVED',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_PIN.releaseId,
    runId,
    runNonce,
    stagingPort: checked.dbPort,
    databaseName: checked.dbName,
    verifiedClusterSysId: null,
    pgDatabaseOid: null,
    dbOwner: null,
    dbCommentTag: null,
    reservedAtUtc: new Date().toISOString(),
  };
  let primaryError = null;
  let suiteResult = null;
  const phaseSafetyChecks = [];
  const bootstrapSteps = {
    preDbBootstrapValidated: false,
    clusterValidatedBeforeDbCreate: false,
    dbProofPhase: 'NOT_RESERVED',
    disposableDbCreated: false,
    migrationsAppliedCount: 0,
    migrationsTotalSteps: 0,
    ledgerVerifiedCount: 0,
    ledgerSqlSha256: null,
    fixturesSeeded: false,
    workerStarted: false,
    workerTerminatedCleanly: true,
  };

  async function queryStagingCatalogMeta(dbNameToInspect) {
    const adminClient = new Client({
      host: checked.dbHost,
      port: checked.dbPort,
      database: 'postgres',
      user: 'postgres',
      password: bootstrapPassword,
      connectionTimeoutMillis: 5000,
    });
    await adminClient.connect();
    try {
      const r = await adminClient.query(
        `SELECT
          (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS sysid,
          current_setting('port') AS pg_port,
          COALESCE((SELECT d.oid::text FROM pg_catalog.pg_database d WHERE d.datname = $1), '') AS db_oid,
          COALESCE((SELECT pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = $1), '') AS db_owner,
          COALESCE((SELECT pg_catalog.shobj_description(d.oid, 'pg_database') FROM pg_catalog.pg_database d WHERE d.datname = $1), '') AS db_comment;`,
        [dbNameToInspect]
      );
      const row = r.rows[0] ?? {};
      return {
        liveClusterSysId: String(row.sysid ?? ''),
        livePort: String(row.pg_port ?? ''),
        liveDbOid: String(row.db_oid ?? ''),
        liveDbOwner: String(row.db_owner ?? ''),
        liveDbComment: String(row.db_comment ?? ''),
      };
    } finally {
      try { await adminClient.end(); } catch { /* ignore */ }
    }
  }

  async function tagDisposableDbComment(dbNameToTag, tagValue) {
    if (!/^mas_v4_sl2_test_run_[a-f0-9]{8,16}$/.test(dbNameToTag)) {
      throw new Error(`REFUSED_TAG_NON_DISPOSABLE_DB:${dbNameToTag}`);
    }
    const safeTag = String(tagValue).replace(/'/g, '');
    const adminClient = new Client({
      host: checked.dbHost,
      port: checked.dbPort,
      database: 'postgres',
      user: 'postgres',
      password: bootstrapPassword,
      connectionTimeoutMillis: 5000,
    });
    await adminClient.connect();
    try {
      await adminClient.query(`COMMENT ON DATABASE "${dbNameToTag}" IS '${safeTag}';`);
    } finally {
      try { await adminClient.end(); } catch { /* ignore */ }
    }
  }

  async function verifyPhaseContinuity(phaseName) {
    if (typeof opts.recheckProdSafety !== 'function') return;
    const state = await opts.recheckProdSafety(phaseName);
    if (!state || state.continuityState !== 'INACTIVE' || state.disruptiveOpsBlocked !== false) {
      throw new Error(`PRE_PHASE_CONTINUITY_BLOCKED:${phaseName}:${String(state?.continuityState ?? 'UNKNOWN')}`);
    }
    phaseSafetyChecks.push({ phase: phaseName, continuityState: state.continuityState, reasonCode: state.reasonCode });
  }

  try {
    // Phase 0: Read-only pre-DB bootstrap validation BEFORE creating any disposable database!
    if (!deps || opts.enforcePreDbFilesystemValidation === true || opts.migrationsDir || opts.standaloneMigrationsDir) {
      validatePreDatabaseBootstrap({
        workspaceDir: ws,
        migrationsDir,
        standaloneMigrationsDir,
        manifestMod,
        passwords: { bootstrapPassword, migratorPassword, runtimePassword, maintenancePassword },
        skipPasswordCheck: Boolean(deps && opts.enforcePreDbPasswordValidation !== true),
        skipManifestFsCheck: Boolean(deps && !manifestMod),
      });
    }
    bootstrapSteps.preDbBootstrapValidated = true;

    await verifyPhaseContinuity('PRE_DB_CREATE');
    writeDbProofAtomic(dbProofFile, dbProof);
    bootstrapSteps.dbProofPhase = 'RESERVED';
    if (opts.injectFailureStage === 'AFTER_RESERVE_BEFORE_CREATE') {
      throw new Error('INJECTED_FAILURE_AFTER_RESERVE_BEFORE_CREATE');
    }

    const createRes = deps
      ? await deps.createDb(checked.dbName)
      : await dispMod.createVerifiedDisposableTestDatabase({
          host: checked.dbHost,
          port: checked.dbPort,
          bootstrapPassword,
          databaseName: checked.dbName,
        });
    bootstrapSteps.clusterValidatedBeforeDbCreate = true;

    if (opts.injectFailureStage === 'CRASH_AFTER_CREATE_BEFORE_PROOF') {
      throw new Error('INJECTED_CRASH_AFTER_CREATE_BEFORE_PROOF');
    }

    let createdSysId = String(
      createRes?.nativeCluster?.liveSystemIdentifier ?? createRes?.systemIdentifier ?? createRes?.verifiedClusterSysId ?? ''
    );
    let createdOid = String(createRes?.oid ?? createRes?.pgDatabaseOid ?? '');
    let createdOwner = String(createRes?.dbOwner ?? 'postgres');
    let createdCommentTag = createRes?.dbCommentTag ?? null;

    if (!deps) {
      const cat = await queryStagingCatalogMeta(checked.dbName);
      if (cat.livePort !== '55432' || !/^\d{10,25}$/.test(cat.liveClusterSysId) || !/^\d+$/.test(cat.liveDbOid)) {
        throw new Error(
          `DISPOSABLE_DB_CATALOG_PROOF_INVALID:port=${cat.livePort}|sysid=${cat.liveClusterSysId}|oid=${cat.liveDbOid}`
        );
      }
      if (createdSysId && createdSysId !== cat.liveClusterSysId) {
        throw new Error(`DISPOSABLE_DB_SYSID_CONTRADICTION:${createdSysId}!=${cat.liveClusterSysId}`);
      }
      createdSysId = cat.liveClusterSysId;
      createdOid = cat.liveDbOid;
      createdOwner = cat.liveDbOwner || 'postgres';
      await tagDisposableDbComment(checked.dbName, expectedCommentTag);
      createdCommentTag = expectedCommentTag;
    }

    dbProof = {
      ...dbProof,
      phase: 'CREATED',
      verifiedClusterSysId: createdSysId,
      pgDatabaseOid: createdOid,
      dbOwner: createdOwner,
      dbCommentTag: createdCommentTag,
      createdAtUtc: new Date().toISOString(),
    };
    writeDbProofAtomic(dbProofFile, dbProof);
    bootstrapSteps.dbProofPhase = 'CREATED';
    bootstrapSteps.disposableDbCreated = true;

    if (opts.injectFailureStage === 'AFTER_CREATE_WITH_COMPLETE_PROOF') {
      throw new Error('INJECTED_FAILURE_AFTER_CREATE_WITH_COMPLETE_PROOF');
    }

    await verifyPhaseContinuity('PRE_MIGRATE_48');

    if (deps) {
      const mig = await deps.migrate48(checked.dbName);
      bootstrapSteps.migrationsAppliedCount = mig.appliedCount;
      bootstrapSteps.migrationsTotalSteps = mig.totalSteps;
      bootstrapSteps.ledgerVerifiedCount = mig.appliedCount;
      bootstrapSteps.ledgerSqlSha256 = mig.sqlSha256;
      if (opts.injectFailureStage === 'AFTER_MIGRATE_BEFORE_SUITE') {
        throw new Error('INJECTED_FAILURE_AFTER_MIGRATE_BEFORE_SUITE');
      }
      await verifyPhaseContinuity('PRE_SCENARIO_SUITE');
      suiteResult = await deps.runSuite(checked);
    } else {
      const manifest = manifestMod.APPROVED_MIGRATION_MANIFEST;
      const migRes = await migMod.runStandaloneMigrations({
        host: checked.dbHost,
        port: checked.dbPort,
        database: checked.dbName,
        bootstrapPassword,
        migratorPassword,
        runtimePassword,
        maintenancePassword,
        migrationsDir,
        standaloneMigrationsDir,
        manifest,
        allowInitialBootstrap: true,
      });
      bootstrapSteps.migrationsAppliedCount = migRes.appliedCount;
      bootstrapSteps.migrationsTotalSteps = migRes.totalSteps;
      if (migRes.appliedCount !== 49 || migRes.totalSteps !== 49) {
        throw new Error(`BOOTSTRAP_INCOMPLETE: ${migRes.appliedCount}/${migRes.totalSteps}`);
      }
      migratorDb = new Client({
        host: checked.dbHost,
        port: checked.dbPort,
        database: checked.dbName,
        user: 'mas_migrator',
        password: migratorPassword,
        connectionTimeoutMillis: 5000,
      });
      await migratorDb.connect();
      const sqlDigestRes = await migratorDb.query(`
        SELECT count(*)::int AS steps,
          encode(pg_catalog.sha256(convert_to(string_agg(seq_no::text || '|' || migration_name || '|' || source_category || '|' || sha256_hex || '|' || byte_size::text, E'\\n' ORDER BY seq_no ASC), 'UTF8')), 'hex') AS ledger_sha256_sql
        FROM mas_meta.schema_migrations;
      `);
      const actualSqlDigest = sqlDigestRes.rows[0]?.ledger_sha256_sql;
      if (Number(sqlDigestRes.rows[0]?.steps) !== 49 || actualSqlDigest !== RC11_RELEASE_PIN.stagingLedger49Sql) {
        throw new Error(`LEDGER_49_DIGEST_MISMATCH: ${actualSqlDigest}`);
      }
      bootstrapSteps.ledgerVerifiedCount = 49;
      bootstrapSteps.ledgerSqlSha256 = actualSqlDigest;

      // Seed purely synthetic staging fixtures (SL10SYN-*, .synthetic.local)
      const stageCounts = opts.stageCounts ?? checked.stageCounts;
      const dbHex = crypto.createHash('sha256').update(checked.dbName).digest('hex').slice(0, 6);
      const runPassword = 'SynRc10R1-' + crypto.randomBytes(8).toString('base64url');
      const pwHash = await pwMod.hashPasswordArgon2id(runPassword);
      const pr = await migratorDb.query(
        "SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' LIMIT 1;"
      );
      const periodId = pr.rows[0]?.period_id;
      if (!periodId) throw new Error('SYNTHETIC_SEED_MISSING_ACTIVE_PERIOD');

      const tag = `SL10SYN-R10${dbHex.toUpperCase()}`;
      const topology = resolveSyntheticRoomTopology({ students: stageCounts.students, proctors: stageCounts.proctors });
      const seededRooms = Array.from({ length: topology.roomCount }, (_, r) => ({
        index: r,
        roomNumber: 9510 + r,
        physicalRoomId: r === 0 ? `${tag}-PR1` : `${tag}-PR${r + 1}`,
        ruangId: r === 0 ? `${tag}-R1A` : `${tag}-R${r + 1}A`,
        roomName: `Ruang Staging SL10-RC11-R1 #${r + 1}`,
        groupName: `Kelompok ${r + 1}A`,
        capacity: topology.capacityPerRoom,
      }));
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
      const proctors = Array.from({ length: stageCounts.proctors }, (_, i) => {
        const rm = seededRooms[i % seededRooms.length];
        return {
          id: `${tag}-PRW-${i + 1}`,
          uid: crypto.randomUUID(),
          email: `${tag.toLowerCase()}-prw${i + 1}@staff${suf}`,
          password: runPassword,
          ruangId: rm.ruangId,
          physicalRoomId: rm.physicalRoomId,
        };
      });
      const students = Array.from({ length: stageCounts.students }, (_, i) => {
        const rm = seededRooms[i % seededRooms.length];
        return {
          id: `${tag}-STU-${String(i + 1).padStart(4, '0')}`,
          uid: crypto.randomUUID(),
          nis: `${tag}-NIS-${i + 1}`,
          email: `${tag.toLowerCase()}-stu${i + 1}@siswa${suf}`,
          password: runPassword,
          ruangId: rm.ruangId,
          physicalRoomId: rm.physicalRoomId,
        };
      });

      await migratorDb.query('BEGIN');
      try {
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
        for (const rm of seededRooms) {
          await migratorDb.query(
            "INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status) VALUES ($1, $2, $3, $1, $4, $5, 'AKTIF');",
            [rm.physicalRoomId, periodId, rm.roomNumber, rm.roomName, rm.capacity]
          );
          await migratorDb.query(
            "INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, nama_ruang_fisik, period_id, group_slot, status) VALUES ($1, $1, $2, $3, $4, $5, $6, 'A', 'AKTIF');",
            [rm.ruangId, rm.groupName, rm.capacity, rm.physicalRoomId, rm.roomName, periodId]
          );
          await migratorDb.query(
            'UPDATE public.physical_rooms SET group_a_ruang_id = $1 WHERE physical_room_id = $2;',
            [rm.ruangId, rm.physicalRoomId]
          );
        }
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
            [st.uid, st.id, st.nis, st.id.toLowerCase(), st.ruangId, st.physicalRoomId]
          );
        }
        const sessionWindow = computeSyntheticExamSessionWindow({
          nowMs: Date.now(),
          workloadSec: checked.enduranceSec,
        });
        await migratorDb.query(
          "INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id) VALUES ($1, 'Paket Utama Host SL10-RC11-R1', 'MTK-SYN', $4, 'OFFICIAL', 'AKTIF', $3), ($2, 'Paket Terbatas Host', 'BIN-SYN', $4, 'OFFICIAL', 'AKTIF', $3);",
          [PKG_MAIN, PKG_FORBID, periodId, sessionWindow.durasiMenit]
        );
        await migratorDb.query(
          "INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES ($1,'Q1',1,'PG','<p>Q1</p>','A','B','C','D','B',10,'AKTIF'),($1,'Q2',2,'PG','<p>Q2</p>','A','B','C','D','C',10,'AKTIF'),($1,'Q3',3,'PG','<p>Q3</p>','A','B','C','D','D',10,'AKTIF');",
          [PKG_MAIN]
        );
        await migratorDb.query(
          "INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id) VALUES ($1,$1,'Sesi Staging SL10-RC11-R1',$4::date,$5::time,$6::time,$7::int,$2,FALSE,'AKTIF',$3);",
          [
            SESI,
            TOK,
            periodId,
            sessionWindow.tanggal,
            sessionWindow.jamMulai,
            sessionWindow.jamSelesai,
            sessionWindow.durasiMenit,
          ]
        );
        for (let i = 0; i < proctors.length; i += 1) {
          await migratorDb.query(
            "INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES ($1,$2,$3,$4,'AKTIF',$5);",
            [`${tag}-PA-${i + 1}`, SESI, proctors[i].id, proctors[i].ruangId, periodId]
          );
        }
        for (let i = 0; i < students.length; i += 1) {
          await migratorDb.query(
            "INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES ($1,$2,$3,$4,'MTK-SYN',$5,'AKTIF','AKTIF',$6);",
            [`${tag}-EP-${i + 1}`, SESI, students[i].id, PKG_MAIN, students[i].ruangId, periodId]
          );
        }
        await migratorDb.query(
          "INSERT INTO public.school_settings (key, value, description) VALUES ('exam_media_storage_enabled', 'true', 'SL10-RC11-R1 staging synthetic') ON CONFLICT (key) DO UPDATE SET value = 'true';"
        );
        await migratorDb.query('COMMIT');
      } catch (seedErr) {
        await migratorDb.query('ROLLBACK').catch(() => undefined);
        throw seedErr;
      }
      bootstrapSteps.fixturesSeeded = true;

      if (!fs.existsSync(checked.mediaRoot)) {
        fs.mkdirSync(checked.mediaRoot, { recursive: true, mode: 0o750 });
      }

      await verifyPhaseContinuity('PRE_START_APP_WORKER');

      const appPort = await pickAvailableLoopbackPort();
      const sessionJwtSecret = crypto.randomBytes(32).toString('base64url');
      const sessionCookieSecret = crypto.randomBytes(32).toString('base64url');
      const s13Samples = new Map();
      let s13ObserverOpen = opts.s13Diagnostics === true;
      const spawnAppWorker = async (port) => {
        const entry = path.join(ws, 'apps/server/dist/server.js');
        const workerArgs = s13ObserverOpen
          ? ['--import', new URL('./sl10-rc11-r1-adapter.mjs', import.meta.url).href, entry]
          : [entry];
        const child = spawn(process.execPath, workerArgs, {
          cwd: ws,
          env: {
            ...process.env,
            NODE_ENV: 'test',
            MAS_SERVER_HOST: '127.0.0.1',
            MAS_SERVER_PORT: String(port),
            MAS_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
            MAS_DB_HOST: checked.dbHost,
            MAS_DB_PORT: String(checked.dbPort),
            MAS_DB_NAME: checked.dbName,
            MAS_DB_RUNTIME_USER: 'mas_app_runtime',
            MAS_DB_RUNTIME_PASSWORD: runtimePassword,
            MAS_PG_RUNTIME_PASSWORD: runtimePassword,
            MAS_DB_POOL_MAX: String(opts.workerPoolMax ?? RC11_R1_RESOURCE_BUDGET.serverPoolMax),
            MAS_TRUST_PROXY_HOPS: '1',
            MAS_MEDIA_ROOT: checked.mediaRoot,
            MAS_MEDIA_DELIVERY: 'node-stream',
            MAS_MEDIA_MIN_FREE_MB: '64',
            MAS_BOOTSTRAP_SECRET: 'DISABLED',
            MAS_JWT_SECRET: sessionJwtSecret,
            MAS_COOKIE_SECRET: sessionCookieSecret,
            MAS_CLUSTER_ISOLATION_PROVIDER: 'NATIVE_PG16_STAGING',
            ...(s13ObserverOpen ? { SL10_S13_BACKEND_OBSERVER: '1' } : {}),
          },
          stdio: s13ObserverOpen ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
        });
        if (s13ObserverOpen) {
          child.on('message', (message) => {
            const sample = sanitizeS13WorkerSample(message?.s13Diagnostic);
            if (s13ObserverOpen && sample && !s13Samples.has(sample.id)) s13Samples.set(sample.id, sample);
          });
        }
        workerProc = child;
        workerStartTime = child.pid ? readProcStatInfo(child.pid)?.startTime ?? null : null;
        let workerStderr = '';
        child.stderr?.on('data', (chunk) => {
          if (workerStderr.length < 1200) workerStderr += chunk.toString('utf8');
        });
        // Drain stdout to prevent child pipe backpressure across multi-hour runs
        child.stdout?.on('data', () => undefined);
        await new Promise((resolve, reject) => {
          let settled = false;
          let pollTimer = null;
          const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(tm);
            if (pollTimer) clearTimeout(pollTimer);
            child.off('exit', onExit);
            if (err) reject(err);
            else resolve();
          };
          const tm = setTimeout(() => {
            finish(new Error(`WORKER_START_TIMEOUT:${workerStderr.replace(/\s+/g, ' ').slice(0, 300)}`));
          }, 15000);
          const onExit = (c, sig) => {
            finish(new Error(`WORKER_EXITED_${c ?? sig}:${workerStderr.replace(/\s+/g, ' ').slice(0, 300)}`));
          };
          child.once('exit', onExit);
          const check = async () => {
            if (settled) return;
            try {
              const r = await fetch(`http://127.0.0.1:${port}/readyz`, {
                headers: { connection: 'close' },
                signal: AbortSignal.timeout(1000),
              });
              if (r.status === 200) { finish(null); return; }
            } catch { /* retry */ }
            if (!settled) pollTimer = setTimeout(check, 200);
          };
          pollTimer = setTimeout(check, 200);
        });
        return { child, pid: child.pid, startTime: workerStartTime, origin: `http://127.0.0.1:${port}` };
      };

      let currentWorker = await spawnAppWorker(appPort);
      bootstrapSteps.workerStarted = true;

      // Seed authorized synthetic exam media for S07_MEDIA_DELIVERY and immediately log out seed session
      let mediaKey = null;
      const mediaActor = teachers[0] || admins[0];
      if (checked.profile === 'StudentOnly1000') {
        if (teachers.length || admins.length || proctors.length ||
            students.length !== stageCounts.total || (!checked.smokeOnly && students.length !== 1000)) {
          throw new Error('S07_SETUP_STUDENT_ONLY_COMPOSITION_MISMATCH');
        }
        const fixture = await prepareStudentOnlyMediaFixture({
          migratorDb, origin: currentWorker.origin, tag, dbHex, emailSuffix: suf,
          packageId: PKG_MAIN, hashPassword: pwMod.hashPasswordArgon2id,
        });
        mediaKey = fixture.mediaKey;
        bootstrapSteps.studentOnlyMediaFixture = fixture.evidence;
      } else if (mediaActor) {
        const seedDevice = `host-media-seed-rc10-${dbHex}`;
        const gLogin = await fetch(`${currentWorker.origin}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.2.99.5', connection: 'close' },
          body: JSON.stringify({
            identifier: mediaActor.id,
            password: runPassword,
            role_hint: teachers[0] ? 'GURU' : 'ADMIN',
            client_type: 'WEB_BROWSER',
            device_id: seedDevice,
          }),
        });
        const gJson = await gLogin.json().catch(() => null);
        const gTok = gJson?.accessToken ?? null;
        const gRef = gJson?.refreshToken ?? null;
        if (gTok) {
          const up = await fetch(`${currentWorker.origin}/functions/exam-media-guard`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${gTok}`,
              'x-action-confirmed': 'true',
              'idempotency-key': `host-img-rc10-${dbHex}`,
              connection: 'close',
            },
            body: JSON.stringify({
              paket_id: PKG_MAIN,
              id_soal: 'Q1',
              file_name: 'q1.png',
              mime_type: 'image/png',
              base64: syntheticPngBytes('HOST_RC10').toString('base64'),
            }),
          });
          const upJson = await up.json().catch(() => null);
          mediaKey = upJson?.key ?? null;
          if (mediaKey) {
            await migratorDb.query(
              'UPDATE public.questions SET media_keys = jsonb_build_array($1::text) WHERE paket_id = $2 AND id_soal = $3;',
              [mediaKey, PKG_MAIN, 'Q1']
            );
          }
          // Cleanly close seed session so S01 SAS login never sees a stale staff session
          await fetch(`${currentWorker.origin}/api/auth/logout`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${gTok}`, connection: 'close' },
            body: JSON.stringify(gRef ? { refresh_token: gRef } : {}),
          }).catch(() => undefined);
        }
      }

      const restartWorker = async () => {
        const t0 = performance.now();
        const prevPid = currentWorker.pid;
        const prevStartTime = currentWorker.startTime;
        const stopRes = await terminateChildBounded(currentWorker.child, {
          graceMs: 0,
          killGraceMs: 3000,
          forceImmediateKill: true,
          expectedStartTime: prevStartTime,
        });
        let downObserved = false;
        try {
          await fetch(`${currentWorker.origin}/readyz`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(800) });
        } catch {
          downObserved = true;
        }
        currentWorker = await spawnAppWorker(appPort);
        const rd = await fetch(`${currentWorker.origin}/readyz`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(4000) });
        const rec = {
          oldPid: prevPid,
          newPid: currentWorker.pid,
          downObserved,
          recoveredReadyz200: rd.status === 200,
          recoveryTimeMs: Number((performance.now() - t0).toFixed(1)),
          previousStop: {
            forcedKill: stopRes.forcedKill,
            signalCode: stopRes.signalCode,
            reaped: stopRes.reaped,
            remaining: stopRes.remaining,
          },
        };
        workerRestarts.push(rec);
        return rec;
      };

      await verifyPhaseContinuity('PRE_SCENARIO_SUITE');

      suiteResult = await runRealAppScenarioSuite({
        origin: currentWorker.origin,
        pgClient: migratorDb,
        profile: checked.profile,
        smokeOnly: checked.smokeOnly,
        hostExecutionOccurred: Boolean(opts.hostExecutionOccurred),
        executionMode: opts.executionMode,
        offeredUsers: stageCounts.total,
        enduranceSec: checked.enduranceSec,
        concurrency: opts.concurrency ?? null,
        scenariosSubset: opts.scenariosSubset ?? null,
        s13Diagnostics: opts.s13Diagnostics ? {
          async finish(expected) {
            const until = performance.now() + 150;
            while (s13Samples.size < expected && performance.now() < until) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            s13ObserverOpen = false;
            if (workerProc?.connected) workerProc.send('S13_OBSERVATION_COMPLETE', () => {});
            return s13Samples;
          },
        } : null,
        getAppWorkerPid: () => currentWorker?.pid ?? null,
        restartWorker,
        sesiId: SESI,
        paketId: PKG_MAIN,
        forbiddenPaketId: PKG_FORBID,
        sessionToken: TOK,
        mediaKey,
        roomIds: seededRooms.map((r) => r.ruangId),
        admins,
        teachers,
        proctors,
        students,
        syntheticEmailSuffix: suf,
        recheckProdSafety: opts.recheckProdSafety,
      });
    }
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
  } finally {
    const cleanupErrors = [];
    let droppedDb = false;
    let quarantined = false;
    let dbCleanupAction = 'NONE';
    let cleanupExitCode = 0;

    let workerStillRunning = false;
    if (workerProc) {
      const stopRes = await terminateChildBounded(workerProc, {
        graceMs: 5000,
        killGraceMs: 3000,
        expectedStartTime: workerStartTime,
      });
      workerLifecycle = { ...stopRes, controlledRestarts: workerRestarts };
      if (stopRes.remaining || stopRes.zombieDetected) {
        workerStillRunning = stopRes.remaining;
        bootstrapSteps.workerTerminatedCleanly = false;
        cleanupErrors.push(
          stopRes.zombieDetected
            ? 'worker_stop:zombie_unreaped'
            : 'worker_stop:process_remained_after_sigkill'
        );
        cleanupExitCode = 31;
      }
    }
    if (migratorDb) {
      try { await migratorDb.end(); } catch (e) { cleanupErrors.push(`migrator_end:${String(e?.message ?? e)}`); cleanupExitCode = 31; }
    }

    if (fs.existsSync(dbProofFile)) {
      if (workerStillRunning && !deps) {
        cleanupExitCode = 31;
        cleanupErrors.push(`db_cleanup_blocked_worker_running:${dbProof.databaseName}`);
      } else {
        try {
          const diskProof = JSON.parse(fs.readFileSync(dbProofFile, 'utf8'));
          const liveMeta = deps
            ? await deps.inspectLiveDb(diskProof.databaseName)
            : await queryStagingCatalogMeta(diskProof.databaseName);
          const hasCred = Boolean(deps ? deps.hasDropCredential !== false : bootstrapPassword);
          const auth = evaluateDbCleanupAuthorization(diskProof, {
            liveClusterSysId: liveMeta?.liveClusterSysId ?? '',
            liveDbOid: liveMeta?.liveDbOid ?? '',
            liveDbComment: liveMeta && Object.hasOwn(liveMeta, 'liveDbComment') ? liveMeta.liveDbComment : null,
            hasDropCredential: hasCred,
          });
          dbCleanupAction = auth.action;
          if (!auth.allowDrop) {
            quarantined = auth.quarantined;
            cleanupExitCode = auth.exitCode || 31;
            cleanupErrors.push(`${auth.code}:${auth.databaseName ?? ''}`);
          } else {
            if (deps) await deps.dropDb(diskProof.databaseName);
            else {
              await dispMod.dropVerifiedDisposableTestDatabase({
                host: checked.dbHost,
                port: checked.dbPort,
                bootstrapPassword,
                databaseName: diskProof.databaseName,
              });
            }
            droppedDb = true;
            try { fs.unlinkSync(dbProofFile); } catch { /* ignore */ }
          }
        } catch (e) {
          cleanupExitCode = 31;
          cleanupErrors.push(`db_cleanup:${String(e?.message ?? e)}`);
        }
      }
    }

    const cleanupOutcome = {
      ok: cleanupErrors.length === 0,
      exitCode: cleanupErrors.length === 0 ? 0 : cleanupExitCode || 31,
      action: dbCleanupAction,
      databaseName: bootstrapSteps.dbProofPhase === 'NOT_RESERVED' ? null : dbProof.databaseName,
      droppedDb,
      quarantined,
      proofRetained: fs.existsSync(dbProofFile),
      errors: cleanupErrors,
    };

    const hostBootstrapExecuted = Boolean(opts.hostExecutionOccurred && !checked.smokeOnly);
    const loadWorkloadExecuted = Boolean(suiteResult && (deps ? true : bootstrapSteps.workerStarted));
    const actualHostExecutionOccurred = Boolean(hostBootstrapExecuted && loadWorkloadExecuted);

    // Preserve BOTH primary workload stop reasons AND cleanup failure reasons (never discard one for the other!)
    const baseSuiteVerdict = suiteResult?.verdict
      ? suiteResult.verdict
      : reduceSuiteVerdict({
          profile: checked.profile,
          targetUsers: checked.ceiling,
          smokeOnly: checked.smokeOnly,
          hostExecutionOccurred: actualHostExecutionOccurred,
          abortedReason: primaryError ? primaryError.message : suiteResult?.abortedReason ?? null,
          cleanupOk: true,
          integrity: suiteResult?.integrity,
          rejectedDomainWrites: suiteResult?.rejectedDomainWrites ?? 0,
        });

    const primaryReasons = [
      ...new Set([
        ...(Array.isArray(baseSuiteVerdict.reasons) ? baseSuiteVerdict.reasons : []),
        ...(primaryError ? [`STOP_ABORTED:${primaryError.message}`] : []),
      ]),
    ];
    const cleanupReasons = cleanupOutcome.ok ? [] : ['STOP_CLEANUP_FAILED'];
    const mergedReasons = [...new Set([...primaryReasons, ...cleanupReasons])];
    const mergedShouldStop = mergedReasons.length > 0;
    const effHostExec = actualHostExecutionOccurred && baseSuiteVerdict.hostExecutionOccurred === true;
    const mergedStatus = mergedShouldStop
      ? 'STOPPED'
      : checked.smokeOnly
        ? 'SMOKE_ONLY_NOT_ACCEPTANCE'
        : effHostExec
          ? 'PASS'
          : 'OFFLINE_NON_HOST_PASS';
    const mergedStopEval = {
      shouldStop: mergedShouldStop,
      reasons: mergedReasons,
      verdictStatus: mergedStatus,
    };
    const effectiveVerdict = {
      schemaVersion: 'sl10-rc11-r1-verdict-v1',
      status: mergedStatus,
      shouldStop: mergedShouldStop,
      reasons: mergedReasons,
      primaryReasons,
      cleanupReasons,
      smokeOnly: checked.smokeOnly,
      hostExecutionOccurred: effHostExec,
      acceptanceEligible: effHostExec && !checked.smokeOnly && !mergedShouldStop,
      enduranceAccepted:
        effHostExec && !checked.smokeOnly && !mergedShouldStop && baseSuiteVerdict.enduranceAccepted === true,
      stopEvaluation: mergedStopEval,
    };

    const primaryOk = primaryError === null && primaryReasons.length === 0;
    const evidenceSummary = buildBoundedEvidenceSummary({
      suiteResult,
      workerLifecycle,
      cleanupOutcome,
      databaseName: bootstrapSteps.dbProofPhase === 'NOT_RESERVED' ? null : dbProof.databaseName,
    });

    return {
      runnerId: SL10_RC11_R1_RUNNER_ID,
      releaseId: RC11_RELEASE_PIN.releaseId,
      runId,
      profile: checked.profile,
      databaseName: bootstrapSteps.dbProofPhase === 'NOT_RESERVED' ? null : dbProof.databaseName,
      runNonce,
      hostBootstrapExecuted,
      loadWorkloadExecuted,
      hostExecutionOccurred: effectiveVerdict.hostExecutionOccurred === true,
      phaseSafetyChecks,
      bootstrapSteps,
      workerLifecycle,
      evidenceSummary,
      suiteResult: suiteResult
        ? {
            ...suiteResult,
            verdict: effectiveVerdict,
            stopEvaluation: mergedStopEval,
          }
        : {
            verdict: effectiveVerdict,
            stopEvaluation: mergedStopEval,
          },
      verdict: effectiveVerdict,
      stopEvaluation: mergedStopEval,
      primaryOutcome: {
        ok: primaryOk,
        exitCode: primaryOk ? 0 : 1,
        error: primaryError ? primaryError.message : null,
        primaryStopReasons: primaryReasons,
      },
      cleanupOutcome,
    };
  }
}

export async function runRc10SessionCoreSelfTest(repoRoot) {
  const res = assertRc10R1SessionConstraints({
    workspaceDir: repoRoot,
    profile: 'Ramp100',
    smokeOnly: true,
    enduranceSec: 2,
    runDir: path.join(repoRoot, 'data/private/kusuma-experience-overhaul-20261205/temp/selftest-rc11-r1'),
    databaseName: 'mas_v4_sl2_test_run_0000c9a1',
    syntheticEmailSuffix: '.synthetic.local',
  });
  assert.equal(res.isolation.checkedSurfaceCount, 8);
  assert.throws(() => assertRc10R1SessionConstraints({ workspaceDir: repoRoot, profile: 'Sustained500_90m' }), /OWNER WAIVED/);
  const unsafe = { m: 'POST', p: '/api/lcr/attempts/synthetic-answer/notices?credential=hidden', st: 500, code: 'ANSWER_CONTENT', count: 2 };
  const accepted = { m: 'POST', p: '/api/database/rpc/rpc_get_admin_monitoring_snapshot', st: 503, code: '57014', count: 8 };
  const throttle = { m: 'POST', p: '/api/database/rpc/rpc_get_proctor_room_snapshot', st: 429, code: 'RATE_LIMITED',
    admissionClass: 'PROCTOR_MONITORING', admissionReason: 'CONCURRENCY_SATURATED', retryAfterSeconds: 2, count: 3 };
  const unsafeThrottle = { ...throttle, admissionClass: 'ANSWER_CONTENT', admissionReason: 'credential=hidden', retryAfterSeconds: 'credential=hidden' };
  const evidence = buildBoundedEvidenceSummary({
    suiteResult: {
      scenarios: [{
        latencyMs: { p95: 10 }, failedLatencyMs: { p95: 100, count: 2 },
        details: { badRequests: [unsafe, accepted, throttle, unsafeThrottle, ...Array(6).fill(accepted)] },
      }],
    },
    cleanupOutcome: { action: 'DROP', droppedDb: true },
  });
  const [scenario] = evidence.scenarios;
  assert.equal(scenario.p95Ms, 10);
  assert.equal(scenario.failedLatencyMs.p95, 100);
  assert.equal(scenario.badRequests.length, 6);
  assert.deepEqual(scenario.badRequests[0], { m: 'POST', p: '/api/lcr/attempts/:attemptId/notices', st: 500, code: 'UNCLASSIFIED', count: 2 });
  assert.deepEqual(scenario.badRequests[1], accepted);
  assert.deepEqual(scenario.badRequests[2], throttle);
  assert.deepEqual(scenario.badRequests[3], { ...throttle, admissionClass: null, admissionReason: null, retryAfterSeconds: null });
  assert.doesNotMatch(JSON.stringify(evidence), /synthetic-answer|credential|ANSWER_CONTENT/);
  return {
    selfTest: 'PASS',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_PIN.releaseId,
    expectedManifestSteps: RC11_RELEASE_PIN.expectedManifestSteps,
    stagingLedger49Sql: RC11_RELEASE_PIN.stagingLedger49Sql,
  };
}

const _isDirectCliCore = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (_isDirectCliCore && process.argv.includes('--self-test')) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  runRc10SessionCoreSelfTest(defaultRoot)
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e); process.exit(1); });
}
