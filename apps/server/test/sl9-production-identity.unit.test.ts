import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_DB_NAME, PRODUCTION_DB_PORT, validateEnv } from '../src/config/env.js';
import {
  EXPECTED_PROD_BOOTSTRAP_CLUSTER_LABEL,
  EXPECTED_PROD_BOOTSTRAP_PROJECT_LABEL,
  EXPECTED_PROD_DATABASE,
  EXPECTED_PROD_ENVIRONMENT_CLASS,
  EXPECTED_PROD_IDENTITY_CLUSTER_LABEL,
  EXPECTED_PROD_IDENTITY_PROJECT_LABEL,
  EXPECTED_PROD_NATIVE_CLUSTER_NAME,
  EXPECTED_PROD_NATIVE_DATA_DIR,
  EXPECTED_PROD_NATIVE_PROBE_PATH,
  EXPECTED_PROD_NATIVE_SERVICE_UNIT,
  EXPECTED_PROD_PORT,
  EXPECTED_PROD_ROOT_IDENTITY_FILE,
  EXPECTED_PROD_SERVICE_OWNER,
  EXPECTED_SL2_DOCKER_COMPOSE_PROJECT,
  EXPECTED_SL2_DOCKER_CONTAINER_NAME,
  EXPECTED_SL2E_NATIVE_PG_BINARY,
  NATIVE_PRODUCTION_PROFILE,
  NATIVE_STAGING_PROFILE,
  inspectVerifiedNativePg16Cluster,
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
  type QueryableClient,
  type VerifiedNativePg16ClusterIdentity,
} from '../src/db/isolationGuard.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL8_F2_BASELINE_COUNT,
  SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl8F1BaselinePinned,
  assertSl8F2BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL9 successor (ledger 35) - database-enforced PRODUCTION environment identity. Pure unit level (no PostgreSQL): manifest pinning,
 * static SQL contract, production probe profile, runner parameter gate, guard decisions for the production runtime and the production
 * migration runner, production configuration and the production startup gate. Actual PostgreSQL behaviour of step 35 is proven by
 * sl9-production-identity-postgres-integration.test.ts on the host (Stage 06), and the fresh production bootstrap by the owner-run
 * production bootstrap acceptance on the real 16/mas_v4_prod cluster.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const MIG15 = '0015_sl9_database_enforced_production_environment_identity.sql';
const sql15 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG15), 'utf8');
const SYSID = '7713999999999999999';

