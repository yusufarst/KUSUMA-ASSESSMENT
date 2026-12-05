import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient } from 'pg';
import {
  ISOLATED_SL2_DB_PORT,
  isAllowedSl2DatabaseName,
  loadLocalEnvFileIfPresent,
} from '../config/env.js';
import {
  EXPECTED_PROD_DATABASE,
  EXPECTED_PROD_PORT,
  inspectVerifiedNativePg16Cluster,
  inspectVerifiedSl2DockerCluster,
  nativeProfileFor,
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
  type ClusterIsolationProvider,
  type DockerCommandRunner,
  type NativeActivityVerifier,
  type NativeClusterCommandRunner,
  type NativeProcessParentVerifier,
  type VerifiedDockerClusterIdentity,
  type VerifiedNativePg16ClusterIdentity,
} from '../db/isolationGuard.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  MigrationManifestError,
  PRODUCTION_MIGRATION_MANIFEST,
  isProductionBootstrapManifest,
  verifyDatabaseLedgerAgainstManifest,
  verifyFilesystemMigrationsAgainstManifest,
  type ApprovedMigrationEntry,
} from '../db/migrationManifest.js';

const { Client } = pg;

export type MigrationSqlClient = Pick<
  PgClient,
  'connect' | 'query' | 'end' | 'escapeLiteral'
>;

export const MIGRATION_ADVISORY_LOCK_KEY_1 = 847204;
export const MIGRATION_ADVISORY_LOCK_KEY_2 = 2;

export interface MigrationFailureDetails {
  readonly pgCode?: string;
  readonly position?: number;
  readonly line?: number;
  readonly statementId?: string;
}

export class MigrationRunnerError extends Error {
  readonly code: string;
  readonly pgCode?: string;
  readonly position?: number;
  readonly line?: number;
  readonly statementId?: string;

  constructor(code: string, message: string, details?: MigrationFailureDetails) {
    super(message);
    this.name = 'MigrationRunnerError';
    this.code = code;
    if (details?.pgCode !== undefined) this.pgCode = details.pgCode;
    if (details?.position !== undefined) this.position = details.position;
    if (details?.line !== undefined) this.line = details.line;
    if (details?.statementId !== undefined) this.statementId = details.statementId;
  }
}

function sanitizeMigrationErrorMessage(raw: string): string {
  return raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<dsn>')
    .replace(/'[^']{41,}'/g, "'<redacted>'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function sanitizeDdlHeader(raw: string): string {
  return raw
    .replace(/'[^']*'/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[^A-Za-z0-9_. ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
}

