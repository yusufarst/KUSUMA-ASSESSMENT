import pg, { type Pool as PgPool, type PoolClient } from 'pg';
import type { ServerConfig } from '../config/env.js';
import { verifyIsolatedPostgres16Target } from './isolationGuard.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  MigrationManifestError,
  PRODUCTION_MIGRATION_MANIFEST,
  verifyDatabaseLedgerAgainstManifest,
  type ApprovedMigrationEntry,
} from './migrationManifest.js';

const { Pool } = pg;

/** SL9-F1: a PRODUCTION runtime verifies its ledger against the production bootstrap manifest; every other runtime against the staging manifest. */
export function readinessManifestFor(expectedEnvironment?: 'PRODUCTION' | 'NON_PRODUCTION'): readonly ApprovedMigrationEntry[] {
  return expectedEnvironment === 'PRODUCTION' ? PRODUCTION_MIGRATION_MANIFEST : APPROVED_MIGRATION_MANIFEST;
}

export interface RuntimeRoleSafetyResult {
  safe: boolean;
  currentUser: string;
  reasons: string[];
}

export interface DatabaseReadinessOptions {
  timeoutMs?: number;
  expectedManifest?: readonly ApprovedMigrationEntry[];
  /** SL9: PRODUCTION accepts ONLY mas_v4_prod with the final database-enforced identity; NON_PRODUCTION never accepts it */
  expectedEnvironment?: 'PRODUCTION' | 'NON_PRODUCTION';
}

export interface DatabaseReadinessResult {
  ready: boolean;
  reason?: string;
}

export function createRuntimePool(config: ServerConfig['db']): PgPool {
  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: config.poolMax,
    idleTimeoutMillis: config.idleTimeoutMs,
    connectionTimeoutMillis: config.connectTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
    application_name: 'mas-v4-server-runtime',
  });
  // pg-pool emits 'error' when an IDLE client is terminated by the server (restart/admin termination). Without a
  // listener Node.js throws and the whole API process exits; pg-pool already discards the broken client and the next
  // checkout reconnects, so the event only needs to be absorbed here.
  pool.on('error', () => undefined);
  return pool;
}

/**
 * Inspects PostgreSQL catalog safety invariants using an ALREADY acquired PoolClient.
 * Never calls `pool.connect()` so it cannot deadlock single-connection (`poolMax=1`)
 * or saturated connection pools during readiness probes (SL2-R02).
 */
export async function verifyRuntimeRoleSafetyOnClient(
  client: PoolClient
): Promise<RuntimeRoleSafetyResult> {
  const roleRes = await client.query<{
    cur_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolinherit: boolean;
    is_migrator_member: boolean;
    is_maintenance_member: boolean;
    is_superuser_member: boolean;
    owned_tables: number;
  }>(`
    SELECT
      current_user AS cur_user,
      r.rolsuper,
      r.rolbypassrls,
      r.rolcreatedb,
      r.rolcreaterole,
      r.rolinherit,
      pg_has_role(current_user, 'mas_migrator', 'MEMBER') AS is_migrator_member,
      pg_has_role(current_user, 'mas_maintenance', 'MEMBER') AS is_maintenance_member,
      EXISTS (
        SELECT 1
        FROM pg_roles sr
        WHERE sr.rolsuper = TRUE
          AND pg_has_role(current_user, sr.oid, 'MEMBER')
      ) AS is_superuser_member,
      (
        SELECT count(*)::int
        FROM pg_tables t
        WHERE t.schemaname IN ('public', 'auth', 'storage', 'realtime', 'mas_meta')
          AND t.tableowner = current_user
      ) AS owned_tables
    FROM pg_roles r
    WHERE r.rolname = current_user
    LIMIT 1;
  `);

  const row = roleRes.rows[0];
  if (!row) {
    return { safe: false, currentUser: 'unknown', reasons: ['ROLE_METADATA_MISSING'] };
  }

  const reasons: string[] = [];
  if (row.cur_user !== 'mas_app_runtime') reasons.push('UNEXPECTED_DB_USER');
  if (row.rolsuper || row.is_superuser_member) reasons.push('SUPERUSER_PRIVILEGE_FORBIDDEN');
  if (row.rolbypassrls) reasons.push('BYPASSRLS_FORBIDDEN');
  if (row.rolcreatedb) reasons.push('CREATEDB_FORBIDDEN');
  if (row.rolcreaterole) reasons.push('CREATEROLE_FORBIDDEN');
  if (row.rolinherit) reasons.push('INHERIT_MUST_BE_FALSE');
  if (row.is_migrator_member) reasons.push('MIGRATOR_MEMBERSHIP_FORBIDDEN');
  if (row.is_maintenance_member) reasons.push('MAINTENANCE_MEMBERSHIP_FORBIDDEN');
  if (row.owned_tables > 0) reasons.push('TABLE_OWNERSHIP_FORBIDDEN');

  return {
    safe: reasons.length === 0,
    currentUser: row.cur_user,
    reasons,
  };
}