describe('SL9 ledger 35 - manifest and static SQL contract', () => {
  it('appends step 35 with matching bytes; steps 1..34 stay pinned to the host-accepted ledger 34 (and 1..33 to ledger 33)', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(35);
    expect(HISTORICAL_SL8_F2_BASELINE_COUNT).toBe(34);
    assertSl8F1BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl8F2BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 34, 'SQL_STRING_AGG')).toBe(SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 34, 'PSQL_TERMINAL_NEWLINE')).toBe(SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    expect(SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL).toBe('f3a50ff2277192106528df788a76667b9163ea982275c12919f3723ab15b36bd');
    const step35 = APPROVED_MIGRATION_MANIFEST[34]!;
    expect(step35).toMatchObject({ seqNo: 35, migrationName: MIG15, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator', approvalClassification: 'APPROVED_STANDALONE' });
    const buf = fs.readFileSync(path.join(repoRoot, step35.relativePath));
    expect(buf.length).toBe(step35.byteSize);
    expect(sha(buf)).toBe(step35.sha256);
    expect(APPROVED_MIGRATION_MANIFEST[33]!.sha256).toBe('8a85152ef8abc4dc844b6059ed1a2b4f801993de66f61be7b545602eb293d8c3');
  });

  it('any edit of an accepted step (1..34) or a truncated ledger fails closed; append-only stays possible', () => {
    for (const idx of [0, 2, 29, 32, 33]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === idx ? { ...m, sha256: '0'.repeat(64) } : m));
      expect(() => assertSl8F2BaselinePinned(tampered), `step ${idx + 1}`).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    }
    expect(() => assertSl8F2BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 33))).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
    const appended = [...APPROVED_MIGRATION_MANIFEST, { ...APPROVED_MIGRATION_MANIFEST[34]!, seqNo: APPROVED_MIGRATION_MANIFEST.length + 1, migrationName: '0099_future.sql' }];
    expect(() => assertSl8F2BaselinePinned(appended)).not.toThrow();
  });

  it('step 35 touches ONLY the identity marker: three classes, production invariants, binding trigger, immutability, guarded update, self-check', () => {
    const code = sql15.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(code).not.toMatch(/\b(DELETE\s+FROM|TRUNCATE\s+(TABLE\s+)?[a-z]|DROP\s+TABLE|DROP\s+SCHEMA|ALTER\s+ROLE|GRANT\s+[A-Z, ]+\s+TO)\b/i);
    const touched = [...code.matchAll(/\b(?:ALTER TABLE|UPDATE|ON)\s+([a-z_]+\.[a-z_]+)/gi)].map((m) => m[1]);
    expect(new Set(touched)).toEqual(new Set(['mas_meta.environment_identity']));
    expect(code).toContain("CHECK (environment_class IN ('MAS_V4_SL2_ISOLATED_DEV', 'MAS_V4_SL2_DISPOSABLE_TEST', 'MAS_V4_PRODUCTION'))");
    expect(code).toMatch(/environment_class <> 'MAS_V4_PRODUCTION'\s+OR \(\s+database_name = 'mas_v4_prod'\s+AND allow_synthetic_fixtures = FALSE\s+AND compose_project = 'mas-v4-prod-native'\s+AND container_name = '16\/mas_v4_prod'/);
    expect(code).toContain("current_database() = 'mas_v4_prod' AND COALESCE(current_setting('cluster_name', true), '') = '16/mas_v4_prod'");
    expect(code).toMatch(/BEFORE INSERT OR UPDATE OR DELETE ON mas_meta\.environment_identity/);
    expect(code).toMatch(/BEFORE TRUNCATE ON mas_meta\.environment_identity/);
    expect(code).toContain('SL9_PRODUCTION_IDENTITY_IMMUTABLE');
    expect(code).toContain('SL9_PRODUCTION_DATABASE_OUTSIDE_PRODUCTION_CLUSTER');
    // the final production identity is written ONLY in mas_v4_prod of cluster 16/mas_v4_prod; staging rows are never updated
    const upd = code.slice(code.indexOf('UPDATE mas_meta.environment_identity'), code.indexOf('-- 5.') > 0 ? code.indexOf('-- 5.') : undefined);
    expect(upd).toMatch(/WHERE singleton_id = 1\s+AND database_name = 'mas_v4_prod'\s+AND current_database\(\) = 'mas_v4_prod'\s+AND COALESCE\(current_setting\('cluster_name', true\), ''\) = '16\/mas_v4_prod'/);
    // no change to the staging semantic: the staging classes are neither renamed nor restricted by the trigger
    expect(code).not.toMatch(/MAS_V4_SL2_(ISOLATED_DEV|DISPOSABLE_TEST)'\s*THEN\s+RAISE/);
  });
});

