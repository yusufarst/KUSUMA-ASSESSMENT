// Sanitized Authoritative Multi-Ledger Continuity, Window Authority, DB Proof & Typed Preflight Contract
// for KUSUMA ASSESSMENT SL10-RC11-R1 bound strictly to MAS-V4-SL9-RELEASE-2026-12-08-L49P-KUSUMA-RC11-RAMP427-ADMISSION-FIX (F02/F03/F04).
// Self-contained: zero runtime imports outside installed runner layout and node:* builtins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));

export const SL10_RC11_R1_RUNNER_ID = 'MAS-V4-SL10-RC11-R1-1000U-7200S';
export const RC11_RELEASE_ID_CONST = 'MAS-V4-SL9-RELEASE-2026-12-08-L49P-KUSUMA-RC11-RAMP427-ADMISSION-FIX';
export const RC10_RELEASE_SHA256_CONST = '7ca6de331ddb1e8b1015784f53a6bad3257a12b4911ab0129b2c14f2d1b818a7';
export const RC10_CANDIDATE_SHA256_CONST = 'b18c533af2f8e0736fcea991c70ceaedf5c292009554f1955ad905a92e6aae0e';
export const RC10_MANIFEST_SHA256_CONST = 'f998209f55f47368e4502c00fae1267224280e3f35de2737a2ca5dc8c618de50';
export const RC10_WEB_TREE_SHA256_CONST = '88e7ef6951bc9d266e4b159e70e789c0d11d719ed1d2f6913630fb6b1b09fadb';
export const RC10_WEB_ENTRY_BUNDLE_CONST = 'index-1GX15142.js';
export const RC10_WEB_SW_VERSION_CONST = 'rc11-46cdfbed7512cff5';
export const RC10_DIST_TREE_SHA256_CONST = '67537c1722bd80515ed36380151a370b6e600a438a666671fa7dd50890f75438';