export function extractSanitizedMigrationFailureDetails(
  err: unknown,
  sql: string
): MigrationFailureDetails & { sanitizedMessage: string; metaSuffix: string } {
  const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const rawCode = typeof errObj.code === 'string' ? errObj.code.trim().toUpperCase() : '';
  const pgCode = /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : undefined;

  const rawPos = errObj.position;
  const posStr = rawPos === undefined || rawPos === null ? '' : String(rawPos).trim();
  const parsedPos = /^\d+$/.test(posStr) ? Number.parseInt(posStr, 10) : NaN;
  const position = Number.isInteger(parsedPos) && parsedPos > 0 ? parsedPos : undefined;

  let line: number | undefined;
  let statementId: string | undefined;
  if (position !== undefined && sql.length > 0) {
    const upto = Math.min(sql.length, Math.max(0, position - 1));
    const prefix = sql.slice(0, upto);
    line = 1;
    for (let i = 0; i < prefix.length; i += 1) {
      if (prefix.charCodeAt(i) === 10) line += 1;
    }

    const uncommented = prefix.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
    const headerRegex =
      /(CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+[a-zA-Z0-9_.]+|CREATE\s+POLICY\s+[a-zA-Z0-9_]+\s+ON\s+[a-zA-Z0-9_.]+|DROP\s+POLICY(?:\s+IF\s+EXISTS)?\s+[a-zA-Z0-9_]+\s+ON\s+[a-zA-Z0-9_.]+|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+[a-zA-Z0-9_.]+(?:\s+ON\s+[a-zA-Z0-9_.]+)?|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|TRIGGER|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+[a-zA-Z0-9_.]+|ALTER\s+(?:TABLE(?:\s+IF\s+EXISTS)?|ROLE|SCHEMA)\s+[a-zA-Z0-9_.]+|ANALYZE\s+[a-zA-Z0-9_.]+|(?:GRANT|REVOKE)\s+[^;]{1,80})/gi;
    let lastMatch: string | undefined;
    for (const m of uncommented.matchAll(headerRegex)) {
      lastMatch = m[1];
    }
    if (lastMatch) {
      const cleaned = sanitizeDdlHeader(lastMatch);
      if (cleaned) statementId = cleaned;
    }
  }

  const parts: string[] = [];
  if (pgCode) parts.push(`sqlstate=${pgCode}`);
  if (statementId) parts.push(`stmt=${statementId}`);
  if (position !== undefined) parts.push(`pos=${position}`);
  if (line !== undefined) parts.push(`line=${line}`);
  const metaSuffix = parts.length > 0 ? ` [${parts.join(' ')}]` : '';
  const rawMsg = err instanceof Error
    ? err.message
    : typeof errObj.message === 'string'
      ? errObj.message
      : String(err);
  const sanitizedMessage = sanitizeMigrationErrorMessage(rawMsg);

  return {
    ...(pgCode !== undefined ? { pgCode } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(statementId !== undefined ? { statementId } : {}),
    sanitizedMessage,
    metaSuffix,
  };
}

export interface MigrateRunOptions {
  /**
   * SL9: explicit production migration authorization. REQUIRED with provider NATIVE_PG16_PRODUCTION (target exactly 127.0.0.1:5432 /
   * mas_v4_prod) and FORBIDDEN with every other provider. Set only by the CLI flag --production-target of an owner-authorized run.
   */
  productionMigrationAuthorized?: boolean;
  host: string;
  port: number;
  database: string;
  bootstrapPassword: string;
  migratorPassword: string;
  runtimePassword: string;
  maintenancePassword: string;
  migrationsDir: string;
  standaloneMigrationsDir: string;
  /** SL9-F1: directory of the pinned production bootstrap variants (read ONLY with the production manifest). */
  productionMigrationsDir?: string;
  manifest?: readonly ApprovedMigrationEntry[];
  /**
   * SL2-R04A / SL2E-R03: Explicitly distinguishes initial bootstrap of a brand-new empty isolated DB
   * from replay/migration against an existing DB (which requires an existing valid marker).
   */
  allowInitialBootstrap?: boolean;
  /**
   * SL2E Stage 06 recovery: Narrowly scoped continuation from an interrupted bootstrap prefix
   * (after 0001 roles/schemas/ledger applied, before 0003 identity marker is created).
   */
  allowInterruptedBootstrapContinuation?: boolean;
  /** Optional PG Client factory for deterministic unit/behavioral tests without altering live runs. */
  clientFactory?: (config: pg.ClientConfig) => MigrationSqlClient;
  /** Only set/rotate existing role passwords when explicitly requested (SL2-R03). */
  rotatePasswords?: boolean;
  /** Selects 'DOCKER_SL2' (default historical) or 'NATIVE_PG16_STAGING' (SL2E school server staging). */
  clusterProvider?: ClusterIsolationProvider;
  /** Optional pre-inspected Docker cluster or test runner injection for deterministic verification. */
  dockerCluster?: VerifiedDockerClusterIdentity;
  dockerRunner?: DockerCommandRunner;
  /** Optional pre-inspected Native PG 16 cluster or test runner injection for SL2E verification. */
  nativeCluster?: VerifiedNativePg16ClusterIdentity;
  nativeRunner?: NativeClusterCommandRunner;
  nativeActivityVerifier?: NativeActivityVerifier;
  nativeProcessParentVerifier?: NativeProcessParentVerifier;
  log?: (line: string) => void;
}

export interface MigrateStepResult {
  seqNo: number;
  migrationName: string;
  status: 'APPLIED' | 'SKIPPED_VERIFIED';
  byteSize: number;
  sha256: string;
}

export interface MigrateRunResult {
  clusterProvider: ClusterIsolationProvider;
  database: string;
  postgresVersion: string;
  verifiedContainerId: string;
  clusterSystemIdentifier: string;
  totalSteps: number;
  appliedCount: number;
  skippedCount: number;
  passwordsRotatedOrInitialized: string[];
  steps: MigrateStepResult[];
}

function assertSafeMigrationConnectionParams(options: MigrateRunOptions, provider: ClusterIsolationProvider): void {
  if (options.host !== '127.0.0.1' && options.host !== '::1') {
    throw new MigrationRunnerError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `SL2 migrate menolak host non-loopback: ${options.host}`
    );
  }
  if (provider === 'NATIVE_PG16_PRODUCTION') {
    // SL9: the approved production target only, and only with an explicit production authorization
    if (options.productionMigrationAuthorized !== true) {
      throw new MigrationRunnerError(
        'PRODUCTION_MIGRATION_NOT_AUTHORIZED',
        'Migrasi produksi mewajibkan otorisasi eksplisit (--production-target pada run yang diotorisasi pemilik).'
      );
    }
    if (options.port !== EXPECTED_PROD_PORT) {
      throw new MigrationRunnerError(
        'UNAPPROVED_DB_PORT',
        `Migrasi produksi mewajibkan port cluster produksi ${EXPECTED_PROD_PORT}, ditolak: ${options.port}`
      );
    }
    if (options.database !== EXPECTED_PROD_DATABASE) {
      throw new MigrationRunnerError(
        'UNAPPROVED_TARGET_DATABASE',
        `Migrasi produksi hanya mengizinkan database ${EXPECTED_PROD_DATABASE}, ditolak: ${options.database}`
      );
    }
    return;
  }
  if (options.productionMigrationAuthorized === true) {
    throw new MigrationRunnerError(
      'PRODUCTION_FLAG_WITHOUT_PRODUCTION_PROVIDER',
      `Otorisasi produksi ditolak pada provider non-produksi (${provider}).`
    );
  }
  if (options.port !== ISOLATED_SL2_DB_PORT) {
    throw new MigrationRunnerError(
      'UNAPPROVED_DB_PORT',
      `SL2 migrate mewajibkan port PostgreSQL 16 terisolasi (${ISOLATED_SL2_DB_PORT}), ditolak: ${options.port}`
    );
  }
  if (!isAllowedSl2DatabaseName(options.database)) {
    throw new MigrationRunnerError(
      'UNAPPROVED_TARGET_DATABASE',
      `SL2 migrate hanya mengizinkan database terisolasi (mas_v4_sl2_dev / mas_v4_sl2_test*), ditolak: ${options.database}`
    );
  }
}