function productionProbe(overrides: Record<string, unknown> = {}): (args: readonly string[]) => string {
  const payload = {
    provider: 'NATIVE_PG16_PRODUCTION',
    hostname: 'cbtmlati',
    osId: 'ubuntu',
    osVersionId: '22.04',
    arch: 'x86_64',
    pgBinaryPath: EXPECTED_SL2E_NATIVE_PG_BINARY,
    pgBinaryVersion: '16.16 (Ubuntu 16.16-1.pgdg22.04+1)',
    clusterName: EXPECTED_PROD_NATIVE_CLUSTER_NAME,
    serviceUnit: EXPECTED_PROD_NATIVE_SERVICE_UNIT,
    serviceActive: true,
    serviceUser: 'postgres',
    canonicalDataDir: EXPECTED_PROD_NATIVE_DATA_DIR,
    dataDirOwner: 'postgres:postgres',
    dataDirMode: '0700',
    postmasterPid: 5310,
    postmasterCmdline: `${EXPECTED_SL2E_NATIVE_PG_BINARY} -D ${EXPECTED_PROD_NATIVE_DATA_DIR} -c config_file=/etc/postgresql/16/mas_v4_prod/postgresql.conf`,
    liveListenAddresses: '127.0.0.1',
    livePort: EXPECTED_PROD_PORT,
    liveDataDirectory: EXPECTED_PROD_NATIVE_DATA_DIR,
    probeViaUnixSocket: true,
    probeInetServerPort: null,
    actualListeners: [{ localAddress: '127.0.0.1', port: EXPECTED_PROD_PORT, pid: 5310, process: 'postgres' }],
    listenHost: '127.0.0.1',
    listenPort: EXPECTED_PROD_PORT,
    productionOwner: EXPECTED_PROD_SERVICE_OWNER,
    officialDataTarget: true,
    forbidOfficialSchoolData: false,
    clusterSystemIdentifier: SYSID,
    rootIdentityFile: EXPECTED_PROD_ROOT_IDENTITY_FILE,
    rootIdentityOwner: 'root:root',
    rootIdentityMode: '0644',
    rootIdentityClusterSysId: SYSID,
    ...overrides,
  };
  return (args) => {
    if (args.length > 0) throw new Error('the production probe is fixed-input');
    return JSON.stringify(payload);
  };
}

describe('SL9 production native cluster profile (probe evidence)', () => {
  it('the production profile is the approved separate cluster; the staging profile keeps the accepted values', () => {
    expect(NATIVE_PRODUCTION_PROFILE).toMatchObject({ provider: 'NATIVE_PG16_PRODUCTION', clusterName: '16/mas_v4_prod', port: 5432, owner: 'masv4', probePath: EXPECTED_PROD_NATIVE_PROBE_PATH, rootIdentityFile: '/etc/mas-v4/prod-cluster-identity.json' });
    expect(NATIVE_STAGING_PROFILE).toMatchObject({ provider: 'NATIVE_PG16_STAGING', clusterName: '16/mas_v4_staging', port: 55432, owner: 'masv4-staging' });
    expect(EXPECTED_PROD_DATABASE).toBe(PRODUCTION_DB_NAME);
    expect(EXPECTED_PROD_PORT).toBe(PRODUCTION_DB_PORT);
    expect(resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'NATIVE_PG16_PRODUCTION' })).toBe('NATIVE_PG16_PRODUCTION');
    expect(() => resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'PRODUCTION' })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CLUSTER_PROVIDER' }));
  });

  it('accepts ONLY the production probe identity under the production profile', () => {
    const id = inspectVerifiedNativePg16Cluster({ profile: NATIVE_PRODUCTION_PROFILE, nativeRunner: productionProbe() });
    expect(id).toMatchObject({ provider: 'NATIVE_PG16_PRODUCTION', clusterName: '16/mas_v4_prod', listenPort: 5432, productionOwner: 'masv4', officialDataTarget: true, forbidOfficialSchoolData: false, clusterSystemIdentifier: SYSID });
  });

  it.each([
    ['a staging probe identity', { provider: 'NATIVE_PG16_STAGING' }, 'NATIVE_CLUSTER_IDENTITY_MISMATCH'],
    ['the staging cluster name', { clusterName: '16/mas_v4_staging' }, 'NATIVE_CLUSTER_IDENTITY_MISMATCH'],
    ['the staging owner instead of the production account', { productionOwner: 'masv4-staging' }, 'NATIVE_CLUSTER_IDENTITY_MISMATCH'],
    ['an official-data-forbidden (staging) marker', { forbidOfficialSchoolData: true }, 'NATIVE_CLUSTER_IDENTITY_MISMATCH'],
    ['no explicit official-data target', { officialDataTarget: false }, 'NATIVE_CLUSTER_IDENTITY_MISMATCH'],
    ['the staging port', { livePort: 55432 }, 'NATIVE_ENDPOINT_BINDING_UNSAFE'],
    ['a root identity record of another cluster', { rootIdentityClusterSysId: '7713288977601461393' }, 'NATIVE_ROOT_IDENTITY_MISMATCH'],
    ['a writable root identity record', { rootIdentityMode: '0666' }, 'NATIVE_ROOT_IDENTITY_MISMATCH'],
  ])('rejects %s', (_label, overrides, code) => {
    expect(() => inspectVerifiedNativePg16Cluster({ profile: NATIVE_PRODUCTION_PROFILE, nativeRunner: productionProbe(overrides) })).toThrow(expect.objectContaining({ code }));
  });

  it('the staging profile (default) rejects a production probe identity', () => {
    expect(() => inspectVerifiedNativePg16Cluster({ nativeRunner: productionProbe({ livePort: 55432, listenPort: 55432, actualListeners: [{ localAddress: '127.0.0.1', port: 55432, pid: 5310 }] }) })).toThrow(expect.objectContaining({ code: 'NATIVE_CLUSTER_IDENTITY_MISMATCH' }));
  });
});

