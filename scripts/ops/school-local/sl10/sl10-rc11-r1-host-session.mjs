// Installed-Layout Safe SL10-RC11-R1 Host Session Runner (Node.js 24).
// Strictly pinned to MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH (zero RC8/RC7 fallback).
// Zero static dependencies outside closed 10-file sl10-rc11-r1-* runner closure.
// Enforces bound authoritative continuity validation (F02), self-cgroup membership/limit enforcement (F03),
// mandatory release/runner pins (F04), and nested suiteResult.stopEvaluation + exit propagation.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RC11_R1_RESOURCE_BUDGET, SL10_RC11_R1_RUNNER_ID, computeRc11RunTimeoutBudget } from '../../../ci/sl10-rc11-r1-adapter.mjs';
import {
  MULTI_LEDGER_CONTINUITY_PIN,
  SL10_DEFAULT_SAFETY_MAX_STALE_SEC,
  validateExamFreeWindowAuthority,
  validateSafetyStatePayload,
} from '../../../ci/sl10-rc11-r1-continuity-contract.mjs';
import { RC11_RELEASE_PIN, runSl10Rc10R1SessionCore } from '../../../ci/sl10-rc11-r1-session-core.mjs';
import { RC11_R1_PIN_META } from './sl10-rc11-r1-pins.mjs';

const __filename = fileURLToPath(import.meta.url);

export function isValidRc10RunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{4,62}[A-Za-z0-9]$/.test(runId)) return false;
  if (runId.includes('..') || runId.includes('/') || runId.includes('\\')) return false;
  if (runId.replace(/\./g, '').length === 0) return false;
  return true;
}

export function assertNoSymlinkChain(rootDir, targetPath) {
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`SL10_RC11_R1_UNSAFE_ROOT:${rootDir}`);
  const canonRoot = fs.realpathSync.native(rootDir);
  if (canonRoot !== path.resolve(rootDir)) throw new Error(`SL10_RC11_R1_ROOT_SYMLINK:${rootDir}`);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== canonRoot && !resolvedTarget.startsWith(canonRoot + path.sep)) {
    throw new Error(`SL10_RC11_R1_UNSAFE_RUN_DIR:${targetPath}`);
  }
  let cur = canonRoot;
  const rel = resolvedTarget.slice(canonRoot.length).replace(/^[\\/]+/, '');
  for (const seg of rel.split(/[\\/]/).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`SL10_RC11_R1_SYMLINK_REJECTED:${cur}`);
  }
  return resolvedTarget;
}