async function applyInsertOnlyMigrationStep(
  client: MigrationSqlClient,
  entry: ApprovedMigrationEntry,
  sql: string
): Promise<MigrateStepResult> {
  const existing = await client.query<{
    seq_no: number;
    migration_name: string;
    source_category: string;
    sha256_hex: string;
    byte_size: number;
  }>(
    `SELECT seq_no, migration_name, source_category, sha256_hex, byte_size
     FROM mas_meta.schema_migrations
     WHERE seq_no = $1 OR migration_name = $2
     LIMIT 2;`,
    [entry.seqNo, entry.migrationName]
  );

  if (existing.rows.length > 0) {
    const row = existing.rows[0]!;
    if (
      existing.rows.length > 1 ||
      row.seq_no !== entry.seqNo ||
      row.migration_name !== entry.migrationName ||
      row.source_category !== entry.sourceCategory ||
      row.sha256_hex !== entry.sha256 ||
      row.byte_size !== entry.byteSize
    ) {
      throw new MigrationManifestError(
        'LEDGER_CONFLICT_DETECTED',
        `Konflik ledger pada langkah [${entry.seqNo} ${entry.migrationName}]: ditemukan entri bertabrakan [${row.seq_no} ${row.migration_name} sha256=${row.sha256_hex}].`
      );
    }
    return {
      seqNo: entry.seqNo,
      migrationName: entry.migrationName,
      status: 'SKIPPED_VERIFIED',
      byteSize: entry.byteSize,
      sha256: entry.sha256,
    };
  }

  await client.query('BEGIN');
  try {
    await client.query(sql);
    // SL2-R03: Append-only immutable migration history (ZERO ON CONFLICT DO UPDATE)
    await client.query(
      `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
       VALUES ($1, $2, $3, $4, $5);`,
      [entry.seqNo, entry.migrationName, entry.sourceCategory, entry.sha256, entry.byteSize]
    );
    const commitRes = await client.query('COMMIT');
    if (commitRes.command !== 'COMMIT') {
      throw new Error(`Unexpected COMMIT tag: ${String(commitRes.command)}`);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const details = extractSanitizedMigrationFailureDetails(err, sql);
    throw new MigrationRunnerError(
      'MIGRATION_STEP_FAILED',
      `Migration failed [${entry.seqNo} ${entry.migrationName}]${details.metaSuffix}: ${details.sanitizedMessage}`,
      details
    );
  }

  return {
    seqNo: entry.seqNo,
    migrationName: entry.migrationName,
    status: 'APPLIED',
    byteSize: entry.byteSize,
    sha256: entry.sha256,
  };
}

export async function runStandaloneMigrations(options: MigrateRunOptions): Promise<MigrateRunResult> {
  // Provider first (SL9): the connection parameters are validated against the provider's approved target
  const clusterProvider: ClusterIsolationProvider =
    options.clusterProvider ??
    (options.nativeCluster
      ? options.nativeCluster.provider
      : options.nativeRunner
        ? 'NATIVE_PG16_STAGING'
        : resolveConfiguredClusterProvider());
  assertSafeMigrationConnectionParams(options, clusterProvider);
  const isNativeProvider = clusterProvider === 'NATIVE_PG16_STAGING' || clusterProvider === 'NATIVE_PG16_PRODUCTION';
  const isProductionProvider = clusterProvider === 'NATIVE_PG16_PRODUCTION';
  if (options.nativeCluster && options.nativeCluster.provider !== clusterProvider) {
    throw new MigrationRunnerError(
      'NATIVE_PROVIDER_PROFILE_MISMATCH',
      `Identitas cluster native (${options.nativeCluster.provider}) tidak cocok dengan provider ${clusterProvider}.`
    );
  }
  if (options.allowInitialBootstrap && options.allowInterruptedBootstrapContinuation) {
    throw new MigrationRunnerError(
      'INVALID_MIGRATION_MODE',
      'Flag --bootstrap-new-database dan --continue-interrupted-bootstrap bersifat saling eksklusif.'
    );
  }
  if (options.allowInterruptedBootstrapContinuation && options.rotatePasswords) {
    throw new MigrationRunnerError(
      'CONTINUATION_ROTATION_FORBIDDEN',
      'Kelanjutan bootstrap terinterupsi melarang rotasi kata sandi (--rotate-passwords); kredensial eksisting wajib dipertahankan.'
    );
  }
  const log = options.log ?? ((line: string) => console.log(line));
  // SL9-F1: the manifest is bound to the provider - production runs ONLY the production bootstrap manifest (seq 23 = pinned variant 0003p),
  // every other provider refuses it (no cross-use in either direction; checked BEFORE the filesystem, the cluster or any connection)
  const manifest = options.manifest ?? (isProductionProvider ? PRODUCTION_MIGRATION_MANIFEST : APPROVED_MIGRATION_MANIFEST);
  if (isProductionProvider && manifest !== PRODUCTION_MIGRATION_MANIFEST) {
    throw new MigrationRunnerError(
      'WRONG_MANIFEST_FOR_PROVIDER',
      'Provider NATIVE_PG16_PRODUCTION hanya menjalankan PRODUCTION_MIGRATION_MANIFEST (langkah 23 = varian bootstrap produksi yang dipin).'
    );
  }
  if (!isProductionProvider && isProductionBootstrapManifest(manifest)) {
    throw new MigrationRunnerError(
      'PRODUCTION_MANIFEST_OUTSIDE_PRODUCTION',
      `Manifest bootstrap produksi tidak boleh dijalankan melalui provider ${clusterProvider}.`
    );
  }

  // Step 0A: Verify filesystem matches immutable manifest BEFORE touching Docker or DB
  const loadedMigrations = verifyFilesystemMigrationsAgainstManifest({
    migrationsDir: options.migrationsDir,
    standaloneMigrationsDir: options.standaloneMigrationsDir,
    ...(options.productionMigrationsDir ? { productionMigrationsDir: options.productionMigrationsDir } : {}),
    manifest,
  });

  const foundationItem = loadedMigrations.find((m) => m.entry.seqNo === 1);
  if (!foundationItem || foundationItem.entry.executionRole !== 'postgres') {
    throw new MigrationManifestError(
      'FOUNDATION_STEP_MISSING',
      'Langkah manifest #1 (bootstrap foundation) wajib ada dan dijalankan sebagai postgres.'
    );
  }

  // Step 0B (SL2-R04A / SL2E-R03): Independently verify actual isolated cluster BEFORE opening DB connections

  const verifiedDockerCluster =
    clusterProvider === 'DOCKER_SL2'
      ? (options.dockerCluster ??
        inspectVerifiedSl2DockerCluster({
          expectedHostPort: options.port,
          ...(options.dockerRunner ? { dockerRunner: options.dockerRunner } : {}),
        }))
      : undefined;

  const verifiedNativeCluster = isNativeProvider
    ? (options.nativeCluster ??
      inspectVerifiedNativePg16Cluster({
        expectedHostPort: options.port,
        profile: nativeProfileFor(clusterProvider),
        ...(options.nativeRunner ? { nativeRunner: options.nativeRunner } : {}),
      }))
    : undefined;

  const buildTargetBinding = () =>
    isNativeProvider
      ? {
          nativeClusterBinding: {
            host: options.host,
            port: options.port,
            expectedDatabase: options.database,
            nativeCluster: verifiedNativeCluster!,
            profile: nativeProfileFor(clusterProvider),
            ...(options.nativeRunner ? { nativeRunner: options.nativeRunner } : {}),
            ...(options.nativeActivityVerifier ? { activityVerifier: options.nativeActivityVerifier } : {}),
            ...(options.nativeProcessParentVerifier
              ? { verifyBackendProcessParent: options.nativeProcessParentVerifier }
              : {}),
          },
        }
      : {
          dockerClusterBinding: {
            host: options.host,
            port: options.port,
            expectedDatabase: options.database,
            dockerCluster: verifiedDockerCluster!,
            ...(options.dockerRunner ? { dockerRunner: options.dockerRunner } : {}),
          },
        };

  const clusterLabel =
    isNativeProvider
      ? `Native Cluster ${verifiedNativeCluster!.clusterName} (pid=${verifiedNativeCluster!.postmasterPid}, sysid=${verifiedNativeCluster!.clusterSystemIdentifier})`
      : `Docker Cluster ${verifiedDockerCluster!.containerName} (${verifiedDockerCluster!.containerId.slice(0, 12)}, sysid=${verifiedDockerCluster!.clusterSystemIdentifier})`;

  const verifiedClusterSystemIdentifier =
    verifiedNativeCluster?.clusterSystemIdentifier ?? verifiedDockerCluster!.clusterSystemIdentifier;

  const createClient = options.clientFactory ?? ((cfg: pg.ClientConfig) => new Client(cfg));
  const bootstrapClient = createClient({
    host: options.host,
    port: options.port,
    database: options.database,
    user: 'postgres',
    password: options.bootstrapPassword,
    connectionTimeoutMillis: 5000,
    application_name: 'mas-v4-sl2-bootstrap',
  });

  const steps: MigrateStepResult[] = [];
  const passwordsRotatedOrInitialized: string[] = [];
  let postgresVersion = 'unknown';
  let advisoryLockAcquired = false;

  await bootstrapClient.connect();
  try {
    const pgVerRes = await bootstrapClient.query<{ version: string }>('SELECT version();');
    const resolvedPgVersion = pgVerRes.rows[0]?.version;
    if (resolvedPgVersion) {
      postgresVersion = resolvedPgVersion;
    }

    // SL2-R04A / SL2E-R03: Bind live TCP session to verified cluster & enforce explicit bootstrap mode
    const initialMode = options.allowInterruptedBootstrapContinuation
      ? 'VERIFIED_BOOTSTRAP_CONTINUATION'
      : options.allowInitialBootstrap
        ? 'VERIFIED_FRESH_BOOTSTRAP'
        : 'EXISTING_DATABASE';
    const preflightTarget = await verifyIsolatedPostgres16Target(bootstrapClient, {
      bootstrapMode: initialMode,
      ...(isProductionProvider ? { allowProductionBootstrapTransitional: true } : {}),
      ...buildTargetBinding(),
    });
    const isIncompleteBootstrap = preflightTarget.environmentClass === null;

    // Serialize concurrent migration runs via cluster advisory lock (non-blocking fail-fast)
    const lockRes = await bootstrapClient.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock($1, $2) AS acquired;`,
      [MIGRATION_ADVISORY_LOCK_KEY_1, MIGRATION_ADVISORY_LOCK_KEY_2]
    );
    advisoryLockAcquired = Boolean(lockRes.rows[0]?.acquired);
    if (!advisoryLockAcquired) {
      throw new MigrationRunnerError(
        'MIGRATION_LOCK_UNAVAILABLE',
        'Proses migrasi lain sedang memegang pg_advisory_lock; eksekusi paralel ditolak.'
      );
    }

    log(
      `[SL2-MIGRATE] Verified ${clusterLabel} | provider=${clusterProvider} | DB=${options.database} | mode=${initialMode}`
    );
    log(`[SL2-MIGRATE] Target PostgreSQL (${options.database}): ${postgresVersion}`);

    // Inspect existing roles/passwords BEFORE running 0001 so routine replays do NOT silently rotate passwords
    const existingRolesRes = await bootstrapClient.query<{ rolname: string; has_pwd: boolean }>(`
      SELECT rolname, (rolpassword IS NOT NULL) AS has_pwd
      FROM pg_authid
      WHERE rolname IN ('mas_migrator', 'mas_app_runtime', 'mas_maintenance');
    `);
    const existingRolePwdMap = new Map(existingRolesRes.rows.map((r) => [r.rolname, r.has_pwd]));
    if (options.allowInterruptedBootstrapContinuation) {
      for (const reqRole of ['mas_migrator', 'mas_app_runtime', 'mas_maintenance'] as const) {
        if (existingRolePwdMap.get(reqRole) !== true) {
          throw new MigrationRunnerError(
            'CONTINUATION_ROLE_PASSWORD_MISSING',
            `Kelanjutan bootstrap terinterupsi ditolak fail-closed: peran "${reqRole}" belum memiliki kata sandi terinisialisasi (menolak inisialisasi/rotasi diam-diam).`
          );
        }
      }
    }

    // Validate existing ledger rows before mutating anything
    const preLedger = await verifyDatabaseLedgerAgainstManifest(bootstrapClient, {
      requireComplete: false,
      manifest,
    });
    if (
      options.allowInterruptedBootstrapContinuation &&
      (preLedger.appliedCount < 1 || preLedger.appliedCount >= manifest.length)
    ) {
      throw new MigrationRunnerError(
        'CONTINUATION_LEDGER_NOT_INTERRUPTED',
        `Kelanjutan bootstrap terinterupsi mensyaratkan 1 <= appliedCount < ${manifest.length}; ditemukan ${preLedger.appliedCount}.`
      );
    }

    const ledgerReady = await bootstrapClient.query<{ tbl: string | null }>(
      `SELECT to_regclass('mas_meta.schema_migrations')::text AS tbl;`
    );
    let step1Result: MigrateStepResult;
    if (!ledgerReady.rows[0]?.tbl) {
      await bootstrapClient.query('BEGIN');
      try {
        await bootstrapClient.query(foundationItem.sql);
        await bootstrapClient.query(
          `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
           VALUES ($1, $2, $3, $4, $5);`,
          [
            foundationItem.entry.seqNo,
            foundationItem.entry.migrationName,
            foundationItem.entry.sourceCategory,
            foundationItem.entry.sha256,
            foundationItem.entry.byteSize,
          ]
        );
        const commitRes = await bootstrapClient.query('COMMIT');
        if (commitRes.command !== 'COMMIT') {
          throw new Error(`Unexpected COMMIT tag on step 1: ${String(commitRes.command)}`);
        }
        step1Result = {
          seqNo: foundationItem.entry.seqNo,
          migrationName: foundationItem.entry.migrationName,
          status: 'APPLIED',
          byteSize: foundationItem.entry.byteSize,
          sha256: foundationItem.entry.sha256,
        };
      } catch (err) {
        await bootstrapClient.query('ROLLBACK').catch(() => undefined);
        throw new MigrationRunnerError(
          'MIGRATION_STEP_FAILED',
          `Migration failed [1 ${foundationItem.entry.migrationName}]: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else {
      const check1 = await bootstrapClient.query<{ sha256_hex: string; byte_size: number; migration_name: string }>(
        `SELECT migration_name, sha256_hex, byte_size FROM mas_meta.schema_migrations WHERE seq_no = 1 LIMIT 1;`
      );
      if (
        !check1.rows[0] ||
        check1.rows[0].migration_name !== foundationItem.entry.migrationName ||
        check1.rows[0].sha256_hex !== foundationItem.entry.sha256 ||
        check1.rows[0].byte_size !== foundationItem.entry.byteSize
      ) {
        throw new MigrationManifestError(
          'LEDGER_FOUNDATION_MISMATCH',
          'Entri ledger seq_no=1 tidak cocok dengan manifest fondasi.'
        );
      }
      step1Result = {
        seqNo: foundationItem.entry.seqNo,
        migrationName: foundationItem.entry.migrationName,
        status: 'SKIPPED_VERIFIED',
        byteSize: foundationItem.entry.byteSize,
        sha256: foundationItem.entry.sha256,
      };
    }

    steps.push(step1Result);
    log(
      `[SL2-MIGRATE] 01 ${step1Result.migrationName} -> ${step1Result.status} (${step1Result.byteSize} bytes, sha256=${step1Result.sha256.slice(0, 12)}...)`
    );

    // SL2-R03: Only initialize missing role passwords, OR explicitly rotate when `rotatePasswords=true`
    const rolePasswords: Array<{ role: 'mas_migrator' | 'mas_app_runtime' | 'mas_maintenance'; pwd: string }> = [
      { role: 'mas_migrator', pwd: options.migratorPassword },
      { role: 'mas_app_runtime', pwd: options.runtimePassword },
      { role: 'mas_maintenance', pwd: options.maintenancePassword },
    ];
    for (const rp of rolePasswords) {
      const alreadyHasPassword = existingRolePwdMap.get(rp.role) === true;
      if (!alreadyHasPassword || options.rotatePasswords) {
        await bootstrapClient.query(
          `ALTER ROLE ${rp.role} WITH LOGIN PASSWORD ${bootstrapClient.escapeLiteral(rp.pwd)};`
        );
        passwordsRotatedOrInitialized.push(rp.role);
      }
    }
    if (passwordsRotatedOrInitialized.length === 0) {
      log('[SL2-MIGRATE] Role passwords preserved (existing cluster roles unchanged; pass --rotate-passwords to rotate).');
    } else {
      log(`[SL2-MIGRATE] Role passwords initialized/rotated for: ${passwordsRotatedOrInitialized.join(', ')}`);
    }

    // Step 2: Execute remaining manifest entries as `mas_migrator` while bootstrap advisory lock stays held
    const migratorClient = createClient({
      host: options.host,
      port: options.port,
      database: options.database,
      user: 'mas_migrator',
      password: options.migratorPassword,
      connectionTimeoutMillis: 5000,
      application_name: 'mas-v4-sl2-migrator',
    });
    await migratorClient.connect();
    try {
      await verifyIsolatedPostgres16Target(migratorClient, {
        bootstrapMode: isIncompleteBootstrap ? 'VERIFIED_BOOTSTRAP_CONTINUATION' : 'EXISTING_DATABASE',
        ...(isProductionProvider ? { allowProductionBootstrapTransitional: true } : {}),
        ...buildTargetBinding(),
      });
      await verifyDatabaseLedgerAgainstManifest(migratorClient, {
        requireComplete: false,
        manifest,
      });

      for (const item of loadedMigrations.slice(1)) {
        const res = await applyInsertOnlyMigrationStep(migratorClient, item.entry, item.sql);
        steps.push(res);
        log(
          `[SL2-MIGRATE] ${String(res.seqNo).padStart(2, '0')} ${res.migrationName} -> ${res.status} (sha256=${res.sha256.slice(0, 12)}...)`
        );
      }

      // Final post-migration verification: DB MUST now satisfy EXISTING_DATABASE marker + full manifest
      // (production: the FINAL database-enforced identity MAS_V4_PRODUCTION - no transitional acceptance here)
      const finalTarget = await verifyIsolatedPostgres16Target(migratorClient, {
        bootstrapMode: 'EXISTING_DATABASE',
        ...buildTargetBinding(),
      });
      if (isProductionProvider && (finalTarget.environmentClass !== 'MAS_V4_PRODUCTION' || finalTarget.allowSyntheticFixtures)) {
        throw new MigrationRunnerError(
          'PRODUCTION_IDENTITY_NOT_ESTABLISHED',
          `Migrasi produksi selesai tanpa identitas akhir MAS_V4_PRODUCTION (kelas=${String(finalTarget.environmentClass)}).`
        );
      }
      await verifyDatabaseLedgerAgainstManifest(migratorClient, {
        requireComplete: true,
        manifest,
      });
    } finally {
      await migratorClient.end().catch(() => undefined);
    }
  } finally {
    if (advisoryLockAcquired) {
      await bootstrapClient
        .query(`SELECT pg_advisory_unlock($1, $2);`, [
          MIGRATION_ADVISORY_LOCK_KEY_1,
          MIGRATION_ADVISORY_LOCK_KEY_2,
        ])
        .catch(() => undefined);
    }
    await bootstrapClient.end().catch(() => undefined);
  }

  const appliedCount = steps.filter((s) => s.status === 'APPLIED').length;
  const skippedCount = steps.filter((s) => s.status === 'SKIPPED_VERIFIED').length;
  log(
    `[SL2-MIGRATE] Complete (${options.database}): ${steps.length}/${manifest.length} manifest steps verified (${appliedCount} applied, ${skippedCount} skipped).`
  );

  return {
    clusterProvider,
    database: options.database,
    postgresVersion,
    verifiedContainerId: verifiedDockerCluster
      ? verifiedDockerCluster.containerId
      : `native:${verifiedNativeCluster!.clusterName}`,
    clusterSystemIdentifier: verifiedClusterSystemIdentifier,
    totalSteps: steps.length,
    appliedCount,
    skippedCount,
    passwordsRotatedOrInitialized,
    steps,
  };
}

function parseCliFlags(argv: string[]): {
  databaseOverride?: string;
  productionTarget: boolean;
  rotatePasswords: boolean;
  allowInitialBootstrap: boolean;
  allowInterruptedBootstrapContinuation: boolean;
} {
  let databaseOverride: string | undefined;
  let productionTarget = false;
  let rotatePasswords = false;
  let allowInitialBootstrap = false;
  let allowInterruptedBootstrapContinuation = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--rotate-passwords' || arg === '--bootstrap-roles') {
      rotatePasswords = true;
    } else if (arg === '--bootstrap-new-database') {
      allowInitialBootstrap = true;
    } else if (arg === '--continue-interrupted-bootstrap') {
      allowInterruptedBootstrapContinuation = true;
    } else if (arg === '--production-target') {
      productionTarget = true;
    } else if (arg === '--database' && argv[i + 1]) {
      databaseOverride = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--database=')) {
      databaseOverride = arg.slice('--database='.length);
    } else {
      throw new MigrationRunnerError('UNKNOWN_CLI_FLAG', `Argumen CLI migrasi tidak dikenal: ${arg}`);
    }
  }
  return {
    ...(databaseOverride ? { databaseOverride } : {}),
    productionTarget,
    rotatePasswords,
    allowInitialBootstrap,
    allowInterruptedBootstrapContinuation,
  };
}