describe('SL9 runner parameter gate (before any filesystem, cluster or database access)', () => {
  const base = { host: '127.0.0.1', bootstrapPassword: 'x', migratorPassword: 'x', runtimePassword: 'x', maintenancePassword: 'x', migrationsDir: path.join(os.tmpdir(), 'mas-v4-sl9-nonexistent-migrations'), standaloneMigrationsDir: path.join(os.tmpdir(), 'mas-v4-sl9-nonexistent-migrations') };
  it.each([
    ['production provider without explicit authorization', { clusterProvider: 'NATIVE_PG16_PRODUCTION' as const, port: 5432, database: 'mas_v4_prod' }, 'PRODUCTION_MIGRATION_NOT_AUTHORIZED'],
    ['production provider on the staging port', { clusterProvider: 'NATIVE_PG16_PRODUCTION' as const, productionMigrationAuthorized: true, port: 55432, database: 'mas_v4_prod' }, 'UNAPPROVED_DB_PORT'],
    ['production provider on a staging database', { clusterProvider: 'NATIVE_PG16_PRODUCTION' as const, productionMigrationAuthorized: true, port: 5432, database: 'mas_v4_sl2_dev' }, 'UNAPPROVED_TARGET_DATABASE'],
    ['production provider on another database name', { clusterProvider: 'NATIVE_PG16_PRODUCTION' as const, productionMigrationAuthorized: true, port: 5432, database: 'mas_v4_prod2' }, 'UNAPPROVED_TARGET_DATABASE'],
    ['staging provider on the production database', { clusterProvider: 'NATIVE_PG16_STAGING' as const, port: 55432, database: 'mas_v4_prod' }, 'UNAPPROVED_TARGET_DATABASE'],
    ['staging provider on the production port', { clusterProvider: 'NATIVE_PG16_STAGING' as const, port: 5432, database: 'mas_v4_sl2_dev' }, 'UNAPPROVED_DB_PORT'],
    ['production authorization with the staging provider', { clusterProvider: 'NATIVE_PG16_STAGING' as const, productionMigrationAuthorized: true, port: 55432, database: 'mas_v4_sl2_dev' }, 'PRODUCTION_FLAG_WITHOUT_PRODUCTION_PROVIDER'],
    ['production authorization with the Docker provider', { clusterProvider: 'DOCKER_SL2' as const, productionMigrationAuthorized: true, port: 55432, database: 'mas_v4_sl2_dev' }, 'PRODUCTION_FLAG_WITHOUT_PRODUCTION_PROVIDER'],
    ['a non-loopback production host', { clusterProvider: 'NATIVE_PG16_PRODUCTION' as const, productionMigrationAuthorized: true, host: '10.2.0.5', port: 5432, database: 'mas_v4_prod' }, 'NON_LOOPBACK_HOST_FORBIDDEN'],
  ])('rejects %s', async (_label, opts, code) => {
    await expect(runStandaloneMigrations({ ...base, ...opts })).rejects.toMatchObject({ code });
  });

  it('the exact authorized production target passes the gate (and then stops at the next deterministic check, no database contact)', async () => {
    await expect(runStandaloneMigrations({ ...base, clusterProvider: 'NATIVE_PG16_PRODUCTION', productionMigrationAuthorized: true, port: 5432, database: 'mas_v4_prod' })).rejects.toMatchObject({ code: 'MIGRATIONS_DIR_MISSING' });
  });
});