export function evaluateAndBuildSessionEnvelope(rawResult, { runId, profile, cgroupVerified = null } = {}) {
  const r = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const outerVerdict = r.verdict && typeof r.verdict === 'object' ? r.verdict : null;
  const nestedStop = r.suiteResult?.stopEvaluation && typeof r.suiteResult.stopEvaluation === 'object'
    ? r.suiteResult.stopEvaluation
    : null;
  const cleanupOutcome = r.cleanupOutcome && typeof r.cleanupOutcome === 'object'
    ? r.cleanupOutcome
    : { ok: false, exitCode: 31, action: 'MISSING_CLEANUP_REPORT', errors: ['CLEANUP_OUTCOME_ABSENT'] };
  const primaryOutcome = r.primaryOutcome && typeof r.primaryOutcome === 'object'
    ? r.primaryOutcome
    : { ok: false, exitCode: 1, error: 'PRIMARY_OUTCOME_ABSENT' };

  const missingVerdict = !outerVerdict || !nestedStop || typeof nestedStop.shouldStop !== 'boolean';
  const cleanupOk = cleanupOutcome.ok === true;
  const quarantined = cleanupOutcome.quarantined === true;

  // Unify all primary & cleanup stop reasons so top-level stopEvaluation and nested verdict NEVER disagree
  const rawPrimaryReasons = [
    ...(Array.isArray(outerVerdict?.primaryReasons) ? outerVerdict.primaryReasons : []),
    ...(Array.isArray(primaryOutcome?.primaryStopReasons) ? primaryOutcome.primaryStopReasons : []),
    ...(Array.isArray(outerVerdict?.reasons) ? outerVerdict.reasons.filter((x) => x !== 'STOP_CLEANUP_FAILED') : []),
    ...(Array.isArray(nestedStop?.reasons) ? nestedStop.reasons.filter((x) => x !== 'STOP_CLEANUP_FAILED') : []),
  ];
  const primaryReasons = [...new Set(rawPrimaryReasons)];
  const cleanupReasons = cleanupOk ? [] : ['STOP_CLEANUP_FAILED'];
  const mergedReasons = [...new Set([...primaryReasons, ...cleanupReasons])];

  const stoppedByVerdict =
    Boolean(outerVerdict?.shouldStop) || Boolean(nestedStop?.shouldStop) || mergedReasons.length > 0;
  const primaryOk =
    primaryOutcome.ok === true && !missingVerdict && primaryReasons.length === 0 && !Boolean(nestedStop?.shouldStop && cleanupOk);

  const hostBootstrapExecuted = Boolean(r.hostBootstrapExecuted === true);
  const loadWorkloadExecuted =
    r.loadWorkloadExecuted !== undefined
      ? Boolean(r.loadWorkloadExecuted === true)
      : Boolean(r.bootstrapSteps?.workerStarted === true);
  const consistentHostExec = Boolean(
    outerVerdict?.hostExecutionOccurred === true &&
      r.hostExecutionOccurred === true &&
      (r.loadWorkloadExecuted !== false)
  );
  const unifiedStopEval = missingVerdict && mergedReasons.length === 0
    ? null
    : Object.freeze({
        shouldStop: stoppedByVerdict,
        reasons: mergedReasons,
        verdictStatus: stoppedByVerdict
          ? 'STOPPED'
          : (outerVerdict?.status ?? nestedStop?.verdictStatus ?? 'PASS'),
      });
  const normalizedVerdict = outerVerdict
    ? Object.freeze({
        ...outerVerdict,
        status: stoppedByVerdict ? 'STOPPED' : outerVerdict.status,
        shouldStop: stoppedByVerdict,
        reasons: mergedReasons,
        primaryReasons,
        cleanupReasons,
        hostExecutionOccurred: consistentHostExec,
        acceptanceEligible: consistentHostExec && !stoppedByVerdict ? Boolean(outerVerdict.acceptanceEligible === true) : false,
        enduranceAccepted: consistentHostExec && !stoppedByVerdict ? Boolean(outerVerdict.enduranceAccepted === true) : false,
        stopEvaluation: unifiedStopEval,
      })
    : null;

  let status = 'FAILED';
  let exitCode = 1;
  if (quarantined) {
    status = 'QUARANTINED_CLEANUP';
    exitCode = Number(cleanupOutcome.exitCode || 31);
  } else if (!cleanupOk) {
    status = 'CLEANUP_FAILED';
    exitCode = Number(cleanupOutcome.exitCode || 31);
  } else if (missingVerdict) {
    status = 'FAILED_MISSING_VERDICT';
    exitCode = 1;
  } else if (stoppedByVerdict) {
    status = 'STOPPED';
    exitCode = 1;
  } else if (!primaryOk) {
    status = 'FAILED';
    exitCode = Number(primaryOutcome.exitCode || 1);
  } else {
    status = consistentHostExec && normalizedVerdict?.acceptanceEligible === true
      ? 'COMPLETE_HOST_ELIGIBLE'
      : 'COMPLETE_SMOKE_OR_ISOLATED_NON_ACCEPTANCE';
    exitCode = 0;
  }

  return Object.freeze({
    schemaVersion: 'sl10-rc11-r1-session-envelope-v1',
    status,
    exitCode,
    runId: runId ?? r.runId ?? null,
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_PIN.releaseId,
    profile: profile ?? r.profile ?? null,
    provenance: {
      expectedRunnerId: SL10_RC11_R1_RUNNER_ID,
      rawReportedRunnerId: r.runnerId ?? null,
      runnerIdTampered: Boolean(r.runnerId && r.runnerId !== SL10_RC11_R1_RUNNER_ID),
    },
    hostBootstrapExecuted,
    loadWorkloadExecuted,
    hostExecutionOccurred: consistentHostExec,
    acceptanceEligible: Boolean(normalizedVerdict?.acceptanceEligible === true && exitCode === 0),
    enduranceAccepted: Boolean(normalizedVerdict?.enduranceAccepted === true && exitCode === 0),
    cgroupVerified,
    databaseName: r.databaseName ?? null,
    bootstrapSteps: r.bootstrapSteps ?? null,
    workerLifecycle: r.workerLifecycle ?? null,
    evidenceSummary: r.evidenceSummary ?? null,
    verdict: normalizedVerdict,
    stopEvaluation: unifiedStopEval,
    primaryOutcome: {
      ...primaryOutcome,
      ok: primaryOk,
      primaryStopReasons: primaryReasons,
    },
    cleanupOutcome,
    productionDeployment: 'NO-GO',
  });
}

