import crypto from 'node:crypto';
import pg from 'pg';
import {
  DbIsolationError,
  EXPECTED_SL2_ISOLATED_PORT,
  EXPECTED_SL2_LOOPBACK_HOSTS,
  isRunScopedDisposableTestDbName,
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
  type ClusterIsolationProvider,
  type DockerCommandRunner,
  type NativeActivityVerifier,
  type NativeClusterCommandRunner,
  type NativeProcessParentVerifier,
  type VerifiedDockerClusterIdentity,
  type VerifiedNativePg16ClusterIdentity,
} from './isolationGuard.js';

const { Client } = pg;

/**
 * Tracks run-scoped disposable test databases explicitly created during the current test process.
 * Prevents DROP DATABASE / pg_terminate_backend against `mas_v4_sl2_dev`, shared `mas_v4_sl2_test`,
 * or any database not created by the current test run (SL2-R04A / SL2E-R03).
 */
const ownedCurrentRunDisposableDbs = new Set<string>();

export interface DisposableTestDbAdminOptions {
  host: string;
  port: number;
  bootstrapPassword: string;
  databaseName?: string;
  clusterProvider?: ClusterIsolationProvider;
  dockerCluster?: VerifiedDockerClusterIdentity;
  dockerRunner?: DockerCommandRunner;
  nativeCluster?: VerifiedNativePg16ClusterIdentity;
  nativeRunner?: NativeClusterCommandRunner;
  nativeActivityVerifier?: NativeActivityVerifier;
  nativeProcessParentVerifier?: NativeProcessParentVerifier;
}

export function generateRunScopedDisposableTestDbName(): string {
  return `mas_v4_sl2_test_run_${crypto.randomBytes(6).toString('hex')}`;
}

export function isDisposableTestDbOwnedByCurrentRun(dbName: string): boolean {
  return ownedCurrentRunDisposableDbs.has(dbName);
}

function assertValidAdminEndpoint(host: string, port: number): void {
  if (!EXPECTED_SL2_LOOPBACK_HOSTS.has(host.trim())) {
    throw new DbIsolationError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `Operasi database uji sekali pakai menolak host non-loopback: ${host}`
    );
  }
  if (port !== EXPECTED_SL2_ISOLATED_PORT) {
    throw new DbIsolationError(
      'UNAPPROVED_DB_PORT',
      `Operasi database uji sekali pakai mewajibkan port terisolasi ${EXPECTED_SL2_ISOLATED_PORT}, ditolak: ${port}`
    );
  }
}

function buildClusterBindingOptions(
  options: Pick<
    DisposableTestDbAdminOptions,
    | 'host'
    | 'port'
    | 'clusterProvider'
    | 'dockerCluster'
    | 'dockerRunner'
    | 'nativeCluster'
    | 'nativeRunner'
    | 'nativeActivityVerifier'
    | 'nativeProcessParentVerifier'
  >
): {
  provider: ClusterIsolationProvider;
  dockerClusterBinding?: {
    host: string;
    port: number;
    expectedDatabase: string;
    dockerCluster?: VerifiedDockerClusterIdentity;
    dockerRunner?: DockerCommandRunner;
  };
  nativeClusterBinding?: {
    host: string;
    port: number;
    expectedDatabase: string;
    nativeCluster?: VerifiedNativePg16ClusterIdentity;
    nativeRunner?: NativeClusterCommandRunner;
    activityVerifier?: NativeActivityVerifier;
    verifyBackendProcessParent?: NativeProcessParentVerifier;
  };
} {
  const provider =
    options.clusterProvider ??
    (options.nativeCluster || options.nativeRunner
      ? 'NATIVE_PG16_STAGING'
      : resolveConfiguredClusterProvider());

  if (provider === 'NATIVE_PG16_STAGING') {
    return {
      provider,
      nativeClusterBinding: {
        host: options.host,
        port: options.port,
        expectedDatabase: 'postgres',
        ...(options.nativeCluster ? { nativeCluster: options.nativeCluster } : {}),
        ...(options.nativeRunner ? { nativeRunner: options.nativeRunner } : {}),
        ...(options.nativeActivityVerifier ? { activityVerifier: options.nativeActivityVerifier } : {}),
        ...(options.nativeProcessParentVerifier
          ? { verifyBackendProcessParent: options.nativeProcessParentVerifier }
          : {}),
      },
    };
  }

  return {
    provider,
    dockerClusterBinding: {
      host: options.host,
      port: options.port,
      expectedDatabase: 'postgres',
      ...(options.dockerCluster ? { dockerCluster: options.dockerCluster } : {}),
      ...(options.dockerRunner ? { dockerRunner: options.dockerRunner } : {}),
    },
  };
}