interface MockState {
  dbName: string;
  clusterName?: string;
  row?: Record<string, unknown> | null;
  step35Applied?: boolean;
  observed?: string[];
}
function mockClient(s: MockState): QueryableClient {
  const row = s.row === undefined ? productionRow() : s.row;
  return {
    query: (async (sql: string) => {
      s.observed?.push(sql);
      if (sql.includes("current_setting('application_name', true) AS prev_app")) return { rows: [{ prev_app: '' }] };
      if (sql.includes("set_config('application_name'")) return { rows: [] };
      if (sql.includes('pg_control_system()')) return { rows: [{ ver_num: 160016, db_name: s.dbName, srv_addr: '127.0.0.1', srv_port: 5432, backend_pid: 7001, pg_sysid: SYSID }] };
      if (sql.includes("to_regclass('mas_meta.environment_identity')")) return { rows: [{ ver_num: 160016, db_name: s.dbName, srv_port: 5432, id_tbl: row ? 'mas_meta.environment_identity' : null, mig_tbl: 'mas_meta.schema_migrations', public_table_count: 30 }] };
      if (sql.includes("current_setting('cluster_name', true)")) return { rows: [{ cluster_name: s.clusterName ?? '16/mas_v4_prod' }] };
      if (sql.includes('FROM mas_meta.environment_identity')) return { rows: row ? [row] : [] };
      if (sql.includes('FROM mas_meta.schema_migrations WHERE seq_no >=')) return { rows: [{ applied: s.step35Applied ?? true }] };
      throw new Error(`unexpected SQL in the SL9 unit mock: ${sql.slice(0, 80)}`);
    }) as unknown as QueryableClient['query'],
  } as QueryableClient;
}
function productionRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { singleton_id: 1, environment_class: EXPECTED_PROD_ENVIRONMENT_CLASS, compose_project: EXPECTED_PROD_IDENTITY_PROJECT_LABEL, container_name: EXPECTED_PROD_IDENTITY_CLUSTER_LABEL, pg_major_version: 16, database_name: 'mas_v4_prod', allow_synthetic_fixtures: false, ...over };
}
// SL9-F1 successor: the production bootstrap variant 0003p writes production-bootstrap labels into the transitional row (never staging labels)
function transitionalRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { singleton_id: 1, environment_class: 'MAS_V4_SL2_ISOLATED_DEV', compose_project: EXPECTED_PROD_BOOTSTRAP_PROJECT_LABEL, container_name: EXPECTED_PROD_BOOTSTRAP_CLUSTER_LABEL, pg_major_version: 16, database_name: 'mas_v4_prod', allow_synthetic_fixtures: false, ...over };
}
const prodIdentity = (): VerifiedNativePg16ClusterIdentity => inspectVerifiedNativePg16Cluster({ profile: NATIVE_PRODUCTION_PROFILE, nativeRunner: productionProbe() });
const prodBinding = (dbName = 'mas_v4_prod') => ({
  nativeClusterBinding: { host: '127.0.0.1', port: 5432, expectedDatabase: dbName, nativeCluster: prodIdentity(), profile: NATIVE_PRODUCTION_PROFILE, nativeRunner: productionProbe(), verifyBackendProcessParent: () => true, activityVerifier: () => 1 },
});

