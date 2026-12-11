import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import {
  createVerifiedDisposableTestDatabase,
  dropVerifiedDisposableTestDatabase,
  generateRunScopedDisposableTestDbName,
  isDisposableTestDbOwnedByCurrentRun,
} from '../src/db/disposableTestDb.js';
import {
  DbIsolationError,
  EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
  EXPECTED_SL2_DOCKER_COMPOSE_PROJECT,
  EXPECTED_SL2_DOCKER_CONTAINER_NAME,
  EXPECTED_SL2_DOCKER_IMAGE_DIGEST,
  EXPECTED_SL2_DOCKER_VOLUME_NAME,
  assertNoSyntheticContamination,
  inspectVerifiedNativePg16Cluster,
  inspectVerifiedSl2DockerCluster,
  resolveConfiguredClusterProvider,
  verifyConnectionBoundToDockerCluster,
  verifyConnectionBoundToNativeCluster,
  verifyIsolatedPostgres16Target,
  verifyNoSyntheticContamination,
  type DockerCommandRunner,
  type QueryableClient,
} from '../src/db/isolationGuard.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL2_BASELINE_COUNT,
  HISTORICAL_SL2_BASELINE_MANIFEST,
  HISTORICAL_SL3_BASELINE_COUNT,
  HISTORICAL_SL3_BASELINE_MANIFEST,
  assertHistoricalBaselinePinned,
  assertSl3BaselinePinned,
  MigrationManifestError,
  verifyDatabaseLedgerAgainstManifest,
  verifyFilesystemMigrationsAgainstManifest,
} from '../src/db/migrationManifest.js';
import {
  MIGRATION_ADVISORY_LOCK_KEY_1,
  MIGRATION_ADVISORY_LOCK_KEY_2,
  MigrationRunnerError,
  runStandaloneMigrations,
} from '../src/scripts/migrate.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, ent.name);
    const destPath = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function makeFakeDockerRunner(overrides?: {
  containerName?: string;
  project?: string;
  service?: string;
  running?: boolean;
  health?: string;
  volumeName?: string;
  hostIp?: string;
  hostPort?: string;
  configImage?: string;
  repoDigests?: string[];
  systemIdentifier?: string;
  activityCount?: string;
}): DockerCommandRunner {
  return (args: readonly string[]): string => {
    if (args[0] === 'inspect') {
      return JSON.stringify([
        {
          Id: 'bf352aee4ac60123456789abcdef0123456789abcdef0123456789abcdef0123',
          Name: `/${overrides?.containerName ?? EXPECTED_SL2_DOCKER_CONTAINER_NAME}`,
          Image: 'sha256:75adc2a65806c96bc0e59030230bfe3f1c1b0d6d8f8181a8913e2b8b53bdc166',
          Config: {
            Image: overrides?.configImage ?? `postgres:16@${EXPECTED_SL2_DOCKER_IMAGE_DIGEST}`,
            Labels: {
              'com.docker.compose.project': overrides?.project ?? EXPECTED_SL2_DOCKER_COMPOSE_PROJECT,
              'com.docker.compose.service': overrides?.service ?? EXPECTED_SL2_DOCKER_CONTAINER_NAME,
              'mas.v4.stage': 'SL2',
              'mas.v4.isolation.class': 'MAS_V4_SL2_ISOLATED_PG16',
            },
          },
          State: {
            Status: (overrides?.running ?? true) ? 'running' : 'exited',
            Running: overrides?.running ?? true,
            Health: { Status: overrides?.health ?? 'healthy' },
          },
          Mounts: [
            {
              Type: 'volume',
              Name: overrides?.volumeName ?? EXPECTED_SL2_DOCKER_VOLUME_NAME,
              Destination: '/var/lib/postgresql/data',
            },
          ],
          NetworkSettings: {
            Ports: {
              '5432/tcp': [
                {
                  HostIp: overrides?.hostIp ?? '127.0.0.1',
                  HostPort: overrides?.hostPort ?? String(ISOLATED_SL2_DB_PORT),
                },
              ],
            },
          },
        },
      ]);
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return JSON.stringify([
        {
          RepoDigests: overrides?.repoDigests ?? [`postgres@${EXPECTED_SL2_DOCKER_IMAGE_DIGEST}`],
        },
      ]);
    }
    if (args[0] === 'exec' && args[2] === 'pg_controldata') {
      return `Database system identifier:           ${overrides?.systemIdentifier ?? '7712872515133902886'}\n`;
    }
    if (args[0] === 'exec' && args[2] === 'psql') {
      return `${overrides?.activityCount ?? '1'}\n`;
    }
    throw new Error(`Unexpected fake docker call: ${args.join(' ')}`);
  };
}