export async function verifyRuntimeRoleSafety(pool: PgPool): Promise<RuntimeRoleSafetyResult> {
  let client: PoolClient | undefined;
  let discardOnRelease = false;
  try {
    client = await pool.connect();
    return await verifyRuntimeRoleSafetyOnClient(client);
  } catch {
    discardOnRelease = true;
    return { safe: false, currentUser: 'unavailable', reasons: ['DB_UNREACHABLE'] };
  } finally {
    client?.release(discardOnRelease);
  }
}

async function connectWithBoundedTimeout(pool: PgPool, timeoutMs: number): Promise<PoolClient> {
  const connectPromise = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    return await Promise.race([
      connectPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          connectPromise.then(
            (lateClient) => {
              try {
                lateClient.release(true);
              } catch {
                // ignore
              }
            },
            () => undefined
          );
          reject(new Error('READINESS_CONNECT_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      connectPromise.catch(() => undefined);
    }
  }
}

/**
 * Bounded single-connection readiness probe (SL2-R02):
 * Acquires AT MOST one PoolClient (preventing poolMax=1 self-deadlock), verifies PostgreSQL 16
 * connectivity, least-privilege role safety, DB isolation identity, and exact migration manifest
 * integrity inside a READ ONLY transaction with bounded `statement_timeout`.
 */
export async function verifyDatabaseReadiness(
  pool: PgPool,
  options?: DatabaseReadinessOptions
): Promise<DatabaseReadinessResult> {
  const boundedTimeoutMs = Math.max(
    100,
    Math.min(15_000, Math.trunc(options?.timeoutMs ?? 3_000))
  );
  const manifest = options?.expectedManifest ?? readinessManifestFor(options?.expectedEnvironment);

  let client: PoolClient | undefined;
  let discardOnRelease = false;
  let txStarted = false;

  try {
    client = await connectWithBoundedTimeout(pool, boundedTimeoutMs);

    await client.query('BEGIN READ ONLY');
    txStarted = true;
    await client.query(`SET LOCAL statement_timeout = ${boundedTimeoutMs}`);
    await client.query('SELECT 1');

    const roleCheck = await verifyRuntimeRoleSafetyOnClient(client);
    if (!roleCheck.safe) {
      await client.query('ROLLBACK').catch(() => {
        discardOnRelease = true;
      });
      txStarted = false;
      return { ready: false, reason: 'ROLE_SAFETY_CHECK_FAILED' };
    }

    await verifyIsolatedPostgres16Target(client, {
      requireIdentityMarker: true,
      ...(options?.expectedEnvironment ? { expectedEnvironment: options.expectedEnvironment } : {}),
    });
    await verifyDatabaseLedgerAgainstManifest(client, {
      requireComplete: true,
      manifest,
    });

    await client.query('COMMIT');
    txStarted = false;
    return { ready: true };
  } catch (err) {
    if (txStarted && client) {
      await client.query('ROLLBACK').catch(() => {
        discardOnRelease = true;
      });
    } else {
      discardOnRelease = true;
    }

    if (err instanceof MigrationManifestError) {
      return { ready: false, reason: err.code };
    }
    if (err && typeof err === 'object' && 'name' in err && (err as { name: unknown }).name === 'DbIsolationError') {
      return { ready: false, reason: 'DATABASE_ISOLATION_FAILED' };
    }
    return { ready: false, reason: 'DATABASE_UNAVAILABLE' };
  } finally {
    client?.release(discardOnRelease);
  }
}