describe('SL9 guard - production runtime readiness (no cluster binding)', () => {
  it('accepts mas_v4_prod ONLY with the final production identity in cluster 16/mas_v4_prod', async () => {
    const t = await verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod' }), { requireIdentityMarker: true, expectedEnvironment: 'PRODUCTION' });
    expect(t).toMatchObject({ environmentClass: 'MAS_V4_PRODUCTION', allowSyntheticFixtures: false, databaseName: 'mas_v4_prod' });
    expect(t.productionBootstrapTransitional).toBeUndefined();
  });
  it.each([
    ['the staging cluster (wrong cluster)', { clusterName: '16/mas_v4_staging' }, 'PRODUCTION_CLUSTER_MISMATCH'],
    ['the transitional step-3 row (bootstrap not finished)', { row: transitionalRow(), step35Applied: false }, 'PRODUCTION_IDENTITY_NOT_ESTABLISHED'],
    ['a production row that allows synthetic fixtures', { row: productionRow({ allow_synthetic_fixtures: true }) }, 'IDENTITY_MARKER_INCONSISTENT'],
    ['a production row with staging labels', { row: productionRow({ compose_project: EXPECTED_SL2_DOCKER_COMPOSE_PROJECT }) }, 'IDENTITY_MARKER_MISMATCH'],
    ['a missing identity marker', { row: null }, 'IDENTITY_MARKER_MISSING'],
  ])('rejects %s', async (_l, over, code) => {
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', ...over }), { requireIdentityMarker: true, expectedEnvironment: 'PRODUCTION' })).rejects.toMatchObject({ code });
  });
  it('the production runtime rejects staging databases; a non-production runtime rejects the production database', async () => {
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_sl2_dev' }), { requireIdentityMarker: true, expectedEnvironment: 'PRODUCTION' })).rejects.toMatchObject({ code: 'PRODUCTION_RUNTIME_TARGET_MISMATCH' });
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_sl2_test_run_0a0b0c0d0e0f' }), { requireIdentityMarker: true, expectedEnvironment: 'PRODUCTION' })).rejects.toMatchObject({ code: 'PRODUCTION_RUNTIME_TARGET_MISMATCH' });
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod' }), { requireIdentityMarker: true, expectedEnvironment: 'NON_PRODUCTION' })).rejects.toMatchObject({ code: 'PRODUCTION_TARGET_UNVERIFIED' });
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod' }), { requireIdentityMarker: true })).rejects.toMatchObject({ code: 'PRODUCTION_TARGET_UNVERIFIED' });
  });
  it('synthetic fixtures are never allowed on the production database', async () => {
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod' }), { requireDisposableTestDb: true, expectedEnvironment: 'PRODUCTION' })).rejects.toMatchObject({ code: 'DISPOSABLE_TEST_DB_REQUIRED' });
  });
  it('staging databases keep the exact previous path (no production query is issued)', async () => {
    const observed: string[] = [];
    const devRow = { singleton_id: 1, environment_class: 'MAS_V4_SL2_ISOLATED_DEV', compose_project: EXPECTED_SL2_DOCKER_COMPOSE_PROJECT, container_name: EXPECTED_SL2_DOCKER_CONTAINER_NAME, pg_major_version: 16, database_name: 'mas_v4_sl2_dev', allow_synthetic_fixtures: false };
    const t = await verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_sl2_dev', row: devRow, observed }), { requireIdentityMarker: true, expectedEnvironment: 'NON_PRODUCTION' });
    expect(t.environmentClass).toBe('MAS_V4_SL2_ISOLATED_DEV');
    expect(observed.some((q) => q.includes('cluster_name') || q.includes('seq_no >='))).toBe(false);
  });
});

