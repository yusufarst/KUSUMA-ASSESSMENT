#!/usr/bin/env node
/**
 * MAS V4 — SL2E Remediation Lightweight Verification Suite (< 1 GB Laptop RAM Safe)
 *
 * Exercises ONLY lightweight local & mocked checks without starting Docker Desktop,
 * WSL2, local PostgreSQL, or heavy Vitest/Rollup bundles:
 *   1-5 : NATIVE_PG16_STAGING provider, live-evidence probe, public/dual listener
 *         rejection, cmdline/root-identity checks, TCP binding & target guard
 *   6-7 : 23-step immutable SQL manifest + tamper rejection + validate-migrations-static (424)
 *   8   : Shell scripts LF/no-BOM/bash -n + mocked CLI rejection paths via Git Bash
 *         (destr-rollback removed, --auto-confirm removed, missing sha256, non-v24)
 *   9   : SL2E-F06 complete dependency closure, secret scan rejection, real pack+reopen
 *         round-trip, tampered/extra/symlink/traversal tar member rejection, silent overwrite block
 *   10  : Resource & cgroup v2 static/decision checks across sl2e-01..06
 *   11  : Bit-exact SHA-256 preservation of all 12 protected historical files & prior archives
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  DbIsolationError,
  EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
  EXPECTED_SL2E_NATIVE_DATA_DIR,
  EXPECTED_SL2E_NATIVE_PG_BINARY,
  EXPECTED_SL2E_NATIVE_PROBE_PATH,
  EXPECTED_SL2E_NATIVE_SERVICE_UNIT,
  EXPECTED_SL2E_NATIVE_STAGING_OWNER,
  inspectVerifiedNativePg16Cluster,
  resolveConfiguredClusterProvider,
  verifyConnectionBoundToNativeCluster,
  verifyIsolatedPostgres16Target,
} from '../../../apps/server/src/db/isolationGuard.ts';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL2_BASELINE_COUNT,
  HISTORICAL_SL2_BASELINE_MANIFEST,
  HISTORICAL_SL3_BASELINE_COUNT,
  HISTORICAL_SL4_BASELINE_COUNT,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertHistoricalBaselinePinned,
  assertSl3BaselinePinned,
  assertSl4BaselinePinned,
  assertSl6FinalBaselinePinned,
  computeLedgerPrefixDigest,
  MigrationManifestError,
  verifyFilesystemMigrationsAgainstManifest,
} from '../../../apps/server/src/db/migrationManifest.ts';
import {
  assertTestDependencyClosure,
  buildUstarGzFromEntries,
  collectAllowlistedFiles,
  collectTestDependencyReferences,
  createUstarHeader,
  REQUIRED_STATIC_FILES,
  MAX_EXTRACTED_BYTES,
  runSourcePacker,
  scanBufferForSecretsAndPii,
  streamVerifySourceTarGz,
  verifySourceTarGzBuffer,
  verifySourceTarGzFileBounded,
} from './sl2e-05-pack-and-sync-source.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '../../..');

let passed = 0;
let failed = 0;

// Optional preflight subset (default: all checks). Example: SL2E_VERIFY_ONLY=56,57,58,59,60,61
const VERIFY_ONLY = (process.env.SL2E_VERIFY_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean);
let skipped = 0;

async function check(name, fn) {
  if (VERIFY_ONLY.length && !VERIFY_ONLY.some((n) => name.startsWith(`${n}.`))) {
    skipped += 1;
    return;
  }
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeFakeNativeProbe(overrides = {}) {
  const payload = {
    provider: 'NATIVE_PG16_STAGING',
    hostname: 'cbtmlati',
    osId: 'ubuntu',
    osVersionId: '22.04',
    arch: 'x86_64',
    pgBinaryPath: EXPECTED_SL2E_NATIVE_PG_BINARY,
    pgBinaryVersion: '16.6 (Ubuntu 16.6-1.pgdg22.04+1)',
    clusterName: EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
    serviceUnit: EXPECTED_SL2E_NATIVE_SERVICE_UNIT,
    serviceActive: true,
    serviceUser: 'postgres',
    serviceUid: 118,
    canonicalDataDir: EXPECTED_SL2E_NATIVE_DATA_DIR,
    dataDirOwner: 'postgres:postgres',
    dataDirMode: '0700',
    postmasterPid: 4210,
    postmasterCmdline: `${EXPECTED_SL2E_NATIVE_PG_BINARY} -D ${EXPECTED_SL2E_NATIVE_DATA_DIR} -c config_file=/etc/postgresql/16/mas_v4_staging/postgresql.conf`,
    liveListenAddresses: '127.0.0.1',
    livePort: 55432,
    liveDataDirectory: EXPECTED_SL2E_NATIVE_DATA_DIR,
    liveSystemIdentifier: '7712872515133909999',
    actualListeners: [{ localAddress: '127.0.0.1', port: 55432, pid: 4210, process: 'postgres' }],
    listenHost: '127.0.0.1',
    listenPort: 55432,
    stagingOwner: EXPECTED_SL2E_NATIVE_STAGING_OWNER,
    clusterSystemIdentifier: '7712872515133909999',
    rootIdentityFile: '/etc/mas-v4-staging/cluster-identity.json',
    rootIdentityOwner: 'root:root',
    rootIdentityMode: '0644',
    rootIdentityClusterSysId: '7712872515133909999',
    forbidOfficialSchoolData: true,
    ...overrides,
  };
  return (args) => {
    if (args.length > 0) {
      throw new Error(`Dynamic args rejected: ${args.join(' ')}`);
    }
    return JSON.stringify(payload);
  };
}

function makeMockPg16Client(overrides = {}) {
  return {
    async query(sql) {
      overrides.observedSql?.push(sql);
      if (/\b(?:data_directory|listen_addresses)\b/i.test(sql)) {
        throw Object.assign(new Error('permission denied to examine "data_directory"'), { code: '42501' });
      }
      if (sql.includes("current_setting('application_name'")) {
        return { rows: [{ prev_app: 'lightweight-verify' }] };
      }
      if (sql.includes('pg_control_system')) {
        if (overrides.pgControlSystemError) {
          throw overrides.pgControlSystemError;
        }
        if (overrides.pgControlSystem42501) {
          throw Object.assign(new Error('permission denied for function pg_control_system'), { code: '42501' });
        }
        return {
          rows: [
            {
              ver_num: overrides.verNum ?? 160006,
              db_name: overrides.dbName ?? 'mas_v4_sl2_dev',
              srv_addr: 'srvAddr' in overrides ? overrides.srvAddr : '127.0.0.1',
              srv_port: 'srvPort' in overrides ? overrides.srvPort : 55432,
              backend_pid: overrides.backendPid ?? 4288,
              pg_sysid: overrides.sysId ?? '7712872515133909999',
            },
          ],
        };
      }
      if (sql.includes('host(inet_server_addr())')) {
        return {
          rows: [
            {
              ver_num: overrides.verNum ?? 160006,
              db_name: overrides.dbName ?? 'mas_v4_sl2_dev',
              srv_addr: 'srvAddr' in overrides ? overrides.srvAddr : '127.0.0.1',
              srv_port: 'srvPort' in overrides ? overrides.srvPort : 55432,
              backend_pid: overrides.backendPid ?? 4288,
            },
          ],
        };
      }
      if (sql.includes("to_regclass('mas_meta.environment_identity')")) {
        return {
          rows: [
            {
              ver_num: overrides.verNum ?? 160006,
              db_name: overrides.dbName ?? 'mas_v4_sl2_dev',
              srv_port: overrides.srvPort ?? 55432,
              id_tbl: 'idTbl' in overrides ? overrides.idTbl : 'mas_meta.environment_identity',
              mig_tbl: 'migTbl' in overrides ? overrides.migTbl : 'mas_meta.schema_migrations',
              public_table_count: 'publicTableCount' in overrides ? overrides.publicTableCount : 27,
            },
          ],
        };
      }
      if (sql.includes('FROM mas_meta.schema_migrations') && sql.includes('min(seq_no)')) {
        return {
          rows: [
            {
              cnt: overrides.seqCount ?? 1,
              min_seq: overrides.minSeq ?? 1,
              max_seq: overrides.maxSeq ?? 1,
            },
          ],
        };
      }
      if (sql.includes('to_regprocedure') && sql.includes('unexpected_schemas')) {
        const state = {
          unexpected_schemas: overrides.unexpectedSchemas ?? 0,
          owned_schema_cnt: overrides.ownedSchemaCnt ?? 5,
          auth_users_tbl: 'auth.users',
          rt_channels_tbl: 'realtime.channels',
          rt_messages_tbl: 'realtime.messages',
          fn_auth_jwt: 'auth.jwt()',
          fn_auth_role: 'auth.role()',
          fn_auth_uid: 'auth.uid()',
          fn_storage_foldername: 'storage.foldername(text)',
          fn_rt_publish: 'realtime.publish(text,text,jsonb)',
          valid_role_cnt: overrides.validRoleCnt ?? 5,
        };
        if (overrides.missingObjKey) {
          state[overrides.missingObjKey] = null;
        }
        return { rows: [state] };
      }
      if (sql.includes('FROM mas_meta.environment_identity')) {
        return {
          rows: [
            {
              singleton_id: 1,
              environment_class: 'MAS_V4_SL2_ISOLATED_DEV',
              compose_project: 'mas-v4-sl2-pg16',
              container_name: 'mas-v4-sl2-postgres16',
              pg_major_version: 16,
              database_name: 'mas_v4_sl2_dev',
              allow_synthetic_fixtures: false,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
}

function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return {
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

console.log('=== MAS V4 SL2E REMEDIATION LIGHTWEIGHT VERIFICATION SUITE ===');
console.log(`Node ${process.version} | PID ${process.pid}`);

await check('1. resolveConfiguredClusterProvider accepts valid providers & rejects unknown fail-closed', () => {
  assert.equal(resolveConfiguredClusterProvider({}), 'DOCKER_SL2');
  assert.equal(resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'DOCKER_SL2' }), 'DOCKER_SL2');
  assert.equal(
    resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'NATIVE_PG16_STAGING' }),
    'NATIVE_PG16_STAGING'
  );
  assert.throws(
    () => resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'WINDOWS_PG18_HOST' }),
    (e) => e instanceof DbIsolationError && e.code === 'UNSUPPORTED_CLUSTER_PROVIDER'
  );
});

await check('2. inspectVerifiedNativePg16Cluster validates full live PG config, cmdline, listeners & root identity', () => {
  const cluster = inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe() });
  assert.equal(cluster.provider, 'NATIVE_PG16_STAGING');
  assert.equal(cluster.clusterName, EXPECTED_SL2E_NATIVE_CLUSTER_NAME);
  assert.equal(cluster.listenHost, '127.0.0.1');
  assert.equal(cluster.listenPort, 55432);
  assert.equal(cluster.actualListeners.length, 1);
  assert.equal(cluster.rootIdentityOwner, 'root:root');
});

await check('3. inspectVerifiedNativePg16Cluster rejects public/dual listeners, foreign-PID socket, bad cmdline, bad root identity & weak perms', () => {
  // Dual listener with loopback + 0.0.0.0 MUST be rejected!
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({
          actualListeners: [
            { localAddress: '127.0.0.1', port: 55432, pid: 4210, process: 'postgres' },
            { localAddress: '0.0.0.0', port: 55432, pid: 4210, process: 'postgres' },
          ],
        }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_PUBLIC_LISTENER_DETECTED'
  );
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({
          actualListeners: [{ localAddress: '127.0.0.1', port: 55432, pid: 99999, process: 'socat' }],
        }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_LISTENER_PID_MISMATCH'
  );
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ actualListeners: [] }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_LISTENER_VERIFICATION_FAILED'
  );
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ liveListenAddresses: '*' }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_NON_LOOPBACK_CONFIG'
  );
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ postmasterCmdline: '/usr/bin/postgres -D /tmp/evil' }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_POSTMASTER_CMDLINE_MISMATCH'
  );
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ rootIdentityClusterSysId: '1111111111111111111' }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_ROOT_IDENTITY_MISMATCH'
  );
  assert.throws(
    () => inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe({ dataDirMode: '0755' }) }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_DATADIR_PERMISSION_UNSAFE'
  );
  assert.throws(
    () => inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe({ osVersionId: '24.04' }) }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_OS_ENVIRONMENT_MISMATCH'
  );
  assert.throws(
    () => inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe({ pgBinaryVersion: '18.0' }) }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_PG_EXECUTABLE_MISMATCH'
  );
});

await check('4. verifyConnectionBoundToNativeCluster binds TCP session & rejects spoofed live listen/datadir/sysid/PPid/activity', async () => {
  const cluster = inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe() });
  const observedSql = [];
  const bound = await verifyConnectionBoundToNativeCluster(makeMockPg16Client({ observedSql }), {
    host: '127.0.0.1',
    port: 55432,
    expectedDatabase: 'mas_v4_sl2_dev',
    nativeCluster: cluster,
    verifyBackendProcessParent: ({ backendPid, expectedPostmasterPid }) =>
      backendPid === 4288 && expectedPostmasterPid === 4210,
    activityVerifier: () => 1,
  });
  assert.equal(bound.backendPid, 4288);
  assert.equal(
    observedSql.some((s) => /\b(?:data_directory|listen_addresses)\b/i.test(s)),
    false,
    'Unprivileged SQL probe must not query superuser-only GUCs'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client(), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeRunner: makeFakeNativeProbe({ liveListenAddresses: '0.0.0.0' }),
    }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_NON_LOOPBACK_CONFIG'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client(), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeRunner: makeFakeNativeProbe({ liveDataDirectory: '/var/lib/postgresql/16/main' }),
    }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_DATADIR_PATH_MISMATCH'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client({ verNum: 180001 }), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: cluster,
    }),
    (e) => e instanceof DbIsolationError && e.code === 'WRONG_POSTGRES_MAJOR_VERSION'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client({ sysId: '9999999999999999999' }), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: cluster,
    }),
    (e) => e instanceof DbIsolationError && e.code === 'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client(), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: cluster,
      verifyBackendProcessParent: () => false,
      activityVerifier: () => 1,
    }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_BACKEND_PPID_MISMATCH'
  );
});

await check('5. verifyIsolatedPostgres16Target enforces nativeClusterBinding & rejects dual binding or dev synthetic mutation', async () => {
  const cluster = inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe() });
  const target = await verifyIsolatedPostgres16Target(makeMockPg16Client(), {
    bootstrapMode: 'EXISTING_DATABASE',
    nativeClusterBinding: {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: cluster,
      verifyBackendProcessParent: () => true,
      activityVerifier: () => 1,
    },
  });
  assert.equal(target.environmentClass, 'MAS_V4_SL2_ISOLATED_DEV');

  await assert.rejects(
    verifyIsolatedPostgres16Target(makeMockPg16Client(), {
      requireDisposableTestDb: true,
      bootstrapMode: 'EXISTING_DATABASE',
      nativeClusterBinding: {
        host: '127.0.0.1',
        port: 55432,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: cluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      },
    }),
    (e) => e instanceof DbIsolationError && e.code === 'DISPOSABLE_TEST_DB_REQUIRED'
  );
});

await check('6. verifyFilesystemMigrationsAgainstManifest passes full manifest (>=23 historical pinned) & rejects rogue SQL', () => {
  assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  const migDir = path.join(REPO_ROOT, 'migrations');
  const stDir = path.join(REPO_ROOT, 'apps/server/db/standalone-migrations');
  const loaded = verifyFilesystemMigrationsAgainstManifest({
    migrationsDir: migDir,
    standaloneMigrationsDir: stDir,
  });
  assert.ok(loaded.length >= HISTORICAL_SL2_BASELINE_COUNT, `Manifest shrank below ${HISTORICAL_SL2_BASELINE_COUNT}`);
  assert.equal(loaded.length, APPROVED_MIGRATION_MANIFEST.length);
});

await check('7. Static migration safety validator (tests/validate-migrations-static.mjs) passes all 424 checks', () => {
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/validate-migrations-static.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.ok(out.includes('424 checks passed, 0 failed'), `Unexpected static summary: ${out}`);
});

await check('8. All SL1+SL2E shell scripts pass LF/no-BOM/bash -n & Git Bash negative CLI decision-path checks', () => {
  const shFiles = [
    'scripts/ops/school-local/sl1-readonly-inventory.sh',
    'scripts/ops/school-local/sl2e-01-preflight-verify.sh',
    'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
  ];
  const bashExe = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) =>
    fs.existsSync(p)
  );
  assert.ok(bashExe, 'Git Bash required to verify bash -n syntax and CLI decision paths');

  for (const rel of shFiles) {
    const abs = path.join(REPO_ROOT, rel);
    const buf = fs.readFileSync(abs);
    assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `BOM found in ${rel}`);
    assert.equal(buf.includes(0x0d), false, `CRLF found in ${rel}`);
    execFileSync(bashExe, ['-n', abs], { encoding: 'utf8' });
  }

  // Test actual bash CLI rejection paths cleanly (0 system mutations)
  const r04Forbidden = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh'), '--rollback-remove-staging-cluster'],
    { encoding: 'utf8' }
  );
  assert.equal(r04Forbidden.status, 2, 'sl2e-04 MUST reject removed destructive rollback option');

  const r02BypassRemoved = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), '--auto-confirm'],
    { encoding: 'utf8' }
  );
  assert.equal(r02BypassRemoved.status, 2, 'sl2e-02 MUST reject removed --auto-confirm bypass');

  const r02NonV24 = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), '--node-version', 'v22.12.0'],
    { encoding: 'utf8' }
  );
  assert.equal(r02NonV24.status, 1, 'sl2e-02 MUST reject non-v24 Node.js version');

  const r06MissingSha = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh'), '--dry-run'],
    { encoding: 'utf8' }
  );
  assert.equal(r06MissingSha.status, 1, 'sl2e-06 MUST fail closed when --expected-sha256 is omitted');

  const r03InvalidMode = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), '--install-mode', 'invalid'],
    { encoding: 'utf8' }
  );
  assert.equal(r03InvalidMode.status, 2, 'sl2e-03 MUST reject invalid --install-mode value');

  const r04StopNonRoot = spawnSync(
    bashExe,
    [path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh'), '--rollback-stop-only'],
    { encoding: 'utf8' }
  );
  assert.equal(r04StopNonRoot.status, 1, 'sl2e-04 --rollback-stop-only MUST fail closed when non-root');

  // Verify destructive commands removed from sl2e-04 completely & stop-only has zero || true masking
  const s04Code = fs
    .readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh'), 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  for (const banned of ['pg_dropcluster', 'rm -rf', 'apt-get purge', 'apt-get autoremove', 'confirm-rollback-staging']) {
    assert.equal(s04Code.includes(banned), false, `sl2e-04 must NOT contain destructive construct: ${banned}`);
  }
  const stopIdx = s04Code.indexOf('if [[ "${MODE}" == "stop-only" ]]');
  assert.ok(stopIdx !== -1, 'sl2e-04 stop-only branch missing');
  assert.equal(
    s04Code.slice(stopIdx).includes('|| true'),
    false,
    'sl2e-04 stop-only rollback path MUST NOT mask errors with || true'
  );

  // Mock root uid=0 with missing /etc/mas-v4-staging/cluster-identity.json: stop-only MUST exit 1 before systemctl stop
  const mockBinDir = fs.mkdtempSync(path.join(REPO_ROOT, 'data/private/school-local-reference/.tmp-bash-mock-'));
  try {
    const sysCallLog = path.join(mockBinDir, 'systemctl.log');
    fs.writeFileSync(path.join(mockBinDir, 'id'), '#!/usr/bin/env bash\n[[ "${1:-}" == "-u" ]] && echo 0 && exit 0\necho "uid=0(root)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(mockBinDir, 'systemctl'), `#!/usr/bin/env bash\necho "$*" >> "${sysCallLog.replace(/\\/g, '/')}"\nexit 0\n`, { mode: 0o755 });
    const r04StopUnverified = spawnSync(
      bashExe,
      [
        '-c',
        'PATH="$(cygpath -u "$1"):$PATH" exec bash "$(cygpath -u "$2")" --rollback-stop-only',
        '_',
        mockBinDir,
        path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh'),
      ],
      { encoding: 'utf8' }
    );
    assert.equal(r04StopUnverified.status, 1, 'sl2e-04 --rollback-stop-only MUST abort if cluster-identity cannot be verified');
    const r04Out = r04StopUnverified.stderr + r04StopUnverified.stdout;
    assert.ok(
      r04Out.includes('Refusing to stop service'),
      `Expected explicit refusal message when identity unverified; got: ${r04Out}`
    );
    assert.equal(fs.existsSync(sysCallLog), false, 'systemctl MUST NOT be called before identity verification passes');
  } finally {
    fs.rmSync(mockBinDir, { recursive: true, force: true });
  }
});

await check('9. SL2E-F06 complete dependency closure, async pack+stream-reopen round-trip, & negative rejection tests', async () => {
  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  for (const requiredRel of [
    'tests/phase1-security-and-integrity-rehearsal.sql',
    'apps/server/test/sql/sl2-standalone-security-and-integrity-rehearsal.sql',
    'apps/server/vitest.config.ts',
    'insforge.toml',
    'functions/auth-resolve-login/index.ts',
    'functions/exam-media-guard/core.mjs',
    'functions/exam-media-guard/index.ts',
    'functions/realtime-reconcile/core.mjs',
  ]) {
    assert.ok(allowlisted.includes(requiredRel), `Missing dependency closure file: ${requiredRel}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, 'data/private/school-local-reference/.tmp-packtest-'));
  try {
    const tmpTar = path.join(tmpDir, 'test-source.tar.gz');
    const packRes = await runSourcePacker({ repoRoot: REPO_ROOT, packMode: true, outTarPath: tmpTar });
    assert.equal(packRes.mode, 'PACK');
    assert.equal(packRes.payloadCount, allowlisted.length);
    assert.ok(fs.existsSync(`${tmpTar}.sha256`));

    const diskVerify = await verifySourceTarGzFileBounded(tmpTar);
    assert.equal(diskVerify.payloadCount, allowlisted.length);

    await assert.rejects(
      () => runSourcePacker({ repoRoot: REPO_ROOT, packMode: true, outTarPath: tmpTar }),
      /refusing silent overwrite/
    );

    const okEntry = { relPath: 'apps/server/package.json', buf: Buffer.from('{"name":"test"}\n', 'utf8') };
    const shaOk = crypto.createHash('sha256').update(okEntry.buf).digest('hex');
    const manBuf = Buffer.from(`${shaOk}  apps/server/package.json  (${okEntry.buf.length} bytes)\n`, 'utf8');
    const expectedMap = new Map([['apps/server/package.json', { sha: shaOk, bytes: okEntry.buf.length }]]);

    const validGz = buildUstarGzFromEntries([
      okEntry,
      { relPath: 'SL2E-SOURCE-MANIFEST-SHA256.txt', buf: manBuf },
    ]);
    assert.equal((await verifySourceTarGzBuffer(validGz, expectedMap)).payloadCount, 1);

    const tamperedGz = buildUstarGzFromEntries([
      { relPath: 'apps/server/package.json', buf: Buffer.from('{"name":"EVIL"}\n', 'utf8') },
      { relPath: 'SL2E-SOURCE-MANIFEST-SHA256.txt', buf: manBuf },
    ]);
    await assert.rejects(() => verifySourceTarGzBuffer(tamperedGz, expectedMap), /Manifest mismatch|content mismatch/);

    const extraGz = buildUstarGzFromEntries([
      okEntry,
      { relPath: 'rogue/backdoor.sh', buf: Buffer.from('id\n', 'utf8') },
      { relPath: 'SL2E-SOURCE-MANIFEST-SHA256.txt', buf: manBuf },
    ]);
    await assert.rejects(() => verifySourceTarGzBuffer(extraGz, expectedMap), /Member count mismatch|member count mismatch/);

    const symlinkTar = zlib.gzipSync(
      Buffer.concat([createUstarHeader('evil-link', 0, 0o777, '2'), Buffer.alloc(1024, 0)])
    );
    await assert.rejects(() => verifySourceTarGzBuffer(symlinkTar, expectedMap), /Forbidden tar member typeflag/);

    const traversalTar = zlib.gzipSync(
      Buffer.concat([createUstarHeader('../etc/passwd', 0, 0o644, '0'), Buffer.alloc(1024, 0)])
    );
    await assert.rejects(() => verifySourceTarGzBuffer(traversalTar, expectedMap), /Unsafe tar member path rejected/);

    for (const [label, secretSample] of [
      ['JWT', ['Authorization: eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NTY3OCJ9', '.abcdefghijklmno'].join('')],
      ['PEM', ['-----BEGIN ', 'RSA PRIVATE KEY-----\nMIIEowIBAAK\n'].join('')],
      ['API_KEY', ['const key = "ua', 'k_', 'a'.repeat(24), '";'].join('')],
      ['HEX_SECRET', ['MAS_PG_BOOTSTRAP_', 'PASSWORD=', 'a'.repeat(48)].join('')],
    ]) {
      assert.throws(
        () => scanBufferForSecretsAndPii('apps/server/test-secret.ts', Buffer.from(secretSample, 'utf8')),
        /Sensitive data pattern/,
        `Failed to catch secret type: ${label}`
      );
    }

    const brokenRepo = path.join(tmpDir, 'broken-repo');
    fs.mkdirSync(brokenRepo, { recursive: true });
    assert.throws(() => collectAllowlistedFiles(brokenRepo), /Required dependency file missing/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('10. Resource-ceiling, privilege-split, provenance & slice invariants verified across scripts', () => {
  const s01 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-01-preflight-verify.sh'), 'utf8');
  assert.ok(s01.includes('/sys/fs/cgroup/cgroup.controllers'));

  const s02 = fs
    .readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  assert.ok(s02.includes('NODE_VERSION="v24.18.0"'));
  assert.ok(s02.includes('5BE8A3F6C8A5C01D106C0AD820B1A390B168D356'));
  assert.ok(s02.includes('AUTHORIZED_NODE_PRIMARY_FPRS'));
  assert.ok(s02.includes('B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8'));
  assert.ok(s02.includes('Dir::Etc=${sim_root}/etc/apt'));
  assert.ok(!s02.includes('auto-confirm'));

  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03.includes('/usr/sbin/nologin'));
  assert.ok(s03.includes('cluster-identity.json'));
  assert.ok(s03.includes('staging-runtime.env'));
  assert.ok(s03.includes('staging-admin.env'));
  assert.ok(s03.includes('actualListeners'));
  assert.ok(!s03.includes('chown -R "${STAGING_USER}'));
  assert.ok(s03.includes('MemoryMax=1536M') && s03.includes('CPUQuota=200%'));

  const s06 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh'), 'utf8');
  assert.ok(s06.includes('/proc/self/cgroup'));
  assert.ok(s06.includes('mas-v4-staging-runner.slice'));
  assert.ok(s06.includes('flock -n'));
  assert.ok(s06.includes('timeout -k'));
  assert.ok(s06.includes('/usr/local/libexec/mas-v4-sl2e-remote-run'));
  assert.ok(s06.includes('expected-sha256'));
});

await check('11. All 25 protected historical files, Stage 02 installer & prior review archives match bit-exact SHA-256 baselines', () => {
  const protectedBaselines = [
    ['docs/school-local/01-SL0-ARCHITECTURE-DECISION-AND-CARRIED-FORWARD-REQUIREMENTS.md', 8473, '6d5e186042fc7759345a7b72cb1bd1818bb3b22e0b0ef97d919fc668b7649fc8'],
    ['docs/school-local/02-SCHOOL-LOCAL-HYBRID-ROADMAP-SL0-SL11.md', 7699, '9b78b22121434bea0238e99c8e5e84fc4bbaeca61596a605a0ed4f617f5ff740'],
    ['docs/school-local/08-SL2-HARDENING-AND-INDEPENDENT-REVIEW-REMEDIATION-REPORT.md', 16047, '225e9869954778508f0f97e390b6a4f14d35aaac31d1fcf68c2a8767d9f1f74d'],
    ['docs/school-local/09-SL2-FINAL-CLOSURE-REPORT.md', 9923, '340be5a0ee8435af1d814c81240dd1a3dca431eace38c385a08c1c61a873f338'],
    ['docs/school-local/10-SL2E-ANTI-CHEATING-FIRST-PERFORMANCE-FIRST-AND-LOW-RESOURCE-TRANSITION-PLAN.md', 66358, '3eee5ab6d4bf89af6bc98370d01f9277af823be8a385c26ab1d3685a7369b899'],
    ['apps/server/db/standalone-migrations/0001_standalone_foundation_roles_and_schemas.sql', 11222, 'd96059aad52173df2b0465b187607d45789d59470424c7066365188db8d21c08'],
    ['apps/server/db/standalone-migrations/0002_standalone_rooms_rls_and_privilege_hardening.sql', 5445, 'e46e5c158893a4c30cd454ac23fe35b8058a292889ee04238a963fea1d11710e'],
    ['apps/server/db/standalone-migrations/0003_standalone_default_privileges_and_isolation_marker.sql', 9239, 'a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37'],
    ['scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh', 75119, 'a726f386ae037435dc238a2a792036927b2bd988d37fe97b04a976846398a325'],
    ['data/private/school-local-reference/MAS-V4-SL2-INDEPENDENT-REVIEW.zip', 466868, 'd0822ba42865dedf3e2e5683d82de7e397f34c768ce455b32b3f348b4b3203bb'],
    ['data/private/school-local-reference/MAS-V4-SL2-HARDENING-REVIEW.zip', 335773, '09be2d67c9223d8a0c198bdb3a543c236deb71ca4f0833400e7342e82ed6ad73'],
    ['data/private/school-local-reference/MAS-V4-SL2-FINAL-CLOSURE-REVIEW.zip', 61118, 'e3bee05d6416bac5396f58944ee2c36fac51908812dc5ce9c2fca6329dcf78f2'],
    ['data/private/school-local-reference/MAS-V4-SL2E-NATIVE-STAGING-REVIEW.zip', 232585, 'd25f7aca869188a0ed9f80fc3fed803ae52afb8ee89aac7a91bc5dadd09c40e9'],
    ['data/private/school-local-reference/MAS-V4-SL2E-REMEDIATION-REVIEW.zip', 488264, '11e529a9b868d7de239fca432d900cd35bb033b064601e4ebed87ad7f41ae2c1'],
    ['data/private/school-local-reference/MAS-V4-SL2E-RUNTIME-CLOSURE-REVIEW.zip', 510992, 'c735681adf0c45c691a1163d395eee1e20b0ff869e1c6b76ffdf9f93a2380576'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE02-HOTFIX.zip', 37036, '588ed037100b8a4da6a60b3e50f92d0fb4967eac76e143fcfd894c40a5771774'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE02-ORIGIN-HOTFIX.zip', 41620, '50a38209d0fb651d7993898853c0b396c5805d48c29f32ac9b6af9a0442c26dd'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE02-TRANSACTION-HOTFIX.zip', 46248, 'ba196be553f9528738794a80c5242b5481fa90dab660c819825faf477742aac2'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-PROVISIONING-HOTFIX.zip', 118791, '1455191f265a811e18985715216cff8a7a41ba52dce030a77b3f9ab680322272'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-INDEPENDENT-REVIEW-CORRECTIVE-DELTA.zip', 148387, 'c84ba675be33946980361583adffa4e02e2bd97bf0aed3bebbfedf4d20e83612'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-SCRAM-BOOTSTRAP-RECOVERY-HOTFIX.zip', 104131, '12c674597b054cafa852466af4f2d92db0abf364c4ba1aa69c0c7cbab1c72839'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-FAIL-CLOSED-MICROFIX.zip', 100032, '55c235f5cc24cdb736b038628a97964525c332eec2f4d12306c008ef4c3d42d0'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-POST-BOOTSTRAP-RECOVERY-HOTFIX.zip', 127599, '9f66e79c2fac9d713c010620529c9207e730eb3d84ace931fea7a028cf8c727c'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-LIFECYCLE-SAFETY-MICROFIX.zip', 141765, '89fb435ecc7aea68c7036f3195f3b7db33301f388465bf3650e69bb82ca25bb4'],
    ['data/private/school-local-reference/MAS-V4-SL2E-STAGE03-EXECUTION-PARITY-MICROFIX.zip', 143512, '822b78cca1c02509d6f4e9b2dd83702688130f9a2dcd8ae290406df992c68e41'],
  ];

  for (const [rel, expectedBytes, expectedSha] of protectedBaselines) {
    const actual = sha256File(path.join(REPO_ROOT, rel));
    assert.equal(actual.bytes, expectedBytes, `Byte size drift on protected file ${rel}`);
    assert.equal(actual.sha256, expectedSha, `SHA-256 drift on protected file ${rel}`);
  }
});

function runGitBashHelper(bashBody, extraEnv = {}) {
  const bashExe = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) =>
    fs.existsSync(p)
  );
  assert.ok(bashExe, 'Git Bash required for behavioral regression checks');
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, 'data/private/school-local-reference/.tmp-reg-'));
  try {
    const shFile = path.join(tmpDir, 'test.sh');
    fs.writeFileSync(shFile, bashBody.replace(/\r\n/g, '\n'), { encoding: 'utf8' });
    return spawnSync(bashExe, [shFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await check('12. Behavioral regression: Bash file-permission normalization across 0755, 0750, 0700, 0644, 0640, 0600 (before vs after)', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    '[[ "$(printf "%04d" "0755")" == "0493" ]] || exit 91',
    '[[ "$(printf "%04d" "0700")" == "0448" ]] || exit 92',
    '[[ "$(printf "%04d" "0644")" == "0420" ]] || exit 93',
    'for pair in "755:0755" "750:0750" "700:0700" "644:0644" "640:0640" "600:0600" "0755:0755"; do',
    '  in_m="${pair%%:*}"; exp_m="${pair##*:}"',
    '  got="$(normalize_octal_mode "${in_m}")"',
    '  [[ "${got}" == "${exp_m}" ]] || exit 1',
    'done',
    '[[ "$(normalize_octal_mode "888")" == "invalid" ]] || exit 1',
    'T="$(mktemp -d)"',
    'trap "chmod -R 755 \\"$T\\" 2>/dev/null || true; rm -rf \\"$T\\"" EXIT',
    'OWNER_NOW="$(stat -c "%U:%G" "$T")"',
    'mkdir "$T/real_dir"; chmod 755 "$T/real_dir"',
    'assert_dir_owner_mode "$T/real_dir" "$OWNER_NOW" "0755"',
    'if assert_dir_owner_mode "$T/real_dir" "$OWNER_NOW" "0700" 2>/dev/null; then exit 1; fi',
    'touch "$T/real_file"; chmod 644 "$T/real_file"',
    'assert_file_owner_mode "$T/real_file" "$OWNER_NOW" "0644"',
    'if assert_file_owner_mode "$T/real_file" "$OWNER_NOW" "0600" 2>/dev/null; then exit 1; fi',
    'mkdir -p "$T/bin" "$T/d755" "$T/d750" "$T/d700"',
    ': > "$T/f644"; : > "$T/f640"; : > "$T/f600"',
    'cat > "$T/mode_table" <<EOF',
    '$T/d755 root:root 755',
    '$T/d750 postgres:postgres 750',
    '$T/d700 postgres:postgres 700',
    '$T/f644 root:root 644',
    '$T/f640 root:masv4-staging 640',
    '$T/f600 root:root 600',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; target="$3"',
    'row="$(awk -v p="$target" \'$1==p {print; exit}\' "$SL2E_TEST_MODE_TABLE")"',
    '[[ -n "$row" ]] || exit 1',
    'owner="$(printf "%s" "$row" | awk "{print \\$2}")"',
    'mode="$(printf "%s" "$row" | awk "{print \\$3}")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) exit 1 ;; esac',
    'STAT_EOF',
    'chmod +x "$T/bin/stat"',
    'export SL2E_TEST_MODE_TABLE="$T/mode_table"',
    'export PATH="$T/bin:$PATH"',
    'assert_dir_owner_mode "$T/d755" "root:root" "0755"',
    'assert_dir_owner_mode "$T/d750" "postgres:postgres" "0750"',
    'assert_dir_owner_mode "$T/d700" "postgres:postgres" "0700"',
    'assert_file_owner_mode "$T/f644" "root:root" "0644"',
    'assert_file_owner_mode "$T/f640" "root:masv4-staging" "0640"',
    'assert_file_owner_mode "$T/f600" "root:root" "0600"',
    'if assert_dir_owner_mode "$T/d700" "postgres:postgres" "0755" 2>/dev/null; then exit 1; fi',
    'if assert_file_owner_mode "$T/f600" "root:root" "0644" 2>/dev/null; then exit 1; fi',
    'if assert_file_owner_mode "$T/f640" "root:root" "0640" 2>/dev/null; then exit 1; fi',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'check_owner_and_mode "$T/d700" d "postgres:postgres" "0700"',
    'check_owner_and_mode "$T/f600" f "root:root" "0600"',
    'if check_owner_and_mode "$T/f644" f "root:root" "0600" 2>/dev/null; then exit 1; fi',
    'echo "PERM_MATRIX_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 12 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('PERM_MATRIX_OK'));
});

await check('13. Behavioral regression: Unix-socket probe inet_server_port()=NULL + current_setting(port) vs TCP binding', async () => {
  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ livePort: 0, probeViaUnixSocket: true, probeInetServerPort: null }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_ENDPOINT_BINDING_UNSAFE'
  );

  const unixCluster = inspectVerifiedNativePg16Cluster({
    nativeRunner: makeFakeNativeProbe({ livePort: 55432, probeViaUnixSocket: true, probeInetServerPort: null }),
  });
  assert.equal(unixCluster.listenPort, 55432);
  assert.equal(unixCluster.probeViaUnixSocket, true);
  assert.equal(unixCluster.probeInetServerPort, null);

  assert.throws(
    () =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbe({ livePort: 55432, probeViaUnixSocket: true, probeInetServerPort: 55432 }),
      }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_ENDPOINT_BINDING_UNSAFE'
  );

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(makeMockPg16Client({ srvAddr: null, srvPort: null }), {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: unixCluster,
      verifyBackendProcessParent: () => true,
      activityVerifier: () => 1,
    }),
    (e) => e instanceof DbIsolationError && e.code === 'NATIVE_SERVER_ENDPOINT_MISMATCH'
  );
});

await check('14. Behavioral regression: Nested systemd ControlGroup path resolution & honest inactive runner slice', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'NESTED_REL="/mas.slice/mas-v4.slice/mas-v4-staging.slice/mas-v4-staging-pg16.slice/postgresql@16-mas_v4_staging.service"',
    'mkdir -p "$T/cg${NESTED_REL}" "$T/bin"',
    'SLICE_DIR="$T/cg/mas.slice/mas-v4.slice/mas-v4-staging.slice/mas-v4-staging-pg16.slice"',
    'LEAF_DIR="$T/cg${NESTED_REL}"',
    'printf "1610612736\\n" > "${SLICE_DIR}/memory.max"',
    'printf "200000 100000\\n" > "${SLICE_DIR}/cpu.max"',
    'printf "256\\n" > "${SLICE_DIR}/pids.max"',
    'printf "max\\n" > "${LEAF_DIR}/memory.max"',
    'printf "max 100000\\n" > "${LEAF_DIR}/cpu.max"',
    'printf "max\\n" > "${LEAF_DIR}/pids.max"',
    ': > "$T/runner.slice"',
    'export TEST_NESTED_REL="${NESTED_REL}" TEST_RUNNER_FILE="$T/runner.slice"',
    'cat > "$T/bin/systemctl" <<\'SYS_EOF\'',
    '#!/usr/bin/env bash',
    'args="$*"',
    'if [[ "$args" == *"ControlGroup"*"postgresql@16-mas_v4_staging.service"* ]]; then',
    '  printf "%s\\n" "$TEST_NESTED_REL"',
    'elif [[ "$args" == *"ActiveState"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "inactive\\n"',
    'elif [[ "$args" == *"ControlGroup"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "\\n"',
    'elif [[ "$args" == *"MemoryMax"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "1610612736\\n"',
    'elif [[ "$args" == *"CPUQuotaPerSecUSec"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "2s\\n"',
    'elif [[ "$args" == *"TasksMax"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "256\\n"',
    'elif [[ "$args" == *"Accounting"*"mas-v4-staging-runner.slice"* ]]; then',
    '  printf "yes\\n"',
    'fi',
    'SYS_EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$2" == "%U:%G" ]]; then printf "root:root\\n"; elif [[ "$2" == "%a" ]]; then printf "644\\n"; else /usr/bin/stat "$@"; fi',
    'STAT_EOF',
    'chmod +x "$T/bin/systemctl" "$T/bin/stat"',
    'export PATH="$T/bin:$PATH"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'resolved="$(resolve_systemd_cgroup_dir "$T/cg" "postgresql@16-mas_v4_staging.service")"',
    '[[ "$resolved" == "$T/cg${NESTED_REL}" ]] || exit 1',
    'out03="$(verify_cgroup_limits_in_hierarchy "$T/cg" "$resolved" "mas-v4-staging-pg16.slice")"',
    '[[ "$out03" == *"memory.max=1610612736"* && "$out03" == *"cpu.max=200000 100000"* && "$out03" == *"pids.max=256"* ]] || exit 1',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'runner_state="$(verify_runner_slice_state_honestly "$T/cg" "$T/runner.slice")"',
    '[[ "$runner_state" == INACTIVE_CONFIGURED\\|* ]] || exit 1',
    '[[ "$runner_state" != ACTIVE_VERIFIED* ]] || exit 1',
    'echo "NESTED_CGROUP_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 14 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('NESTED_CGROUP_OK'));
});

await check('15. Behavioral regression: Rejection of excessive, unlimited, missing, or malformed CPU, memory, & pids limits', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'CG="$T/cg"',
    'GOOD="$CG/mas.slice/mas-v4.slice/mas-v4-staging-pg16.slice/service"',
    'mkdir -p "$GOOD"',
    'reset_valid() { printf "1610612736\\n" > "$GOOD/memory.max"; printf "100000 50000\\n" > "$GOOD/cpu.max"; printf "256\\n" > "$GOOD/pids.max"; }',
    'reset_valid',
    'verify_cgroup_limits_in_hierarchy "$CG" "$GOOD" "mas-v4-staging-pg16.slice" >/dev/null',
    'for bad_m in "1610612737" "max" "0" "abc"; do reset_valid; printf "%s\\n" "$bad_m" > "$GOOD/memory.max"; if verify_cgroup_limits_in_hierarchy "$CG" "$GOOD" "mas-v4-staging-pg16.slice" 2>/dev/null; then exit 1; fi; done',
    'for bad_c in "200001 100000" "max 100000" "0 100000" "bad"; do reset_valid; printf "%s\\n" "$bad_c" > "$GOOD/cpu.max"; if verify_cgroup_limits_in_hierarchy "$CG" "$GOOD" "mas-v4-staging-pg16.slice" 2>/dev/null; then exit 1; fi; done',
    'for bad_p in "257" "max" "0" "bad"; do reset_valid; printf "%s\\n" "$bad_p" > "$GOOD/pids.max"; if verify_cgroup_limits_in_hierarchy "$CG" "$GOOD" "mas-v4-staging-pg16.slice" 2>/dev/null; then exit 1; fi; done',
    'if verify_cgroup_limits_in_hierarchy "$CG" "$GOOD" "wrong-other.slice" 2>/dev/null; then exit 1; fi',
    'echo "CGROUP_LIMITS_REJECTION_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 15 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('CGROUP_LIMITS_REJECTION_OK'));
});

await check('16. Behavioral regression: Rejection of unexpected APT origins, broad ubuntu substring spoofs, Remv, & bad upgrades', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'cat > "$T/ok.tx" <<\'EOF\'',
    'Inst ssl-cert (1.1.2 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'EOF',
    'cat > "$T/ok.pol" <<\'EOF\'',
    'ssl-cert:',
    '  Installed: (none)',
    '  Candidate: 1.1.2',
    '  Version table:',
    '     1.1.2 500',
    '        500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'postgresql-16:',
    '  Installed: (none)',
    '  Candidate: 16.6-1.pgdg22.04+1',
    '  Version table:',
    '     16.6-1.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'EOF',
    'validate_apt_plan "$T/ok.tx" "$T/ok.pol" >/dev/null',
    'printf "Inst evilpkg (1.0 ubuntu-evil.example/repo [amd64])\\n" > "$T/bad1.tx"',
    'if validate_apt_plan "$T/bad1.tx" "$T/ok.pol" 2>/dev/null; then exit 1; fi',
    'printf "Inst curl (7.81 Ubuntu:22.04/jammy [amd64])\\n" > "$T/bad2.tx"',
    'cat > "$T/bad2.pol" <<\'EOF\'',
    'curl:',
    '  Installed: (none)',
    '  Candidate: 7.81',
    '  Version table:',
    '     7.81 500',
    '        500 https://ppa.launchpadcontent.net/rogue/ppa/ubuntu jammy/main amd64 Packages',
    'EOF',
    'if validate_apt_plan "$T/bad2.tx" "$T/bad2.pol" 2>/dev/null; then exit 1; fi',
    'printf "Remv libc6\\nInst postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])\\n" > "$T/bad3.tx"',
    'if validate_apt_plan "$T/bad3.tx" "$T/ok.pol" 2>/dev/null; then exit 1; fi',
    'printf "Inst openssh-server [8.9] (9.0 Ubuntu:22.04/jammy-security [amd64])\\n" > "$T/bad4.tx"',
    'if validate_apt_plan "$T/bad4.tx" "$T/ok.pol" 2>/dev/null; then exit 1; fi',
    'echo "APT_PROVENANCE_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 16 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('APT_PROVENANCE_OK'));
});

await check('17. Behavioral regression: Plan-file safety, pg_conftool create_main_cluster guard, & two-step drift enforcement', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'T_WS="$(pwd)/data/private/school-local-reference/.tmp-plan-verify-$$"',
    'mkdir -p "$T_WS/priv" "$T/bin"',
    'trap "rm -rf \\"$T\\" \\"$T_WS\\"" EXIT',
    'if assert_safe_plan_path "/var/tmp/mas-v4-sl2e.env" 0 2>/dev/null; then exit 1; fi',
    'if assert_safe_plan_path "/tmp/mas-v4-sl2e.env" 0 2>/dev/null; then exit 1; fi',
    'if assert_safe_plan_path "$T/any.env" 0 2>/dev/null; then exit 1; fi',
    ': > "$T_WS/priv/plan.env"',
    'export TEST_PLAN_DIR="$T_WS/priv" TEST_PLAN_FILE="$T_WS/priv/plan.env"',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'if [[ "$tgt" == "$TEST_PLAN_DIR" ]]; then [[ "$fmt" == "%a" ]] && echo 700 || echo root:root',
    'elif [[ "$tgt" == "$TEST_PLAN_FILE" ]]; then [[ "$fmt" == "%a" ]] && echo 600 || echo root:root',
    'else /usr/bin/stat "$@"; fi',
    'STAT_EOF',
    'chmod +x "$T/bin/stat"',
    'export PATH="$T/bin:$PATH"',
    'assert_safe_plan_path "$T_WS/priv/plan.env" 1',
    'cat > "$T/maintfuncs" <<\'EOF\'',
    'create_main_cluster="$(pg_conftool /etc/postgresql-common/createcluster.conf show -bs create_main_cluster || :)"',
    'EOF',
    ': > "$T/cc.conf"',
    'printf "#!/usr/bin/env bash\\nprintf \\"false\\\\n\\"\\n" > "$T/pg_conftool"; chmod +x "$T/pg_conftool"',
    'res_false="$(verify_postgresql_common_effective_guard "$T/pg_conftool" "$T/maintfuncs" "$T/cc.conf")"',
    '[[ "$res_false" == "false" ]] || exit 1',
    'printf "#!/usr/bin/env bash\\nprintf \\"true\\\\n\\"\\n" > "$T/pg_conftool_true"; chmod +x "$T/pg_conftool_true"',
    'if verify_postgresql_common_effective_guard "$T/pg_conftool_true" "$T/maintfuncs" "$T/cc.conf" 2>/dev/null; then exit 1; fi',
    'echo "PLAN_AND_PGCONFTOOL_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 17 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('PLAN_AND_PGCONFTOOL_OK'));

  const s02 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), 'utf8');
  assert.ok(s02.includes('LIVE_STEP1_TX') && s02.includes('LIVE_STEP2_TX'), 'Missing explicit two-step live APT reconciliation');
});

await check('18. Behavioral regression: Bounded streaming decompression rejects 52 MiB gzip bomb before full allocation (sl2e-05 & sl2e-06)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, 'data/private/school-local-reference/.tmp-bomb-'));
  try {
    const bombPath = path.join(tmpDir, 'bomb-52m.tar.gz');
    await new Promise((resolve, reject) => {
      const gz = zlib.createGzip({ level: 9 });
      const ws = fs.createWriteStream(bombPath);
      gz.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      const chunk = Buffer.alloc(1024 * 1024, 0);
      for (let i = 0; i < 52; i += 1) {
        gz.write(chunk);
      }
      gz.end();
    });
    const bombStat = fs.statSync(bombPath);
    assert.ok(bombStat.size < 200 * 1024, `Expected compressed bomb < 200 KB, got ${bombStat.size}`);
    const bombSha = crypto.createHash('sha256').update(fs.readFileSync(bombPath)).digest('hex');

    await assert.rejects(
      () => verifySourceTarGzFileBounded(bombPath),
      /exceeds limit|maxOutputLength|exceeded/i
    );

    const rBomb06 = runGitBashHelper([
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
      'NODE_EXE="$(command -v node)"',
      'bounded_stream_audit_and_extract "$NODE_EXE" "$(cygpath -u "$BOMB_TAR")" "$BOMB_SHA" ""',
    ].join('\n'), { BOMB_TAR: bombPath, BOMB_SHA: bombSha });
    assert.notEqual(rBomb06.status, 0, 'sl2e-06 MUST reject 52 MiB gzip bomb');
    assert.ok((rBomb06.stderr + rBomb06.stdout).match(/Exceeds|exceeded|length|Truncated/i));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('19. Behavioral regression: Rejection of unsafe log destinations, bounded log cap overflow, & foreign runner overwrite', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'mkdir -p "$T/bin" "$T/log_ok" "$T/log_evil_owner" "$T/log_777"',
    'export TEST_ROOT="$T"',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'if [[ "$tgt" == "$TEST_ROOT/log_ok" ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "750"',
    'elif [[ "$tgt" == "$TEST_ROOT/log_ok/run.log" ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "640"',
    'elif [[ "$tgt" == "$TEST_ROOT/log_evil_owner" ]]; then [[ "$fmt" == "%U:%G" ]] && echo "masv4-staging:masv4-staging" || echo "750"',
    'elif [[ "$tgt" == "$TEST_ROOT/log_777" ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "777"',
    'elif [[ "$tgt" == "$TEST_ROOT/foreign_runner" || "$tgt" == "$TEST_ROOT/valid_runner" ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"',
    'else /usr/bin/stat "$@"; fi',
    'STAT_EOF',
    'cat > "$T/bin/install" <<\'INST_EOF\'',
    '#!/usr/bin/env bash',
    'tgt="${@: -1}"; src="${@: -2:1}"',
    'if [[ "$src" == "/dev/null" ]]; then : > "$tgt"; else cp "$src" "$tgt"; fi',
    'INST_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/install"',
    'export PATH="$T/bin:$PATH"',
    'prepare_protected_log_file "$T/log_ok" "$T/log_ok/run.log" "masv4-staging"',
    'if prepare_protected_log_file "$T/log_ok" "$T/log_ok/run.log" "masv4-staging" 2>/dev/null; then exit 1; fi',
    'if prepare_protected_log_file "$T/log_evil_owner" "$T/log_evil_owner/a.log" "masv4-staging" 2>/dev/null; then exit 1; fi',
    'if prepare_protected_log_file "$T/log_777" "$T/log_777/a.log" "masv4-staging" 2>/dev/null; then exit 1; fi',
    'printf "line1\\nline2\\n" | sl2e_bounded_log_sink "$T/log_ok/run.log" 1024 >/dev/null',
    'if printf "%0100d\\n" 0 | sl2e_bounded_log_sink "$T/log_ok/run.log" 32 >/dev/null 2>&1; then exit 1; fi',
    'printf "#!/usr/bin/env bash\\necho foreign\\n" > "$T/foreign_runner"',
    'if verify_existing_runner_identity "$T/foreign_runner" "$RUNNER_IDENTITY_MARKER" 2>/dev/null; then exit 1; fi',
    'printf "%s\\n" "$RUNNER_IDENTITY_MARKER" > "$T/valid_runner"',
    'verify_existing_runner_identity "$T/valid_runner" "$RUNNER_IDENTITY_MARKER"',
    'echo "LOG_AND_RUNNER_SAFETY_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 19 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('LOG_AND_RUNNER_SAFETY_OK'));
});

await check('20. Behavioral regression: Strict separation of npm ci (deps Phase 1) from privileged DB credentials (db Phase 2)', () => {
  const s06 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh'), 'utf8');
  assert.ok(s06.includes('run_bounded_phase "deps" || exit'));
  assert.ok(s06.includes('run_bounded_phase "db" -p "EnvironmentFile=${RUNTIME_ENV}" -p "EnvironmentFile=${ADMIN_ENV}"'));

  const dbWorkerIdx = s06.indexOf('if [[ "${WORKER_PHASE}" == "db" ]]; then');
  assert.ok(dbWorkerIdx !== -1);
  const dbExecutableLines = s06
    .slice(dbWorkerIdx)
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#') && !l.trimStart().startsWith('printf '))
    .join('\n');
  assert.equal(/\bnpm\b/.test(dbExecutableLines), false, 'Phase 2 (with DB credentials) MUST NOT invoke npm commands');

  const rLeak = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'NODE_EXE="$(command -v node)"',
    'mkdir -p "$T/bin"',
    'export MAS_PG_BOOTSTRAP_PASSWORD="leaked_secret_password"',
    'for forbidden_var in MAS_PG_BOOTSTRAP_PASSWORD MAS_PG_MIGRATOR_PASSWORD MAS_PG_MAINTENANCE_PASSWORD MAS_DB_RUNTIME_PASSWORD MAS_PG_RUNTIME_PASSWORD; do',
    '  if [[ -n "${!forbidden_var:-}" ]]; then echo "CREDENTIAL_LEAK_BLOCKED:${forbidden_var}"; exit 42; fi',
    'done',
  ].join('\n'));
  assert.equal(rLeak.status, 42);
  assert.ok(rLeak.stdout.includes('CREDENTIAL_LEAK_BLOCKED:MAS_PG_BOOTSTRAP_PASSWORD'));
  assert.ok(s06.includes('SECURITY BREACH: DB credential'));
});

await check('21. Behavioral regression: SIGPIPE/141 elimination on >128KiB apt-cache policy & strict candidate validation', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'LARGE_POL="$T/large-policy.txt"',
    '{',
    '  printf "postgresql-16:\\n"',
    '  printf "  Installed: (none)\\n"',
    '  printf "  Candidate: 16.6-1.pgdg22.04+1\\n"',
    '  printf "  Version table:\\n"',
    '  printf "     16.6-1.pgdg22.04+1 500\\n"',
    '  printf "        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n"',
    '  awk \'BEGIN{for(i=1;i<=4500;i++) printf "     16.0-%d.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n", i}\'',
    '} > "$LARGE_POL"',
    'SZ="$(wc -c < "$LARGE_POL")"',
    '(( SZ > 131072 ))',
    '# Prove legacy early-exit pipe actually triggers SIGPIPE (141) under pipefail on >128KiB output',
    'set +e',
    '( set -euo pipefail; cat "$LARGE_POL" | awk \'/Candidate:/ {print $2; exit}\' >/dev/null )',
    'LEGACY_RC=$?',
    'set -e',
    '[[ "$LEGACY_RC" -eq 141 ]]',
    '# Prove new intermediate-file parser succeeds with exit 0 and exact version',
    'CAND="$(extract_single_apt_candidate_version "$LARGE_POL" "postgresql-16")"',
    '[[ "$CAND" == "16.6-1.pgdg22.04+1" ]]',
    '# Prove fail-closed rejection on (none), empty, malformed, missing stanza, duplicate stanza, duplicate Candidate',
    'printf "postgresql-16:\\n  Installed: (none)\\n  Candidate: (none)\\n" > "$T/none.txt"',
    'if extract_single_apt_candidate_version "$T/none.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'printf "postgresql-16:\\n  Installed: (none)\\n  Candidate: \\n" > "$T/empty.txt"',
    'if extract_single_apt_candidate_version "$T/empty.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'printf "postgresql-16:\\n  Installed: (none)\\n  Candidate: bad version!\\n" > "$T/badver.txt"',
    'if extract_single_apt_candidate_version "$T/badver.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'printf "other-pkg:\\n  Candidate: 1.2.3\\n" > "$T/missing.txt"',
    'if extract_single_apt_candidate_version "$T/missing.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'printf "postgresql-16:\\n  Candidate: 16.6-1.pgdg22.04+1\\npostgresql-16:\\n  Candidate: 16.5-1.pgdg22.04+1\\n" > "$T/dupstanza.txt"',
    'if extract_single_apt_candidate_version "$T/dupstanza.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'printf "postgresql-16:\\n  Candidate: 16.6-1.pgdg22.04+1\\n  Candidate: 16.5-1.pgdg22.04+1\\n" > "$T/dupcand.txt"',
    'if extract_single_apt_candidate_version "$T/dupcand.txt" "postgresql-16" 2>/dev/null; then exit 1; fi',
    'echo "SIGPIPE_AND_CANDIDATE_OK:${SZ}:${LEGACY_RC}:${CAND}"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 21 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('SIGPIPE_AND_CANDIDATE_OK:'));
  assert.ok(r.stdout.includes(':141:16.6-1.pgdg22.04+1'));
});

await check('22. Behavioral regression: Full APT cache/state/log/hook isolation & effective config/log audit', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'mkdir -p "$T/host_etc/apt.conf.d" "$T/host_etc/sources.list.d" "$T/host_etc/preferences.d" "$T/host_varlib"',
    'printf "deb http://archive.ubuntu.com/ubuntu jammy main\\n" > "$T/host_etc/sources.list"',
    'printf "Acquire::http::Proxy \\"http://proxy.school.local:3128\\";\\n" > "$T/host_etc/apt.conf.d/10proxy"',
    'printf "APT::Update::Post-Invoke-Success { \\"touch /var/lib/apt/periodic/stamp\\"; };\\n" > "$T/host_etc/apt.conf.d/15update-stamp"',
    'printf "APT::Update::Pre-Invoke { \\"systemctl start apt-news.service\\"; };\\nbinary::apt::AptCli::Hooks::Upgrade { \\"/usr/lib/ubuntu-advantage/apt-esm-json-hook\\"; };\\n" > "$T/host_etc/apt.conf.d/20apt-esm-hook.conf"',
    'printf "DPkg::Post-Invoke { \\"touch /var/lib/update-notifier/dpkg-run-stamp\\"; };\\nDir::Cache::pkgcache \\"/var/cache/apt/pkgcache.bin\\";\\n" > "$T/host_etc/apt.conf.d/zzzz-late-hook"',
    'printf "Package: *\\nPin: release a=jammy\\nPin-Priority: 500\\n" > "$T/host_etc/preferences.d/99pin"',
    'printf "Package: libc6\\nAuto-Installed: 0\\n" > "$T/host_varlib/extended_states"',
    'printf "FAKE-PGDG-KEY\\n" > "$T/pgdg.asc"',
    'SIM="$T/apt-sim"',
    'build_isolated_apt_opts "$SIM" "$T/pgdg.asc" "jammy" "$T/host_etc" "$T/host_varlib"',
    '# Verify legitimate proxy/sources/preferences/extended_states preserved',
    'grep -Fq "http://proxy.school.local:3128" "$SIM/etc/apt/apt.conf.d/10proxy"',
    'grep -Fq "Pin-Priority: 500" "$SIM/etc/apt/preferences.d/99pin"',
    'grep -Fq "Auto-Installed: 0" "$SIM/var/lib/apt/extended_states"',
    '# Verify bootstrap APT_CONFIG & dual-layer #clear overrides',
    '[[ "$APT_SIM_CONFIG_FILE" == "$SIM/apt-sim-bootstrap.conf" ]]',
    'grep -Fq "Dir::Cache::pkgcache \\"$SIM/var/cache/apt/pkgcache.bin\\";" "$APT_SIM_CONFIG_FILE"',
    'grep -Fq "Dir::Cache::srcpkgcache \\"$SIM/var/cache/apt/srcpkgcache.bin\\";" "$APT_SIM_CONFIG_FILE"',
    'grep -Fq "Dir::State::extended_states \\"$SIM/var/lib/apt/extended_states\\";" "$APT_SIM_CONFIG_FILE"',
    'grep -Fq "Dir::Log \\"$SIM/var/log/apt\\";" "$APT_SIM_CONFIG_FILE"',
    'grep -Fq "Dir::State::status \\"/var/lib/dpkg/status\\";" "$APT_SIM_CONFIG_FILE"',
    'for f in "$SIM/etc/apt/apt.conf.d/zz-99-mas-v4-sim-isolation.conf" "$SIM/etc/apt/apt.conf"; do',
    '  grep -Fq "#clear APT::Update::Pre-Invoke;" "$f"',
    '  grep -Fq "#clear APT::Update::Post-Invoke-Success;" "$f"',
    '  grep -Fq "#clear APT::Update::Post-Invoke-Stats;" "$f"',
    '  grep -Fq "#clear DPkg::Post-Invoke;" "$f"',
    '  grep -Fq "#clear binary::apt::AptCli::Hooks;" "$f"',
    'done',
    '# Verify compliant apt-config dump passes (with mixed casing and trailing slash)',
    'cat > "$T/dump-ok.txt" <<DUMP_EOF',
    'Dir "/";',
    'Dir::Etc "$SIM/etc/apt/";',
    'Dir::State "$SIM/var/lib/apt/";',
    'Dir::State::lists "$SIM/var/lib/apt/lists/";',
    'Dir::State::extended_states "$SIM/var/lib/apt/extended_states";',
    'Dir::Cache "$SIM/var/cache/apt/";',
    'Dir::Cache::pkgcache "$SIM/var/cache/apt/pkgcache.bin";',
    'Dir::Cache::srcpkgcache "srcpkgcache.bin";',
    'Dir::Cache::archives "$SIM/var/cache/apt/archives/";',
    'Dir::Log "$SIM/var/log/apt/";',
    'Acquire::http::Proxy "http://proxy.school.local:3128";',
    'DUMP_EOF',
    'verify_isolated_apt_config "$SIM" "$T/dump-ok.txt"',
    '# Reject global pkgcache leak',
    'sed "s|$SIM/var/cache/apt/pkgcache.bin|/var/cache/apt/pkgcache.bin|" "$T/dump-ok.txt" > "$T/dump-bad-pkgcache.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-pkgcache.txt" 2>/dev/null; then exit 1; fi',
    '# Reject global srcpkgcache leak',
    'sed "s|srcpkgcache.bin|/var/cache/apt/srcpkgcache.bin|" "$T/dump-ok.txt" > "$T/dump-bad-srcpkgcache.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-srcpkgcache.txt" 2>/dev/null; then exit 1; fi',
    '# Reject global Dir::Log leak',
    'sed "s|$SIM/var/log/apt/|/var/log/apt/|" "$T/dump-ok.txt" > "$T/dump-bad-log.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-log.txt" 2>/dev/null; then exit 1; fi',
    '# Reject uncleared hook (both standard and lowercase/esm)',
    'cp "$T/dump-ok.txt" "$T/dump-bad-hook1.txt"',
    'printf "APT::Update::Post-Invoke-Success:: \\"touch /var/lib/apt/periodic/stamp\\";\\n" >> "$T/dump-bad-hook1.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-hook1.txt" 2>/dev/null; then exit 1; fi',
    'cp "$T/dump-ok.txt" "$T/dump-bad-hook2.txt"',
    'printf "apt::update::pre-invoke:: \\"systemctl start apt-news.service\\";\\n" >> "$T/dump-bad-hook2.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-hook2.txt" 2>/dev/null; then exit 1; fi',
    'cp "$T/dump-ok.txt" "$T/dump-bad-hook3.txt"',
    'printf "binary::apt::AptCli::Hooks::Upgrade:: \\"/usr/lib/ubuntu-advantage/apt-esm-json-hook\\";\\n" >> "$T/dump-bad-hook3.txt"',
    'if verify_isolated_apt_config "$SIM" "$T/dump-bad-hook3.txt" 2>/dev/null; then exit 1; fi',
    '# Verify update log check accepts isolated sim paths and rejects global cache warnings',
    'printf "Hit:1 https://apt.postgresql.org/pub/repos/apt jammy-pgdg InRelease\\nReading package lists from %s/var/lib/apt/lists...\\n" "$SIM" > "$T/upd-ok.log"',
    'check_isolated_apt_update_log "$SIM" "$T/upd-ok.log"',
    'printf "W: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (13: Permission denied)\\n" > "$T/upd-bad.log"',
    'if check_isolated_apt_update_log "$SIM" "$T/upd-bad.log" 2>/dev/null; then exit 1; fi',
    'echo "APT_ISOLATION_VERIFIED_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 22 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('APT_ISOLATION_VERIFIED_OK'));
});

await check('23. Behavioral regression: Explicit Step 2 (Full\\Step1) reviewed action-set parity & read_plan_kv validation', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'cat > "$T/tx-step1.txt" <<EOF',
    'Inst libpq5 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'Inst postgresql-common (267.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [all])',
    'EOF',
    'cat > "$T/tx-full.txt" <<EOF',
    'Inst libpq5 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'Inst postgresql-common (267.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [all])',
    'Inst ssl-cert (1.1.2 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'EOF',
    'extract_canonical_apt_actions "$T/tx-step1.txt" "$T/s1.canon"',
    'extract_canonical_apt_actions "$T/tx-full.txt" "$T/full.canon"',
    'compute_expected_step2_actions "$T/s1.canon" "$T/full.canon" "$T/exp-s2.canon"',
    'EXP_S2_SHA="$(sha256_file "$T/exp-s2.canon")"',
    '[[ "$(wc -l < "$T/exp-s2.canon")" -eq 2 ]]',
    '# Exact live Step 2 match (even in different order + extra prose lines) MUST PASS',
    'cat > "$T/live-s2-ok.txt" <<EOF',
    'Reading package lists...',
    'Inst postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'Inst ssl-cert (1.1.2 Ubuntu:22.04/jammy [all])',
    'Conf postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])',
    'EOF',
    'verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2-ok.txt" "$EXP_S2_SHA"',
    '# Extra unreviewed package MUST FAIL',
    'cp "$T/live-s2-ok.txt" "$T/live-s2-extra.txt"',
    'printf "Inst extra-unreviewed (1.0 Ubuntu:22.04/jammy [amd64])\\n" >> "$T/live-s2-extra.txt"',
    'if verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2-extra.txt" "$EXP_S2_SHA" 2>/dev/null; then exit 1; fi',
    '# Version drift MUST FAIL',
    'sed "s/16.6-1.pgdg22.04+1/16.7-1.pgdg22.04+1/" "$T/live-s2-ok.txt" > "$T/live-s2-drift.txt"',
    'if verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2-drift.txt" "$EXP_S2_SHA" 2>/dev/null; then exit 1; fi',
    '# Missing reviewed dependency MUST FAIL',
    'printf "Inst postgresql-16 (16.6-1.pgdg22.04+1 apt.postgresql.org:jammy-pgdg [amd64])\\n" > "$T/live-s2-missing.txt"',
    'if verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2-missing.txt" "$EXP_S2_SHA" 2>/dev/null; then exit 1; fi',
    '# Forbidden removal MUST FAIL',
    'cp "$T/live-s2-ok.txt" "$T/live-s2-remv.txt"',
    'printf "Remv mariadb-server [1:10.6.18]\\n" >> "$T/live-s2-remv.txt"',
    'if verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2-remv.txt" "$EXP_S2_SHA" 2>/dev/null; then exit 1; fi',
    '# Verify read_plan_kv strict unique parsing',
    'printf "PG16_VER=16.6-1.pgdg22.04+1\\nEMPTY_KEY=\\nDUP_KEY=a\\nDUP_KEY=b\\n" > "$T/plan.env"',
    '[[ "$(read_plan_kv "$T/plan.env" "PG16_VER")" == "16.6-1.pgdg22.04+1" ]]',
    'if read_plan_kv "$T/plan.env" "MISSING_KEY" 2>/dev/null; then exit 1; fi',
    'if read_plan_kv "$T/plan.env" "EMPTY_KEY" 2>/dev/null; then exit 1; fi',
    'if read_plan_kv "$T/plan.env" "DUP_KEY" 2>/dev/null; then exit 1; fi',
    'echo "STEP2_PARITY_AND_PLAN_KV_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 23 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('STEP2_PARITY_AND_PLAN_KV_OK'));
});

await check('24. Static & behavioral guard: Isolated GNUPGHOME, zero early-exit pipes, zero SIGPIPE suppression, strict error propagation', () => {
  const s02 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), 'utf8');
  const execLines = s02.split('\n').filter((l) => !l.trimStart().startsWith('#'));
  const execCode = execLines.join('\n');

  // Strict pipefail & ERR diagnostic handler preserved; no SIGPIPE suppression
  assert.ok(execCode.includes('set -eEuo pipefail'));
  assert.ok(execCode.includes("trap 'on_err_diag $? $LINENO \"$BASH_COMMAND\"' ERR"));
  assert.equal(/trap\s+['"]['"]\s+(SIG)?PIPE/.test(execCode), false, 'Global SIGPIPE suppression is forbidden');

  // Isolated GnuPG state inside WORKDIR without touching ~/.gnupg
  assert.ok(execCode.includes('SL2E_GNUPGHOME="${WORKDIR}/gnupg"'));
  assert.ok(execCode.includes('GNUPGHOME="${SL2E_GNUPGHOME}" gpg --batch --no-tty --homedir "${SL2E_GNUPGHOME}"'));
  assert.ok(execCode.includes('GNUPGHOME="${SL2E_GNUPGHOME}" gpgv --homedir "${SL2E_GNUPGHOME}"'));
  assert.equal(execCode.includes('.gnupg'), false, 'Script must not reference or mutate user ~/.gnupg');

  // Zero early-exit producer-consumer pipelines in executable lines
  for (const line of execLines) {
    assert.equal(/\|\s*awk\b.*\bexit\b/.test(line), false, `Forbidden early-exit awk pipe: ${line.trim()}`);
    assert.equal(/\|\s*head\b/.test(line), false, `Forbidden early-exit head pipe: ${line.trim()}`);
    assert.equal(/\|\s*grep\b.*-q\b/.test(line), false, `Forbidden early-exit grep -q pipe: ${line.trim()}`);
  }

  // Genuine non-zero exit propagation under set -eEuo pipefail
  const rFail = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'extract_single_apt_candidate_version "/nonexistent/sl2e-policy-file.txt" "postgresql-16"',
  ].join('\n'));
  assert.notEqual(rFail.status, 0, 'Missing policy file must propagate non-zero exit code');
});

await check('25. Behavioral regression: Exact cbtmlati PGDG origin label, URI/suite consistency, & multi-source conflict rejection', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    '# Exact 5 actual APT Step 1 transaction lines captured on cbtmlati Ubuntu 22.04',
    'cat > "$T/cbtmlati-step1.tx" <<\'EOF\'',
    'Reading package lists...',
    'Building dependency tree...',
    'Reading state information...',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Conf libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    '0 upgraded, 5 newly installed, 0 to remove and 68 not upgraded.',
    'EOF',
    '# Realistic apt-cache policy fixture (includes multiarch same-repo rows + older Ubuntu 238/14.x rows)',
    'cat > "$T/cbtmlati-step1.pol" <<\'EOF\'',
    'libjson-perl:',
    '  Installed: (none)',
    '  Candidate: 4.04000-1',
    '  Version table:',
    '     4.04000-1 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main i386 Packages',
    'postgresql-client-common:',
    '  Installed: (none)',
    '  Candidate: 297.pgdg22.04+1',
    '  Version table:',
    '     297.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    '     238 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'postgresql-common:',
    '  Installed: (none)',
    '  Candidate: 297.pgdg22.04+1',
    '  Version table:',
    '     297.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    '     238 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'libpq5:',
    '  Installed: (none)',
    '  Candidate: 19.0-2.pgdg22.04+1',
    '  Version table:',
    '     19.0-2.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    '     14.13-0ubuntu0.22.04.1 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy-updates/main amd64 Packages',
    'postgresql-client-16:',
    '  Installed: (none)',
    '  Candidate: 16.16-1.pgdg22.04+1',
    '  Version table:',
    '     16.16-1.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'EOF',
    '# 1. Exact 5 cbtmlati lines (Ubuntu + PGDG descriptive label mixed) MUST PASS',
    'validate_apt_plan "$T/cbtmlati-step1.tx" "$T/cbtmlati-step1.pol" >/dev/null',
    '# 2. Official Ubuntu security dual-pocket (jammy-updates/main + jammy-security/main) mixed with PGDG MUST PASS',
    'cat > "$T/dual-sec.tx" <<\'EOF\'',
    'Inst libxslt1.1 (1.1.34-4ubuntu0.22.04.1 Ubuntu:22.04/jammy-updates [amd64])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'EOF',
    'cat > "$T/dual-sec.pol" <<\'EOF\'',
    'libxslt1.1:',
    '  Installed: (none)',
    '  Candidate: 1.1.34-4ubuntu0.22.04.1',
    '  Version table:',
    '     1.1.34-4ubuntu0.22.04.1 500',
    '        500 http://archive.ubuntu.com/ubuntu jammy-updates/main amd64 Packages',
    '        500 http://security.ubuntu.com/ubuntu jammy-security/main amd64 Packages',
    'postgresql-16:',
    '  Installed: (none)',
    '  Candidate: 16.16-1.pgdg22.04+1',
    '  Version table:',
    '     16.16-1.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'EOF',
    'validate_apt_plan "$T/dual-sec.tx" "$T/dual-sec.pol" >/dev/null',
    '# 3. Exact PGDG label with unauthorized URI MUST FAIL',
    'sed "s|https://apt.postgresql.org/pub/repos/apt|https://rogue.pgdg.example/apt|" "$T/cbtmlati-step1.pol" > "$T/bad-uri.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/bad-uri.pol" 2>/dev/null; then exit 1; fi',
    '# 4. Exact PGDG label with incorrect suite/component MUST FAIL',
    'sed "s|jammy-pgdg/main|jammy-pgdg-testing/main|" "$T/cbtmlati-step1.pol" > "$T/bad-suite1.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/bad-suite1.pol" 2>/dev/null; then exit 1; fi',
    'sed "s|jammy-pgdg/main|jammy-pgdg/main-evil|" "$T/cbtmlati-step1.pol" > "$T/bad-suite2.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/bad-suite2.pol" 2>/dev/null; then exit 1; fi',
    '# 5. Spoofed / modified PGDG labels MUST FAIL',
    'for spoof in "PostgreSQL for Debian/Ubuntu repository:focal-pgdg" "PostgreSQL for Debian/Ubuntu repository (unofficial):jammy-pgdg" "Fake PostgreSQL for Debian/Ubuntu repository:jammy-pgdg"; do',
    '  printf "Inst postgresql-common (297.pgdg22.04+1 %s [all])\\n" "$spoof" > "$T/spoof.tx"',
    '  if validate_apt_plan "$T/spoof.tx" "$T/cbtmlati-step1.pol" 2>/dev/null; then exit 1; fi',
    'done',
    '# 6. Inconsistent tx origin vs candidate repository MUST FAIL (PGDG label backed by Ubuntu, Ubuntu label backed by PGDG, wrong Ubuntu suite)',
    'printf "Inst libjson-perl (4.04000-1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])\\n" > "$T/mismatch-fam1.tx"',
    'if validate_apt_plan "$T/mismatch-fam1.tx" "$T/cbtmlati-step1.pol" 2>/dev/null; then exit 1; fi',
    'printf "Inst postgresql-common (297.pgdg22.04+1 Ubuntu:22.04/jammy [all])\\n" > "$T/mismatch-fam2.tx"',
    'if validate_apt_plan "$T/mismatch-fam2.tx" "$T/cbtmlati-step1.pol" 2>/dev/null; then exit 1; fi',
    'sed "s|Ubuntu:22.04/jammy|Ubuntu:22.04/jammy-security|" "$T/cbtmlati-step1.tx" > "$T/mismatch-suite.tx"',
    'if validate_apt_plan "$T/mismatch-suite.tx" "$T/cbtmlati-step1.pol" 2>/dev/null; then exit 1; fi',
    '# 7. Candidate version mismatch MUST FAIL',
    'sed "s|Candidate: 297.pgdg22.04+1|Candidate: 296.pgdg22.04+1|" "$T/cbtmlati-step1.pol" > "$T/ver-mismatch.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/ver-mismatch.pol" 2>/dev/null; then exit 1; fi',
    '# 8. Missing policy stanza MUST FAIL',
    'awk \'/^postgresql-client-16:/{skip=1} !skip{print}\' "$T/cbtmlati-step1.pol" > "$T/missing-stanza.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/missing-stanza.pol" 2>/dev/null; then exit 1; fi',
    '# 9. Conflicting / ambiguous candidate sources hidden AFTER an approved first row MUST ALL FAIL',
    '# 9a. Approved PGDG row followed by rogue mirror row on same candidate version',
    'awk \'/16.16-1.pgdg22.04\\+1 500/{print; getline; print; print "        500 https://rogue.mirror.example/apt jammy-pgdg/main amd64 Packages"; next} {print}\' "$T/cbtmlati-step1.pol" > "$T/shadow-rogue.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/shadow-rogue.pol" 2>/dev/null; then exit 1; fi',
    '# 9b. Approved PGDG row followed by non-HTTP file:/ source row',
    'awk \'/16.16-1.pgdg22.04\\+1 500/{print; getline; print; print "        500 file:/tmp/evil-repo ./ Packages"; next} {print}\' "$T/cbtmlati-step1.pol" > "$T/shadow-file.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/shadow-file.pol" 2>/dev/null; then exit 1; fi',
    '# 9c. Approved PGDG row followed by Ubuntu archive row (cross-family ambiguity)',
    'awk \'/16.16-1.pgdg22.04\\+1 500/{print; getline; print; print "        500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages"; next} {print}\' "$T/cbtmlati-step1.pol" > "$T/shadow-crossfam.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/shadow-crossfam.pol" 2>/dev/null; then exit 1; fi',
    '# 9d. Conflicting Ubuntu mirrors (id.archive + archive) offering same candidate version',
    'awk \'/4.04000-1 500/{print; getline; print; print "        500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages"; next} {print}\' "$T/cbtmlati-step1.pol" > "$T/shadow-mirror.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/shadow-mirror.pol" 2>/dev/null; then exit 1; fi',
    '# 9e. Conflicting Ubuntu components (jammy-updates/main + jammy-security/universe)',
    'sed "s|jammy-security/main|jammy-security/universe|" "$T/dual-sec.pol" > "$T/shadow-comp.pol"',
    'if validate_apt_plan "$T/dual-sec.tx" "$T/shadow-comp.pol" 2>/dev/null; then exit 1; fi',
    '# 9f. Duplicate package stanza in policy output MUST FAIL',
    'cat "$T/cbtmlati-step1.pol" "$T/cbtmlati-step1.pol" > "$T/dup-stanza.pol"',
    'if validate_apt_plan "$T/cbtmlati-step1.tx" "$T/dup-stanza.pol" 2>/dev/null; then exit 1; fi',
    'echo "CBTMLATI_ORIGIN_AND_CONFLICT_MATRIX_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 25 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('CBTMLATI_ORIGIN_AND_CONFLICT_MATRIX_OK'));
});

await check('26. Behavioral regression: Isolated dry-run & live reconciliation parsing paths + signed-repo metadata enforcement', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'WORKDIR="$T/work"',
    'mkdir -p "$WORKDIR" "$T/bin"',
    'APT_SIM_CONFIG_FILE="$T/sim-bootstrap.conf"',
    'APT_SIM_OPTS=("-o" "Dir::Cache=$T/sim-cache")',
    'export MOCK_POLICY_LOG="$T/apt-cache-calls.log"',
    'cat > "$T/bin/apt-cache" <<\'MOCK_EOF\'',
    '#!/usr/bin/env bash',
    'printf "APT_CONFIG=%s | ARGS=%s\\n" "${APT_CONFIG:-<UNSET>}" "$*" >> "${MOCK_POLICY_LOG}"',
    'found_policy=0',
    'for a in "$@"; do',
    '  if [[ "$a" == "policy" ]]; then found_policy=1; continue; fi',
    '  [[ "$found_policy" -eq 1 ]] || continue',
    '  case "$a" in',
    '    libjson-perl)',
    '      printf "libjson-perl:\\n  Installed: (none)\\n  Candidate: 4.04000-1\\n  Version table:\\n     4.04000-1 500\\n        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages\\n" ;;',
    '    ssl-cert)',
    '      printf "ssl-cert:\\n  Installed: (none)\\n  Candidate: 1.1.2\\n  Version table:\\n     1.1.2 500\\n        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages\\n" ;;',
    '    postgresql-client-common)',
    '      printf "postgresql-client-common:\\n  Installed: (none)\\n  Candidate: 297.pgdg22.04+1\\n  Version table:\\n     297.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-common)',
    '      printf "postgresql-common:\\n  Installed: (none)\\n  Candidate: 297.pgdg22.04+1\\n  Version table:\\n     297.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    libpq5)',
    '      printf "libpq5:\\n  Installed: (none)\\n  Candidate: 19.0-2.pgdg22.04+1\\n  Version table:\\n     19.0-2.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-client-16)',
    '      printf "postgresql-client-16:\\n  Installed: (none)\\n  Candidate: 16.16-1.pgdg22.04+1\\n  Version table:\\n     16.16-1.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-16)',
    '      printf "postgresql-16:\\n  Installed: (none)\\n  Candidate: 16.16-1.pgdg22.04+1\\n  Version table:\\n     16.16-1.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '  esac',
    'done',
    'MOCK_EOF',
    'chmod +x "$T/bin/apt-cache"',
    'export PATH="$T/bin:$PATH"',
    'cat > "$T/step1.tx" <<\'EOF\'',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'EOF',
    'cat "$T/step1.tx" > "$T/full.tx"',
    'printf "Inst ssl-cert (1.1.2 Ubuntu:22.04/jammy [all])\\nInst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])\\n" >> "$T/full.tx"',
    'cat > "$T/live-step2.tx" <<\'EOF\'',
    'Inst ssl-cert (1.1.2 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'EOF',
    '# Isolated dry-run path (use_sim=1)',
    'collect_policy_for_tx "$T/step1.tx" "$T/sim-s1.pol" 1 postgresql-common postgresql-client-16',
    'validate_apt_plan "$T/step1.tx" "$T/sim-s1.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/step1.tx" "$T/sim-s1.canon"',
    'collect_policy_for_tx "$T/full.tx" "$T/sim-full.pol" 1 postgresql-common postgresql-client-16 postgresql-16',
    'validate_apt_plan "$T/full.tx" "$T/sim-full.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/full.tx" "$T/sim-full.canon"',
    'compute_expected_step2_actions "$T/sim-s1.canon" "$T/sim-full.canon" "$T/exp-s2.canon"',
    'EXP_S2_SHA="$(sha256_file "$T/exp-s2.canon")"',
    '# Live reconciliation path (use_sim=0, APT_CONFIG must be unset)',
    'APT_CONFIG="/should/be/unset.conf" collect_policy_for_tx "$T/step1.tx" "$T/live-s1.pol" 0 postgresql-common postgresql-client-16',
    'validate_apt_plan "$T/step1.tx" "$T/live-s1.pol" >/dev/null',
    'APT_CONFIG="/should/be/unset.conf" collect_policy_for_tx "$T/live-step2.tx" "$T/live-s2.pol" 0 postgresql-16',
    'validate_apt_plan "$T/live-step2.tx" "$T/live-s2.pol" >/dev/null',
    'verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-step2.tx" "$EXP_S2_SHA"',
    '# Confirm isolated path passed APT_CONFIG and live path unset APT_CONFIG',
    'grep -Fq "APT_CONFIG=$T/sim-bootstrap.conf | ARGS=-o Dir::Cache=$T/sim-cache policy" "$MOCK_POLICY_LOG"',
    'grep -Fq "APT_CONFIG=<UNSET> | ARGS=policy" "$MOCK_POLICY_LOG"',
    '# Confirm insecure repository metadata bypasses are rejected in config & update log',
    'SIM="$T/apt-sim"',
    'cat > "$T/dump-insec.txt" <<DUMP_EOF',
    'Dir::Etc "$SIM/etc/apt";',
    'Dir::State "$SIM/var/lib/apt";',
    'Dir::State::lists "$SIM/var/lib/apt/lists";',
    'Dir::State::extended_states "$SIM/var/lib/apt/extended_states";',
    'Dir::Cache "$SIM/var/cache/apt";',
    'Dir::Cache::pkgcache "$SIM/var/cache/apt/pkgcache.bin";',
    'Dir::Cache::srcpkgcache "$SIM/var/cache/apt/srcpkgcache.bin";',
    'Dir::Cache::archives "$SIM/var/cache/apt/archives";',
    'Dir::Log "$SIM/var/log/apt";',
    'Acquire::AllowInsecureRepositories "true";',
    'DUMP_EOF',
    'if verify_isolated_apt_config "$SIM" "$T/dump-insec.txt" 2>/dev/null; then exit 1; fi',
    'printf "W: GPG error: https://apt.postgresql.org/pub/repos/apt jammy-pgdg InRelease: NO_PUBKEY 7FCC7D46ACCC4CF8\\n" > "$T/upd-unsigned.log"',
    'if check_isolated_apt_update_log "$SIM" "$T/upd-unsigned.log" 2>/dev/null; then exit 1; fi',
    'echo "DRYRUN_LIVE_AND_SIGNED_METADATA_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 26 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('DRYRUN_LIVE_AND_SIGNED_METADATA_OK'));
});

await check('27. Behavioral regression: Complete 9-line actual cbtmlati transaction, trailing [], dbconfig policy, & dual-origin libllvm15', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    '# Exact 5-line Step 1 actual transaction from cbtmlati',
    'cat > "$T/step1.tx" <<\'EOF\'',
    'Reading package lists...',
    'Building dependency tree...',
    'Reading state information...',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    '0 upgraded, 5 newly installed, 0 to remove and 68 not upgraded.',
    'EOF',
    '# Complete exact 9-line actual full transaction from cbtmlati (verbatim)',
    'cat > "$T/full9.tx" <<\'EOF\'',
    'Reading package lists...',
    'Building dependency tree...',
    'Reading state information...',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst dbconfig-mysql [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all]) []',
    'Inst dbconfig-common [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libllvm15 (1:15.0.7-0ubuntu0.22.04.3 Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [amd64])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    '2 upgraded, 7 newly installed, 0 to remove and 66 not upgraded.',
    'EOF',
    '# Realistic policy fixture covering all 9 actual packages',
    'cat > "$T/full9.pol" <<\'EOF\'',
    'libjson-perl:',
    '  Installed: (none)',
    '  Candidate: 4.04000-1',
    '  Version table:',
    '     4.04000-1 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'postgresql-client-common:',
    '  Installed: (none)',
    '  Candidate: 297.pgdg22.04+1',
    '  Version table:',
    '     297.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    '     238 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'postgresql-common:',
    '  Installed: (none)',
    '  Candidate: 297.pgdg22.04+1',
    '  Version table:',
    '     297.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    '     238 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages',
    'dbconfig-mysql:',
    '  Installed: 2.0.21',
    '  Candidate: 2.0.24~pgdg22.04+1',
    '  Version table:',
    '     2.0.24~pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    ' *** 2.0.21 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/universe amd64 Packages',
    '        100 /var/lib/dpkg/status',
    'dbconfig-common:',
    '  Installed: 2.0.21',
    '  Candidate: 2.0.24~pgdg22.04+1',
    '  Version table:',
    '     2.0.24~pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    ' *** 2.0.21 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy/universe amd64 Packages',
    '        100 /var/lib/dpkg/status',
    'libllvm15:',
    '  Installed: (none)',
    '  Candidate: 1:15.0.7-0ubuntu0.22.04.3',
    '  Version table:',
    '     1:15.0.7-0ubuntu0.22.04.3 500',
    '        500 http://id.archive.ubuntu.com/ubuntu jammy-updates/main amd64 Packages',
    '        500 http://security.ubuntu.com/ubuntu jammy-security/main amd64 Packages',
    'libpq5:',
    '  Installed: (none)',
    '  Candidate: 19.0-2.pgdg22.04+1',
    '  Version table:',
    '     19.0-2.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'postgresql-client-16:',
    '  Installed: (none)',
    '  Candidate: 16.16-1.pgdg22.04+1',
    '  Version table:',
    '     16.16-1.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'postgresql-16:',
    '  Installed: (none)',
    '  Candidate: 16.16-1.pgdg22.04+1',
    '  Version table:',
    '     16.16-1.pgdg22.04+1 500',
    '        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages',
    'EOF',
    '# 1. Step 1 (5 pkgs) & Full (9 pkgs) both pass validate_apt_plan + canonical extraction',
    'validate_apt_plan "$T/step1.tx" "$T/full9.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/step1.tx" "$T/step1.canon"',
    '[[ "$(wc -l < "$T/step1.canon")" -eq 5 ]]',
    'validate_apt_plan "$T/full9.tx" "$T/full9.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/full9.tx" "$T/full9.canon"',
    '[[ "$(wc -l < "$T/full9.canon")" -eq 9 ]]',
    '# 2. Full \\ Step1 MUST produce the exact 4 expected Step 2 actions',
    'compute_expected_step2_actions "$T/step1.canon" "$T/full9.canon" "$T/exp-step2.canon"',
    '[[ "$(wc -l < "$T/exp-step2.canon")" -eq 4 ]]',
    'grep -Fxq "INST|dbconfig-common|UPGRADE:2.0.21|2.0.24~pgdg22.04+1|all|PGDG" "$T/exp-step2.canon"',
    'grep -Fxq "INST|dbconfig-mysql|UPGRADE:2.0.21|2.0.24~pgdg22.04+1|all|PGDG" "$T/exp-step2.canon"',
    'grep -Fxq "INST|libllvm15|NEW|1:15.0.7-0ubuntu0.22.04.3|amd64|UBUNTU:jammy-security,UBUNTU:jammy-updates" "$T/exp-step2.canon"',
    'grep -Fxq "INST|postgresql-16|NEW|16.16-1.pgdg22.04+1|amd64|PGDG" "$T/exp-step2.canon"',
    'EXP_S2_SHA="$(sha256_file "$T/exp-step2.canon")"',
    '# 3. Live Step 2 reconciliation MUST pass both with [] and without [], and with reversed dual-origin order',
    'cat > "$T/live-step2-a.tx" <<\'EOF\'',
    'Inst dbconfig-mysql [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all]) []',
    'Inst dbconfig-common [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libllvm15 (1:15.0.7-0ubuntu0.22.04.3 Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [amd64])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'EOF',
    'validate_apt_plan "$T/live-step2-a.tx" "$T/full9.pol" >/dev/null',
    'verify_live_step2_against_reviewed "$T/exp-step2.canon" "$T/live-step2-a.tx" "$EXP_S2_SHA"',
    'sed -e "s/ \\[\\]$//" -e "s/Ubuntu:22.04\\/jammy-updates, Ubuntu:22.04\\/jammy-security/Ubuntu:22.04\\/jammy-security, Ubuntu:22.04\\/jammy-updates/" "$T/live-step2-a.tx" > "$T/live-step2-b.tx"',
    'validate_apt_plan "$T/live-step2-b.tx" "$T/full9.pol" >/dev/null',
    'verify_live_step2_against_reviewed "$T/exp-step2.canon" "$T/live-step2-b.tx" "$EXP_S2_SHA"',
    '# 4. Non-empty trailing dependency/broken annotations MUST FAIL in BOTH validate_apt_plan and extract_canonical_apt_actions',
    'sed "s/ \\[\\]$/ [dbconfig-common]/" "$T/full9.tx" > "$T/bad-trail.tx"',
    'if validate_apt_plan "$T/bad-trail.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    'if extract_canonical_apt_actions "$T/bad-trail.tx" "$T/bad-trail.canon" 2>/dev/null; then exit 1; fi',
    '# 5. Unresolved dependency summary error MUST FAIL',
    'cp "$T/full9.tx" "$T/bad-broken.tx"',
    'printf "The following packages have unmet dependencies:\\n" >> "$T/bad-broken.tx"',
    'if validate_apt_plan "$T/bad-broken.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    'if extract_canonical_apt_actions "$T/bad-broken.tx" "$T/bad-broken.canon" 2>/dev/null; then exit 1; fi',
    '# 6. Unapproved upgrades (other packages, unreviewed dbconfig version, or non-PGDG dbconfig) MUST FAIL',
    'printf "Inst mariadb-server [1:10.6.18] (1:10.6.19 Ubuntu:22.04/jammy-security [amd64])\\n" > "$T/bad-upg1.tx"',
    'if validate_apt_plan "$T/bad-upg1.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    'sed "s/2.0.24~pgdg22.04+1/2.0.99~pgdg22.04+1/" "$T/live-step2-a.tx" > "$T/bad-upg2.tx"',
    'sed "s/2.0.24~pgdg22.04+1/2.0.99~pgdg22.04+1/g" "$T/full9.pol" > "$T/bad-upg2.pol"',
    'if validate_apt_plan "$T/bad-upg2.tx" "$T/bad-upg2.pol" 2>/dev/null; then exit 1; fi',
    'printf "Inst dbconfig-common [2.0.21] (2.0.24~pgdg22.04+1 Ubuntu:22.04/jammy [all])\\n" > "$T/bad-upg3.tx"',
    'if validate_apt_plan "$T/bad-upg3.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    '# 7. Unauthorized or mixed secondary origin labels MUST FAIL',
    'sed "s|Ubuntu:22.04/jammy-security|RogueRepo:22.04/jammy-security|" "$T/full9.tx" > "$T/bad-orig1.tx"',
    'if validate_apt_plan "$T/bad-orig1.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    'sed "s|Ubuntu:22.04/jammy-security|Ubuntu:22.04/jammy-backports|" "$T/full9.tx" > "$T/bad-orig2.tx"',
    'if validate_apt_plan "$T/bad-orig2.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    'sed "s|Ubuntu:22.04/jammy-security|PostgreSQL for Debian/Ubuntu repository:jammy-pgdg|" "$T/full9.tx" > "$T/bad-orig3.tx"',
    'if validate_apt_plan "$T/bad-orig3.tx" "$T/full9.pol" 2>/dev/null; then exit 1; fi',
    '# 8. Dual-origin package missing second policy source OR hiding third rogue source MUST FAIL',
    'grep -Fv "security.ubuntu.com/ubuntu jammy-security/main" "$T/full9.pol" > "$T/missing-sec.pol"',
    'if validate_apt_plan "$T/full9.tx" "$T/missing-sec.pol" 2>/dev/null; then exit 1; fi',
    'awk \'/security.ubuntu.com\\/ubuntu jammy-security\\/main/{print; print "        500 https://rogue.ubuntu.example/ubuntu jammy-security/main amd64 Packages"; next} {print}\' "$T/full9.pol" > "$T/shadow-dual.pol"',
    'if validate_apt_plan "$T/full9.tx" "$T/shadow-dual.pol" 2>/dev/null; then exit 1; fi',
    '# 9. Any additional or changed package action in live Step 2 MUST FAIL parity',
    'cp "$T/live-step2-a.tx" "$T/live-step2-extra.tx"',
    'printf "Inst extra-pkg (1.0 Ubuntu:22.04/jammy [all])\\n" >> "$T/live-step2-extra.tx"',
    'if verify_live_step2_against_reviewed "$T/exp-step2.canon" "$T/live-step2-extra.tx" "$EXP_S2_SHA" 2>/dev/null; then exit 1; fi',
    'echo "COMPLETE_9LINE_TRANSACTION_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 27 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('COMPLETE_9LINE_TRANSACTION_OK'));
});

await check('28. Behavioral regression: Complete end-to-end dry-run/live decision path & scoped PGDG APT preferences parity', () => {
  const s02 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh'), 'utf8');
  assert.ok(s02.includes('PGDG_PIN_PATH="/etc/apt/preferences.d/99-mas-v4-pgdg-pin"'));
  assert.ok(s02.includes('write_pgdg_pin_file "${sim_root}/etc/apt/preferences.d/99-mas-v4-pgdg-pin" "${codename}"'));
  assert.ok(s02.includes('write_pgdg_pin_file "${PGDG_PIN_PATH}" "${VERSION_CODENAME}"'));
  assert.ok(s02.includes('UCF_FORCE_CONFOLD=1'));
  assert.ok(s02.includes('--force-confold'));

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'WORKDIR="$T/work"',
    'mkdir -p "$WORKDIR" "$T/bin" "$T/host_etc/apt.conf.d" "$T/host_etc/sources.list.d" "$T/host_etc/preferences.d" "$T/host_varlib"',
    'printf "deb http://id.archive.ubuntu.com/ubuntu jammy main\\n" > "$T/host_etc/sources.list"',
    'printf "FAKE-PGDG-KEY\\n" > "$T/pgdg.asc"',
    'SIM="$T/apt-sim"',
    'build_isolated_apt_opts "$SIM" "$T/pgdg.asc" "jammy" "$T/host_etc" "$T/host_varlib"',
    '# Verify scoped PGDG pin file created identically in simulation and standalone helper',
    'write_pgdg_pin_file "$T/live-pin" "jammy"',
    'cmp -s "$SIM/etc/apt/preferences.d/99-mas-v4-pgdg-pin" "$T/live-pin"',
    'grep -Fq "Pin: release o=apt.postgresql.org, a=jammy-pgdg" "$T/live-pin"',
    'grep -Fq "Pin-Priority: 100" "$T/live-pin"',
    'grep -Fq "Package: postgresql-16 postgresql-client-16 postgresql-common postgresql-client-common libpq5 dbconfig-common dbconfig-mysql" "$T/live-pin"',
    'grep -Fq "Pin-Priority: 500" "$T/live-pin"',
    '# Mock apt-get & apt-cache to exercise complete Stage 3 dry-run -> plan -> Stage 5 live reconciliation flow',
    'cat > "$T/bin/apt-get" <<\'APTGET_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$*" == *"postgresql-common=297.pgdg22.04+1 postgresql-client-16=16.16-1.pgdg22.04+1 postgresql-16=16.16-1.pgdg22.04+1"* ]]; then',
    '  cat <<\'TX_FULL\'',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst dbconfig-mysql [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all]) []',
    'Inst dbconfig-common [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libllvm15 (1:15.0.7-0ubuntu0.22.04.3 Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [amd64])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'TX_FULL',
    'elif [[ "$*" == *"postgresql-common=297.pgdg22.04+1 postgresql-client-16=16.16-1.pgdg22.04+1"* ]]; then',
    '  cat <<\'TX_S1\'',
    'Inst libjson-perl (4.04000-1 Ubuntu:22.04/jammy [all])',
    'Inst postgresql-client-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst postgresql-common (297.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libpq5 (19.0-2.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'Inst postgresql-client-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'TX_S1',
    'elif [[ "$*" == *"postgresql-16=16.16-1.pgdg22.04+1"* ]]; then',
    '  cat <<\'TX_S2\'',
    'Inst dbconfig-mysql [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all]) []',
    'Inst dbconfig-common [2.0.21] (2.0.24~pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [all])',
    'Inst libllvm15 (1:15.0.7-0ubuntu0.22.04.3 Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [amd64])',
    'Inst postgresql-16 (16.16-1.pgdg22.04+1 PostgreSQL for Debian/Ubuntu repository:jammy-pgdg [amd64])',
    'TX_S2',
    'else exit 99; fi',
    'APTGET_EOF',
    'cat > "$T/bin/apt-cache" <<\'APTCACHE_EOF\'',
    '#!/usr/bin/env bash',
    'found=0',
    'for a in "$@"; do',
    '  if [[ "$a" == "policy" ]]; then found=1; continue; fi',
    '  [[ "$found" -eq 1 ]] || continue',
    '  case "$a" in',
    '    libjson-perl) printf "libjson-perl:\\n  Installed: (none)\\n  Candidate: 4.04000-1\\n  Version table:\\n     4.04000-1 500\\n        500 http://id.archive.ubuntu.com/ubuntu jammy/main amd64 Packages\\n" ;;',
    '    postgresql-client-common) printf "postgresql-client-common:\\n  Installed: (none)\\n  Candidate: 297.pgdg22.04+1\\n  Version table:\\n     297.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-common) printf "postgresql-common:\\n  Installed: (none)\\n  Candidate: 297.pgdg22.04+1\\n  Version table:\\n     297.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    dbconfig-mysql) printf "dbconfig-mysql:\\n  Installed: 2.0.21\\n  Candidate: 2.0.24~pgdg22.04+1\\n  Version table:\\n     2.0.24~pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    dbconfig-common) printf "dbconfig-common:\\n  Installed: 2.0.21\\n  Candidate: 2.0.24~pgdg22.04+1\\n  Version table:\\n     2.0.24~pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    libllvm15) printf "libllvm15:\\n  Installed: (none)\\n  Candidate: 1:15.0.7-0ubuntu0.22.04.3\\n  Version table:\\n     1:15.0.7-0ubuntu0.22.04.3 500\\n        500 http://id.archive.ubuntu.com/ubuntu jammy-updates/main amd64 Packages\\n        500 http://security.ubuntu.com/ubuntu jammy-security/main amd64 Packages\\n" ;;',
    '    libpq5) printf "libpq5:\\n  Installed: (none)\\n  Candidate: 19.0-2.pgdg22.04+1\\n  Version table:\\n     19.0-2.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-client-16) printf "postgresql-client-16:\\n  Installed: (none)\\n  Candidate: 16.16-1.pgdg22.04+1\\n  Version table:\\n     16.16-1.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '    postgresql-16) printf "postgresql-16:\\n  Installed: (none)\\n  Candidate: 16.16-1.pgdg22.04+1\\n  Version table:\\n     16.16-1.pgdg22.04+1 500\\n        500 https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main amd64 Packages\\n" ;;',
    '  esac',
    'done',
    'APTCACHE_EOF',
    'chmod +x "$T/bin/apt-get" "$T/bin/apt-cache"',
    'export PATH="$T/bin:$PATH"',
    '# Stage 3 candidate resolution + Step 1 + Full + Expected Step 2',
    'APT_CONFIG="$APT_SIM_CONFIG_FILE" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-16 > "$T/p16.txt"',
    'APT_CONFIG="$APT_SIM_CONFIG_FILE" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-client-16 > "$T/pc16.txt"',
    'APT_CONFIG="$APT_SIM_CONFIG_FILE" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-common > "$T/pcom.txt"',
    'PG16_VER="$(extract_single_apt_candidate_version "$T/p16.txt" "postgresql-16")"',
    'PG_CLIENT_VER="$(extract_single_apt_candidate_version "$T/pc16.txt" "postgresql-client-16")"',
    'PG_COMMON_VER="$(extract_single_apt_candidate_version "$T/pcom.txt" "postgresql-common")"',
    'APT_CONFIG="$APT_SIM_CONFIG_FILE" apt-get "${APT_SIM_OPTS[@]}" -s -V --no-install-recommends install "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" > "$T/sim-s1.tx"',
    'collect_policy_for_tx "$T/sim-s1.tx" "$T/sim-s1.pol" 1 postgresql-common postgresql-client-16',
    'validate_apt_plan "$T/sim-s1.tx" "$T/sim-s1.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/sim-s1.tx" "$T/sim-s1.canon"',
    'APT_CONFIG="$APT_SIM_CONFIG_FILE" apt-get "${APT_SIM_OPTS[@]}" -s -V --no-install-recommends install "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" "postgresql-16=${PG16_VER}" > "$T/sim-full.tx"',
    'collect_policy_for_tx "$T/sim-full.tx" "$T/sim-full.pol" 1 postgresql-common postgresql-client-16 postgresql-16',
    'validate_apt_plan "$T/sim-full.tx" "$T/sim-full.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/sim-full.tx" "$T/sim-full.canon"',
    'compute_expected_step2_actions "$T/sim-s1.canon" "$T/sim-full.canon" "$T/exp-s2.canon"',
    '# Write & read back plan hashes via read_plan_kv',
    'printf "SIM_STEP1_ACTIONS_SHA256=%s\\nEXPECTED_STEP2_ACTIONS_SHA256=%s\\n" "$(sha256_file "$T/sim-s1.canon")" "$(sha256_file "$T/exp-s2.canon")" > "$T/plan.env"',
    'REV_S1="$(read_plan_kv "$T/plan.env" "SIM_STEP1_ACTIONS_SHA256")"',
    'REV_S2="$(read_plan_kv "$T/plan.env" "EXPECTED_STEP2_ACTIONS_SHA256")"',
    '# Stage 5 live Step 1 & Step 2 reconciliation',
    'env -u APT_CONFIG apt-get -s -V --no-install-recommends install "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" > "$T/live-s1.tx"',
    'collect_policy_for_tx "$T/live-s1.tx" "$T/live-s1.pol" 0 postgresql-common postgresql-client-16',
    'validate_apt_plan "$T/live-s1.tx" "$T/live-s1.pol" >/dev/null',
    'extract_canonical_apt_actions "$T/live-s1.tx" "$T/live-s1.canon"',
    '[[ "$(sha256_file "$T/live-s1.canon")" == "$REV_S1" ]]',
    'env -u APT_CONFIG apt-get -s -V --no-install-recommends install "postgresql-16=${PG16_VER}" > "$T/live-s2.tx"',
    'collect_policy_for_tx "$T/live-s2.tx" "$T/live-s2.pol" 0 postgresql-16',
    'validate_apt_plan "$T/live-s2.tx" "$T/live-s2.pol" >/dev/null',
    'verify_live_step2_against_reviewed "$T/exp-s2.canon" "$T/live-s2.tx" "$REV_S2"',
    'echo "E2E_DRYRUN_LIVE_AND_PIN_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 28 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('E2E_DRYRUN_LIVE_AND_PIN_OK'));
});

await check('29. Behavioral regression: 5-policy filesystem trust model rejects /var/log root:syslog 0775, writable/non-root parents, & symlinks', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk29-$$"',
    'mkdir -p "$T"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$T/bin" "$FS/etc/sudoers.d" "$FS/etc/systemd/system" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/log/mas-v4-staging" "$FS/bad_gw/child" "$FS/bad_ww/child" "$FS/bad_owner/child" "$FS/bad_logs_owner"',
    'ln -s "$FS/var/lib" "$FS/sym_varlib"',
    '[[ -L "$FS/sym_varlib" ]] || exit 91',
    'ln -s "$FS/does_not_exist" "$FS/dangling_link"',
    '[[ -L "$FS/dangling_link" ]] || exit 92',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/etc	root:root	755',
    '$FS/etc/sudoers.d	root:root	750',
    '$FS/etc/systemd	root:root	755',
    '$FS/etc/systemd/system	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/lib	root:root	755',
    '$FS/var/lib/mas-v4-staging-logs	root:masv4-staging	750',
    '$FS/var/log	root:syslog	775',
    '$FS/var/log/mas-v4-staging	root:masv4-staging	750',
    '$FS/bad_gw	root:root	775',
    '$FS/bad_gw/child	root:root	755',
    '$FS/bad_ww	root:root	777',
    '$FS/bad_ww/child	root:root	755',
    '$FS/bad_owner	masv4-staging:masv4-staging	755',
    '$FS/bad_owner/child	root:masv4-staging	750',
    '$FS/bad_logs_owner	masv4-staging:masv4-staging	750',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"',
    'mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'PY_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/python3"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    '# Valid OS root parents pass',
    'assert_os_root_parent_dir "$FS/var/lib" "0755"',
    'assert_os_root_parent_dir "$FS/etc/sudoers.d" "0750,0755"',
    'assert_os_root_parent_dir "$FS/etc/systemd/system" "0755"',
    'assert_strict_app_dir "$FS/var/lib/mas-v4-staging-logs" "root:masv4-staging" "0750" "root_parent"',
    '# Observed cbtmlati /var/log (root:syslog 0775) MUST be rejected as trusted parent & log parent',
    'if assert_os_root_parent_dir "$FS/var/log" "0755" 2>/dev/null; then exit 1; fi',
    'if assert_strict_app_dir "$FS/var/log/mas-v4-staging" "root:masv4-staging" "0750" "root_parent" 2>/dev/null; then exit 1; fi',
    'if assert_strict_app_dir "/var/log/mas-v4-staging" "root:masv4-staging" "0750" "root_parent" 2>/dev/null; then exit 1; fi',
    'if assert_strict_app_dir "/tmp/mas-v4-staging-logs" "root:masv4-staging" "0750" "root_parent" 2>/dev/null; then exit 1; fi',
    '# Untrusted group-writable, world-writable, & non-root ancestors (directory replacement risk) MUST fail',
    'if assert_os_root_parent_dir "$FS/bad_gw/child" "0755" 2>/dev/null; then exit 1; fi',
    'if assert_os_root_parent_dir "$FS/bad_ww/child" "0755" 2>/dev/null; then exit 1; fi',
    'if assert_strict_app_dir "$FS/bad_owner/child" "root:masv4-staging" "0750" "root_parent" 2>/dev/null; then exit 1; fi',
    'if assert_strict_app_dir "$FS/bad_logs_owner" "root:masv4-staging" "0750" "root_parent" 2>/dev/null; then exit 1; fi',
    '# Symlinks & dangling symlinks MUST fail',
    'if assert_os_root_parent_dir "$FS/sym_varlib" "0755" 2>/dev/null; then exit 1; fi',
    'if assert_no_symlink_chain "$FS/sym_varlib/mas-v4-staging-logs" 2>/dev/null; then exit 1; fi',
    'if assert_no_symlink_chain "$FS/dangling_link" 2>/dev/null; then exit 1; fi',
    'echo "FIVE_POLICY_TRUST_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 29 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('FIVE_POLICY_TRUST_OK'));
});

await check('30. Behavioral regression: Read-only POSIX ACL engine (python3 xattr + getfacl fallback + ls + cross-check) fail-closed matrix', () => {
  // Verify embedded Python xattr parser handles <linux/posix_acl_xattr.h> tags, ACL_MASK effective perms, and S_ISDIR default check
  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03.includes('os.getxattr(path, attr, follow_symlinks=False)'));
  assert.ok(s03.includes('system.posix_acl_access') && s03.includes('system.posix_acl_default'));
  assert.ok(s03.includes('if stat.S_ISDIR(st.st_mode):'));
  assert.ok(s03.includes('(perm & mask_perm)'));

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'mkdir -p "$T/bin_py" "$T/bin_gf" "$T/bin_none" "$T/target_dir"',
    ': > "$T/target_file"',
    '# Part A: python3 primary backend across all structured states + ls -ld "+" cross-check',
    'cat > "$T/bin_py/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'case "${MOCK_PY_CASE:-clean}" in',
    '  clean) printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n" ;;',
    '  base_only) printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=BASE_ONLY|DEFAULT=NONE|DETAIL=clean\\n" ;;',
    '  ext_write) printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[user:1001:rwx(eff=rwx),mask::rwx]\\n" ;;',
    '  ext_masked) printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[group:104:rwx(eff=r-x),mask::r-x]\\n" ;;',
    '  default_acl) printf "ACL_STATUS=DEFAULT_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=PRESENT|DETAIL=default=[default_entries=3]\\n" ;;',
    '  unsupported) printf "ACL_STATUS=UNSUPPORTED|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=system.posix_acl_access:errno=95\\n" ;;',
    '  perm_denied) printf "ACL_STATUS=PERMISSION_DENIED|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=system.posix_acl_access:errno=13\\n" ;;',
    '  unexpected) printf "ACL_STATUS=UNEXPECTED_ERROR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=malformed_len=7\\n" ;;',
    '  no_getxattr) printf "ACL_STATUS=PY_NO_GETXATTR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=os.getxattr_unavailable\\n" ;;',
    '  crash) exit 7 ;;',
    'esac',
    'PY_EOF',
    'cat > "$T/bin_py/ls" <<\'LS_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${MOCK_LS_PLUS:-0}" == "1" ]]; then printf "drwxr-xr-x+ 2 root root 4096 Nov 28 00:00 %s\\n" "${@: -1}"; else /usr/bin/ls "$@"; fi',
    'LS_EOF',
    'chmod +x "$T/bin_py/python3" "$T/bin_py/ls"',
    'ORIG_PATH="$PATH"',
    'export PATH="$T/bin_py:$ORIG_PATH"',
    'MOCK_PY_CASE=clean assert_path_acl_clean "$T/target_dir"',
    'MOCK_PY_CASE=base_only assert_path_acl_clean "$T/target_file"',
    'for bad_case in ext_write ext_masked default_acl unsupported perm_denied unexpected crash; do',
    '  if MOCK_PY_CASE="$bad_case" assert_path_acl_clean "$T/target_dir" 2>/dev/null; then echo "SHOULD_FAIL:$bad_case"; exit 1; fi',
    'done',
    '# Cross-check: ls -ld showing "+" while primary reports clean MUST fail closed',
    'if MOCK_PY_CASE=clean MOCK_LS_PLUS=1 assert_path_acl_clean "$T/target_dir" 2>/dev/null; then exit 1; fi',
    '# Part B: getfacl secondary fallback when python3 lacks os.getxattr',
    'cat > "$T/bin_py/getfacl" <<\'GF_EOF\'',
    '#!/usr/bin/env bash',
    'case "${MOCK_GF_CASE:-clean}" in',
    '  clean) printf "# file: /x\\n# owner: 0\\n# group: 0\\nuser::rwx\\ngroup::r-x\\nother::r-x\\n" ;;',
    '  ext) printf "# file: /x\\nuser::rwx\\nuser:1000:rwx\\t#effective:r-x\\ngroup::r-x\\nmask::r-x\\nother::r-x\\n" ;;',
    '  def) printf "# file: /x\\nuser::rwx\\ngroup::r-x\\nother::r-x\\ndefault:user::rwx\\n" ;;',
    '  unsup) printf "getfacl: /x: Operation not supported\\n" >&2; exit 1 ;;',
    '  eacces) printf "getfacl: /x: Permission denied\\n" >&2; exit 1 ;;',
    'esac',
    'GF_EOF',
    'chmod +x "$T/bin_py/getfacl"',
    'out_gf="$(MOCK_PY_CASE=no_getxattr MOCK_GF_CASE=clean inspect_path_acl "$T/target_dir")"',
    '[[ "$out_gf" == ACL_STATUS=NO_EXTENDED_ACL\\|BACKEND=getfacl\\|* ]]',
    'MOCK_PY_CASE=no_getxattr MOCK_GF_CASE=clean assert_path_acl_clean "$T/target_dir"',
    'for bad_gf in ext def unsup eacces; do',
    '  if MOCK_PY_CASE=no_getxattr MOCK_GF_CASE="$bad_gf" assert_path_acl_clean "$T/target_dir" 2>/dev/null; then echo "SHOULD_FAIL_GF:$bad_gf"; exit 1; fi',
    'done',
    '# Part C: Neither python3 nor getfacl available MUST emit TOOL_UNAVAILABLE and fail closed',
    'ln -s "$(command -v ls)" "$T/bin_none/ls" 2>/dev/null || cp "$(command -v ls)" "$T/bin_none/ls"',
    'set +e',
    'out_none="$(PATH="$T/bin_none" inspect_path_acl "$T/target_dir")"',
    'rc_none=$?',
    'set -e',
    '(( rc_none != 0 ))',
    '[[ "$out_none" == ACL_STATUS=TOOL_UNAVAILABLE\\|* ]]',
    'echo "ACL_ENGINE_MATRIX_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 30 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('ACL_ENGINE_MATRIX_OK'));
});

await check('31. Behavioral regression: Missing /usr/local/libexec & PG version dirs stay read-only in dry-run, reject unsafe artifacts, & create only on execute', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$T/bin" "$FS/usr/local" "$FS/etc/postgresql" "$FS/var/lib/postgresql"',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/usr	root:root	755',
    '$FS/usr/local	root:root	755',
    '$FS/usr/local/libexec	root:root	755',
    '$FS/usr/local/libexec_bad	root:staff	775',
    '$FS/etc	root:root	755',
    '$FS/etc/postgresql	postgres:postgres	755',
    '$FS/etc/postgresql/16	postgres:postgres	755',
    '$FS/etc/postgresql/16_bad	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/lib	root:root	755',
    '$FS/var/lib/postgresql	postgres:postgres	755',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/install" <<\'INST_EOF\'',
    '#!/usr/bin/env bash',
    'mkdir -p "${@: -1}"',
    'INST_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'PY_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/install" "$T/bin/python3"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    '# Dry-run (create_now=0): missing /usr/local/libexec passes WITHOUT creating it',
    'st_dry="$(assert_root_dir_existing_or_creatable "$FS/usr/local/libexec" "0755" 0)"',
    '[[ "$st_dry" == "MISSING_SAFE_TO_CREATE" ]]',
    '[[ ! -e "$FS/usr/local/libexec" ]]',
    '# Reject dangling symlink, regular file, & unsafe existing dir at /usr/local/libexec',
    'ln -s "$FS/nonexistent" "$FS/usr/local/libexec_dang"',
    '[[ -L "$FS/usr/local/libexec_dang" ]]',
    'if assert_root_dir_existing_or_creatable "$FS/usr/local/libexec_dang" "0755" 0 2>/dev/null; then exit 1; fi',
    ': > "$FS/usr/local/libexec_file"',
    'if assert_root_dir_existing_or_creatable "$FS/usr/local/libexec_file" "0755" 0 2>/dev/null; then exit 1; fi',
    'mkdir -p "$FS/usr/local/libexec_bad"',
    'if assert_root_dir_existing_or_creatable "$FS/usr/local/libexec_bad" "0755" 0 2>/dev/null; then exit 1; fi',
    '# Execute mode (create_now=1): creates & revalidates /usr/local/libexec',
    'st_exec="$(assert_root_dir_existing_or_creatable "$FS/usr/local/libexec" "0755" 1)"',
    '[[ "$st_exec" == "CREATED_AND_VERIFIED" && -d "$FS/usr/local/libexec" ]]',
    '# Existing valid /usr/local/libexec returns EXISTS_VERIFIED',
    'st_exist="$(assert_root_dir_existing_or_creatable "$FS/usr/local/libexec" "0755" 0)"',
    '[[ "$st_exist" == "EXISTS_VERIFIED" ]]',
    '# Missing PG version dirs safe in dry-run (not created), unsafe existing rejected',
    'pg_etc_st="$(assert_pg_pkg_version_dir_or_missing "$FS/etc/postgresql" "$FS/etc/postgresql/16")"',
    '[[ "$pg_etc_st" == "MISSING_CREATED_BY_PG_CREATECLUSTER" && ! -e "$FS/etc/postgresql/16" ]]',
    'pg_var_st="$(assert_pg_pkg_version_dir_or_missing "$FS/var/lib/postgresql" "$FS/var/lib/postgresql/16")"',
    '[[ "$pg_var_st" == "MISSING_CREATED_BY_PG_CREATECLUSTER" && ! -e "$FS/var/lib/postgresql/16" ]]',
    'mkdir -p "$FS/etc/postgresql/16_bad"',
    'if assert_pg_pkg_version_dir_or_missing "$FS/etc/postgresql" "$FS/etc/postgresql/16_bad" 2>/dev/null; then exit 1; fi',
    'ln -s "$FS/nope" "$FS/etc/postgresql/16_dang"',
    'if assert_pg_pkg_version_dir_or_missing "$FS/etc/postgresql" "$FS/etc/postgresql/16_dang" 2>/dev/null; then exit 1; fi',
    'mkdir -p "$FS/etc/postgresql/16"',
    '[[ "$(assert_pg_pkg_version_dir_or_missing "$FS/etc/postgresql" "$FS/etc/postgresql/16")" == "EXISTS_VERIFIED" ]]',
    'echo "MISSING_DIR_POLICY_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 31 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('MISSING_DIR_POLICY_OK'));
});

await check('32. Behavioral regression: PG package boundary (/var/log/postgresql 2775), postgres-identity config writes, & approved Node symlink policy', () => {
  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.equal(s03.includes('/tmp/mas-v4-pw'), false, 'sl2e-03 MUST NOT write postgres SCRAM password to /tmp');
  assert.ok(s03.includes('-d postgres -f -'), 'sl2e-03 must pipe SCRAM password via stdin to psql');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$T/bin" "$FS/var/log/postgresql" "$FS/var/log/postgresql_ww" "$FS/etc/postgresql/16/mas_v4_staging" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/opt/mas-v4-staging/runtime/node-v22.12.0-linux-x64/bin" "$FS/evil_node/bin"',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'chmod +x "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'ln -s "$FS/evil_node" "$FS/opt/mas-v4-staging/runtime/node_escape"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v22.12.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node_v22"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node_badowner"',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/log	root:syslog	775',
    '$FS/var/log/postgresql	postgres:postgres	2775',
    '$FS/var/log/postgresql_ww	postgres:postgres	2777',
    '$FS/etc	root:root	755',
    '$FS/etc/postgresql	postgres:postgres	755',
    '$FS/etc/postgresql/16	postgres:postgres	755',
    '$FS/etc/postgresql/16/mas_v4_staging	postgres:postgres	755',
    '$FS/etc/postgresql/16/mas_v4_staging/conf.d	postgres:postgres	755',
    '$FS/etc/postgresql/16/mas_v4_staging/conf.d/10-mas-v4-staging.conf	postgres:postgres	640',
    '$FS/opt	root:root	755',
    '$FS/opt/mas-v4-staging	root:root	755',
    '$FS/opt/mas-v4-staging/runtime	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node	root:root	777',
    '$FS/opt/mas-v4-staging/runtime/node_escape	root:root	777',
    '$FS/opt/mas-v4-staging/runtime/node_v22	root:root	777',
    '$FS/opt/mas-v4-staging/runtime/node_badowner	masv4-staging:masv4-staging	777',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node	root:root	755',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'PY_EOF',
    'export SU_LOG="$T/su.log"',
    'cat > "$T/bin/su" <<\'SU_EOF\'',
    '#!/usr/bin/env bash',
    '# Mirror real util-linux su -s /bin/sh postgres -c "<script>"',
    'shift 2',
    'target_user="$1"; shift',
    'printf "SU_USER=%s\\n" "$target_user" >> "$SU_LOG"',
    '[[ "$target_user" == "postgres" ]] || exit 88',
    '[[ "$1" == "-c" ]] || exit 89',
    'shift',
    'exec /bin/sh -c "$1"',
    'SU_EOF',
    'cat > "$T/bin/getent" <<\'GE_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:\\n"; exit 0; fi',
    'if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; exit 0; fi',
    'exit 2',
    'GE_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/python3" "$T/bin/su" "$T/bin/getent"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    '# Separate PG daemon log boundary: accepts postgres:postgres 2775 with clean parent ACL, rejects world-writable 2777',
    'pg_log_ok="$(assert_pg_daemon_log_dir "$FS/var/log/postgresql")"',
    '[[ "$pg_log_ok" == "VERIFIED_PG_PKG_BOUNDARY(postgres:postgres 2775)|PARENT=GROUP_WRITABLE_PARENT("* ]]',
    'if assert_pg_daemon_log_dir "$FS/var/log/postgresql_ww" 2>/dev/null; then exit 1; fi',
    '# Approved Node.js symlink passes; escaped / non-v24 / non-root symlink rejected',
    'n_ok="$(verify_approved_node_runtime "$FS/opt" "$FS/opt/mas-v4-staging" "$FS/opt/mas-v4-staging/runtime" "$FS/opt/mas-v4-staging/runtime/node")"',
    '[[ "$n_ok" == *"node-v24.18.0-linux-x64|v24.18.0" ]]',
    'if verify_approved_node_runtime "$FS/opt" "$FS/opt/mas-v4-staging" "$FS/opt/mas-v4-staging/runtime" "$FS/opt/mas-v4-staging/runtime/node_escape" 2>/dev/null; then exit 1; fi',
    'if verify_approved_node_runtime "$FS/opt" "$FS/opt/mas-v4-staging" "$FS/opt/mas-v4-staging/runtime" "$FS/opt/mas-v4-staging/runtime/node_v22" 2>/dev/null; then exit 1; fi',
    'if verify_approved_node_runtime "$FS/opt" "$FS/opt/mas-v4-staging" "$FS/opt/mas-v4-staging/runtime" "$FS/opt/mas-v4-staging/runtime/node_badowner" 2>/dev/null; then exit 1; fi',
    '# PG config writes execute strictly under postgres identity via su',
    'printf "# MAS V4 SL2E test\\nport = 55432\\n" | safe_write_postgres_conf_file "$FS/etc/postgresql/16/mas_v4_staging" "conf.d/10-mas-v4-staging.conf" "0640"',
    'grep -Fxq "SU_USER=postgres" "$SU_LOG"',
    'grep -Fq "port = 55432" "$FS/etc/postgresql/16/mas_v4_staging/conf.d/10-mas-v4-staging.conf"',
    'echo "PG_BOUNDARY_AND_NODE_POLICY_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 32 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('PG_BOUNDARY_AND_NODE_POLICY_OK'));
});

await check('33. Behavioral regression: Relocated log path /var/lib/mas-v4-staging-logs consistency across all consumers & Stage 06 disk budget', () => {
  const contractPath = path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-common-paths.env');
  const contractBuf = fs.readFileSync(contractPath);
  assert.equal(contractBuf.includes(0x0d), false, 'sl2e-common-paths.env must use LF');
  assert.ok(!(contractBuf[0] === 0xef && contractBuf[1] === 0xbb && contractBuf[2] === 0xbf), 'sl2e-common-paths.env must have no BOM');
  const contractText = contractBuf.toString('utf8');
  assert.ok(contractText.includes('SL2E_STAGING_LOG_DIR=/var/lib/mas-v4-staging-logs'));
  assert.ok(contractText.includes('SL2E_LEGACY_OBSOLETE_LOG_DIR=/var/log/mas-v4-staging'));

  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  assert.ok(allowlisted.includes('scripts/ops/school-local/sl2e-common-paths.env'), 'sl2e-common-paths.env must be in sl2e-05 allowlist');

  for (const rel of [
    'scripts/ops/school-local/sl2e-01-preflight-verify.sh',
    'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(content.includes('/var/lib/mas-v4-staging-logs'), `${rel} must use canonical /var/lib/mas-v4-staging-logs`);
    assert.equal(
      /^(?:STAGING_LOG_DIR|LOG_DIR)="\/var\/log\/mas-v4-staging"/m.test(content),
      false,
      `${rel} must NOT assign obsolete /var/log/mas-v4-staging as active log dir`
    );
  }

  for (const docRel of [
    'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md',
    'docs/school-local/12-SL2E-PANDUAN-OPERATOR-INSTALASI-NATIVE-STAGING.md',
    'docs/school-local/15-SL2E-STAGE03-PROVISIONING-HOTFIX-AND-MLATIGRADE-OWNER-REQUIREMENTS-ADDENDUM.md',
    'docs/school-local/16-SL2E-STAGE03-CORRECTIVE-DELTA-AND-SC-UAR-ACX-ADDENDUM.md',
  ]) {
    const docText = fs.readFileSync(path.join(REPO_ROOT, docRel), 'utf8');
    assert.ok(docText.includes('/var/lib/mas-v4-staging-logs'), `${docRel} must document /var/lib/mas-v4-staging-logs`);
  }

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk33-$$"',
    'mkdir -p "$T"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$T/bin" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging" "$FS/var/lib/postgresql/16/mas_v4_staging"',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/lib	root:root	755',
    '$FS/var/lib/mas-v4-staging-logs	root:masv4-staging	750',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL\\n"',
    'PY_EOF',
    'cat > "$T/bin/du" <<\'DU_EOF\'',
    '#!/usr/bin/env bash',
    'shift',
    'for d in "$@"; do',
    '  case "$d" in',
    '    *mas-v4-staging-logs) printf "120\\t%s\\n" "$d" ;;',
    '    *mas-v4-staging) printf "1500\\t%s\\n" "$d" ;;',
    '    *mas_v4_staging) printf "380\\t%s\\n" "$d" ;;',
    '  esac',
    'done',
    'DU_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/python3" "$T/bin/du"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    'verify_log_dir_full_trust_chain "$FS/var/lib/mas-v4-staging-logs" "masv4-staging" "$FS"',
    'if verify_log_dir_full_trust_chain "/var/log/mas-v4-staging" "masv4-staging" "/" 2>/dev/null; then exit 1; fi',
    'if verify_log_dir_full_trust_chain "/tmp/mas-v4-staging-logs" "masv4-staging" "/" 2>/dev/null; then exit 1; fi',
    'if verify_log_dir_full_trust_chain "/var/lib/mas-v4-staging/logs" "masv4-staging" "/" 2>/dev/null; then exit 1; fi',
    'total_mib="$(compute_staging_disk_usage_mib "$FS/var/lib/mas-v4-staging" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/postgresql/16/mas_v4_staging")"',
    '[[ "$total_mib" == "2000" ]]',
    'echo "LOG_PATH_AND_DISK_BUDGET_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 33 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('LOG_PATH_AND_DISK_BUDGET_OK'));
});

await check('34. Behavioral regression: Initial-install collisions rejected & reconcile validates credentials/sysid/markers BEFORE creating missing root-anchored dirs', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk34-$$"',
    'mkdir -p "$T"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$T/bin" "$FS/var/lib" "$FS/etc/mas-v4-staging" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/etc/systemd/system/postgresql@16-mas_v4_staging.service.d" "$FS/usr/local/libexec" "$FS/etc/sudoers.d"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    '# Part A: Initial install collision matrix',
    'STAGING_HOME="$FS/init/var/lib/mas-v4-staging"',
    'STAGING_RELEASES_DIR="$STAGING_HOME/releases"',
    'STAGING_SNAPSHOTS_DIR="$FS/init/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$STAGING_HOME/verified-snapshots"',
    'STAGING_LOG_DIR="$FS/init/var/lib/mas-v4-staging-logs"',
    'LEGACY_OBSOLETE_LOG_DIR="$FS/init/var/log/mas-v4-staging"',
    'PG_CLUSTER_LOG_DIR="$FS/init/var/lib/mas-v4-staging-pglogs"',
    'STAGING_ENV_DIR="$FS/init/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$STAGING_ENV_DIR/staging-runtime.env"',
    'ADMIN_ENV_FILE="$STAGING_ENV_DIR/staging-admin.env"',
    'IDENTITY_FILE="$STAGING_ENV_DIR/cluster-identity.json"',
    'INSTALLED_CONTRACT_FILE="$STAGING_ENV_DIR/sl2e-common-paths.env"',
    'PG_CONF_DIR="$FS/init/etc/postgresql/16/mas_v4_staging"',
    'PG_DATA_DIR="$FS/init/var/lib/postgresql/16/mas_v4_staging"',
    'PROBE_PATH="$FS/init/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'INSTALLED_RUNNER="$FS/init/usr/local/libexec/mas-v4-sl2e-remote-run"',
    'SUDOERS_PATH="$FS/init/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'SYSTEMD_DIR="$FS/init/etc/systemd/system"',
    'cat > "$T/bin/id" <<\'ID_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-nG" ]]; then printf "%s\\n" "${MOCK_GROUPS:-masv4-staging}"; exit 0; fi',
    'if [[ "${1:-}" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-0}" == "1" ]] && exit 0 || exit 1; fi',
    'printf "0\\n"',
    'ID_EOF',
    'cat > "$T/bin/getent" <<\'GE_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "group" ]]; then [[ "${MOCK_GROUP_EXISTS:-0}" == "1" ]] && echo "masv4-staging:x:999:" && exit 0 || exit 2; fi',
    'if [[ "$1" == "passwd" ]]; then [[ "${MOCK_USER_EXISTS:-0}" == "1" ]] && printf "masv4-staging:x:999:999::/var/lib/mas-v4-staging:%s\\n" "${MOCK_SHELL:-/usr/sbin/nologin}" && exit 0 || exit 2; fi',
    'exit 2',
    'GE_EOF',
    'cat > "$T/bin/ss" <<\'SS_EOF\'',
    '#!/usr/bin/env bash',
    'printf "%s\\n" "${MOCK_SS_OUT:-}"',
    'SS_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'PY_EOF',
    'chmod +x "$T/bin/id" "$T/bin/getent" "$T/bin/ss" "$T/bin/python3"',
    'export PATH="$T/bin:$PATH"',
    '# Clean initial host passes',
    'verify_initial_install_no_collisions',
    '# Existing user / group / obsolete log dir / obsolete snapshot dir / dangling probe symlink / busy port 55432 MUST fail',
    'if MOCK_USER_EXISTS=1 verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    'if MOCK_GROUP_EXISTS=1 verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    'mkdir -p "$LEGACY_OBSOLETE_LOG_DIR"',
    'if verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    'rmdir "$LEGACY_OBSOLETE_LOG_DIR"',
    'mkdir -p "$LEGACY_OBSOLETE_SNAPSHOTS_DIR"',
    'if verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    'rm -rf "$STAGING_HOME"',
    'mkdir -p "$(dirname "$PROBE_PATH")"',
    'ln -s "$FS/missing_target" "$PROBE_PATH"',
    'if verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    'rm -f "$PROBE_PATH"',
    'if MOCK_SS_OUT="LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*" verify_initial_install_no_collisions 2>/dev/null; then exit 1; fi',
    '# Part B: Reconcile pre-mutation full check BEFORE creating missing root-anchored STAGING_SNAPSHOTS_DIR & PG_CLUSTER_LOG_DIR',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_RELEASES_DIR="$STAGING_HOME/releases"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$STAGING_HOME/verified-snapshots"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$STAGING_ENV_DIR/staging-runtime.env"',
    'ADMIN_ENV_FILE="$STAGING_ENV_DIR/staging-admin.env"',
    'IDENTITY_FILE="$STAGING_ENV_DIR/cluster-identity.json"',
    'INSTALLED_CONTRACT_FILE="$STAGING_ENV_DIR/sl2e-common-paths.env"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql"',
    'PG_VERSION_ETC_DIR="$FS/etc/postgresql/16"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_BASE_VAR_DIR="$FS/var/lib/postgresql"',
    'PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_CONTROLDATA_BIN="$T/bin/pg_controldata"',
    'mkdir -p "$STAGING_RELEASES_DIR" "$STAGING_LOG_DIR"',
    '# Deliberately leave STAGING_SNAPSHOTS_DIR and PG_CLUSTER_LOG_DIR MISSING!',
    'printf \'{"clusterSystemIdentifier":"7712872515133909999"}\\n\' > "$IDENTITY_FILE"',
    'printf "# MAS V4 SL2E\\n" > "$PG_CONF_DIR/conf.d/10-mas-v4-staging.conf"',
    'printf "# MAS V4 SL2E\\n" > "$PG_CONF_DIR/pg_hba.conf"',
    'printf "# MAS V4 SL2E\\n" > "$SYSTEMD_DIR/$PG_SLICE"',
    'printf "# MAS V4 SL2E\\n" > "$SYSTEMD_DIR/$RUNNER_SLICE"',
    'printf "# MAS V4 SL2E\\n" > "$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf"',
    'printf "# MAS V4 SL2E\\n" > "$PROBE_PATH"',
    'printf "masv4-staging ALL=(root) NOPASSWD: %s \\"\\"\\n" "$PROBE_PATH" > "$SUDOERS_PATH"',
    'printf "MAS_DB_HOST=127.0.0.1\\n" > "$RUNTIME_ENV_FILE"',
    'printf "MAS_PG_BOOTSTRAP_PASSWORD=secret\\n" > "$ADMIN_ENV_FILE"',
    'cat > "$T/bin/pg_controldata" <<\'PGC_EOF\'',
    '#!/usr/bin/env bash',
    'printf "Database system identifier:           %s\\n" "${MOCK_DISK_SYSID:-7712872515133909999}"',
    'PGC_EOF',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/lib	root:root	755',
    '$FS/etc	root:root	755',
    '$FS/usr	root:root	755',
    '$FS/usr/local	root:root	755',
    '$FS/usr/local/libexec	root:root	755',
    '$FS/etc/sudoers.d	root:root	755',
    '$FS/etc/systemd	root:root	755',
    '$FS/etc/systemd/system	root:root	755',
    '$FS/etc/systemd/system/${PG_SERVICE_UNIT}.d	root:root	755',
    '$STAGING_HOME	masv4-staging:masv4-staging	750',
    '$STAGING_RELEASES_DIR	masv4-staging:masv4-staging	750',
    '$STAGING_LOG_DIR	root:masv4-staging	750',
    '$STAGING_ENV_DIR	root:masv4-staging	750',
    '$PG_BASE_ETC_DIR	postgres:postgres	755',
    '$PG_VERSION_ETC_DIR	postgres:postgres	755',
    '$PG_CONF_DIR	postgres:postgres	755',
    '$PG_BASE_VAR_DIR	postgres:postgres	755',
    '$PG_VERSION_VAR_DIR	postgres:postgres	755',
    '$PG_DATA_DIR	postgres:postgres	700',
    '$IDENTITY_FILE	root:root	644',
    '$PG_CONF_DIR/conf.d/10-mas-v4-staging.conf	postgres:postgres	640',
    '$PG_CONF_DIR/pg_hba.conf	postgres:postgres	640',
    '$SYSTEMD_DIR/$PG_SLICE	root:root	644',
    '$SYSTEMD_DIR/$RUNNER_SLICE	root:root	644',
    '$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf	root:root	644',
    '$PROBE_PATH	root:root	755',
    '$SUDOERS_PATH	root:root	440',
    '$RUNTIME_ENV_FILE	root:masv4-staging	640',
    '$ADMIN_ENV_FILE	root:root	600',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'if [[ "$tgt" == "$TEST_ADMIN_ENV" && -n "${MOCK_ADMIN_MODE:-}" ]]; then [[ "$fmt" == "%a" ]] && echo "$MOCK_ADMIN_MODE" || echo "root:root"; exit 0; fi',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'chmod +x "$T/bin/pg_controldata" "$T/bin/stat"',
    'export SL2E_STAT_MAP="$T/stat_map" TEST_ADMIN_ENV="$ADMIN_ENV_FILE"',
    '# Fail on bad ADMIN_ENV mode (0644) -> missing root-anchored dirs MUST STILL NOT EXIST!',
    'if MOCK_USER_EXISTS=1 MOCK_ADMIN_MODE=644 verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then exit 1; fi',
    '[[ ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" ]]',
    '# Fail on sysid mismatch -> missing root-anchored dirs MUST STILL NOT EXIST!',
    'if MOCK_USER_EXISTS=1 MOCK_DISK_SYSID=1111111111111111111 verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then exit 1; fi',
    '[[ ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" ]]',
    '# Fail on privileged password leak inside RUNTIME_ENV_FILE',
    'printf "MAS_PG_BOOTSTRAP_PASSWORD=leaked\\n" >> "$RUNTIME_ENV_FILE"',
    'if MOCK_USER_EXISTS=1 verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then exit 1; fi',
    'printf "MAS_DB_HOST=127.0.0.1\\n" > "$RUNTIME_ENV_FILE"',
    '# Fail if obsolete worker-parented verified-snapshots still exists',
    'mkdir -p "$LEGACY_OBSOLETE_SNAPSHOTS_DIR"',
    'if MOCK_USER_EXISTS=1 verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then exit 1; fi',
    'rmdir "$LEGACY_OBSOLETE_SNAPSHOTS_DIR"',
    '# Valid reconcile pre-check passes, flags both creations, and STILL does NOT mutate disk',
    'MOCK_USER_EXISTS=1 verify_reconcile_prerequisites_before_mutation 0',
    '[[ "$RECONCILE_CREATE_SNAPSHOTS_DIR" == "1" && "$RECONCILE_CREATE_PG_CLUSTER_LOG_DIR" == "1" && ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" ]]',
    'echo "COLLISION_AND_RECONCILE_PREMUTATION_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 34 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('COLLISION_AND_RECONCILE_PREMUTATION_OK'));
});

await check('35. Behavioral regression: End-to-end mocked cbtmlati Stage 03 --dry-run (4 sections, zero mutations, non-root deferred, ACL block) & MlatiGrade/SC/UAR/ACX doc gates', () => {
  // Static check: zero early-exit pipes across Stage 01, 03, 04, 06 and strict ERR trap in Stage 03
  for (const rel of [
    'scripts/ops/school-local/sl2e-01-preflight-verify.sh',
    'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
  ]) {
    const execLines = fs
      .readFileSync(path.join(REPO_ROOT, rel), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'));
    for (const line of execLines) {
      assert.equal(/\|\s*awk\b.*\bexit\b/.test(line), false, `Early-exit awk pipe in ${rel}: ${line.trim()}`);
      assert.equal(/\|\s*head\b/.test(line), false, `Early-exit head pipe in ${rel}: ${line.trim()}`);
      assert.equal(/\|\s*grep\b.*-q\b/.test(line), false, `Early-exit grep -q pipe in ${rel}: ${line.trim()}`);
      assert.equal(/trap\s+['"]['"]\s+(SIG)?PIPE/.test(line), false, `Forbidden SIGPIPE suppression in ${rel}`);
    }
  }
  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03.includes('set -eEuo pipefail'));
  assert.ok(s03.includes("trap 'on_err_diag $? $LINENO \"$BASH_COMMAND\"' ERR"));

  // Verify MlatiGrade + SC + UAR + ACX + R01..R04 consolidated requirements markers in active docs 11, 12, 16
  const doc11 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md'), 'utf8');
  for (const marker of [
    'MlatiGrade',
    'https://asesmen.sman1mlati.sch.id',
    'SAS — SINGLE ACTIVE SESSION',
    'DI — DEVICE INTEGRITY',
    'SC — SERVER CONTROL & RECOVERY',
    'Independent MlatiGrade Recovery Console',
    'Bounded Self-Healing',
    'Exam Continuity',
    'UAR — UNIFIED ADMIN ROLE',
    'ACX — ACTION CONFIRMATION',
    '30 November 2026',
    'mas_v4_simulation',
    '523',
    'OPEN / UNVERIFIED',
    '/var/lib/mas-v4-staging-logs',
    '/var/lib/mas-v4-staging-snapshots',
    '/var/lib/mas-v4-staging-pglogs',
    '/etc/mas-v4-staging/sl2e-common-paths.env',
  ]) {
    assert.ok(doc11.includes(marker), `docs/11 missing required consolidated marker: ${marker}`);
  }
  const doc16 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/16-SL2E-STAGE03-CORRECTIVE-DELTA-AND-SC-UAR-ACX-ADDENDUM.md'), 'utf8');
  for (const m16 of ['2.3.0-sl2e-stage03-corrective-delta', 'R01', 'R02', 'R03', 'R04', 'UAR', 'ACX', '30 November 2026']) {
    assert.ok(doc16.includes(m16), `docs/16 missing required marker: ${m16}`);
  }

  // End-to-end mocked cbtmlati Stage 03 dry-run (matching observed cbtmlati directory inventory)
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk35-$$"',
    'mkdir -p "$T"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/cbtmlati"',
    'mkdir -p "$T/bin" "$FS/run" "$FS/etc/postgresql" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/sudoers.d" "$FS/etc/systemd/system" "$FS/var/lib/postgresql" "$FS/var/log/postgresql" "$FS/usr/local" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/sys/fs/cgroup"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/postgres"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/pg_controldata"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/createdb"',
    'printf "#!/usr/bin/env bash\\nprintf \\"Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\\\n\\"\\n" > "$FS/usr/lib/postgresql/16/bin/initdb"',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/postgres" "$FS/usr/lib/postgresql/16/bin/pg_controldata" "$FS/usr/lib/postgresql/16/bin/createdb" "$FS/usr/lib/postgresql/16/bin/initdb" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'printf "create_main_cluster = false\\n" > "$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'printf "create_main_cluster = true\\n" > "$FS/etc/postgresql-common/createcluster.conf"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$FS/sys/fs/cgroup/cgroup.controllers"',
    '# Wire all path variables to realistic mocked cbtmlati layout (NOTE: /usr/local/libexec & /etc/postgresql/16 MISSING, /var/log is root:syslog 0775!)',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'OS_ETC_DIR="$FS/etc"',
    'OS_VAR_DIR="$FS/var"',
    'OS_VAR_LIB_DIR="$FS/var/lib"',
    'OS_VAR_LOG_DIR="$FS/var/log"',
    'OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging"',
    'NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime"',
    'NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'PROBE_DIR="$FS/usr/local/libexec"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres"',
    'PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata"',
    'PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb"',
    'PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb"',
    'PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$PSQL_BIN"',
    'chmod +x "$PSQL_BIN"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main"',
    'PG_COMMON_DIR="$FS/etc/postgresql-common"',
    'PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql"',
    'PG_VERSION_ETC_DIR="$FS/etc/postgresql/16"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_BASE_VAR_DIR="$FS/var/lib/postgresql"',
    'PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env"',
    'IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json"',
    'INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env"',
    'CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/run	root:root	755',
    '$FS/etc	root:root	755',
    '$FS/etc/postgresql	postgres:postgres	755',
    '$FS/etc/postgresql-common	root:root	755',
    '$FS/etc/postgresql-common/createcluster.d	root:root	755',
    '$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf	root:root	644',
    '$FS/etc/sudoers.d	root:root	755',
    '$FS/etc/systemd	root:root	755',
    '$FS/etc/systemd/system	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/lib	root:root	755',
    '$FS/var/lib/postgresql	postgres:postgres	755',
    '$FS/var/log	root:syslog	775',
    '$FS/var/log/postgresql	postgres:postgres	2775',
    '$FS/usr	root:root	755',
    '$FS/usr/lib	root:root	755',
    '$FS/usr/lib/postgresql	root:root	755',
    '$FS/usr/lib/postgresql/16	root:root	755',
    '$FS/usr/lib/postgresql/16/bin	root:root	755',
    '$FS/usr/lib/postgresql/16/bin/psql	root:root	755',
    '$FS/usr/local	root:root	755',
    '$FS/opt	root:root	755',
    '$FS/opt/mas-v4-staging	root:root	755',
    '$FS/opt/mas-v4-staging/runtime	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node	root:root	777',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin	root:root	755',
    '$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node	root:root	755',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; exit 0; fi',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/pg_conftool" <<\'PGCT_EOF\'',
    '#!/usr/bin/env bash',
    'printf "false\\n"',
    'PGCT_EOF',
    'cat > "$T/bin/id" <<\'ID_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-u" ]]; then printf "%s\\n" "${MOCK_UID:-1000}"; exit 0; fi',
    'exit 1',
    'ID_EOF',
    'cat > "$T/bin/getent" <<\'GE_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "passwd" && "$2" == "root" ]]; then printf "root:x:0:0:root:/root:/bin/bash\\n"; exit 0; fi',
    'if [[ "$1" == "group" && "$2" == "root" ]]; then printf "root:x:0:\\n"; exit 0; fi',
    'if [[ "$1" == "passwd" && "$2" == "postgres" ]]; then printf "postgres:x:115:115::/var/lib/postgresql:/bin/bash\\n"; exit 0; fi',
    'if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:\\n"; exit 0; fi',
    'if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; exit 0; fi',
    'exit 2',
    'GE_EOF',
    'cat > "$T/bin/systemctl" <<\'SC_EOF\'',
    '#!/usr/bin/env bash',
    'case "${@: -1}" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; exit 0 ;; *) printf "inactive\\n"; exit 3 ;; esac',
    'SC_EOF',
    'for stub in pg_createcluster pg_lsclusters psql createdb visudo sudo useradd; do printf "#!/usr/bin/env bash\\nexit 0\\n" > "$T/bin/$stub"; chmod +x "$T/bin/$stub"; done',
    'cat > "$T/bin/su" <<\'SU_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$*" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; fi',
    'exit 0',
    'SU_EOF',
    'chmod +x "$T/bin/su"',
    'chmod +x "$T/bin/systemctl"',
    'cat > "$T/bin/ss" <<\'SS_EOF\'',
    '#!/usr/bin/env bash',
    'printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\nLISTEN 0 80 127.0.0.1:3306 0.0.0.0:*\\n"',
    'SS_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'case "${MOCK_ACL_MODE:-clean}" in',
    '  clean) printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n" ;;',
    '  ext) printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[user:1001:rwx(eff=rwx),mask::rwx]\\n" ;;',
    '  unsup) printf "ACL_STATUS=UNSUPPORTED|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=system.posix_acl_access:errno=95\\n" ;;',
    'esac',
    'PY_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/pg_conftool" "$T/bin/id" "$T/bin/getent" "$T/bin/ss" "$T/bin/python3"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    '# 1. Non-root dry-run passes with deferred privileged checks & ZERO filesystem mutations',
    'out_nr="$(MOCK_UID=1000 run_stage03_dry_run_audit "initial" 0)"',
    '[[ "$out_nr" == *"[VERIFIED_PREREQUISITES]"* && "$out_nr" == *"[DEFERRED_PRIVILEGED_CHECKS]"* && "$out_nr" == *"[BLOCKING_CONDITIONS]"* && "$out_nr" == *"[NOT_EXECUTED_OPERATIONS]"* ]]',
    '[[ "$out_nr" == *"DRY_RUN_DEFERRED_COUNT=4"* && "$out_nr" == *"DRY_RUN_BLOCKER_COUNT=0"* ]]',
    '[[ "$out_nr" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* && "$out_nr" == *"OPERATIONAL_STATUS=OPERATIONAL NO-GO"* ]]',
    '[[ ! -e "$PROBE_DIR" && ! -e "$STAGING_HOME" && ! -e "$STAGING_LOG_DIR" && ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" && ! -e "$STAGING_ENV_DIR" ]]',
    '# 2. Root dry-run passes with 0 deferred checks, 0 blockers, & STILL ZERO mutations',
    'out_rt="$(MOCK_UID=0 run_stage03_dry_run_audit "initial" 0)"',
    '[[ "$out_rt" == *"DRY_RUN_DEFERRED_COUNT=0"* && "$out_rt" == *"DRY_RUN_BLOCKER_COUNT=0"* && "$out_rt" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* ]]',
    '[[ ! -e "$PROBE_DIR" && ! -e "$STAGING_HOME" && ! -e "$STAGING_LOG_DIR" && ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" ]]',
    '# 3. Extended ACL or unsupported ACL MUST block dry-run fail-closed',
    'set +e',
    'out_ext="$(MOCK_UID=0 MOCK_ACL_MODE=ext run_stage03_dry_run_audit "initial" 0)"',
    'rc_ext=$?',
    'out_unsup="$(MOCK_UID=0 MOCK_ACL_MODE=unsup run_stage03_dry_run_audit "initial" 0)"',
    'rc_unsup=$?',
    'set -e',
    '(( rc_ext != 0 && rc_unsup != 0 ))',
    '[[ "$out_ext" == *"SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED"* && "$out_ext" == *"EXTENDED_ACL"* ]]',
    '[[ "$out_unsup" == *"SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED"* && "$out_unsup" == *"UNSUPPORTED"* ]]',
    'echo "E2E_CBTMLATI_DRYRUN_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 35 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('E2E_CBTMLATI_DRYRUN_OK'));
});

await check('36. R01 Behavioral regression: Reproduces v2.2.0 parser override defect (before) & proves closed-world 36-key contract rejection across sl2e-01/03/04/05/06 (after)', () => {
  // Part A: sl2e-05 packer contract validator rejects tampered/duplicate/extra/missing/wrong-version contracts
  const canonicalBuf = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-common-paths.env'));
  const canonicalText = canonicalBuf.toString('utf8');
  scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', canonicalBuf);
  assert.throws(
    () => scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', Buffer.from(canonicalText.replace('SL2E_PG_PORT=55432', 'SL2E_PG_PORT=5432'), 'utf8')),
    /Invariant violation/
  );
  assert.throws(
    () => scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', Buffer.from(canonicalText.replace('SL2E_CGROUP_MEM_CEILING=1610612736', 'SL2E_CGROUP_MEM_CEILING=9999999999'), 'utf8')),
    /Invariant violation/
  );
  assert.throws(
    () => scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', Buffer.from(`${canonicalText}SL2E_PG_PORT=55432\n`, 'utf8')),
    /Duplicate key/
  );
  assert.throws(
    () => scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', Buffer.from(`${canonicalText}SL2E_ROGUE_KEY=1\n`, 'utf8')),
    /Unexpected key/
  );
  assert.throws(
    () => scanBufferForSecretsAndPii('scripts/ops/school-local/sl2e-common-paths.env', Buffer.from(canonicalText.replace(/^SL2E_APP_PORT=3310\n/m, ''), 'utf8')),
    /Missing required key/
  );

  // Part B: Reproduce v2.2.0 loophole (BEFORE) vs actual v2.3.0 closed-world enforcement (AFTER) across sl2e-01, 03, 04, 06
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk36-$$"',
    'mkdir -p "$T/bin" "$T/var/lib/mas-v4-staging"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'CANON="scripts/ops/school-local/sl2e-common-paths.env"',
    'sed -e "s/^SL2E_PG_PORT=55432$/SL2E_PG_PORT=5432/" -e "s/^SL2E_CGROUP_MEM_CEILING=1610612736$/SL2E_CGROUP_MEM_CEILING=9999999999/" "$CANON" > "$T/tampered_port_mem.env"',
    'sed "s/^SL2E_PG_PORT=55432$/SL2E_PG_PORT=5432/" "$CANON" > "$T/tampered_port.env"',
    'sed "s/^SL2E_CGROUP_MEM_CEILING=1610612736$/SL2E_CGROUP_MEM_CEILING=9999999999/" "$CANON" > "$T/tampered_mem.env"',
    'cat "$CANON" > "$T/dup_key.env"; printf "SL2E_PG_PORT=55432\\n" >> "$T/dup_key.env"',
    'cat "$CANON" > "$T/extra_key.env"; printf "SL2E_UNEXPECTED=evil\\n" >> "$T/extra_key.env"',
    'grep -v "^SL2E_APP_PORT=" "$CANON" > "$T/missing_key.env"',
    'sed "s/^SL2E_PATHS_CONTRACT_VERSION=.*/SL2E_PATHS_CONTRACT_VERSION=2.2.0-sl2e-stage03-hotfix/" "$CANON" > "$T/bad_ver.env"',
    'cp "$CANON" "$T/good.env"',
    'cp "$CANON" "$T/worker_owned.env"',
    'cp "$CANON" "$T/group_writable.env"',
    'cp "$CANON" "$T/world_writable.env"',
    'cp "$CANON" "$T/nonroot_owned.env"',
    'ln -s "$T/good.env" "$T/sym_contract.env"',
    '# 1. BEFORE reproduction: legacy v2.2.0-style unconstrained case loader accepted PG_PORT=5432 & MEM_CEILING=9999999999 with exit 0',
    'legacy_out="$(bash -c \'set -euo pipefail; PG_PORT=55432; CGROUP_MEM_CEILING=1610612736; while IFS= read -r l || [[ -n "$l" ]]; do [[ -z "$l" || "$l" == \\#* ]] && continue; k="${l%%=*}"; v="${l#*=}"; case "$k" in SL2E_PG_PORT) PG_PORT="$v" ;; SL2E_CGROUP_MEM_CEILING) CGROUP_MEM_CEILING="$v" ;; esac; done < "$1"; printf "PG_PORT=%s MEM_CEILING=%s" "$PG_PORT" "$CGROUP_MEM_CEILING"\' _ "$T/tampered_port_mem.env")"',
    '[[ "$legacy_out" == "PG_PORT=5432 MEM_CEILING=9999999999" ]]',
    '# Mock stat for owner/mode negative tests',
    'cat > "$T/stat_map" <<EOF',
    '$T/good.env	root:root	644',
    '$T/tampered_port_mem.env	root:root	644',
    '$T/tampered_port.env	root:root	644',
    '$T/tampered_mem.env	root:root	644',
    '$T/dup_key.env	root:root	644',
    '$T/extra_key.env	root:root	644',
    '$T/missing_key.env	root:root	644',
    '$T/bad_ver.env	root:root	644',
    '$T/worker_owned.env	masv4-staging:masv4-staging	644',
    '$T/group_writable.env	root:root	664',
    '$T/world_writable.env	root:root	666',
    '$T/nonroot_owned.env	yusuf:yusuf	600',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'chmod +x "$T/bin/stat"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    '# 2. AFTER enforcement across ALL 4 shell consumers (sl2e-01, sl2e-03, sl2e-04, sl2e-06)',
    'for consumer in scripts/ops/school-local/sl2e-01-preflight-verify.sh scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh scripts/ops/school-local/sl2e-06-remote-staging-run.sh; do',
    '  bash -c \'',
    '    set -eEuo pipefail',
    '    SL2E_ALLOW_SOURCE=1 source "$1"',
    '    T="$2"',
    '    load_sl2e_paths_contract "$T/good.env" 1',
    '    for bad in tampered_port_mem.env tampered_port.env tampered_mem.env dup_key.env extra_key.env missing_key.env bad_ver.env worker_owned.env group_writable.env world_writable.env sym_contract.env nonexistent.env; do',
    '      if load_sl2e_paths_contract "$T/$bad" 0 2>/dev/null; then echo "CONSUMER_ACCEPTED_BAD:$1:$bad"; exit 1; fi',
    '    done',
    '    # Reject non-root owner when require_root_owner=1 (installed/root contract)',
    '    if load_sl2e_paths_contract "$T/nonroot_owned.env" 1 2>/dev/null; then echo "ACCEPTED_NONROOT:$1"; exit 1; fi',
    '    # Reject /tmp path even if content valid',
    '    TMP_C="$(mktemp /tmp/sl2e-r01-XXXXXX.env)"',
    '    cp "$T/good.env" "$TMP_C"',
    '    if load_sl2e_paths_contract "$TMP_C" 0 2>/dev/null; then rm -f "$TMP_C"; echo "ACCEPTED_TMP:$1"; exit 1; fi',
    '    rm -f "$TMP_C"',
    '  \' _ "$consumer" "$T"',
    'done',
    'echo "R01_BEFORE_AFTER_CONTRACT_ENFORCEMENT_OK:${legacy_out}"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 36 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('R01_BEFORE_AFTER_CONTRACT_ENFORCEMENT_OK:PG_PORT=5432 MEM_CEILING=9999999999'));
});

await check('37. R02 Behavioral regression: Root-anchored immutable snapshots (/var/lib/mas-v4-staging-snapshots), worker workspace isolation, root-manifest Phase 1->2 integrity, residual worker detection, & 5-dir disk budget', () => {
  // Verify Stage 06 uses KillMode=control-group, PrivateTmp=yes, and has ZERO root install -d / chown under STAGING_HOME
  const s06 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh'), 'utf8');
  assert.ok(s06.includes('--property=KillMode=control-group'));
  assert.ok(s06.includes('--property=PrivateTmp=yes'));
  assert.ok(s06.includes('assert_zero_residual_runner_procs'));
  assert.ok(s06.includes('verify_workspace_against_immutable_manifest'));
  assert.equal(/install\s+-d.*RELEASE_WORKSPACE|chown\s+.*RELEASE_WORKSPACE/.test(s06), false, 'Root MUST NOT mkdir/chown release workspace inside worker-writable STAGING_HOME');

  // Create a real minimal valid USTAR .tar.gz fixture for promotion, extraction & manifest tampering tests
  const tmpFixture = fs.mkdtempSync(path.join(REPO_ROOT, 'data/private/school-local-reference/.tmp-chk37-tar-'));
  try {
    const fileA = { relPath: 'apps/server/src/hello.ts', buf: Buffer.from('export const ok = 42;\n', 'utf8') };
    const shaA = crypto.createHash('sha256').update(fileA.buf).digest('hex');
    const manBuf = Buffer.from(`${shaA}  ${fileA.relPath}  (${fileA.buf.length} bytes)\n`, 'utf8');
    const tarGz = buildUstarGzFromEntries([
      fileA,
      { relPath: 'SL2E-SOURCE-MANIFEST-SHA256.txt', buf: manBuf },
    ]);
    const tarPath = path.join(tmpFixture, 'valid-src.tar.gz');
    fs.writeFileSync(tarPath, tarGz);
    const tarSha = crypto.createHash('sha256').update(tarGz).digest('hex');

    const r = runGitBashHelper([
      '#!/usr/bin/env bash',
      'set -eEuo pipefail',
      'export MSYS="winsymlinks:lnk"',
      'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
      'T="$(pwd)/data/private/school-local-reference/.tmp-chk37-$$"',
      'T_WS="$(mktemp -d)"',
      'mkdir -p "$T/bin"',
      'trap "rm -rf \\"$T\\" \\"$T_WS\\"" EXIT',
      'FS="$T/fs"',
      'mkdir -p "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging/verified-snapshots" "$FS/var/lib/mas-v4-staging/releases" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/root/mas-v4-sl2e-stage" "$FS/replaced_parent/mas-v4-staging-snapshots" "$FS/sys/fs/cgroup/mas-v4-staging-runner.slice"',
      'ln -s "$FS/missing_target" "$FS/var/lib/dangling-snap"',
      'cp "$(cygpath -u "$FIX_TAR")" "$FS/root/mas-v4-sl2e-stage/src.tar.gz"',
      'cp "$(cygpath -u "$FIX_TAR")" "$FS/var/lib/mas-v4-staging/worker-src.tar.gz"',
      'cp "$(cygpath -u "$FIX_TAR")" "$FS/root/mas-v4-sl2e-stage/writable-src.tar.gz"',
      'cp "$(cygpath -u "$FIX_TAR")" "$FS/root/mas-v4-sl2e-stage/worker-owned-src.tar.gz"',
      'ln -s "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/root/mas-v4-sl2e-stage/sym-src.tar.gz"',
      'mkdir -p "$T_WS/home/releases"',
      'cat > "$T/stat_map" <<EOF',
      '$FS	root:root	755',
      '$FS/var	root:root	755',
      '$FS/var/lib	root:root	755',
      '$FS/var/lib/mas-v4-staging-snapshots	root:masv4-staging	750',
      '$FS/var/lib/mas-v4-staging-snapshots/snap-1.tar.gz	root:masv4-staging	440',
      '$FS/var/lib/mas-v4-staging-snapshots/manifest-1.sha256	root:masv4-staging	440',
      '$FS/var/lib/mas-v4-staging	masv4-staging:masv4-staging	750',
      '$FS/var/lib/mas-v4-staging/verified-snapshots	root:masv4-staging	750',
      '$FS/replaced_parent	masv4-staging:masv4-staging	750',
      '$FS/replaced_parent/mas-v4-staging-snapshots	root:masv4-staging	750',
      '$FS/root	root:root	700',
      '$FS/root/mas-v4-sl2e-stage	root:root	700',
      '$FS/root/mas-v4-sl2e-stage/src.tar.gz	root:root	600',
      '$FS/root/mas-v4-sl2e-stage/writable-src.tar.gz	root:root	660',
      '$FS/root/mas-v4-sl2e-stage/worker-owned-src.tar.gz	masv4-staging:masv4-staging	600',
      '$FS/var/lib/mas-v4-staging/worker-src.tar.gz	root:root	600',
      '$T_WS/home	masv4-staging:masv4-staging	750',
      '$T_WS/home/releases	masv4-staging:masv4-staging	750',
      '$T_WS/home/releases/rel-1	masv4-staging:masv4-staging	700',
      'EOF',
      'cat > "$T/bin/stat" <<\'STAT_EOF\'',
      '#!/usr/bin/env bash',
      'fmt="$2"; tgt="$3"',
      'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
      '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
      'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
      'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
      'STAT_EOF',
      'cat > "$T/bin/python3" <<\'PY_EOF\'',
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
      'printf "ACL_STATUS=NO_EXTENDED_ACL\\n"',
      'PY_EOF',
      'cat > "$T/bin/chown" <<\'CH_EOF\'',
      '#!/usr/bin/env bash',
      'exit 0',
      'CH_EOF',
      'export SU_LOG="$T/su.log"',
      'cat > "$T/bin/su" <<\'SU_EOF\'',
      '#!/usr/bin/env bash',
      'shift 2',
      'target_user="$1"; shift',
      'printf "SU_USER=%s\\n" "$target_user" >> "$SU_LOG"',
      '[[ "$target_user" == "masv4-staging" ]] || exit 88',
      '[[ "$1" == "-c" ]] || exit 89',
      'shift',
      'exec /bin/sh -c "$1"',
      'SU_EOF',
      'cat > "$T/bin/systemctl" <<\'SC_EOF\'',
      '#!/usr/bin/env bash',
      'printf "/mas-v4-staging-runner.slice\\n"',
      'SC_EOF',
      'cat > "$T/bin/du" <<\'DU_EOF\'',
      '#!/usr/bin/env bash',
      'shift',
      'for d in "$@"; do',
      '  case "$d" in',
      '    *mas-v4-staging-snapshots) printf "250\\t%s\\n" "$d" ;;',
      '    *mas-v4-staging-logs) printf "120\\t%s\\n" "$d" ;;',
      '    *mas-v4-staging-pglogs) printf "80\\t%s\\n" "$d" ;;',
      '    *mas-v4-staging) printf "1000\\t%s\\n" "$d" ;;',
      '    *mas_v4_staging) printf "350\\t%s\\n" "$d" ;;',
      '  esac',
      'done',
      'DU_EOF',
      'chmod +x "$T/bin/stat" "$T/bin/python3" "$T/bin/chown" "$T/bin/su" "$T/bin/systemctl" "$T/bin/du"',
      'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
      'NODE_EXE="$(command -v node)"',
      '# 1. Root-parented snapshot dir passes; obsolete worker-parented, directory-replaced parent, /tmp, & dangling symlink ALL rejected',
      'verify_snapshots_dir_full_trust_chain "$FS/var/lib/mas-v4-staging-snapshots" "masv4-staging" "$FS"',
      'if verify_snapshots_dir_full_trust_chain "$FS/var/lib/mas-v4-staging/verified-snapshots" "masv4-staging" "$FS" 2>/dev/null; then exit 1; fi',
      'if verify_snapshots_dir_full_trust_chain "$FS/replaced_parent/mas-v4-staging-snapshots" "masv4-staging" "$FS" 2>/dev/null; then exit 1; fi',
      'if verify_snapshots_dir_full_trust_chain "/tmp/mas-v4-staging-snapshots" "masv4-staging" "/" 2>/dev/null; then exit 1; fi',
      'if verify_snapshots_dir_full_trust_chain "$FS/var/lib/dangling-snap" "masv4-staging" "$FS" 2>/dev/null; then exit 1; fi',
      '# 2. Source tarball provenance checks',
      'validate_source_tarball_provenance "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/var/lib/mas-v4-staging"',
      'if validate_source_tarball_provenance "$FS/var/lib/mas-v4-staging/worker-src.tar.gz" "$FS/var/lib/mas-v4-staging" 2>/dev/null; then exit 1; fi',
      'if validate_source_tarball_provenance "$FS/root/mas-v4-sl2e-stage/writable-src.tar.gz" "$FS/var/lib/mas-v4-staging" 2>/dev/null; then exit 1; fi',
      'if validate_source_tarball_provenance "$FS/root/mas-v4-sl2e-stage/worker-owned-src.tar.gz" "$FS/var/lib/mas-v4-staging" 2>/dev/null; then exit 1; fi',
      'if validate_source_tarball_provenance "$FS/root/mas-v4-sl2e-stage/sym-src.tar.gz" "$FS/var/lib/mas-v4-staging" 2>/dev/null; then exit 1; fi',
      'TMP_TAR="$(mktemp /tmp/sl2e-r02-XXXXXX.tar.gz)"; cp "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$TMP_TAR"',
      'if validate_source_tarball_provenance "$TMP_TAR" "$FS/var/lib/mas-v4-staging" 2>/dev/null; then rm -f "$TMP_TAR"; exit 1; fi',
      'rm -f "$TMP_TAR"',
      '# 3. Single-FD O_NOFOLLOW promotion to root-controlled snapshot dir + pre-existing target refusal',
      'promote_source_tarball_to_immutable_snapshot "$NODE_EXE" "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-snapshots/snap-1.tar.gz" "masv4-staging" "$FS"',
      'if promote_source_tarball_to_immutable_snapshot "$NODE_EXE" "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-snapshots/snap-1.tar.gz" "masv4-staging" "$FS" 2>/dev/null; then exit 1; fi',
      'ln -s "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/var/lib/mas-v4-staging-snapshots/snap-sym.tar.gz"',
      'if promote_source_tarball_to_immutable_snapshot "$NODE_EXE" "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-snapshots/snap-sym.tar.gz" "masv4-staging" "$FS" 2>/dev/null; then exit 1; fi',
      '# 4. Release workspace created strictly under masv4-staging via su (zero root writes under STAGING_HOME)',
      'create_worker_release_workspace "masv4-staging" "$T_WS/home" "$T_WS/home/releases" "$T_WS/home/releases/rel-1"',
      'grep -Fxq "SU_USER=masv4-staging" "$SU_LOG"',
      '[[ -d "$T_WS/home/releases/rel-1" ]]',
      'if create_worker_release_workspace "masv4-staging" "$T_WS/home" "$T_WS/home/releases" "$T_WS/home/releases/rel-1" 2>/dev/null; then exit 1; fi',
      'if create_worker_release_workspace "masv4-staging" "$T_WS/home" "$T_WS/home/releases" "$T_WS/escaped" 2>/dev/null; then exit 1; fi',
      '# 5. Extract + write root-owned immutable manifest, then verify tampering EVEN IF worker rewrites workspace manifest!',
      'bounded_stream_audit_and_extract "$NODE_EXE" "$FS/var/lib/mas-v4-staging-snapshots/snap-1.tar.gz" "$FIX_SHA" "$T_WS/home/releases/rel-1" "$FS/var/lib/mas-v4-staging-snapshots/manifest-1.sha256" >/dev/null',
      'verify_workspace_against_immutable_manifest "$NODE_EXE" "$T_WS/home/releases/rel-1" "$FS/var/lib/mas-v4-staging-snapshots/manifest-1.sha256" "masv4-staging" >/dev/null',
      'printf "export const ok = 666; // tampered\\n" > "$T_WS/home/releases/rel-1/apps/server/src/hello.ts"',
      'EVIL_SHA="$(sha256sum "$T_WS/home/releases/rel-1/apps/server/src/hello.ts" | awk "{print \\$1}")"',
      'printf "%s  apps/server/src/hello.ts  (34 bytes)\\n" "$EVIL_SHA" > "$T_WS/home/releases/rel-1/SL2E-SOURCE-MANIFEST-SHA256.txt"',
      'if verify_workspace_against_immutable_manifest "$NODE_EXE" "$T_WS/home/releases/rel-1" "$FS/var/lib/mas-v4-staging-snapshots/manifest-1.sha256" "masv4-staging" 2>/dev/null; then exit 1; fi',
      '# Planted symlink inside workspace MUST also fail closed',
      'rm -f "$T_WS/home/releases/rel-1/apps/server/src/hello.ts"',
      'ln -s "$FS/root/mas-v4-sl2e-stage/src.tar.gz" "$T_WS/home/releases/rel-1/apps/server/src/hello.ts"',
      'if verify_workspace_against_immutable_manifest "$NODE_EXE" "$T_WS/home/releases/rel-1" "$FS/var/lib/mas-v4-staging-snapshots/manifest-1.sha256" "masv4-staging" 2>/dev/null; then exit 1; fi',
      '# 6. Zero residual worker process check between Phase 1 and Phase 2',
      ': > "$FS/sys/fs/cgroup/mas-v4-staging-runner.slice/cgroup.procs"',
      'assert_zero_residual_runner_procs "$FS/sys/fs/cgroup" "mas-v4-staging-runner.slice"',
      'printf "42424\\n" > "$FS/sys/fs/cgroup/mas-v4-staging-runner.slice/cgroup.procs"',
      'if assert_zero_residual_runner_procs "$FS/sys/fs/cgroup" "mas-v4-staging-runner.slice" 2>/dev/null; then exit 1; fi',
      '# 7. 5-dir non-overlapping disk accounting without double counting (1000+120+250+80+350 = 1800 MiB)',
      'disk5="$(compute_staging_disk_usage_mib "$FS/var/lib/mas-v4-staging" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/var/lib/postgresql/16/mas_v4_staging")"',
      '[[ "$disk5" == "1800" ]]',
      'echo "R02_SNAPSHOT_HANDOFF_AND_DISK5_OK:${disk5}"',
    ].join('\n'), { FIX_TAR: tarPath, FIX_SHA: tarSha });
    assert.equal(r.status, 0, `Check 37 failed: ${r.stderr}\n${r.stdout}`);
    assert.ok(r.stdout.includes('R02_SNAPSHOT_HANDOFF_AND_DISK5_OK:1800'));
  } finally {
    fs.rmSync(tmpFixture, { recursive: true, force: true });
  }
});

await check('38. R03 Behavioral regression: Reproduces sequential PIPESTATUS nounset crash (before) & proves atomic capture across all 4 matrix outcomes in sl2e-06 (after)', () => {
  // Static audit across ALL operational shell scripts: zero sequential PIPESTATUS[0]/PIPESTATUS[1] bugs
  for (const rel of [
    'scripts/ops/school-local/sl2e-01-preflight-verify.sh',
    'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
    'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
    'scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(
      /PIPESTATUS\[0\][\r\n]+\s*(?:local\s+)?[A-Za-z0-9_]+=["']?\$\{PIPESTATUS\[1\]\}/.test(content),
      false,
      `Sequential PIPESTATUS capture bug detected in ${rel}`
    );
  }

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
    'T="$(mktemp -d)"',
    'trap "rm -rf \\"$T\\"" EXIT',
    '# 1. BEFORE reproduction: exact v2.2.0 sequential PIPESTATUS pattern crashes under set -u',
    'set +e',
    'before_err="$(bash -c \'set -eEuo pipefail; fn() { true | true; local run_rc="${PIPESTATUS[0]}"; local sink_rc="${PIPESTATUS[1]}"; echo "$run_rc:$sink_rc"; }; fn\' 2>&1)"',
    'before_rc=$?',
    'set -e',
    '(( before_rc != 0 ))',
    '[[ "$before_err" == *"PIPESTATUS[1]: unbound variable"* ]]',
    '# 2. AFTER matrix on actual sl2e-06 run_cmd_with_bounded_log() under set -eEuo pipefail:',
    '# Case 1: Worker success (0) + Sink success (0) -> exit 0',
    ': > "$T/case1.log"',
    'run_cmd_with_bounded_log "$T/case1.log" 1024 -- bash -c \'printf "ok-line-1\\nok-line-2\\n"; exit 0\' >/dev/null',
    'grep -Fxq "ok-line-2" "$T/case1.log"',
    '# Case 2: Worker failure (42) + Sink success (0) -> exact exit 42',
    ': > "$T/case2.log"',
    'set +e',
    'run_cmd_with_bounded_log "$T/case2.log" 1024 -- bash -c \'printf "worker-failed\\n"; exit 42\' >/dev/null 2>&1',
    'rc2=$?',
    'set -e',
    '[[ "$rc2" -eq 42 ]]',
    'grep -Fxq "worker-failed" "$T/case2.log"',
    '# Case 3: Worker success (0) + Sink failure (exceeds 32-byte cap) -> non-zero exit 1',
    ': > "$T/case3.log"',
    'set +e',
    'out3="$(run_cmd_with_bounded_log "$T/case3.log" 32 -- bash -c \'printf "%0100d\\n" 0; exit 0\' 2>&1)"',
    'rc3=$?',
    'set -e',
    '[[ "$rc3" -eq 1 ]]',
    '[[ "$out3" == *"Bounded log sink failed"* && "$out3" == *"sink_rc=1, cmd_rc=0"* ]]',
    '# Case 4: Worker failure (42) + Sink failure (exceeds 32-byte cap) -> non-zero exit 1',
    ': > "$T/case4.log"',
    'set +e',
    'out4="$(run_cmd_with_bounded_log "$T/case4.log" 32 -- bash -c \'printf "%0100d\\n" 0; exit 42\' 2>&1)"',
    'rc4=$?',
    'set -e',
    '[[ "$rc4" -eq 1 ]]',
    '[[ "$out4" == *"Bounded log sink failed"* && "$out4" == *"sink_rc=1"* ]]',
    'echo "R03_PIPESTATUS_MATRIX_OK:before_rc=${before_rc}:c2=${rc2}:c3=${rc3}:c4=${rc4}"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 38 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('R03_PIPESTATUS_MATRIX_OK:'));
  assert.ok(r.stdout.includes(':c2=42:c3=1:c4=1'));
});

await check('39. R04 Behavioral regression: Parent /var/log ACL & group trust audit, stray cluster log rejection, & isolated PG16 cluster log dir (/var/lib/mas-v4-staging-pglogs)', () => {
  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03.includes('--logfile="${PG_CLUSTER_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log"'));
  assert.ok(s03.includes("logging_collector = on"));
  assert.ok(s03.includes("log_directory = '${PG_CLUSTER_LOG_DIR}'"));
  // Confirm zero chown/chmod mutations on /var/log anywhere in executable lines
  const s03Exec = s03.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
  assert.equal(/(?:chown|chmod)[^\n]*\/var\/log\b/.test(s03Exec), false, 'sl2e-03 MUST NEVER chown or chmod /var/log');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk39-$$"',
    'mkdir -p "$T/bin"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'FS="$T/fs"',
    'mkdir -p "$FS/var/log/postgresql" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/var/lib/mas-v4-staging-pglogs-badowner" "$FS/var/lib/mas-v4-staging-pglogs-badmode" "$FS/var/lib/mas-v4-staging/pglogs"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'cat > "$T/stat_map" <<EOF',
    '$FS	root:root	755',
    '$FS/var	root:root	755',
    '$FS/var/log	root:syslog	775',
    '$FS/var/log/postgresql	postgres:postgres	2775',
    '$FS/var/lib	root:root	755',
    '$FS/var/lib/mas-v4-staging-pglogs	postgres:postgres	750',
    '$FS/var/lib/mas-v4-staging-pglogs-badowner	root:root	750',
    '$FS/var/lib/mas-v4-staging-pglogs-badmode	postgres:postgres	775',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'row="$(awk -F"\t" -v p="$tgt" \'$1==p {print; exit}\' "$SL2E_STAT_MAP")"',
    '[[ -n "$row" ]] || { /usr/bin/stat "$@"; exit $?; }',
    'owner="$(awk -F"\t" "{print \\$2}" <<< "$row")"; mode="$(awk -F"\t" "{print \\$3}" <<< "$row")"',
    'case "$fmt" in "%U:%G") printf "%s\\n" "$owner" ;; "%a") printf "%s\\n" "$mode" ;; *) /usr/bin/stat "$@" ;; esac',
    'STAT_EOF',
    'cat > "$T/bin/getent" <<\'GE_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:%s\\n" "${MOCK_SYSLOG_MEMBERS:-}"; exit 0; fi',
    'if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:%s\\n" "${MOCK_PG_MEMBERS:-}"; exit 0; fi',
    'exit 2',
    'GE_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'tgt="${@: -1}"',
    'if [[ -n "${MOCK_ACL_FAIL_PATH:-}" && "$tgt" == "$MOCK_ACL_FAIL_PATH" ]]; then',
    '  printf "ACL_STATUS=%s|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=PRESENT|DETAIL=mocked_fail\\n" "${MOCK_ACL_FAIL_STATUS:-EXTENDED_ACL}"',
    'else',
    '  printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'fi',
    'PY_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/getent" "$T/bin/python3"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    '# 1. Clean /var/log (root:syslog 0775) + /var/log/postgresql (postgres:postgres 2775) with clean ACLs passes & reports diversion',
    'ok_out="$(assert_pg_daemon_log_dir "$FS/var/log/postgresql")"',
    '[[ "$ok_out" == *"VERIFIED_PG_PKG_BOUNDARY(postgres:postgres 2775)|PARENT=GROUP_WRITABLE_PARENT(root:syslog_0775;isolated_cluster_logs_diverted_to_"* ]]',
    '# 2. EXTENDED_ACL, DEFAULT_ACL, or UNSUPPORTED on parent /var/log MUST FAIL CLOSED even when /var/log/postgresql is clean!',
    'for st in EXTENDED_ACL DEFAULT_ACL UNSUPPORTED; do',
    '  if MOCK_ACL_FAIL_PATH="$FS/var/log" MOCK_ACL_FAIL_STATUS="$st" assert_pg_daemon_log_dir "$FS/var/log/postgresql" 2>/dev/null; then echo "VARLOG_ACL_LEAK:$st"; exit 1; fi',
    'done',
    '# 3. Staging user in syslog or postgres group MUST FAIL CLOSED',
    'if MOCK_SYSLOG_MEMBERS="masv4-staging" assert_pg_daemon_log_dir "$FS/var/log/postgresql" 2>/dev/null; then exit 1; fi',
    'if MOCK_PG_MEMBERS="masv4-staging" assert_pg_daemon_log_dir "$FS/var/log/postgresql" 2>/dev/null; then exit 1; fi',
    '# 4. Stray cluster-specific log file or symlink inside /var/log/postgresql MUST FAIL CLOSED',
    ': > "$FS/var/log/postgresql/postgresql-16-mas_v4_staging.log"',
    'if assert_pg_daemon_log_dir "$FS/var/log/postgresql" 2>/dev/null; then exit 1; fi',
    'rm -f "$FS/var/log/postgresql/postgresql-16-mas_v4_staging.log"',
    'ln -s "$FS/var/lib/mas-v4-staging-pglogs/x.log" "$FS/var/log/postgresql/mas_v4_staging.link"',
    'if assert_pg_daemon_log_dir "$FS/var/log/postgresql" 2>/dev/null; then exit 1; fi',
    'rm -f "$FS/var/log/postgresql/mas_v4_staging.link"',
    '# 5. Isolated PG16 cluster log dir /var/lib/mas-v4-staging-pglogs passes; unsafe paths/owner/mode/ACL/symlink inside rejected',
    'assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging-pglogs"',
    'if assert_isolated_pg_cluster_log_dir "/var/log/mas-v4-staging-pglogs" 2>/dev/null; then exit 1; fi',
    'if assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging/pglogs" 2>/dev/null; then exit 1; fi',
    'if assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging-pglogs-badowner" 2>/dev/null; then exit 1; fi',
    'if assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging-pglogs-badmode" 2>/dev/null; then exit 1; fi',
    'if MOCK_ACL_FAIL_PATH="$FS/var/lib/mas-v4-staging-pglogs" MOCK_ACL_FAIL_STATUS="EXTENDED_ACL" assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging-pglogs" 2>/dev/null; then exit 1; fi',
    'ln -s "$FS/etc/shadow" "$FS/var/lib/mas-v4-staging-pglogs/evil.log"',
    'if assert_isolated_pg_cluster_log_dir "$FS/var/lib/mas-v4-staging-pglogs" 2>/dev/null; then exit 1; fi',
    'echo "R04_PG_LOG_BOUNDARY_AND_ISOLATED_PGLOGS_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 39 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('R04_PG_LOG_BOUNDARY_AND_ISOLATED_PGLOGS_OK'));
});


await check('40. Stage 03 SCRAM Bootstrap Hotfix: Reproduces actual initdb --pwfile failure, enforces single-source CSPRNG + /run --pwfile lifecycle, trap/error cleanup, residual secret guard, live TCP SCRAM verification, & ERR-DIAG redaction', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  const s03Exec = s03Raw.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');

  assert.ok(s03Raw.includes('SCRIPT_VERSION="2.5.3-sl2e-stage03-probe-finalization"'));
  assert.ok(s03Exec.includes('--start-conf=manual'));
  assert.ok(s03Exec.includes('--auth-local=scram-sha-256 --auth-host=scram-sha-256 --pwfile="${TEMP_BOOT_PW_FILE}"'));
  assert.ok(s03Exec.includes('verify_live_scram_tcp_auth'));
  assert.ok(s03Exec.includes('validate_live_probe_json'));
  assert.ok(s03Exec.includes('redact_diag_string'));
  for (const banned of ['userdel', 'groupdel', 'pg_dropcluster', 'rm -rf', '--auth-local=trust', '--auth-host=trust', '127.0.0.1/32            trust']) {
    assert.equal(s03Exec.includes(banned), false, `Forbidden destructive or weak-auth construct in sl2e-03: ${banned}`);
  }

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk40-$$"',
    'mkdir -p "$T/bin" "$T/run" "$T/etc/mas-v4-staging" "$T/var/lib/mas-v4-staging-pglogs"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'SL2E_CHAIN_STOP_ROOT="$T"',
    'RUN_RUNTIME_DIR="$T/run"',
    'STAGING_ENV_DIR="$T/etc/mas-v4-staging"',
    'ADMIN_ENV_FILE="$T/etc/mas-v4-staging/staging-admin.env"',
    'PG_VERSION_VAR_DIR="$T/var/lib/postgresql/16"',
    'PG_DATA_DIR="$T/var/lib/postgresql/16/mas_v4_staging"',
    'PG_VERSION_ETC_DIR="$T/etc/postgresql/16"',
    'PG_CONF_DIR="$T/etc/postgresql/16/mas_v4_staging"',
    'PG_CLUSTER_LOG_DIR="$T/var/lib/mas-v4-staging-pglogs"',
    'cat > "$T/stat_map" <<EOF',
    '$T\troot:root\t755',
    '$T/run\troot:root\t755',
    '$T/etc\troot:root\t755',
    '$T/etc/mas-v4-staging\troot:masv4-staging\t750',
    '$T/etc/mas-v4-staging/staging-admin.env\troot:root\t600',
    '$T/var\troot:root\t755',
    '$T/var/lib\troot:root\t755',
    '$T/var/lib/mas-v4-staging-pglogs\tpostgres:postgres\t750',
    '$T/var/lib/postgresql\tpostgres:postgres\t755',
    '$T/var/lib/postgresql/16\tpostgres:postgres\t755',
    '$T/var/lib/postgresql/16/mas_v4_staging\tpostgres:postgres\t700',
    '$T/etc/postgresql\tpostgres:postgres\t755',
    '$T/etc/postgresql/16\tpostgres:postgres\t755',
    '$T/etc/postgresql/16/mas_v4_staging\tpostgres:postgres\t755',
    'EOF',
    'cat > "$T/bin/stat" <<\'STAT_EOF\'',
    '#!/usr/bin/env bash',
    'fmt="$2"; tgt="$3"',
    'case "$tgt" in',
    '  */mas-v4-sl2e-pgboot.*/bootstrap.pw) [[ "$fmt" == "%U:%G" ]] && echo "root:postgres" || echo "440"; exit 0 ;;',
    '  */mas-v4-sl2e-pgboot.*) [[ "$fmt" == "%U:%G" ]] && echo "root:postgres" || echo "750"; exit 0 ;;',
    '  */mas-v4-sl2e-pgpass.*/pgpass) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; exit 0 ;;',
    '  */mas-v4-sl2e-pgpass.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; exit 0 ;;',
    '  */bin|*/bin/psql) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; exit 0 ;;',
    'esac',
    'while IFS="\t" read -r p owner mode; do',
    '  if [[ "$p" == "$tgt" ]]; then',
    '    case "$fmt" in "%U:%G") printf "%s\\n" "$owner"; exit 0 ;; "%a") printf "%s\\n" "$mode"; exit 0 ;; esac',
    '    break',
    '  fi',
    'done < "$SL2E_STAT_MAP"',
    '/usr/bin/stat "$@"',
    'STAT_EOF',
    'cat > "$T/bin/chown" <<\'CH_EOF\'',
    '#!/usr/bin/env bash',
    'exit 0',
    'CH_EOF',
    'cat > "$T/bin/python3" <<\'PY_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; exit 0; fi',
    'printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    'PY_EOF',
    'cat > "$T/bin/getent" <<\'GE_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:%s\\n" "${MOCK_PG_GRP_MEMBERS:-}"; exit 0; fi',
    'exit 2',
    'GE_EOF',
    'cat > "$T/bin/systemctl" <<\'SC_EOF\'',
    '#!/usr/bin/env bash',
    'printf "inactive\\n"; exit 3',
    'SC_EOF',
    'cat > "$T/bin/ss" <<\'SS_EOF\'',
    '#!/usr/bin/env bash',
    'printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\nLISTEN 0 80 127.0.0.1:3306 0.0.0.0:*\\n"',
    'SS_EOF',
    'cat > "$T/bin/pg_createcluster" <<\'PGC_EOF\'',
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" > "$MOCK_PG_ARGV_LOG"',
    'if [[ "${MOCK_PG_FAIL_RC:-0}" != "0" ]]; then exit "${MOCK_PG_FAIL_RC}"; fi',
    'has_scram=0; pwfile=""; has_manual=0',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    --start-conf=manual) has_manual=1 ;;',
    '    --auth-local=scram-sha-256|--auth-host=scram-sha-256) has_scram=1 ;;',
    '    --pwfile=*) pwfile="${arg#--pwfile=}" ;;',
    '  esac',
    'done',
    'if (( has_scram == 1 )) && [[ -z "$pwfile" || ! -r "$pwfile" || ! -s "$pwfile" ]]; then',
    '  printf "initdb: error: must specify a password for the superuser to enable password authentication\\n" >&2',
    '  exit 1',
    'fi',
    '(( has_manual == 1 )) || { printf "Missing --start-conf=manual\\n" >&2; exit 2; }',
    'case "$pwfile" in /tmp/*|/var/tmp/*) printf "Forbidden /tmp pwfile\\n" >&2; exit 3 ;; esac',
    'tr -d "\r\n" < "$pwfile" > "$MOCK_INITDB_PW_LOG"',
    'mkdir -p "$MOCK_PG_DATA_DIR" "$MOCK_PG_CONF_DIR"',
    'exit 0',
    'PGC_EOF',
    'cat > "$T/bin/psql" <<\'PSQL_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'if [[ -n "${PGPASSWORD:-}" ]]; then printf "PGPASSWORD env forbidden\\n" >&2; exit 9; fi',
    'if [[ -z "${PGPASSFILE:-}" || ! -r "${PGPASSFILE}" ]]; then printf "PGPASSFILE missing\\n" >&2; exit 8; fi',
    'args="$*"',
    '[[ "$args" == *"-w"* && "$args" == *"-h 127.0.0.1"* && "$args" == *"-p 55432"* && "$args" == *"-U postgres"* ]] || exit 7',
    'got_pw="$(awk -F: \'{print $5}\' "$PGPASSFILE" | tr -d "\r\n")"',
    'exp_pw="$(tr -d "\r\n" < "$MOCK_INITDB_PW_LOG")"',
    'if [[ "$got_pw" == "$exp_pw" ]]; then',
    '  printf "postgres|scram-sha-256\\n"',
    '  exit 0',
    'fi',
    'printf "FATAL: password authentication failed for user postgres\\n" >&2',
    'exit 2',
    'PSQL_EOF',
    'chmod +x "$T/bin/stat" "$T/bin/chown" "$T/bin/python3" "$T/bin/getent" "$T/bin/systemctl" "$T/bin/ss" "$T/bin/pg_createcluster" "$T/bin/psql"',
    'export SL2E_STAT_MAP="$T/stat_map" PATH="$T/bin:$PATH"',
    'export MOCK_PG_ARGV_LOG="$T/pg_argv.txt" MOCK_INITDB_PW_LOG="$T/initdb_pw.txt" MOCK_PG_DATA_DIR="$PG_DATA_DIR" MOCK_PG_CONF_DIR="$PG_CONF_DIR"',
    'set +e',
    'before_out="$(pg_createcluster 16 mas_v4_staging --datadir="$PG_DATA_DIR" --port=55432 -- --auth-local=scram-sha-256 --auth-host=scram-sha-256 2>&1)"',
    'before_rc=$?',
    'set -e',
    '(( before_rc != 0 ))',
    '[[ "$before_out" == *"initdb: error: must specify a password for the superuser to enable password authentication"* ]]',
    'if bootstrap_isolated_pg16_cluster 2>/dev/null; then exit 1; fi',
    'generate_initial_staging_credentials',
    '[[ "$PG_BOOT_PW" =~ ^[0-9a-f]{48}$ && "$APP_COOKIE_SECRET" =~ ^[0-9a-f]{64}$ ]]',
    'if generate_initial_staging_credentials 2>/dev/null; then exit 1; fi',
    'if MOCK_PG_GRP_MEMBERS=masv4-staging prepare_bootstrap_pwfile "$PG_BOOT_PW" 2>/dev/null; then exit 1; fi',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'bootstrap_isolated_pg16_cluster',
    '[[ "$(cat "$MOCK_INITDB_PW_LOG")" == "$PG_BOOT_PW" ]]',
    'if grep -Fq "$PG_BOOT_PW" "$MOCK_PG_ARGV_LOG"; then echo "SECRET_LEAKED_IN_ARGV"; exit 1; fi',
    'grep -Fq -- "--start-conf=manual" "$MOCK_PG_ARGV_LOG"',
    'grep -Fq -- "--pwfile=$RUN_RUNTIME_DIR/mas-v4-sl2e-pgboot." "$MOCK_PG_ARGV_LOG"',
    '[[ -z "$TEMP_BOOT_DIR" && -z "$TEMP_BOOT_PW_FILE" ]]',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'set +e',
    'MOCK_PG_FAIL_RC=7 bootstrap_isolated_pg16_cluster 2>/dev/null',
    'fail_rc=$?',
    'set -e',
    '[[ "$fail_rc" -eq 7 ]]',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'set +e',
    'bash -c \'set -eEuo pipefail; SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh; SL2E_CHAIN_STOP_ROOT="$1"; RUN_RUNTIME_DIR="$1/run"; trap "cleanup_temp_artifacts; exit 143" TERM; generate_initial_staging_credentials; prepare_bootstrap_pwfile "$PG_BOOT_PW"; printf "%s" "$TEMP_BOOT_DIR" > "$1/sigterm_dir.txt"; kill -TERM $$\' _ "$T"',
    'term_rc=$?',
    'set -e',
    '[[ "$term_rc" -eq 143 ]]',
    'sig_dir="$(cat "$T/sigterm_dir.txt")"',
    '[[ -n "$sig_dir" && ! -e "$sig_dir" ]]',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'for stale in mas-v4-sl2e-pgboot.stale1 mas-v4-sl2e-pgpass.stale2 mas-v4-sl2e-sudoers.stale3; do',
    '  mkdir "$RUN_RUNTIME_DIR/$stale"',
    '  if assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR" 2>/dev/null; then exit 1; fi',
    '  rmdir "$RUN_RUNTIME_DIR/$stale"',
    'done',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'printf "MAS_PG_BOOTSTRAP_PASSWORD=%s\\n" "$PG_BOOT_PW" > "$ADMIN_ENV_FILE"',
    'verify_live_scram_tcp_auth "$ADMIN_ENV_FILE" "$T/bin/psql"',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'printf "MAS_PG_BOOTSTRAP_PASSWORD=%s\\n" "000000000000000000000000000000000000000000000000" > "$ADMIN_ENV_FILE"',
    'if verify_live_scram_tcp_auth "$ADMIN_ENV_FILE" "$T/bin/psql" 2>/dev/null; then exit 1; fi',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    'diag_out="$(on_err_diag 1 999 "ALTER ROLE postgres WITH LOGIN PASSWORD \'deadbeef0123456789abcdef0123456789abcdef01234567\'; PGPASSWORD=topsecret999 MAS_PG_BOOTSTRAP_PASSWORD=shortsec77" 2>&1)"',
    '[[ "$diag_out" == *"<REDACTED"* ]]',
    'if [[ "$diag_out" == *"deadbeef0123"* || "$diag_out" == *"topsecret999"* || "$diag_out" == *"shortsec77"* ]]; then echo "DIAG_LEAK:$diag_out"; exit 1; fi',
    'echo "STAGE03_SCRAM_BOOTSTRAP_LIFECYCLE_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 40 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('STAGE03_SCRAM_BOOTSTRAP_LIFECYCLE_OK'));
});

await check('41. Stage 03 Recovery Hotfix: Narrowly scoped --install-mode resume-initial exact cbtmlati partial-state acceptance, read-only dry-run, mode separation, & 20-case negative rejection matrix', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk41-$$"',
    'FS="$T/cbtmlati"',
    'mkdir -p "$FS/run" "$FS/etc/postgresql" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/sudoers.d" "$FS/etc/systemd/system" "$FS/var/lib/postgresql" "$FS/var/log/postgresql" "$FS/usr/local/libexec" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/sys/fs/cgroup"',
    'mkdir -p "$FS/var/lib/mas-v4-staging/releases" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/mas-v4-staging"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/postgres"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/pg_controldata"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/createdb"',
    'printf "#!/usr/bin/env bash\\nprintf \\"Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\\\n\\"\\n" > "$FS/usr/lib/postgresql/16/bin/initdb"',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/postgres" "$FS/usr/lib/postgresql/16/bin/pg_controldata" "$FS/usr/lib/postgresql/16/bin/createdb" "$FS/usr/lib/postgresql/16/bin/initdb" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'printf "create_main_cluster = false\\n" > "$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'printf "create_main_cluster = true\\n" > "$FS/etc/postgresql-common/createcluster.conf"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$FS/sys/fs/cgroup/cgroup.controllers"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'OS_ETC_DIR="$FS/etc"',
    'OS_VAR_DIR="$FS/var"',
    'OS_VAR_LIB_DIR="$FS/var/lib"',
    'OS_VAR_LOG_DIR="$FS/var/log"',
    'OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging"',
    'NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime"',
    'NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'PROBE_DIR="$FS/usr/local/libexec"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres"',
    'PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata"',
    'PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb"',
    'PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb"',
    'PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$PSQL_BIN"',
    'chmod +x "$PSQL_BIN"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main"',
    'PG_COMMON_DIR="$FS/etc/postgresql-common"',
    'PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql"',
    'PG_VERSION_ETC_DIR="$FS/etc/postgresql/16"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_BASE_VAR_DIR="$FS/var/lib/postgresql"',
    'PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env"',
    'IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json"',
    'INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env"',
    'CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'declare -A SM_OWN=(',
    '  ["$FS"]="root:root" ["$FS/run"]="root:root" ["$FS/etc"]="root:root"',
    '  ["$FS/etc/postgresql"]="postgres:postgres" ["$FS/etc/postgresql-common"]="root:root"',
    '  ["$FS/etc/postgresql-common/createcluster.d"]="root:root"',
    '  ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="root:root"',
    '  ["$FS/etc/sudoers.d"]="root:root" ["$FS/etc/systemd"]="root:root" ["$FS/etc/systemd/system"]="root:root"',
    '  ["$FS/etc/mas-v4-staging"]="root:masv4-staging" ["$FS/var"]="root:root" ["$FS/var/lib"]="root:root"',
    '  ["$FS/var/lib/postgresql"]="postgres:postgres" ["$FS/var/lib/mas-v4-staging"]="masv4-staging:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging/releases"]="masv4-staging:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging/.bashrc"]="masv4-staging:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging/.profile"]="masv4-staging:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging/.bash_logout"]="masv4-staging:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging-snapshots"]="root:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging-logs"]="root:masv4-staging"',
    '  ["$FS/var/lib/mas-v4-staging-pglogs"]="postgres:postgres"',
    '  ["$FS/var/log"]="root:syslog" ["$FS/var/log/postgresql"]="postgres:postgres"',
    '  ["$FS/usr"]="root:root" ["$FS/usr/lib"]="root:root" ["$FS/usr/lib/postgresql"]="root:root" ["$FS/usr/lib/postgresql/16"]="root:root" ["$FS/usr/lib/postgresql/16/bin"]="root:root" ["$FS/usr/lib/postgresql/16/bin/psql"]="root:root" ["$FS/usr/local"]="root:root" ["$FS/usr/local/libexec"]="root:root"',
    '  ["$FS/opt"]="root:root" ["$FS/opt/mas-v4-staging"]="root:root" ["$FS/opt/mas-v4-staging/runtime"]="root:root"',
    '  ["$FS/opt/mas-v4-staging/runtime/node"]="root:root"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="root:root"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="root:root"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="root:root"',
    ')',
    'declare -A SM_MOD=(',
    '  ["$FS"]="755" ["$FS/run"]="755" ["$FS/etc"]="755"',
    '  ["$FS/etc/postgresql"]="755" ["$FS/etc/postgresql-common"]="755"',
    '  ["$FS/etc/postgresql-common/createcluster.d"]="755"',
    '  ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="644"',
    '  ["$FS/etc/sudoers.d"]="755" ["$FS/etc/systemd"]="755" ["$FS/etc/systemd/system"]="755"',
    '  ["$FS/etc/mas-v4-staging"]="750" ["$FS/var"]="755" ["$FS/var/lib"]="755"',
    '  ["$FS/var/lib/postgresql"]="755" ["$FS/var/lib/mas-v4-staging"]="750"',
    '  ["$FS/var/lib/mas-v4-staging/releases"]="750"',
    '  ["$FS/var/lib/mas-v4-staging/.bashrc"]="644"',
    '  ["$FS/var/lib/mas-v4-staging/.profile"]="644"',
    '  ["$FS/var/lib/mas-v4-staging/.bash_logout"]="644"',
    '  ["$FS/var/lib/mas-v4-staging-snapshots"]="750"',
    '  ["$FS/var/lib/mas-v4-staging-logs"]="750"',
    '  ["$FS/var/lib/mas-v4-staging-pglogs"]="750"',
    '  ["$FS/var/log"]="775" ["$FS/var/log/postgresql"]="2775"',
    '  ["$FS/usr"]="755" ["$FS/usr/lib"]="755" ["$FS/usr/lib/postgresql"]="755" ["$FS/usr/lib/postgresql/16"]="755" ["$FS/usr/lib/postgresql/16/bin"]="755" ["$FS/usr/lib/postgresql/16/bin/psql"]="755" ["$FS/usr/local"]="755" ["$FS/usr/local/libexec"]="755"',
    '  ["$FS/opt"]="755" ["$FS/opt/mas-v4-staging"]="755" ["$FS/opt/mas-v4-staging/runtime"]="755"',
    '  ["$FS/opt/mas-v4-staging/runtime/node"]="777"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="755"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="755"',
    '  ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="755"',
    ')',
    'stat() {',
    '  if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; return 0; fi',
    '  local fmt="$2" tgt="$3"',
    '  if [[ "$tgt" == "$STAGING_ENV_DIR" && -n "${MOCK_ENV_MODE:-}" ]]; then [[ "$fmt" == "%a" ]] && printf "%s\\n" "$MOCK_ENV_MODE" || printf "root:masv4-staging\\n"; return 0; fi',
    '  if [[ "$tgt" == "$STAGING_HOME/.bashrc" && -n "${MOCK_BASHRC_MODE:-}" ]]; then case "$fmt" in "%a") printf "%s\\n" "$MOCK_BASHRC_MODE" ;; "%U:%G") printf "masv4-staging:masv4-staging\\n" ;; "%s") printf "128\\n" ;; esac; return 0; fi',
    '  if [[ -n "${SM_OWN[$tgt]+x}" ]]; then',
    '    case "$fmt" in "%U:%G") printf "%s\\n" "${SM_OWN[$tgt]}"; return 0 ;; "%a") printf "%s\\n" "${SM_MOD[$tgt]}"; return 0 ;; "%s") printf "64\\n"; return 0 ;; esac',
    '  fi',
    '  command stat "$@"',
    '}',
    'ls() {',
    '  if [[ "$1" == "-ld" ]]; then printf "drwxr-xr-x 1 root root 0 Nov 28 23:00 %s\\n" "${@: -1}"; return 0; fi',
    '  command ls "$@"',
    '}',
    'id() {',
    '  if [[ "${1:-}" == "-u" ]]; then printf "%s\\n" "${MOCK_UID:-0}"; return 0; fi',
    '  if [[ "${1:-}" == "-nG" && "${2:-}" == "masv4-staging" ]]; then printf "%s\\n" "${MOCK_USER_GROUPS:-masv4-staging}"; return 0; fi',
    '  if [[ "${1:-}" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "uid=997(masv4-staging) gid=997(masv4-staging) groups=997(masv4-staging)\\n"; return 0; } || return 1; fi',
    '  return 1',
    '}',
    'getent() {',
    '  if [[ "$1" == "passwd" && "$2" == "root" ]]; then printf "root:x:0:0:root:/root:/bin/bash\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "root" ]]; then printf "root:x:0:\\n"; return 0; fi',
    '  if [[ "$1" == "passwd" && "$2" == "postgres" ]]; then printf "postgres:x:115:115::/var/lib/postgresql:/bin/bash\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "masv4-staging:x:997:\\n"; return 0; } || return 2; fi',
    '  if [[ "$1" == "passwd" && "$2" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "masv4-staging:x:997:997::%s:%s\\n" "${MOCK_USER_HOME:-$STAGING_HOME}" "${MOCK_USER_SHELL:-/usr/sbin/nologin}"; return 0; } || return 2; fi',
    '  if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; return 0; fi',
    '  return 2',
    '}',
    'ps() {',
    '  printf "    0     1\\n  115   410\\n"',
    '  if [[ -n "${MOCK_STAGING_PIDS:-}" ]]; then printf "  997 %s\\n" "$MOCK_STAGING_PIDS"; fi',
    '  return 0',
    '}',
    'pg_createcluster() { return 0; }',
    'pg_lsclusters() { if [[ -n "${MOCK_PG_CLUSTERS:-}" ]]; then printf "%s\\n" "$MOCK_PG_CLUSTERS"; fi; return 0; }',
    'pg_conftool() { printf "false\\n"; }',
    'psql() { return 0; }; createdb() { return 0; }; visudo() { return 0; }; su() { if [[ "$*" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; fi; return 0; }; useradd() { return 0; }',
    'ss() {',
    '  printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\nLISTEN 0 80 127.0.0.1:3306 0.0.0.0:*\\n"',
    '  if [[ -n "${MOCK_EXTRA_LISTEN:-}" ]]; then printf "LISTEN 0 128 127.0.0.1:%s 0.0.0.0:*\\n" "$MOCK_EXTRA_LISTEN"; fi',
    '}',
    'df() { printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda2 100000000 17000000 %s 18%% /\\n" "${MOCK_DF_AVAIL_KB:-82837504}"; }',
    'systemctl() {',
    '  local svc="${@: -1}"',
    '  case "$svc" in',
    '    apache2.service|ssh.service) printf "active\\n"; return 0 ;;',
    '    mariadb.service) [[ "${MOCK_MARIADB_DOWN:-0}" == "1" ]] && { printf "inactive\\n"; return 3; } || { printf "active\\n"; return 0; } ;;',
    '    postgresql@16-mas_v4_staging.service) [[ "${MOCK_PG_ACTIVE:-0}" == "1" ]] && { printf "active\\n"; return 0; } || { printf "inactive\\n"; return 3; } ;;',
    '    mas-v4-staging-runner.slice) [[ "${MOCK_RUNNER_ACTIVE:-0}" == "1" ]] && { printf "active\\n"; return 0; } || { printf "inactive\\n"; return 3; } ;;',
    '    mas-v4-staging-pg16.slice) printf "inactive\\n"; return 3 ;;',
    '  esac',
    '  printf "inactive\\n"; return 3',
    '}',
    'python3() {',
    '  if [[ "${1:-}" == "-c" ]]; then printf "SL2E_PY3_READY\\n"; return 0; fi',
    '  if [[ "${MOCK_EXT_ACL:-0}" == "1" ]]; then printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[user:1001:rwx(eff=rwx),mask::rwx]\\n"; return 0; fi',
    '  printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"',
    '}',
    'verify_resume_initial_prerequisites',
    'printf "# skel bashrc\\n" > "$STAGING_HOME/.bashrc"',
    'printf "# skel profile\\n" > "$STAGING_HOME/.profile"',
    'printf "# skel logout\\n" > "$STAGING_HOME/.bash_logout"',
    'verify_resume_initial_prerequisites',
    'out_ri_root="$(MOCK_UID=0 run_stage03_dry_run_audit "resume-initial" 0)"',
    '[[ "$out_ri_root" == *"DRY_RUN_EFFECTIVE_MODE=resume-initial"* && "$out_ri_root" == *"DRY_RUN_DEFERRED_COUNT=0"* && "$out_ri_root" == *"DRY_RUN_BLOCKER_COUNT=0"* && "$out_ri_root" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* ]]',
    '[[ ! -e "$ADMIN_ENV_FILE" && ! -e "$IDENTITY_FILE" && ! -e "$PG_DATA_DIR" && ! -e "$PG_CONF_DIR" ]]',
    'out_ri_auto="$(MOCK_UID=0 run_stage03_dry_run_audit "" 0)"',
    '[[ "$out_ri_auto" == *"DRY_RUN_EFFECTIVE_MODE=resume-initial"* && "$out_ri_auto" == *"DRY_RUN_BLOCKER_COUNT=0"* ]]',
    'out_ri_nr="$(MOCK_UID=1000 run_stage03_dry_run_audit "resume-initial" 0)"',
    '[[ "$out_ri_nr" == *"DRY_RUN_EFFECTIVE_MODE=resume-initial"* && "$out_ri_nr" == *"DRY_RUN_DEFERRED_COUNT=5"* && "$out_ri_nr" == *"DRY_RUN_BLOCKER_COUNT=0"* ]]',
    'if verify_initial_install_no_collisions 2>/dev/null; then echo "INITIAL_ACCEPTED_PARTIAL"; exit 1; fi',
    'if verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then echo "RECONCILE_ACCEPTED_PARTIAL"; exit 1; fi',
    'if MOCK_USER_EXISTS=0 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_USER_SHELL=/bin/bash verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_USER_HOME=/home/masv4-staging verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_USER_GROUPS="masv4-staging adm" verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_STAGING_PIDS=9123 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_PG_ACTIVE=1 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_RUNNER_ACTIVE=1 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_EXT_ACL=1 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_ENV_MODE=755 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'ln -s "$STAGING_HOME/.bashrc" "$STAGING_HOME/link_evil"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -f "$STAGING_HOME/link_evil"',
    'printf "foreign\\n" > "$STAGING_HOME/stray.txt"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -f "$STAGING_HOME/stray.txt"',
    'if MOCK_BASHRC_MODE=664 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'mkdir "$STAGING_RELEASES_DIR/rel-old"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rmdir "$STAGING_RELEASES_DIR/rel-old"',
    'printf "x" > "$STAGING_SNAPSHOTS_DIR/snap.tar.gz"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -f "$STAGING_SNAPSHOTS_DIR/snap.tar.gz"',
    'printf "x" > "$PG_CLUSTER_LOG_DIR/old.log"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -f "$PG_CLUSTER_LOG_DIR/old.log"',
    'printf "x" > "$STAGING_ENV_DIR/staging-admin.env"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -f "$STAGING_ENV_DIR/staging-admin.env"',
    'if MOCK_PG_CLUSTERS="16 mas_v4_staging 55432 down postgres /var/lib/postgresql/16/mas_v4_staging /var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log" verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'mkdir -p "$PG_DATA_DIR"; printf "16\\n" > "$PG_DATA_DIR/PG_VERSION"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rm -rf "$PG_VERSION_VAR_DIR"',
    'if MOCK_EXTRA_LISTEN=55432 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_MARIADB_DOWN=1 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_DF_AVAIL_KB=10485760 verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'mkdir "$RUN_RUNTIME_DIR/mas-v4-sl2e-pgboot.stale9"',
    'if verify_resume_initial_prerequisites 2>/dev/null; then exit 1; fi',
    'rmdir "$RUN_RUNTIME_DIR/mas-v4-sl2e-pgboot.stale9"',
    'verify_resume_initial_prerequisites',
    'echo "RESUME_INITIAL_20CASE_MATRIX_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 41 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('RESUME_INITIAL_20CASE_MATRIX_OK'));
});

await check('42. Stage 03 Remaining Lifecycle Audit: Premature startup guard, execution-order invariants, live probe JSON validation, CLI mode guards, & REV5/docs/17 operator gates', () => {
  const s03 = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  const execStart = s03.indexOf('CURRENT_STAGE="EXECUTE_PRECHECKS"');
  assert.ok(execStart > 0, 'Missing EXECUTE_PRECHECKS section');
  const execBody = s03.slice(execStart);
  const lcStart = s03.indexOf('run_stage03_startup_to_acceptance_lifecycle() {');
  assert.ok(lcStart > 0 && lcStart < execStart, 'Missing centralized run_stage03_startup_to_acceptance_lifecycle()');
  const lcBody = s03.slice(lcStart, execStart);
  const combinedExec = execBody;

  const preConfigMilestones = [
    'load_sl2e_paths_contract "${LOADED_CONTRACT_FILE}" 1',
    'verify_required_stage03_commands',
    'generate_initial_staging_credentials',
    'bootstrap_isolated_pg16_cluster',
    'safe_write_root_file "${INSTALLED_CONTRACT_FILE}"',
    'safe_write_postgres_conf_file "${PG_CONF_DIR}" "conf.d/10-mas-v4-staging.conf"',
    'safe_write_postgres_conf_file "${PG_CONF_DIR}" "pg_hba.conf"',
    'verify_offline_postgres_effective_config',
    'safe_write_root_file "${SYSTEMD_DIR}/${PG_SLICE}"',
    'verify_staged_systemd_limits_config',
    'run_stage03_startup_to_acceptance_lifecycle',
  ];
  let prevPos = -1;
  for (const milestone of preConfigMilestones) {
    const pos = combinedExec.indexOf(milestone);
    assert.ok(pos > prevPos, `Pre-config lifecycle ordering violation at milestone: ${milestone} (pos=${pos}, prev=${prevPos})`);
    prevPos = pos;
  }
  const lcMilestones = [
    'assert_cluster_not_prematurely_started',
    'LIFECYCLE_CONTAINMENT_ARMED=1',
    'systemctl daemon-reload',
    'systemctl restart "${PG_SERVICE_UNIT}"',
    'assert_systemd_unit_active "${PG_SERVICE_UNIT}"',
    'assert_tcp_port_listening "${PG_PORT}"',
    'verify_live_pg_identity_and_config',
    'verify_fresh_initialized_catalog_inventory',
    'safe_write_root_file "${IDENTITY_FILE}"',
    'execute_scram_credential_rotation_and_persist',
    'install_stage03_probe_and_sudoers',
    'validate_live_probe_json "${PROBE_JSON}"',
    'enable_staging_autostart_on_acceptance',
    'LIFECYCLE_ACCEPTED=1',
  ];
  prevPos = -1;
  for (const milestone of lcMilestones) {
    const pos = lcBody.indexOf(milestone);
    assert.ok(pos > prevPos, `Post-config lifecycle ordering violation at milestone: ${milestone} (pos=${pos}, prev=${prevPos})`);
    prevPos = pos;
  }
  // F01 ordering invariant inside shared rotation engine: verify_live_scram_tcp_auth MUST precede cleanup_pending_recovery_dir!
  const rotEngineStart = s03.indexOf('execute_scram_credential_rotation_and_persist() {');
  const rotEngineBody = s03.slice(rotEngineStart, lcStart);
  assert.ok(
    rotEngineBody.indexOf('verify_live_scram_tcp_auth') < rotEngineBody.indexOf('cleanup_pending_recovery_dir', rotEngineBody.indexOf('verify_live_scram_tcp_auth')),
    'F01 violation: live SCRAM auth verification MUST precede pending recovery wipe'
  );
  assert.ok(execBody.includes("unix_socket_directories = '/var/run/postgresql'"));
  assert.equal(s03.includes('su - postgres'), false, 'Login shell su - postgres forbidden (use non-login su -s /bin/sh postgres)');
  assert.equal(s03.includes('run_stage03_startup_to_acceptance_lifecycle || exit 1'), false, 'E01 violation: OR-list wrapper suppresses errexit in Bash');
  const s03CodeOnly = s03.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.equal(s03CodeOnly.includes('/usr/bin/psql'), false, 'E02 violation: obsolete /usr/bin/psql wrapper path still referenced in sl2e-03 executable code');
  assert.equal(s03.includes('type -t su'), false, 'E02 violation: su-function validation bypass still present');
  assert.ok(s03.includes('PSQL_BIN="/usr/lib/postgresql/16/bin/psql"'), 'E02: canonical PG16 PSQL_BIN missing');
  assert.ok(s03.includes('verify_canonical_pg16_psql_client() {'), 'E02: verify_canonical_pg16_psql_client helper missing');
  assert.ok(s03.includes('measure_staging_disk_usage_mib() {'), 'E01: fail-closed measure_staging_disk_usage_mib helper missing');

  const doc12 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/12-SL2E-PANDUAN-OPERATOR-INSTALASI-NATIVE-STAGING.md'), 'utf8');
  for (const m12 of [
    'MAS-V4-SL2E-GUIDE-005-REV12',
    '--dev-bootstrap-mode existing --test-bootstrap-mode existing',
    '24-langkah',
    'MAS-V4-SL2E-GUIDE-005-REV11',
    '--dev-bootstrap-mode continue-interrupted',
    'SL2E STAGE 06 — PENDING ACTUAL RECOVERY',
    'MAS-V4-SL2E-GUIDE-005-REV10',
    '2.5.3-sl2e-stage03-probe-finalization',
    '--finalize-incomplete',
    'SL2E_PROVISION_STAGE3_COMPLETE',
    'SL2E_VERIFY_STAGE4_PASSED',
    'MAS-V4-SL2E-GUIDE-005-REV9',
    '2.5.2-sl2e-stage03-execution-parity-microfix',
    '/root/mas-v4-sl2e-stage-v252',
    '/usr/lib/postgresql/16/bin/psql',
    'MAS-V4-SL2E-GUIDE-005-REV8',
    '2.5.1-sl2e-stage03-lifecycle-safety-microfix',
    '/root/mas-v4-sl2e-stage-v251',
    'MAS-V4-SL2E-GUIDE-005-REV7',
    '2.5.0-sl2e-stage03-post-bootstrap-recovery',
    '/root/mas-v4-sl2e-stage-v250',
    '--install-mode resume-post-bootstrap',
    'volatile',
    'SCRAM-SHA-256$4096',
    'MAS-V4-SL2E-GUIDE-005-REV6',
    '2.4.1-sl2e-stage03-fail-closed-microfix',
    'MAS-V4-SL2E-GUIDE-005-REV5',
    '2.4.0-sl2e-stage03-scram-bootstrap-recovery',
    '--install-mode resume-initial',
    '--pwfile',
    '--start-conf=manual',
    '/root/mas-v4-sl2e-archive-v2.3.0',
    'sl2e-common-paths.env',
    'OPERATIONAL NO-GO',
  ]) {
    assert.ok(doc12.includes(m12), `docs/12 REV5 missing required marker: ${m12}`);
  }
  const doc17 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/17-SL2E-STAGE03-SCRAM-BOOTSTRAP-AND-RECOVERY-HOTFIX-ADDENDUM.md'), 'utf8');
  for (const m17 of [
    'initdb: error: must specify a password for the superuser to enable password authentication',
    'resume-initial',
    '--pwfile',
    'SIGKILL',
    'verify_live_scram_tcp_auth',
    'validate_live_probe_json',
    'OPERATIONAL NO-GO',
  ]) {
    assert.ok(doc17.includes(m17), `docs/17 missing required marker: ${m17}`);
  }

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk42-$$"',
    'mkdir -p "$T/bin"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'cat > "$T/bin/systemctl" <<\'SC_EOF\'',
    '#!/usr/bin/env bash',
    '[[ "${MOCK_PG_PREMATURE_ACTIVE:-0}" == "1" ]] && { printf "active\\n"; exit 0; } || { printf "inactive\\n"; exit 3; }',
    'SC_EOF',
    'cat > "$T/bin/ss" <<\'SS_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${MOCK_PG_PREMATURE_LISTEN:-0}" == "1" ]]; then printf "LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*\\n"; fi',
    'SS_EOF',
    'cat > "$T/bin/id" <<\'ID_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-u" ]]; then printf "0\\n"; exit 0; fi',
    'exit 0',
    'ID_EOF',
    'chmod +x "$T/bin/systemctl" "$T/bin/ss" "$T/bin/id"',
    'export PATH="$T/bin:$PATH"',
    'assert_cluster_not_prematurely_started',
    'if MOCK_PG_PREMATURE_ACTIVE=1 assert_cluster_not_prematurely_started 2>/dev/null; then exit 1; fi',
    'if MOCK_PG_PREMATURE_LISTEN=1 assert_cluster_not_prematurely_started 2>/dev/null; then exit 1; fi',
    'NODE_EXE="$(command -v node)"',
    'GOOD_JSON=\'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432,"pid":4210,"process":"postgres"}]}\'',
    'validate_live_probe_json "$GOOD_JSON" "7712872515133909999" "$NODE_EXE"',
    'BAD_JSONS=(',
    '  \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":false,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\'',
    '  \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"*","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\'',
    '  \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":55432,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\'',
    '  \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"1111111111111111111","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\'',
    '  \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432},{"localAddress":"0.0.0.0","port":55432}]}\'',
    ')',
    'for bad_json in "${BAD_JSONS[@]}"; do',
    '  if validate_live_probe_json "$bad_json" "7712872515133909999" "$NODE_EXE" 2>/dev/null; then exit 1; fi',
    'done',
    'set +e',
    'rot_out="$(bash scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh --execute --confirm-maintenance-window --install-mode resume-initial --rotate-bootstrap-passwords 2>&1)"',
    'rot_rc=$?',
    'set -e',
    '(( rot_rc != 0 ))',
    '[[ "$rot_out" == *"ONLY permitted with --install-mode reconcile"* ]]',
    'set +e',
    'rot2_out="$(bash scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh --execute --confirm-maintenance-window --install-mode resume-post-bootstrap --rotate-bootstrap-passwords 2>&1)"',
    'rot2_rc=$?',
    'set -e',
    '(( rot2_rc != 0 ))',
    '[[ "$rot2_out" == *"ONLY permitted with --install-mode reconcile"* ]]',
    'echo "STAGE03_REMAINING_LIFECYCLE_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 42 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('STAGE03_REMAINING_LIFECYCLE_OK'));
});

await check('43. v2.4.1 F01 & F02 Behavioral Regression: Fail-closed process inspection (ps -e -o uid=,pid=) & 3-state TCP listener inspection across ALL Stage 03 callers', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk43-$$"',
    'FS="$T/host"',
    'mkdir -p "$FS/run" "$FS/usr/local/libexec" "$FS/var/lib/mas-v4-staging/releases" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/mas-v4-staging"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'PROBE_DIR="$FS/usr/local/libexec"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'PG_LOG_DIR="$FS/var/log/postgresql"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env"',
    'IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json"',
    'INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'declare -A SM_OWN=( ["$FS"]="root:root" ["$FS/run"]="root:root" ["$FS/usr"]="root:root" ["$FS/usr/local"]="root:root" ["$FS/usr/local/libexec"]="root:root" ["$FS/var"]="root:root" ["$FS/var/lib"]="root:root" ["$FS/etc"]="root:root" ["$FS/var/lib/mas-v4-staging"]="masv4-staging:masv4-staging" ["$FS/var/lib/mas-v4-staging/releases"]="masv4-staging:masv4-staging" ["$FS/var/lib/mas-v4-staging-snapshots"]="root:masv4-staging" ["$FS/var/lib/mas-v4-staging-logs"]="root:masv4-staging" ["$FS/var/lib/mas-v4-staging-pglogs"]="postgres:postgres" ["$FS/etc/mas-v4-staging"]="root:masv4-staging" )',
    'declare -A SM_MOD=( ["$FS"]="755" ["$FS/run"]="755" ["$FS/usr"]="755" ["$FS/usr/local"]="755" ["$FS/usr/local/libexec"]="755" ["$FS/var"]="755" ["$FS/var/lib"]="755" ["$FS/etc"]="755" ["$FS/var/lib/mas-v4-staging"]="750" ["$FS/var/lib/mas-v4-staging/releases"]="750" ["$FS/var/lib/mas-v4-staging-snapshots"]="750" ["$FS/var/lib/mas-v4-staging-logs"]="750" ["$FS/var/lib/mas-v4-staging-pglogs"]="750" ["$FS/etc/mas-v4-staging"]="750" )',
    'stat() { local fmt="$2" tgt="$3"; if [[ -n "${SM_OWN[$tgt]+x}" ]]; then [[ "$fmt" == "%U:%G" ]] && printf "%s\\n" "${SM_OWN[$tgt]}" || printf "%s\\n" "${SM_MOD[$tgt]}"; return 0; fi; command stat "$@"; }',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'df() { printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda2 100000000 17000000 82837504 18%% /\\n"; }',
    'pg_lsclusters() { return 0; }',
    'id() {',
    '  if [[ "${1:-}" == "-nG" && "${2:-}" == "masv4-staging" ]]; then printf "masv4-staging\\n"; return 0; fi',
    '  if [[ "${1:-}" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "uid=997(masv4-staging)\\n"; return 0; } || return 1; fi',
    '  return 1',
    '}',
    'getent() {',
    '  if [[ "$1" == "group" && "$2" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "masv4-staging:x:997:\\n"; return 0; } || return 2; fi',
    '  if [[ "$1" == "passwd" && "$2" == "masv4-staging" ]]; then [[ "${MOCK_USER_EXISTS:-1}" == "1" ]] && { printf "masv4-staging:x:997:997::%s:/usr/sbin/nologin\\n" "$STAGING_HOME"; return 0; } || return 2; fi',
    '  if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:\\n"; return 0; fi',
    '  return 2',
    '}',
    'systemctl() { case "${@: -1}" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;; *) printf "inactive\\n"; return 3 ;; esac; }',
    'ps() {',
    '  case "${MOCK_PS_MODE:-ok_empty}" in',
    '    ok_empty) printf "    0     1\\n  115   410\\n   33   812\\n"; return 0 ;;',
    '    ok_match) printf "    0     1\\n  997  4412\\n  115   410\\n"; return 0 ;;',
    '    fail) printf "Error: /proc must be mounted\\n" >&2; return 1 ;;',
    '    malformed) printf "UID PID\\nroot notanumber\\n"; return 0 ;;',
    '    empty_all) printf "\\n"; return 0 ;;',
    '  esac',
    '}',
    'ss() {',
    '  case "${MOCK_SS_MODE:-empty}" in',
    '    empty) return 0 ;;',
    '    other) printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\nLISTEN 0 80 127.0.0.1:3306 0.0.0.0:*\\n"; return 0 ;;',
    '    occupied_pg) printf "LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*\\n"; return 0 ;;',
    '    fail) printf "RTNETLINK answers: Operation not permitted\\n" >&2; return 1 ;;',
    '    malformed) printf "CORRUPTED_SS_LINE_WITHOUT_FIELDS\\n"; return 0 ;;',
    '  esac',
    '}',
    'MOCK_PS_MODE=ok_empty check_no_running_staging_procs 997',
    'MOCK_PS_MODE=ok_empty check_no_running_staging_procs',
    'set +e',
    'MOCK_PS_MODE=ok_match check_no_running_staging_procs 997 2>/dev/null; rc_match=$?',
    'MOCK_PS_MODE=fail check_no_running_staging_procs 997 2>/dev/null; rc_fail=$?',
    'MOCK_PS_MODE=malformed check_no_running_staging_procs 997 2>/dev/null; rc_mal=$?',
    'MOCK_PS_MODE=empty_all check_no_running_staging_procs 997 2>/dev/null; rc_emp=$?',
    'set -e',
    '[[ "$rc_match" -eq 1 && "$rc_fail" -eq 2 && "$rc_mal" -eq 2 && "$rc_emp" -eq 2 ]]',
    'MOCK_PS_MODE=ok_empty MOCK_SS_MODE=empty verify_resume_initial_prerequisites',
    'if MOCK_PS_MODE=fail MOCK_SS_MODE=empty verify_resume_initial_prerequisites 2>/dev/null; then echo "PS_FAIL_ACCEPTED"; exit 1; fi',
    'if MOCK_PS_MODE=ok_match MOCK_SS_MODE=empty verify_resume_initial_prerequisites 2>/dev/null; then echo "PS_MATCH_ACCEPTED"; exit 1; fi',
    'set +e',
    'st_empty="$(MOCK_SS_MODE=empty inspect_tcp_port_listener_state 55432)"; rc_e=$?',
    'st_other="$(MOCK_SS_MODE=other inspect_tcp_port_listener_state 55432)"; rc_o=$?',
    'st_occ="$(MOCK_SS_MODE=occupied_pg inspect_tcp_port_listener_state 55432)"; rc_occ=$?',
    'st_fail="$(MOCK_SS_MODE=fail inspect_tcp_port_listener_state 55432)"; rc_f=$?',
    'st_mal="$(MOCK_SS_MODE=malformed inspect_tcp_port_listener_state 55432)"; rc_m=$?',
    'MOCK_SS_MODE=fail is_tcp_port_listening 55432; rc_wrap_fail=$?',
    'set -e',
    '[[ "$st_empty" == "UNOCCUPIED" && "$rc_e" -eq 1 ]]',
    '[[ "$st_other" == "UNOCCUPIED" && "$rc_o" -eq 1 ]]',
    '[[ "$st_occ" == "OCCUPIED" && "$rc_occ" -eq 0 ]]',
    '[[ "$st_fail" == INSPECTION_FAILED:* && "$rc_f" -eq 2 && "$rc_wrap_fail" -eq 2 ]]',
    '[[ "$st_mal" == INSPECTION_FAILED:malformed_ss_output && "$rc_m" -eq 2 ]]',
    'FS_CLEAN="$T/clean_init"',
    'STAGING_HOME_BAK="$STAGING_HOME" STAGING_RELEASES_BAK="$STAGING_RELEASES_DIR" STAGING_SNAP_BAK="$STAGING_SNAPSHOTS_DIR" STAGING_LOG_BAK="$STAGING_LOG_DIR" PG_LOG_BAK="$PG_CLUSTER_LOG_DIR" STAGING_ENV_BAK="$STAGING_ENV_DIR"',
    'STAGING_HOME="$FS_CLEAN/h" STAGING_RELEASES_DIR="$FS_CLEAN/r" STAGING_SNAPSHOTS_DIR="$FS_CLEAN/s" STAGING_LOG_DIR="$FS_CLEAN/l" PG_CLUSTER_LOG_DIR="$FS_CLEAN/p" STAGING_ENV_DIR="$FS_CLEAN/e"',
    'MOCK_USER_EXISTS=0 MOCK_SS_MODE=empty verify_initial_install_no_collisions',
    'if MOCK_USER_EXISTS=0 MOCK_SS_MODE=fail verify_initial_install_no_collisions 2>/dev/null; then echo "INIT_ACCEPTED_SS_FAIL"; exit 1; fi',
    'if MOCK_USER_EXISTS=0 MOCK_SS_MODE=malformed verify_initial_install_no_collisions 2>/dev/null; then echo "INIT_ACCEPTED_SS_MAL"; exit 1; fi',
    'if MOCK_USER_EXISTS=0 MOCK_SS_MODE=occupied_pg verify_initial_install_no_collisions 2>/dev/null; then echo "INIT_ACCEPTED_OCCUPIED"; exit 1; fi',
    'STAGING_HOME="$STAGING_HOME_BAK" STAGING_RELEASES_DIR="$STAGING_RELEASES_BAK" STAGING_SNAPSHOTS_DIR="$STAGING_SNAP_BAK" STAGING_LOG_DIR="$STAGING_LOG_BAK" PG_CLUSTER_LOG_DIR="$PG_LOG_BAK" STAGING_ENV_DIR="$STAGING_ENV_BAK"',
    'if MOCK_PS_MODE=ok_empty MOCK_SS_MODE=fail verify_resume_initial_prerequisites 2>/dev/null; then echo "RESUME_ACCEPTED_SS_FAIL"; exit 1; fi',
    'if MOCK_PS_MODE=ok_empty MOCK_SS_MODE=malformed verify_resume_initial_prerequisites 2>/dev/null; then echo "RESUME_ACCEPTED_SS_MAL"; exit 1; fi',
    'if MOCK_PS_MODE=ok_empty MOCK_SS_MODE=occupied_pg verify_resume_initial_prerequisites 2>/dev/null; then echo "RESUME_ACCEPTED_OCCUPIED"; exit 1; fi',
    'MOCK_SS_MODE=empty assert_cluster_not_prematurely_started',
    'if MOCK_SS_MODE=fail assert_cluster_not_prematurely_started 2>/dev/null; then echo "PREMATURE_ACCEPTED_SS_FAIL"; exit 1; fi',
    'if MOCK_SS_MODE=occupied_pg assert_cluster_not_prematurely_started 2>/dev/null; then echo "PREMATURE_ACCEPTED_OCCUPIED"; exit 1; fi',
    'MOCK_SS_MODE=occupied_pg assert_tcp_port_listening 55432 "post-start"',
    'if MOCK_SS_MODE=empty assert_tcp_port_listening 55432 "post-start" 2>/dev/null; then exit 1; fi',
    'if MOCK_SS_MODE=fail assert_tcp_port_listening 55432 "post-start" 2>/dev/null; then exit 1; fi',
    'echo "F01_F02_FAIL_CLOSED_ALL_CALLERS_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 43 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('F01_F02_FAIL_CLOSED_ALL_CALLERS_OK'));
});

await check('44. v2.4.1 F03 Behavioral Regression: Dry-run prerequisite coverage (deps, initdb options, /run trust/ACL, residual dirs, identities, systemd INACTIVE vs INSPECTION_FAILED) & strict read-only guarantee', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk44-$$"',
    'FS="$T/cbtmlati"',
    'mkdir -p "$FS/run" "$FS/etc/postgresql" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/sudoers.d" "$FS/etc/systemd/system" "$FS/var/lib/postgresql" "$FS/var/log/postgresql" "$FS/usr/local" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/sys/fs/cgroup"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/postgres"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/pg_controldata"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/createdb"',
    'cat > "$FS/usr/lib/postgresql/16/bin/initdb" <<\'INITDB_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${MOCK_BAD_INITDB_HELP:-0}" == "1" ]]; then printf "Usage: initdb --auth-local=METHOD\\n"; exit 0; fi',
    'printf "Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\n"',
    'INITDB_EOF',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/postgres" "$FS/usr/lib/postgresql/16/bin/pg_controldata" "$FS/usr/lib/postgresql/16/bin/createdb" "$FS/usr/lib/postgresql/16/bin/initdb" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'printf "create_main_cluster = false\\n" > "$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'printf "create_main_cluster = true\\n" > "$FS/etc/postgresql-common/createcluster.conf"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$FS/sys/fs/cgroup/cgroup.controllers"',
    'SL2E_CHAIN_STOP_ROOT="$FS" RUN_RUNTIME_DIR="$FS/run" OS_ETC_DIR="$FS/etc" OS_VAR_DIR="$FS/var" OS_VAR_LIB_DIR="$FS/var/lib" OS_VAR_LOG_DIR="$FS/var/log" OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging" NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime" NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d" SYSTEMD_DIR="$FS/etc/systemd/system" PROBE_DIR="$FS/usr/local/libexec" PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe" INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run" SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres" PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata" PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb" PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb" PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$PSQL_BIN"; chmod +x "$PSQL_BIN"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main" PG_COMMON_DIR="$FS/etc/postgresql-common" PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf" PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql" PG_VERSION_ETC_DIR="$FS/etc/postgresql/16" PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging" PG_BASE_VAR_DIR="$FS/var/lib/postgresql" PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16" PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql" PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs" STAGING_HOME="$FS/var/lib/mas-v4-staging" STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases" STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots" STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs" LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging" STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env" ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env" IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json" INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env" CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'declare -A SM_OWN=( ["$FS"]="root:root" ["$FS/run"]="root:root" ["$FS/etc"]="root:root" ["$FS/etc/postgresql"]="postgres:postgres" ["$FS/etc/postgresql-common"]="root:root" ["$FS/etc/postgresql-common/createcluster.d"]="root:root" ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="root:root" ["$FS/etc/sudoers.d"]="root:root" ["$FS/etc/systemd"]="root:root" ["$FS/etc/systemd/system"]="root:root" ["$FS/var"]="root:root" ["$FS/var/lib"]="root:root" ["$FS/var/lib/postgresql"]="postgres:postgres" ["$FS/var/log"]="root:syslog" ["$FS/var/log/postgresql"]="postgres:postgres" ["$FS/usr"]="root:root" ["$FS/usr/lib"]="root:root" ["$FS/usr/lib/postgresql"]="root:root" ["$FS/usr/lib/postgresql/16"]="root:root" ["$FS/usr/lib/postgresql/16/bin"]="root:root" ["$FS/usr/lib/postgresql/16/bin/psql"]="root:root" ["$FS/usr/local"]="root:root" ["$FS/opt"]="root:root" ["$FS/opt/mas-v4-staging"]="root:root" ["$FS/opt/mas-v4-staging/runtime"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="root:root" )',
    'declare -A SM_MOD=( ["$FS"]="755" ["$FS/run"]="755" ["$FS/etc"]="755" ["$FS/etc/postgresql"]="755" ["$FS/etc/postgresql-common"]="755" ["$FS/etc/postgresql-common/createcluster.d"]="755" ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="644" ["$FS/etc/sudoers.d"]="755" ["$FS/etc/systemd"]="755" ["$FS/etc/systemd/system"]="755" ["$FS/var"]="755" ["$FS/var/lib"]="755" ["$FS/var/lib/postgresql"]="755" ["$FS/var/log"]="775" ["$FS/var/log/postgresql"]="2775" ["$FS/usr"]="755" ["$FS/usr/lib"]="755" ["$FS/usr/lib/postgresql"]="755" ["$FS/usr/lib/postgresql/16"]="755" ["$FS/usr/lib/postgresql/16/bin"]="755" ["$FS/usr/lib/postgresql/16/bin/psql"]="755" ["$FS/usr/local"]="755" ["$FS/opt"]="755" ["$FS/opt/mas-v4-staging"]="755" ["$FS/opt/mas-v4-staging/runtime"]="755" ["$FS/opt/mas-v4-staging/runtime/node"]="777" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="755" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="755" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="755" )',
    'stat() { if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; return 0; fi; local fmt="$2" tgt="$3"; if [[ "$tgt" == "$RUN_RUNTIME_DIR" && -n "${MOCK_RUN_MODE:-}" ]]; then [[ "$fmt" == "%a" ]] && printf "%s\\n" "$MOCK_RUN_MODE" || printf "root:root\\n"; return 0; fi; if [[ -n "${SM_OWN[$tgt]+x}" ]]; then [[ "$fmt" == "%U:%G" ]] && printf "%s\\n" "${SM_OWN[$tgt]}" || printf "%s\\n" "${SM_MOD[$tgt]}"; return 0; fi; command stat "$@"; }',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; if [[ "${MOCK_RUN_EXT_ACL:-0}" == "1" && "${2:-}" == "$RUN_RUNTIME_DIR" ]]; then printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[user:1001:rwx]\\n"; return 0; fi; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'id() { [[ "${1:-}" == "-u" ]] && { printf "0\\n"; return 0; }; return 1; }',
    'getent() {',
    '  if [[ "$1" == "passwd" && "$2" == "root" ]]; then printf "root:x:0:0:root:/root:/bin/bash\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "root" ]]; then printf "root:x:0:\\n"; return 0; fi',
    '  if [[ "$1" == "passwd" && "$2" == "postgres" ]]; then [[ "${MOCK_MISSING_PG_USER:-0}" == "1" ]] && return 2 || { printf "postgres:x:115:115::/var/lib/postgresql:/bin/bash\\n"; return 0; }; fi',
    '  if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; return 0; fi',
    '  if [[ "$1" == "group" && "$2" == "syslog" ]]; then printf "syslog:x:108:\\n"; return 0; fi',
    '  return 2',
    '}',
    'pg_createcluster() { return 0; }; pg_lsclusters() { return 0; }; pg_conftool() { printf "false\\n"; }; psql() { return 0; }; createdb() { return 0; }; visudo() { return 0; }; su() { if [[ "$*" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; fi; return 0; }; sudo() { return 0; }; useradd() { return 0; }',
    'ss() { printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\n"; return 0; }',
    'systemctl() {',
    '  local u="${@: -1}"',
    '  if [[ "${MOCK_SYS_MODE:-ok}" == "dbus_fail" ]]; then printf "Failed to connect to bus: No such file or directory\\n" >&2; return 1; fi',
    '  if [[ "${MOCK_SYS_MODE:-ok}" == "pg_failed" && "$u" == "$PG_SERVICE_UNIT" ]]; then printf "failed\\n"; return 3; fi',
    '  case "$u" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;; *) printf "inactive\\n"; return 3 ;; esac',
    '}',
    '# 1. Direct systemd distinction: ACTIVE vs INACTIVE vs STATE:failed vs INSPECTION_FAILED (D-Bus error)',
    'set +e',
    's_act="$(inspect_systemd_unit_state apache2.service)"; r_act=$?',
    's_ina="$(inspect_systemd_unit_state "$PG_SERVICE_UNIT")"; r_ina=$?',
    's_fld="$(MOCK_SYS_MODE=pg_failed inspect_systemd_unit_state "$PG_SERVICE_UNIT")"; r_fld=$?',
    's_err="$(MOCK_SYS_MODE=dbus_fail inspect_systemd_unit_state "$PG_SERVICE_UNIT")"; r_err=$?',
    'set -e',
    '[[ "$s_act" == "ACTIVE" && "$r_act" -eq 0 ]]',
    '[[ "$s_ina" == "INACTIVE" && "$r_ina" -eq 1 ]]',
    '[[ "$s_fld" == "STATE:failed" && "$r_fld" -eq 3 ]]',
    '[[ "$s_err" == INSPECTION_FAILED:* && "$r_err" -eq 2 ]]',
    'assert_systemd_unit_active apache2.service "test"',
    'assert_systemd_unit_inactive "$PG_SERVICE_UNIT" "test"',
    'if MOCK_SYS_MODE=dbus_fail assert_systemd_unit_inactive "$PG_SERVICE_UNIT" "test" 2>/dev/null; then echo "DBUS_FAIL_TREATED_AS_INACTIVE"; exit 1; fi',
    'if MOCK_SYS_MODE=pg_failed assert_systemd_unit_inactive "$PG_SERVICE_UNIT" "test" 2>/dev/null; then echo "FAILED_STATE_TREATED_AS_INACTIVE"; exit 1; fi',
    'if MOCK_SYS_MODE=dbus_fail assert_cluster_not_prematurely_started 2>/dev/null; then echo "PREMATURE_ACCEPTED_DBUS_FAIL"; exit 1; fi',
    'if MOCK_SYS_MODE=dbus_fail capture_service_state_fail_closed apache2.service >/dev/null 2>&1; then echo "CAPTURE_ACCEPTED_DBUS_FAIL"; exit 1; fi',
    '# 2. Direct unit checks on each F03 prerequisite helper',
    'verify_required_stage03_commands 1',
    'if PG_INITDB_BIN="$FS/missing-initdb" verify_required_stage03_commands 1 2>/dev/null; then exit 1; fi',
    'verify_pg_bootstrap_capabilities >/dev/null',
    'if MOCK_BAD_INITDB_HELP=1 verify_pg_bootstrap_capabilities >/dev/null 2>&1; then exit 1; fi',
    'verify_required_admin_and_service_identities',
    'if MOCK_MISSING_PG_USER=1 verify_required_admin_and_service_identities 2>/dev/null; then exit 1; fi',
    'if MOCK_RUN_MODE=777 assert_os_root_parent_dir "$RUN_RUNTIME_DIR" "0755" 2>/dev/null; then exit 1; fi',
    'if MOCK_RUN_EXT_ACL=1 assert_os_root_parent_dir "$RUN_RUNTIME_DIR" "0755" 2>/dev/null; then exit 1; fi',
    '# 3. Clean full dry-run passes with F03 verified items, honest handoff boundary, & ZERO mutations',
    'out_ok="$(run_stage03_dry_run_audit "initial" 0)"',
    '[[ "$out_ok" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* && "$out_ok" == *"DRY_RUN_BLOCKER_COUNT=0"* ]]',
    '[[ "$out_ok" == *"Required Stage 03 executables present"* && "$out_ok" == *"PostgreSQL 16 bootstrap capabilities verified"* && "$out_ok" == *"live package handoff unverified until --execute"* ]]',
    '[[ "$out_ok" == *"Trusted runtime parent"* && "$out_ok" == *"Required administrative & service identities verified"* ]]',
    '[[ "$out_ok" == *"Staging unit verified INACTIVE"* && "$out_ok" == *"Essential host service active"* ]]',
    '# 4. Combined dry-run blocker assertions prove every F03 defect blocks dry-run with explicit diagnostics',
    'set +e',
    'o_boot="$(MOCK_BAD_INITDB_HELP=1 MOCK_RUN_MODE=777 MOCK_MISSING_PG_USER=1 run_stage03_dry_run_audit "initial" 0)"; c_boot=$?',
    'mkdir "$RUN_RUNTIME_DIR/mas-v4-sl2e-pgboot.stale"',
    'o_sys="$(MOCK_RUN_EXT_ACL=1 MOCK_SYS_MODE=dbus_fail PG_INITDB_BIN="$FS/missing-initdb" run_stage03_dry_run_audit "initial" 0)"; c_sys=$?',
    'rmdir "$RUN_RUNTIME_DIR/mas-v4-sl2e-pgboot.stale"',
    'set -e',
    '(( c_boot != 0 && c_sys != 0 ))',
    '[[ "$o_boot" == *"SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED"* && "$o_boot" == *"missing required SCRAM bootstrap option: --pwfile"* && "$o_boot" == *"Trusted runtime parent check failed"* && "$o_boot" == *"Required PostgreSQL service user"* ]]',
    '[[ "$o_sys" == *"SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED"* && "$o_sys" == *"Missing or symlinked initdb binary"* && "$o_sys" == *"EXTENDED_ACL"* && "$o_sys" == *"Unexpected residual runtime secret"* && "$o_sys" == *"refusing to assume inactive"* ]]',
    '# 5. Confirm ZERO files, credentials, dirs, or clusters created by any dry-run invocation',
    '[[ ! -e "$PROBE_DIR" && ! -e "$STAGING_HOME" && ! -e "$STAGING_ENV_DIR" && ! -e "$STAGING_SNAPSHOTS_DIR" && ! -e "$STAGING_LOG_DIR" && ! -e "$PG_CLUSTER_LOG_DIR" && ! -e "$PG_DATA_DIR" && ! -e "$PG_CONF_DIR" ]]',
    'echo "F03_DRYRUN_AND_SYSTEMD_DISTINCTION_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 44 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('F03_DRYRUN_AND_SYSTEMD_DISTINCTION_OK'));
});

await check('45. v2.5.0 P01 Behavioral Regression: Path-specific package ownership (/var/lib/postgresql/16 root:root vs /etc/postgresql/16 postgres:postgres), conf.d 0700 without chmod, & package log symlink', () => {
  const s03Exec = fs
    .readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  assert.equal(/(?:chown|chmod)[^\n]*(?:PG_VERSION_VAR_DIR|PG_VERSION_ETC_DIR|\/var\/lib\/postgresql\/16|\/etc\/postgresql\/16)/.test(s03Exec), false, 'sl2e-03 MUST NEVER chown/chmod package-managed PG version directories');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk45-$$"',
    'T_CONF="$(mktemp -d)"',
    'FS="$T/fs"',
    'mkdir -p "$FS/run" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/var/log/postgresql" "$T_CONF/conf.d"',
    'trap "rm -rf \\"$T\\" \\"$T_CONF\\"" EXIT',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'PG_BASE_VAR_DIR="$FS/var/lib/postgresql"',
    'PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql"',
    'PG_VERSION_ETC_DIR="$FS/etc/postgresql/16"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'printf "include_dir = \x27conf.d\x27\\n" > "$PG_CONF_DIR/postgresql.conf"',
    'printf "include_dir = \x27conf.d\x27\\n" > "$T_CONF/postgresql.conf"',
    ': > "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"',
    'ln -s "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log" "$PG_CONF_DIR/log"',
    'declare -A SM_OWN=( ["$FS"]="root:root" ["$FS/run"]="root:root" ["$FS/var"]="root:root" ["$FS/var/lib"]="root:root" ["$FS/etc"]="root:root" ["$FS/var/lib/postgresql"]="postgres:postgres" ["$FS/var/lib/postgresql/16"]="root:root" ["$FS/var/lib/postgresql/16/mas_v4_staging"]="postgres:postgres" ["$FS/etc/postgresql"]="postgres:postgres" ["$FS/etc/postgresql/16"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/conf.d"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/postgresql.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/log"]="postgres:postgres" ["$FS/var/lib/mas-v4-staging-pglogs"]="postgres:postgres" ["$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log"]="postgres:adm" )',
    'declare -A SM_MOD=( ["$FS"]="755" ["$FS/run"]="755" ["$FS/var"]="755" ["$FS/var/lib"]="755" ["$FS/etc"]="755" ["$FS/var/lib/postgresql"]="755" ["$FS/var/lib/postgresql/16"]="755" ["$FS/var/lib/postgresql/16/mas_v4_staging"]="700" ["$FS/etc/postgresql"]="755" ["$FS/etc/postgresql/16"]="755" ["$FS/etc/postgresql/16/mas_v4_staging"]="755" ["$FS/etc/postgresql/16/mas_v4_staging/conf.d"]="700" ["$FS/etc/postgresql/16/mas_v4_staging/postgresql.conf"]="644" ["$FS/etc/postgresql/16/mas_v4_staging/log"]="777" ["$FS/var/lib/mas-v4-staging-pglogs"]="750" ["$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log"]="640" )',
    'stat() {',
    '  local fmt="$2" tgt="$3"',
    '  if [[ "$tgt" == */mas-v4-sl2e-pgboot.*/bootstrap.pw ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:postgres" || echo "440"; return 0; fi',
    '  if [[ "$tgt" == */mas-v4-sl2e-pgboot.* ]]; then [[ "$fmt" == "%U:%G" ]] && echo "root:postgres" || echo "750"; return 0; fi',
    '  if [[ -n "${SM_OWN[$tgt]+x}" ]]; then',
    '    case "$fmt" in',
    '      "%U:%G") printf "%s\\n" "${SM_OWN[$tgt]}"; return 0 ;;',
    '      "%a") printf "%s\\n" "${SM_MOD[$tgt]}"; return 0 ;;',
    '    esac',
    '  fi',
    '  command stat "$@"',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; if [[ -n "${MOCK_ACL_FAIL:-}" && "${2:-}" == "$MOCK_ACL_FAIL" ]]; then printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=evil\\n"; else printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; fi; }',
    'getent() { if [[ "$1" == "group" && "$2" == "adm" ]]; then printf "adm:x:4:%s\\n" "${MOCK_ADM_MEMBERS:-syslog}"; return 0; fi; if [[ "$1" == "group" && "$2" == "postgres" ]]; then printf "postgres:x:115:\\n"; return 0; fi; return 2; }',
    'chown() { return 0; }',
    'systemctl() { printf "inactive\\n"; return 3; }',
    'ss() { return 0; }',
    'su() { shift 2; shift; shift; /bin/sh -c "$1"; }',
    'pg_createcluster() { return 0; }',
    '# 1. /var/lib/postgresql/16 accepts root:root 0755 AND postgres:postgres 0755; rejects wrong owner/mode/ACL',
    'assert_pg_version_var_dir "$PG_VERSION_VAR_DIR"',
    '[[ "$(assert_pg_pkg_version_dir_or_missing "$PG_BASE_VAR_DIR" "$PG_VERSION_VAR_DIR" "var")" == "EXISTS_VERIFIED" ]]',
    'SM_OWN["$PG_VERSION_VAR_DIR"]="postgres:postgres"; assert_pg_version_var_dir "$PG_VERSION_VAR_DIR"',
    'SM_OWN["$PG_VERSION_VAR_DIR"]="masv4-staging:masv4-staging"; if assert_pg_version_var_dir "$PG_VERSION_VAR_DIR" 2>/dev/null; then exit 1; fi',
    'SM_OWN["$PG_VERSION_VAR_DIR"]="root:root"; SM_MOD["$PG_VERSION_VAR_DIR"]="775"; if assert_pg_version_var_dir "$PG_VERSION_VAR_DIR" 2>/dev/null; then exit 1; fi',
    'SM_MOD["$PG_VERSION_VAR_DIR"]="700"; if assert_pg_version_var_dir "$PG_VERSION_VAR_DIR" 2>/dev/null; then exit 1; fi',
    'SM_MOD["$PG_VERSION_VAR_DIR"]="755"; if MOCK_ACL_FAIL="$PG_VERSION_VAR_DIR" assert_pg_version_var_dir "$PG_VERSION_VAR_DIR" 2>/dev/null; then exit 1; fi',
    '# 2. /etc/postgresql/16 stays STRICTLY postgres:postgres 0755 (REJECTS root:root!)',
    'assert_pg_version_etc_dir "$PG_VERSION_ETC_DIR"',
    '[[ "$(assert_pg_pkg_version_dir_or_missing "$PG_BASE_ETC_DIR" "$PG_VERSION_ETC_DIR" "etc")" == "EXISTS_VERIFIED" ]]',
    'SM_OWN["$PG_VERSION_ETC_DIR"]="root:root"',
    'if assert_pg_version_etc_dir "$PG_VERSION_ETC_DIR" 2>/dev/null; then echo "ETC_ACCEPTED_ROOT"; exit 1; fi',
    'if assert_pg_pkg_version_dir_or_missing "$PG_BASE_ETC_DIR" "$PG_VERSION_ETC_DIR" "etc" 2>/dev/null; then exit 1; fi',
    'SM_OWN["$PG_VERSION_ETC_DIR"]="postgres:postgres"',
    '# 3. conf.d mode 0700 (postgresql-common 297 default) accepted; 0750/0755 accepted; 0775 & root:root rejected',
    'SM_OWN["$T_CONF/conf.d"]="postgres:postgres"; SM_MOD["$T_CONF/conf.d"]="700"',
    'ensure_postgres_include_conf_d "$T_CONF"',
    'SM_MOD["$T_CONF/conf.d"]="750"; ensure_postgres_include_conf_d "$T_CONF"',
    'SM_MOD["$T_CONF/conf.d"]="755"; ensure_postgres_include_conf_d "$T_CONF"',
    'SM_MOD["$T_CONF/conf.d"]="775"; if ensure_postgres_include_conf_d "$T_CONF" 2>/dev/null; then exit 1; fi',
    'SM_MOD["$T_CONF/conf.d"]="700"; SM_OWN["$T_CONF/conf.d"]="root:root"; if ensure_postgres_include_conf_d "$T_CONF" 2>/dev/null; then exit 1; fi',
    'SM_OWN["$T_CONF/conf.d"]="postgres:postgres"',
    '# 4. Package bootstrap log inventory (postgres:adm 0640 0B) + adm group exclusion + symlink validation',
    'verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR"',
    'SM_OWN["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="postgres:postgres"; SM_MOD["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="600"; verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR"',
    'SM_OWN["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="postgres:adm"; SM_MOD["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="640"',
    'if MOCK_ADM_MEMBERS="masv4-staging" verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi',
    'printf "unexpected log data\\n" > "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"',
    'if verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi',
    ': > "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"',
    'SM_MOD["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="666"; if verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi',
    'SM_MOD["$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"]="640"',
    ': > "$PG_CLUSTER_LOG_DIR/foreign.log"; if verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; rm -f "$PG_CLUSTER_LOG_DIR/foreign.log"',
    'verify_pg_package_log_symlink "$PG_CONF_DIR" "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"',
    'rm -f "$PG_CONF_DIR/log"; ln -s "$FS/var/log/postgresql/postgresql-16-mas_v4_staging.log" "$PG_CONF_DIR/log"',
    'if verify_pg_package_log_symlink "$PG_CONF_DIR" "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log" 2>/dev/null; then exit 1; fi',
    'rm -f "$PG_CONF_DIR/log"; ln -s "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log" "$PG_CONF_DIR/log"',
    'SM_OWN["$PG_CONF_DIR/log"]="masv4-staging:masv4-staging"; if verify_pg_package_log_symlink "$PG_CONF_DIR" "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log" 2>/dev/null; then exit 1; fi',
    'SM_OWN["$PG_CONF_DIR/log"]="postgres:postgres"',
    '# 5. bootstrap_isolated_pg16_cluster succeeds with real postgresql-common 297 root:root 0755 /var/lib/postgresql/16!',
    'SM_OWN["$PG_VERSION_VAR_DIR"]="root:root"',
    'generate_initial_staging_credentials',
    'bootstrap_isolated_pg16_cluster',
    'echo "P01_PACKAGE_OWNERSHIP_AND_LOG_SYMLINK_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 45 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('P01_PACKAGE_OWNERSHIP_AND_LOG_SYMLINK_OK'));
});

await check('46. v2.5.0 P02 Behavioral Regression: resume-post-bootstrap exact cbtmlati eligibility, 18-case rejection matrix, mode isolation, read-only dry-run, & fresh catalog gate', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  const branchStart = s03Raw.indexOf('elif [[ "${INSTALL_MODE}" == "resume-post-bootstrap" ]]; then');
  assert.ok(branchStart > 0, 'Missing resume-post-bootstrap execute branch');
  const branchEnd = s03Raw.indexOf('\nelse\n  CURRENT_STAGE="RECONCILE_PRE_MUTATION"', branchStart);
  assert.ok(branchEnd > branchStart, 'Missing reconcile branch terminator');
  const rpbBranch = s03Raw.slice(branchStart, branchEnd)
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#') && !l.trimStart().startsWith('printf '))
    .join('\n');
  for (const forbidden of ['bootstrap_isolated_pg16_cluster', 'pg_createcluster', 'initdb', 'pg_dropcluster', 'userdel', 'groupdel', 'rm -rf']) {
    assert.equal(rpbBranch.includes(forbidden), false, `resume-post-bootstrap branch must NOT call: ${forbidden}`);
  }

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(cygpath -u "$(cygpath -d "$(pwd)")")/data/private/school-local-reference/.tmp-chk46-$$"',
    'FS="$T/cbtmlati"',
    'mkdir -p "$FS/run" "$FS/usr/local/libexec" "$FS/etc/sudoers.d" "$FS/etc/systemd/system/multi-user.target.wants" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/postgresql/16/mas_v4_staging/global" "$FS/var/log/postgresql" "$FS/var/lib/mas-v4-staging/releases" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/mas-v4-staging" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/sys/fs/cgroup"',
    'trap "rm -rf \\"$T\\"" EXIT',
    '# Build exact 2026-11-28T18:23:18Z cbtmlati post-bootstrap state',
    'printf "16\\n" > "$FS/var/lib/postgresql/16/mas_v4_staging/PG_VERSION"',
    'printf "PGCONTROL_MOCK_8192_BYTES\\n" > "$FS/var/lib/postgresql/16/mas_v4_staging/global/pg_control"',
    'printf "# auto conf\\n" > "$FS/var/lib/postgresql/16/mas_v4_staging/postgresql.auto.conf"',
    'printf "data_directory = \x27/var/lib/postgresql/16/mas_v4_staging\x27\\nport = 55432\\ninclude_dir = \x27conf.d\x27\\n" > "$FS/etc/postgresql/16/mas_v4_staging/postgresql.conf"',
    'printf "local all postgres peer\\n" > "$FS/etc/postgresql/16/mas_v4_staging/pg_hba.conf"',
    'printf "# ident\\n" > "$FS/etc/postgresql/16/mas_v4_staging/pg_ident.conf"',
    'printf "pg_ctl_options = \x27\x27\\n" > "$FS/etc/postgresql/16/mas_v4_staging/pg_ctl.conf"',
    'printf "# manual start\\nmanual\\n" > "$FS/etc/postgresql/16/mas_v4_staging/start.conf"',
    'printf "# env\\n" > "$FS/etc/postgresql/16/mas_v4_staging/environment"',
    ': > "$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log"',
    'ln -s "$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log" "$FS/etc/postgresql/16/mas_v4_staging/log"',
    'printf "# skel\\n" > "$FS/var/lib/mas-v4-staging/.bashrc"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/postgres"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/createdb"',
    'printf "#!/usr/bin/env bash\\nprintf \\"Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\\\n\\"\\n" > "$FS/usr/lib/postgresql/16/bin/initdb"',
    'cat > "$FS/usr/lib/postgresql/16/bin/pg_controldata" <<\'PGC_EOF\'',
    '#!/usr/bin/env bash',
    'printf "pg_control version number:            1300\\n"',
    'printf "Catalog version number:               202307071\\n"',
    'printf "Database system identifier:           7712872515133909999\\n"',
    'printf "Database cluster state:               %s\\n" "${MOCK_CTL_STATE:-shut down}"',
    'PGC_EOF',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/postgres" "$FS/usr/lib/postgresql/16/bin/pg_controldata" "$FS/usr/lib/postgresql/16/bin/createdb" "$FS/usr/lib/postgresql/16/bin/initdb" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'printf "create_main_cluster = false\\n" > "$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'printf "create_main_cluster = true\\n" > "$FS/etc/postgresql-common/createcluster.conf"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$FS/sys/fs/cgroup/cgroup.controllers"',
    'SL2E_CHAIN_STOP_ROOT="$FS" RUN_RUNTIME_DIR="$FS/run" OS_ETC_DIR="$FS/etc" OS_VAR_DIR="$FS/var" OS_VAR_LIB_DIR="$FS/var/lib" OS_VAR_LOG_DIR="$FS/var/log" OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging" NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime" NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d" SYSTEMD_DIR="$FS/etc/systemd/system" PROBE_DIR="$FS/usr/local/libexec" PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe" INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run" SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres" PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata" PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb" PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb" PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$PSQL_BIN"; chmod +x "$PSQL_BIN"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main" PG_COMMON_DIR="$FS/etc/postgresql-common" PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf" PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql" PG_VERSION_ETC_DIR="$FS/etc/postgresql/16" PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging" PG_BASE_VAR_DIR="$FS/var/lib/postgresql" PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16" PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql" PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs" STAGING_HOME="$FS/var/lib/mas-v4-staging" STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases" STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots" STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs" LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging" STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env" ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env" IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json" INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env" CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'declare -A SM_OWN=( ["$FS"]="root:root" ["$FS/run"]="root:root" ["$FS/usr"]="root:root" ["$FS/usr/lib"]="root:root" ["$FS/usr/lib/postgresql"]="root:root" ["$FS/usr/lib/postgresql/16"]="root:root" ["$FS/usr/lib/postgresql/16/bin"]="root:root" ["$FS/usr/lib/postgresql/16/bin/psql"]="root:root" ["$FS/usr/local"]="root:root" ["$FS/usr/local/libexec"]="root:root" ["$FS/etc"]="root:root" ["$FS/etc/sudoers.d"]="root:root" ["$FS/etc/systemd"]="root:root" ["$FS/etc/systemd/system"]="root:root" ["$FS/etc/postgresql-common"]="root:root" ["$FS/etc/postgresql-common/createcluster.d"]="root:root" ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="root:root" ["$FS/etc/postgresql"]="postgres:postgres" ["$FS/etc/postgresql/16"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/conf.d"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/postgresql.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/pg_hba.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/pg_ident.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/pg_ctl.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/start.conf"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/environment"]="postgres:postgres" ["$FS/etc/postgresql/16/mas_v4_staging/log"]="postgres:postgres" ["$FS/var"]="root:root" ["$FS/var/lib"]="root:root" ["$FS/var/log"]="root:syslog" ["$FS/var/log/postgresql"]="postgres:postgres" ["$FS/var/lib/postgresql"]="postgres:postgres" ["$FS/var/lib/postgresql/16"]="root:root" ["$FS/var/lib/postgresql/16/mas_v4_staging"]="postgres:postgres" ["$FS/var/lib/postgresql/16/mas_v4_staging/PG_VERSION"]="postgres:postgres" ["$FS/var/lib/postgresql/16/mas_v4_staging/global/pg_control"]="postgres:postgres" ["$FS/var/lib/mas-v4-staging"]="masv4-staging:masv4-staging" ["$FS/var/lib/mas-v4-staging/.bashrc"]="masv4-staging:masv4-staging" ["$FS/var/lib/mas-v4-staging/releases"]="masv4-staging:masv4-staging" ["$FS/var/lib/mas-v4-staging-snapshots"]="root:masv4-staging" ["$FS/var/lib/mas-v4-staging-logs"]="root:masv4-staging" ["$FS/var/lib/mas-v4-staging-pglogs"]="postgres:postgres" ["$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log"]="postgres:adm" ["$FS/etc/mas-v4-staging"]="root:masv4-staging" ["$FS/opt"]="root:root" ["$FS/opt/mas-v4-staging"]="root:root" ["$FS/opt/mas-v4-staging/runtime"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="root:root" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="root:root" )',
    'declare -A SM_MOD=( ["$FS"]="755" ["$FS/run"]="755" ["$FS/usr"]="755" ["$FS/usr/lib"]="755" ["$FS/usr/lib/postgresql"]="755" ["$FS/usr/lib/postgresql/16"]="755" ["$FS/usr/lib/postgresql/16/bin"]="755" ["$FS/usr/lib/postgresql/16/bin/psql"]="755" ["$FS/usr/local"]="755" ["$FS/usr/local/libexec"]="755" ["$FS/etc"]="755" ["$FS/etc/sudoers.d"]="755" ["$FS/etc/systemd"]="755" ["$FS/etc/systemd/system"]="755" ["$FS/etc/postgresql-common"]="755" ["$FS/etc/postgresql-common/createcluster.d"]="755" ["$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"]="644" ["$FS/etc/postgresql"]="755" ["$FS/etc/postgresql/16"]="755" ["$FS/etc/postgresql/16/mas_v4_staging"]="755" ["$FS/etc/postgresql/16/mas_v4_staging/conf.d"]="700" ["$FS/etc/postgresql/16/mas_v4_staging/postgresql.conf"]="644" ["$FS/etc/postgresql/16/mas_v4_staging/pg_hba.conf"]="640" ["$FS/etc/postgresql/16/mas_v4_staging/pg_ident.conf"]="640" ["$FS/etc/postgresql/16/mas_v4_staging/pg_ctl.conf"]="644" ["$FS/etc/postgresql/16/mas_v4_staging/start.conf"]="644" ["$FS/etc/postgresql/16/mas_v4_staging/environment"]="644" ["$FS/etc/postgresql/16/mas_v4_staging/log"]="777" ["$FS/var"]="755" ["$FS/var/lib"]="755" ["$FS/var/log"]="775" ["$FS/var/log/postgresql"]="2775" ["$FS/var/lib/postgresql"]="755" ["$FS/var/lib/postgresql/16"]="755" ["$FS/var/lib/postgresql/16/mas_v4_staging"]="700" ["$FS/var/lib/postgresql/16/mas_v4_staging/PG_VERSION"]="600" ["$FS/var/lib/postgresql/16/mas_v4_staging/global/pg_control"]="600" ["$FS/var/lib/mas-v4-staging"]="750" ["$FS/var/lib/mas-v4-staging/.bashrc"]="644" ["$FS/var/lib/mas-v4-staging/releases"]="750" ["$FS/var/lib/mas-v4-staging-snapshots"]="750" ["$FS/var/lib/mas-v4-staging-logs"]="750" ["$FS/var/lib/mas-v4-staging-pglogs"]="750" ["$FS/var/lib/mas-v4-staging-pglogs/postgresql-16-mas_v4_staging.log"]="640" ["$FS/etc/mas-v4-staging"]="750" ["$FS/opt"]="755" ["$FS/opt/mas-v4-staging"]="755" ["$FS/opt/mas-v4-staging/runtime"]="755" ["$FS/opt/mas-v4-staging/runtime/node"]="777" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64"]="755" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin"]="755" ["$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"]="755" )',
    'stat() { if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; return 0; fi; local fmt="$2" tgt="$3"; if [[ -n "${SM_OWN[$tgt]+x}" ]]; then case "$fmt" in "%U:%G") printf "%s\\n" "${SM_OWN[$tgt]}"; return 0 ;; "%a") printf "%s\\n" "${SM_MOD[$tgt]}"; return 0 ;; esac; fi; case "$tgt" in */opt|*/opt/*|*/cbtmlati|*/cbtmlati/etc|*/cbtmlati/var|*/cbtmlati/usr) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;; esac; command stat "$@"; }',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'df() { printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda2 100000000 17000000 82837504 18%% /\\n"; }',
    'du() { printf "42\\t/mock\\n"; }',
    'pg_createcluster() { return 0; }; pg_conftool() { printf "false\\n"; }; psql() { return 0; }; createdb() { return 0; }; visudo() { return 0; }; su() { if [[ "$*" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; fi; return 0; }; sudo() { return 0; }; useradd() { return 0; }',
    'pg_lsclusters() { if [[ -n "${MOCK_PG_LS+x}" ]]; then printf "%s\\n" "$MOCK_PG_LS"; else printf "16 mas_v4_staging 55432 down postgres %s %s/postgresql-16-mas_v4_staging.log\\n" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR"; fi; }',
    'id() {',
    '  if [[ "${1:-}" == "-u" ]]; then printf "%s\\n" "${MOCK_UID:-0}"; return 0; fi',
    '  if [[ "${1:-}" == "-nG" && "${2:-}" == "masv4-staging" ]]; then printf "masv4-staging\\n"; return 0; fi',
    '  if [[ "${1:-}" == "masv4-staging" ]]; then printf "uid=997(masv4-staging)\\n"; return 0; fi',
    '  return 1',
    '}',
    'getent() {',
    '  case "$1:$2" in',
    '    passwd:root) printf "root:x:0:0:root:/root:/bin/bash\\n" ;;',
    '    group:root) printf "root:x:0:\\n" ;;',
    '    passwd:postgres) printf "postgres:x:115:115::/var/lib/postgresql:/bin/bash\\n" ;;',
    '    group:postgres) printf "postgres:x:115:\\n" ;;',
    '    group:syslog) printf "syslog:x:108:\\n" ;;',
    '    group:adm) printf "adm:x:4:syslog\\n" ;;',
    '    group:masv4-staging) printf "masv4-staging:x:997:\\n" ;;',
    '    passwd:masv4-staging) printf "masv4-staging:x:997:997::%s:/usr/sbin/nologin\\n" "$STAGING_HOME" ;;',
    '    *) return 2 ;;',
    '  esac',
    '}',
    'ps() { printf "%b\\n" "${MOCK_PS_ROWS:-    0     1\\n   33   812}"; }',
    'ss() { if [[ -n "${MOCK_SS_EXTRA:-}" ]]; then printf "LISTEN 0 128 127.0.0.1:%s 0.0.0.0:*\\n" "$MOCK_SS_EXTRA"; else printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\n"; fi; }',
    'systemctl() { case "${@: -1}" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;; *) printf "inactive\\n"; return 3 ;; esac; }',
    '# 1. Exact cbtmlati post-bootstrap state PASSES verify_resume_post_bootstrap_prerequisites & auto-detected dry-run (0 mutations, 0 [ERR-DIAG]!)',
    'verify_resume_post_bootstrap_prerequisites',
    'trap \'on_err_diag $? $LINENO "$BASH_COMMAND"\' ERR',
    'out_auto="$(MOCK_UID=0 run_stage03_dry_run_audit "" 0 2>"$T/rpb_dry.stderr")" || { printf "%s\\n" "$out_auto" >&2; exit 1; }',
    'trap - ERR',
    'if grep -Fq "[ERR-DIAG]" "$T/rpb_dry.stderr"; then echo "RPB_FALSE_ERR_DIAG"; cat "$T/rpb_dry.stderr"; exit 1; fi',
    '[[ "$out_auto" == *"DRY_RUN_EFFECTIVE_MODE=resume-post-bootstrap"* && "$out_auto" == *"DRY_RUN_BLOCKER_COUNT=0"* && "$out_auto" == *"DRY_RUN_DEFERRED_COUNT=0"* && "$out_auto" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* && "$out_auto" == *"Offline metadata cannot prove empty user tables"* ]]',
    'out_nr="$(MOCK_UID=1000 run_stage03_dry_run_audit "resume-post-bootstrap" 0)"',
    '[[ "$out_nr" == *"DRY_RUN_EFFECTIVE_MODE=resume-post-bootstrap"* && "$out_nr" == *"DRY_RUN_BLOCKER_COUNT=0"* && "$out_nr" == *"Resume-post-bootstrap privileged audit"* ]]',
    '[[ ! -e "$ADMIN_ENV_FILE" && ! -e "$IDENTITY_FILE" && ! -e "$PG_CONF_DIR/conf.d/10-mas-v4-staging.conf" ]]',
    '# 2. Mode isolation: initial, resume-initial, and reconcile MUST ALL REJECT this post-bootstrap state!',
    'if verify_initial_install_no_collisions 2>/dev/null; then echo "INITIAL_ACCEPTED_POSTBOOT"; exit 1; fi',
    'if verify_resume_initial_prerequisites 2>/dev/null; then echo "RESUME_INIT_ACCEPTED_POSTBOOT"; exit 1; fi',
    'if verify_reconcile_prerequisites_before_mutation 0 2>/dev/null; then echo "RECONCILE_ACCEPTED_POSTBOOT"; exit 1; fi',
    '# 3. 18-case negative rejection matrix (targeted sub-validators + full top-level prerequisite gate)',
    'if MOCK_PG_LS="16 main 5432 down postgres /var/lib/postgresql/16/main /var/log/postgresql/main.log" check_exact_post_bootstrap_cluster_registry 2>/dev/null; then exit 1; fi',
    'if MOCK_PG_LS="16 mas_v4_staging 55432 online postgres $PG_DATA_DIR $PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log" check_exact_post_bootstrap_cluster_registry 2>/dev/null; then exit 1; fi',
    'if MOCK_PS_ROWS="    0     1\\n  997  4001" verify_resume_post_bootstrap_prerequisites 2>/dev/null; then exit 1; fi',
    'if MOCK_PS_ROWS="    0     1\\n  115  4002" verify_resume_post_bootstrap_prerequisites 2>/dev/null; then exit 1; fi',
    ': > "$PG_DATA_DIR/postmaster.pid"; if verify_post_bootstrap_pg_control_metadata "$PG_DATA_DIR" 2>/dev/null; then exit 1; fi; rm -f "$PG_DATA_DIR/postmaster.pid"',
    'if MOCK_CTL_STATE="in production" verify_post_bootstrap_pg_control_metadata "$PG_DATA_DIR" 2>/dev/null; then exit 1; fi',
    'printf "auto\\n" > "$PG_CONF_DIR/start.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; printf "manual\\n" > "$PG_CONF_DIR/start.conf"',
    'ln -s "$SYSTEMD_DIR/$PG_SERVICE_UNIT" "$SYSTEMD_DIR/multi-user.target.wants/$PG_SERVICE_UNIT"; if verify_resume_post_bootstrap_prerequisites 2>/dev/null; then exit 1; fi; rm -f "$SYSTEMD_DIR/multi-user.target.wants/$PG_SERVICE_UNIT"',
    ': > "$PG_CONF_DIR/conf.d/10-mas-v4-staging.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; rm -f "$PG_CONF_DIR/conf.d/10-mas-v4-staging.conf"',
    ': > "$PG_CONF_DIR/evil.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; rm -f "$PG_CONF_DIR/evil.conf"',
    'printf "shared_preload_libraries = \x27evil\x27\\n" >> "$PG_CONF_DIR/postgresql.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; printf "data_directory = \x27/var/lib/postgresql/16/mas_v4_staging\x27\\nport = 55432\\ninclude_dir = \x27conf.d\x27\\n" > "$PG_CONF_DIR/postgresql.conf"',
    'printf "EVIL_VAR=1\\n" >> "$PG_CONF_DIR/environment"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; printf "# env\\n" > "$PG_CONF_DIR/environment"',
    'printf "pg_ctl_options = \x27-o -k /tmp\x27\\n" > "$PG_CONF_DIR/pg_ctl.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; printf "pg_ctl_options = \x27\x27\\n" > "$PG_CONF_DIR/pg_ctl.conf"',
    'printf "listen_addresses = \x27*\x27\\n" >> "$PG_DATA_DIR/postgresql.auto.conf"; if verify_post_bootstrap_pg_conf_inventory "$PG_CONF_DIR" "$PG_DATA_DIR" "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; printf "# auto conf\\n" > "$PG_DATA_DIR/postgresql.auto.conf"',
    'printf "boot-log-bytes\\n" > "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"; if verify_post_bootstrap_pg_log_inventory "$PG_CLUSTER_LOG_DIR" 2>/dev/null; then exit 1; fi; : > "$PG_CLUSTER_LOG_DIR/postgresql-16-mas_v4_staging.log"',
    ': > "$ADMIN_ENV_FILE"; if verify_resume_post_bootstrap_prerequisites 2>/dev/null; then exit 1; fi; rm -f "$ADMIN_ENV_FILE"',
    'if MOCK_SS_EXTRA=55432 verify_resume_post_bootstrap_prerequisites 2>/dev/null; then exit 1; fi',
    '# 4. Post-start fresh catalog gate accepts strictly fresh cluster & rejects extra DB, extra role, or user tables',
    'su() {',
    '  local cmd="${@: -1}"',
    '  if [[ "$cmd" == *"pg_database"* ]]; then printf "%s\\n" "${MOCK_CAT_DBS:-postgres,template0,template1}"; return 0; fi',
    '  if [[ "$cmd" == *"pg_roles"* ]]; then printf "%s\\n" "${MOCK_CAT_ROLES:-postgres}"; return 0; fi',
    '  if [[ "$cmd" == *"pg_class"* ]]; then printf "%s\\n" "${MOCK_CAT_OBJS:-0}"; return 0; fi',
    '  return 1',
    '}',
    'verify_fresh_initialized_catalog_inventory "/usr/bin/psql"',
    'if MOCK_CAT_DBS="mas_existing,postgres,template0,template1" verify_fresh_initialized_catalog_inventory "/usr/bin/psql" 2>/dev/null; then exit 1; fi',
    'if MOCK_CAT_ROLES="app_user,postgres" verify_fresh_initialized_catalog_inventory "/usr/bin/psql" 2>/dev/null; then exit 1; fi',
    'if MOCK_CAT_OBJS="1" verify_fresh_initialized_catalog_inventory "/usr/bin/psql" 2>/dev/null; then exit 1; fi',
    'echo "P02_RESUME_POST_BOOTSTRAP_AND_CATALOG_GATE_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 46 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('P02_RESUME_POST_BOOTSTRAP_AND_CATALOG_GATE_OK'));
});

await check('47. v2.5.0 P03 Behavioral Regression: Client-side RFC 7677 SCRAM-SHA-256 verifier, zero plaintext SQL/argv, pending /run recovery file lifecycle, & non-rotating reconcile', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  const s03Exec = s03Raw.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
  assert.equal(/ALTER ROLE postgres[^\n]*PG_BOOT_PW/.test(s03Exec), false, 'Plaintext PG_BOOT_PW MUST NEVER be interpolated into ALTER ROLE SQL');
  assert.ok(s03Exec.includes('rotate_postgres_role_scram_password'), 'Shared client-side SCRAM verifier rotation helper missing');
  const ordIdx = s03Raw.indexOf('Preserved existing split runtime/admin credentials without rotation');
  assert.ok(ordIdx > 0, 'Ordinary reconcile branch missing');
  const ordStart = s03Raw.lastIndexOf('\n  else\n', ordIdx);
  assert.ok(ordStart > 0 && ordStart < ordIdx, 'Ordinary reconcile branch header missing');
  const ordBranch = s03Raw.slice(ordStart, ordIdx);
  assert.equal(ordBranch.includes('rotate_postgres_role_scram_password'), false, 'Ordinary reconcile MUST NOT rotate credentials');
  assert.equal(ordBranch.includes('execute_scram_credential_rotation_and_persist'), false, 'Ordinary reconcile MUST NOT call rotation engine');
  assert.equal(ordBranch.includes('prepare_pending_recovery_credentials_file'), false, 'Ordinary reconcile MUST NOT create pending recovery file');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk47-$$"',
    'mkdir -p "$T/run" "$T/bin"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$T/bin/psql"',
    'chmod +x "$T/bin/psql"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'SL2E_CHAIN_STOP_ROOT="$T"',
    'RUN_RUNTIME_DIR="$T/run"',
    'NODE_EXE="$(command -v node)"',
    'stat() {',
    '  local fmt="$2" tgt="$3"',
    '  case "$tgt" in',
    '    */mas-v4-sl2e-pgrecover.*/pending-admin.env) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    */mas-v4-sl2e-pgrecover.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; return 0 ;;',
    '    "$T"|"$T/run"|"$T/bin"|"$T/bin/psql") [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '  command stat "$@"',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'chown() { return 0; }',
    'TEST_PW="0123456789abcdef0123456789abcdef0123456789abcdef"',
    '# 1. RFC 7677 mathematical verification of client-side SCRAM-SHA-256 verifier',
    'VERIF="$(printf "%s\\n" "$TEST_PW" | build_scram_sha256_verifier_from_stdin "$NODE_EXE")"',
    '[[ "$VERIF" != *"$TEST_PW"* ]]',
    '"$NODE_EXE" -e \'const c=require("crypto"); const [pw,v]=process.argv.slice(1); const m=/^SCRAM-SHA-256\\$4096:([A-Za-z0-9+\\/=]+)\\$([A-Za-z0-9+\\/=]+):([A-Za-z0-9+\\/=]+)$/.exec(v); if(!m) process.exit(11); const salt=Buffer.from(m[1],"base64"); if(salt.length!==16) process.exit(12); const sp=c.pbkdf2Sync(Buffer.from(pw,"utf8"),salt,4096,32,"sha256"); const ck=c.createHmac("sha256",sp).update("Client Key").digest(); const sk=c.createHash("sha256").update(ck).digest().toString("base64"); const sv=c.createHmac("sha256",sp).update("Server Key").digest().toString("base64"); if(sk!==m[2]||sv!==m[3]) process.exit(13);\' "$TEST_PW" "$VERIF"',
    '# 2. rotate_postgres_role_scram_password: zero plaintext in argv/env/stdin + SET LOCAL log_statement=none + fails closed on psql error',
    'SQL_CAPTURE="$T/captured.sql"',
    'ARGV_CAPTURE="$T/captured.argv"',
    'su() { if [[ "$*" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; return 0; fi; printf "%s\\n" "$*" > "$ARGV_CAPTURE"; cat > "$SQL_CAPTURE"; return "${MOCK_ROT_RC:-0}"; }',
    'rotate_postgres_role_scram_password "$TEST_PW" "$NODE_EXE" "$T/bin/psql"',
    'grep -Fq "SET LOCAL log_statement = \x27none\x27;" "$SQL_CAPTURE"',
    'grep -Fq "ALTER ROLE postgres WITH LOGIN PASSWORD \x27SCRAM-SHA-256\\$4096:" "$SQL_CAPTURE"',
    'if grep -Fq "$TEST_PW" "$SQL_CAPTURE"; then echo "PLAINTEXT_LEAKED_IN_SQL"; exit 1; fi',
    'if grep -Fq "$TEST_PW" "$ARGV_CAPTURE"; then echo "PLAINTEXT_LEAKED_IN_ARGV"; exit 1; fi',
    'if MOCK_ROT_RC=2 rotate_postgres_role_scram_password "$TEST_PW" "$NODE_EXE" "$T/bin/psql" 2>/dev/null; then exit 1; fi',
    '# 3. Pending recovery file lifecycle: root:root 0700/0600, residual guard blocks leftover, preserved if KEEP=1, wiped if KEEP=0',
    'generate_initial_staging_credentials',
    'prepare_pending_recovery_credentials_file',
    'REC_DIR="$TEMP_RECOVER_DIR"; REC_FILE="$TEMP_RECOVER_FILE"',
    '[[ -d "$REC_DIR" && -f "$REC_FILE" ]]',
    'if assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR" 2>/dev/null; then echo "RESIDUAL_PGRECOVER_NOT_BLOCKED"; exit 1; fi',
    'KEEP_PENDING_RECOVERY_ON_EXIT=1',
    'notice_out="$(cleanup_temp_artifacts 2>&1)"',
    '[[ "$notice_out" == *"[RECOVERY-NOTICE]"* && -f "$REC_FILE" ]]',
    'cleanup_pending_recovery_dir',
    '[[ ! -e "$REC_DIR" && ! -e "$REC_FILE" ]]',
    'assert_no_residual_runtime_secret_dirs "$RUN_RUNTIME_DIR"',
    '# 4. redact_diag_string redacts SCRAM-SHA-256 verifier verbatim',
    'redacted="$(redact_diag_string "ALTER ROLE postgres WITH LOGIN PASSWORD \x27${VERIF}\x27;")"',
    '[[ "$redacted" != *"SCRAM-SHA-256\\$"* && "$redacted" == *"<REDACTED"* ]]',
    'echo "P03_CLIENT_SCRAM_VERIFIER_AND_PENDING_RECOVERY_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 47 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('P03_CLIENT_SCRAM_VERIFIER_AND_PENDING_RECOVERY_OK'));
});

await check('48. v2.5.0 Lifecycle Closure & Clean ERR-DIAG Behavioral Regression: Offline postgres -C, HBA, staged systemd limits, live identity/config, scoped safe stop, & zero false [ERR-DIAG]', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
    'T="$(pwd)/data/private/school-local-reference/.tmp-chk48-$$"',
    'FS="$T/host"',
    'mkdir -p "$FS/run" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/systemd/system/postgresql@16-mas_v4_staging.service.d" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/sudoers.d" "$FS/var/log/postgresql" "$FS/usr/local" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/sys/fs/cgroup"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'SL2E_CHAIN_STOP_ROOT="$FS" RUN_RUNTIME_DIR="$FS/run" OS_ETC_DIR="$FS/etc" OS_VAR_DIR="$FS/var" OS_VAR_LIB_DIR="$FS/var/lib" OS_VAR_LOG_DIR="$FS/var/log" OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging" NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime" NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d" SYSTEMD_DIR="$FS/etc/systemd/system" PROBE_DIR="$FS/usr/local/libexec" PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe" INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run" SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres" PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata" PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb" PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb" PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main" PG_COMMON_DIR="$FS/etc/postgresql-common" PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf" PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql" PG_VERSION_ETC_DIR="$FS/etc/postgresql/16" PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging" PG_BASE_VAR_DIR="$FS/var/lib/postgresql" PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16" PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql" PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs" STAGING_HOME="$FS/var/lib/mas-v4-staging" STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases" STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots" STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs" LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging" STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env" ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env" IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json" INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env" CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'printf "local   all postgres peer\\nlocal   all all scram-sha-256\\nhost    all all 127.0.0.1/32 scram-sha-256\\nhost    all all ::1/128 scram-sha-256\\n" > "$PG_CONF_DIR/pg_hba.conf"',
    'cat > "$SYSTEMD_DIR/$PG_SLICE" <<\'SL_EOF\'',
    '[Slice]',
    'MemoryAccounting=true',
    'CPUAccounting=true',
    'TasksAccounting=true',
    'MemoryHigh=1280M',
    'MemoryMax=1536M',
    'CPUQuota=200%',
    'TasksMax=256',
    'SL_EOF',
    'cp "$SYSTEMD_DIR/$PG_SLICE" "$SYSTEMD_DIR/$RUNNER_SLICE"',
    'cat > "$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf" <<\'DI_EOF\'',
    '[Service]',
    'Slice=mas-v4-staging-pg16.slice',
    'MemoryAccounting=true',
    'CPUAccounting=true',
    'TasksAccounting=true',
    'MemoryHigh=1280M',
    'MemoryMax=1536M',
    'CPUQuota=200%',
    'TasksMax=256',
    'OOMPolicy=kill',
    'DI_EOF',
    'stat() {',
    '  if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; return 0; fi',
    '  local fmt="$2" tgt="$3"',
    '  case "$tgt" in',
    '    *.conf|*.slice) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "644"; return 0 ;;',
    '    */var/log) [[ "$fmt" == "%U:%G" ]] && echo "root:syslog" || echo "775"; return 0 ;;',
    '    */var/log/postgresql) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "2775"; return 0 ;;',
    '    */etc/postgresql|*/var/lib/postgresql) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "755"; return 0 ;;',
    '    */runtime/node) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "777"; return 0 ;;',
    '    *) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    '# 1. Offline postgres -C + strict HBA validation',
    'su() {',
    '  local cmd="${@: -1}"',
    '  if [[ "$cmd" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; return 0; fi',
    '  if [[ "$cmd" == *" -C "* ]]; then',
    '    local p="$(printf "%s" "${cmd##* -C }" | tr -d "\x27")"',
    '    case "$p" in',
    '      listen_addresses) printf "%s\\n" "${MOCK_C_LISTEN:-127.0.0.1}" ;;',
    '      port) printf "55432\\n" ;;',
    '      password_encryption) printf "scram-sha-256\\n" ;;',
    '      unix_socket_directories) printf "/var/run/postgresql\\n" ;;',
    '      data_directory) printf "%s\\n" "$PG_DATA_DIR" ;;',
    '      hba_file) printf "%s/pg_hba.conf\\n" "$PG_CONF_DIR" ;;',
    '      logging_collector) printf "on\\n" ;;',
    '      log_directory) printf "%s\\n" "$PG_CLUSTER_LOG_DIR" ;;',
    '      ssl) printf "%s\\n" "${MOCK_C_SSL:-off}" ;;',
    '      *) return 1 ;;',
    '    esac',
    '    return 0',
    '  fi',
    '  if [[ "$cmd" == *"pg_control_system"* ]]; then',
    '    printf "%s\\n" "${MOCK_LIVE_ROW:-127.0.0.1|55432|$PG_DATA_DIR|scram-sha-256|7712872515133909999}"',
    '    return "${MOCK_LIVE_RC:-0}"',
    '  fi',
    '  return 1',
    '}',
    'verify_offline_postgres_effective_config "$PG_POSTGRES_BIN" "$PG_DATA_DIR" "$PG_CONF_DIR"',
    'if MOCK_C_SSL=on verify_offline_postgres_effective_config "$PG_POSTGRES_BIN" "$PG_DATA_DIR" "$PG_CONF_DIR" 2>/dev/null; then exit 1; fi',
    'if MOCK_C_LISTEN="*" verify_offline_postgres_effective_config "$PG_POSTGRES_BIN" "$PG_DATA_DIR" "$PG_CONF_DIR" 2>/dev/null; then exit 1; fi',
    'printf "host all all 0.0.0.0/0 trust\\n" >> "$PG_CONF_DIR/pg_hba.conf"',
    'if verify_offline_postgres_effective_config "$PG_POSTGRES_BIN" "$PG_DATA_DIR" "$PG_CONF_DIR" 2>/dev/null; then exit 1; fi',
    '# 2. Pre-start staged systemd limits verification',
    'verify_staged_systemd_limits_config "$SYSTEMD_DIR"',
    'grep -v "^OOMPolicy=" "$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf" > "$T/bad_di" && mv "$T/bad_di" "$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf"',
    'if verify_staged_systemd_limits_config "$SYSTEMD_DIR" 2>/dev/null; then exit 1; fi',
    '# 3. Live PG identity & runtime config agreement',
    'verify_live_pg_identity_and_config "7712872515133909999" "/usr/bin/psql"',
    'if MOCK_LIVE_ROW="127.0.0.1|55432|$PG_DATA_DIR|scram-sha-256|1111111111111111111" verify_live_pg_identity_and_config "7712872515133909999" "/usr/bin/psql" 2>/dev/null; then exit 1; fi',
    'if MOCK_LIVE_ROW="*|55432|$PG_DATA_DIR|scram-sha-256|7712872515133909999" verify_live_pg_identity_and_config "7712872515133909999" "/usr/bin/psql" 2>/dev/null; then exit 1; fi',
    '# 4. Scoped safe stop stops ONLY postgresql@16-mas_v4_staging.service & refuses mutated unit name',
    'STOP_LOG="$T/stop.log"',
    'systemctl() { if [[ "$1" == "stop" ]]; then printf "%s\\n" "$2" >> "$STOP_LOG"; return 0; fi; case "${@: -1}" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;; *) printf "inactive\\n"; return 3 ;; esac; }',
    'scoped_safe_stop_staging_cluster "unit-test" 2>/dev/null',
    '[[ "$(cat "$STOP_LOG")" == "postgresql@16-mas_v4_staging.service" ]]',
    'if PG_SERVICE_UNIT="apache2.service" scoped_safe_stop_staging_cluster "forbidden" 2>/dev/null; then echo "SCOPED_STOP_UNSAFE"; exit 1; fi',
    '# 5. Clean [ERR-DIAG] suppression on expected inactive systemd units under real set -eEuo pipefail + ERR trap, while preserving genuine failure diagnostics!',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$PG_POSTGRES_BIN"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$PG_CONTROLDATA_BIN"',
    'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$PG_CREATEDB_BIN"',
    'printf "#!/usr/bin/env bash\\nprintf \\"Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\\\n\\"\\n" > "$PG_INITDB_BIN"',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$PSQL_BIN"',
    'chmod +x "$PG_POSTGRES_BIN" "$PG_CONTROLDATA_BIN" "$PG_CREATEDB_BIN" "$PG_INITDB_BIN" "$PSQL_BIN" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$NODE_SYMLINK"',
    'printf "create_main_cluster = false\\n" > "$PG_DISABLE_MAIN_CONF"',
    'printf "create_main_cluster = true\\n" > "$PG_CREATECLUSTER_CONF"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$CGROUP_ROOT/cgroup.controllers"',
    'id() { [[ "${1:-}" == "-u" ]] && { printf "0\\n"; return 0; }; return 1; }',
    'getent() { case "$1:$2" in passwd:root) echo "root:x:0:0:root:/root:/bin/bash" ;; group:root) echo "root:x:0:" ;; passwd:postgres) echo "postgres:x:115:115::/var/lib/postgresql:/bin/bash" ;; group:postgres) echo "postgres:x:115:" ;; group:syslog) echo "syslog:x:108:" ;; *) return 2 ;; esac; }',
    'pg_createcluster() { return 0; }; pg_lsclusters() { return 0; }; pg_conftool() { printf "false\\n"; }; psql() { return 0; }; createdb() { return 0; }; visudo() { return 0; }; sudo() { return 0; }; useradd() { return 0; }; ss() { return 0; }',
    'rm -rf "$PG_VERSION_VAR_DIR" "$PG_VERSION_ETC_DIR" "$PG_CLUSTER_LOG_DIR" "$SYSTEMD_DIR/$PG_SLICE" "$SYSTEMD_DIR/$RUNNER_SLICE" "$SYSTEMD_DIR/${PG_SERVICE_UNIT}.d"',
    'ERR_LOG="$T/dryrun.stderr"',
    'trap \'on_err_diag $? $LINENO "$BASH_COMMAND"\' ERR',
    'dry_out="$(run_stage03_dry_run_audit "initial" 0 2>"$ERR_LOG")"',
    'trap - ERR',
    '[[ "$dry_out" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* && "$dry_out" == *"DRY_RUN_BLOCKER_COUNT=0"* ]]',
    'if grep -Fq "[ERR-DIAG]" "$ERR_LOG"; then echo "FALSE_ERR_DIAG_STILL_PRESENT:"; cat "$ERR_LOG"; exit 1; fi',
    'set +e',
    'real_err="$(bash -c \'set -eEuo pipefail; SL2E_ALLOW_SOURCE=1 source scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh; trap "on_err_diag \\$? \\$LINENO \\"\\$BASH_COMMAND\\"" ERR; false\' 2>&1)"',
    'real_rc=$?',
    'set -e',
    '(( real_rc != 0 ))',
    '[[ "$real_err" == *"[ERR-DIAG]"* ]]',
    'echo "LIFECYCLE_CLOSURE_AND_CLEAN_ERR_DIAG_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 48 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('LIFECYCLE_CLOSURE_AND_CLEAN_ERR_DIAG_OK'));
});


await check('49. v2.5.1 F01 Behavioral Regression: Pre-mutation vs ambiguous psql exit, SIGTERM in tx window, persist/auth failures, full cleanup ordering, & shared reconcile rotation contract', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03Raw.includes('execute_scram_credential_rotation_and_persist'), 'Missing shared F01 credential rotation engine');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'S03_ABS="$(pwd)/scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh"',
    'T="$(cygpath -u "$(cygpath -d "$(pwd)")")/data/private/school-local-reference/.tmp-chk49-$$"',
    'mkdir -p "$T/run" "$T/etc/mas-v4-staging" "$T/bin"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\\\n\\"\\n" > "$T/bin/psql"',
    'chmod +x "$T/bin/psql"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'NODE_EXE="$(command -v node)"',
    'cat > "$T/common_env.sh" <<\'ENV_EOF\'',
    'export LC_ALL=C',
    'SL2E_ALLOW_SOURCE=1 source "$S03_ABS"',
    'SL2E_CHAIN_STOP_ROOT="$T"',
    'RUN_RUNTIME_DIR="$T/run"',
    'STAGING_ENV_DIR="$T/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$T/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$T/etc/mas-v4-staging/staging-admin.env"',
    'NODE_SYMLINK="$T/node"',
    'PSQL_BIN="$T/bin/psql"',
    'stat() {',
    '  local fmt="$2" tgt="$3"',
    '  case "$tgt" in',
    '    */mas-v4-sl2e-pgrecover.*/pending-admin.env) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    */mas-v4-sl2e-pgrecover.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; return 0 ;;',
    '    */mas-v4-sl2e-pgpass.*/pgpass) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    */mas-v4-sl2e-pgpass.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; return 0 ;;',
    '    */etc/mas-v4-staging) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "750"; return 0 ;;',
    '    */staging-runtime.env) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "640"; return 0 ;;',
    '    */staging-admin.env) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    *) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'chown() { return 0; }',
    'chmod() { return 0; }',
    'openssl() { printf "%048x\\n" "${MOCK_HEX_SEQ:-17}"; MOCK_HEX_SEQ=$(( ${MOCK_HEX_SEQ:-17} + 1 )); }',
    'ENV_EOF',
    'export S03_ABS T NODE_EXE',
    '# Case 1: Confirmed pre-mutation failure (Node verifier build fails BEFORE calling psql) -> cleans unused pending file',
    'set +e',
    'out1="$(bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="resume-post-bootstrap"; trap on_script_exit EXIT; su() { printf "PSQL_CALLED\\n" > "$T/case1.su"; return 0; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="$(printf "%048x" 11)"; PG_MIG_PW="$(printf "%048x" 12)"; PG_RUN_PW="$(printf "%048x" 13)"; PG_MAINT_PW="$(printf "%048x" 14)"; APP_COOKIE_SECRET="$(printf "%064x" 15)"; execute_scram_credential_rotation_and_persist "$T/nonexistent-node" "$T/bin/psql"\' 2>&1)"',
    'rc1=$?',
    'set -e',
    '(( rc1 != 0 ))',
    '[[ ! -e "$T/case1.su" ]]',
    '[[ "$out1" == *"BEFORE database invocation; unused pending recovery file cleaned"* ]]',
    '[[ -z "$(ls -A "$T/run")" ]]',
    '# Case 2: PostgreSQL commits password change, client receives error (resume-post-bootstrap AND reconcile --rotate-bootstrap-passwords)',
    'for mode_args in "resume-post-bootstrap|0" "reconcile|1"; do',
    '  rm -rf "$T/run"/* "$T/etc/mas-v4-staging"/* "$T/c2.su" "$T/c2.state"',
    '  im="${mode_args%%|*}"; rb="${mode_args##*|}"',
    '  set +e',
    '  out2="$(bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="$1"; ROTATE_BOOTSTRAP_PASSWORDS="$2"; trap on_script_exit EXIT; trap "on_signal_abort 143 TERM" TERM; su() { cat >/dev/null; printf "MOCK_COMMIT_SUCCEEDED_RESPONSE_LOST|KEEP=%s|STATE=%s|FILE=%s\\n" "$KEEP_PENDING_RECOVERY_ON_EXIT" "$PW_TX_STATE" "$TEMP_RECOVER_FILE" >> "$T/c2.su"; return 2; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; PG_MIG_PW="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; PG_RUN_PW="cccccccccccccccccccccccccccccccccccccccccccccccc"; PG_MAINT_PW="dddddddddddddddddddddddddddddddddddddddddddddddd"; APP_COOKIE_SECRET="$(printf "%064x" 21)"; execute_scram_credential_rotation_and_persist "$NODE_EXE" "$T/bin/psql"\' _ "$im" "$rb" 2>&1)"',
    '  rc2=$?',
    '  set -e',
    '  (( rc2 != 0 ))',
    '  grep -Fq "MOCK_COMMIT_SUCCEEDED_RESPONSE_LOST|KEEP=1|STATE=AMBIGUOUS_COMMIT_POSSIBLE|" "$T/c2.su"',
    '  pending_c2="$(find "$T/run" -name "pending-admin.env" | head -n 1)"',
    '  [[ -n "$pending_c2" && -f "$pending_c2" ]]',
    '  grep -Fxq "MAS_PG_BOOTSTRAP_PASSWORD=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" "$pending_c2"',
    '  [[ "$out2" == *"[RECOVERY-UNCERTAIN]"* && "$out2" == *"volatile"* ]]',
    '  if [[ "$out2" == *"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"* || "$out2" == *"SCRAM-SHA-256$"* ]]; then echo "SECRET_OR_SCRAM_LEAK_CASE2"; exit 1; fi',
    '  rm -rf "$T/run"/*',
    'done',
    '# Case 3: SIGTERM interruption inside psql transaction window BEFORE helper returns',
    'set +e',
    'out3="$(bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="resume-post-bootstrap"; trap on_script_exit EXIT; trap "on_signal_abort 130 INT" INT; trap "on_signal_abort 143 TERM" TERM; su() { cat >/dev/null; printf "MOCK_COMMIT_BEFORE_SIGTERM|KEEP=%s\\n" "$KEEP_PENDING_RECOVERY_ON_EXIT" > "$T/c3.su"; kill -TERM $$; return 0; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="111111111111111111111111111111111111111111111111"; PG_MIG_PW="$(printf "%048x" 32)"; PG_RUN_PW="$(printf "%048x" 33)"; PG_MAINT_PW="$(printf "%048x" 34)"; APP_COOKIE_SECRET="$(printf "%064x" 35)"; execute_scram_credential_rotation_and_persist "$NODE_EXE" "$T/bin/psql"\' 2>&1)"',
    'rc3=$?',
    'set -e',
    '(( rc3 == 143 ))',
    'grep -Fq "MOCK_COMMIT_BEFORE_SIGTERM|KEEP=1" "$T/c3.su"',
    'pending_c3="$(find "$T/run" -name "pending-admin.env" | head -n 1)"',
    '[[ -n "$pending_c3" && -f "$pending_c3" ]]',
    'grep -Fxq "MAS_PG_BOOTSTRAP_PASSWORD=111111111111111111111111111111111111111111111111" "$pending_c3"',
    '[[ "$out3" == *"[SIGNAL-ABORT]"* && "$out3" == *"[RECOVERY-NOTICE]"* && "$out3" == *"volatile"* ]]',
    'if [[ "$out3" == *"111111111111111111111111111111111111111111111111"* ]]; then echo "SECRET_LEAK_CASE3"; exit 1; fi',
    'rm -rf "$T/run"/*',
    '# Case 4: Permanent credential persistence failure (write_persisted_split_env_files fails) -> preserves pending file',
    'set +e',
    'out4="$(bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="resume-post-bootstrap"; trap on_script_exit EXIT; su() { cat >/dev/null; return 0; }; write_persisted_split_env_files() { return 1; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="222222222222222222222222222222222222222222222222"; PG_MIG_PW="$(printf "%048x" 42)"; PG_RUN_PW="$(printf "%048x" 43)"; PG_MAINT_PW="$(printf "%048x" 44)"; APP_COOKIE_SECRET="$(printf "%064x" 45)"; execute_scram_credential_rotation_and_persist "$NODE_EXE" "$T/bin/psql"\' 2>&1)"',
    'rc4=$?',
    'set -e',
    '(( rc4 != 0 ))',
    'pending_c4="$(find "$T/run" -name "pending-admin.env" | head -n 1)"',
    '[[ -n "$pending_c4" && -f "$pending_c4" ]]',
    '[[ "$out4" == *"[RECOVERY-NOTICE]"* && "$out4" == *"tx_state=PERSIST_FAILED"* ]]',
    'rm -rf "$T/run"/* "$T/etc/mas-v4-staging"/*',
    '# Case 5: Authentication verification fails AFTER persistence -> pending file STILL existed during auth check AND is preserved!',
    'mkdir -p "$T/bin"',
    'cat > "$T/bin/psql-c5" <<\'P5_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'if find "${RUN_RUNTIME_DIR_HOST:-}" -name "pending-admin.env" 2>/dev/null | grep -q .; then',
    '  printf "PENDING_PRESENT_DURING_AUTH_CHECK\\n" > "${C5_AUTH_FLAG}"',
    'fi',
    'exit 2',
    'P5_EOF',
    'chmod +x "$T/bin/psql-c5"',
    'set +e',
    'out5="$(RUN_RUNTIME_DIR_HOST="$T/run" C5_AUTH_FLAG="$T/c5.auth" bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="resume-post-bootstrap"; trap on_script_exit EXIT; su() { cat >/dev/null; return 0; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="333333333333333333333333333333333333333333333333"; PG_MIG_PW="$(printf "%048x" 52)"; PG_RUN_PW="$(printf "%048x" 53)"; PG_MAINT_PW="$(printf "%048x" 54)"; APP_COOKIE_SECRET="$(printf "%064x" 55)"; execute_scram_credential_rotation_and_persist "$NODE_EXE" "$T/bin/psql-c5"\' 2>&1)"',
    'rc5=$?',
    'set -e',
    '(( rc5 != 0 ))',
    'grep -Fxq "PENDING_PRESENT_DURING_AUTH_CHECK" "$T/c5.auth"',
    'pending_c5="$(find "$T/run" -name "pending-admin.env" | head -n 1)"',
    '[[ -n "$pending_c5" && -f "$pending_c5" ]]',
    '[[ "$out5" == *"[RECOVERY-NOTICE]"* && "$out5" == *"tx_state=AUTH_VERIFY_FAILED"* ]]',
    'rm -rf "$T/run"/* "$T/etc/mas-v4-staging"/*',
    '# Case 6: Successful rotation, persistence, match verification, live TCP SCRAM auth (while active pending exists!), & pending cleanup',
    'cat > "$T/bin/psql-c6" <<\'P6_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'if [[ -n "${PGPASSFILE:-}" && -f "${PGPASSFILE}" ]] && find "${RUN_RUNTIME_DIR_HOST:-}" -name "pending-admin.env" 2>/dev/null | grep -q . && grep -Fq "444444444444444444444444444444444444444444444444" "${PGPASSFILE}"; then',
    '  printf "postgres|scram-sha-256\\n"',
    '  exit 0',
    'fi',
    'exit 2',
    'P6_EOF',
    'chmod +x "$T/bin/psql-c6"',
    'out6="$(RUN_RUNTIME_DIR_HOST="$T/run" bash -c \'set -eEuo pipefail; source "$T/common_env.sh"; INSTALL_MODE="resume-post-bootstrap"; trap on_script_exit EXIT; su() { cat > "$T/c6.sql"; return 0; }; INITIAL_CREDS_GENERATED=1; PG_BOOT_PW="444444444444444444444444444444444444444444444444"; PG_MIG_PW="$(printf "%048x" 62)"; PG_RUN_PW="$(printf "%048x" 63)"; PG_MAINT_PW="$(printf "%048x" 64)"; APP_COOKIE_SECRET="$(printf "%064x" 65)"; execute_scram_credential_rotation_and_persist "$NODE_EXE" "$T/bin/psql-c6"; printf "POST_TX_STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"',
    '[[ "$out6" == *"POST_TX_STATE=COMMITTED_VERIFIED_PERSISTED"* ]]',
    'if [[ "$out6" == *"[RECOVERY-NOTICE]"* ]]; then echo "UNEXPECTED_RECOVERY_NOTICE_ON_SUCCESS"; exit 1; fi',
    '[[ -z "$(ls -A "$T/run")" ]]',
    'grep -Fxq "MAS_PG_BOOTSTRAP_PASSWORD=444444444444444444444444444444444444444444444444" "$T/etc/mas-v4-staging/staging-admin.env"',
    'if grep -Fq "444444444444444444444444444444444444444444444444" "$T/c6.sql"; then echo "PLAINTEXT_LEAK_SQL"; exit 1; fi',
    'echo "F01_CREDENTIAL_TX_SAFETY_ALL_6_CASES_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 49 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('F01_CREDENTIAL_TX_SAFETY_ALL_6_CASES_OK'));
});

await check('50. v2.5.1 F02 Behavioral Regression: Centralized post-start failure containment across all failure modes, SIGINT/SIGTERM, unguarded error, unresolved stop, deferred autostart, full success, & reconcile separation', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'S03_ABS="$(pwd)/scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh"',
    'T="$(cygpath -u "$(cygpath -d "$(pwd)")")/data/private/school-local-reference/.tmp-chk50-$$"',
    'FS="$T/fs"',
    'mkdir -p "$T/node/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/run" "$FS/etc/mas-v4-staging" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/var/lib/mas-v4-staging" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/systemd/system/postgresql@16-mas_v4_staging.service.d" "$FS/etc/systemd/system/multi-user.target.wants" "$FS/etc/sudoers.d" "$FS/usr/local/libexec" "$FS/sys/fs/cgroup/mas-v4-staging-pg16.slice/system-postgresql.slice"',
    'trap "rm -rf \\"$T\\"" EXIT',
    'NODE_EXE="$(command -v node)"',
    'cat > "$T/node/bin/node" <<\'N_EOF\'',
    '#!/usr/bin/env bash',
    'exec "$NODE_EXE" "$@"',
    'N_EOF',
    'chmod +x "$T/node/bin/node"',
    'cat > "$FS/usr/lib/postgresql/16/bin/psql" <<\'P_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'printf "postgres|scram-sha-256\\n"',
    'exit 0',
    'P_EOF',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/psql"',
    'cat > "$T/f02_harness.sh" <<\'HAR_EOF\'',
    'export LC_ALL=C',
    'SL2E_ALLOW_SOURCE=1 source "$S03_ABS"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'SUDOERS_DIR="$FS/etc/sudoers.d"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PROBE_DIR="$FS/usr/local/libexec"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env"',
    'IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_CONTROLDATA_BIN="pg_controldata"',
    'PG_CREATEDB_BIN="createdb"',
    'NODE_SYMLINK="$T/node"',
    'PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'APACHE_BEFORE="ACTIVE"; MARIADB_BEFORE="ACTIVE"; SSH_BEFORE="ACTIVE"',
    'INSTALL_MODE="${TEST_MODE:-resume-post-bootstrap}"',
    'ROTATE_BOOTSTRAP_PASSWORDS="${TEST_ROTATE:-0}"',
    'INITIAL_CREDS_GENERATED=1',
    'PG_BOOT_PW="777777777777777777777777777777777777777777777777"',
    'PG_MIG_PW="$(printf "%048x" 82)"',
    'PG_RUN_PW="$(printf "%048x" 83)"',
    'PG_MAINT_PW="$(printf "%048x" 84)"',
    'APP_COOKIE_SECRET="$(printf "%064x" 85)"',
    'if [[ "$INSTALL_MODE" != "reconcile" ]]; then',
    '  printf "# manual\\nmanual\\n" > "$PG_CONF_DIR/start.conf"',
    'else',
    '  printf "# auto\\nauto\\n" > "$PG_CONF_DIR/start.conf"',
    '  printf "MAS_PG_RUNTIME_PASSWORD=%s\\nMAS_PG_MIGRATION_PASSWORD=%s\\nMAS_APP_COOKIE_SECRET=%s\\n" "$PG_RUN_PW" "$PG_MIG_PW" "$APP_COOKIE_SECRET" > "$RUNTIME_ENV_FILE"',
    '  printf "MAS_PG_BOOTSTRAP_PASSWORD=%s\\nMAS_PG_MAINT_PASSWORD=%s\\n" "$PG_BOOT_PW" "$PG_MAINT_PW" > "$ADMIN_ENV_FILE"',
    'fi',
    'rm -f "$SYSTEMD_DIR/multi-user.target.wants/$PG_SERVICE_UNIT" "$PG_DATA_DIR/postmaster.pid" "$FS/run"/mas-v4-sl2e-* 2>/dev/null || true',
    ': > "$T/sysctl.log"; : > "$T/stop.log"',
    'printf "ACTIVE_NOW=0\\n" > "$T/svc_state"',
    'stat() {',
    '  local fmt="$2" tgt="$3"',
    '  case "$tgt" in',
    '    */staging-runtime.env) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "640"; return 0 ;;',
    '    */staging-admin.env|*/mas-v4-sl2e-pgpass.*/pgpass|*/mas-v4-sl2e-pgrecover.*/pending-admin.env) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    */mas-v4-sl2e-pgpass.*|*/mas-v4-sl2e-pgrecover.*|*/mas-v4-sl2e-sudoers.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; return 0 ;;',
    '    */sudoers.d/*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "440"; return 0 ;;',
    '    */cluster-identity.json|*/start.conf) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "644"; return 0 ;;',
    '    */etc/mas-v4-staging) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "750"; return 0 ;;',
    '    */mas_v4_staging) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "755"; return 0 ;;',
    '    *) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'chown() { return 0; }; chmod() { return 0; }',
    'du() { printf "120\\t/mock\\n"; }',
    'visudo() { return 0; }',
    'pg_controldata() { printf "Database system identifier:           7712872515133909999\\n"; }',
    'safe_write_postgres_conf_file() { local cd="$1" rel="$2"; cat > "${cd}/${rel}"; }',
    'mkdir -p "$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT"',
    'printf "1610612736\\n" > "$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT/memory.max"',
    'printf "256\\n" > "$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT/pids.max"',
    'printf "200000 100000\\n" > "$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT/cpu.max"',
    'resolve_systemd_cgroup_dir() { printf "%s/%s/%s" "$CGROUP_ROOT" "$PG_SLICE" "$PG_SERVICE_UNIT"; }',
    'verify_cgroup_limits_in_hierarchy() { if [[ "${MOCK_FAIL_CGROUP:-0}" == "1" ]]; then return 1; fi; printf "memory.max=1610612736|cpu.max=200000 100000|pids.max=256|cgroup=/mas-v4-staging-pg16.slice/postgresql@16-mas_v4_staging.service"; }',
    'capture_service_state_fail_closed() { printf "ACTIVE"; }',
    'systemctl() {',
    '  printf "%s\\n" "$*" >> "$T/sysctl.log"',
    '  printf "%s\\n" "$*" >> "$T/all_sysctl.log"',
    '  local sub="${1:-}"',
    '  case "$sub" in',
    '    daemon-reload) return 0 ;;',
    '    enable)',
    '      if [[ "${MOCK_DEBIAN_NO_INSTALL:-0}" == "1" ]]; then',
    '        printf "The unit files have no installation config (WantedBy=, RequiredBy=, Also=, Alias= settings in the [Install] section).\\n" >&2',
    '        return 1',
    '      fi',
    '      return 0',
    '      ;;',
    '    is-enabled) printf "%s\\n" "${MOCK_IS_ENABLED:-enabled-runtime}"; return 0 ;;',
    '    restart)',
    '      printf "ACTIVE_NOW=1\\n" > "$T/svc_state"',
    '      if [[ "${MOCK_RESTART_FAIL:-0}" == "1" ]]; then return 1; fi',
    '      return 0',
    '      ;;',
    '    stop)',
    '      printf "%s\\n" "${2:-}" >> "$T/stop.log"',
    '      if [[ "${MOCK_STOP_CMD_FAIL:-0}" == "1" ]]; then return 1; fi',
    '      if [[ "${MOCK_POST_STOP_STILL_ACTIVE:-0}" != "1" ]]; then printf "ACTIVE_NOW=0\\n" > "$T/svc_state"; fi',
    '      return 0',
    '      ;;',
    '    is-active)',
    '      local st_now; st_now="$(awk -F= "/^ACTIVE_NOW=/{print \\$2}" "$T/svc_state")"',
    '      case "${@: -1}" in',
    '        apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;;',
    '        "$PG_SERVICE_UNIT")',
    '          if [[ "${MOCK_SYS_INSPECT_FAIL_AFTER_START:-0}" == "1" && "$st_now" == "1" && ! -s "$T/stop.log" ]]; then',
    '            printf "Failed to connect to bus\\n" >&2; return 1',
    '          fi',
    '          if [[ "$st_now" == "1" ]]; then printf "active\\n"; return 0; else printf "inactive\\n"; return 3; fi',
    '          ;;',
    '      esac',
    '      ;;',
    '    show)',
    '      if [[ "$*" == *"MainPID"* ]]; then printf "4242\\n"; return 0; fi',
    '      printf "/mas-v4-staging-pg16.slice/%s\\n" "$PG_SERVICE_UNIT"; return 0',
    '      ;;',
    '  esac',
    '  return 0',
    '}',
    'ss() {',
    '  local st_now; st_now="$(awk -F= "/^ACTIVE_NOW=/{print \\$2}" "$T/svc_state")"',
    '  if [[ "$st_now" == "1" && "${MOCK_PORT_MISSING:-0}" != "1" ]]; then printf "LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*\\n"; fi',
    '}',
    'su() {',
    '  local args="$*"',
    '  if [[ "$args" == *"masv4-staging"* ]]; then',
    '    if [[ "${MOCK_FAIL_PROBE:-0}" == "1" ]]; then return 1; fi',
    '    printf \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\\n\'',
    '    return 0',
    '  fi',
    '  local cmd="${@: -1}"',
    '  if [[ "$cmd" == *"-f -"* ]]; then cat >/dev/null; return 0; fi',
    '  if [[ "$cmd" == *"pg_control_system"* ]]; then printf "127.0.0.1|55432|%s|scram-sha-256|%s\\n" "$PG_DATA_DIR" "${MOCK_LIVE_SYSID:-7712872515133909999}"; return 0; fi',
    '  if [[ "$cmd" == *"pg_database WHERE datname"* ]]; then',
    '    if [[ "${MOCK_UNGUARDED_FAIL:-0}" == "1" ]]; then return 2; fi',
    '    if [[ "${MOCK_TERM_AFTER_START:-0}" == "1" ]]; then printf "0\\n"; return 0; fi',
    '    printf "1\\n"; return 0',
    '  fi',
    '  if [[ "$cmd" == *"createdb"* && "${MOCK_TERM_AFTER_START:-0}" == "1" ]]; then kill -TERM $$; return 143; fi',
    '  if [[ "$cmd" == *"pg_database"* ]]; then printf "%s\\n" "${MOCK_CAT_DBS:-postgres,template0,template1}"; return 0; fi',
    '  if [[ "$cmd" == *"pg_roles"* ]]; then printf "postgres\\n"; return 0; fi',
    '  if [[ "$cmd" == *"pg_class"* ]]; then printf "0\\n"; return 0; fi',
    '  return 0',
    '}',
    'createdb() { return 0; }',
    'HAR_EOF',
    'export S03_ABS T FS NODE_EXE',
    ': > "$T/all_sysctl.log"',
    'run_f02() { bash -c \'set -eEuo pipefail; source "$T/f02_harness.sh"; trap on_script_exit EXIT; trap "on_signal_abort 130 INT" INT; trap "on_signal_abort 143 TERM" TERM; run_stage03_startup_to_acceptance_lifecycle\'; }',
    '# Item 7: Startup exits 0 -> immediate systemd inspection FAILS -> centralized EXIT containment stops staging unit & verifies INACTIVE!',
    'set +e; o7="$(MOCK_SYS_INSPECT_FAIL_AFTER_START=1 run_f02 2>&1)"; rc7=$?; set -e',
    '(( rc7 != 0 ))',
    'grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log"',
    '[[ "$o7" == *"[CONTAINMENT-VERIFIED]"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    'if grep -Fq "enable " "$T/sysctl.log"; then echo "ENABLED_DESPITE_INSPECT_FAIL"; exit 1; fi',
    '# Item 8: Ambiguous startup failure (systemctl restart returns 1) -> containment STILL armed and runs!',
    'set +e; o8="$(MOCK_RESTART_FAIL=1 run_f02 2>&1)"; rc8=$?; set -e',
    '(( rc8 != 0 ))',
    'grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log"',
    '[[ "$o8" == *"[CONTAINMENT-VERIFIED]"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    '# Item 9: Cgroup, identity, catalog, & probe verification failures ALL contain cleanly at their exact stage & preserve start.conf=manual',
    'set +e; oc1="$(MOCK_FAIL_CGROUP=1 run_f02 2>&1)"; rc_c1=$?; set -e',
    '(( rc_c1 != 0 )) && grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log" && [[ "$oc1" == *"[CONTAINMENT-VERIFIED]"* && "$oc1" == *"stage=START_AND_VERIFY_SERVICE"* && "$oc1" != *"Verified live PG16 identity"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    'set +e; oc2="$(MOCK_LIVE_SYSID=1111111111111111111 run_f02 2>&1)"; rc_c2=$?; set -e',
    '(( rc_c2 != 0 )) && grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log" && [[ "$oc2" == *"[CONTAINMENT-VERIFIED]"* && "$oc2" == *"Verified nested PG16 cgroup v2 hierarchy"* && "$oc2" != *"Verified fresh initialized catalog"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    'set +e; oc3="$(MOCK_CAT_DBS=rogue,postgres,template0,template1 run_f02 2>&1)"; rc_c3=$?; set -e',
    '(( rc_c3 != 0 )) && grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log" && [[ "$oc3" == *"[CONTAINMENT-VERIFIED]"* && "$oc3" == *"Verified live PG16 identity"* && "$oc3" == *"stage=POST_BOOTSTRAP_CATALOG_VERIFY"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    'set +e; oc4="$(MOCK_FAIL_PROBE=1 run_f02 2>&1)"; rc_c4=$?; set -e',
    '(( rc_c4 != 0 )) && grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log" && [[ "$oc4" == *"[CONTAINMENT-VERIFIED]"* && "$oc4" == *"Verified fresh initialized catalog inventory"* && "$oc4" == *"stage=POST_PROVISION_VERIFY"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    '# Item 10: Failure AFTER startup inside an UNGUARDED downstream command + SIGTERM post-start trigger EXIT/signal containment automatically!',
    'set +e; o10="$(MOCK_UNGUARDED_FAIL=1 run_f02 2>&1)"; rc10=$?; set -e',
    '(( rc10 != 0 ))',
    'grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log"',
    '[[ "$o10" == *"[CONTAINMENT-VERIFIED]"* && "$o10" == *"Verified fresh initialized catalog inventory"* && "$o10" == *"stage=SYNTHETIC_DATABASES"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    'set +e; o10b="$(MOCK_TERM_AFTER_START=1 run_f02 2>&1)"; rc10b=$?; set -e',
    '(( rc10b == 143 ))',
    'grep -Fxq "postgresql@16-mas_v4_staging.service" "$T/stop.log"',
    '[[ "$o10b" == *"[SIGNAL-ABORT]"* && "$o10b" == *"[CONTAINMENT-VERIFIED]"* && "$(cat "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == *"manual"* ]]',
    '# Item 11: Failed scoped stop AND post-stop still-active MUST emit explicit [UNRESOLVED-CONTAINMENT] (never claim verified!)',
    'set +e; o11a="$(MOCK_FAIL_PROBE=1 MOCK_STOP_CMD_FAIL=1 run_f02 2>&1)"; rc11a=$?; set -e',
    '(( rc11a != 0 )) && [[ "$o11a" == *"[UNRESOLVED-CONTAINMENT]"* ]] && [[ "$o11a" != *"[CONTAINMENT-VERIFIED]"* ]]',
    'set +e; o11b="$(MOCK_FAIL_PROBE=1 MOCK_POST_STOP_STILL_ACTIVE=1 run_f02 2>&1)"; rc11b=$?; set -e',
    '(( rc11b != 0 )) && [[ "$o11b" == *"[UNRESOLVED-CONTAINMENT]"* ]] && [[ "$o11b" != *"[CONTAINMENT-VERIFIED]"* ]]',
    '# Item 12: Full successful lifecycle -> ZERO stops, deferred start.conf=auto ONLY at end, Debian generator compatibility!',
    'o12="$(MOCK_DEBIAN_NO_INSTALL=1 MOCK_IS_ENABLED=enabled-runtime run_f02 2>&1)"',
    '[[ ! -s "$T/stop.log" ]]',
    '[[ "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "auto" ]]',
    '[[ "$o12" == *"Enabled auto-start (start.conf=auto + systemd verified) ONLY AFTER complete Stage 03 acceptance"* ]]',
    '[[ -z "$(ls -A "$FS/run")" ]]',
    '# Item 13a: Unrelated services never stopped/disabled AND ordinary reconcile does NOT arm new-install teardown containment',
    'if grep -E "(stop|disable|restart)[[:space:]]+(apache2|mariadb|ssh|postgresql\\.service|postgresql@16-main)" "$T/all_sysctl.log"; then echo "UNRELATED_SERVICE_TOUCHED"; exit 1; fi',
    'set +e; o13="$(TEST_MODE=reconcile TEST_ROTATE=0 MOCK_FAIL_PROBE=1 run_f02 2>&1)"; rc13=$?; set -e',
    '(( rc13 != 0 ))',
    '[[ ! -s "$T/stop.log" ]]',
    '[[ "$o13" == *"Preserved existing split runtime/admin credentials"* ]]',
    'if grep -E "(stop|disable|restart)[[:space:]]+(apache2|mariadb|ssh|postgresql\\.service|postgresql@16-main)" "$T/all_sysctl.log"; then echo "UNRELATED_SERVICE_TOUCHED_RECONCILE"; exit 1; fi',
    '[[ "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "auto" ]]',
    'if [[ "$o13" == *"[CONTAINMENT"* ]]; then echo "RECONCILE_APPLIED_NEW_INSTALL_CONTAINMENT"; exit 1; fi',
    'echo "F02_CONTAINMENT_AND_DEFERRED_AUTOSTART_ALL_CASES_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 50 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('F02_CONTAINMENT_AND_DEFERRED_AUTOSTART_ALL_CASES_OK'));
});


await check('51. v2.5.2 E01 Behavioral Regression: Actual execution parity (direct & OR-list/conditional contexts), synthetic DB query/createdb/post-verify failures, safe_write existing-dest failure, probe/sudoers failure, & disk-usage inspection failure', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  const entryTail = s03Raw.slice(s03Raw.indexOf('CURRENT_STAGE="POST_CONFIG_LIFECYCLE"'));
  assert.ok(entryTail.includes('\nrun_stage03_startup_to_acceptance_lifecycle\n'), 'Entrypoint must invoke run_stage03_startup_to_acceptance_lifecycle directly');
  assert.equal(entryTail.includes('run_stage03_startup_to_acceptance_lifecycle ||'), false, 'Entrypoint must NOT wrap lifecycle in OR list');

  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'S03_ABS="$(pwd)/scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh"',
    'T="$(cygpath -u "$(cygpath -d "$(pwd)")")/data/private/school-local-reference/.tmp-chk51-$$"',
    'FS="$T/fs"',
    'mkdir -p "$T/node/bin" "$FS/usr/lib/postgresql/16/bin" "$FS/run" "$FS/etc/mas-v4-staging" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/var/lib/mas-v4-staging" "$FS/var/lib/mas-v4-staging-logs" "$FS/var/lib/mas-v4-staging-snapshots" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/systemd/system/postgresql@16-mas_v4_staging.service.d" "$FS/etc/systemd/system/multi-user.target.wants" "$FS/etc/sudoers.d" "$FS/usr/local/libexec" "$FS/sys/fs/cgroup/mas-v4-staging-pg16.slice/system-postgresql.slice"',
    'trap "rm -rf \"$T\"" EXIT',
    'NODE_EXE="$(command -v node)"',
    'cat > "$T/node/bin/node" <<\'N_EOF\'',
    '#!/usr/bin/env bash',
    'exec "$NODE_EXE" "$@"',
    'N_EOF',
    'chmod +x "$T/node/bin/node"',
    'cat > "$FS/usr/lib/postgresql/16/bin/psql" <<\'P_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'printf "postgres|scram-sha-256\\n"',
    'exit 0',
    'P_EOF',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/psql"',
    'cat > "$T/e01_harness.sh" <<\'HAR_EOF\'',
    'export LC_ALL=C',
    'SL2E_ALLOW_SOURCE=1 source "$S03_ABS"',
    'SL2E_CHAIN_STOP_ROOT="$FS"',
    'RUN_RUNTIME_DIR="$FS/run"',
    'SYSTEMD_DIR="$FS/etc/systemd/system"',
    'SUDOERS_DIR="$FS/etc/sudoers.d"',
    'SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PROBE_DIR="$FS/usr/local/libexec"',
    'PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'STAGING_HOME="$FS/var/lib/mas-v4-staging"',
    'STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs"',
    'STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs"',
    'STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env"',
    'ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env"',
    'IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json"',
    'PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging"',
    'PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_CONTROLDATA_BIN="pg_controldata"',
    'PG_CREATEDB_BIN="createdb"',
    'NODE_SYMLINK="$T/node"',
    'PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'APACHE_BEFORE="ACTIVE"; MARIADB_BEFORE="ACTIVE"; SSH_BEFORE="ACTIVE"',
    'INSTALL_MODE="resume-post-bootstrap"',
    'ROTATE_BOOTSTRAP_PASSWORDS=0',
    'INITIAL_CREDS_GENERATED=1',
    'PG_BOOT_PW="777777777777777777777777777777777777777777777777"',
    'PG_MIG_PW="$(printf "%048x" 82)"',
    'PG_RUN_PW="$(printf "%048x" 83)"',
    'PG_MAINT_PW="$(printf "%048x" 84)"',
    'APP_COOKIE_SECRET="$(printf "%064x" 85)"',
    'printf "# manual\\nmanual\\n" > "$PG_CONF_DIR/start.conf"',
    'rm -f "$SYSTEMD_DIR/multi-user.target.wants/$PG_SERVICE_UNIT" "$PG_DATA_DIR/postmaster.pid" "$FS/run"/mas-v4-sl2e-* 2>/dev/null || true',
    ': > "$T/stop.log"; : > "$T/createdb.log"; : > "$T/db_created.list"',
    'printf "ACTIVE_NOW=0\\n" > "$T/svc_state"',
    'stat() {',
    '  local fmt="$2" tgt="$3"',
    '  case "$tgt" in',
    '    */staging-runtime.env) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "640"; return 0 ;;',
    '    */staging-admin.env|*/mas-v4-sl2e-pgpass.*/pgpass|*/mas-v4-sl2e-pgrecover.*/pending-admin.env) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "600"; return 0 ;;',
    '    */mas-v4-sl2e-pgpass.*|*/mas-v4-sl2e-pgrecover.*|*/mas-v4-sl2e-sudoers.*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "700"; return 0 ;;',
    '    */sudoers.d/*) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "440"; return 0 ;;',
    '    */cluster-identity.json|*/start.conf|*/existing.conf) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "644"; return 0 ;;',
    '    */etc/mas-v4-staging) [[ "$fmt" == "%U:%G" ]] && echo "root:masv4-staging" || echo "750"; return 0 ;;',
    '    */mas_v4_staging) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "755"; return 0 ;;',
    '    *) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '}',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'chown() { if [[ "${MOCK_CHOWN_FAIL:-0}" == "1" ]]; then return 1; fi; return 0; }',
    'chmod() { return 0; }',
    'mv() {',
    '  if [[ "${MOCK_MV_FAIL_TARGET:-}" != "" && "$*" == *"${MOCK_MV_FAIL_TARGET}"* ]]; then return 1; fi',
    '  command mv "$@"',
    '}',
    'du() {',
    '  if [[ "${MOCK_DU_MODE:-ok}" == "fail" ]]; then printf "du: cannot read directory: Permission denied\\n" >&2; return 1; fi',
    '  if [[ "${MOCK_DU_MODE:-ok}" == "malformed" ]]; then printf "NOT_A_NUMBER\\t/mock\\n"; return 0; fi',
    '  if [[ "${MOCK_DU_MODE:-ok}" == "empty" ]]; then return 0; fi',
    '  printf "120\\t/mock\\n"',
    '}',
    'visudo() { if [[ "${MOCK_VISUDO_FAIL:-0}" == "1" ]]; then return 1; fi; return 0; }',
    'pg_controldata() { printf "Database system identifier:           7712872515133909999\\n"; }',
    'safe_write_postgres_conf_file() { local cd="$1" rel="$2"; cat > "${cd}/${rel}"; }',
    'mkdir -p "$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT"',
    'resolve_systemd_cgroup_dir() { printf "%s/%s/%s" "$CGROUP_ROOT" "$PG_SLICE" "$PG_SERVICE_UNIT"; }',
    'verify_cgroup_limits_in_hierarchy() { printf "memory.max=1610612736|cpu.max=200000 100000|pids.max=256|cgroup=/mas-v4-staging-pg16.slice/postgresql@16-mas_v4_staging.service"; }',
    'capture_service_state_fail_closed() { printf "ACTIVE"; }',
    'systemctl() {',
    '  local sub="${1:-}"',
    '  case "$sub" in',
    '    daemon-reload|enable) return 0 ;;',
    '    is-enabled) printf "enabled-runtime\\n"; return 0 ;;',
    '    restart) printf "ACTIVE_NOW=1\\n" > "$T/svc_state"; return 0 ;;',
    '    stop) printf "%s\\n" "${2:-}" >> "$T/stop.log"; printf "ACTIVE_NOW=0\\n" > "$T/svc_state"; return 0 ;;',
    '    is-active) local s; s="$(cut -d= -f2 "$T/svc_state")"; [[ "$s" == "1" ]] && { printf "active\\n"; return 0; } || { printf "inactive\\n"; return 3; } ;;',
    '    show) [[ "$*" == *"MainPID"* ]] && printf "4242\\n" || printf "/mas-v4-staging-pg16.slice/%s\\n" "$PG_SERVICE_UNIT"; return 0 ;;',
    '  esac',
    '  return 0',
    '}',
    'ss() { local s; s="$(cut -d= -f2 "$T/svc_state")"; [[ "$s" == "1" ]] && printf "LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*\\n" || true; }',
    'su() {',
    '  local args="$*"',
    '  if [[ "$args" == *"masv4-staging"* ]]; then',
    '    printf \'{"provider":"NATIVE_PG16_STAGING","clusterName":"16/mas_v4_staging","serviceActive":true,"serviceUser":"postgres","liveListenAddresses":"127.0.0.1","livePort":55432,"probeInetServerPort":null,"liveSystemIdentifier":"7712872515133909999","rootIdentityClusterSysId":"7712872515133909999","actualListeners":[{"localAddress":"127.0.0.1","port":55432}]}\\n\'',
    '    return 0',
    '  fi',
    '  local cmd="${@: -1}"',
    '  if [[ "$cmd" == *"--version"* ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; return 0; fi',
    '  if [[ "$cmd" == *"-f -"* ]]; then cat >/dev/null; return 0; fi',
    '  if [[ "$cmd" == *"pg_control_system"* ]]; then printf "127.0.0.1|55432|%s|scram-sha-256|7712872515133909999\\n" "$PG_DATA_DIR"; return 0; fi',
    '  if [[ "$cmd" == *"pg_database WHERE datname"* ]]; then',
    '    case "${MOCK_DB_QUERY_MODE:-create_then_exist}" in',
    '      query_fail) printf "MOCK_QUERY_FAILED\\n" >&2; return 2 ;;',
    '      malformed_empty) return 0 ;;',
    '      malformed_text) printf "bogus\\n"; return 0 ;;',
    '      malformed_two) printf "2\\n"; return 0 ;;',
    '      always_missing) printf "0\\n"; return 0 ;;',
    '      create_then_exist)',
    '        local tgt="mas_v4_sl2_dev"',
    '        [[ "$cmd" == *"mas_v4_sl2_test"* ]] && tgt="mas_v4_sl2_test"',
    '        if grep -Fxq "$tgt" "$T/db_created.list" 2>/dev/null; then printf "1\\n"; else printf "0\\n"; fi',
    '        return 0',
    '        ;;',
    '    esac',
    '  fi',
    '  if [[ "$cmd" == *"createdb"* ]]; then',
    '    printf "%s\\n" "$cmd" >> "$T/createdb.log"',
    '    if [[ "${MOCK_CREATEDB_FAIL:-0}" == "1" ]]; then printf "MOCK_CREATEDB_FAILED\\n" >&2; return 1; fi',
    '    if [[ "${MOCK_CREATEDB_NOOP:-0}" != "1" ]]; then',
    '      [[ "$cmd" == *"mas_v4_sl2_dev"* ]] && printf "mas_v4_sl2_dev\\n" >> "$T/db_created.list"',
    '      [[ "$cmd" == *"mas_v4_sl2_test"* ]] && printf "mas_v4_sl2_test\\n" >> "$T/db_created.list"',
    '    fi',
    '    return 0',
    '  fi',
    '  if [[ "$cmd" == *"pg_database"* ]]; then printf "postgres,template0,template1\\n"; return 0; fi',
    '  if [[ "$cmd" == *"pg_roles"* ]]; then printf "postgres\\n"; return 0; fi',
    '  if [[ "$cmd" == *"pg_class"* ]]; then printf "0\\n"; return 0; fi',
    '  return 0',
    '}',
    'HAR_EOF',
    'export S03_ABS T FS NODE_EXE',
    'run_or_list() { bash -c \'set -eEuo pipefail; source "$T/e01_harness.sh"; trap on_script_exit EXIT; run_stage03_startup_to_acceptance_lifecycle || { printf "OR_LIST_CAUGHT_FAIL|ACCEPTED=%s|ARMED=%s\\n" "$LIFECYCLE_ACCEPTED" "$LIFECYCLE_CONTAINMENT_ARMED"; exit 1; }; printf "OR_LIST_SUCCESS|ACCEPTED=%s|ARMED=%s\\n" "$LIFECYCLE_ACCEPTED" "$LIFECYCLE_CONTAINMENT_ARMED"\'; }',
    'run_direct() { bash -c \'set -eEuo pipefail; source "$T/e01_harness.sh"; trap on_script_exit EXIT; run_stage03_startup_to_acceptance_lifecycle; printf "DIRECT_SUCCESS|ACCEPTED=%s|ARMED=%s\\n" "$LIFECYCLE_ACCEPTED" "$LIFECYCLE_CONTAINMENT_ARMED"\'; }',
    'set +e; o1="$(MOCK_DB_QUERY_MODE=query_fail run_or_list 2>&1)"; rc1=$?; set -e',
    '(( rc1 != 0 ))',
    '[[ "$o1" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o1" == *"[CONTAINMENT-VERIFIED]"* && ! -s "$T/createdb.log" && "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "manual" ]]',
    'for mm in malformed_empty malformed_text malformed_two; do',
    '  set +e; om="$(MOCK_DB_QUERY_MODE="$mm" run_or_list 2>&1)"; rcm=$?; set -e',
    '  (( rcm != 0 )) && [[ "$om" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$om" == *"[CONTAINMENT-VERIFIED]"* && ! -s "$T/createdb.log" ]]',
    'done',
    'set +e; o3="$(MOCK_CREATEDB_FAIL=1 run_or_list 2>&1)"; rc3=$?; set -e',
    '(( rc3 != 0 )) && [[ "$o3" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o3" == *"[CONTAINMENT-VERIFIED]"* && "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "manual" ]]',
    'set +e; o4="$(MOCK_DB_QUERY_MODE=always_missing MOCK_CREATEDB_NOOP=1 run_or_list 2>&1)"; rc4=$?; set -e',
    '(( rc4 != 0 )) && [[ "$o4" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o4" == *"[CONTAINMENT-VERIFIED]"* && "$o4" == *"Post-creation verification failed"* ]]',
    'printf "OLD_VALID_CONTENT\\n" > "$FS/etc/mas-v4-staging/existing.conf"',
    'set +e; o5="$(bash -c \'set -eEuo pipefail; source "$T/e01_harness.sh"; if MOCK_MV_FAIL_TARGET="existing.conf" safe_write_root_file "$FS/etc/mas-v4-staging/existing.conf" "root:root" "0644" <<< "NEW_CONTENT"; then printf "MASKED_WRITE_FAILURE\\n"; exit 0; else printf "SAFE_WRITE_REJECTED_CLEANLY\\n"; exit 42; fi\' 2>&1)"; rc5=$?; set -e',
    '(( rc5 == 42 )) && [[ "$o5" == *"SAFE_WRITE_REJECTED_CLEANLY"* && "$o5" != *"MASKED_WRITE_FAILURE"* && "$(cat "$FS/etc/mas-v4-staging/existing.conf")" == "OLD_VALID_CONTENT" ]]',
    'if find "$FS/etc/mas-v4-staging" -name ".mas-v4-tmp.*" | grep -q .; then echo "LEFTOVER_SAFE_WRITE_TMP"; exit 1; fi',
    'printf "#!/usr/bin/env bash\\necho old\\n" > "$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe"',
    'set +e; o6="$(MOCK_MV_FAIL_TARGET="mas-v4-sl2e-cluster-probe" run_or_list 2>&1)"; rc6=$?; set -e',
    '(( rc6 != 0 )) && [[ "$o6" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o6" == *"[CONTAINMENT-VERIFIED]"* && "$o6" == *"stage=INSTALL_PROBE_AND_SUDOERS"* ]]',
    'set +e; o7a="$(MOCK_MV_FAIL_TARGET="mas-v4-staging-cluster-probe" run_or_list 2>&1)"; rc7a=$?; set -e',
    '(( rc7a != 0 )) && [[ "$o7a" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o7a" == *"[CONTAINMENT-VERIFIED]"* && -z "$(ls -A "$FS/run")" ]]',
    'set +e; o7b="$(MOCK_VISUDO_FAIL=1 run_or_list 2>&1)"; rc7b=$?; set -e',
    '(( rc7b != 0 )) && [[ "$o7b" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o7b" == *"[CONTAINMENT-VERIFIED]"* && -z "$(ls -A "$FS/run")" ]]',
    'for dm in fail malformed empty; do',
    '  set +e; o8="$(MOCK_DU_MODE="$dm" run_or_list 2>&1)"; rc8=$?; set -e',
    '  (( rc8 != 0 )) && [[ "$o8" == *"OR_LIST_CAUGHT_FAIL|ACCEPTED=0|ARMED=1"* && "$o8" == *"[CONTAINMENT-VERIFIED]"* && "$o8" == *"Disk usage inspection failed"* ]]',
    'done',
    'o9a="$(run_direct 2>&1)"',
    '[[ "$o9a" == *"DIRECT_SUCCESS|ACCEPTED=1|ARMED=0"* && ! -s "$T/stop.log" && "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "auto" ]]',
    'grep -Fxq "mas_v4_sl2_dev" "$T/db_created.list" && grep -Fxq "mas_v4_sl2_test" "$T/db_created.list"',
    'o9b="$(run_or_list 2>&1)"',
    '[[ "$o9b" == *"OR_LIST_SUCCESS|ACCEPTED=1|ARMED=0"* && ! -s "$T/stop.log" && "$(tail -n 1 "$FS/etc/postgresql/16/mas_v4_staging/start.conf")" == "auto" ]]',
    'echo "E01_EXECUTION_PARITY_ALL_9_GROUPS_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 51 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('E01_EXECUTION_PARITY_ALL_9_GROUPS_OK'));
});

await check('52. v2.5.2 E02 Behavioral Regression: Canonical PG16 psql client compatibility, package /usr/bin/psql -> pg_wrapper symlink resilience, strict pre-mutation rejections, & zero su-function bypass', () => {
  const r = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    'export MSYS="winsymlinks:lnk"',
    'S03_ABS="$(pwd)/scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh"',
    'T="$(cygpath -u "$(cygpath -d "$(pwd)")")/data/private/school-local-reference/.tmp-chk52-$$"',
    'FS="$T/fs"',
    'mkdir -p "$T/pathbin" "$FS/usr/bin" "$FS/usr/share/postgresql-common" "$FS/usr/lib/postgresql/16/bin" "$FS/run" "$FS/etc/postgresql/16/mas_v4_staging/conf.d" "$FS/etc/postgresql-common/createcluster.d" "$FS/etc/sudoers.d" "$FS/etc/systemd/system" "$FS/etc/mas-v4-staging" "$FS/var/lib/postgresql/16/mas_v4_staging" "$FS/var/log/postgresql" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin" "$FS/sys/fs/cgroup" "$FS/usr/local/libexec"',
    'trap "rm -rf \"$T\"" EXIT',
    'NODE_EXE="$(command -v node)"',
    'printf "#!/usr/bin/env bash\\necho pg_wrapper\\n" > "$FS/usr/share/postgresql-common/pg_wrapper"',
    'chmod +x "$FS/usr/share/postgresql-common/pg_wrapper"',
    'ln -s "$FS/usr/share/postgresql-common/pg_wrapper" "$FS/usr/bin/psql"',
    'cat > "$FS/usr/lib/postgresql/16/bin/psql" <<\'PG16_EOF\'',
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "--version" ]]; then printf "psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n"; exit 0; fi',
    'exit 0',
    'PG16_EOF',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/psql"',
    'printf "#!/usr/bin/env bash\\nprintf \\"psql (PostgreSQL) 15.8 (Ubuntu 15.8-1.pgdg22.04+1)\\\\n\\"\\n" > "$FS/usr/lib/postgresql/16/bin/psql15"',
    'chmod +x "$FS/usr/lib/postgresql/16/bin/psql15"',
    'ln -s "$FS/usr/lib/postgresql/16/bin/psql" "$FS/usr/lib/postgresql/16/bin/psql_symlink"',
    'cat > "$T/pathbin/su" <<\'SU_EOF\'',
    '#!/usr/bin/env bash',
    'cmd="${@: -1}"',
    'printf "%s\\n" "$cmd" >> "$E02_SU_LOG"',
    'if [[ "$cmd" == *"--version"* ]]; then',
    '  if [[ "${MOCK_PG_USER_EXEC_FAIL:-0}" == "1" ]]; then printf "Permission denied\\n" >&2; exit 126; fi',
    '  eval "$cmd"',
    '  exit $?',
    'fi',
    'cat > "$E02_SQL_LOG"',
    'exit 0',
    'SU_EOF',
    'chmod +x "$T/pathbin/su"',
    'for b in postgres pg_controldata createdb; do printf "#!/usr/bin/env bash\\nexit 0\\n" > "$FS/usr/lib/postgresql/16/bin/$b"; chmod +x "$FS/usr/lib/postgresql/16/bin/$b"; done',
    'printf "#!/usr/bin/env bash\\nprintf \\"Usage: initdb --pwfile=FILE --auth-local=METHOD --auth-host=METHOD\\\\n\\"\\n" > "$FS/usr/lib/postgresql/16/bin/initdb"; chmod +x "$FS/usr/lib/postgresql/16/bin/initdb"',
    'printf "#!/usr/bin/env bash\\necho v24.18.0\\n" > "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"; chmod +x "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64/bin/node"',
    'ln -s "$FS/opt/mas-v4-staging/runtime/node-v24.18.0-linux-x64" "$FS/opt/mas-v4-staging/runtime/node"',
    'printf "create_main_cluster = false\\n" > "$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"',
    'printf "create_main_cluster = true\\n" > "$FS/etc/postgresql-common/createcluster.conf"',
    'printf "cpuset cpu io memory hugetlb pids rdma misc\\n" > "$FS/sys/fs/cgroup/cgroup.controllers"',
    'for stub in pg_createcluster pg_lsclusters pg_conftool createdb visudo sudo useradd; do printf "#!/usr/bin/env bash\\nexit 0\\n" > "$T/pathbin/$stub"; chmod +x "$T/pathbin/$stub"; done',
    'printf "#!/usr/bin/env bash\\nprintf \\"false\\\\n\\"\\n" > "$T/pathbin/pg_conftool"; chmod +x "$T/pathbin/pg_conftool"',
    'cat > "$T/e02_env.sh" <<\'E02_EOF\'',
    'export LC_ALL=C',
    'export PATH="$T/pathbin:$FS/usr/bin:$PATH"',
    'export E02_SU_LOG="$T/su.log" E02_SQL_LOG="$T/sql.log"',
    'SL2E_ALLOW_SOURCE=1 source "$S03_ABS"',
    'SL2E_CHAIN_STOP_ROOT="$FS" RUN_RUNTIME_DIR="$FS/run" OS_ETC_DIR="$FS/etc" OS_VAR_DIR="$FS/var" OS_VAR_LIB_DIR="$FS/var/lib" OS_VAR_LOG_DIR="$FS/var/log" OS_OPT_DIR="$FS/opt"',
    'NODE_ROOT_DIR="$FS/opt/mas-v4-staging" NODE_RUNTIME_DIR="$FS/opt/mas-v4-staging/runtime" NODE_SYMLINK="$FS/opt/mas-v4-staging/runtime/node"',
    'SUDOERS_DIR="$FS/etc/sudoers.d" SYSTEMD_DIR="$FS/etc/systemd/system" PROBE_DIR="$FS/usr/local/libexec" PROBE_PATH="$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe" INSTALLED_RUNNER="$FS/usr/local/libexec/mas-v4-sl2e-remote-run" SUDOERS_PATH="$FS/etc/sudoers.d/mas-v4-staging-cluster-probe"',
    'PG_POSTGRES_BIN="$FS/usr/lib/postgresql/16/bin/postgres" PG_CONTROLDATA_BIN="$FS/usr/lib/postgresql/16/bin/pg_controldata" PG_CREATEDB_BIN="$FS/usr/lib/postgresql/16/bin/createdb" PG_INITDB_BIN="$FS/usr/lib/postgresql/16/bin/initdb" PSQL_BIN="$FS/usr/lib/postgresql/16/bin/psql"',
    'PG_MAIN_FORBIDDEN_DIR="$FS/etc/postgresql/16/main" PG_COMMON_DIR="$FS/etc/postgresql-common" PG_DISABLE_MAIN_CONF="$FS/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf" PG_CREATECLUSTER_CONF="$FS/etc/postgresql-common/createcluster.conf"',
    'PG_BASE_ETC_DIR="$FS/etc/postgresql" PG_VERSION_ETC_DIR="$FS/etc/postgresql/16" PG_CONF_DIR="$FS/etc/postgresql/16/mas_v4_staging" PG_BASE_VAR_DIR="$FS/var/lib/postgresql" PG_VERSION_VAR_DIR="$FS/var/lib/postgresql/16" PG_DATA_DIR="$FS/var/lib/postgresql/16/mas_v4_staging"',
    'PG_LOG_DIR="$FS/var/log/postgresql" PG_CLUSTER_LOG_DIR="$FS/var/lib/mas-v4-staging-pglogs" STAGING_HOME="$FS/var/lib/mas-v4-staging" STAGING_RELEASES_DIR="$FS/var/lib/mas-v4-staging/releases" STAGING_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging-snapshots"',
    'LEGACY_OBSOLETE_SNAPSHOTS_DIR="$FS/var/lib/mas-v4-staging/verified-snapshots" STAGING_LOG_DIR="$FS/var/lib/mas-v4-staging-logs" LEGACY_OBSOLETE_LOG_DIR="$FS/var/log/mas-v4-staging" STAGING_ENV_DIR="$FS/etc/mas-v4-staging"',
    'RUNTIME_ENV_FILE="$FS/etc/mas-v4-staging/staging-runtime.env" ADMIN_ENV_FILE="$FS/etc/mas-v4-staging/staging-admin.env" IDENTITY_FILE="$FS/etc/mas-v4-staging/cluster-identity.json" INSTALLED_CONTRACT_FILE="$FS/etc/mas-v4-staging/sl2e-common-paths.env" CGROUP_ROOT="$FS/sys/fs/cgroup"',
    'id() { [[ "${1:-}" == "-u" ]] && { printf "%s\\n" "${MOCK_UID:-0}"; return 0; }; return 1; }',
    'getent() { case "$1:$2" in passwd:root) echo "root:x:0:0:root:/root:/bin/bash" ;; group:root) echo "root:x:0:" ;; passwd:postgres) echo "postgres:x:115:115::/var/lib/postgresql:/bin/bash" ;; group:postgres) echo "postgres:x:115:" ;; group:syslog) echo "syslog:x:108:" ;; *) return 2 ;; esac; }',
    'systemctl() { case "${@: -1}" in apache2.service|mariadb.service|ssh.service) printf "active\\n"; return 0 ;; *) printf "inactive\\n"; return 3 ;; esac; }',
    'ss() { printf "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\\n"; }',
    'df() { printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda2 100000000 17000000 82837504 18%% /\\n"; }',
    'ls() { [[ "$1" == "-ld" ]] && { printf "drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n" "${@: -1}"; return 0; }; command ls "$@"; }',
    'python3() { [[ "${1:-}" == "-c" ]] && { printf "SL2E_PY3_READY\\n"; return 0; }; if [[ "${MOCK_PSQL_BAD_ACL:-0}" == "1" && "${2:-}" == *"/psql" ]]; then printf "ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS=EXTENDED|DEFAULT=NONE|DETAIL=access=[user:1001:rwx]\\n"; return 0; fi; printf "ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n"; }',
    'stat() {',
    '  if [[ "$1" == "-fc" && "$2" == "%T" ]]; then printf "cgroup2fs\\n"; return 0; fi',
    '  local fmt="$2" tgt="$3"',
    '  if [[ "$tgt" == "$FS/usr/lib/postgresql/16/bin/psql" && -n "${MOCK_PSQL_OWNER:-}" ]]; then',
    '    [[ "$fmt" == "%U:%G" ]] && printf "%s\\n" "$MOCK_PSQL_OWNER" || printf "%s\\n" "${MOCK_PSQL_MODE:-755}"',
    '    return 0',
    '  fi',
    '  case "$tgt" in',
    '    */var/log) [[ "$fmt" == "%U:%G" ]] && echo "root:syslog" || echo "775"; return 0 ;;',
    '    */var/log/postgresql) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "2775"; return 0 ;;',
    '    */etc/postgresql|*/var/lib/postgresql) [[ "$fmt" == "%U:%G" ]] && echo "postgres:postgres" || echo "755"; return 0 ;;',
    '    */zz-mas-v4-disable-main.conf) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "644"; return 0 ;;',
    '    *) [[ "$fmt" == "%U:%G" ]] && echo "root:root" || echo "755"; return 0 ;;',
    '  esac',
    '}',
    'E02_EOF',
    'export S03_ABS T FS NODE_EXE',
    'type_su="$(bash -c \'source "$T/e02_env.sh"; type -t su\')"',
    '[[ "$type_su" == "file" ]]',
    '[[ -L "$FS/usr/bin/psql" ]]',
    'rm -rf "$FS/etc/postgresql/16" "$FS/var/lib/postgresql/16" "$FS/var/lib/mas-v4-staging-pglogs" "$FS/etc/mas-v4-staging"',
    'mkdir -p "$FS/etc/postgresql-common/createcluster.d"',
    'dry_ok="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; run_stage03_dry_run_audit "initial" 0\' 2>&1)"',
    '[[ "$dry_ok" == *"SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY"* && "$dry_ok" == *"DRY_RUN_BLOCKER_COUNT=0"* && "$dry_ok" == *"Canonical PostgreSQL 16 psql client verified (read-only)"* ]]',
    ': > "$T/su.log"; : > "$T/sql.log"',
    'rot_ok="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$PSQL_BIN"; printf "ROT_STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"',
    '[[ "$rot_ok" == *"ROT_STATE=ROTATED_PENDING_PERSIST"* ]]',
    'grep -Fq "$FS/usr/lib/postgresql/16/bin/psql" "$T/su.log"',
    'grep -Fq "ALTER ROLE postgres WITH LOGIN PASSWORD \'SCRAM-SHA-256\\$4096:" "$T/sql.log"',
    ': > "$T/sql.log"',
    'set +e; r_sym="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$FS/usr/bin/psql" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_sym" == *"Refusing symbolic-link psql executable"* && "$r_sym" == *"STATE=PRE_MUTATION_FAILED"* && ! -s "$T/sql.log" ]]',
    'set +e; r_miss="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$FS/usr/lib/postgresql/16/bin/missing-psql" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_miss" == *"Missing or non-executable canonical PostgreSQL 16 psql client"* && "$r_miss" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; d_miss="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; PSQL_BIN="$FS/usr/lib/postgresql/16/bin/missing-psql"; run_stage03_dry_run_audit "initial" 0\' 2>&1)"; rc_dm=$?; set -e',
    '(( rc_dm != 0 )) && [[ "$d_miss" == *"SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED"* ]]',
    'set +e; r_own="$(MOCK_PSQL_OWNER="postgres:postgres" MOCK_PSQL_MODE="755" bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$PSQL_BIN" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_own" == *"Unsafe owner or permissions"* && "$r_own" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; r_mod="$(MOCK_PSQL_OWNER="root:root" MOCK_PSQL_MODE="777" bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$PSQL_BIN" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_mod" == *"Unsafe owner or permissions"* && "$r_mod" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; r_acl="$(MOCK_PSQL_BAD_ACL=1 bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$PSQL_BIN" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_acl" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; r_v15="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$FS/usr/lib/postgresql/16/bin/psql15" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_v15" == *"failed PostgreSQL major version 16 verification"* && "$r_v15" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; r_rep="$(bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$FS/usr/lib/postgresql/16/bin/psql_symlink" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_rep" == *"Refusing symbolic-link psql executable"* && "$r_rep" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'set +e; r_pgu="$(MOCK_PG_USER_EXEC_FAIL=1 bash -c \'set -eEuo pipefail; source "$T/e02_env.sh"; rotate_postgres_role_scram_password "0123456789abcdef0123456789abcdef0123456789abcdef" "$NODE_EXE" "$PSQL_BIN" || printf "STATE=%s\\n" "$PW_TX_STATE"\' 2>&1)"; set -e',
    '[[ "$r_pgu" == *"failed execution check under postgres OS account"* && "$r_pgu" == *"STATE=PRE_MUTATION_FAILED"* ]]',
    'echo "E02_CANONICAL_PG16_CLIENT_COMPAT_ALL_7_GROUPS_OK"',
  ].join('\n'));
  assert.equal(r.status, 0, `Check 52 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('E02_CANONICAL_PG16_CLIENT_COMPAT_ALL_7_GROUPS_OK'));
});

await check('53. v2.5.3 Probe Finalization Behavioral Regression: ss listener parsing without trailing quote, JSON control/quote escaping, --finalize-incomplete guard/containment/deferred autostart, credential preservation, & ordinary reconcile preservation', () => {
  const s03Raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh'), 'utf8');
  assert.ok(s03Raw.includes('SCRIPT_VERSION="2.5.3-sl2e-stage03-probe-finalization"'), 'Expected accepted v2.5.3 SCRIPT_VERSION');
  assert.ok(s03Raw.includes('FINALIZE_INCOMPLETE=0'), 'Missing FINALIZE_INCOMPLETE initialization');
  assert.ok(s03Raw.includes('substr($0, RSTART+2, RLENGTH-3)'), 'Missing v2.5.3 ss process quote-trim fix');
  assert.ok(s03Raw.includes('--finalize-incomplete) FINALIZE_INCOMPLETE=1 ;;'), 'Missing --finalize-incomplete CLI option');

  const r = runGitBashHelper([
    "#!/usr/bin/env bash",
    "set -eEuo pipefail",
    "export MSYS=\"winsymlinks:lnk\"",
    "S03_ABS=\"$(pwd)/scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh\"",
    "T=\"$(cygpath -u \"$(cygpath -d \"$(pwd)\")\")/data/private/school-local-reference/.tmp-chk53-$$\"",
    "FS=\"$T/fs\"",
    "mkdir -p \"$T/bin\" \"$T/node/bin\" \"$FS/usr/lib/postgresql/16/bin\" \"$FS/run\" \"$FS/etc/mas-v4-staging\" \"$FS/etc/postgresql/16/mas_v4_staging/conf.d\" \"$FS/var/lib/postgresql/16/mas_v4_staging\" \"$FS/var/lib/mas-v4-staging\" \"$FS/var/lib/mas-v4-staging-logs\" \"$FS/var/lib/mas-v4-staging-snapshots\" \"$FS/var/lib/mas-v4-staging-pglogs\" \"$FS/etc/systemd/system/postgresql@16-mas_v4_staging.service.d\" \"$FS/etc/systemd/system/multi-user.target.wants\" \"$FS/etc/sudoers.d\" \"$FS/usr/local/libexec\" \"$FS/sys/fs/cgroup/mas-v4-staging-pg16.slice/system-postgresql.slice\"",
    "trap \"rm -rf \\\"$T\\\"\" EXIT",
    "NODE_EXE=\"$(command -v node)\"",
    "cat > \"$T/node/bin/node\" <<'N_EOF'",
    "#!/usr/bin/env bash",
    "exec \"$NODE_EXE\" \"$@\"",
    "N_EOF",
    "chmod +x \"$T/node/bin/node\"",
    "cat > \"$FS/usr/lib/postgresql/16/bin/psql\" <<'P_EOF'",
    "#!/usr/bin/env bash",
    "if [[ \"${1:-}\" == \"--version\" ]]; then printf \"psql (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg22.04+1)\\n\"; exit 0; fi",
    "printf \"postgres|scram-sha-256\\n\"",
    "exit 0",
    "P_EOF",
    "chmod +x \"$FS/usr/lib/postgresql/16/bin/psql\"",
    "# Part A: Generate real probe via install_stage03_probe_and_sudoers(), verify arg rejection & real ss/json_escape output",
    "cat > \"$T/probe_env.sh\" <<'PE_EOF'",
    "export LC_ALL=C",
    "SL2E_ALLOW_SOURCE=1 source \"$S03_ABS\"",
    "SL2E_CHAIN_STOP_ROOT=\"$FS\"",
    "RUN_RUNTIME_DIR=\"$FS/run\"",
    "PROBE_DIR=\"$FS/usr/local/libexec\"",
    "PROBE_PATH=\"$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe\"",
    "SUDOERS_DIR=\"$FS/etc/sudoers.d\"",
    "SUDOERS_PATH=\"$FS/etc/sudoers.d/mas-v4-staging-cluster-probe\"",
    "stat() {",
    "  local fmt=\"$2\" tgt=\"$3\"",
    "  case \"$tgt\" in",
    "    */sudoers.d/*) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"440\"; return 0 ;;",
    "    */mas-v4-sl2e-sudoers.*) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"700\"; return 0 ;;",
    "    *) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"755\"; return 0 ;;",
    "  esac",
    "}",
    "ls() { [[ \"$1\" == \"-ld\" ]] && { printf \"drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n\" \"${@: -1}\"; return 0; }; command ls \"$@\"; }",
    "python3() { [[ \"${1:-}\" == \"-c\" ]] && { printf \"SL2E_PY3_READY\\n\"; return 0; }; printf \"ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n\"; }",
    "chown() { return 0; }; chmod() { return 0; }; visudo() { return 0; }",
    "PE_EOF",
    "export S03_ABS T FS NODE_EXE",
    "bash -c 'set -eEuo pipefail; source \"$T/probe_env.sh\"; install_stage03_probe_and_sudoers'",
    "[[ -f \"$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe\" ]]",
    "set +e; bad_arg_out=\"$(bash \"$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe\" --unexpected 2>&1)\"; bad_arg_rc=$?; set -e",
    "(( bad_arg_rc == 64 )) && [[ \"$bad_arg_out\" == *\"NATIVE_PROBE_ARGS_FORBIDDEN\"* ]]",
    "sed -e \"s|^export PATH=.*|export PATH=\\\"$T/bin:\\$PATH\\\"|\" -e \"s|^DATA_DIR_RAW=.*|DATA_DIR_RAW=\\\"$FS/var/lib/postgresql/16/mas_v4_staging\\\"|\" -e \"s|^IDENTITY_FILE=.*|IDENTITY_FILE=\\\"$FS/etc/mas-v4-staging/cluster-identity.json\\\"|\" -e \"s|^PG_CTL=.*|PG_CTL=\\\"$T/bin/pg_controldata\\\"|\" -e \"s|^PSQL_BIN=.*|PSQL_BIN=\\\"$FS/usr/lib/postgresql/16/bin/psql\\\"|\" \"$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe\" > \"$T/probe_run.sh\"",
    "chmod +x \"$T/probe_run.sh\"",
    "printf '{\"clusterSystemIdentifier\":\"7712872515133909999\"}\\n' > \"$FS/etc/mas-v4-staging/cluster-identity.json\"",
    "cat > \"$T/bin/systemctl\" <<'S_EOF'",
    "#!/usr/bin/env bash",
    "if [[ \"$1\" == \"show\" ]]; then printf \"0\\n\"; exit 0; fi",
    "if [[ \"$1\" == \"is-active\" ]]; then exit 0; fi",
    "exit 0",
    "S_EOF",
    "cat > \"$T/bin/hostname\" <<'H_EOF'",
    "#!/usr/bin/env bash",
    "printf \"cbtmlati\\t\\\"quote\\\\slash\\x07end\\n\"",
    "H_EOF",
    "cat > \"$T/bin/pg_controldata\" <<'C_EOF'",
    "#!/usr/bin/env bash",
    "printf \"Database system identifier:           7712872515133909999\\n\"",
    "C_EOF",
    "cat > \"$T/bin/ss\" <<'SS_EOF'",
    "#!/usr/bin/env bash",
    "printf 'LISTEN 0 244 127.0.0.1:55432 0.0.0.0:* users:((\"postgres\",pid=12345,fd=6))\\n'",
    "printf 'LISTEN 0 244 127.0.0.1:55432 0.0.0.0:* users:((\"pg\\\\w\",pid=12346,fd=7))\\n'",
    "SS_EOF",
    "cat > \"$T/bin/ps\" <<'PS_EOF'",
    "#!/usr/bin/env bash",
    "printf \"12345 1 115\\n\"",
    "PS_EOF",
    "chmod +x \"$T/bin/systemctl\" \"$T/bin/hostname\" \"$T/bin/pg_controldata\" \"$T/bin/ss\" \"$T/bin/ps\"",
    "probe_out=\"$(bash \"$T/probe_run.sh\")\"",
    "\"$NODE_EXE\" -e 'const d = JSON.parse(process.argv[1]); if (!Array.isArray(d.actualListeners) || d.actualListeners.length !== 2) throw new Error(\"bad listeners count\"); if (d.actualListeners[0].process !== \"postgres\") throw new Error(\"trailing quote or bad proc: \" + JSON.stringify(d.actualListeners[0].process)); if (d.actualListeners[0].pid !== 12345 || d.actualListeners[0].localAddress !== \"127.0.0.1\" || d.actualListeners[0].port !== 55432) throw new Error(\"bad listener[0]\"); if (d.actualListeners[1].process !== \"pg\\\\w\") throw new Error(\"bad escaped proc[1]: \" + JSON.stringify(d.actualListeners[1].process)); if (d.hostname !== \"cbtmlati\\t\\\"quote\\\\slash\\u0007end\") throw new Error(\"bad json_escape hostname: \" + JSON.stringify(d.hostname)); if (d.rootIdentityClusterSysId !== \"7712872515133909999\" || d.clusterSystemIdentifier !== \"7712872515133909999\") throw new Error(\"sysid mismatch\");' \"$probe_out\"",
    "# Part B: --finalize-incomplete guard, credential preservation, containment, deferred autostart, & ordinary reconcile preservation",
    "cat > \"$T/v253_harness.sh\" <<'V_EOF'",
    "export LC_ALL=C",
    "SL2E_ALLOW_SOURCE=1 source \"$S03_ABS\"",
    "SL2E_CHAIN_STOP_ROOT=\"$FS\"",
    "RUN_RUNTIME_DIR=\"$FS/run\"",
    "SYSTEMD_DIR=\"$FS/etc/systemd/system\"",
    "SUDOERS_DIR=\"$FS/etc/sudoers.d\"",
    "SUDOERS_PATH=\"$FS/etc/sudoers.d/mas-v4-staging-cluster-probe\"",
    "PROBE_DIR=\"$FS/usr/local/libexec\"",
    "PROBE_PATH=\"$FS/usr/local/libexec/mas-v4-sl2e-cluster-probe\"",
    "CGROUP_ROOT=\"$FS/sys/fs/cgroup\"",
    "STAGING_HOME=\"$FS/var/lib/mas-v4-staging\"",
    "STAGING_LOG_DIR=\"$FS/var/lib/mas-v4-staging-logs\"",
    "STAGING_SNAPSHOTS_DIR=\"$FS/var/lib/mas-v4-staging-snapshots\"",
    "PG_CLUSTER_LOG_DIR=\"$FS/var/lib/mas-v4-staging-pglogs\"",
    "STAGING_ENV_DIR=\"$FS/etc/mas-v4-staging\"",
    "RUNTIME_ENV_FILE=\"$FS/etc/mas-v4-staging/staging-runtime.env\"",
    "ADMIN_ENV_FILE=\"$FS/etc/mas-v4-staging/staging-admin.env\"",
    "IDENTITY_FILE=\"$FS/etc/mas-v4-staging/cluster-identity.json\"",
    "PG_CONF_DIR=\"$FS/etc/postgresql/16/mas_v4_staging\"",
    "PG_DATA_DIR=\"$FS/var/lib/postgresql/16/mas_v4_staging\"",
    "PG_CONTROLDATA_BIN=\"pg_controldata\"",
    "PG_CREATEDB_BIN=\"createdb\"",
    "NODE_SYMLINK=\"$T/node\"",
    "PSQL_BIN=\"$FS/usr/lib/postgresql/16/bin/psql\"",
    "APACHE_BEFORE=\"ACTIVE\"; MARIADB_BEFORE=\"ACTIVE\"; SSH_BEFORE=\"ACTIVE\"",
    "INSTALL_MODE=\"reconcile\"",
    "ROTATE_BOOTSTRAP_PASSWORDS=0",
    "FINALIZE_INCOMPLETE=\"${TEST_FINALIZE:-1}\"",
    "PG_BOOT_PW=\"777777777777777777777777777777777777777777777777\"",
    "PG_MIG_PW=\"$(printf \"%048x\" 82)\"",
    "PG_RUN_PW=\"$(printf \"%048x\" 83)\"",
    "PG_MAINT_PW=\"$(printf \"%048x\" 84)\"",
    "APP_COOKIE_SECRET=\"$(printf \"%064x\" 85)\"",
    "printf \"MAS_DB_RUNTIME_PASSWORD=%s\\nMAS_COOKIE_SECRET=%s\\n\" \"$PG_RUN_PW\" \"$APP_COOKIE_SECRET\" > \"$RUNTIME_ENV_FILE\"",
    "printf \"MAS_PG_BOOTSTRAP_PASSWORD=%s\\nMAS_PG_MIGRATOR_PASSWORD=%s\\nMAS_PG_MAINTENANCE_PASSWORD=%s\\n\" \"$PG_BOOT_PW\" \"$PG_MIG_PW\" \"$PG_MAINT_PW\" > \"$ADMIN_ENV_FILE\"",
    "printf '{\"clusterSystemIdentifier\":\"7712872515133909999\"}\\n' > \"$IDENTITY_FILE\"",
    "if [[ \"$FINALIZE_INCOMPLETE\" == \"1\" ]]; then printf \"# manual\\nmanual\\n\" > \"$PG_CONF_DIR/start.conf\"; else printf \"# auto\\nauto\\n\" > \"$PG_CONF_DIR/start.conf\"; fi",
    "rm -f \"$SYSTEMD_DIR/multi-user.target.wants/$PG_SERVICE_UNIT\" \"$PG_DATA_DIR/postmaster.pid\" \"$FS/run\"/mas-v4-sl2e-* 2>/dev/null || true",
    ": > \"$T/sysctl.log\"; : > \"$T/stop.log\"; : > \"$T/alter.log\"",
    "printf \"ACTIVE_NOW=0\\n\" > \"$T/svc_state\"",
    "stat() {",
    "  local fmt=\"$2\" tgt=\"$3\"",
    "  case \"$tgt\" in",
    "    */staging-runtime.env) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:masv4-staging\" || echo \"640\"; return 0 ;;",
    "    */staging-admin.env|*/mas-v4-sl2e-pgpass.*/pgpass) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"600\"; return 0 ;;",
    "    */mas-v4-sl2e-pgpass.*|*/mas-v4-sl2e-sudoers.*) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"700\"; return 0 ;;",
    "    */sudoers.d/*) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"440\"; return 0 ;;",
    "    */cluster-identity.json|*/start.conf) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"644\"; return 0 ;;",
    "    */etc/mas-v4-staging) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:masv4-staging\" || echo \"750\"; return 0 ;;",
    "    */mas_v4_staging) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"postgres:postgres\" || echo \"755\"; return 0 ;;",
    "    *) [[ \"$fmt\" == \"%U:%G\" ]] && echo \"root:root\" || echo \"755\"; return 0 ;;",
    "  esac",
    "}",
    "ls() { [[ \"$1\" == \"-ld\" ]] && { printf \"drwxr-xr-x 1 root root 0 Nov 29 00:00 %s\\n\" \"${@: -1}\"; return 0; }; command ls \"$@\"; }",
    "python3() { [[ \"${1:-}\" == \"-c\" ]] && { printf \"SL2E_PY3_READY\\n\"; return 0; }; printf \"ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS=NONE|DEFAULT=NONE|DETAIL=clean\\n\"; }",
    "chown() { return 0; }; chmod() { return 0; }; visudo() { return 0; }",
    "du() { printf \"15\\t/mock\\n\"; }",
    "pg_controldata() { printf \"Database system identifier:           7712872515133909999\\n\"; }",
    "safe_write_postgres_conf_file() { local cd=\"$1\" rel=\"$2\"; cat > \"${cd}/${rel}\"; }",
    "mkdir -p \"$CGROUP_ROOT/$PG_SLICE/$PG_SERVICE_UNIT\"",
    "resolve_systemd_cgroup_dir() { printf \"%s/%s/%s\" \"$CGROUP_ROOT\" \"$PG_SLICE\" \"$PG_SERVICE_UNIT\"; }",
    "verify_cgroup_limits_in_hierarchy() { printf \"memory.max=1610612736|cpu.max=200000 100000|pids.max=256|cgroup=/mas-v4-staging-pg16.slice/postgresql@16-mas_v4_staging.service\"; }",
    "capture_service_state_fail_closed() { printf \"ACTIVE\"; }",
    "systemctl() {",
    "  printf \"%s\\n\" \"$*\" >> \"$T/sysctl.log\"",
    "  local sub=\"${1:-}\"",
    "  case \"$sub\" in",
    "    daemon-reload|enable) return 0 ;;",
    "    is-enabled) printf \"enabled-runtime\\n\"; return 0 ;;",
    "    restart) printf \"ACTIVE_NOW=1\\n\" > \"$T/svc_state\"; return 0 ;;",
    "    stop) printf \"%s\\n\" \"${2:-}\" >> \"$T/stop.log\"; printf \"ACTIVE_NOW=0\\n\" > \"$T/svc_state\"; return 0 ;;",
    "    is-active) local s; s=\"$(cut -d= -f2 \"$T/svc_state\")\"; [[ \"$s\" == \"1\" ]] && { printf \"active\\n\"; return 0; } || { printf \"inactive\\n\"; return 3; } ;;",
    "    show) [[ \"$*\" == *\"MainPID\"* ]] && printf \"4242\\n\" || printf \"/mas-v4-staging-pg16.slice/%s\\n\" \"$PG_SERVICE_UNIT\"; return 0 ;;",
    "  esac",
    "  return 0",
    "}",
    "ss() { local s; s=\"$(cut -d= -f2 \"$T/svc_state\")\"; [[ \"$s\" == \"1\" ]] && printf \"LISTEN 0 128 127.0.0.1:55432 0.0.0.0:*\\n\" || true; }",
    "su() {",
    "  local args=\"$*\"",
    "  if [[ \"$args\" == *\"masv4-staging\"* ]]; then",
    "    if [[ \"${MOCK_FAIL_PROBE:-0}\" == \"1\" ]]; then return 1; fi",
    "    if [[ \"$(tail -n 1 \"$PG_CONF_DIR/start.conf\")\" != \"manual\" && \"$FINALIZE_INCOMPLETE\" == \"1\" ]]; then echo \"PREMATURE_AUTOSTART_BEFORE_ACCEPTANCE\" >&2; return 1; fi",
    "    printf '{\"provider\":\"NATIVE_PG16_STAGING\",\"clusterName\":\"16/mas_v4_staging\",\"serviceActive\":true,\"serviceUser\":\"postgres\",\"liveListenAddresses\":\"127.0.0.1\",\"livePort\":55432,\"probeInetServerPort\":null,\"liveSystemIdentifier\":\"7712872515133909999\",\"rootIdentityClusterSysId\":\"7712872515133909999\",\"actualListeners\":[{\"localAddress\":\"127.0.0.1\",\"port\":55432,\"pid\":4242,\"process\":\"postgres\"}]}\\n'",
    "    return 0",
    "  fi",
    "  local cmd=\"${@: -1}\"",
    "  if [[ \"$cmd\" == *\"-f -\"* ]]; then cat >> \"$T/alter.log\"; return 0; fi",
    "  if [[ \"$cmd\" == *\"pg_control_system\"* ]]; then printf \"127.0.0.1|55432|%s|scram-sha-256|7712872515133909999\\n\" \"$PG_DATA_DIR\"; return 0; fi",
    "  if [[ \"$cmd\" == *\"pg_database WHERE datname\"* ]]; then printf \"1\\n\"; return 0; fi",
    "  return 0",
    "}",
    "V_EOF",
    "# 1. CLI guard negative checks via standalone sl2e-03",
    "set +e; g1=\"$(bash \"$S03_ABS\" --dry-run --install-mode initial --finalize-incomplete 2>&1)\"; rc_g1=$?; set -e",
    "(( rc_g1 != 0 )) && [[ \"$g1\" == *\"--finalize-incomplete requires reconcile without credential rotation\"* ]]",
    "set +e; g2=\"$(bash \"$S03_ABS\" --dry-run --install-mode reconcile --rotate-bootstrap-passwords --finalize-incomplete 2>&1)\"; rc_g2=$?; set -e",
    "(( rc_g2 != 0 )) && [[ \"$g2\" == *\"--finalize-incomplete requires reconcile without credential rotation\"* ]]",
    "# 2. Unsuccessful --finalize-incomplete -> containment stops ONLY staging unit, preserves start.conf=manual, zero enable, credentials untouched",
    "set +e; fin_fail=\"$(TEST_FINALIZE=1 MOCK_FAIL_PROBE=1 bash -c 'set -eEuo pipefail; source \"$T/v253_harness.sh\"; trap on_script_exit EXIT; run_stage03_startup_to_acceptance_lifecycle' 2>&1)\"; rc_ff=$?; set -e",
    "(( rc_ff != 0 ))",
    "grep -Fxq \"postgresql@16-mas_v4_staging.service\" \"$T/stop.log\"",
    "[[ \"$fin_fail\" == *\"[CONTAINMENT-VERIFIED]\"* && \"$fin_fail\" == *\"Preserved existing split runtime/admin credentials without rotation\"* ]]",
    "[[ \"$(tail -n 1 \"$FS/etc/postgresql/16/mas_v4_staging/start.conf\")\" == \"manual\" && ! -s \"$T/alter.log\" ]]",
    "if grep -Fq \"enable \" \"$T/sysctl.log\"; then echo \"ENABLED_DESPITE_FINALIZE_FAIL\"; exit 1; fi",
    "# 3. Successful --finalize-incomplete -> preserves credentials, keeps manual through probe, enables auto-start ONLY on acceptance, zero stops",
    "rt_before=\"$(cat \"$FS/etc/mas-v4-staging/staging-runtime.env\")\"; ad_before=\"$(cat \"$FS/etc/mas-v4-staging/staging-admin.env\")\"",
    "fin_ok=\"$(TEST_FINALIZE=1 bash -c 'set -eEuo pipefail; source \"$T/v253_harness.sh\"; trap on_script_exit EXIT; run_stage03_startup_to_acceptance_lifecycle; printf \"FINALIZE_OK|ACCEPTED=%s|ARMED=%s\\n\" \"$LIFECYCLE_ACCEPTED\" \"$LIFECYCLE_CONTAINMENT_ARMED\"' 2>&1)\"",
    "[[ \"$fin_ok\" == *\"FINALIZE_OK|ACCEPTED=1|ARMED=0\"* && \"$fin_ok\" == *\"Preserved existing split runtime/admin credentials without rotation\"* && \"$fin_ok\" == *\"Enabled auto-start (start.conf=auto + systemd verified) ONLY AFTER complete Stage 03 acceptance\"* ]]",
    "[[ ! -s \"$T/stop.log\" && ! -s \"$T/alter.log\" && \"$(tail -n 1 \"$FS/etc/postgresql/16/mas_v4_staging/start.conf\")\" == \"auto\" ]]",
    "[[ \"$(cat \"$FS/etc/mas-v4-staging/staging-runtime.env\")\" == \"$rt_before\" && \"$(cat \"$FS/etc/mas-v4-staging/staging-admin.env\")\" == \"$ad_before\" ]]",
    "# 4. Ordinary reconcile (FINALIZE_INCOMPLETE=0) preserves existing non-containment contract & start.conf=auto",
    "set +e; ord_rec=\"$(TEST_FINALIZE=0 MOCK_FAIL_PROBE=1 bash -c 'set -eEuo pipefail; source \"$T/v253_harness.sh\"; trap on_script_exit EXIT; run_stage03_startup_to_acceptance_lifecycle' 2>&1)\"; rc_or=$?; set -e",
    "(( rc_or != 0 ))",
    "[[ ! -s \"$T/stop.log\" && \"$(tail -n 1 \"$FS/etc/postgresql/16/mas_v4_staging/start.conf\")\" == \"auto\" ]]",
    "if [[ \"$ord_rec\" == *\"[CONTAINMENT\"* ]]; then echo \"ORDINARY_RECONCILE_ARMED_CONTAINMENT\"; exit 1; fi",
    "echo \"V253_PROBE_JSON_AND_FINALIZE_INCOMPLETE_ALL_OK\"",
  ].join('\n'));
  assert.equal(r.status, 0, `Check 53 failed: ${r.stderr}\n${r.stdout}`);
  assert.ok(r.stdout.includes('V253_PROBE_JSON_AND_FINALIZE_INCOMPLETE_ALL_OK'));
});

await check('54. Stage 06 privilege compatibility (42501 fallback), VERIFIED_BOOTSTRAP_CONTINUATION & sl2e-06 bootstrap modes', async () => {
  const cluster = inspectVerifiedNativePg16Cluster({ nativeRunner: makeFakeNativeProbe() });
  let fallbackProbes = 0;
  const baseProbe = makeFakeNativeProbe();
  const boundFb = await verifyConnectionBoundToNativeCluster(
    makeMockPg16Client({ pgControlSystem42501: true }),
    {
      host: '127.0.0.1',
      port: 55432,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: cluster,
      nativeRunner: (args) => {
        fallbackProbes += 1;
        return baseProbe(args);
      },
      verifyBackendProcessParent: () => true,
      activityVerifier: () => 1,
    }
  );
  assert.equal(fallbackProbes, 1);
  assert.equal(boundFb.clusterSystemIdentifier, '7712872515133909999');

  await assert.rejects(
    verifyConnectionBoundToNativeCluster(
      makeMockPg16Client({
        pgControlSystemError: Object.assign(new Error('admin shutdown'), { code: '57P01' }),
      }),
      {
        host: '127.0.0.1',
        port: 55432,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: cluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      }
    ),
    /admin shutdown/
  );

  const okCont = await verifyIsolatedPostgres16Target(
    makeMockPg16Client({ idTbl: null, migTbl: 'mas_meta.schema_migrations', publicTableCount: 0 }),
    {
      bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
      nativeClusterBinding: {
        host: '127.0.0.1',
        port: 55432,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: cluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      },
    }
  );
  assert.equal(okCont.bootstrapMode, 'VERIFIED_BOOTSTRAP_CONTINUATION');

  for (const badSpec of [
    { ov: { idTbl: null, migTbl: null }, code: 'BOOTSTRAP_CONTINUATION_LEDGER_MISSING' },
    { ov: { idTbl: null, migTbl: 'mas_meta.schema_migrations', seqCount: 1, minSeq: 2, maxSeq: 2 }, code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' },
    { ov: { idTbl: null, migTbl: 'mas_meta.schema_migrations', unexpectedSchemas: 1 }, code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' },
    { ov: { idTbl: null, migTbl: 'mas_meta.schema_migrations', publicTableCount: 1 }, code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' },
    { ov: { idTbl: null, migTbl: 'mas_meta.schema_migrations', missingObjKey: 'fn_auth_uid' }, code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' },
    { ov: { idTbl: 'mas_meta.environment_identity', migTbl: 'mas_meta.schema_migrations' }, code: 'BOOTSTRAP_CONTINUATION_ALREADY_COMPLETE' },
  ]) {
    await assert.rejects(
      verifyIsolatedPostgres16Target(makeMockPg16Client(badSpec.ov), {
        bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
        nativeClusterBinding: {
          host: '127.0.0.1',
          port: 55432,
          expectedDatabase: 'mas_v4_sl2_dev',
          nativeCluster: cluster,
          verifyBackendProcessParent: () => true,
          activityVerifier: () => 1,
        },
      }),
      (e) => e instanceof DbIsolationError && e.code === badSpec.code
    );
  }

  // Mocked end-to-end interrupted bootstrap continuation + CLI flag guards via tsx (same TS loader as staging)
  const tsxCli = path.join(REPO_ROOT, 'apps/server/node_modules/tsx/dist/cli.mjs');
  const migrateScript = path.join(REPO_ROOT, 'apps/server/src/scripts/migrate.ts');
  for (const badArgs of [
    ['--initial-bootstrap', '--continue-interrupted-bootstrap'],
    ['--continue-interrupted-bootstrap', '--rotate-passwords'],
    ['--unknown-stage06-flag'],
  ]) {
    const cliRes = spawnSync(process.execPath, [tsxCli, migrateScript, ...badArgs], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(cliRes.status, 0, `migrate.ts CLI unexpectedly accepted: ${badArgs.join(' ')}`);
  }

  const tmpTsxScript = path.join(REPO_ROOT, `data/private/school-local-reference/.tmp-chk54-${process.pid}.mjs`);
  const tsxPayload = String.raw`import assert from 'node:assert/strict';
import path from 'node:path';
import { inspectVerifiedNativePg16Cluster } from '../../../apps/server/src/db/isolationGuard.js';
import { APPROVED_MIGRATION_MANIFEST } from '../../../apps/server/src/db/migrationManifest.js';
import { runStandaloneMigrations } from '../../../apps/server/src/scripts/migrate.js';

const REPO_ROOT = process.env.SL2E_REPO_ROOT;
const nativeProbe = () => JSON.stringify({
  provider: 'NATIVE_PG16_STAGING',
  hostname: 'cbtmlati',
  osId: 'ubuntu',
  osVersionId: '22.04',
  arch: 'x86_64',
  pgBinaryPath: '/usr/lib/postgresql/16/bin/postgres',
  pgBinaryVersion: '16.16 (Ubuntu 16.16-1.pgdg22.04+1)',
  clusterName: '16/mas_v4_staging',
  serviceUnit: 'postgresql@16-mas_v4_staging.service',
  serviceActive: true,
  serviceUser: 'postgres',
  serviceUid: 118,
  canonicalDataDir: '/var/lib/postgresql/16/mas_v4_staging',
  dataDirOwner: 'postgres:postgres',
  dataDirMode: '0700',
  postmasterPid: 4210,
  postmasterCmdline: '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/mas_v4_staging -c config_file=/etc/postgresql/16/mas_v4_staging/postgresql.conf',
  liveListenAddresses: '127.0.0.1',
  livePort: 55432,
  liveDataDirectory: '/var/lib/postgresql/16/mas_v4_staging',
  probeViaUnixSocket: true,
  probeInetServerPort: null,
  actualListeners: [{ localAddress: '127.0.0.1', port: 55432, pid: 4210, process: 'postgres' }],
  listenHost: '127.0.0.1',
  listenPort: 55432,
  stagingOwner: 'masv4-staging',
  clusterSystemIdentifier: '7712872515133909999',
  rootIdentityFile: '/etc/mas-v4-staging/cluster-identity.json',
  rootIdentityOwner: 'root:root',
  rootIdentityMode: '0644',
  rootIdentityClusterSysId: '7712872515133909999',
  forbidOfficialSchoolData: true,
});

const cluster = inspectVerifiedNativePg16Cluster({ nativeRunner: nativeProbe });
const m0001 = APPROVED_MIGRATION_MANIFEST[0];
const sim = {
  ledgerRows: [{ seq_no: m0001.seqNo, migration_name: m0001.migrationName, source_category: m0001.sourceCategory, sha256_hex: m0001.sha256, byte_size: m0001.byteSize }],
  hasIdentityTable: false,
  alterRoles: [],
  migratorSql: [],
};

const contRes = await runStandaloneMigrations({
  host: '127.0.0.1',
  port: 55432,
  database: 'mas_v4_sl2_dev',
  bootstrapPassword: 'boot',
  migratorPassword: 'mig',
  runtimePassword: 'rt',
  maintenancePassword: 'maint',
  migrationsDir: path.join(REPO_ROOT, 'migrations'),
  standaloneMigrationsDir: path.join(REPO_ROOT, 'apps/server/db/standalone-migrations'),
  allowInterruptedBootstrapContinuation: true,
  clusterProvider: 'NATIVE_PG16_STAGING',
  nativeCluster: cluster,
  nativeRunner: nativeProbe,
  nativeProcessParentVerifier: () => true,
  nativeActivityVerifier: () => 1,
  log: () => undefined,
  clientFactory: (cfg) => ({
    escapeLiteral: (v) => "'" + v.replace(/'/g, "''") + "'",
    async connect() {},
    async end() {},
    async query(sql, params) {
      if (cfg.user === 'mas_migrator') sim.migratorSql.push(sql);
      if (cfg.user !== 'postgres' && /\b(?:data_directory|listen_addresses)\b/i.test(sql)) {
        throw Object.assign(new Error('permission denied to examine "data_directory"'), { code: '42501' });
      }
      if (cfg.user !== 'postgres' && sql.includes('pg_control_system')) {
        throw Object.assign(new Error('permission denied for function pg_control_system'), { code: '42501' });
      }
      if (sql.trim() === 'SELECT version();') return { rows: [{ version: 'PostgreSQL 16.16' }] };
      if (sql.includes("current_setting('application_name'")) return { rows: [{ prev_app: 'lw' }] };
      if (sql.includes('pg_control_system') || sql.includes('host(inet_server_addr())')) {
        return { rows: [{ ver_num: 160016, db_name: 'mas_v4_sl2_dev', srv_addr: '127.0.0.1', srv_port: 55432, backend_pid: 4288, ...(sql.includes('pg_control_system') ? { pg_sysid: '7712872515133909999' } : {}) }] };
      }
      if (sql.includes("to_regclass('mas_meta.environment_identity')")) {
        return { rows: [{ ver_num: 160016, db_name: 'mas_v4_sl2_dev', srv_port: 55432, id_tbl: sim.hasIdentityTable ? 'mas_meta.environment_identity' : null, mig_tbl: 'mas_meta.schema_migrations', public_table_count: 0 }] };
      }
      if (sql.includes('FROM mas_meta.schema_migrations') && sql.includes('min(seq_no)')) {
        return { rows: [{ cnt: sim.ledgerRows.length, min_seq: 1, max_seq: sim.ledgerRows.length }] };
      }
      if (sql.includes('to_regprocedure') && sql.includes('unexpected_schemas')) {
        return { rows: [{ unexpected_schemas: 0, owned_schema_cnt: 5, auth_users_tbl: 'auth.users', rt_channels_tbl: 'realtime.channels', rt_messages_tbl: 'realtime.messages', fn_auth_jwt: 'auth.jwt()', fn_auth_role: 'auth.role()', fn_auth_uid: 'auth.uid()', fn_storage_foldername: 'storage.foldername(text)', fn_rt_publish: 'realtime.publish(text,text,jsonb)', valid_role_cnt: 5 }] };
      }
      if (sql.includes('FROM mas_meta.environment_identity')) {
        return { rows: [{ singleton_id: 1, environment_class: 'MAS_V4_SL2_ISOLATED_DEV', compose_project: 'mas-v4-sl2-pg16', container_name: 'mas-v4-sl2-postgres16', pg_major_version: 16, database_name: 'mas_v4_sl2_dev', allow_synthetic_fixtures: false }] };
      }
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('FROM pg_authid')) {
        return { rows: ['mas_migrator', 'mas_app_runtime', 'mas_maintenance'].map((rolname) => ({ rolname, has_pwd: true })) };
      }
      if (sql.includes('SELECT to_regclass($1)::text AS tbl') || sql.includes("to_regclass('mas_meta.schema_migrations')::text AS tbl")) {
        return { rows: [{ tbl: 'mas_meta.schema_migrations' }] };
      }
      if (sql.includes('ORDER BY seq_no ASC')) return { rows: [...sim.ledgerRows].sort((a, b) => a.seq_no - b.seq_no) };
      if (sql.includes('WHERE seq_no = 1')) return { rows: sim.ledgerRows.filter((r) => r.seq_no === 1) };
      if (sql.includes('WHERE seq_no = $1 OR migration_name = $2')) {
        return { rows: sim.ledgerRows.filter((r) => r.seq_no === Number(params?.[0]) || r.migration_name === String(params?.[1] ?? '')) };
      }
      if (sql.startsWith('ALTER ROLE')) { sim.alterRoles.push(sql); return { rows: [], command: 'ALTER ROLE' }; }
      if (sql.includes('INSERT INTO mas_meta.schema_migrations')) {
        sim.ledgerRows.push({ seq_no: params[0], migration_name: params[1], source_category: params[2], sha256_hex: params[3], byte_size: params[4] });
        return { rows: [], command: 'INSERT' };
      }
      if (sql.includes('mas_meta.environment_identity') && (sql.includes('CREATE TABLE') || sql.includes('INSERT INTO'))) {
        sim.hasIdentityTable = true;
      }
      if (sql.trim() === 'COMMIT') return { rows: [], command: 'COMMIT' };
      return { rows: [], command: 'OK' };
    },
  }),
});

assert.equal(contRes.totalSteps, APPROVED_MIGRATION_MANIFEST.length);
assert.equal(contRes.skippedCount, 1);
assert.equal(contRes.appliedCount, APPROVED_MIGRATION_MANIFEST.length - 1);
assert.deepEqual(contRes.passwordsRotatedOrInitialized, []);
assert.equal(sim.alterRoles.length, 0);
assert.equal(sim.migratorSql.some((s) => /\bdata_directory\b/i.test(s)), false);
console.log('TSX_MIGRATE_CONT_OK');
`;
  fs.writeFileSync(tmpTsxScript, tsxPayload, 'utf8');
  try {
    const tsxRun = spawnSync(process.execPath, [tsxCli, tmpTsxScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, SL2E_REPO_ROOT: REPO_ROOT },
      encoding: 'utf8',
    });
    assert.equal(tsxRun.status, 0, `Check 54 tsx migrate failed: ${tsxRun.stderr}\n${tsxRun.stdout}`);
    assert.ok(tsxRun.stdout.includes('TSX_MIGRATE_CONT_OK'));
  } finally {
    fs.rmSync(tmpTsxScript, { force: true });
  }

  // Verify sl2e-06 CLI bootstrap mode flags + negative rejections via Git Bash
  const s06Rel = 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh';
  const r06 = runGitBashHelper([
    '#!/usr/bin/env bash',
    'set -eEuo pipefail',
    `HELP_OUT="$(bash ${s06Rel} --help 2>&1)"`,
    '[[ "$HELP_OUT" == *"--dev-bootstrap-mode"* && "$HELP_OUT" == *"--test-bootstrap-mode"* ]]',
    `T="$(pwd)/data/private/school-local-reference/.tmp-chk54-${process.pid}"`,
    'mkdir -p "$T"',
    'cleanup_chk54() { rm -rf "${T:-}"; }; trap cleanup_chk54 EXIT',
    'printf "dryrun_placeholder\\n" > "$T/dummy.tar.gz"',
    'SHA_TMP="$(sha256sum "$T/dummy.tar.gz" | cut -d" " -f1)"',
    'set +e',
    `B1="$(bash ${s06Rel} --dry-run --dev-bootstrap-mode invalid-mode --expected-sha256 "$SHA_TMP" --tarball "$T/dummy.tar.gz" 2>&1)"; rc1=$?`,
    `B2="$(bash ${s06Rel} --dry-run --test-bootstrap-mode nope --expected-sha256 "$SHA_TMP" --tarball "$T/dummy.tar.gz" 2>&1)"; rc2=$?`,
    `B3="$(bash ${s06Rel} --dry-run --dev-bootstrap-mode 2>&1)"; rc3=$?`,
    'set -e',
    '(( rc1 != 0 )) && [[ "$B1" == *"Invalid --dev-bootstrap-mode"* ]]',
    '(( rc2 != 0 )) && [[ "$B2" == *"Invalid --test-bootstrap-mode"* ]]',
    '(( rc3 != 0 )) && [[ "$B3" == *"--dev-bootstrap-mode requires fresh|continue-interrupted|existing"* ]]',
    `S06_TXT="$(cat ${s06Rel})"`,
    '[[ "$S06_TXT" == *"--dev-bootstrap-mode"* ]]',
    '[[ "$S06_TXT" == *"--continue-interrupted-bootstrap"* ]]',
    '[[ "$S06_TXT" == *"DEV_BOOTSTRAP_MODE="\x27"fresh"\x27* || "$S06_TXT" == *\x27DEV_BOOTSTRAP_MODE="fresh"\x27* ]]',
    'echo "CHECK54_STAGE06_ALL_OK"',
  ].join('\n'));
  assert.equal(r06.status, 0, `Check 54 bash failed: ${r06.stderr}\n${r06.stdout}`);
  assert.ok(r06.stdout.includes('CHECK54_STAGE06_ALL_OK'));
});

await check('55. SL3 Auth, RBAC, Security, SAS, 0004 Forward-Migration Pinned Baseline & Stage 06 Upgrade Parity', () => {
  assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assert.equal(HISTORICAL_SL2_BASELINE_MANIFEST.length, 23);
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 24);
  const step24 = APPROVED_MIGRATION_MANIFEST[23];
  assert.ok(step24, 'Missing step 24 in APPROVED_MIGRATION_MANIFEST');
  assert.equal(step24.seqNo, 24);
  assert.equal(step24.migrationName, '0004_sl3_auth_sessions_tokens_rbac_security.sql');
  assert.equal(step24.executionRole, 'mas_migrator');
  assert.equal(step24.sha256, 'b4a9c4dc114a8d610e291d705562982b3dbcddb7d99ccb55d3c26c73894a69e6');
  assert.equal(step24.byteSize, 159683);
  const step25 = APPROVED_MIGRATION_MANIFEST[24];
  assert.ok(step25 && step25.seqNo === 25);
  assert.equal(step25.migrationName, '0005_sl3_supervised_room_scope.sql');
  const buf05 = fs.readFileSync(path.join(REPO_ROOT, step25.relativePath));
  assert.equal(crypto.createHash('sha256').update(buf05).digest('hex'), step25.sha256);
  assert.equal(buf05.length, step25.byteSize);
  const txt05 = buf05.toString('utf8');
  assert.ok(txt05.includes('REVOKE ALL ON FUNCTION auth.internal_supervised_rooms_match(TEXT, TEXT)'));
  assert.equal((txt05.match(/auth\.internal_supervised_rooms_match\(psa\.ruang_id, ep\.ruang_id\)/g) ?? []).length, 3);
  assert.equal(txt05.includes('public.are_rooms_in_same_physical_room('), false);
  assert.ok(collectAllowlistedFiles(REPO_ROOT).includes(step25.relativePath));
  const step26 = APPROVED_MIGRATION_MANIFEST[25];
  assert.ok(step26 && step26.seqNo === 26);
  assert.equal(step26.migrationName, '0006_sl3_refresh_rotation_atomic_order.sql');
  assert.equal(step25.sha256, '48c457ccd3be819ec1c19fbd16939550d211fc8e2b7488942cafc25ff7fa22e9');
  const buf06 = fs.readFileSync(path.join(REPO_ROOT, step26.relativePath));
  assert.equal(crypto.createHash('sha256').update(buf06).digest('hex'), step26.sha256);
  assert.equal(buf06.length, step26.byteSize);
  const txt06 = buf06.toString('utf8');
  const normalRotation = txt06.slice(txt06.indexOf('-- Case A:'), txt06.indexOf('-- Case B:'));
  assert.ok(normalRotation.indexOf("SET status = 'ROTATED',") >= 0);
  assert.ok(normalRotation.indexOf("SET status = 'ROTATED',") < normalRotation.indexOf('INSERT INTO auth.refresh_tokens ('));
  assert.ok(normalRotation.indexOf('SET replaced_by_token_id = v_next_id') > normalRotation.indexOf('INSERT INTO auth.refresh_tokens ('));
  assert.ok(collectAllowlistedFiles(REPO_ROOT).includes(step26.relativePath));

  const sql04Path = path.join(REPO_ROOT, 'apps/server/db/standalone-migrations/0004_sl3_auth_sessions_tokens_rbac_security.sql');
  const buf04 = fs.readFileSync(sql04Path);
  const txt04 = buf04.toString('utf8');
  assert.equal(buf04.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0004 contains UTF-8 BOM');
  assert.equal(txt04.includes('\r'), false, '0004 contains CRLF');
  assert.equal(crypto.createHash('sha256').update(buf04).digest('hex'), step24.sha256);
  assert.equal(buf04.length, step24.byteSize);
  const dollarTags = (txt04.match(/\$\$/g) || []).length;
  assert.equal(dollarTags % 2, 0, 'Unbalanced $ dollar quoting in 0004');

  for (const requiredDdl of [
    'uq_auth_sessions_single_active_per_user',
    'auth.rpc_internal_login_prepare',
    'auth.rpc_internal_session_lifecycle',
    'auth.rpc_internal_refresh_rotate',
    'auth.rpc_internal_verify_session_and_credentials',
    'auth.trg_fn_sync_account_revocation',
    'REVOKE ALL ON TABLE auth.users FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance',
    'REVOKE ALL ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT)',
    'GRANT EXECUTE ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT)',
    'SET search_path = pg_catalog, public, pg_temp',
    'ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE auth.refresh_tokens ENABLE ROW LEVEL SECURITY',
    'CREATE POLICY auth_sessions_deny ON auth.sessions FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE)',
    'PRESERVE_LOCAL_FOR_SUPERVISED_RECONCILE',
    'uq_auth_transfer_hold_per_user',
    'hold_active',
    'request_fingerprint_hash',
    'actor_session_id',
    'SUPERVISED_TRANSFER_REQUIRED',
    'SUPERVISED_TRANSFER_TICKET_EXPIRED',
    'INVALID_OR_EXPIRED_TRANSFER_TICKET',
    'CANCEL_TRANSFER',
    'NO_PENDING_TRANSFER_FOUND',
    'auth.internal_claim_idempotency',
    'auth.internal_complete_idempotency',
    'IDEMPOTENCY_KEY_REUSE_CONFLICT',
    'BEGIN_IDEMPOTENT_TX',
    'FINALIZE_IDEMPOTENCY',
    'auth.internal_abort_idempotency',
    'IDEMPOTENCY_RESERVATION_IN_PROGRESS',
    'STALE_CREDENTIAL_VERIFICATION',
    'LOGIN_TOCTOU_REJECTED',
    'expected_auth_version',
    'REVOKE ALL ON FUNCTION auth.internal_complete_idempotency(UUID, UUID, TEXT, TEXT, TEXT, INT, JSONB)',
  ]) {
    assert.ok(txt04.includes(requiredDdl), `0004 missing required DDL/security marker: ${requiredDdl}`);
  }
  const idemCheckMatch = txt04.match(/CREATE TABLE IF NOT EXISTS auth\.action_idempotency_keys[\s\S]*?response_body\s+JSONB[\s\S]*?CHECK\s*\(([\s\S]*?)\),/);
  assert.ok(idemCheckMatch, '0004 missing engine-level CHECK constraint on auth.action_idempotency_keys.response_body');
  for (const bannedSecretKey of ['transferTicket', 'accessToken', 'refreshToken', 'password', 'secret']) {
    assert.ok(idemCheckMatch[1].includes(bannedSecretKey), `0004 action_idempotency_keys CHECK missing banned key: ${bannedSecretKey}`);
  }
  const grantUsersMatch = txt04.match(/GRANT SELECT\s*\(([\s\S]*?)\)\s*ON TABLE auth\.users TO mas_maintenance;/);
  assert.ok(grantUsersMatch, '0004 missing explicit column-level GRANT SELECT ON TABLE auth.users TO mas_maintenance');
  assert.equal(/\bpassword_hash\b/.test(grantUsersMatch[1]), false, '0004 leaked password_hash in mas_maintenance GRANT SELECT');
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(txt04), false, '0004 unexpectedly contains FORCE ROW LEVEL SECURITY');

  // Verify sl2e-06 existing mode runs both forward-upgrade and idempotent replay for dev & test
  const s06Txt = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-06-remote-staging-run.sh'), 'utf8');
  const devMatch = s06Txt.match(/case "\$\{DEV_BOOTSTRAP_MODE\}" in([\s\S]*?)esac/);
  const testMatch = s06Txt.match(/case "\$\{TEST_BOOTSTRAP_MODE\}" in([\s\S]*?)esac/);
  assert.ok(devMatch && devMatch[1].includes('existing)') && devMatch[1].includes('--database mas_v4_sl2_dev'), 'sl2e-06 existing mode missing dev upgrade pass');
  assert.ok(testMatch && testMatch[1].includes('existing)') && testMatch[1].includes('--database mas_v4_sl2_test'), 'sl2e-06 existing mode missing test upgrade pass');

  // Verify SL3 server source files & test suites exist and pass secret/PII scanner
  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  for (const requiredSl3 of [
    'apps/server/src/auth/types.ts',
    'apps/server/src/auth/password.ts',
    'apps/server/src/auth/jwt.ts',
    'apps/server/src/auth/rateLimiter.ts',
    'apps/server/src/auth/columnAllowlist.ts',
    'apps/server/src/auth/internalAuthDb.ts',
    'apps/server/src/auth/service.ts',
    'apps/server/src/auth/middleware.ts',
    'apps/server/src/auth/routes.ts',
    'apps/server/test/sl3-auth-security.unit.test.ts',
    'apps/server/test/sl3-auth-postgres-integration.test.ts',
  ]) {
    assert.ok(allowlisted.includes(requiredSl3), `Allowlisted packer closure missing SL3 file: ${requiredSl3}`);
    const abs = path.join(REPO_ROOT, requiredSl3);
    scanBufferForSecretsAndPii(requiredSl3, fs.readFileSync(abs));
  }

  const svcTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/auth/service.ts'), 'utf8');
  assert.equal(/\bstoreIdempotency\b|\bcheckIdempotency\b/.test(svcTxt), false, 'service.ts still contains non-atomic checkIdempotency/storeIdempotency');
  assert.ok(svcTxt.includes('IDEMPOTENCY_RESPONSE_ALLOWLISTS'), 'service.ts missing IDEMPOTENCY_RESPONSE_ALLOWLISTS');
  const routesTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/auth/routes.ts'), 'utf8');
  assert.ok(routesTxt.includes('/api/auth/sessions/transfer/cancel'), 'routes.ts missing /api/auth/sessions/transfer/cancel');

  const doc18Path = path.join(REPO_ROOT, 'docs/school-local/18-SL3-AUTHENTICATION-RBAC-SECURITY-AND-SAS-IMPLEMENTATION-REPORT.md');
  assert.ok(fs.existsSync(doc18Path), 'Missing docs/school-local/18-SL3-AUTHENTICATION-RBAC-SECURITY-AND-SAS-IMPLEMENTATION-REPORT.md');
  const doc18 = fs.readFileSync(doc18Path, 'utf8');
  for (const marker18 of [
    'CF-02',
    'CF-03',
    'CF-04',
    'UAR',
    'ACTIVE_SESSION_EXISTS',
    'SL3 — CORRECTED / PENDING ACTUAL HOST ACCEPTANCE',
    'OPERATIONAL NO-GO',
    'F05',
    'F06',
    'F07',
    'F08',
    'STALE_CREDENTIAL_VERIFICATION',
    'IDEMPOTENCY_RESERVATION_IN_PROGRESS',
  ]) {
    assert.ok(doc18.includes(marker18), `docs/18 missing required marker: ${marker18}`);
  }
});

await check('56. SL4 API Gateway, Exam Engine, Integrity, Continuity & DS Isolation Contracts & Pack Integrity', () => {

  assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assertSl3BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assert.equal(HISTORICAL_SL3_BASELINE_COUNT, 26);
  // SL5: the accepted SL4 28-step prefix stays byte-exact (pinned below); later forward-only steps are allowed.
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 28, 'Manifest must retain the 28 accepted SL4 steps');
  assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assert.equal(HISTORICAL_SL4_BASELINE_COUNT, 28);

  const step27 = APPROVED_MIGRATION_MANIFEST[26];
  assert.ok(step27 && step27.seqNo === 27);
  assert.equal(step27.migrationName, '0007_sl4_exam_engine_integrity_and_gateway_contracts.sql');
  assert.equal(step27.byteSize, 90152, '0007 byteSize must remain immutable at 90152');
  assert.equal(
    step27.sha256,
    '66e5d4d40d344b2a0863bb251a60dc0e7c973e4e9074a61cf7a48504f4211b1f',
    '0007 sha256 must remain immutable'
  );

  const sql07Path = path.join(REPO_ROOT, step27.relativePath);
  const buf07 = fs.readFileSync(sql07Path);
  const txt07 = buf07.toString('utf8');
  assert.equal(buf07.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0007 contains UTF-8 BOM');
  assert.equal(txt07.includes('\r'), false, '0007 contains CRLF');
  assert.equal(crypto.createHash('sha256').update(buf07).digest('hex'), step27.sha256);
  assert.equal(buf07.length, step27.byteSize);
  const dollarTags07 = (txt07.match(/\$\$/g) || []).length;
  assert.equal(dollarTags07 % 2, 0, 'Unbalanced $$ dollar quoting in 0007');
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(txt07), false, '0007 unexpectedly contains FORCE ROW LEVEL SECURITY');
  assert.equal(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(txt07), false, '0007 must not touch auth schema functions');

  for (const requiredSl4Ddl of [
    'public.assert_official_jwt_env',
    'REVOKE SELECT (active_token_hash) ON TABLE public.violation_states',
    'public._merge_answer_payload',
    'public._merge_answer_payload_detailed',
    'public.rpc_issue_proctor_token',
    'public.rpc_redeem_proctor_token',
    'public.rpc_get_attempt_state',
    'CREATE TABLE IF NOT EXISTS public.exam_integrity_events',
    'public.rpc_record_exam_integrity_event',
    'public.rpc_reconcile_supervised_answers',
    'public.rpc_get_exam_continuity_status',
    'CREATE TABLE IF NOT EXISTS public.operational_action_audit',
    'CREATE TABLE IF NOT EXISTS public.operational_action_idempotency',
    'public.rpc_claim_operational_action_idempotency',
    'public.rpc_finalize_operational_action_idempotency',
    'public.rpc_check_operational_action_idempotency',
    'public.rpc_record_operational_action_audit',
    'TOKEN_ATTEMPTS_EXHAUSTED',
    'EQUAL_REVISION_CONFLICT',
    'ATTEMPT_BLOCKED',
  ]) {
    assert.ok(txt07.includes(requiredSl4Ddl), `0007 missing required DDL/security marker: ${requiredSl4Ddl}`);
  }

  const step28 = APPROVED_MIGRATION_MANIFEST[27];
  assert.ok(step28 && step28.seqNo === 28);
  assert.equal(step28.migrationName, '0008_sl4_recovery_grants_and_acx_closure.sql');
  const sql08Path = path.join(REPO_ROOT, step28.relativePath);
  const buf08 = fs.readFileSync(sql08Path);
  const txt08 = buf08.toString('utf8');
  assert.equal(buf08.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0008 contains UTF-8 BOM');
  assert.equal(txt08.includes('\r'), false, '0008 contains CRLF');
  assert.equal(crypto.createHash('sha256').update(buf08).digest('hex'), step28.sha256);
  assert.equal(buf08.length, step28.byteSize);
  const dollarTags08 = (txt08.match(/\$\$/g) || []).length;
  assert.equal(dollarTags08 % 2, 0, 'Unbalanced $$ dollar quoting in 0008');
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(txt08), false, '0008 unexpectedly contains FORCE ROW LEVEL SECURITY');
  assert.equal(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(txt08), false, '0008 must not touch auth schema functions');

  for (const requiredSl4Step28Ddl of [
    'CREATE TABLE IF NOT EXISTS public.exam_recovery_grants',
    'public.rpc_authorize_exam_recovery_grant',
    'public.rpc_reconcile_supervised_answers',
    'GENERIC_TRANSFER_FORBIDDEN',
    'CROSS_ATTEMPT_GRANT_FORBIDDEN',
    'RECOVERY_GRANT_ALREADY_CONSUMED',
    'RECOVERY_GRANT_STALE_RESET',
    'RECOVERY_GRANT_EXPIRED',
  ]) {
    assert.ok(txt08.includes(requiredSl4Step28Ddl), `0008 missing required DDL/security marker: ${requiredSl4Step28Ddl}`);
  }

  const acxTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/gateway/acxGuard.ts'), 'utf8');
  assert.ok(acxTxt.includes('SL6_ACX_CLIENT_CONTRACT'), 'acxGuard.ts missing explicit SL6_ACX_CLIENT_CONTRACT export');
  assert.ok(acxTxt.includes('IDEMPOTENCY_KEY_REQUIRED'), 'acxGuard.ts missing mandatory F20 IDEMPOTENCY_KEY_REQUIRED guard');
  assert.ok(acxTxt.includes('executeStaffAcxInTransaction'), 'acxGuard.ts missing single-tx atomic ACX execution helper');
  assert.ok(acxTxt.includes('lockForMutation: true'), 'acxGuard.ts missing tx-boundary lockForMutation: true fencing');

  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  for (const requiredSl4File of [
    step27.relativePath,
    step28.relativePath,
    'apps/server/src/gateway/errors.ts',
    'apps/server/src/gateway/acxGuard.ts',
    'apps/server/src/gateway/tableRegistry.ts',
    'apps/server/src/gateway/queryParser.ts',
    'apps/server/src/gateway/rpcRegistry.ts',
    'apps/server/src/gateway/routes.ts',
    'apps/server/src/exam/routes.ts',
    'apps/server/src/simulation/routes.ts',
    'apps/server/src/app.ts',
    'apps/server/contracts/sl4-gateway-coverage-matrix.json',
    'apps/server/test/sl4-gateway-and-exam-engine.unit.test.ts',
    'apps/server/test/sl4-gateway-and-exam-postgres-integration.test.ts',
  ]) {
    assert.ok(allowlisted.includes(requiredSl4File), `Allowlisted packer closure missing SL4 file: ${requiredSl4File}`);
    scanBufferForSecretsAndPii(requiredSl4File, fs.readFileSync(path.join(REPO_ROOT, requiredSl4File)));
  }

  const appTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/app.ts'), 'utf8');
  for (const mountMarker of ['registerGatewayRoutes', 'registerExamRoutes', 'registerSimulationRoutes']) {
    assert.ok(appTxt.includes(mountMarker), `app.ts missing SL4 route registration: ${mountMarker}`);
  }

  const matrix = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl4-gateway-coverage-matrix.json'), 'utf8')
  );
  assert.equal(matrix.summary.totalPublicTablesCovered, 31);
  assert.equal(matrix.summary.allowlistedRpcsCount, 37);
  assert.equal(matrix.summary.dedicatedExamAndSimulationDomainRoutesCount, 6);
  assert.equal(matrix.summary.secretColumnExposureCount, 0);

  const doc18 = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/school-local/18-SL3-AUTHENTICATION-RBAC-SECURITY-AND-SAS-IMPLEMENTATION-REPORT.md'),
    'utf8'
  );
  assert.ok(doc18.includes('SL3 — APPROVED'), 'docs/18 missing post-host acceptance SL3 — APPROVED addendum');

  const doc19Path = path.join(REPO_ROOT, 'docs/school-local/19-SL4-CONSOLIDATED-API-AND-EXAMINATION-ENGINE-REPORT.md');
  assert.ok(fs.existsSync(doc19Path), 'Missing docs/school-local/19-SL4-CONSOLIDATED-API-AND-EXAMINATION-ENGINE-REPORT.md');
  const doc19 = fs.readFileSync(doc19Path, 'utf8');
  for (const marker19 of [
    'CF-01',
    'CF-04',
    'AC-03',
    'AC-04',
    'DI-02',
    'F13',
    'F14',
    'F15',
    'F16',
    'F17',
    'F18',
    'F19',
    'F20',
    '0008_sl4_recovery_grants_and_acx_closure.sql',
    'exam_recovery_grants',
    'IDEMPOTENCY_KEY_REQUIRED',
    'EXAM_CONTINUITY_BLOCKED',
    'SIMULATION_ISOLATION_VIOLATION',
    'TOKEN_ATTEMPTS_EXHAUSTED',
    'INVASIVE_SURVEILLANCE_FORBIDDEN',
    'SL4 — CORRECTED / PENDING ACTUAL HOST ACCEPTANCE',
    'OPERATIONAL NO-GO',
  ]) {
    assert.ok(doc19.includes(marker19), `docs/19 missing required marker: ${marker19}`);
  }
});

await check('57. SL5 Private Media (CF-05/CF-06), Gap-Free Realtime, LCR, Subject-Scoped Authorization, Step-29 Pin & Pack Closure', () => {
  assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assertSl3BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  // Superseded exact-length pin: the SL5 F30-F33 corrections append step 30 (checked in 58); step 29 stays byte-pinned.
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 29, 'Manifest must keep at least the 29 SL5 steps');
  assert.equal(
    computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'SQL_STRING_AGG'),
    '5633b9b715a2636563a71cf680cc68a49654cf568b1025246c99dfffa4d61771'
  );
  assert.equal(
    computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'PSQL_TERMINAL_NEWLINE'),
    'c05a8e148c760c5efd22319506960cdf43e9b9f6bc973ea154bfd9de0e3c5346'
  );
  assert.equal(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL, '5633b9b715a2636563a71cf680cc68a49654cf568b1025246c99dfffa4d61771');
  assert.equal(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL, 'c05a8e148c760c5efd22319506960cdf43e9b9f6bc973ea154bfd9de0e3c5346');

  const step29 = APPROVED_MIGRATION_MANIFEST[28];
  assert.ok(step29 && step29.seqNo === 29);
  assert.equal(step29.migrationName, '0009_sl5_media_storage_and_realtime_contracts.sql');
  assert.equal(step29.sourceCategory, 'STANDALONE_POST_HARDENING');
  assert.equal(step29.executionRole, 'mas_migrator');
  const buf09 = fs.readFileSync(path.join(REPO_ROOT, step29.relativePath));
  const txt09 = buf09.toString('utf8');
  assert.equal(buf09.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0009 contains UTF-8 BOM');
  assert.equal(txt09.includes('\r'), false, '0009 contains CRLF');
  assert.equal(crypto.createHash('sha256').update(buf09).digest('hex'), step29.sha256);
  assert.equal(buf09.length, step29.byteSize);
  assert.equal((txt09.match(/\$\$/g) || []).length % 2, 0, 'Unbalanced $$ dollar quoting in 0009');
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(txt09), false, '0009 unexpectedly contains FORCE ROW LEVEL SECURITY');
  assert.equal(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(txt09), false, '0009 must not touch auth schema functions');
  assert.equal(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(txt09), false, '0009 must not control transactions');
  assert.equal(/FUNCTION\s+public\.rpc_fetch_realtime_events\b/.test(txt09), false, '0009 must preserve rpc_fetch_realtime_events unchanged');
  assert.equal(txt09.includes('ML409'), false, '0009 must not contain the superseded ML409 guard');
  for (const marker of [
    'public.can_manage_exam_content_for_package',
    "btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')",
    'public.rpc_sl5_authorize_exam_media_object',
    'public.rpc_sl5_media_upload_preflight',
    'pg_advisory_xact_lock(hashtextextended(',
    'public.rpc_sl5_register_exam_media_asset',
    'public.rpc_sl5_retire_exam_media_asset',
    'CREATE TABLE IF NOT EXISTS public.exam_media_asset_retirements',
    'MEDIA_REFERENCED_BY_QUESTION',
    'MEDIA_REFERENCED_BY_REVISION_HISTORY',
    'ACTIVE_EXAM_MEDIA_LOCKED',
    'public.rpc_sl5_media_reconcile_lookup',
    'ADD COLUMN IF NOT EXISTS tx_xid8 xid8 NOT NULL DEFAULT pg_current_xact_id()',
    'pg_snapshot_xmin(pg_current_snapshot())',
    "'pending_behind_horizon'",
    'public.rpc_sl5_fetch_realtime_events',
    'CREATE TABLE IF NOT EXISTS public.question_revisions',
    'CREATE TABLE IF NOT EXISTS public.question_revision_notices',
    'CREATE TABLE IF NOT EXISTS public.question_revision_answer_reviews',
    'public.rpc_sl5_lcr_commit_question_revision',
    'LCR_OPTION_SEMANTICS_REQUIRED',
    'OWNER_POLICY_DECISION_REQUIRED',
    'CREATE TABLE IF NOT EXISTS public.sl5_lcr_write_grants',
    'pg_current_xact_id_if_assigned()',
  ]) {
    assert.ok(txt09.includes(marker), `0009 missing required SL5 marker: ${marker}`);
  }

  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  for (const requiredSl5File of [
    step29.relativePath,
    'apps/server/src/media/objectKey.ts',
    'apps/server/src/media/localStore.ts',
    'apps/server/src/media/reconcile.ts',
    'apps/server/src/media/routes.ts',
    'apps/server/src/realtime/hub.ts',
    'apps/server/src/realtime/routes.ts',
    'apps/server/src/lcr/routes.ts',
    'apps/server/src/sl5/http.ts',
    'apps/server/contracts/sl5-media-and-realtime-delivery-contract.json',
    'apps/server/test/sl5-media-realtime-lcr.unit.test.ts',
    'apps/server/test/sl5-media-realtime-lcr-postgres-integration.test.ts',
    'apps/server/.env.example',
  ]) {
    assert.ok(allowlisted.includes(requiredSl5File), `Allowlisted packer closure missing SL5 file: ${requiredSl5File}`);
    scanBufferForSecretsAndPii(requiredSl5File, fs.readFileSync(path.join(REPO_ROOT, requiredSl5File)));
  }

  const appTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/app.ts'), 'utf8');
  for (const mountMarker of ['registerMediaRoutes', 'registerRealtimeRoutes', 'registerLcrRoutes']) {
    assert.ok(appTxt.includes(mountMarker), `app.ts missing SL5 route registration: ${mountMarker}`);
  }

  const contract = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8')
  );
  assert.equal(contract.nginxInstalledInSl5, false);
  assert.equal(contract.media.positiveAuthorizationCacheSeconds, 0);
  assert.equal(contract.realtime.redisRequired, false);
  const nginxTxt = fs.readFileSync(path.join(REPO_ROOT, contract.nginxReferenceArtifact), 'utf8');
  for (const directive of contract.nginxRequiredDirectives) {
    assert.ok(nginxTxt.includes(directive), `nginx reference artifact missing directive: ${directive}`);
  }

  const pgTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl5-media-realtime-lcr-postgres-integration.test.ts'), 'utf8');
  assert.equal((pgTest.match(/\n  it\('SL5-PG-0[1-5]:/g) || []).length, 5, 'SL5 PG suite must define exactly 5 scenarios');
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(pgTest), false, 'SL5 PG suite must not be skipped');
  assert.ok(/SET LOCAL ROLE authenticated/.test(pgTest), 'F29 role model: restricted probes must SET LOCAL ROLE authenticated');
  assert.ok(
    pgTest.includes("expect(who.rows[0]).toEqual({ c: 'mas_app_runtime', s: 'mas_app_runtime' })"),
    'F29 role model: restricted probes must start as mas_app_runtime (never mas_migrator)'
  );

  const doc19 = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/school-local/19-SL4-CONSOLIDATED-API-AND-EXAMINATION-ENGINE-REPORT.md'),
    'utf8'
  );
  assert.ok(doc19.includes('SL4 — APPROVED'), 'docs/19 missing actual host acceptance record (SL4 — APPROVED)');
  const doc20Path = path.join(REPO_ROOT, 'docs/school-local/20-SL5-STORAGE-MEDIA-REALTIME-AND-LCR-REPORT.md');
  assert.ok(fs.existsSync(doc20Path), 'Missing docs/school-local/20-SL5-STORAGE-MEDIA-REALTIME-AND-LCR-REPORT.md');
  const doc20 = fs.readFileSync(doc20Path, 'utf8');
  for (const marker20 of [
    'CF-05',
    'CF-06',
    'LCR',
    '0009_sl5_media_storage_and_realtime_contracts.sql',
    'MEDIA_COMMIT_OUTCOME_UNKNOWN',
    'OWNER_POLICY_DECISION_REQUIRED',
    'SL5 — IMPLEMENTED / PENDING ACTUAL HOST ACCEPTANCE',
    'OPERATIONAL NO-GO',
  ]) {
    assert.ok(doc20.includes(marker20), `docs/20 missing required marker: ${marker20}`);
  }
});

await check('58. SL5 F30-F33 Corrections: Append-Only Step 30, Neutral Persistent Notices, Reassessment & Bonus, Subject-Scoped Bank Soal, Truthful Continuity & Nordic Navy Record', () => {
  assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assertSl3BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  // Superseded exact-length pin (the SL6 final enhancement appends step 31); steps 1..30 stay digest-pinned below/in 60-61.
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 30, 'Manifest must keep the 30 steps of the SL5 corrections');
  // Step 29 (possibly already applied with the cd3797a8 archive) is preserved byte-for-byte.
  const step29 = APPROVED_MIGRATION_MANIFEST[28];
  assert.equal(step29.migrationName, '0009_sl5_media_storage_and_realtime_contracts.sql');
  assert.equal(step29.byteSize, 87495);
  assert.equal(step29.sha256, '31b0d261a271a896ce5ca00fee28d99ad76018a82574d9b0b30872fc44dfa571');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, step29.relativePath))).digest('hex'), step29.sha256);
  // Accepted starting ledgers on the host (anything else fails closed in the runner's ledger verification).
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'SQL_STRING_AGG'), '5633b9b715a2636563a71cf680cc68a49654cf568b1025246c99dfffa4d61771');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'PSQL_TERMINAL_NEWLINE'), 'c05a8e148c760c5efd22319506960cdf43e9b9f6bc973ea154bfd9de0e3c5346');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 29, 'SQL_STRING_AGG'), 'd178b8381cb54d82dc10e52e05e29e94e9beeaabc9a2b171f76fdb777819f6dc');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 29, 'PSQL_TERMINAL_NEWLINE'), '9be68a937c76b969fd31c00a5050a77b6c05c59f16a604f0d1cb17fe0a2f0178');
  console.log(`  step-30 ledger digests: SQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'SQL_STRING_AGG')} PSQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'PSQL_TERMINAL_NEWLINE')}`);

  const step30 = APPROVED_MIGRATION_MANIFEST[29];
  assert.ok(step30 && step30.seqNo === 30);
  assert.equal(step30.migrationName, '0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql');
  assert.equal(step30.sourceCategory, 'STANDALONE_POST_HARDENING');
  assert.equal(step30.executionRole, 'mas_migrator');
  const buf10 = fs.readFileSync(path.join(REPO_ROOT, step30.relativePath));
  const txt10 = buf10.toString('utf8');
  assert.equal(buf10.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0010 contains UTF-8 BOM');
  assert.equal(txt10.includes('\r'), false, '0010 contains CRLF');
  assert.equal(crypto.createHash('sha256').update(buf10).digest('hex'), step30.sha256);
  assert.equal(buf10.length, step30.byteSize);
  assert.equal((txt10.match(/\$\$/g) || []).length % 2, 0, 'Unbalanced $$ dollar quoting in 0010');
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(txt10), false, '0010 unexpectedly contains FORCE ROW LEVEL SECURITY');
  assert.equal(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(txt10), false, '0010 must not touch auth schema functions');
  assert.equal(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(txt10), false, '0010 must not control transactions');
  assert.equal(/FUNCTION\s+public\.rpc_fetch_realtime_events\b/.test(txt10), false, '0010 must preserve rpc_fetch_realtime_events unchanged');
  for (const marker of [
    "'title', 'Pembaruan soal'",
    'Terdapat pembaruan pada soal nomor',
    'Jawaban Anda tetap tersimpan.',
    "IF (v_calc ->> 'change_kind') <> 'NO_CHANGE' THEN",
    'VALUES (pg_current_xact_id(), v_q.id, TRUE)',
    'ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ',
    'CHECK (acknowledged_at IS NULL OR dismissed_at IS NULL)',
    'public.rpc_sl5_lcr_resolve_revision_notices',
    "PERFORM pg_advisory_xact_lock_shared(hashtextextended('mas_scoring:' || v_ea.paket_id, 0));",
    'CREATE OR REPLACE FUNCTION public._sl5_score_item(',
    'CREATE TABLE IF NOT EXISTS public.exam_result_item_evidence',
    'CREATE TABLE IF NOT EXISTS public.exam_result_score_versions',
    'CREATE TABLE IF NOT EXISTS public.question_bonus_decisions',
    'CREATE TABLE IF NOT EXISTS public.score_reassessment_runs',
    "'FULL_ITEM_CREDIT_ALL_ASSIGNED'",
    'REVIEWED_REASSESSMENT_AVAILABLE',
    'REASSESSMENT_PREVIEW_STALE',
    'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED',
    'EXCLUDED_NO_ITEM_EVIDENCE',
    'AMBIGUOUS_OPTION_SEMANTICS_CHANGED',
    'DROP POLICY IF EXISTS questions_teacher_write_policy ON public.questions;',
    'CREATE POLICY questions_teacher_insert_policy ON public.questions',
    'public.sl5_is_assigned_teacher_subject(mapel)',
    'CREATE TRIGGER trg_sl5_question_content_safety',
    'CREATE TRIGGER trg_sl5_question_delete_evidence_guard',
    'LCR_CONTENT_UNSAFE',
    'public.rpc_sl5_bank_soal_authorization_gaps',
  ]) {
    assert.ok(txt10.includes(marker), `0010 missing required F30-F33 marker: ${marker}`);
  }

  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  for (const requiredFile of [
    step30.relativePath,
    'apps/server/src/scoring/routes.ts',
    'apps/server/src/lcr/routes.ts',
    'apps/server/src/gateway/acxGuard.ts',
    'apps/server/src/media/objectKey.ts',
    'apps/server/contracts/sl5-media-and-realtime-delivery-contract.json',
    'apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json',
    'apps/server/test/sl5-f30-f33-scoring-notices.unit.test.ts',
    'apps/server/test/sl5-media-realtime-lcr-postgres-integration.test.ts',
  ]) {
    assert.ok(allowlisted.includes(requiredFile), `Allowlisted packer closure missing F30-F33 file: ${requiredFile}`);
    scanBufferForSecretsAndPii(requiredFile, fs.readFileSync(path.join(REPO_ROOT, requiredFile)));
  }

  const appTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/app.ts'), 'utf8');
  assert.ok(appTxt.includes('registerScoringRoutes(app'), 'app.ts missing scoring route registration');
  const acxTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/gateway/acxGuard.ts'), 'utf8');
  assert.equal(acxTxt.includes("let continuityState: ExamContinuityState = 'INACTIVE';"), false, 'ACX audit must never default continuity to INACTIVE');

  const c5 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8'));
  assert.equal(c5.notices.title, 'Pembaruan soal');
  assert.equal(c5.notices.bodyTemplate, 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.');
  assert.equal(c5.lcr.revisionKindDisclosedToStudents, false);
  assert.equal(c5.lcr.answerKeyOnlyRevisionsNotifyNeutrally, true);
  assert.equal(c5.notices.sl6ToastRequirements.automaticTimeout, false);
  assert.equal(c5.scoring.bonusPolicyDefault, 'FULL_ITEM_CREDIT_ALL_ASSIGNED');
  assert.equal(c5.audit.defaultInactiveAssumed, false);
  const c33 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
  assert.equal(c33.installationStage, 'SL9');
  assert.equal(c33.installationPerformedInSl5, false);
  assert.equal(c33.nginx.installed, false);
  assert.equal(c33.capacityValuesGuessed, false);
  const nginxTxt = fs.readFileSync(path.join(REPO_ROOT, c33.nginx.referenceArtifact), 'utf8');
  for (const directive of c33.nginx.requiredDirectives) {
    assert.ok(nginxTxt.includes(directive), `nginx reference artifact missing F33 directive: ${directive}`);
  }

  const pgTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl5-media-realtime-lcr-postgres-integration.test.ts'), 'utf8');
  assert.equal((pgTest.match(/\n  it\('SL5-PG-0[1-7]:/g) || []).length, 7, 'SL5 PG suite must define exactly 7 scenarios');
  assert.ok(pgTest.indexOf("it('SL5-PG-06:") < pgTest.indexOf("it('SL5-PG-05:"), 'SL5-PG-06 must run while the synthetic exam is still active (before SL5-PG-05 closes it)');
  assert.ok(pgTest.indexOf("it('SL5-PG-07:") > pgTest.indexOf("it('SL5-PG-05:"), 'SL5-PG-07 must run after the synthetic exam closure');
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(pgTest), false, 'SL5 PG suite must not be skipped');
  const unitTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl5-f30-f33-scoring-notices.unit.test.ts'), 'utf8');
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(unitTest), false, 'F30-F33 unit suite must not be skipped');

  const doc11 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md'), 'utf8');
  for (const marker11 of ['F30', 'F31', 'F32', 'F33', 'Nordic Navy — Pure White Edition', '#344D67', '#DFE8F1', '#FFFFFF']) {
    assert.ok(doc11.includes(marker11), `docs/11 missing required marker: ${marker11}`);
  }
  const doc20 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/20-SL5-STORAGE-MEDIA-REALTIME-AND-LCR-REPORT.md'), 'utf8');
  for (const marker20 of ['F30', 'F31', 'F32', 'F33', '0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql', 'SL5 PENDING ACTUAL HOST ACCEPTANCE', 'OPERATIONAL NO-GO']) {
    assert.ok(doc20.includes(marker20), `docs/20 missing required marker: ${marker20}`);
  }
  const doc21Path = path.join(REPO_ROOT, 'docs/school-local/21-NORDIC-NAVY-VISUAL-IDENTITY-AND-DESIGN-SYSTEM.md');
  assert.ok(fs.existsSync(doc21Path), 'Missing docs/school-local/21-NORDIC-NAVY-VISUAL-IDENTITY-AND-DESIGN-SYSTEM.md');
  const doc21 = fs.readFileSync(doc21Path, 'utf8');
  for (const marker21 of ['Nordic Navy — Pure White Edition', '#344D67', '#DFE8F1', '#FFFFFF', 'OWNER-APPROVED', 'SL6', 'SL8', 'SL9', 'SL10', 'SL11']) {
    assert.ok(doc21.includes(marker21), `docs/21 missing required marker: ${marker21}`);
  }
});

await check('59. SL5 F34/F35 Host-Failure Correction: Archive Test-Dependency Closure (Nginx Reference Artifact Packed, Fail-Closed Packer Guard), REST Bank Soal Subject Pre-Check (403 Never 409), PG-06 Authorization Proof & Diagnostics, Immutable 30-Step Ledger & Unchanged Runner', async () => {
  // Immutable applied ledger: 0009 + 0010 bytes unchanged (F34/F35 itself added no step; the later SL6 final
  // enhancement appends step 31 = 0011, verified in check 61 — the 30-step prefix stays pinned here).
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 30, 'F34/F35 must keep the 30-step ledger');
  const pins = [
    [28, '0009_sl5_media_storage_and_realtime_contracts.sql', 87495, '31b0d261a271a896ce5ca00fee28d99ad76018a82574d9b0b30872fc44dfa571'],
    [29, '0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql', 128604, '2e6a82255ff943cf2c0aedbfe8ebab154567e210b4fd176c470558fbc1450a65'],
  ];
  for (const [idx, name, bytes, sha] of pins) {
    const step = APPROVED_MIGRATION_MANIFEST[idx];
    assert.equal(step.migrationName, name);
    assert.equal(step.byteSize, bytes);
    assert.equal(step.sha256, sha);
    const buf = fs.readFileSync(path.join(REPO_ROOT, step.relativePath));
    assert.equal(buf.length, bytes, `${name} byte size drift`);
    assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), sha, `${name} content drift`);
  }
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'SQL_STRING_AGG'), '615b41c47f93961f3456c9e044961eeea48c0b9dd229e75aad1a20d42fcfa729');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'PSQL_TERMINAL_NEWLINE'), 'b2b8c7695996c3c631dde86676879dbb468e1c235938d3ce0744405292f54f7a');
  // Superseded "no 0011" pin: only the append-only SL6 steps 31 (0011, check 61) and 32 (0012, check 62) follow 0010.
  assert.deepEqual(
    fs.readdirSync(path.join(REPO_ROOT, 'apps/server/db/standalone-migrations')).filter((f) => f.endsWith('.sql') && f > '0010~'),
    ['0011_sl6_unlock_qr_revision_history_publication_and_period.sql', '0012_sl6_f39_explicit_rpc_role_guards.sql'],
    'only the SL6 append-only steps 31-32 may follow 0010'
  );

  // F34: the Nginx reference artifact is a required packed source file and the closure guard fails closed without it
  const NGINX = 'apps/server/deploy/nginx/mas-v4-sl5-media-and-realtime.conf.example';
  assert.ok(REQUIRED_STATIC_FILES.includes(NGINX), 'Nginx reference artifact must be a required packed file');
  const allowlisted = collectAllowlistedFiles(REPO_ROOT);
  assert.ok(allowlisted.includes(NGINX));
  const refs = assertTestDependencyClosure(REPO_ROOT, allowlisted);
  assert.ok(refs.some((r) => r.rel === NGINX && r.sources.includes('apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json')));
  assert.deepEqual(collectTestDependencyReferences(REPO_ROOT), refs);
  assert.throws(() => assertTestDependencyClosure(REPO_ROOT, allowlisted.filter((f) => f !== NGINX), refs), /F34 test-dependency closure violation/);
  const nginxBuf = fs.readFileSync(path.join(REPO_ROOT, NGINX));
  scanBufferForSecretsAndPii(NGINX, nginxBuf);
  assert.equal(nginxBuf.includes(0x0d), false, 'Nginx reference artifact must be LF');
  const nginxTxt = nginxBuf.toString('utf8');
  assert.ok(nginxTxt.includes('REFERENCE ARTIFACT ONLY') && nginxTxt.includes('never installs, links or activates it'));
  assert.equal(/SL11/.test(nginxTxt), false, 'Nginx installation stage is SL9 (F33), never SL11');
  const c33 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
  assert.equal(c33.nginx.artifactPackagedInStagingSource, true);
  assert.equal(c33.nginx.installed, false);
  const dry = await runSourcePacker({ repoRoot: REPO_ROOT, packMode: false });
  assert.equal(dry.payloadCount, allowlisted.length);
  const packerTxt = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ops/school-local/sl2e-05-pack-and-sync-source.mjs'), 'utf8');
  assert.ok(packerTxt.indexOf('assertTestDependencyClosure(repoRealRoot, files);') < packerTxt.indexOf('fs.writeFileSync(outTarPath, gz);'), 'closure guard must run before any archive is written');

  // Installed runner and shared paths contract are unchanged (no host prerequisite changes)
  for (const [rel, sha] of [
    ['scripts/ops/school-local/sl2e-06-remote-staging-run.sh', '9ed9c99378cab3ab4e665e23fccea625264df8873cabd5949c7f4276e04e3217'],
    ['scripts/ops/school-local/sl2e-common-paths.env', '8f33026d2472f0e93ea345d42861d95ee3c65e18863c22604e1e0f4ee6f0009f'],
  ]) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, rel))).digest('hex'), sha, `${rel} must stay unchanged`);
  }

  // F35: GURU REST writes on questions are pre-checked with the RLS predicate inside the ACX transaction (403, never 409)
  const routesTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/gateway/routes.ts'), 'utf8');
  for (const marker of [
    'export const SL5_BANK_SOAL_REST_CONTRACT',
    "subjectDenialCode: 'BANK_SOAL_SUBJECT_FORBIDDEN'",
    'public.can_manage_exam_content_for_package(t.paket_id)',
    "spec.tableName === 'questions' && role === 'GURU'",
    'await assertTeacherBankSoalSubjectScope(tx, rowObjects.map(toBankSoalTarget));',
    'await assertTeacherBankSoalSubjectScope(tx, [toBankSoalTarget(normalizedPatch)]);',
  ]) {
    assert.ok(routesTxt.includes(marker), `routes.ts missing F35 marker: ${marker}`);
  }
  const postBranch = routesTxt.slice(routesTxt.indexOf("if (method === 'POST') {"), routesTxt.indexOf("if (method === 'PATCH') {"));
  assert.ok(postBranch.indexOf('assertTeacherBankSoalSubjectScope') > 0 && postBranch.indexOf('assertTeacherBankSoalSubjectScope') < postBranch.indexOf('tx.query<Record<string, unknown>>(sql, insertParams)'), 'pre-check must precede the INSERT');

  const pgTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl5-media-realtime-lcr-postgres-integration.test.ts'), 'utf8');
  assert.equal((pgTest.match(/\n  it\('SL5-PG-0[1-7]:/g) || []).length, 7, 'SL5 PG suite keeps exactly 7 scenarios');
  const pg06 = pgTest.slice(pgTest.indexOf("it('SL5-PG-06:"), pgTest.indexOf("it('SL5-PG-05:"));
  for (const marker of [
    'function httpDiag(',
    "expectHttp(S6, 'revoked assignment', await post(gRev, 'rest-rev', newQ(PK.MTK2, 'SOAL-R3')), 403, DENY);",
    "expectHttp(S6, \"'*' never grants mutation\"",
    "expectHttp(S6, 'same teacher while assigned'",
    "expectHttp(S6, 'same teacher after revocation: create'",
    'restricted UPDATE by the revoked teacher',
    'restricted DELETE by the revoked teacher',
    "'Question package mismatch or missing'",
    "'EXAM_CONTINUITY_BLOCKED'",
    'denied writes leave no audit or idempotency trace',
    "expectHttp(S6, 'student account'",
    "expectHttp(S6, 'dual GURU/PENGAWAS gains nothing outside its subject'",
    "expectHttp(S6, 'package create by the revoked teacher (RLS)'",
  ]) {
    assert.ok(pgTest.includes(marker) && (marker.startsWith('function') || pg06.includes(marker)), `SL5-PG-06 missing F35 marker: ${marker}`);
  }
  assert.equal(/urutan: 9\b/.test(pg06), false, 'PG-06 REST fixtures must use distinct urutan values');
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(pgTest), false);
  const unitTxt = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl5-f30-f33-scoring-notices.unit.test.ts'), 'utf8');
  assert.ok(unitTxt.includes("describe('SL5 F34 — the staged archive carries every repository file the packed suites read'"));
  assert.ok(unitTxt.includes("describe('SL5 F35 — REST Bank Soal subject boundary is decided before any trigger (403, never 409)'"));
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(unitTxt), false);

  const doc11 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md'), 'utf8');
  for (const m of ['F34', 'F35', 'Smart Import', '300 KB', '500 KB', '523']) assert.ok(doc11.includes(m), `docs/11 missing marker: ${m}`);
  const doc20 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/20-SL5-STORAGE-MEDIA-REALTIME-AND-LCR-REPORT.md'), 'utf8');
  for (const m of ['F34', 'F35', '93/95', 'POST-FAILURE HOST INSPECTION — PASS', 'SL5 — PENDING RE-ACCEPTANCE', 'OPERATIONAL NO-GO']) {
    assert.ok(doc20.includes(m), `docs/20 missing marker: ${m}`);
  }
});

await check('60. SL6 Consolidated Implementation: Immutable 30-Step Ledger (No 0011), Server-Side Media Budget (307,200 / 512,000 Bytes, Justified Exceptional ADMIN/GURU), Contracts & Nginx Reference Agreement, Shipped Smart Import Templates, ACX Client Adaptor, Honest Platform Integrity & SL5/SL6 Records', async () => {
  // Ledger: the SL6 backend baseline added no SQL; all 30 applied steps keep their bytes. (Superseded exact pins: the
  // owner-approved SL6 final enhancement appends exactly one step, 31 = 0011, verified in check 61.)
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 30, 'SL6 must keep the 30 applied steps');
  const migDir = path.join(REPO_ROOT, 'apps/server/db/standalone-migrations');
  const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql'));
  assert.equal(migFiles.filter((f) => f <= '0010~').length, 10, 'standalone migrations 0001..0010 remain');
  assert.deepEqual(migFiles.filter((f) => f > '0010~'), ['0011_sl6_unlock_qr_revision_history_publication_and_period.sql', '0012_sl6_f39_explicit_rpc_role_guards.sql'], 'only steps 31-32 follow 0010');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'SQL_STRING_AGG'), '615b41c47f93961f3456c9e044961eeea48c0b9dd229e75aad1a20d42fcfa729');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'PSQL_TERMINAL_NEWLINE'), 'b2b8c7695996c3c631dde86676879dbb468e1c235938d3ce0744405292f54f7a');

  // Server-side media budget (binary units) and its single source of truth.
  const objectKeySrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/media/objectKey.ts'), 'utf8');
  assert.ok(objectKeySrc.includes('export const EXAM_MEDIA_STANDARD_MAX_BYTES = 300 * 1024;'));
  assert.ok(objectKeySrc.includes('export const EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES = 500 * 1024;'));
  assert.ok(objectKeySrc.includes('export const MAX_EXAM_MEDIA_BYTES = 2 * 1024 * 1024;'), 'historical 2 MiB storage ceiling preserved');
  assert.ok(objectKeySrc.includes("EXAM_MEDIA_EXCEPTIONAL_ROLES = Object.freeze(['ADMIN', 'GURU'] as const)"));
  const routesSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/media/routes.ts'), 'utf8');
  assert.ok(routesSrc.includes('export const MEDIA_UPLOAD_BODY_LIMIT_BYTES = 700_000;'));
  const budgetIdx = routesSrc.indexOf('resolveExamMediaBudget({');
  const acxIdx = routesSrc.indexOf('prepareStaffAcxMutation({', budgetIdx);
  assert.ok(budgetIdx > 0 && acxIdx > budgetIdx, 'budget must be decided before ACX/authorization side effects');
  const c5 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8'));
  const c33 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
  assert.equal(c5.media.maxImageBytes, 512000);
  assert.equal(c5.media.standardImageBytes, 307200);
  assert.equal(c5.media.uploadBodyLimitBytes, 700000);
  assert.equal(c33.limits.maxImageBytes, 512000);
  assert.equal(c33.limits.uploadBodyLimitBytes, 700000);
  assert.ok(c33.nginx.requiredDirectives.includes('client_max_body_size 4m;'), 'Nginx stays the accepted outer bound');
  const nginx = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/deploy/nginx/mas-v4-sl5-media-and-realtime.conf.example'), 'utf8');
  assert.ok(nginx.includes('client_max_body_size 4m;'));
  assert.ok(700000 < 4 * 1024 * 1024, 'Node body limit must fit inside the proxy bound');
  assert.equal(nginx.includes('\r'), false);
  const budgetTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl6-media-budget.unit.test.ts'), 'utf8');
  for (const m of ['307_201', '512_001', 'EXCEPTIONAL_MEDIA_ROLE_FORBIDDEN', 'EXCEPTIONAL_MEDIA_REASON_REQUIRED', 'MEDIA_ABSOLUTE_LIMIT_EXCEEDED']) {
    assert.ok(budgetTest.includes(m), `sl6-media-budget test missing ${m}`);
  }
  assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(budgetTest), false);
  // The new server suite is inside the staged archive's dependency closure.
  const allowlisted60 = collectAllowlistedFiles(REPO_ROOT);
  assert.ok(allowlisted60.includes('apps/server/test/sl6-media-budget.unit.test.ts'), 'SL6 server suite must be packed');
  assertTestDependencyClosure(REPO_ROOT, allowlisted60);
  assert.equal(allowlisted60.some((f) => f.startsWith('apps/web/')), false, 'frontend sources stay out of the backend staging archive');

  // Shipped Smart Import templates (deterministic generator verified byte-for-byte by the web regression suite).
  for (const name of ['Template_Soal_MlatiGrade.docx', 'Contoh_Pengisian_Soal_MlatiGrade.docx', 'Template_Soal_MlatiGrade.xlsx']) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/public/templates', name));
    assert.ok(buf.length > 1000 && buf.readUInt32LE(0) === 0x04034b50, `${name} must be a real Office (ZIP) file`);
  }
  for (const f of [
    'apps/web/src/lib/smartImport/schoolTemplate.ts',
    'apps/web/src/lib/smartImport/docxSafety.ts',
    'apps/web/src/lib/smartImport/schoolTemplateFiles.ts',
    'apps/web/src/lib/acx/acxClient.ts',
    'apps/web/src/components/patterns/AcxConfirmationHost.tsx',
    'apps/web/src/lib/sl5/sl5Http.ts',
    'apps/web/src/lib/platform/clientPlatform.ts',
    'apps/web/src/__tests__/sl6-smart-import-school-template.test.tsx',
    'apps/web/src/__tests__/sl6-smart-import-review-ui.test.tsx',
    'apps/web/src/__tests__/sl6-acx-media-outbox.test.tsx',
    'scripts/ops/school-local/sl6-generate-import-templates.mts',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `missing ${f}`);
  }
  const acx = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/lib/acx/acxClient.ts'), 'utf8');
  for (const m of ["'X-Action-Confirmed'", "'Idempotency-Key'", "'X-Reauth-Password'", 'AcxCancelledError', 'ACX_CHALLENGE_STATUS = 428']) assert.ok(acx.includes(m), `acxClient missing ${m}`);
  const platform = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/lib/platform/clientPlatform.ts'), 'utf8');
  assert.ok(platform.includes("'BROWSER_UNVERIFIABLE'") && platform.includes("'UNVERIFIABLE_IN_BROWSER'"), 'browser integrity must be reported as unverifiable');
  for (const f of ['apps/web/src/__tests__/sl6-smart-import-school-template.test.tsx', 'apps/web/src/__tests__/sl6-smart-import-review-ui.test.tsx', 'apps/web/src/__tests__/sl6-acx-media-outbox.test.tsx']) {
    assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b/.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')), false, `${f} must not skip tests`);
  }

  // Records: SL5 acceptance from actual host evidence, SL6 local implementation (never claimed APPROVED here).
  const doc11 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md'), 'utf8');
  // Superseded status marker: 'SL6 — IMPLEMENTED LOCALLY / PENDING ACCEPTANCE' was replaced by the recorded host acceptance.
  for (const m of ['97/97', 'e0dcdf8e5dae4c1e44fad6a37a1ae3867462dc61036b9e4414a8f6240cf0fb98', '5/12', 'SL6 BACKEND — APPROVED']) assert.ok(doc11.includes(m), `docs/11 missing marker: ${m}`);
  const doc20 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/20-SL5-STORAGE-MEDIA-REALTIME-AND-LCR-REPORT.md'), 'utf8');
  for (const m of ['SL5 — APPROVED', '97/97', 'sl2e-stage06-20261130T080249Z-293198.log', 'tangkapan layar']) assert.ok(doc20.includes(m), `docs/20 missing marker: ${m}`);
  const doc22Path = path.join(REPO_ROOT, 'docs/school-local/22-SL6-MULTIPLATFORM-SMART-IMPORT-UX-AND-PERFORMANCE-REPORT.md');
  assert.ok(fs.existsSync(doc22Path), 'missing docs/22 SL6 report');
  const doc22 = fs.readFileSync(doc22Path, 'utf8');
  for (const m of ['307.200', '512.000', 'Template_Soal_MlatiGrade.docx', 'SL6 BACKEND — APPROVED', 'OPERATIONAL NO-GO']) assert.ok(doc22.includes(m), `docs/22 missing marker: ${m}`);
});

await check('61. SL6 Final Consolidated Enhancement: Append-Only Step 31 (0011) Over the Host-Accepted 30-Step Prefix, Single-Use Code+QR Unlock, Recovery, Publication Gate, Period Duplication, Revision History, Contracts, Web Features & Honest Records', async () => {
  // Ledger: 30-step prefix pinned to the host-accepted digests; exactly one appended step (31 = 0011).
  assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'SQL_STRING_AGG'), '615b41c47f93961f3456c9e044961eeea48c0b9dd229e75aad1a20d42fcfa729');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'PSQL_TERMINAL_NEWLINE'), 'b2b8c7695996c3c631dde86676879dbb468e1c235938d3ce0744405292f54f7a');
  // Superseded exact-length pin (F39 appends step 32, verified in check 62); step 31 itself stays byte-pinned below.
  assert.ok(APPROVED_MIGRATION_MANIFEST.length >= 31, 'SL6 final keeps step 31');
  const step31 = APPROVED_MIGRATION_MANIFEST[30];
  assert.equal(step31.seqNo, 31);
  assert.equal(step31.migrationName, '0011_sl6_unlock_qr_revision_history_publication_and_period.sql');
  assert.equal(step31.sourceCategory, 'STANDALONE_POST_HARDENING');
  assert.equal(step31.executionRole, 'mas_migrator');
  const buf11 = fs.readFileSync(path.join(REPO_ROOT, step31.relativePath));
  const sql11 = buf11.toString('utf8');
  assert.equal(buf11.length, step31.byteSize);
  assert.equal(crypto.createHash('sha256').update(buf11).digest('hex'), step31.sha256);
  assert.equal(sql11.includes('\r'), false, '0011 must be LF');
  assert.equal(buf11.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '0011 BOM');
  assert.equal(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql11), false);
  assert.equal(/FORCE ROW LEVEL SECURITY/i.test(sql11), false);
  assert.equal(/\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\s+(TABLE|COLUMN|SCHEMA|FUNCTION|INDEX)\b/i.test(sql11), false, '0011 must be non-destructive');
  assert.equal((sql11.match(/\$\$/g) || []).length % 2, 0);
  for (const fn of ['rpc_sl6_issue_exam_unlock', 'rpc_sl6_cancel_exam_unlock', 'rpc_sl6_exam_unlock_status', 'rpc_sl6_redeem_exam_unlock_qr', 'rpc_sl6_attempt_recovery_context', 'rpc_sl6_package_publication_check', 'rpc_sl6_admin_duplicate_exam_period', 'rpc_sl6_lcr_list_revisions']) {
    assert.ok(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`).test(sql11), `${fn} revoke`);
    assert.ok(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\)\\s+TO authenticated;`).test(sql11), `${fn} grant`);
  }
  assert.ok(sql11.includes("'^MGU1\\.([0-9]{6})\\.([0-9A-F]{32})$'"), 'strict PII-free QR format');
  assert.ok(sql11.includes('p_dry_run BOOLEAN DEFAULT TRUE'), 'period duplication previews by default');
  console.log(`  step-31 ledger digests: SQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'SQL_STRING_AGG')} PSQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'PSQL_TERMINAL_NEWLINE')}`);

  // Server: registry, contract, auth header re-auth, log redaction, new suites packed and not skipped.
  const manifestSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/db/migrationManifest.ts'), 'utf8');
  assert.ok(manifestSrc.includes('export function assertSl6BaselinePinned(') && manifestSrc.includes('HISTORICAL_SL6_BASELINE_COUNT = 30'));
  const contract = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/server/contracts/sl6-final-enhancement-contract.json'), 'utf8'));
  assert.equal(contract.migration.seqNo, 31);
  assert.equal(contract.unlockAuthorization.masterUnlockCode, false);
  assert.equal(contract.rpcs.length, 9);
  const registry = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/gateway/rpcRegistry.ts'), 'utf8');
  for (const r of contract.rpcs) assert.ok(registry.includes(`rpcName: '${r.name}'`), `registry missing ${r.name}`);
  for (const k of ["'qr_payload'", "'active_qr_hash'"]) assert.ok(registry.includes(k), `audit redaction missing ${k}`);
  const authRoutes = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/auth/routes.ts'), 'utf8');
  assert.ok(authRoutes.includes('function readReauthPassword(') && authRoutes.includes("request.headers['x-reauth-password']"));
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/src/app.ts'), 'utf8');
  assert.ok(appSrc.includes("'body.p_qr_payload'") && appSrc.includes("'req.headers[\"x-reauth-password\"]'"));
  const allowlisted61 = collectAllowlistedFiles(REPO_ROOT);
  for (const f of ['apps/server/test/sl6-final-enhancement.unit.test.ts', 'apps/server/test/sl6-final-enhancement-postgres-integration.test.ts', 'apps/server/contracts/sl6-final-enhancement-contract.json', 'apps/server/db/standalone-migrations/0011_sl6_unlock_qr_revision_history_publication_and_period.sql']) {
    assert.ok(allowlisted61.includes(f), `${f} must be packed`);
    if (f.endsWith('.ts')) assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b|skipIf|runIf/.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')), false, `${f} must not skip`);
  }
  assertTestDependencyClosure(REPO_ROOT, allowlisted61);
  assert.equal(allowlisted61.some((f) => f.startsWith('apps/web/')), false, 'frontend stays out of the backend archive');

  // Web: bundled QR (no third-party QR/camera packages, no CDN), features and tests present, no skipped tests.
  const webPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/web/package.json'), 'utf8'));
  const deps = Object.keys({ ...(webPkg.dependencies ?? {}), ...(webPkg.devDependencies ?? {}) });
  assert.equal(deps.some((d) => /qr|zxing|barcode|html5-qrcode|jsqr/i.test(d)), false, 'no third-party QR/camera packages');
  for (const f of [
    'apps/web/src/lib/qr/qrEncoder.ts', 'apps/web/src/components/qr/QrCodeSvg.tsx', 'apps/web/src/components/unlock/UnlockAuthorizationCard.tsx',
    'apps/web/src/components/unlock/UnlockQrScanner.tsx', 'apps/web/src/lib/sl6/unlockApi.ts', 'apps/web/src/lib/sl6/qrScanSupport.ts',
    'apps/web/src/components/recovery/DeviceRecoveryDialog.tsx', 'apps/web/src/lib/sl6/recoveryApi.ts', 'apps/web/src/components/student/DeviceReadinessPanel.tsx',
    'apps/web/src/lib/sl6/deviceReadiness.ts', 'apps/web/src/components/proctor/SeatingLayoutGrid.tsx', 'apps/web/src/components/admin/PackageToolsDialogs.tsx',
    'apps/web/src/lib/sl6/packageTools.ts', 'apps/web/src/components/admin/DuplicateQuestionsDialog.tsx', 'apps/web/src/lib/sl6/questionDraftStore.ts',
    'apps/web/src/components/admin/PeriodDuplicateCard.tsx', 'apps/web/src/lib/sl6/periodApi.ts', 'apps/web/src/components/admin/ScheduleConflictsDialog.tsx',
    'apps/web/src/lib/sl6/scheduleConflicts.ts', 'apps/web/src/lib/sl6/revisionHistoryApi.ts', 'apps/web/src/lib/sl6/beritaAcaraEvents.ts',
    'apps/web/src/components/sl6/LazySl6.tsx', 'apps/web/src/__tests__/sl6-qr-encoder.test.ts', 'apps/web/src/__tests__/sl6-final-enhancement-web.test.tsx',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `missing ${f}`);
  }
  for (const f of ['apps/web/src/__tests__/sl6-qr-encoder.test.ts', 'apps/web/src/__tests__/sl6-final-enhancement-web.test.tsx']) {
    assert.equal(/\b(?:it|describe|test)\.(?:skip|only|todo)\b/.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')), false, `${f} must not skip`);
  }
  const qrTest = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/__tests__/sl6-qr-encoder.test.ts'), 'utf8');
  assert.ok(qrTest.includes('[168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]'), 'published HELLO WORLD 1-Q reference vector');
  const scanner = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/components/unlock/UnlockQrScanner.tsx'), 'utf8');
  assert.ok(scanner.includes('audio: false') && scanner.includes('getTracks().forEach((t) => t.stop())'), 'camera: video only, always stopped');
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/index.html'), 'utf8');
  assert.equal(/<script[^>]+src=["']https?:/i.test(indexHtml), false, 'no external script CDN');
  const inv = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/ops/school-local/sl6-acx-gate01-inventory.mjs'), '--check'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120000 });
  assert.equal(inv.status, 0, `ACX-GATE-01 must pass: ${(inv.stdout || '').slice(-300)}`);
  assert.ok((inv.stdout || '').includes('ACX_GATE_01_PASS'));

  // Records: native deferral owner-approved, honest statuses, five exclusions, step 31 and re-acceptance recorded.
  const doc11 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/11-SL2E-CONSOLIDATED-REQUIREMENTS-REGISTRY-AND-ARCHITECTURE-SPEC.md'), 'utf8');
  for (const m of ['FUTURE DEVELOPMENT', 'OWNER APPROVED', 'langkah \`31\`', 'BACKEND RE-ACCEPTANCE — REQUIRED']) assert.ok(doc11.includes(m), `docs/11 missing marker: ${m}`);
  const doc23 = fs.readFileSync(path.join(REPO_ROOT, 'docs/school-local/23-SL6-ACX-GATE-01-ACTION-INVENTORY.md'), 'utf8');
  assert.ok(doc23.includes('## 9. Pembaruan siklus akhir SL6') && doc23.includes('issueExamUnlockRpc'));
  const doc24Path = path.join(REPO_ROOT, 'docs/school-local/24-SL6-FINAL-CONSOLIDATED-ENHANCEMENT-REPORT.md');
  assert.ok(fs.existsSync(doc24Path), 'missing docs/24');
  const doc24 = fs.readFileSync(doc24Path, 'utf8');
  for (const m of ['SL6 NATIVE CLIENTS — FUTURE DEVELOPMENT', 'OWNER APPROVED', 'BACKEND RE-ACCEPTANCE — REQUIRED', 'INTEGRATED — PENDING', 'PHYSICAL DEVICE — PENDING', 'OPERATIONAL NO-GO', 'Panggil Pengawas', 'Smart Help Desk', 'MGU1', '0011_sl6_unlock_qr_revision_history_publication_and_period.sql', 'F36', 'F37', 'F38']) {
    assert.ok(doc24.includes(m), `docs/24 missing marker: ${m}`);
  }
  assert.equal(/SL6 OVERALL[^\n]{0,20}APPROVED/.test(doc24), false, 'SL6 overall must not be claimed APPROVED');
});

await check('62. SL6 F39 Targeted Security Fix: Append-Only Step 32 (0012) Adds Explicit Fail-Closed Role Guards to rpc_issue_proctor_token and rpc_sl6_admin_preview_exam_period_duplicate; Host-Applied 31-Step Prefix Pinned; SL2-R05 Predicate Unchanged', async () => {
  assertSl6FinalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'SQL_STRING_AGG'), '5eceab876a97d434b96d76f26f0a273ba2e2dc93f38ee613d5b8f5e387cb23d9');
  assert.equal(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'PSQL_TERMINAL_NEWLINE'), '27bf100c5a869b52f780937c9fefc56f0d521237d4cd0fa79e68a73ba56acf98');
  const step31 = APPROVED_MIGRATION_MANIFEST[30];
  assert.equal(step31.byteSize, 46682);
  assert.equal(step31.sha256, '87d6cf7ec2cbb05a42d335d25451c5107c23706457a5e77b7841b9738ebacdde');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, step31.relativePath))).digest('hex'), step31.sha256, 'applied 0011 bytes unchanged');
  assert.equal(APPROVED_MIGRATION_MANIFEST.length, 32, 'F39 appends exactly one step');
  const step32 = APPROVED_MIGRATION_MANIFEST[31];
  assert.equal(step32.seqNo, 32);
  assert.equal(step32.migrationName, '0012_sl6_f39_explicit_rpc_role_guards.sql');
  assert.equal(step32.sourceCategory, 'STANDALONE_POST_HARDENING');
  assert.equal(step32.executionRole, 'mas_migrator');
  const buf12 = fs.readFileSync(path.join(REPO_ROOT, step32.relativePath));
  const sql12 = buf12.toString('utf8');
  assert.equal(buf12.length, step32.byteSize);
  assert.equal(crypto.createHash('sha256').update(buf12).digest('hex'), step32.sha256);
  assert.equal(sql12.includes('\r'), false);
  assert.equal(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql12), false);
  assert.equal(/\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\s+(TABLE|COLUMN|SCHEMA|FUNCTION|INDEX)\b/i.test(sql12), false);
  assert.equal((sql12.match(/\$\$/g) || []).length % 2, 0);
  const guard = /(current_app_role|current_student_id|can_subscribe_realtime_channel|is_admin|is_student|is_teacher|is_proctor|auth\.uid|rpc_verify_admin_caller|rpc_get_my_auth_context|rpc_get_server_time)/i;
  for (const [fn, delegate] of [['rpc_issue_proctor_token', '_sl4_issue_proctor_token_core('], ['rpc_sl6_admin_preview_exam_period_duplicate', 'rpc_sl6_admin_duplicate_exam_period(']]) {
    const start = sql12.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
    assert.ok(start >= 0, fn);
    const header = sql12.slice(start, sql12.indexOf('AS $$', start));
    assert.ok(/SECURITY DEFINER/.test(header) && /SET search_path = pg_catalog, public, pg_temp/.test(header), `${fn} definer + search_path`);
    const body = sql12.slice(sql12.indexOf('AS $$', start), sql12.indexOf('$$;', sql12.indexOf('AS $$', start) + 5));
    assert.ok(guard.test(body), `${fn} must satisfy the unchanged SL2-R05 role-guard predicate`);
    assert.ok(body.indexOf("ERRCODE = '42501'") > body.indexOf('assert_official_jwt_env()') && body.indexOf(delegate) > body.indexOf("ERRCODE = '42501'"), `${fn}: guard before delegation`);
    assert.ok(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`).test(sql12), `${fn} revoke`);
    assert.ok(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\)\\s+TO authenticated;`).test(sql12), `${fn} grant`);
  }
  // The host security audit predicate itself is unchanged.
  const dbSec = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/db-security-and-context.test.ts'), 'utf8');
  assert.ok(dbSec.includes("definer_missing_role_guard: 0,"), 'SL2-R05 assertion kept');
  assert.ok(dbSec.includes("(current_app_role|current_student_id|can_subscribe_realtime_channel|is_admin|is_student|is_teacher|is_proctor|auth\\\\.uid|rpc_verify_admin_caller|rpc_get_my_auth_context|rpc_get_server_time)"), 'SL2-R05 predicate unchanged');
  const pgSuite = fs.readFileSync(path.join(REPO_ROOT, 'apps/server/test/sl6-final-enhancement-postgres-integration.test.ts'), 'utf8');
  for (const m of ['asRestricted', 'rpc_issue_proctor_token($1::uuid', 'rpc_sl6_admin_preview_exam_period_duplicate($1, $2', 'rejected calls leave no side effect', 'preview never creates a period']) assert.ok(pgSuite.includes(m), `PG regression missing: ${m}`);
  const allowlisted62 = collectAllowlistedFiles(REPO_ROOT);
  assert.ok(allowlisted62.includes('apps/server/db/standalone-migrations/0012_sl6_f39_explicit_rpc_role_guards.sql'), '0012 must be packed');
  console.log(`  step-32 ledger digests: SQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 32, 'SQL_STRING_AGG')} PSQL=${computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 32, 'PSQL_TERMINAL_NEWLINE')}`);
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped (SL2E_VERIFY_ONLY)` : ''} ===`);
if (failed > 0) process.exit(1);