export const MULTI_LEDGER_CONTINUITY_PIN = Object.freeze({
  L35_STAGING_LEGACY: Object.freeze({
    profile: 'L35_STAGING_LEGACY',
    steps: 35,
    sqlSha256: '6814316c37a78e9a0974817aa822b674e50be6f75525928271d155255b1cd0cc',
    psqlSha256: 'e00ed66ae71e507867216c495b59ae3ff84d85b19fa86034fb23988f8f4aab09',
    expectsMaintenanceFenceTable: false,
    supportedForRc10: false,
  }),
  L42_PROD: Object.freeze({
    profile: 'L42_PROD',
    steps: 42,
    sqlSha256: '6448ef5f66490730926bf6513318053a7722290ca48ef258f1ee230ef0da16ee',
    psqlSha256: 'a42b52c82d52b71a0ef0e06bca6663e133a21894dbbac925e1ca646867407832',
    expectsMaintenanceFenceTable: false,
    supportedForRc10: true,
  }),
  L42_STAGING: Object.freeze({
    profile: 'L42_STAGING',
    steps: 42,
    sqlSha256: '50de095acd98820b3f1644feebf591521eaff813a366202d0a5861dca78e8932',
    psqlSha256: 'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795',
    expectsMaintenanceFenceTable: false,
    supportedForRc10: true,
  }),
  L44_PROD: Object.freeze({
    profile: 'L44_PROD',
    steps: 44,
    sqlSha256: 'e75d3a482fe74458e2afd34650ec49ae889609fc96e83bfa79cfb773880a5bc1',
    psqlSha256: '2881168e37b353dd8d1798ec281611fc15b6199af443a9b94afd1ae880dc485a',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
  L44_STAGING: Object.freeze({
    profile: 'L44_STAGING',
    steps: 44,
    sqlSha256: '7d2963d418a7c603ae3a067da0a4d6298058ffd3a95522a4037cbeb12c56e426',
    psqlSha256: 'd457b5ed29b2a4a86f11602e8668feb2aacc6b95927119444796e5ebe0200a4b',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
  L48_PROD: Object.freeze({
    profile: 'L48_PROD',
    steps: 48,
    sqlSha256: '0912f9045275e41bf997d444ff7f972fa696e154fd86db223978d16a6f801e5a',
    psqlSha256: '297afea0eb9ed505d7028e0dea8feabb8ec0493a656a5ed7c7a1e873a04320d7',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
  L48_STAGING: Object.freeze({
    profile: 'L48_STAGING',
    steps: 48,
    sqlSha256: '87f0c57e06c9e3962b8512568015e6a2c4990aba1945cc377d9e6b581b517827',
    psqlSha256: 'ccd38b1cc8d4fd8ea215b3221e5f5039609402eb52bdaa2e27043eaccb2305aa',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
  L49_PROD: Object.freeze({
    profile: 'L49_PROD',
    steps: 49,
    sqlSha256: '13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8',
    psqlSha256: '13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
  L49_STAGING: Object.freeze({
    profile: 'L49_STAGING',
    steps: 49,
    sqlSha256: '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86',
    psqlSha256: '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86',
    expectsMaintenanceFenceTable: true,
    supportedForRc10: true,
  }),
});

export const CANONICAL_REQUIRED_COLUMNS_23 = Object.freeze([
  ['exam_attempts', 'id', 'uuid'],
  ['exam_attempts', 'mode', 'text'],
  ['exam_attempts', 'status', 'text'],
  ['exam_attempts', 'updated_at', 'timestamp with time zone'],
  ['exam_attempts', 'period_id', 'text'],
  ['exam_sessions', 'sesi_id', 'text'],
  ['exam_sessions', 'status', 'text'],
  ['exam_sessions', 'archived_at', 'timestamp with time zone'],
  ['exam_sessions', 'tanggal', 'date'],
  ['exam_sessions', 'jam_mulai', 'time without time zone'],
  ['exam_sessions', 'jam_selesai', 'time without time zone'],
  ['exam_sessions', 'durasi_menit', 'integer'],
  ['exam_sessions', 'period_id', 'text'],
  ['violation_states', 'attempt_id', 'uuid'],
  ['violation_states', 'last_heartbeat_at', 'timestamp with time zone'],
  ['school_settings', 'key', 'text'],
  ['school_settings', 'value', 'text'],
  ['exam_periods', 'period_id', 'text'],
  ['exam_periods', 'status', 'text'],
  ['exam_periods', 'is_current', 'boolean'],
  ['operational_action_audit', 'id', 'uuid'],
  ['operational_action_audit', 'action_name', 'text'],
  ['operational_action_audit', 'continuity_state_at_exec', 'text'],
]);

export const CANONICAL_FENCE_COLUMNS_4 = Object.freeze([
  ['exam_maintenance_fence', 'singleton', 'boolean'],
  ['exam_maintenance_fence', 'fence_id', 'uuid'],
  ['exam_maintenance_fence', 'actor_user_id', 'uuid'],
  ['exam_maintenance_fence', 'actor_session_id', 'uuid'],
]);

export const RC11_R1_CONTINUITY_SAFETY_BOUNDARY = Object.freeze({
  runnerId: SL10_RC11_R1_RUNNER_ID,
  releaseId: RC11_RELEASE_ID_CONST,
  snapshotMode: 'REPEATABLE_READ_READ_ONLY_SINGLE_TX',
  unsupportedLedgersFailClosedAs: 'UNKNOWN',
  syntheticInactivePathsAllowed: false,
  periodicWatchdogIsAtomicExclusion: false,
  l42ProtectedNoRetrofit: true,
  explanation:
    'Transaksi tunggal REPEATABLE READ READ ONLY menjamin konsistensi lintas-tabel (L42/L44/L48; menolak L35). Tidak ada jalur sintetis VERIFIED_INACTIVE_L42; setiap observasi keselamatan wajib terikat ke query DB otoritatif segar, identitas klaster, digest ledger, profil, dan runId. Watchdog periodik bukan eksklusi atomik.',
});

export function assertRc11SafetyBoundary() {
  return RC11_R1_CONTINUITY_SAFETY_BOUNDARY;
}

export function parseStrictIsoUtcTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    return null;
  }
  return Date.parse(trimmed);
}

const VALID_SAFETY_PROVENANCES = new Set([
  'HOST_PROD_DB_READONLY_QUERY',
  'ISOLATED_TEST_PG_QUERY',
]);

// Closes F02: rejects ANY synthetic or unbound safety state; binds prod DB, sysid, ledger+digest, all counts, runId, profile, provenance, and fresh observation timestamp.
export const SL10_DEFAULT_SAFETY_MAX_STALE_SEC = 180;

export function computeRc11RunTimeoutBudget({
  profile = 'Ramp100',
  enduranceSec = 180,
  smokeOnly = false,
  setupReserveSec = null,
  drainReserveSec = null,
  safetyMarginSec = null,
} = {}) {
  const effectiveEnduranceSec =
    profile === 'Endurance7200s' && !smokeOnly && (!Number.isFinite(Number(enduranceSec)) || Number(enduranceSec) <= 0)
      ? 7200
      : Math.max(1, Math.floor(Number(enduranceSec) || 1));
  const isSmokeWindow = Boolean(smokeOnly) && effectiveEnduranceSec < 60;
  const effSetup =
    setupReserveSec !== null && Number.isFinite(Number(setupReserveSec))
      ? Math.max(0, Math.floor(Number(setupReserveSec)))
      : isSmokeWindow
        ? 60
        : 300;
  const effDrain =
    drainReserveSec !== null && Number.isFinite(Number(drainReserveSec))
      ? Math.max(0, Math.floor(Number(drainReserveSec)))
      : isSmokeWindow
        ? 60
        : 600;
  const effMargin =
    safetyMarginSec !== null && Number.isFinite(Number(safetyMarginSec))
      ? Math.max(0, Math.floor(Number(safetyMarginSec)))
      : isSmokeWindow
        ? 60
        : 360;
  const workerMaxSec = effectiveEnduranceSec + effSetup + effDrain + effMargin;
  const driverHeadroomSec = isSmokeWindow ? 60 : 120;
  const sshHeadroomSec = isSmokeWindow ? 120 : 180;
  const driverMaxSec = workerMaxSec + driverHeadroomSec;
  const psSshTimeoutSec = driverMaxSec + sshHeadroomSec;
  const psSshTimeoutMs = psSshTimeoutSec * 1000;
  const safetyMaxStaleSec = Math.max(
    60,
    Math.floor(Number(process.env.SL10_SAFETY_MAX_STALE_SEC || SL10_DEFAULT_SAFETY_MAX_STALE_SEC) || SL10_DEFAULT_SAFETY_MAX_STALE_SEC)
  );
  return Object.freeze({
    profile,
    workloadSec: effectiveEnduranceSec,
    smokeOnly: Boolean(smokeOnly),
    setupReserveSec: effSetup,
    drainReserveSec: effDrain,
    safetyMarginSec: effMargin,
    workerMaxSec,
    driverMaxSec,
    psSshTimeoutSec,
    psSshTimeoutMs,
    safetyMaxStaleSec,
  });
}

export function validateSafetyStatePayload(
  rawObj,
  {
    mode = 'HOST',
    expectedRunId,
    expectedProfile = null,
    expectedProdDb = 'mas_v4_prod',
    expectedProdClusterSysId = null,
    maxStaleSec = Number(process.env.SL10_SAFETY_MAX_STALE_SEC || SL10_DEFAULT_SAFETY_MAX_STALE_SEC),
    nowMs = Date.now(),
    maxServerSkewSec = 300,
    expectedPhase = null,
  } = {}
) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('SAFETY_STATE_MALFORMED: objek JSON state keselamatan tidak valid.');
  }
  if (rawObj.schemaVersion !== 'sl10-rc11-r1-safety-state-v1') {
    throw new Error(`SAFETY_STATE_SCHEMA_MISMATCH: actual=${String(rawObj.schemaVersion ?? '')}`);
  }
  if (rawObj.runnerId !== SL10_RC11_R1_RUNNER_ID) {
    throw new Error(`SAFETY_STATE_RUNNER_MISMATCH: actual=${String(rawObj.runnerId ?? '')}`);
  }
  if (rawObj.releaseId !== RC11_RELEASE_ID_CONST) {
    throw new Error(`SAFETY_STATE_RELEASE_MISMATCH: actual=${String(rawObj.releaseId ?? '')}`);
  }
  if (!expectedRunId || rawObj.runId !== expectedRunId) {
    throw new Error(`SAFETY_STATE_RUN_MISMATCH: expected=${expectedRunId ?? ''}, actual=${String(rawObj.runId ?? '')}`);
  }
  if (expectedProfile && rawObj.profile !== expectedProfile) {
    throw new Error(`SAFETY_STATE_PROFILE_MISMATCH: expected=${expectedProfile}, actual=${String(rawObj.profile ?? '')}`);
  }
  if (typeof rawObj.profile !== 'string' || rawObj.profile.trim().length < 3 || rawObj.profile === 'Sustained500_90m') {
    throw new Error(`SAFETY_STATE_INVALID_PROFILE: ${String(rawObj.profile ?? '')}`);
  }
  if (expectedPhase && rawObj.observationPhase !== expectedPhase) {
    throw new Error(`SAFETY_STATE_PHASE_MISMATCH: expected=${expectedPhase}, actual=${String(rawObj.observationPhase ?? '')}`);
  }

  // Provenance & query execution gate (rejects clock-only / preflight-carried / synthetic fallback in HOST mode)
  const prov = String(rawObj.observationProvenance ?? '');
  if (!VALID_SAFETY_PROVENANCES.has(prov)) {
    throw new Error(`SAFETY_STATE_UNTRUSTED_PROVENANCE: ${prov || 'EMPTY'}`);
  }
  if (mode === 'HOST' && prov !== 'HOST_PROD_DB_READONLY_QUERY') {
    throw new Error(`SAFETY_STATE_TEST_PROVENANCE_REJECTED_FOR_HOST: ${prov}`);
  }
  if (rawObj.synthesized === true || rawObj.querySucceeded !== true) {
    throw new Error(`SAFETY_STATE_UNPROVEN_OR_SYNTHETIC_QUERY: synthesized=${String(rawObj.synthesized)}, querySucceeded=${String(rawObj.querySucceeded)}`);
  }

  // Prod DB, cluster sysid, ledger profile & digest binding
  if (!rawObj.prodDbName || rawObj.prodDbName !== expectedProdDb) {
    throw new Error(`SAFETY_STATE_DB_MISMATCH: expected=${expectedProdDb}, actual=${String(rawObj.prodDbName ?? '')}`);
  }
  if (!/^\d{10,25}$/.test(String(rawObj.prodClusterSystemId ?? ''))) {
    throw new Error(`SAFETY_STATE_SYSID_INVALID: ${String(rawObj.prodClusterSystemId ?? '')}`);
  }
  if (expectedProdClusterSysId && String(rawObj.prodClusterSystemId) !== String(expectedProdClusterSysId)) {
    throw new Error(`SAFETY_STATE_SYSID_MISMATCH: expected=${expectedProdClusterSysId}, actual=${rawObj.prodClusterSystemId}`);
  }
  const ledProf = String(rawObj.ledgerProfile ?? '');
  const pinnedLedger = MULTI_LEDGER_CONTINUITY_PIN[ledProf];
  if (!pinnedLedger || !pinnedLedger.supportedForRc10 || !ledProf.endsWith('_PROD')) {
    throw new Error(`SAFETY_STATE_UNSUPPORTED_LEDGER_PROFILE: ${ledProf || 'EMPTY'}`);
  }
  if (rawObj.ledgerSteps !== pinnedLedger.steps) {
    throw new Error(`SAFETY_STATE_LEDGER_STEPS_MISMATCH: expected=${pinnedLedger.steps}, actual=${String(rawObj.ledgerSteps ?? '')}`);
  }
  if (String(rawObj.ledgerSha256 ?? '').toLowerCase() !== pinnedLedger.sqlSha256) {
    throw new Error(`SAFETY_STATE_LEDGER_DIGEST_MISMATCH: expected=${pinnedLedger.sqlSha256}, actual=${String(rawObj.ledgerSha256 ?? '')}`);
  }

  // Observation timestamp & server timestamp binding
  const obsIso = rawObj.observedAtUtc ?? rawObj.checkedAtUtc;
  const obsMs = parseStrictIsoUtcTimestamp(obsIso);
  if (obsMs === null) {
    throw new Error(`SAFETY_STATE_MALFORMED_TIMESTAMP: observedAtUtc=${String(obsIso ?? '')}`);
  }
  const ageSec = (nowMs - obsMs) / 1000;
  if (!Number.isFinite(ageSec) || ageSec < -5 || ageSec > maxStaleSec) {
    throw new Error(`SAFETY_STATE_STALE_OR_FUTURE: ageSec=${Math.round(ageSec)}, maxStaleSec=${maxStaleSec}`);
  }
  const srvMs = parseStrictIsoUtcTimestamp(rawObj.serverNow);
  if (srvMs === null) {
    throw new Error(`SAFETY_STATE_MISSING_OR_INVALID_SERVER_NOW: ${String(rawObj.serverNow ?? '')}`);
  }
  const skewSec = Math.abs(obsMs - srvMs) / 1000;
  if (skewSec > maxServerSkewSec) {
    throw new Error(`SAFETY_STATE_SERVER_SKEW: skewSec=${Math.round(skewSec)} > ${maxServerSkewSec}`);
  }

  // All-period structured continuity counts binding
  const c = rawObj.allPeriodCounts;
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    throw new Error('SAFETY_STATE_MISSING_ALL_PERIOD_COUNTS');
  }
  const reqIntKeys = [
    'allInProgress',
    'officialInProgress',
    'staleGt20mInProgress',
    'staleGt3hInProgress',
    'openActiveSessions',
    'contradictoryHeartbeats',
    'malformedActiveSessions',
    'legacyMaintenanceGuard',
    'maintenanceAdvisoryLocks',
  ];
  for (const k of reqIntKeys) {
    if (!Number.isInteger(c[k]) || c[k] < 0) {
      throw new Error(`SAFETY_STATE_INVALID_COUNT:${k}=${String(c[k] ?? '')}`);
    }
  }
  if (pinnedLedger.expectsMaintenanceFenceTable) {
    if (!Number.isInteger(c.fenceRows) || c.fenceRows < 0) {
      throw new Error(`SAFETY_STATE_MISSING_FENCE_ROWS: ${String(c.fenceRows ?? '')}`);
    }
  }

  // Contradiction check between counts and claimed INACTIVE status
  const activeOrBlockingCount =
    c.allInProgress +
    c.officialInProgress +
    c.openActiveSessions +
    c.contradictoryHeartbeats +
    c.malformedActiveSessions +
    c.legacyMaintenanceGuard +
    c.maintenanceAdvisoryLocks +
    (pinnedLedger.expectsMaintenanceFenceTable ? c.fenceRows : 0);

  if (rawObj.periodicWatchdogIsAtomicExclusion !== false) {
    throw new Error('SAFETY_STATE_CONTRADICTORY_BOUNDARY: periodicWatchdogIsAtomicExclusion harus false.');
  }
  if (rawObj.continuityState !== 'INACTIVE' || rawObj.disruptiveOpsBlocked !== false) {
    throw new Error(
      `PROD_CONTINUITY_ABORT: state=${String(rawObj.continuityState ?? 'UNKNOWN')}, reason=${String(rawObj.reasonCode ?? 'UNKNOWN')}`
    );
  }
  if (activeOrBlockingCount > 0) {
    throw new Error(`SAFETY_STATE_CONTRADICTION: continuityState=INACTIVE tetapi activeOrBlockingCount=${activeOrBlockingCount}`);
  }
  const expectedReason = `VERIFIED_INACTIVE_L${pinnedLedger.steps}`;
  if (rawObj.reasonCode !== expectedReason) {
    throw new Error(`SAFETY_STATE_REASON_MISMATCH: expected=${expectedReason}, actual=${String(rawObj.reasonCode ?? '')}`);
  }

  return {
    valid: true,
    ageSec: Number(ageSec.toFixed(2)),
    reasonCode: rawObj.reasonCode,
    observationProvenance: prov,
    ledgerProfile: ledProf,
    prodClusterSystemId: String(rawObj.prodClusterSystemId),
  };
}

export function validateExamFreeWindowAuthority(
  raw,
  {
    expectedRunId,
    expectedReleaseSha256 = RC10_RELEASE_SHA256_CONST,
    expectedCandidateSha256 = RC10_CANDIDATE_SHA256_CONST,
    nowMs = Date.now(),
    allowSyntheticFixture = false,
    maxWindowHours = 4,
  } = {}
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('WINDOW_AUTHORITY_INVALID: otorisasi jendela wajib objek JSON terstruktur (bukan "YES").');
  }
  if (raw.schemaVersion !== 'sl10-rc11-r1-window-authority-v1') {
    throw new Error(`WINDOW_AUTHORITY_SCHEMA_INVALID: schemaVersion=${String(raw.schemaVersion ?? '')}`);
  }
  const kind = String(raw.authorityKind ?? '');
  if (kind !== 'OPERATOR_WINDOW_AUTHORIZATION' && !(allowSyntheticFixture && kind === 'SYNTHETIC_ISOLATED_TEST_WINDOW')) {
    throw new Error(`WINDOW_AUTHORITY_KIND_REJECTED: authorityKind=${kind}`);
  }
  if (!expectedRunId || raw.runId !== expectedRunId) {
    throw new Error(`WINDOW_AUTHORITY_RUN_MISMATCH: expected=${expectedRunId ?? ''}, actual=${String(raw.runId ?? '')}`);
  }
  if (expectedReleaseSha256 && raw.releaseSha256 !== expectedReleaseSha256) {
    throw new Error(`WINDOW_AUTHORITY_RELEASE_HASH_MISMATCH: actual=${String(raw.releaseSha256 ?? '')}`);
  }
  if (expectedCandidateSha256 && raw.candidateSha256 !== expectedCandidateSha256) {
    throw new Error(`WINDOW_AUTHORITY_CANDIDATE_HASH_MISMATCH: actual=${String(raw.candidateSha256 ?? '')}`);
  }
  const coord = typeof raw.coordinatorName === 'string' ? raw.coordinatorName.trim() : '';
  if (coord.length < 3 || coord.length > 120) {
    throw new Error('WINDOW_AUTHORITY_COORDINATOR_MISSING: coordinatorName minimal 3 karakter.');
  }
  const issuedMs = parseStrictIsoUtcTimestamp(raw.issuedAtUtc);
  const startMs = parseStrictIsoUtcTimestamp(raw.windowStartUtc);
  const endMs = parseStrictIsoUtcTimestamp(raw.windowEndUtc);
  if (issuedMs === null || startMs === null || endMs === null) {
    throw new Error('WINDOW_AUTHORITY_MALFORMED_TIMESTAMPS');
  }
  if (endMs <= startMs) {
    throw new Error('WINDOW_AUTHORITY_INVALID_RANGE: windowEndUtc harus sesudah windowStartUtc.');
  }
  if (endMs - startMs > maxWindowHours * 3600 * 1000) {
    throw new Error(`WINDOW_AUTHORITY_DURATION_TOO_LONG: > ${maxWindowHours} jam`);
  }
  if (nowMs < startMs || nowMs > endMs) {
    throw new Error('WINDOW_AUTHORITY_EXPIRED_OR_NOT_YET_ACTIVE');
  }
  if (raw.acknowledgesNonAtomicExclusion !== true) {
    throw new Error('WINDOW_AUTHORITY_MISSING_BOUNDARY_ACK: acknowledgesNonAtomicExclusion wajib true.');
  }
  return {
    valid: true,
    authorityKind: kind,
    runId: raw.runId,
    coordinatorName: coord,
    windowStartUtc: raw.windowStartUtc,
    windowEndUtc: raw.windowEndUtc,
    expiresInSec: Math.max(0, Math.floor((endMs - nowMs) / 1000)),
  };
}

export const PREFLIGHT_LIST_KEYS = new Set(['ENV_FILE', 'PREREQUISITE_MISSING']);
export const PREFLIGHT_REQUIRED_MANDATORY_KEYS = Object.freeze([
  'PREFLIGHT_SCHEMA_VERSION',
  'RUNNER_ID',
  'RELEASE_ID',
  'RELEASE_TAR_SHA256',
  'RELEASE_MANIFEST_PIN_SHA256',
  'CANDIDATE_ARCHIVE_SHA256',
  'DIST_TREE_SHA256',
  'FRONTEND_WEB_TREE_SHA256',
  'FRONTEND_ENTRY_BUNDLE',
  'FRONTEND_SW_VERSION',
  'EXPECTED_STAGING_LEDGER',
  'PREFLIGHT_OBSERVED_AT_UTC',
  'EXECUTION_CONTEXT',
  'OBSERVATION_PROVENANCE',
  'DIAGNOSTIC_COMPLETED',
  'PROBE_HASH_INTEGRITY',
  'PROBE_EXECUTION_SUCCESS',
  'TELEMETRY_COMPLETENESS_VALIDITY',
  'STAGING_CLUSTER_IDENTITY',
  'CLUSTER_ISOLATION_STATUS',
  'STAGING_PG_CEILINGS',
  'PROD_DB_IDENTITY',
  'PROD_CONTINUITY_STATE',
  'PROD_CONTINUITY_DETAIL',
  'SLICE_LIMITS_STATUS',
  'NODE_RUNTIME_STATUS',
  'CGROUP_MEMBERSHIP_STATUS',
  'STAGING_CONFIG_READINESS',
  'PROVISION_RECEIPT_STATUS',
  'RUNNER_CLOSURE_STATUS',
  'PROVISIONING_ELIGIBLE',
  'PROVISIONING_COMPLETED',
]);

export function parseStrictPreflightText(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const scalars = {};
  const lists = { ENV_FILE: [], PREREQUISITE_MISSING: [] };
  const duplicateScalarKeys = [];
  const malformedLines = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('===')) continue;
    const idx = trimmed.indexOf('|');
    if (idx <= 0) {
      malformedLines.push(trimmed);
      continue;
    }
    const key = trimmed.slice(0, idx);
    const val = trimmed.slice(idx + 1);
    if (PREFLIGHT_LIST_KEYS.has(key)) {
      lists[key].push(val);
    } else if (Object.hasOwn(scalars, key)) {
      duplicateScalarKeys.push(key);
    } else {
      scalars[key] = val;
    }
  }

  return {
    scalars,
    lists,
    duplicateScalarKeys,
    malformedLines,
  };
}

// Closes F04: strictly mandatory release/manifest/backend/frontend/SW/runner/ledger/telemetry/provenance/receipt/closure validation (ZERO optional checks).
export function evaluateTypedPreflightReadiness(
  parsedOrText,
  {
    mode = 'HOST',
    expectedRunnerId = SL10_RC11_R1_RUNNER_ID,
    expectedReleaseId = RC11_RELEASE_ID_CONST,
    expectedReleaseTarSha256 = RC10_RELEASE_SHA256_CONST,
    expectedReleaseManifestSha256 = RC10_MANIFEST_SHA256_CONST,
    expectedCandidateSha256 = RC10_CANDIDATE_SHA256_CONST,
    expectedDistTreeSha256 = RC10_DIST_TREE_SHA256_CONST,
    expectedWebTreeSha256 = RC10_WEB_TREE_SHA256_CONST,
    expectedWebEntryBundle = RC10_WEB_ENTRY_BUNDLE_CONST,
    expectedWebSwVersion = RC10_WEB_SW_VERSION_CONST,
    maxAgeSec = 180,
    nowMs = Date.now(),
  } = {}
) {
  const parsed = typeof parsedOrText === 'string' ? parseStrictPreflightText(parsedOrText) : parsedOrText;
  const s = parsed?.scalars ?? {};
  const blockingReasons = [];
  const provisioningBlockers = [];
  const hex64Re = /^[a-f0-9]{64}$/;

  if (!parsed || typeof s !== 'object') {
    blockingReasons.push('MALFORMED_PREFLIGHT_PAYLOAD');
  }
  if ((parsed?.duplicateScalarKeys?.length ?? 0) > 0) {
    blockingReasons.push(`DUPLICATE_SCALAR_KEYS:${parsed.duplicateScalarKeys.join(',')}`);
  }
  for (const reqKey of PREFLIGHT_REQUIRED_MANDATORY_KEYS) {
    if (!Object.hasOwn(s, reqKey) || String(s[reqKey]).trim().length === 0) {
      blockingReasons.push(`MISSING_REQUIRED_FIELD:${reqKey}`);
    }
  }

  // Strict schema & identity bindings (NEVER conditional/optional!)
  if (s.PREFLIGHT_SCHEMA_VERSION !== 'sl10-rc11-r1-v1') {
    blockingReasons.push(`INVALID_SCHEMA_VERSION:${String(s.PREFLIGHT_SCHEMA_VERSION ?? '')}`);
  }
  if (s.RUNNER_ID !== expectedRunnerId) {
    blockingReasons.push(`RUNNER_ID_MISMATCH:${String(s.RUNNER_ID ?? '')}`);
  }
  if (s.RELEASE_ID !== expectedReleaseId) {
    blockingReasons.push(`RELEASE_ID_MISMATCH:${String(s.RELEASE_ID ?? '')}`);
  }
  if (!hex64Re.test(String(s.RELEASE_TAR_SHA256 ?? '')) || s.RELEASE_TAR_SHA256 !== expectedReleaseTarSha256) {
    blockingReasons.push('RELEASE_TAR_SHA256_MISMATCH');
  }
  if (!hex64Re.test(String(s.RELEASE_MANIFEST_PIN_SHA256 ?? '')) || s.RELEASE_MANIFEST_PIN_SHA256 !== expectedReleaseManifestSha256) {
    blockingReasons.push('MANIFEST_PIN_MISMATCH');
  }
  if (!hex64Re.test(String(s.CANDIDATE_ARCHIVE_SHA256 ?? '')) || s.CANDIDATE_ARCHIVE_SHA256 !== expectedCandidateSha256) {
    blockingReasons.push('CANDIDATE_ARCHIVE_SHA256_MISMATCH');
  }
  if (!hex64Re.test(String(s.DIST_TREE_SHA256 ?? '')) || s.DIST_TREE_SHA256 !== expectedDistTreeSha256) {
    blockingReasons.push('DIST_TREE_SHA256_MISMATCH');
  }
  if (!hex64Re.test(String(s.FRONTEND_WEB_TREE_SHA256 ?? '')) || s.FRONTEND_WEB_TREE_SHA256 !== expectedWebTreeSha256) {
    blockingReasons.push('FRONTEND_WEB_TREE_SHA256_MISMATCH');
  }
  if (s.FRONTEND_ENTRY_BUNDLE !== expectedWebEntryBundle) {
    blockingReasons.push(`FRONTEND_ENTRY_BUNDLE_MISMATCH:${String(s.FRONTEND_ENTRY_BUNDLE ?? '')}`);
  }
  if (s.FRONTEND_SW_VERSION !== expectedWebSwVersion) {
    blockingReasons.push(`FRONTEND_SW_VERSION_MISMATCH:${String(s.FRONTEND_SW_VERSION ?? '')}`);
  }
  if (s.EXPECTED_STAGING_LEDGER !== `49|${MULTI_LEDGER_CONTINUITY_PIN.L49_STAGING.sqlSha256}`) {
    blockingReasons.push(`STAGING_LEDGER_PIN_MISMATCH:${String(s.EXPECTED_STAGING_LEDGER ?? '')}`);
  }

  // Fresh observation timestamp
  const obsMs = parseStrictIsoUtcTimestamp(s.PREFLIGHT_OBSERVED_AT_UTC);
  if (obsMs === null) {
    blockingReasons.push('OBSERVATION_TIMESTAMP_INVALID');
  } else {
    const ageSec = (nowMs - obsMs) / 1000;
    if (ageSec < -5 || ageSec > maxAgeSec) {
      blockingReasons.push(`STALE_OBSERVATION:${Math.round(ageSec)}s`);
    }
  }

  // Provenance & execution context
  const execCtx = String(s.EXECUTION_CONTEXT ?? '');
  const obsProv = String(s.OBSERVATION_PROVENANCE ?? '');
  if (execCtx !== 'LIVE_HOST' && execCtx !== 'ISOLATED_TEST_SANDBOX') {
    blockingReasons.push(`INVALID_EXECUTION_CONTEXT:${execCtx}`);
  }
  if (mode === 'HOST') {
    if (execCtx !== 'LIVE_HOST') blockingReasons.push(`NON_HOST_CONTEXT_REJECTED_FOR_HOST_MODE:${execCtx}`);
    if (obsProv !== 'HOST_LIVE_OBSERVATION') blockingReasons.push(`MOCK_OR_INVALID_PROVENANCE_FOR_HOST:${obsProv}`);
  } else if (obsProv !== 'HOST_LIVE_OBSERVATION' && obsProv !== 'ISOLATED_TEST_HARNESS') {
    blockingReasons.push(`INVALID_TEST_PROVENANCE:${obsProv}`);
  }

  // Underlying telemetry checks (reject prefix-only READY/PASS labels without complete payload details!)
  const probeHashOk =
    s.PROBE_HASH_INTEGRITY === 'PASS|c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c';
  const probeExecOk = s.PROBE_EXECUTION_SUCCESS === 'YES|EXIT_0';
  const telemCompleteOk = /^YES\|VALID_COMPLETE\|sysid=\d{10,25}\|port=55432\|pid=\d+\|pgver=16\.\d+$/.test(
    String(s.TELEMETRY_COMPLETENESS_VALIDITY ?? '')
  );
  const stgIdOk = /^VERIFIED\|sysid=\d{10,25}:16\/mas_v4_staging:55432$/.test(String(s.STAGING_CLUSTER_IDENTITY ?? ''));
  const pgCeilOk = s.STAGING_PG_CEILINGS === 'max_connections=40|shared_buffers=256MB';
  if (s.DIAGNOSTIC_COMPLETED !== 'YES' || !probeHashOk || !probeExecOk || !telemCompleteOk || !stgIdOk || !pgCeilOk) {
    blockingReasons.push('PROBE_OR_TELEMETRY_NOT_AFFIRMATIVELY_VERIFIED');
  }
  if (s.CLUSTER_ISOLATION_STATUS !== 'VERIFIED_VIA_PROBE') {
    blockingReasons.push(`CLUSTER_ISOLATION_NOT_VERIFIED:${String(s.CLUSTER_ISOLATION_STATUS ?? '')}`);
  }

  // Production continuity underlying proof
  const prodIdStr = String(s.PROD_DB_IDENTITY ?? '');
  const prodDetailStr = String(s.PROD_CONTINUITY_DETAIL ?? '');
  const prodMatchedRe = new RegExp(
    `^MATCHED_L42_PROD\\|mas_v4_prod:5432:ver=16\\.\\d+:cols=23/23:digest=${MULTI_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}$`
  );
  const prodDetailRe = /^sysid=\d{10,25}\|all_p=0\|off_p=0\|open_s=0\|hb_c=0\|mal_s=0\|leg_g=0\|adv_l=0$/;
  if (s.PROD_CONTINUITY_STATE !== 'INACTIVE' || !prodMatchedRe.test(prodIdStr) || !prodDetailRe.test(prodDetailStr)) {
    blockingReasons.push(`PROD_CONTINUITY_UNVERIFIED_OR_NOT_INACTIVE:${String(s.PROD_CONTINUITY_STATE ?? '')}`);
  }

  // Exact slice & runtime limits
  const expectedRunnerSlice = 'active=active|MemoryMax=1610612736|CPUQuotaPerSecUSec=2s|TasksMax=256';
  const expectedPgSlice = 'active=active|MemoryMax=1610612736|CPUQuotaPerSecUSec=2s|TasksMax=256';
  const sliceOk =
    s.SLICE_LIMITS_STATUS === 'VERIFIED|1610612736:2s:256' &&
    s['SLICE_mas-v4-staging-runner.slice'] === expectedRunnerSlice &&
    s['SLICE_mas-v4-staging-pg16.slice'] === expectedPgSlice;
  if (!sliceOk) {
    blockingReasons.push(`SLICE_LIMITS_NOT_VERIFIED:${String(s.SLICE_LIMITS_STATUS ?? '')}`);
  }
  if (!/^READY\|[^|]+\|v24\.\d+\.\d+$/.test(String(s.NODE_RUNTIME_STATUS ?? ''))) {
    blockingReasons.push(`NODE24_NOT_READY:${String(s.NODE_RUNTIME_STATUS ?? '')}`);
  }

  const cgStatus = String(s.CGROUP_MEMBERSHIP_STATUS ?? '');
  const cgLiveHostOk = /^VERIFIED_LIVE_HOST\|pid=\d+\|slice=mas-v4-staging-pg16\.slice$/.test(cgStatus);
  const cgTestMockOk = /^VERIFIED_TEST_MOCK_CGROUP\|slice=mas-v4-staging-pg16\.slice$/.test(cgStatus);
  if (mode === 'HOST') {
    if (!cgLiveHostOk) {
      blockingReasons.push(`CGROUP_NOT_AFFIRMATIVELY_VERIFIED_LIVE_HOST:${cgStatus || 'EMPTY'}`);
    }
  } else if (!cgLiveHostOk && !cgTestMockOk) {
    blockingReasons.push(`CGROUP_NOT_VERIFIED_IN_TEST_MODE:${cgStatus || 'EMPTY'}`);
  }

  const cfgReady = String(s.STAGING_CONFIG_READINESS ?? '');
  const cfgAllowsProvision = cfgReady === 'READY|VALID_SPLIT_ENV' || cfgReady === 'PROVISIONING_REQUIRED|ENV_ABSENT';
  if (!cfgAllowsProvision) {
    blockingReasons.push(`STAGING_CONFIG_BLOCKING:${cfgReady || 'EMPTY'}`);
  }

  // Receipt & 10-file dependency closure checks (only complete when provisioned, must never be partial/forged!)
  const recStr = String(s.PROVISION_RECEIPT_STATUS ?? '');
  const clsStr = String(s.RUNNER_CLOSURE_STATUS ?? '');
  const receiptExpectedRe = new RegExp(
    `^VALID_COMPLETE\\|runner=${SL10_RC11_R1_RUNNER_ID}\\|release=${RC11_RELEASE_ID_CONST}\\|manifest=${RC10_MANIFEST_SHA256_CONST}$`
  );
  const closureExpected = 'VERIFIED_IMMUTABLE_CLOSURE|files=10|pins=1';
  const receiptComplete = receiptExpectedRe.test(recStr);
  const closureVerified = clsStr === closureExpected;
  const isNonAbsentReceiptFailure =
    !receiptComplete &&
    recStr !== 'NOT_PROVISIONED' &&
    recStr !== '' &&
    /^(UNINSPECTABLE|TAMPERED|INVALID|FAILED_)/.test(recStr);
  const isNonAbsentClosureFailure =
    !closureVerified &&
    clsStr !== 'NOT_PROVISIONED' &&
    clsStr !== '' &&
    /^(UNINSPECTABLE|TAMPERED|INVALID|FAILED_)/.test(clsStr);

  if (isNonAbsentReceiptFailure) {
    blockingReasons.push(`PROVISION_RECEIPT_BLOCKING:${recStr}`);
  }
  if (isNonAbsentClosureFailure) {
    blockingReasons.push(`RUNNER_CLOSURE_BLOCKING:${clsStr}`);
  }
  if (s.PROVISIONING_COMPLETED === 'YES' && (!receiptComplete || !closureVerified || cfgReady !== 'READY|VALID_SPLIT_ENV')) {
    blockingReasons.push('CONTRADICTORY_PROVISIONING_COMPLETED_WITHOUT_RECEIPT_AND_CLOSURE');
  }
  if (!receiptComplete) provisioningBlockers.push(`RECEIPT:${recStr || 'MISSING'}`);
  if (!closureVerified) provisioningBlockers.push(`CLOSURE:${clsStr || 'MISSING'}`);
  if (cfgReady !== 'READY|VALID_SPLIT_ENV') provisioningBlockers.push(`ENV:${cfgReady}`);

  const preflightCompleted =
    s.DIAGNOSTIC_COMPLETED === 'YES' &&
    (parsed?.duplicateScalarKeys?.length ?? 0) === 0 &&
    !blockingReasons.some((r) => r.startsWith('MISSING_REQUIRED_FIELD:') || r.startsWith('INVALID_SCHEMA_VERSION:'));
  const coreEligible = blockingReasons.length === 0;
  const hostProvisionEligible = mode === 'HOST' && coreEligible && execCtx === 'LIVE_HOST' && cgLiveHostOk;
  const testSandboxEligible = mode === 'ISOLATED_TEST' && coreEligible;
  const provisioningEligible = mode === 'HOST' ? hostProvisionEligible : testSandboxEligible;
  const provisioningCompleted = s.PROVISIONING_COMPLETED === 'YES' && receiptComplete && closureVerified && cfgReady === 'READY|VALID_SPLIT_ENV';
  const stagingReady = coreEligible && provisioningEligible && provisioningCompleted;
  const stressEligible = stagingReady;

  return {
    schemaVersion: 'sl10-rc11-r1-typed-readiness-v1',
    mode,
    executionContext: execCtx || 'UNKNOWN',
    observationProvenance: obsProv || 'UNKNOWN',
    releaseId: expectedReleaseId,
    runnerId: expectedRunnerId,
    preflightCompleted,
    affirmativeCoreReady: coreEligible,
    provisioningEligible,
    hostProvisionEligible,
    testSandboxEligible,
    provisioningCompleted,
    stagingReady,
    stressEligible,
    hostStressEligible: mode === 'HOST' ? stagingReady : false,
    runnerClosureVerified: closureVerified,
    receiptVerified: receiptComplete,
    cgroupMembershipLiveHost: cgLiveHostOk,
    blockingReasons,
    provisioningBlockers,
    productionDeployment: 'NO-GO',
    stressAuthorized: false,
  };
}

// Closes F17 / T34: never drop on name/marker alone; require PHASE=CREATED + OID + sysid + optional comment tag + credentials.
export function evaluateDbCleanupAuthorization(
  proofObj,
  { liveClusterSysId, liveDbOid, liveDbComment = null, hasDropCredential } = {}
) {
  const permanentNames = new Set(['postgres', 'template0', 'template1', 'mas_v4_prod', 'mas_v4_sl2_dev', 'mas_v4_sl2_test']);
  if (!proofObj || typeof proofObj !== 'object' || Array.isArray(proofObj)) {
    return { allowDrop: false, action: 'REFUSE', quarantined: false, code: 'INVALID_DB_PROOF_OBJECT', exitCode: 31 };
  }
  const dbName = String(proofObj.databaseName ?? '');
  if (permanentNames.has(dbName.toLowerCase()) || !/^mas_v4_sl2_test_run_[a-f0-9]{8,16}$/.test(dbName)) {
    return { allowDrop: false, action: 'REFUSE', quarantined: false, code: 'REFUSED_PERMANENT_OR_INVALID_DB_NAME', databaseName: dbName, exitCode: 31 };
  }
  if (proofObj.phase !== 'CREATED') {
    return {
      allowDrop: false,
      action: 'QUARANTINE',
      quarantined: true,
      code: 'QUARANTINED_UNPROVEN_CREATE',
      databaseName: dbName,
      phase: String(proofObj.phase ?? 'UNKNOWN'),
      exitCode: 31,
    };
  }
  if (!proofObj.verifiedClusterSysId || !proofObj.pgDatabaseOid || !/^\d{10,25}$/.test(String(proofObj.verifiedClusterSysId)) || !/^\d+$/.test(String(proofObj.pgDatabaseOid))) {
    return {
      allowDrop: false,
      action: 'QUARANTINE',
      quarantined: true,
      code: 'QUARANTINED_INCOMPLETE_CATALOG_PROOF',
      databaseName: dbName,
      exitCode: 31,
    };
  }
  if (String(liveClusterSysId ?? '') !== String(proofObj.verifiedClusterSysId)) {
    return {
      allowDrop: false,
      action: 'REFUSE',
      quarantined: true,
      code: 'REFUSED_CLUSTER_SYSID_MISMATCH',
      databaseName: dbName,
      exitCode: 31,
    };
  }
  if (String(liveDbOid ?? '') !== String(proofObj.pgDatabaseOid)) {
    return {
      allowDrop: false,
      action: 'REFUSE',
      quarantined: true,
      code: 'REFUSED_DB_OID_MISMATCH',
      databaseName: dbName,
      exitCode: 31,
    };
  }
  if (proofObj.dbCommentTag && liveDbComment !== null && String(liveDbComment) !== String(proofObj.dbCommentTag)) {
    return {
      allowDrop: false,
      action: 'REFUSE',
      quarantined: true,
      code: 'REFUSED_DB_COMMENT_TAG_MISMATCH',
      databaseName: dbName,
      exitCode: 31,
    };
  }
  if (!hasDropCredential) {
    return {
      allowDrop: false,
      action: 'FAIL_MISSING_CREDENTIAL',
      quarantined: false,
      code: 'CLEANUP_CREDENTIAL_MISSING',
      databaseName: dbName,
      exitCode: 31,
    };
  }
  return {
    allowDrop: true,
    action: 'DROP_OWNED_DB',
    quarantined: false,
    code: 'AUTHORIZED_DROP',
    databaseName: dbName,
    pgDatabaseOid: String(proofObj.pgDatabaseOid),
    verifiedClusterSysId: String(proofObj.verifiedClusterSysId),
    exitCode: 0,
  };
}

export function classifyPgContinuityError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/statement timeout/i.test(msg)) return { reasonCode: 'STATEMENT_TIMEOUT', message: msg };
  if (/lock timeout/i.test(msg)) return { reasonCode: 'LOCK_TIMEOUT', message: msg };
  if (/row-level security|insufficient_visibility/i.test(msg)) return { reasonCode: 'INSUFFICIENT_VISIBILITY', message: msg };
  if (/permission denied|must be owner/i.test(msg)) return { reasonCode: 'INSUFFICIENT_PRIVILEGES', message: msg };
  if (/does not exist|undefined_table|undefined_function/i.test(msg)) return { reasonCode: 'MISSING_REQUIRED_OBJECT', message: msg };
  return { reasonCode: 'QUERY_ERROR', message: msg };
}