describe('SL9 guard - production migration runner (production cluster binding)', () => {
  it('accepts the transitional step-3 row ONLY for the production runner and ONLY before step 35', async () => {
    const t = await verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', row: transitionalRow(), step35Applied: false }), { bootstrapMode: 'EXISTING_DATABASE', allowProductionBootstrapTransitional: true, ...prodBinding() });
    expect(t).toMatchObject({ productionBootstrapTransitional: true, allowSyntheticFixtures: false });
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', row: transitionalRow(), step35Applied: true }), { bootstrapMode: 'EXISTING_DATABASE', allowProductionBootstrapTransitional: true, ...prodBinding() })).rejects.toMatchObject({ code: 'PRODUCTION_IDENTITY_NOT_ESTABLISHED' });
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', row: transitionalRow(), step35Applied: false }), { bootstrapMode: 'EXISTING_DATABASE', ...prodBinding() })).rejects.toMatchObject({ code: 'PRODUCTION_IDENTITY_NOT_ESTABLISHED' });
    // SL9-F1: a transitional row carrying STAGING labels in mas_v4_prod (the original step 23) is refused even for the production runner
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', row: transitionalRow({ compose_project: EXPECTED_SL2_DOCKER_COMPOSE_PROJECT, container_name: EXPECTED_SL2_DOCKER_CONTAINER_NAME }), step35Applied: false }), { bootstrapMode: 'EXISTING_DATABASE', allowProductionBootstrapTransitional: true, ...prodBinding() })).rejects.toMatchObject({ code: 'IDENTITY_MARKER_MISMATCH' });
    // a transitional row that allows synthetic fixtures is never accepted
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod', row: transitionalRow({ allow_synthetic_fixtures: true }), step35Applied: false }), { bootstrapMode: 'EXISTING_DATABASE', allowProductionBootstrapTransitional: true, ...prodBinding() })).rejects.toMatchObject({ code: 'PRODUCTION_IDENTITY_NOT_ESTABLISHED' });
  });
  it('the final verification after a complete bootstrap returns the production identity', async () => {
    const t = await verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_prod' }), { bootstrapMode: 'EXISTING_DATABASE', ...prodBinding() });
    expect(t).toMatchObject({ environmentClass: 'MAS_V4_PRODUCTION', allowSyntheticFixtures: false });
    expect(t.nativeCluster?.provider).toBe('NATIVE_PG16_PRODUCTION');
  });
  it('a production binding never targets a staging database (cross-environment rejection)', async () => {
    await expect(verifyIsolatedPostgres16Target(mockClient({ dbName: 'mas_v4_sl2_dev' }), { bootstrapMode: 'EXISTING_DATABASE', ...prodBinding('mas_v4_sl2_dev') })).rejects.toMatchObject({ code: 'PRODUCTION_PROVIDER_TARGET_MISMATCH' });
  });
});

describe('SL9 production configuration and startup gate', () => {
  const prodEnv = {
    NODE_ENV: 'production', MAS_SERVER_HOST: '127.0.0.1', MAS_SERVER_PORT: '3310', MAS_PUBLIC_ORIGIN: 'https://assessment.example.invalid',
    MAS_DB_HOST: '127.0.0.1', MAS_DB_PORT: '5432', MAS_DB_NAME: 'mas_v4_prod', MAS_DB_RUNTIME_USER: 'mas_app_runtime', MAS_DB_RUNTIME_PASSWORD: 'Rt9q-unit-test-only-runtime-value-Zx',
    MAS_JWT_SECRET: 'unit-test-only-jwt-value-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', MAS_COOKIE_SECRET: 'unit-test-only-cookie-value-bbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    MAS_MEDIA_ROOT: '/var/lib/mas-v4-media',
  };
  it('production configuration targets ONLY mas_v4_prod on 5432', () => {
    expect(validateEnv(prodEnv)).toMatchObject({ nodeEnv: 'production' });
    expect(() => validateEnv({ ...prodEnv, MAS_DB_NAME: 'mas_v4_sl2_dev' })).toThrow(/MAS_DB_NAME=mas_v4_prod/);
    expect(() => validateEnv({ ...prodEnv, MAS_DB_PORT: '55432' })).toThrow(/MAS_DB_PORT=5432/);
  });
  it('the production server refuses to listen until /readyz proves the final production identity', () => {
    const src = fs.readFileSync(path.join(serverRoot, 'src/server.ts'), 'utf8');
    const gate = src.indexOf("if (config.nodeEnv === 'production') {");
    expect(gate).toBeGreaterThan(0);
    expect(src.indexOf("app.inject({ method: 'GET', url: '/readyz' })", gate)).toBeGreaterThan(gate);
    expect(src.indexOf('await app.listen(')).toBeGreaterThan(gate);
    const app = fs.readFileSync(path.join(serverRoot, 'src/app.ts'), 'utf8');
    expect(app).toContain("expectedEnvironment: config.nodeEnv === 'production' ? 'PRODUCTION' : 'NON_PRODUCTION'");
  });
});