async function main(): Promise<void> {
  const __filename = fileURLToPath(import.meta.url);
  const serverRoot = path.resolve(path.dirname(__filename), '../..');
  const repoRoot = path.resolve(serverRoot, '../..');

  loadLocalEnvFileIfPresent(serverRoot);
  const flags = parseCliFlags(process.argv.slice(2));

  const host = process.env.MAS_DB_HOST ?? '127.0.0.1';
  const port = Number.parseInt(process.env.MAS_DB_PORT ?? '55432', 10);
  const database = flags.databaseOverride ?? process.env.MAS_DB_NAME ?? 'mas_v4_sl2_dev';

  const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
  const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
  const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD ?? process.env.MAS_DB_RUNTIME_PASSWORD;
  const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;

  if (!bootstrapPassword || !migratorPassword || !runtimePassword || !maintenancePassword) {
    throw new MigrationRunnerError(
      'MISSING_CREDENTIALS',
      'Kata sandi bootstrap/migrator/runtime/maintenance wajib disetel di .env.local.'
    );
  }

  const clusterProvider = resolveConfiguredClusterProvider();
  if (flags.productionTarget !== (clusterProvider === 'NATIVE_PG16_PRODUCTION')) {
    throw new MigrationRunnerError(
      'PRODUCTION_FLAG_PROVIDER_MISMATCH',
      '--production-target wajib dipakai bersama MAS_CLUSTER_ISOLATION_PROVIDER=NATIVE_PG16_PRODUCTION (dan sebaliknya).'
    );
  }
  await runStandaloneMigrations({
    clusterProvider,
    ...(flags.productionTarget ? { productionMigrationAuthorized: true } : {}),
    host,
    port,
    database,
    bootstrapPassword,
    migratorPassword,
    runtimePassword,
    maintenancePassword,
    migrationsDir: path.join(repoRoot, 'migrations'),
    standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
    productionMigrationsDir: path.join(serverRoot, 'db/production-migrations'),
    rotatePasswords: flags.rotatePasswords,
    allowInitialBootstrap: flags.allowInitialBootstrap,
    allowInterruptedBootstrapContinuation: flags.allowInterruptedBootstrapContinuation,
  });
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
})();

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[SL2-MIGRATE] FAILED:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