/**
 * SL2-R04A / SL2E-R03: Verifies full Docker or Native PG16 cluster identity & live TCP session
 * binding BEFORE creating a uniquely named disposable database scoped strictly to the current test run.
 */
export async function createVerifiedDisposableTestDatabase(
  options: DisposableTestDbAdminOptions
): Promise<{
  databaseName: string;
  clusterProvider: ClusterIsolationProvider;
  dockerCluster?: VerifiedDockerClusterIdentity;
  nativeCluster?: VerifiedNativePg16ClusterIdentity;
}> {
  assertValidAdminEndpoint(options.host, options.port);
  const dbName = options.databaseName ?? generateRunScopedDisposableTestDbName();

  if (!isRunScopedDisposableTestDbName(dbName)) {
    throw new DbIsolationError(
      'DISPOSABLE_DB_NAME_NOT_RUN_SCOPED',
      `CREATE DATABASE uji hanya mengizinkan pola run-scoped mas_v4_sl2_test_run_<hex>; ditolak: "${dbName}".`
    );
  }

  const admin = new Client({
    host: options.host,
    port: options.port,
    database: 'postgres',
    user: 'postgres',
    password: options.bootstrapPassword,
    connectionTimeoutMillis: 5000,
    application_name: 'mas-v4-sl2-disposable-db-create',
  });

  await admin.connect();
  try {
    const binding = buildClusterBindingOptions(options);
    const target = await verifyIsolatedPostgres16Target(admin, {
      allowMaintenanceDbForClusterAdmin: true,
      ...(binding.dockerClusterBinding ? { dockerClusterBinding: binding.dockerClusterBinding } : {}),
      ...(binding.nativeClusterBinding ? { nativeClusterBinding: binding.nativeClusterBinding } : {}),
    });

    const existsRes = await admin.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists;`,
      [dbName]
    );
    if (existsRes.rows[0]?.exists) {
      throw new DbIsolationError(
        'DISPOSABLE_DB_ALREADY_EXISTS',
        `Database uji "${dbName}" sudah ada sebelumnya; menolak menimpa atau menghapus DB yang tidak dibuat sesi ini.`
      );
    }

    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(dbName)};`);
    ownedCurrentRunDisposableDbs.add(dbName);

    return {
      databaseName: dbName,
      clusterProvider: binding.provider,
      ...(target.dockerCluster ? { dockerCluster: target.dockerCluster } : {}),
      ...(target.nativeCluster ? { nativeCluster: target.nativeCluster } : {}),
    };
  } finally {
    await admin.end().catch(() => undefined);
  }
}

/**
 * SL2-R04A / SL2E-R03: Verifies full Docker or Native PG16 cluster identity, live TCP session binding,
 * and current-run ownership BEFORE terminating connections or dropping a disposable test database.
 * Strictly forbids touching `mas_v4_sl2_dev`, shared `mas_v4_sl2_test`, or any external DB.
 */
export async function dropVerifiedDisposableTestDatabase(
  options: Omit<DisposableTestDbAdminOptions, 'databaseName'> & { databaseName: string }
): Promise<void> {
  assertValidAdminEndpoint(options.host, options.port);
  const dbName = options.databaseName;

  if (!isRunScopedDisposableTestDbName(dbName)) {
    throw new DbIsolationError(
      'DISPOSABLE_DB_DROP_FORBIDDEN',
      `DROP DATABASE / pg_terminate_backend dilarang untuk database non-run-scoped "${dbName}".`
    );
  }

  if (!ownedCurrentRunDisposableDbs.has(dbName)) {
    throw new DbIsolationError(
      'DISPOSABLE_DB_NOT_OWNED_BY_CURRENT_RUN',
      `Database "${dbName}" tidak dibuat oleh eksekusi tes saat ini; penghapusan ditolak fail-closed.`
    );
  }

  const admin = new Client({
    host: options.host,
    port: options.port,
    database: 'postgres',
    user: 'postgres',
    password: options.bootstrapPassword,
    connectionTimeoutMillis: 5000,
    application_name: 'mas-v4-sl2-disposable-db-drop',
  });

  await admin.connect();
  try {
    const binding = buildClusterBindingOptions(options);
    await verifyIsolatedPostgres16Target(admin, {
      allowMaintenanceDbForClusterAdmin: true,
      ...(binding.dockerClusterBinding ? { dockerClusterBinding: binding.dockerClusterBinding } : {}),
      ...(binding.nativeClusterBinding ? { nativeClusterBinding: binding.nativeClusterBinding } : {}),
    });

    await admin.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1
         AND pid <> pg_backend_pid();`,
      [dbName]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(dbName)};`);
    ownedCurrentRunDisposableDbs.delete(dbName);
  } finally {
    await admin.end().catch(() => undefined);
  }
}