export function decideMultiLedgerContinuityOutcome(schemaRow, activityRow) {
  const mkUnknown = (reasonCode, opts = {}) => ({
    continuityState: 'UNKNOWN',
    disruptiveOpsBlocked: true,
    reasonCode,
    contractStatus: opts.contractStatus ?? String(schemaRow?.contract_status ?? 'UNKNOWN'),
    ledgerProfile: opts.ledgerProfile ?? String(schemaRow?.ledger_profile ?? 'UNSUPPORTED'),
    ledgerSteps: schemaRow?.steps !== undefined && schemaRow?.steps !== null ? Number(schemaRow.steps) : null,
    serverNow: activityRow?.server_now ?? null,
  });

  if (!schemaRow) return mkUnknown('MISSING_SCHEMA_ROW', { contractStatus: 'UNSUPPORTED_SCHEMA', ledgerProfile: 'UNSUPPORTED' });
  const contractStatus = String(schemaRow.contract_status ?? '');
  const ledgerProfile = String(schemaRow.ledger_profile ?? '');
  if (contractStatus === 'UNSUPPORTED_LEDGER_35' || ledgerProfile === 'L35_STAGING_LEGACY') {
    return mkUnknown('UNSUPPORTED_LEDGER_35');
  }
  if (!['OK_LEDGER_42', 'OK_LEDGER_44', 'OK_LEDGER_48', 'OK_LEDGER_49'].includes(contractStatus)) {
    return mkUnknown(contractStatus || 'UNSUPPORTED_SCHEMA');
  }
  if (!activityRow || typeof activityRow !== 'object') return mkUnknown('MISSING_CONTINUITY_ROW');

  const reqInts = [
    'all_in_progress',
    'official_in_progress',
    'stale_gt_20m_in_progress',
    'stale_gt_3h_in_progress',
    'open_active_sessions',
    'contradictory_heartbeats',
    'malformed_active_sessions',
    'legacy_maintenance_guard',
    'maintenance_advisory_locks',
  ];
  for (const k of reqInts) {
    const v = activityRow[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return mkUnknown('MALFORMED_ACTIVITY_ROW');
  }
  if (parseStrictIsoUtcTimestamp(String(activityRow.server_now ?? '')) === null) {
    return mkUnknown('MALFORMED_ACTIVITY_ROW');
  }
  const hasFenceContract = contractStatus === 'OK_LEDGER_44' || contractStatus === 'OK_LEDGER_48' || contractStatus === 'OK_LEDGER_49';
  let fenceRows = 0;
  if (hasFenceContract) {
    if (typeof activityRow.fence_rows !== 'number' || !Number.isInteger(activityRow.fence_rows) || activityRow.fence_rows < 0) {
      return mkUnknown('MALFORMED_ACTIVITY_ROW');
    }
    fenceRows = activityRow.fence_rows;
  } else if (activityRow.fence_rows !== null && activityRow.fence_rows !== undefined) {
    return mkUnknown('MALFORMED_ACTIVITY_ROW');
  }

  if (
    activityRow.official_in_progress > activityRow.all_in_progress ||
    activityRow.stale_gt_20m_in_progress > activityRow.all_in_progress ||
    activityRow.stale_gt_3h_in_progress > activityRow.stale_gt_20m_in_progress
  ) {
    return mkUnknown('INCONSISTENT_ACTIVITY_METRICS');
  }

  if (activityRow.all_in_progress > 0 || activityRow.open_active_sessions > 0) {
    return {
      continuityState: 'ACTIVE',
      disruptiveOpsBlocked: true,
      reasonCode: activityRow.all_in_progress > 0 ? 'ACTIVE_ATTEMPTS_PRESENT' : 'OPEN_OFFICIAL_SESSIONS_PRESENT',
      contractStatus,
      ledgerProfile,
      ledgerSteps: Number(schemaRow.steps),
      serverNow: activityRow.server_now,
    };
  }
  if (activityRow.contradictory_heartbeats > 0) return mkUnknown('CONTRADICTORY_HEARTBEAT_SIGNAL');
  if (activityRow.malformed_active_sessions > 0) return mkUnknown('CONTRADICTORY_SESSION_SCHEDULE');
  if (activityRow.legacy_maintenance_guard > 0) return mkUnknown('LEGACY_MAINTENANCE_GUARD_ACTIVE');
  if (activityRow.maintenance_advisory_locks > 0) return mkUnknown('MAINTENANCE_ADVISORY_LOCK_ACTIVE');
  if (hasFenceContract && fenceRows > 0) return mkUnknown('EXAM_MAINTENANCE_FENCE_ACTIVE');

  const okReason = contractStatus === 'OK_LEDGER_42'
    ? 'VERIFIED_INACTIVE_L42'
    : contractStatus === 'OK_LEDGER_44'
      ? 'VERIFIED_INACTIVE_L44'
      : 'VERIFIED_INACTIVE_L48';
  return {
    continuityState: 'INACTIVE',
    disruptiveOpsBlocked: false,
    reasonCode: okReason,
    contractStatus,
    ledgerProfile,
    ledgerSteps: Number(schemaRow.steps),
    serverNow: activityRow.server_now,
  };
}

export function verifyRc10BashLibParity(libPath = path.join(__dir, 'sl10-rc11-r1-continuity-lib.sh')) {
  const txt = fs.readFileSync(libPath, 'utf8');
  assert.equal(txt.includes('\r'), false, 'Bash continuity lib must be LF-only.');
  const nonCommentLines = txt.split('\n').filter((line) => !line.trimStart().startsWith('#'));
  assert.equal(nonCommentLines.some((line) => /\bmktemp\b/.test(line)), false, 'Bash continuity lib must NOT invoke mktemp.');
  assert.equal(txt.includes('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;'), true);
  assert.equal(txt.includes('SET LOCAL row_security = off;'), true);
  for (const profile of Object.values(MULTI_LEDGER_CONTINUITY_PIN)) {
    assert.equal(txt.includes(profile.sqlSha256), true, `Missing ledger digest pin for ${profile.profile}`);
  }
  for (const [tbl, col, typ] of CANONICAL_REQUIRED_COLUMNS_23) {
    assert.equal(txt.includes(`('${tbl}', '${col}', '${typ}')`), true, `Missing core col ${tbl}.${col}`);
  }
  for (const [, col, typ] of CANONICAL_FENCE_COLUMNS_4) {
    assert.equal(txt.includes(`('${col}', '${typ}')`), true, `Missing fence col ${col}`);
  }
  return {
    libExists: true,
    lfOnly: true,
    zeroMktemp: true,
    pinnedDigestsVerified: Object.keys(MULTI_LEDGER_CONTINUITY_PIN).length,
    coreColumns: CANONICAL_REQUIRED_COLUMNS_23.length,
    fenceColumns: CANONICAL_FENCE_COLUMNS_4.length,
  };
}

export function runRc10ContinuityContractSelfTest() {
  assert.equal(Object.keys(MULTI_LEDGER_CONTINUITY_PIN).length, 9);
  assert.equal(MULTI_LEDGER_CONTINUITY_PIN.L35_STAGING_LEGACY.supportedForRc10, false);
  const nowMs = Date.parse('2026-12-07T11:00:00Z');

  // F02: valid bound safety state passes; synthetic/clock-only/wrong-digest/ACTIVE/UNKNOWN fail
  const baseSafe = {
    schemaVersion: 'sl10-rc11-r1-safety-state-v1',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_ID_CONST,
    runId: 'RUN-RC10-01',
    profile: 'Ramp100',
    observationPhase: 'PRE_WORKER_LAUNCH',
    observationProvenance: 'HOST_PROD_DB_READONLY_QUERY',
    querySucceeded: true,
    synthesized: false,
    prodDbName: 'mas_v4_prod',
    prodClusterSystemId: '7300000000000000000',
    ledgerProfile: 'L42_PROD',
    ledgerSteps: 42,
    ledgerSha256: MULTI_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256,
    observedAtUtc: '2026-12-07T10:59:50Z',
    serverNow: '2026-12-07T10:59:49Z',
    continuityState: 'INACTIVE',
    reasonCode: 'VERIFIED_INACTIVE_L42',
    disruptiveOpsBlocked: false,
    periodicWatchdogIsAtomicExclusion: false,
    allPeriodCounts: {
      allInProgress: 0,
      officialInProgress: 0,
      staleGt20mInProgress: 0,
      staleGt3hInProgress: 0,
      openActiveSessions: 0,
      contradictoryHeartbeats: 0,
      malformedActiveSessions: 0,
      legacyMaintenanceGuard: 0,
      maintenanceAdvisoryLocks: 0,
      fenceRows: null,
    },
  };
  assert.equal(validateSafetyStatePayload(baseSafe, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', expectedProfile: 'Ramp100', nowMs }).valid, true);
  assert.throws(() => validateSafetyStatePayload({ ...baseSafe, synthesized: true }, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', nowMs }));
  assert.throws(() => validateSafetyStatePayload({ ...baseSafe, observationProvenance: 'SYNTHETIC_LOCAL_CLOCK' }, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', nowMs }));
  assert.throws(() => validateSafetyStatePayload({ ...baseSafe, observationProvenance: 'ISOLATED_TEST_PG_QUERY' }, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', nowMs }));
  assert.throws(() => validateSafetyStatePayload({ ...baseSafe, continuityState: 'UNKNOWN', reasonCode: 'STATEMENT_TIMEOUT', disruptiveOpsBlocked: true }, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', nowMs }));
  assert.throws(() => validateSafetyStatePayload({ ...baseSafe, allPeriodCounts: { ...baseSafe.allPeriodCounts, allInProgress: 1 } }, { mode: 'HOST', expectedRunId: 'RUN-RC10-01', nowMs }));

  const validWin = {
    schemaVersion: 'sl10-rc11-r1-window-authority-v1',
    authorityKind: 'OPERATOR_WINDOW_AUTHORIZATION',
    runId: 'RUN-RC10-01',
    releaseSha256: RC10_RELEASE_SHA256_CONST,
    candidateSha256: RC10_CANDIDATE_SHA256_CONST,
    coordinatorName: 'Koordinator Pengawas Ujian',
    issuedAtUtc: '2026-12-07T10:30:00Z',
    windowStartUtc: '2026-12-07T10:45:00Z',
    windowEndUtc: '2026-12-07T12:45:00Z',
    acknowledgesNonAtomicExclusion: true,
  };
  assert.equal(validateExamFreeWindowAuthority(validWin, { expectedRunId: 'RUN-RC10-01', nowMs }).valid, true);
  assert.throws(() => validateExamFreeWindowAuthority('YES', { expectedRunId: 'RUN-RC10-01', nowMs }));

  const validPref = [
    'PREFLIGHT_SCHEMA_VERSION|sl10-rc11-r1-v1',
    `RUNNER_ID|${SL10_RC11_R1_RUNNER_ID}`,
    `RELEASE_ID|${RC11_RELEASE_ID_CONST}`,
    `RELEASE_TAR_SHA256|${RC10_RELEASE_SHA256_CONST}`,
    `RELEASE_MANIFEST_PIN_SHA256|${RC10_MANIFEST_SHA256_CONST}`,
    `CANDIDATE_ARCHIVE_SHA256|${RC10_CANDIDATE_SHA256_CONST}`,
    `DIST_TREE_SHA256|${RC10_DIST_TREE_SHA256_CONST}`,
    `FRONTEND_WEB_TREE_SHA256|${RC10_WEB_TREE_SHA256_CONST}`,
    `FRONTEND_ENTRY_BUNDLE|${RC10_WEB_ENTRY_BUNDLE_CONST}`,
    `FRONTEND_SW_VERSION|${RC10_WEB_SW_VERSION_CONST}`,
    `EXPECTED_STAGING_LEDGER|49|${MULTI_LEDGER_CONTINUITY_PIN.L49_STAGING.sqlSha256}`,
    'PREFLIGHT_OBSERVED_AT_UTC|2026-12-07T10:59:30Z',
    'EXECUTION_CONTEXT|LIVE_HOST',
    'OBSERVATION_PROVENANCE|HOST_LIVE_OBSERVATION',
    'DIAGNOSTIC_COMPLETED|YES',
    'PROBE_HASH_INTEGRITY|PASS|c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c',
    'PROBE_EXECUTION_SUCCESS|YES|EXIT_0',
    'TELEMETRY_COMPLETENESS_VALIDITY|YES|VALID_COMPLETE|sysid=7300001000000000001|port=55432|pid=3001|pgver=16.16',
    'STAGING_CLUSTER_IDENTITY|VERIFIED|sysid=7300001000000000001:16/mas_v4_staging:55432',
    'CLUSTER_ISOLATION_STATUS|VERIFIED_VIA_PROBE',
    'STAGING_PG_CEILINGS|max_connections=40|shared_buffers=256MB',
    `PROD_DB_IDENTITY|MATCHED_L42_PROD|mas_v4_prod:5432:ver=16.16:cols=23/23:digest=${MULTI_LEDGER_CONTINUITY_PIN.L42_PROD.sqlSha256}`,
    'PROD_CONTINUITY_STATE|INACTIVE',
    'PROD_CONTINUITY_DETAIL|sysid=7300000000000000000|all_p=0|off_p=0|open_s=0|hb_c=0|mal_s=0|leg_g=0|adv_l=0',
    'SLICE_mas-v4-staging-runner.slice|active=active|MemoryMax=1610612736|CPUQuotaPerSecUSec=2s|TasksMax=256',
    'SLICE_mas-v4-staging-pg16.slice|active=active|MemoryMax=1610612736|CPUQuotaPerSecUSec=2s|TasksMax=256',
    'SLICE_LIMITS_STATUS|VERIFIED|1610612736:2s:256',
    'NODE_RUNTIME_STATUS|READY|/opt/mas-v4-staging/runtime/node/bin/node|v24.18.0',
    'CGROUP_MEMBERSHIP_STATUS|VERIFIED_LIVE_HOST|pid=3001|slice=mas-v4-staging-pg16.slice',
    'STAGING_CONFIG_READINESS|READY|VALID_SPLIT_ENV',
    `PROVISION_RECEIPT_STATUS|VALID_COMPLETE|runner=${SL10_RC11_R1_RUNNER_ID}|release=${RC11_RELEASE_ID_CONST}|manifest=${RC10_MANIFEST_SHA256_CONST}`,
    'RUNNER_CLOSURE_STATUS|VERIFIED_IMMUTABLE_CLOSURE|files=10|pins=1',
    'PROVISIONING_ELIGIBLE|YES',
    'PROVISIONING_COMPLETED|YES',
  ].join('\n');
  const hEval = evaluateTypedPreflightReadiness(validPref, { mode: 'HOST', nowMs });
  assert.equal(hEval.hostProvisionEligible, true);
  assert.equal(hEval.stagingReady, true);
  assert.equal(hEval.stressEligible, true);
  assert.equal(hEval.stressAuthorized, false);

  // F04: missing RELEASE_ID or RELEASE_MANIFEST_PIN_SHA256 or old RC8 id MUST fail!
  const missingRel = validPref.replace(`RELEASE_ID|${RC11_RELEASE_ID_CONST}\n`, '');
  assert.equal(evaluateTypedPreflightReadiness(missingRel, { mode: 'HOST', nowMs }).hostProvisionEligible, false);
  const rc8Rel = validPref.replace(RC11_RELEASE_ID_CONST, 'MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC8');
  assert.equal(evaluateTypedPreflightReadiness(rc8Rel, { mode: 'HOST', nowMs }).hostProvisionEligible, false);

  const endBudget = computeRc11RunTimeoutBudget({ profile: 'Endurance7200s', enduranceSec: 7200, smokeOnly: false });
  assert.equal(endBudget.workerMaxSec, 8460);
  assert.equal(endBudget.driverMaxSec, 8580);
  assert.equal(endBudget.psSshTimeoutSec, 8760);
  assert.equal(endBudget.psSshTimeoutMs, 8760000);
  assert.equal(endBudget.safetyMaxStaleSec, 180);

  const bashParity = verifyRc10BashLibParity();
  return {
    selfTest: 'PASS',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_ID_CONST,
    bashParity,
    enduranceBudget: endBudget,
    boundary: RC11_R1_CONTINUITY_SAFETY_BOUNDARY,
  };
}

const _isDirectCliContract = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (_isDirectCliContract) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    console.log(JSON.stringify(runRc10ContinuityContractSelfTest(), null, 2));
  } else if (args[0] === '--validate-window') {
    const file = args[1];
    const expectedRunId = args[2];
    const allowSynthetic = args.includes('--allow-synthetic');
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const res = validateExamFreeWindowAuthority(obj, { expectedRunId, allowSyntheticFixture: allowSynthetic });
    console.log(JSON.stringify(res));
  } else if (args[0] === '--validate-safety-state') {
    const file = args[1];
    const expectedRunId = args[2];
    const mode = args[3] || 'HOST';
    const maxStaleSec = Number(args[4] || process.env.SL10_SAFETY_MAX_STALE_SEC || SL10_DEFAULT_SAFETY_MAX_STALE_SEC);
    const expectedProfile = args[5] || null;
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const res = validateSafetyStatePayload(obj, { mode, expectedRunId, maxStaleSec, expectedProfile });
    console.log(JSON.stringify(res));
  } else if (args[0] === '--compute-timeout-budget') {
    const profile = args[1] || 'Ramp100';
    const enduranceSec = Number(args[2] || 180);
    const smokeOnly = args[3] === '1' || args[3] === 'true';
    console.log(JSON.stringify(computeRc11RunTimeoutBudget({ profile, enduranceSec, smokeOnly })));
  } else if (args[0] === '--evaluate-preflight') {
    const mode = args[1] || 'HOST';
    const raw = fs.readFileSync(0, 'utf8');
    const res = evaluateTypedPreflightReadiness(raw, { mode });
    console.log(JSON.stringify(res));
    const ok = mode === 'HOST' ? res.hostProvisionEligible : res.testSandboxEligible;
    process.exit(ok ? 0 : 42);
  } else if (args[0] === '--evaluate-db-cleanup') {
    const proof = JSON.parse(fs.readFileSync(args[1], 'utf8'));
    const liveClusterSysId = args[2] || '';
    const liveDbOid = args[3] || '';
    const hasDropCredential = args[4] === '1' || args[4] === 'true';
    const liveDbComment = args.length >= 6 ? String(args[5]) : null;
    const res = evaluateDbCleanupAuthorization(proof, { liveClusterSysId, liveDbOid, liveDbComment, hasDropCredential });
    console.log(JSON.stringify(res));
    process.exit(res.exitCode);
  }
}