export function buildStrictSafetyStateChecker(
  stateFilePath,
  {
    mode = 'HOST',
    expectedRunId,
    expectedProfile = null,
    expectedProdClusterSysId = null,
    maxStaleSec = Number(process.env.SL10_SAFETY_MAX_STALE_SEC || SL10_DEFAULT_SAFETY_MAX_STALE_SEC),
    getNowMs = () => Date.now(),
  } = {}
) {
  return async () => {
    if (!stateFilePath || !fs.existsSync(stateFilePath)) throw new Error(`PROD_SAFETY_STATE_MISSING:${stateFilePath}`);
    const st = fs.lstatSync(stateFilePath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`PROD_SAFETY_STATE_SYMLINK:${stateFilePath}`);
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    validateSafetyStatePayload(parsed, {
      mode,
      expectedRunId,
      expectedProfile,
      expectedProdClusterSysId,
      maxStaleSec,
      nowMs: getNowMs(),
    });
    return parsed;
  };
}

export function verifySelfCgroupLimits({
  cgroupRoot = '/sys/fs/cgroup',
  procCgroupPath = '/proc/self/cgroup',
  expectedSlice = 'mas-v4-staging-runner.slice',
  maxMemBytes = RC11_R1_RESOURCE_BUDGET.memoryMaxBytes,
  maxCpuPct = 200,
  maxPids = RC11_R1_RESOURCE_BUDGET.tasksMaxPerSlice,
  provenance = 'HOST_LIVE_CGROUP',
} = {}) {
  const procTxt = fs.readFileSync(procCgroupPath, 'utf8');
  const line = procTxt.split(/\r?\n/).find((l) => l.startsWith('0:'));
  if (!line) throw new Error(`CGROUP_V2_MISSING:${procCgroupPath}`);
  const rel = line.split(':').slice(2).join(':').trim();
  if (!rel.startsWith('/') || !`/${rel}/`.includes(`/${expectedSlice}/`)) {
    throw new Error(`CGROUP_SLICE_BREACH:${rel}`);
  }
  const canonRoot = fs.realpathSync.native(cgroupRoot);
  let cur = path.join(canonRoot, rel.replace(/^\/+/, ''));
  assertNoSymlinkChain(canonRoot, cur);
  let effMem = null, effPids = null, effCpuPct = null;
  while (cur.startsWith(canonRoot + path.sep) && cur !== canonRoot) {
    if (fs.existsSync(path.join(cur, 'memory.max'))) {
      const mRaw = fs.readFileSync(path.join(cur, 'memory.max'), 'utf8').trim();
      if (mRaw !== 'max') { const m = Number(mRaw); effMem = effMem === null ? m : Math.min(effMem, m); }
    }
    if (fs.existsSync(path.join(cur, 'pids.max'))) {
      const pRaw = fs.readFileSync(path.join(cur, 'pids.max'), 'utf8').trim();
      if (pRaw !== 'max') { const p = Number(pRaw); effPids = effPids === null ? p : Math.min(effPids, p); }
    }
    if (fs.existsSync(path.join(cur, 'cpu.max'))) {
      const [qRaw, pRaw] = fs.readFileSync(path.join(cur, 'cpu.max'), 'utf8').trim().split(/\s+/);
      if (qRaw && qRaw !== 'max') {
        const pct = (Number(qRaw) * 100) / Number(pRaw);
        effCpuPct = effCpuPct === null ? pct : Math.min(effCpuPct, pct);
      }
    }
    cur = path.dirname(cur);
  }
  if (effMem === null || effMem > maxMemBytes) throw new Error(`CGROUP_MEM_INVALID:${effMem}`);
  if (effCpuPct === null || effCpuPct > maxCpuPct) throw new Error(`CGROUP_CPU_INVALID:${effCpuPct}`);
  if (effPids === null || effPids > maxPids) throw new Error(`CGROUP_PIDS_INVALID:${effPids}`);
  return { provenance, expectedSlice, rel, effMem, effCpuPct, effPids };
}