describe('SL2-R03, SL2-R04 & SL2-R04A: Actual Docker Cluster Identity Binding, Safe Disposable DBs & Immutable Manifest', () => {
  const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD ?? '';
  const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD ?? '';
  const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD ?? process.env.MAS_DB_RUNTIME_PASSWORD ?? '';
  const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD ?? '';

  const createdDbsToClean: string[] = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-v4-sl2-manifest-'));
  const clusterProvider = resolveConfiguredClusterProvider();

  const buildTargetBinding = (expectedDatabase: string) =>
    clusterProvider === 'NATIVE_PG16_STAGING'
      ? {
          nativeClusterBinding: {
            host: '127.0.0.1',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase,
          },
        }
      : {
          dockerClusterBinding: {
            host: '127.0.0.1',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase,
          },
        };

  beforeAll(() => {
    const devCfg = validateEnv({
      ...process.env,
      NODE_ENV: 'test',
      MAS_DB_NAME: 'mas_v4_sl2_dev',
    });
    expect(devCfg.db.port).toBe(ISOLATED_SL2_DB_PORT);
  });

  afterAll(async () => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    for (const dbName of [...createdDbsToClean]) {
      if (isDisposableTestDbOwnedByCurrentRun(dbName)) {
        await dropVerifiedDisposableTestDatabase({
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          bootstrapPassword,
          databaseName: dbName,
        }).catch(() => undefined);
      }
    }
  });

  it('SL2-R04A / SL2E-R03 (1–5): verifies live cluster identity & rejects wrong identity, PG version, host/port, and DB', async () => {
    // 1. Correct isolated live cluster accepted (Native PG16 Staging or Docker SL2)
    let liveSysId: string;
    let liveDockerCluster: ReturnType<typeof inspectVerifiedSl2DockerCluster> | undefined;
    let liveNativeCluster: ReturnType<typeof inspectVerifiedNativePg16Cluster> | undefined;

    if (clusterProvider === 'NATIVE_PG16_STAGING') {
      liveNativeCluster = inspectVerifiedNativePg16Cluster();
      expect(liveNativeCluster.clusterName).toBe(EXPECTED_SL2E_NATIVE_CLUSTER_NAME);
      expect(liveNativeCluster.listenHost).toBe('127.0.0.1');
      expect(liveNativeCluster.listenPort).toBe(ISOLATED_SL2_DB_PORT);
      expect(liveNativeCluster.serviceActive).toBe(true);
      expect(liveNativeCluster.clusterSystemIdentifier).toMatch(/^\d+$/);
      liveSysId = liveNativeCluster.clusterSystemIdentifier;
    } else {
      liveDockerCluster = inspectVerifiedSl2DockerCluster();
      expect(liveDockerCluster.composeProject).toBe(EXPECTED_SL2_DOCKER_COMPOSE_PROJECT);
      expect(liveDockerCluster.containerName).toBe(EXPECTED_SL2_DOCKER_CONTAINER_NAME);
      expect(liveDockerCluster.imageDigest).toBe(EXPECTED_SL2_DOCKER_IMAGE_DIGEST);
      expect(liveDockerCluster.volumeName).toBe(EXPECTED_SL2_DOCKER_VOLUME_NAME);
      expect(liveDockerCluster.hostIp).toBe('127.0.0.1');
      expect(liveDockerCluster.hostPort).toBe(ISOLATED_SL2_DB_PORT);
      expect(liveDockerCluster.clusterSystemIdentifier).toMatch(/^\d+$/);
      liveSysId = liveDockerCluster.clusterSystemIdentifier;
    }

    // 2. Wrong Docker identity rejected (project, digest, volume, non-loopback bind, stopped/unhealthy)
    expect(() =>
      inspectVerifiedSl2DockerCluster({ dockerRunner: makeFakeDockerRunner({ project: 'multiplecorp' }) })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedSl2DockerCluster({
        dockerRunner: makeFakeDockerRunner({
          configImage: 'postgres:16',
          repoDigests: ['postgres@sha256:0000000000000000000000000000000000000000000000000000000000000000'],
        }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedSl2DockerCluster({ dockerRunner: makeFakeDockerRunner({ volumeName: 'other_pg_data' }) })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedSl2DockerCluster({ dockerRunner: makeFakeDockerRunner({ hostIp: '0.0.0.0' }) })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedSl2DockerCluster({ dockerRunner: makeFakeDockerRunner({ running: false }) })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedSl2DockerCluster({ dockerRunner: makeFakeDockerRunner({ health: 'unhealthy' }) })
    ).toThrowError(DbIsolationError);

    // 2b. Live TCP connection spoofing (mismatched system_identifier or missing verified pg_stat_activity session)
    const maintDev = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'mas_v4_sl2_dev',
      user: 'mas_maintenance',
      password: maintenancePassword,
    });
    await maintDev.connect();
    try {
      if (liveNativeCluster) {
        const bound = await verifyConnectionBoundToNativeCluster(maintDev, {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'mas_v4_sl2_dev',
          nativeCluster: liveNativeCluster,
        });
        expect(bound.clusterSystemIdentifier).toBe(liveSysId);
        expect(bound.backendPid).toBeGreaterThan(0);

        await expect(
          verifyConnectionBoundToNativeCluster(maintDev, {
            host: '203.0.113.64',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase: 'mas_v4_sl2_dev',
            nativeCluster: liveNativeCluster,
          })
        ).rejects.toMatchObject({ code: 'NON_LOOPBACK_HOST_FORBIDDEN' });

        await expect(
          verifyConnectionBoundToNativeCluster(maintDev, {
            host: '127.0.0.1',
            port: 5432,
            expectedDatabase: 'mas_v4_sl2_dev',
            nativeCluster: liveNativeCluster,
          })
        ).rejects.toMatchObject({ code: 'UNAPPROVED_DB_PORT' });

        await expect(
          verifyConnectionBoundToNativeCluster(maintDev, {
            host: '127.0.0.1',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase: 'uas_production_db',
            nativeCluster: liveNativeCluster,
          })
        ).rejects.toMatchObject({ code: 'TARGET_DATABASE_MISMATCH' });
      } else {
        const bound = await verifyConnectionBoundToDockerCluster(maintDev, {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'mas_v4_sl2_dev',
          dockerCluster: liveDockerCluster!,
        });
        expect(bound.clusterSystemIdentifier).toBe(liveSysId);
        expect(bound.backendPid).toBeGreaterThan(0);

        // 4. Wrong host or port rejected
        await expect(
          verifyConnectionBoundToDockerCluster(maintDev, {
            host: '203.0.113.64',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase: 'mas_v4_sl2_dev',
            dockerCluster: liveDockerCluster!,
          })
        ).rejects.toMatchObject({ code: 'NON_LOOPBACK_HOST_FORBIDDEN' });

        await expect(
          verifyConnectionBoundToDockerCluster(maintDev, {
            host: '127.0.0.1',
            port: 5432,
            expectedDatabase: 'mas_v4_sl2_dev',
            dockerCluster: liveDockerCluster!,
          })
        ).rejects.toMatchObject({ code: 'UNAPPROVED_DB_PORT' });

        // 5. Wrong database name rejected
        await expect(
          verifyConnectionBoundToDockerCluster(maintDev, {
            host: '127.0.0.1',
            port: ISOLATED_SL2_DB_PORT,
            expectedDatabase: 'uas_production_db',
            dockerCluster: liveDockerCluster!,
          })
        ).rejects.toMatchObject({ code: 'TARGET_DATABASE_MISMATCH' });
      }

      // Spoofed/different PG cluster sysid rejected
      await expect(
        verifyConnectionBoundToDockerCluster(maintDev, {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'mas_v4_sl2_dev',
          dockerRunner: makeFakeDockerRunner({ systemIdentifier: '9999999999999999999' }),
        })
      ).rejects.toMatchObject({ code: 'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH' });

      // Different PG instance with same DB name & sysid but absent from verified container pg_stat_activity -> rejected
      await expect(
        verifyConnectionBoundToDockerCluster(maintDev, {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'mas_v4_sl2_dev',
          dockerRunner: makeFakeDockerRunner({
            systemIdentifier: liveSysId,
            activityCount: '0',
          }),
        })
      ).rejects.toMatchObject({ code: 'CLUSTER_CONNECTION_BINDING_FAILED' });
    } finally {
      await maintDev.end();
    }

    // 3. Wrong PostgreSQL major version (e.g. native host PG 18 -> 180001) rejected fail-closed
    const fakePg18Client: QueryableClient = {
      query: (async (sql: string) => {
        if (sql.includes('pg_control_system')) {
          return {
            rows: [
              {
                ver_num: 180001,
                db_name: 'mas_v4_sl2_dev',
                backend_pid: 101,
                pg_sysid: '7712872515133902886',
              },
            ],
          };
        }
        return { rows: [{ prev_app: '' }] };
      }) as unknown as QueryableClient['query'],
    };
    await expect(
      verifyConnectionBoundToDockerCluster(fakePg18Client, {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        dockerRunner: makeFakeDockerRunner(),
      })
    ).rejects.toMatchObject({ code: 'WRONG_POSTGRES_MAJOR_VERSION' });

    // 5b. Unapproved database name directly in verifyIsolatedPostgres16Target rejected
    const fakeProdDbClient: QueryableClient = {
      query: (async () => ({
        rows: [
          {
            ver_num: 160015,
            db_name: 'school_production_db',
            srv_port: 5432,
            id_tbl: null,
            mig_tbl: null,
            public_table_count: 0,
          },
        ],
      })) as unknown as QueryableClient['query'],
    };
    await expect(
      verifyIsolatedPostgres16Target(fakeProdDbClient, { bootstrapMode: 'EXISTING_DATABASE' })
    ).rejects.toMatchObject({ code: 'UNAPPROVED_ISOLATED_DATABASE' });
  });

  it('SL2-R04 & SL2-R04A (6, 7, 9): keeps mas_v4_sl2_dev clean, rejects dev DB for synthetic fixtures/drops, and rejects inconsistent markers', async () => {
    const maintDev = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'mas_v4_sl2_dev',
      user: 'mas_maintenance',
      password: maintenancePassword,
    });
    await maintDev.connect();
    try {
      const target = await verifyIsolatedPostgres16Target(maintDev, {
        bootstrapMode: 'EXISTING_DATABASE',
        ...buildTargetBinding('mas_v4_sl2_dev'),
      });
      expect(target.environmentClass).toBe('MAS_V4_SL2_ISOLATED_DEV');
      expect(target.allowSyntheticFixtures).toBe(false);
      await assertNoSyntheticContamination(maintDev);

      // 7. Development DB rejected by synthetic fixture mutation path
      await expect(
        verifyIsolatedPostgres16Target(maintDev, {
          requireDisposableTestDb: true,
          bootstrapMode: 'EXISTING_DATABASE',
          ...buildTargetBinding('mas_v4_sl2_dev'),
        })
      ).rejects.toMatchObject({ code: 'DISPOSABLE_TEST_DB_REQUIRED' });
    } finally {
      await maintDev.end();
    }

    // 7b. Destructive CREATE/DROP helper strictly refuses mas_v4_sl2_dev, mas_v4_sl2_test, and non-owned DBs
    await expect(
      createVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword,
        databaseName: 'mas_v4_sl2_dev',
      })
    ).rejects.toMatchObject({ code: 'DISPOSABLE_DB_NAME_NOT_RUN_SCOPED' });

    await expect(
      dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword,
        databaseName: 'mas_v4_sl2_dev',
      })
    ).rejects.toMatchObject({ code: 'DISPOSABLE_DB_DROP_FORBIDDEN' });

    await expect(
      dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword,
        databaseName: 'mas_v4_sl2_test',
      })
    ).rejects.toMatchObject({ code: 'DISPOSABLE_DB_DROP_FORBIDDEN' });

    await expect(
      dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword,
        databaseName: generateRunScopedDisposableTestDbName(),
      })
    ).rejects.toMatchObject({ code: 'DISPOSABLE_DB_NOT_OWNED_BY_CURRENT_RUN' });

    // 6. Missing marker / inconsistent environment_class rejected on mas_v4_sl2_test (rolled-back tx)
    const migTest = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'mas_v4_sl2_test',
      user: 'mas_migrator',
      password: migratorPassword,
    });
    await migTest.connect();
    try {
      const target = await verifyIsolatedPostgres16Target(migTest, {
        requireDisposableTestDb: true,
        bootstrapMode: 'EXISTING_DATABASE',
        ...buildTargetBinding('mas_v4_sl2_test'),
      });
      expect(target.environmentClass).toBe('MAS_V4_SL2_DISPOSABLE_TEST');
      expect(target.allowSyntheticFixtures).toBe(true);

      // Fresh bootstrap without Docker cluster verification is always rejected
      await expect(
        verifyIsolatedPostgres16Target(migTest, { bootstrapMode: 'VERIFIED_FRESH_BOOTSTRAP' })
      ).rejects.toMatchObject({ code: 'BOOTSTRAP_REQUIRES_VERIFIED_DOCKER_CLUSTER' });

      // Simulate inconsistent classification on mas_v4_sl2_test (rolled back cleanly)
      await migTest.query('BEGIN');
      await migTest.query(
        `UPDATE mas_meta.environment_identity SET environment_class = 'MAS_V4_SL2_ISOLATED_DEV', allow_synthetic_fixtures = FALSE WHERE singleton_id = 1;`
      );
      await expect(
        verifyIsolatedPostgres16Target(migTest, { bootstrapMode: 'EXISTING_DATABASE' })
      ).rejects.toMatchObject({ code: 'IDENTITY_MARKER_INCONSISTENT' });
      await migTest.query('ROLLBACK');

      // Simulate synthetic contamination preflight failure inside rolled-back tx
      await migTest.query('BEGIN');
      await migTest.query(
        `INSERT INTO auth.users (id, email, email_verified) VALUES ('00000000-0000-4000-8000-000000000001', 'sl2-syn-check@mas.sman1mlati.local', TRUE) ON CONFLICT (id) DO NOTHING;`
      );
      const report = await verifyNoSyntheticContamination(migTest);
      expect(report.clean).toBe(false);
      expect(report.violations.some((v) => v.table === 'auth.users')).toBe(true);
      await expect(assertNoSyntheticContamination(migTest)).rejects.toBeInstanceOf(DbIsolationError);
      await migTest.query('ROLLBACK');
    } finally {
      await migTest.end();
    }
  });

  it('SL2-R03: rejects unexpected SQL files, missing steps, checksum drift, and sequence conflicts before DB mutation', () => {
    const realMig = path.join(repoRoot, 'migrations');
    const realStandalone = path.join(serverRoot, 'db/standalone-migrations');

    const loaded = verifyFilesystemMigrationsAgainstManifest({
      migrationsDir: realMig,
      standaloneMigrationsDir: realStandalone,
    });
    assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl3BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(loaded).toHaveLength(APPROVED_MIGRATION_MANIFEST.length);
    expect(loaded.length).toBeGreaterThanOrEqual(HISTORICAL_SL2_BASELINE_COUNT);
    expect(loaded.length).toBeGreaterThanOrEqual(HISTORICAL_SL3_BASELINE_COUNT);

    const unexpectedDir = path.join(tempRoot, 'unexpected-mig');
    const unexpectedStandalone = path.join(tempRoot, 'unexpected-st');
    copyDirRecursive(realMig, unexpectedDir);
    copyDirRecursive(realStandalone, unexpectedStandalone);
    fs.writeFileSync(path.join(unexpectedDir, '20261128000000_rogue-backdoor.sql'), 'SELECT 1;', 'utf8');
    expect(() =>
      verifyFilesystemMigrationsAgainstManifest({
        migrationsDir: unexpectedDir,
        standaloneMigrationsDir: unexpectedStandalone,
      })
    ).toThrowError(MigrationManifestError);

    const driftDir = path.join(tempRoot, 'drift-mig');
    const driftStandalone = path.join(tempRoot, 'drift-st');
    copyDirRecursive(realMig, driftDir);
    copyDirRecursive(realStandalone, driftStandalone);
    fs.appendFileSync(
      path.join(driftStandalone, '0003_standalone_default_privileges_and_isolation_marker.sql'),
      '\n-- tampered\n'
    );
    expect(() =>
      verifyFilesystemMigrationsAgainstManifest({
        migrationsDir: driftDir,
        standaloneMigrationsDir: driftStandalone,
      })
    ).toThrowError(MigrationManifestError);

    fs.unlinkSync(path.join(driftStandalone, '0002_standalone_rooms_rls_and_privilege_hardening.sql'));
    expect(() =>
      verifyFilesystemMigrationsAgainstManifest({
        migrationsDir: driftDir,
        standaloneMigrationsDir: driftStandalone,
      })
    ).toThrowError(MigrationManifestError);

    const badManifest = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === 5 ? { ...m, seqNo: 99 } : m));
    expect(() =>
      verifyFilesystemMigrationsAgainstManifest({
        migrationsDir: realMig,
        standaloneMigrationsDir: realStandalone,
        manifest: badManifest,
      })
    ).toThrowError(MigrationManifestError);
  });

  it('SL2-R03 & SL2-R04A (6, 8): verifies scoped disposable DB creation, missing-marker rejection outside bootstrap, full manifest bootstrap, idempotent replay, advisory lock & safe cleanup', async () => {
    // Create uniquely named disposable DB via verified Docker cluster helper
    const created = await createVerifiedDisposableTestDatabase({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      bootstrapPassword,
    });
    const disposableDb = created.databaseName;
    createdDbsToClean.push(disposableDb);
    expect(isDisposableTestDbOwnedByCurrentRun(disposableDb)).toBe(true);

    // Also create a second disposable DB with a pre-existing table (non-empty DB missing marker) to prove bootstrap rejects it
    const nonEmptyNoMarker = await createVerifiedDisposableTestDatabase({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      bootstrapPassword,
    });
    createdDbsToClean.push(nonEmptyNoMarker.databaseName);

    const seedForeignTableClient = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: nonEmptyNoMarker.databaseName,
      user: 'postgres',
      password: bootstrapPassword,
    });
    await seedForeignTableClient.connect();
    try {
      await seedForeignTableClient.query(`CREATE TABLE public.preexisting_foreign_app (id INT);`);
    } finally {
      await seedForeignTableClient.end();
    }

    const commonOpts = {
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: disposableDb,
      bootstrapPassword,
      migratorPassword,
      runtimePassword,
      maintenancePassword,
      migrationsDir: path.join(repoRoot, 'migrations'),
      standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
      log: () => undefined,
    };

    // 6a. Existing-DB mode (default allowInitialBootstrap=false) MUST reject fresh DB missing marker
    await expect(runStandaloneMigrations(commonOpts)).rejects.toMatchObject({
      code: 'IDENTITY_MARKER_MISSING',
    });

    // 6b. Even with allowInitialBootstrap=true, non-empty existing DB missing marker MUST be rejected
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        database: nonEmptyNoMarker.databaseName,
        allowInitialBootstrap: true,
      })
    ).rejects.toMatchObject({ code: 'EXISTING_DATABASE_MISSING_IDENTITY_MARKER' });

    // Record cluster role password hashes before clean bootstrap
    const adminReadHashes = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'postgres',
      user: 'postgres',
      password: bootstrapPassword,
    });
    await adminReadHashes.connect();
    let hashesBeforeReplay: Array<{ rolname: string; rolpassword: string }>;
    try {
      const beforeRes = await adminReadHashes.query<{ rolname: string; rolpassword: string }>(
        `SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('mas_migrator', 'mas_app_runtime', 'mas_maintenance') ORDER BY rolname;`
      );
      hashesBeforeReplay = beforeRes.rows;
    } finally {
      await adminReadHashes.end();
    }

    // 8a. Verified clean initial bootstrap (allowInitialBootstrap=true) applies full manifest
    const run1 = await runStandaloneMigrations({
      ...commonOpts,
      allowInitialBootstrap: true,
    });
    expect(run1.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(run1.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(run1.skippedCount).toBe(0);
    expect(run1.verifiedContainerId).toBe(
      created.dockerCluster ? created.dockerCluster.containerId : `native:${created.nativeCluster!.clusterName}`
    );
    expect(run1.clusterSystemIdentifier).toBe(
      created.dockerCluster
        ? created.dockerCluster.clusterSystemIdentifier
        : created.nativeCluster!.clusterSystemIdentifier
    );

    // 8b. Subsequent ordinary replay (allowInitialBootstrap=false -> EXISTING_DATABASE) passes with 0 applied & 0 password rotation
    const run2 = await runStandaloneMigrations(commonOpts);
    expect(run2.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(run2.appliedCount).toBe(0);
    expect(run2.skippedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(run2.passwordsRotatedOrInitialized).toEqual([]);

    const adminCheck = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'postgres',
      user: 'postgres',
      password: bootstrapPassword,
    });
    await adminCheck.connect();
    try {
      const afterRes = await adminCheck.query<{ rolname: string; rolpassword: string }>(
        `SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('mas_migrator', 'mas_app_runtime', 'mas_maintenance') ORDER BY rolname;`
      );
      expect(afterRes.rows).toEqual(hashesBeforeReplay);
    } finally {
      await adminCheck.end();
    }

    // Synthetic ledger negative checks on disposable DB (inside rolled-back tx)
    const testLedgerClient = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: disposableDb,
      user: 'postgres',
      password: bootstrapPassword,
    });
    await testLedgerClient.connect();
    try {
      await testLedgerClient.query('BEGIN');
      await testLedgerClient.query(`CREATE SCHEMA sl2_mig_neg;`);
      await testLedgerClient.query(`
        CREATE TABLE sl2_mig_neg.schema_migrations (
          seq_no INT PRIMARY KEY,
          migration_name TEXT NOT NULL UNIQUE,
          source_category TEXT NOT NULL,
          sha256_hex TEXT NOT NULL,
          byte_size INT NOT NULL
        );
      `);
      const first = APPROVED_MIGRATION_MANIFEST[0]!;
      const second = APPROVED_MIGRATION_MANIFEST[1]!;

      await testLedgerClient.query(
        `INSERT INTO sl2_mig_neg.schema_migrations VALUES ($1, $2, $3, $4, $5);`,
        [first.seqNo, first.migrationName, first.sourceCategory, 'f'.repeat(64), first.byteSize]
      );
      await expect(
        verifyDatabaseLedgerAgainstManifest(testLedgerClient, { schemaName: 'sl2_mig_neg' })
      ).rejects.toMatchObject({ code: 'LEDGER_CHECKSUM_MISMATCH' });

      await testLedgerClient.query(`DELETE FROM sl2_mig_neg.schema_migrations;`);
      await testLedgerClient.query(
        `INSERT INTO sl2_mig_neg.schema_migrations VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10);`,
        [
          first.seqNo,
          first.migrationName,
          first.sourceCategory,
          first.sha256,
          first.byteSize,
          3,
          second.migrationName,
          second.sourceCategory,
          second.sha256,
          second.byteSize,
        ]
      );
      await expect(
        verifyDatabaseLedgerAgainstManifest(testLedgerClient, { schemaName: 'sl2_mig_neg' })
      ).rejects.toMatchObject({ code: 'LEDGER_SEQUENCE_GAP_OR_CONFLICT' });

      await testLedgerClient.query(`DELETE FROM sl2_mig_neg.schema_migrations WHERE seq_no <> 1;`);
      await expect(
        verifyDatabaseLedgerAgainstManifest(testLedgerClient, {
          schemaName: 'sl2_mig_neg',
          requireComplete: true,
        })
      ).rejects.toMatchObject({ code: 'MIGRATIONS_INCOMPLETE' });

      await testLedgerClient.query('ROLLBACK');
    } finally {
      await testLedgerClient.end();
    }

    // Concurrent migration attempt rejected cleanly by advisory lock
    const lockHolder = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: disposableDb,
      user: 'postgres',
      password: bootstrapPassword,
    });
    await lockHolder.connect();
    try {
      const lockRes = await lockHolder.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_lock($1, $2) AS acquired;`,
        [MIGRATION_ADVISORY_LOCK_KEY_1, MIGRATION_ADVISORY_LOCK_KEY_2]
      );
      expect(lockRes.rows[0]?.acquired).toBe(true);
      await expect(runStandaloneMigrations(commonOpts)).rejects.toMatchObject({
        code: 'MIGRATION_LOCK_UNAVAILABLE',
      });
    } finally {
      await lockHolder
        .query(`SELECT pg_advisory_unlock($1, $2);`, [
          MIGRATION_ADVISORY_LOCK_KEY_1,
          MIGRATION_ADVISORY_LOCK_KEY_2,
        ])
        .catch(() => undefined);
      await lockHolder.end();
    }

    // Runner also rejects non-55432 port fail-closed
    await expect(runStandaloneMigrations({ ...commonOpts, port: 5432 })).rejects.toBeInstanceOf(
      MigrationRunnerError
    );

    // 8c. Safe scoped cleanup drops ONLY the disposable DBs created by this test run
    await dropVerifiedDisposableTestDatabase({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      bootstrapPassword,
      databaseName: disposableDb,
    });
    await dropVerifiedDisposableTestDatabase({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      bootstrapPassword,
      databaseName: nonEmptyNoMarker.databaseName,
    });
    expect(isDisposableTestDbOwnedByCurrentRun(disposableDb)).toBe(false);
    expect(isDisposableTestDbOwnedByCurrentRun(nonEmptyNoMarker.databaseName)).toBe(false);
  });

  it('SL3 forward-upgrade compatibility: upgrades 23 to 24 to current manifest in EXISTING_DATABASE mode without rewriting applied ledger or rotating passwords', async () => {
    const tmpStandaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-v4-sl2-23step-'));
    const legacyDb = generateRunScopedDisposableTestDbName();
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    expect(bootstrapPassword).toBeTruthy();

    try {
      copyDirRecursive(path.join(serverRoot, 'db/standalone-migrations'), tmpStandaloneDir);
      // Remove SL3+ migrations (>23) from temp dir to authentically create a completed 23-step SL2 DB
      for (const fname of fs.readdirSync(tmpStandaloneDir)) {
        if (!HISTORICAL_SL2_BASELINE_MANIFEST.some((m) => m.migrationName === fname)) {
          fs.rmSync(path.join(tmpStandaloneDir, fname), { force: true });
        }
      }

      const created = await createVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword: bootstrapPassword!,
        databaseName: legacyDb,
      });

      const baseOpts = {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        database: created.databaseName,
        bootstrapPassword: bootstrapPassword!,
        migratorPassword: process.env.MAS_PG_MIGRATOR_PASSWORD!,
        runtimePassword: process.env.MAS_PG_RUNTIME_PASSWORD!,
        maintenancePassword: process.env.MAS_PG_MAINTENANCE_PASSWORD!,
        migrationsDir: path.join(repoRoot, 'migrations'),
        clusterProvider: created.clusterProvider,
        ...(created.dockerCluster ? { dockerCluster: created.dockerCluster } : {}),
        ...(created.nativeCluster ? { nativeCluster: created.nativeCluster } : {}),
        log: () => undefined,
      };

      // Step A: Bootstrap exact 23-step SL2 database
      const init23 = await runStandaloneMigrations({
        ...baseOpts,
        standaloneMigrationsDir: tmpStandaloneDir,
        manifest: HISTORICAL_SL2_BASELINE_MANIFEST,
        allowInitialBootstrap: true,
      });
      expect(init23.totalSteps).toBe(HISTORICAL_SL2_BASELINE_COUNT);
      expect(init23.appliedCount).toBe(HISTORICAL_SL2_BASELINE_COUNT);

      // Step B: Apply exactly step 24 before SL3 corrective migrations (25..26).
      const step24 = APPROVED_MIGRATION_MANIFEST[23]!;
      expect(step24.sha256).toBe('b4a9c4dc114a8d610e291d705562982b3dbcddb7d99ccb55d3c26c73894a69e6');
      expect(step24.byteSize).toBe(159683);
      fs.copyFileSync(path.join(serverRoot, 'db/standalone-migrations', step24.migrationName), path.join(tmpStandaloneDir, step24.migrationName));
      const upgrade24 = await runStandaloneMigrations({
        ...baseOpts,
        standaloneMigrationsDir: tmpStandaloneDir,
        manifest: APPROVED_MIGRATION_MANIFEST.slice(0, 24),
        allowInitialBootstrap: false,
      });
      expect(upgrade24.totalSteps).toBe(24);
      expect(upgrade24.skippedCount).toBe(23);
      expect(upgrade24.appliedCount).toBe(1);
      expect(upgrade24.passwordsRotatedOrInitialized).toEqual([]);

      // Step C: Apply SL3 steps 25..26 (complete 26-step HISTORICAL_SL3_BASELINE_MANIFEST).
      for (const idx of [24, 25]) {
        const entry = HISTORICAL_SL3_BASELINE_MANIFEST[idx]!;
        fs.copyFileSync(
          path.join(serverRoot, 'db/standalone-migrations', entry.migrationName),
          path.join(tmpStandaloneDir, entry.migrationName)
        );
      }
      const upgrade26 = await runStandaloneMigrations({
        ...baseOpts,
        standaloneMigrationsDir: tmpStandaloneDir,
        manifest: HISTORICAL_SL3_BASELINE_MANIFEST,
        allowInitialBootstrap: false,
      });
      expect(upgrade26.totalSteps).toBe(HISTORICAL_SL3_BASELINE_COUNT);
      expect(upgrade26.skippedCount).toBe(24);
      expect(upgrade26.appliedCount).toBe(2);
      expect(upgrade26.passwordsRotatedOrInitialized).toEqual([]);

      // Step D: Upgrade the completed 26-step SL3 database to step 27 (SL4) in EXISTING_DATABASE mode.
      const upgradeRun = await runStandaloneMigrations({
        ...baseOpts,
        standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
        manifest: APPROVED_MIGRATION_MANIFEST,
        allowInitialBootstrap: false,
      });
      expect(upgradeRun.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
      expect(upgradeRun.skippedCount).toBe(HISTORICAL_SL3_BASELINE_COUNT);
      expect(upgradeRun.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length - HISTORICAL_SL3_BASELINE_COUNT);
      expect(upgradeRun.passwordsRotatedOrInitialized).toEqual([]);

      // Step E: Idempotent second replay skips all 27 steps cleanly
      const replayRun = await runStandaloneMigrations({
        ...baseOpts,
        standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
        manifest: APPROVED_MIGRATION_MANIFEST,
        allowInitialBootstrap: false,
      });
      expect(replayRun.appliedCount).toBe(0);
      expect(replayRun.skippedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
      expect(replayRun.passwordsRotatedOrInitialized).toEqual([]);

      await dropVerifiedDisposableTestDatabase({
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        bootstrapPassword: bootstrapPassword!,
        databaseName: legacyDb,
      });
    } finally {
      fs.rmSync(tmpStandaloneDir, { recursive: true, force: true });
    }
  });
});