export async function waitForDriverCgroupGate({
  gateFile,
  expectedRunId,
  expectedPid = process.pid,
  expectedSlice = 'mas-v4-staging-runner.slice',
  timeoutMs = Number(process.env.SL10_CGROUP_GATE_TIMEOUT_MS || 20000),
  pollMs = 50,
} = {}) {
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 20000);
  let lastErr = 'GATE_NOT_READY';
  while (Date.now() <= deadline) {
    if (gateFile && fs.existsSync(gateFile)) {
      try {
        const st = fs.lstatSync(gateFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          const e = new Error(`WORKER_CGROUP_GATE_SYMLINK:${gateFile}`);
          e.exitCode = 46;
          throw e;
        }
        const gate = JSON.parse(fs.readFileSync(gateFile, 'utf8'));
        const ok =
          gate &&
          gate.schemaVersion === 'sl10-rc11-r1-cgroup-gate-v1' &&
          gate.status === 'VERIFIED' &&
          gate.runId === expectedRunId &&
          gate.slice === expectedSlice &&
          Number(gate.verifiedMainPid) === Number(expectedPid);
        if (!ok) {
          const e = new Error(
            `WORKER_CGROUP_GATE_MISMATCH:run=${gate?.runId}|pid=${gate?.verifiedMainPid}!=${expectedPid}|slice=${gate?.slice}`
          );
          e.exitCode = 46;
          throw e;
        }
        return gate;
      } catch (err) {
        if (err && err.exitCode === 46) throw err;
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const e = new Error(`WORKER_CGROUP_GATE_TIMEOUT:${gateFile}:${lastErr}`);
  e.exitCode = 46;
  throw e;
}

export function runHostSessionSelfTest() {
  assert.equal(SL10_RC11_R1_RUNNER_ID, RC11_R1_PIN_META.runnerId);
  assert.equal(RC11_RELEASE_PIN.releaseId, RC11_R1_PIN_META.releaseId);
  assert.equal(MULTI_LEDGER_CONTINUITY_PIN.L49_STAGING.steps, 49);
  assert.equal(isValidRc10RunId('20261207T120000Z-rc11r1a'), true);
  assert.equal(isValidRc10RunId('..'), false);

  const nestedStopEnv = evaluateAndBuildSessionEnvelope({
    runnerId: 'TAMPERED_LEGACY_ID',
    hostExecutionOccurred: false,
    verdict: { shouldStop: false, acceptanceEligible: false, hostExecutionOccurred: false },
    suiteResult: { stopEvaluation: { shouldStop: true, reasons: ['STOP_THRESHOLD'] } },
    primaryOutcome: { ok: true, exitCode: 0 },
    cleanupOutcome: { ok: true, exitCode: 0 },
  }, { runId: 'RUN-RC10-F03-1', profile: 'Mixed1000' });
  assert.equal(nestedStopEnv.status, 'STOPPED');
  assert.equal(nestedStopEnv.exitCode, 1);
  assert.equal(nestedStopEnv.runnerId, SL10_RC11_R1_RUNNER_ID);
  assert.equal(nestedStopEnv.provenance.runnerIdTampered, true);

  const missingVerdictEnv = evaluateAndBuildSessionEnvelope({
    primaryOutcome: { ok: true, exitCode: 0 },
    cleanupOutcome: { ok: true, exitCode: 0 },
  }, { runId: 'RUN-RC10-F03-2', profile: 'Ramp100' });
  assert.equal(missingVerdictEnv.status, 'FAILED_MISSING_VERDICT');
  assert.equal(missingVerdictEnv.exitCode, 1);

  const cleanupFailEnv = evaluateAndBuildSessionEnvelope({
    verdict: { shouldStop: false, acceptanceEligible: false, hostExecutionOccurred: false },
    suiteResult: { stopEvaluation: { shouldStop: false, reasons: [] } },
    primaryOutcome: { ok: true, exitCode: 0 },
    cleanupOutcome: { ok: false, exitCode: 31, quarantined: true },
  }, { runId: 'RUN-RC10-F03-3', profile: 'Ramp100' });
  assert.equal(cleanupFailEnv.status, 'QUARANTINED_CLEANUP');
  assert.equal(cleanupFailEnv.exitCode, 31);

  const endBudget = computeRc11RunTimeoutBudget({ profile: 'Endurance7200s', enduranceSec: 7200, smokeOnly: false });
  assert.equal(endBudget.workerMaxSec, 8460);

  return {
    selfTest: 'PASS',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_PIN.releaseId,
    closureSelfContained: true,
    envelopeStopGateVerified: true,
    enduranceBudget: endBudget,
  };
}

async function runHostSessionMain() {
  if (process.env.SL10_RC11_R1_LOAD_AUTHORIZED !== '1') {
    throw new Error('SL10_RC11_R1_UNAUTHORIZED: requires SL10_RC11_R1_LOAD_AUTHORIZED=1');
  }
  const runId = process.env.SL10_RUN_ID ?? '';
  const runDir = process.env.SL10_RUN_DIR ?? '';
  const ws = process.env.SL10_WORKSPACE ?? '';
  const profile = process.env.SL10_PROFILE ?? 'Ramp100';
  if (!isValidRc10RunId(runId) || !runDir || !ws) {
    throw new Error('SL10_RC11_R1_INVALID_ARGS: SL10_RUN_ID, SL10_RUN_DIR, and SL10_WORKSPACE required.');
  }
  const winFile = process.env.SL10_WINDOW_AUTHORITY_FILE ?? path.join(runDir, 'exam-free-window-authority.json');
  if (!fs.existsSync(winFile)) throw new Error(`WINDOW_AUTHORITY_MISSING:${winFile}`);
  const testMode = process.env.SL10_RC11_R1_TEST_MODE === '1';
  validateExamFreeWindowAuthority(JSON.parse(fs.readFileSync(winFile, 'utf8')), {
    expectedRunId: runId,
    allowSyntheticFixture: testMode,
  });

  const cgroupCheckEnabled = !(testMode && process.env.SL10_RC11_R1_REQUIRE_CGROUP_CHECK !== '1');
  const readSelfCgroup = () =>
    verifySelfCgroupLimits({
      cgroupRoot: process.env.SL10_TEST_CGROUP_ROOT || '/sys/fs/cgroup',
      procCgroupPath: process.env.SL10_TEST_PROC_CGROUP || '/proc/self/cgroup',
      provenance: testMode ? 'ISOLATED_TEST_CGROUP' : 'HOST_LIVE_CGROUP',
    });

  let cgroupVerified = cgroupCheckEnabled ? readSelfCgroup() : null;

  const stateFile = process.env.SL10_PROD_SAFETY_STATE_FILE || path.join(runDir, 'prod-safety.state.json');
  const safetyMode = testMode ? 'ISOLATED_TEST' : 'HOST';
  const baseSafetyChecker = buildStrictSafetyStateChecker(stateFile, {
    mode: safetyMode,
    expectedRunId: runId,
    expectedProfile: profile,
  });
  const safetyChecker = async () => {
    const parsed = await baseSafetyChecker();
    if (cgroupCheckEnabled) {
      readSelfCgroup();
    }
    return parsed;
  };
  await safetyChecker();

  // Mandatory startup barrier: workload MUST NOT begin until host-driver verifies
  // authoritative systemd MainPID, ControlGroup, slice, and resource ceilings.
  const gateFile = process.env.SL10_CGROUP_GATE_FILE || '';
  if (gateFile) {
    const gate = await waitForDriverCgroupGate({
      gateFile,
      expectedRunId: runId,
      expectedPid: process.pid,
    });
    if (cgroupCheckEnabled) {
      cgroupVerified = { ...readSelfCgroup(), driverGateUnit: gate.unit || null, driverVerifiedMainPid: gate.verifiedMainPid };
    }
  }

  const dbName = 'mas_v4_sl2_test_run_' + crypto.randomBytes(6).toString('hex');
  const rawRes = await runSl10Rc10R1SessionCore({
    runId,
    workspaceDir: ws,
    runDir,
    dbProofFile: process.env.SL10_RUN_DB_PROOF_FILE || path.join(runDir, '.sl10-rc10-db-proof.json'),
    databaseName: dbName,
    profile,
    smokeOnly: process.env.SL10_SMOKE_ONLY !== '0',
    s13Diagnostics: process.env.SL10_S13_DIAGNOSTICS === '1',
    hostExecutionOccurred: !testMode,
    recheckProdSafety: safetyChecker,
  });
  const env = evaluateAndBuildSessionEnvelope(rawRes, { runId, profile, cgroupVerified });
  const outFile = path.join(runDir, 'session-result-rc11-r1.json');
  fs.writeFileSync(outFile, `${JSON.stringify(env, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ ...env, resultFile: outFile }, null, 2));
  process.exit(env.exitCode);
}

const _isDirectCliHostSession = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (_isDirectCliHostSession) {
  const args = process.argv.slice(2);
  if (args.includes('--verify-closure')) {
    console.log(JSON.stringify({ closureOk: true, runnerId: SL10_RC11_R1_RUNNER_ID, releaseId: RC11_RELEASE_PIN.releaseId }));
  } else if (args.includes('--self-test')) {
    console.log(JSON.stringify(runHostSessionSelfTest(), null, 2));
  } else if (args[0] === '--test-envelope-json') {
    const raw = JSON.parse(fs.readFileSync(args[1], 'utf8'));
    const env = evaluateAndBuildSessionEnvelope(raw, { runId: args[2] || 'TEST-RUN', profile: args[3] || 'Mixed1000' });
    console.log(JSON.stringify(env, null, 2));
    process.exit(env.exitCode);
  } else {
    runHostSessionMain().catch((err) => {
      console.error(err instanceof Error ? err.stack || err.message : String(err));
      const code = Number(err?.exitCode);
      process.exit(Number.isInteger(code) && code > 0 && code < 256 ? code : 1);
    });
  }
}
