import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type ClientBase, type Client as PgClient, type Pool as PgPool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPasswordArgon2id } from '../src/auth/password.js';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import {
  createVerifiedDisposableTestDatabase,
  dropVerifiedDisposableTestDatabase,
} from '../src/db/disposableTestDb.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { createRuntimePool } from '../src/db/pool.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

const dbHost = process.env.MAS_DB_HOST ?? '127.0.0.1';
const dbPort = Number(process.env.MAS_DB_PORT ?? ISOLATED_SL2_DB_PORT);

const RUN_HEX = crypto.randomBytes(3).toString('hex').toUpperCase();
const RUN_PREFIX = `SL4-SYN-${RUN_HEX}`;
const ROOM_NUM_1 = 100000 + (Number.parseInt(RUN_HEX, 16) % 800000);

const ADM_UID = crypto.randomUUID();
const PROC_UID = crypto.randomUUID();
const GURU_UID = crypto.randomUUID();
const STU1_UID = crypto.randomUUID();
const STU2_UID = crypto.randomUUID();
const STU3_UID = crypto.randomUUID();
const STU4_UID = crypto.randomUUID();
const SIM_UID = crypto.randomUUID();

const ADM_ID = `${RUN_PREFIX}-ADM`;
const PROC_ID = `${RUN_PREFIX}-PROC`;
const GURU_ID = `${RUN_PREFIX}-GURU`;
const STU1_ID = `${RUN_PREFIX}-STU1`;
const STU2_ID = `${RUN_PREFIX}-STU2`;
const STU3_ID = `${RUN_PREFIX}-STU3`;
const STU4_ID = `${RUN_PREFIX}-STU4`;
const SIM_ID = `${RUN_PREFIX}-SIM`;

const PR_1 = `${RUN_PREFIX}-PR1`;
const R_1A = `${RUN_PREFIX}-R1A`;
const R_1B = `${RUN_PREFIX}-R1B`;
const SESI_1 = `${RUN_PREFIX}-SESI1`;
const SESI_2 = `${RUN_PREFIX}-SESI2`;
const SESI_TOKEN_1 = `S4A${RUN_HEX}`;
const SESI_TOKEN_2 = `S4B${RUN_HEX}`;
const PAKET_1 = `${RUN_PREFIX}-PAKET1`;
const PAKET_2 = `${RUN_PREFIX}-PAKET2`;
const DISPOSABLE_PKG_ID = `${RUN_PREFIX}-PKG-DEL`;

interface InjectLikeResponse {
  readonly statusCode: number;
  readonly body: string;
}

/**
 * Sanitized HTTP diagnostic helper (F18): surfaces route, expected status, actual status,
 * and safe error metadata WITHOUT printing Bearer tokens, passwords, or transfer secrets.
 */
function expectHttpStatus(res: InjectLikeResponse, routeLabel: string, expectedStatus: number): void {
  if (res.statusCode === expectedStatus) {
    return;
  }
  let safeCode = 'UNKNOWN';
  let safeError = 'NONE';
  let safeMessage = 'NONE';
  let extraHints = '';
  try {
    const parsed = JSON.parse(res.body) as Record<string, unknown>;
    if (typeof parsed.code === 'string') safeCode = parsed.code;
    if (typeof parsed.error === 'string') safeError = parsed.error;
    if (typeof parsed.message === 'string') safeMessage = parsed.message.slice(0, 180);
    if (parsed.details && typeof parsed.details === 'object') {
      const details = parsed.details as Record<string, unknown>;
      const hints: string[] = [];
      if (typeof details.requiresConfirmation === 'boolean') {
        hints.push(`requiresConfirmation=${String(details.requiresConfirmation)}`);
      }
      if (typeof details.requiresIdempotencyKey === 'boolean') {
        hints.push(`requiresIdempotencyKey=${String(details.requiresIdempotencyKey)}`);
      }
      if (typeof details.actionName === 'string') {
        hints.push(`actionName=${details.actionName}`);
      }
      if (hints.length > 0) extraHints = ` [${hints.join(', ')}]`;
    }
  } catch {
    safeMessage = 'NON_JSON_BODY';
  }
  throw new Error(
    `HTTP status mismatch on ${routeLabel}: expected ${expectedStatus}, got ${res.statusCode} ` +
      `(code=${safeCode}, error=${safeError}, message=${safeMessage}${extraHints})`
  );
}

/**
 * F29 connection/role model (binding):
 *   - `mas_migrator` (privileged) is used ONLY for synthetic fixture preparation and read-only inspection.
 *     Migration 0001 grants `authenticated`/`anon` membership exclusively to `mas_app_runtime`; the migrator
 *     MUST keep failing `SET ROLE authenticated` (asserted below as a regression guard).
 *   - Untrusted application access is simulated ONLY through the runtime pool (`mas_app_runtime`) ->
 *     `SET LOCAL ROLE authenticated` + transaction-local JWT claims, mirroring `withVerifiedSessionDbContext`.
 *   - A privileged fixture mutation is NEVER visible to another connection until it COMMITs, so negative
 *     scenarios that need a modified fixture commit it in a bounded privileged transaction, run the restricted
 *     operation in a separate always-rolled-back runtime transaction, then restore the exact snapshot in a new
 *     committed privileged transaction. The phases are strictly sequential (no two open transactions ever
 *     overlap), and every transaction carries a bounded `lock_timeout` so an unexpected lock wait fails fast.
 */
const MIGRATOR_LOGIN_ROLE = 'mas_migrator';
const RUNTIME_LOGIN_ROLE = 'mas_app_runtime';
const RESTRICTED_DB_ROLE = 'authenticated';
const BOUNDED_LOCK_TIMEOUT = '5000ms';
const BOUNDED_STATEMENT_TIMEOUT = '20000ms';
const SAVEPOINT_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
/**
 * Explicit per-scenario budget (Argon2id logins/re-auth + sequential fixture phases on the low-resource school host);
 * well inside the approved runner's 300 s Vitest cap. Replaces the global 30 s default for these three scenarios only.
 */
const SL4_PG_SCENARIO_TIMEOUT_MS = 120_000;

type AppRoleName = 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA';
type AccountEnvName = 'OFFICIAL' | 'SIMULATION';
type GatewayApp = ReturnType<typeof buildApp>;

/** Transaction-local claim payload, identical in shape to `withVerifiedSessionDbContext` (sub/role/app_role/sid/env). */
interface RestrictedJwtClaims {
  readonly sub: string;
  readonly role: 'authenticated';
  readonly app_role: AppRoleName;
  readonly sid: string;
  readonly env: AccountEnvName;
}

interface ExpectedSqlRejection {
  readonly sqlState: string;
  /** Exact fragment of a server-side RAISE message (project SQL text, never locale-dependent PostgreSQL text). */
  readonly messageIncludes?: string;
}

interface CommittedSyntheticFixture<S> {
  readonly label: string;
  /** Runs inside a committed privileged transaction; must snapshot original values BEFORE mutating. */
  readonly apply: (fixtureClient: PgClient) => Promise<S>;
  /** Runs inside a separate committed privileged transaction; restores the snapshotted fence-relevant columns. */
  readonly restore: (fixtureClient: PgClient, snapshot: S) => Promise<void>;
  /**
   * Read-only privileged verification executed AFTER the restore transaction has COMMITTED, so a failed check can
   * never roll back (and silently undo) the restoration itself.
   */
  readonly verifyRestored: (inspectionClient: PgClient, snapshot: S) => Promise<void>;
}

/**
 * DateStyle/TimeZone-independent, microsecond-exact ISO-8601 UTC text for a timestamptz column, so snapshots
 * round-trip byte-exactly through `$n::timestamptz` on any connection. `column` is always a code constant.
 */
function isoUtcMicrosSql(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Sanitized diagnostic text (SQLSTATE + bounded message); never includes credentials or tokens. */
function describeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : 'NO_SQLSTATE';
    const msg = typeof rec.message === 'string' ? rec.message.slice(0, 240) : 'NO_MESSAGE';
    return `${code}: ${msg}`;
  }
  return String(err).slice(0, 240);
}

/**
 * Isolated savepoint helper (F18/F29): executes a statement expected to raise an exact SQLSTATE (and optionally an
 * exact project RAISE message fragment proving the intended branch), then rolls back to the savepoint so the
 * surrounding transaction never enters 25P02. Savepoint cleanup failures are never swallowed: they are raised after
 * the primary assertion outcome is known (primary assertion failures keep precedence and are rethrown unchanged).
 */
async function expectSqlStateInSavepoint(
  client: ClientBase,
  savepointName: string,
  sql: string,
  values: unknown[],
  expected: string | ExpectedSqlRejection
): Promise<void> {
  if (!SAVEPOINT_NAME_PATTERN.test(savepointName)) {
    throw new Error(`Invalid savepoint identifier: ${savepointName}`);
  }
  const rejection: ExpectedSqlRejection = typeof expected === 'string' ? { sqlState: expected } : expected;
  const matcher: Record<string, unknown> = { code: rejection.sqlState };
  if (rejection.messageIncludes !== undefined) {
    matcher.message = expect.stringContaining(rejection.messageIncludes);
  }

  await client.query(`SAVEPOINT ${savepointName};`);
  let assertionFailed = false;
  let assertionError: unknown;
  try {
    await expect(client.query(sql, values)).rejects.toMatchObject(matcher);
  } catch (err) {
    assertionFailed = true;
    assertionError = err;
  }

  let cleanupFailed = false;
  let cleanupError: unknown;
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepointName};`);
    await client.query(`RELEASE SAVEPOINT ${savepointName};`);
  } catch (err) {
    cleanupFailed = true;
    cleanupError = err;
  }

  if (assertionFailed) {
    if (cleanupFailed) {
      console.warn(
        `[${savepointName}] savepoint rollback also failed after the primary assertion failure: ${describeError(cleanupError)}`
      );
    }
    throw toError(assertionError);
  }
  if (cleanupFailed) {
    throw new Error(`[${savepointName}] savepoint rollback/release failed: ${describeError(cleanupError)}`);
  }
}

/**
 * Bounded privileged synthetic-fixture transaction on the `mas_migrator` connection. Verifies the privileged
 * identity, applies bounded lock/statement timeouts, and COMMITs (strict command-tag check) so the change becomes
 * visible to the separate runtime connection. On failure it rolls back and rethrows the primary error.
 */
async function runPrivilegedFixtureTx<T>(
  migrator: PgClient,
  label: string,
  fn: (fixtureClient: PgClient) => Promise<T>
): Promise<T> {
  await migrator.query('BEGIN');
  let bodyFinished = false;
  try {
    await migrator.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true);`,
      [BOUNDED_LOCK_TIMEOUT, BOUNDED_STATEMENT_TIMEOUT]
    );
    const who = await migrator.query<{ cur_user: string; sess_user: string }>(
      `SELECT current_user::text AS cur_user, session_user::text AS sess_user;`
    );
    expect(who.rows[0]).toEqual({ cur_user: MIGRATOR_LOGIN_ROLE, sess_user: MIGRATOR_LOGIN_ROLE });

    const out = await fn(migrator);
    bodyFinished = true;
    const commitRes = await migrator.query('COMMIT');
    if (commitRes.command !== 'COMMIT') {
      throw new Error(
        `[${label}] privileged synthetic fixture transaction ended with ${String(commitRes.command)} instead of COMMIT`
      );
    }
    return out;
  } catch (err) {
    if (!bodyFinished) {
      try {
        await migrator.query('ROLLBACK');
      } catch (rollbackErr) {
        console.warn(
          `[${label}] ROLLBACK of privileged fixture transaction failed after the primary error: ${describeError(rollbackErr)}`
        );
      }
    }
    throw err;
  }
}

/**
 * Restricted application-role execution (F29): acquires a `mas_app_runtime` connection from the runtime pool,
 * verifies `current_user = session_user = mas_app_runtime`, switches with `SET LOCAL ROLE authenticated`, applies the
 * transaction-local claims exactly like `withVerifiedSessionDbContext`, verifies the effective identity
 * (`current_user`, `session_user`, `auth.uid()`, `auth.role()`, DB-derived `current_app_role()`), runs `fn`, and
 * ALWAYS rolls back (restricted negative probes never persist side effects such as grant EXPIRED/REVOKED updates).
 * Connection hygiene uses `DISCARD ALL`; a connection whose cleanup fails is destroyed instead of being reused.
 */
async function withRestrictedAuthenticatedRollbackTx<T>(
  pool: PgPool,
  label: string,
  claims: RestrictedJwtClaims,
  fn: (restricted: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let txOpen = false;
  let bodyFailed = false;
  let bodyError: unknown;
  let value: T | undefined;
  try {
    await client.query('BEGIN');
    txOpen = true;
    await client.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true);`,
      [BOUNDED_LOCK_TIMEOUT, BOUNDED_STATEMENT_TIMEOUT]
    );
    const loginIdentity = await client.query<{ cur_user: string; sess_user: string }>(
      `SELECT current_user::text AS cur_user, session_user::text AS sess_user;`
    );
    expect(loginIdentity.rows[0]).toEqual({ cur_user: RUNTIME_LOGIN_ROLE, sess_user: RUNTIME_LOGIN_ROLE });

    await client.query(
      `SELECT
        set_config('request.jwt.claims', '', true),
        set_config('request.jwt.claim.sub', '', true),
        set_config('request.jwt.claim.role', '', true);`
    );
    await client.query(`SET LOCAL ROLE ${RESTRICTED_DB_ROLE};`);
    await client.query(
      `SELECT
        set_config('request.jwt.claims', $1, true),
        set_config('request.jwt.claim.sub', $2, true),
        set_config('request.jwt.claim.role', 'authenticated', true);`,
      [JSON.stringify(claims), claims.sub]
    );

    const effective = await client.query<{
      cur_user: string;
      sess_user: string;
      uid: string | null;
      jwt_role: string | null;
      db_app_role: string | null;
    }>(
      `SELECT
        current_user::text AS cur_user,
        session_user::text AS sess_user,
        auth.uid()::text AS uid,
        auth.role() AS jwt_role,
        public.current_app_role() AS db_app_role;`
    );
    expect(effective.rows[0]).toEqual({
      cur_user: RESTRICTED_DB_ROLE,
      sess_user: RUNTIME_LOGIN_ROLE,
      uid: claims.sub,
      jwt_role: 'authenticated',
      db_app_role: claims.app_role,
    });

    value = await fn(client);
  } catch (err) {
    bodyFailed = true;
    bodyError = err;
  }

  let cleanupFailed = false;
  let cleanupError: unknown;
  try {
    if (txOpen) {
      await client.query('ROLLBACK');
    }
    await client.query('DISCARD ALL');
  } catch (err) {
    cleanupFailed = true;
    cleanupError = err;
  }
  client.release(cleanupFailed);

  if (bodyFailed) {
    if (cleanupFailed) {
      console.warn(
        `[${label}] restricted runtime rollback/hygiene also failed after the primary error: ${describeError(cleanupError)}`
      );
    }
    throw toError(bodyError);
  }
  if (cleanupFailed) {
    throw new Error(`[${label}] restricted runtime rollback/hygiene failed: ${describeError(cleanupError)}`);
  }
  return value as T;
}

/**
 * Commits a synthetic fixture mutation (privileged), runs `body` (restricted, separate connection), and ALWAYS
 * restores the snapshotted fence-relevant columns in a new committed privileged transaction — including when `body`
 * fails — then verifies the restoration with a separate read. (Trigger-maintained metadata such as `updated_at` and
 * realtime delta rows are intentionally not part of the snapshot.) A primary body failure keeps precedence; a
 * restoration/verification failure is never swallowed.
 */
async function withCommittedSyntheticFixture<S, T>(
  migrator: PgClient,
  fixture: CommittedSyntheticFixture<S>,
  body: (snapshot: S) => Promise<T>
): Promise<T> {
  const snapshot = await runPrivilegedFixtureTx(migrator, `${fixture.label}:apply`, fixture.apply);

  let bodyFailed = false;
  let bodyError: unknown;
  let value: T | undefined;
  try {
    value = await body(snapshot);
  } catch (err) {
    bodyFailed = true;
    bodyError = err;
  }

  let restoreFailed = false;
  let restoreError: unknown;
  try {
    await runPrivilegedFixtureTx(migrator, `${fixture.label}:restore`, (c) => fixture.restore(c, snapshot));
    await fixture.verifyRestored(migrator, snapshot);
  } catch (err) {
    restoreFailed = true;
    restoreError = err;
  }

  if (bodyFailed) {
    if (restoreFailed) {
      console.warn(
        `[${fixture.label}] synthetic fixture restoration also failed after the primary error: ${describeError(restoreError)}`
      );
    }
    throw toError(bodyError);
  }
  if (restoreFailed) {
    throw new Error(`[${fixture.label}] synthetic fixture restoration failed: ${describeError(restoreError)}`);
  }
  return value as T;
}

/**
 * Privileged read-only inspection of the caller's live session. Enforces global Single Active Session (exactly one
 * ACTIVE, un-fenced, unexpired row) and returns claims identical to an ordinary verified HTTP request.
 */
async function loadVerifiedActiveSessionClaims(
  migrator: PgClient,
  userId: string,
  expectedAppRole: AppRoleName,
  expectedEnv: AccountEnvName
): Promise<RestrictedJwtClaims> {
  const res = await migrator.query<{ session_id: string; app_role: string; account_env: string }>(
    `SELECT s.id::text AS session_id, s.app_role, s.account_env
       FROM auth.sessions s
      WHERE s.user_id = $1::uuid
        AND s.status = 'ACTIVE'
        AND s.fenced_at IS NULL
        AND s.expires_at > now()
      ORDER BY s.created_at DESC;`,
    [userId]
  );
  expect(res.rows).toHaveLength(1);
  const row = res.rows[0]!;
  expect(row.app_role).toBe(expectedAppRole);
  expect(row.account_env).toBe(expectedEnv);
  return {
    sub: userId,
    role: 'authenticated',
    app_role: expectedAppRole,
    sid: row.session_id,
    env: expectedEnv,
  };
}

/** Logs out every tracked token (logout is idempotent: already-inactive sessions still return 200). */
async function logoutTrackedSessions(app: GatewayApp, tokens: readonly string[]): Promise<number> {
  let failures = 0;
  for (const tok of tokens) {
    try {
      const outRes = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${tok}` },
      });
      if (outRes.statusCode !== 200) failures += 1;
    } catch {
      failures += 1;
    }
  }
  return failures;
}

describe('SL4 PostgreSQL 16.16 Native Staging Gateway & Exam Engine Suite (run-scoped disposable DB)', () => {
  let createdDisposableDb: Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>> | undefined;
  let migratorClient: PgClient | undefined;
  let runtimePool: PgPool | undefined;
  let testEnv: ReturnType<typeof validateEnv> | undefined;
  let periodId = '';

  beforeAll(async () => {
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD;
    const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;

    expect(bootstrapPassword).toBeTruthy();
    expect(migratorPassword).toBeTruthy();
    expect(runtimePassword).toBeTruthy();
    expect(maintenancePassword).toBeTruthy();

    createdDisposableDb = await createVerifiedDisposableTestDatabase({
      host: dbHost,
      port: dbPort,
      bootstrapPassword: bootstrapPassword!,
    });

    await runStandaloneMigrations({
      host: dbHost,
      port: dbPort,
      database: createdDisposableDb.databaseName,
      bootstrapPassword: bootstrapPassword!,
      migratorPassword: migratorPassword!,
      runtimePassword: runtimePassword!,
      maintenancePassword: maintenancePassword!,
      migrationsDir: path.join(repoRoot, 'migrations'),
      standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
      manifest: APPROVED_MIGRATION_MANIFEST,
      allowInitialBootstrap: true,
      clusterProvider: createdDisposableDb.clusterProvider,
      ...(createdDisposableDb.dockerCluster ? { dockerCluster: createdDisposableDb.dockerCluster } : {}),
      ...(createdDisposableDb.nativeCluster ? { nativeCluster: createdDisposableDb.nativeCluster } : {}),
      log: () => undefined,
    });

    testEnv = validateEnv({
      ...process.env,
      NODE_ENV: 'test',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: '3101',
      MAS_DB_HOST: dbHost,
      MAS_DB_PORT: String(dbPort),
      MAS_DB_NAME: createdDisposableDb.databaseName,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: runtimePassword!,
      MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_BOOTSTRAP_SECRET: 'DISABLED',
    });

    runtimePool = createRuntimePool(testEnv.db);

    migratorClient = new Client({
      host: testEnv.db.host,
      port: testEnv.db.port,
      database: createdDisposableDb.databaseName,
      user: 'mas_migrator',
      password: migratorPassword!,
    });
    await migratorClient.connect();
    const migratorIdentity = await migratorClient.query<{ cur_user: string; sess_user: string }>(
      `SELECT current_user::text AS cur_user, session_user::text AS sess_user;`
    );
    expect(migratorIdentity.rows[0]).toEqual({ cur_user: MIGRATOR_LOGIN_ROLE, sess_user: MIGRATOR_LOGIN_ROLE });

    const adminHash = await hashPasswordArgon2id('AdminSl4#2026!');
    const staffHash = await hashPasswordArgon2id('StaffSl4#2026!');
    const studentHash = await hashPasswordArgon2id('StuSl4#2026!');

    await migratorClient.query('BEGIN');
    try {
      // Never mutate exam_periods; bind strictly to the active official current period already seeded by migrations
      const pRes = await migratorClient.query<{ period_id: string }>(
        `SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`
      );
      expect(pRes.rows[0]?.period_id).toBeTruthy();
      periodId = pRes.rows[0]!.period_id;

      await migratorClient.query(
        `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env) VALUES
         ($1, $2, TRUE, jsonb_build_object('name', 'Admin Sintetis SL4', 'username', $4::text), $3, 'argon2id', 1, 'OFFICIAL'),
         ($5, $6, TRUE, jsonb_build_object('name', 'Pengawas Sintetis SL4', 'username', $8::text), $7, 'argon2id', 1, 'OFFICIAL'),
         ($9, $10, TRUE, jsonb_build_object('name', 'Guru Sintetis SL4', 'username', $11::text), $7, 'argon2id', 1, 'OFFICIAL'),
         ($12, $13, TRUE, jsonb_build_object('name', 'Siswa 1 Sintetis SL4', 'username', $14::text), $15, 'argon2id', 1, 'OFFICIAL'),
         ($16, $17, TRUE, jsonb_build_object('name', 'Siswa 2 Sintetis SL4', 'username', $18::text), $15, 'argon2id', 1, 'OFFICIAL'),
         ($19, $20, TRUE, jsonb_build_object('name', 'Siswa 3 Sintetis SL4', 'username', $21::text), $15, 'argon2id', 1, 'OFFICIAL'),
         ($22, $23, TRUE, jsonb_build_object('name', 'Siswa 4 Sintetis SL4', 'username', $24::text), $15, 'argon2id', 1, 'OFFICIAL'),
         ($25, $26, TRUE, jsonb_build_object('name', 'Admin Simulasi SL4', 'username', $27::text), $3, 'argon2id', 1, 'SIMULATION');`,
        [
          ADM_UID, `sl4.adm.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, adminHash, `${RUN_PREFIX.toLowerCase()}_adm`,
          PROC_UID, `sl4.proc.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, staffHash, `${RUN_PREFIX.toLowerCase()}_proc`,
          GURU_UID, `sl4.guru.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_guru`,
          STU1_UID, `sl4.stu1.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_stu1`, studentHash,
          STU2_UID, `sl4.stu2.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_stu2`,
          STU3_UID, `sl4.stu3.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_stu3`,
          STU4_UID, `sl4.stu4.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_stu4`,
          SIM_UID, `sl4.sim.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `${RUN_PREFIX.toLowerCase()}_sim`,
        ]
      );

      // Reconciled user_roles schema: zero nonexistent `nama` column
      await migratorClient.query(
        `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
         ($1, 'ADMIN', $2, TRUE, FALSE),
         ($3, 'PENGAWAS', $4, TRUE, FALSE),
         ($5, 'GURU', $6, TRUE, FALSE),
         ($7, 'SISWA', $8, TRUE, FALSE),
         ($9, 'SISWA', $10, TRUE, FALSE),
         ($11, 'SISWA', $12, TRUE, FALSE),
         ($13, 'SISWA', $14, TRUE, FALSE),
         ($15, 'ADMIN', $16, TRUE, FALSE);`,
        [
          ADM_UID, ADM_ID,
          PROC_UID, PROC_ID,
          GURU_UID, GURU_ID,
          STU1_UID, STU1_ID,
          STU2_UID, STU2_ID,
          STU3_UID, STU3_ID,
          STU4_UID, STU4_ID,
          SIM_UID, SIM_ID,
        ]
      );

      // Physical rooms FIRST with run-unique identifiers before paired placement groups
      await migratorClient.query(
        `INSERT INTO public.physical_rooms (
           physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, kapasitas_status, status
         ) VALUES ($1, $2, $3, $1, 'Ruang Fisik SL4-1', 36, 'ADMIN_VERIFIED', 'AKTIF');`,
        [PR_1, periodId, ROOM_NUM_1]
      );

      await migratorClient.query(
        `INSERT INTO public.rooms (
           ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status
         ) VALUES
         ($1, $1, 'Ruang SL4-1A', 18, $3, $4, 'A', 'AKTIF'),
         ($2, $2, 'Ruang SL4-1B', 18, $3, $4, 'B', 'AKTIF');`,
        [R_1A, R_1B, PR_1, periodId]
      );

      await migratorClient.query(
        `UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;`,
        [R_1A, R_1B, PR_1]
      );

      await migratorClient.query(
        `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES
         ($1, $2, 'Pengawas Sintetis SL4', $3, 'AKTIF', 'ACTIVE', FALSE, TRUE, '{}'),
         ($4, $5, 'Guru Sintetis SL4', $6, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK']::text[]);`,
        [
          PROC_UID, PROC_ID, `${RUN_PREFIX.toLowerCase()}_proc`,
          GURU_UID, GURU_ID, `${RUN_PREFIX.toLowerCase()}_guru`,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id) VALUES
         ($1, $2, $3, 'Siswa 1 Sintetis SL4', 'X-SL4', $4, 'AKTIF', 'ACTIVE', $13, $14),
         ($5, $6, $7, 'Siswa 2 Sintetis SL4', 'X-SL4', $8, 'AKTIF', 'ACTIVE', $13, $14),
         ($9, $10, $11, 'Siswa 3 Sintetis SL4', 'X-SL4', $12, 'AKTIF', 'ACTIVE', $13, $14),
         ($15, $16, $17, 'Siswa 4 Sintetis SL4', 'X-SL4', $18, 'AKTIF', 'ACTIVE', $13, $14);`,
        [
          STU1_UID, STU1_ID, `${RUN_PREFIX}-NIS1`, `${RUN_PREFIX.toLowerCase()}_stu1`,
          STU2_UID, STU2_ID, `${RUN_PREFIX}-NIS2`, `${RUN_PREFIX.toLowerCase()}_stu2`,
          STU3_UID, STU3_ID, `${RUN_PREFIX}-NIS3`, `${RUN_PREFIX.toLowerCase()}_stu3`,
          R_1A, PR_1,
          STU4_UID, STU4_ID, `${RUN_PREFIX}-NIS4`, `${RUN_PREFIX.toLowerCase()}_stu4`,
        ]
      );

      // Exam sessions anchored in Asia/Jakarta with jam_selesai = jam_mulai so resolver uses durasi_menit safely
      await migratorClient.query(
        `INSERT INTO public.exam_sessions (
           sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id
         ) VALUES
         ($1, $1, 'Sesi 1 Sintetis SL4',
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          120, $2, FALSE, 'AKTIF', $5),
         ($3, $3, 'Sesi 2 Sintetis SL4',
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          120, $4, FALSE, 'AKTIF', $5);`,
        [SESI_1, SESI_TOKEN_1, SESI_2, SESI_TOKEN_2, periodId]
      );

      await migratorClient.query(
        `INSERT INTO public.question_packages (
           paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade
         ) VALUES
         ($1, 'Paket 1 Sintetis SL4', 'MTK', 'Uji Integrasi SL4-1', 60, 'OFFICIAL', FALSE, 'AKTIF', $2, $3, 'X'),
         ($4, 'Paket 2 Sintetis SL4', 'MTK', 'Uji Integrasi SL4-2', 60, 'OFFICIAL', FALSE, 'AKTIF', $2, $3, 'X'),
         ($5, 'Paket Disposable SL4', 'MTK', 'Uji Hapus ACX/EC', 60, 'PRACTICE', FALSE, 'DRAFT', $2, $3, 'X');`,
        [PAKET_1, GURU_ID, periodId, PAKET_2, DISPOSABLE_PKG_ID]
      );

      const pkgRes = await migratorClient.query<{ id: string; paket_id: string }>(
        `SELECT id, paket_id FROM public.question_packages WHERE paket_id IN ($1, $2, $3);`,
        [PAKET_1, PAKET_2, DISPOSABLE_PKG_ID]
      );
      const pkgMap = new Map(pkgRes.rows.map((r) => [r.paket_id, r.id]));
      const pkg1Uuid = pkgMap.get(PAKET_1)!;
      const pkg2Uuid = pkgMap.get(PAKET_2)!;
      const disposablePkgUuid = pkgMap.get(DISPOSABLE_PKG_ID)!;
      expect(disposablePkgUuid).toBeTruthy();

      await migratorClient.query(
        `INSERT INTO public.questions (
           package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status
         ) VALUES
         ($1, $2, 'SOAL-001', 1, 'PG', '<p>1 + 1 = ?</p>', '1', '2', '3', '4', 'B', 10, 'AKTIF'),
         ($1, $2, 'SOAL-002', 2, 'PG', '<p>2 + 3 = ?</p>', '4', '5', '6', '7', 'B', 10, 'AKTIF'),
         ($3, $4, 'SOAL-001', 1, 'PG', '<p>3 + 4 = ?</p>', '6', '7', '8', '9', 'B', 10, 'AKTIF'),
         ($3, $4, 'SOAL-002', 2, 'PG', '<p>5 + 6 = ?</p>', '10', '11', '12', '13', 'B', 10, 'AKTIF'),
         ($5, $6, 'SOAL-DEL-1', 1, 'PG', '<p>1 + 1 = ?</p>', '1', '2', '3', '4', 'B', 10, 'AKTIF'),
         ($5, $6, 'SOAL-DEL-2', 2, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF');`,
        [pkg1Uuid, PAKET_1, pkg2Uuid, PAKET_2, disposablePkgUuid, DISPOSABLE_PKG_ID]
      );

      await migratorClient.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES
         ($1, $5, $6, $9, 'MTK', $11, 'AKTIF', 'AKTIF', $12),
         ($2, $5, $7, $9, 'MTK', $11, 'AKTIF', 'AKTIF', $12),
         ($3, $5, $8, $9, 'MTK', $11, 'AKTIF', 'AKTIF', $12),
         ($4, $13, $10, $14, 'MTK', $11, 'AKTIF', 'AKTIF', $12);`,
        [
          `${RUN_PREFIX}-PST1`,
          `${RUN_PREFIX}-PST3`,
          `${RUN_PREFIX}-PST4`,
          `${RUN_PREFIX}-PST2`,
          SESI_1,
          STU1_ID,
          STU3_ID,
          STU4_ID,
          PAKET_1,
          STU2_ID,
          R_1A,
          periodId,
          SESI_2,
          PAKET_2,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES
         ($1, $3, $5, $6, 'AKTIF', $7),
         ($2, $4, $5, $6, 'AKTIF', $7);`,
        [`${RUN_PREFIX}-ASG1`, `${RUN_PREFIX}-ASG2`, SESI_1, SESI_2, PROC_ID, R_1A, periodId]
      );

      await migratorClient.query('COMMIT');
    } catch (err) {
      try {
        await migratorClient.query('ROLLBACK');
      } catch (rollbackErr) {
        console.warn(`SL4 synthetic fixture setup ROLLBACK failed after the primary error: ${describeError(rollbackErr)}`);
      }
      throw err;
    }
  }, 60_000);

  afterAll(async () => {
    // Every cleanup step is attempted; failures are collected and surfaced AFTER all steps (never swallowed,
    // never thrown from inside a finally block). The run-owned disposable DB is dropped only via the verified helper.
    const cleanupFailures: string[] = [];
    if (migratorClient) {
      try {
        await migratorClient.end();
      } catch (err) {
        cleanupFailures.push(`migrator connection end: ${describeError(err)}`);
      }
    }
    if (runtimePool) {
      try {
        await runtimePool.end();
      } catch (err) {
        cleanupFailures.push(`runtime pool end: ${describeError(err)}`);
      }
    }
    if (createdDisposableDb) {
      const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
      if (!bootstrapPassword) {
        cleanupFailures.push(`run-owned disposable DB ${createdDisposableDb.databaseName} not dropped: bootstrap credential unavailable`);
      } else {
        try {
          await dropVerifiedDisposableTestDatabase({
            host: dbHost,
            port: dbPort,
            bootstrapPassword,
            databaseName: createdDisposableDb.databaseName,
            clusterProvider: createdDisposableDb.clusterProvider,
            ...(createdDisposableDb.dockerCluster ? { dockerCluster: createdDisposableDb.dockerCluster } : {}),
            ...(createdDisposableDb.nativeCluster ? { nativeCluster: createdDisposableDb.nativeCluster } : {}),
          });
        } catch (err) {
          cleanupFailures.push(`drop run-owned disposable DB ${createdDisposableDb.databaseName}: ${describeError(err)}`);
        }
      }
    }
    if (cleanupFailures.length > 0) {
      throw new Error(`SL4 PG suite cleanup failed: ${cleanupFailures.join(' | ')}`);
    }
  }, 30_000);

  it('SL4-PG-01 & SL4-PG-02: column/table privileges, canonical batch >250 cap, proctor token 5-attempt exhaustion, and deadline/reset fences', async () => {
    const migrator = migratorClient!;
    const pool = runtimePool!;
    const env = testEnv!;

    // 1. Direct PG16 privilege verification: column-level & internal table revokes
    const privRes = await migrator.query<{
      vs_hash_auth: boolean;
      vs_failed_auth: boolean;
      q_kunci_auth: boolean;
      seq_int_auth: boolean;
      grant_tbl_auth: boolean;
    }>(`
      SELECT
        has_column_privilege('authenticated', 'public.violation_states', 'active_token_hash', 'SELECT') AS vs_hash_auth,
        has_column_privilege('authenticated', 'public.violation_states', 'failed_token_attempts', 'SELECT') AS vs_failed_auth,
        has_column_privilege('authenticated', 'public.questions', 'kunci_jawaban', 'SELECT') AS q_kunci_auth,
        has_sequence_privilege('authenticated', 'public.exam_integrity_events_id_seq', 'USAGE') AS seq_int_auth,
        has_table_privilege('authenticated', 'public.exam_recovery_grants', 'SELECT') AS grant_tbl_auth;
    `);
    expect(privRes.rows[0]).toEqual({
      vs_hash_auth: false,
      vs_failed_auth: true,
      q_kunci_auth: false,
      seq_int_auth: false,
      grant_tbl_auth: false,
    });

    // F29 regression guard: role membership boundary from migration 0001 stays enforced. The privileged migrator
    // can NEVER impersonate the untrusted application role; only mas_app_runtime may SET ROLE authenticated.
    const roleBoundary = await migrator.query<{
      runtime_member_authenticated: boolean;
      migrator_member_authenticated: boolean;
      maintenance_member_authenticated: boolean;
    }>(`
      SELECT
        pg_has_role('${RUNTIME_LOGIN_ROLE}', '${RESTRICTED_DB_ROLE}', 'MEMBER') AS runtime_member_authenticated,
        pg_has_role('${MIGRATOR_LOGIN_ROLE}', '${RESTRICTED_DB_ROLE}', 'MEMBER') AS migrator_member_authenticated,
        pg_has_role('mas_maintenance', '${RESTRICTED_DB_ROLE}', 'MEMBER') AS maintenance_member_authenticated;
    `);
    expect(roleBoundary.rows[0]).toEqual({
      runtime_member_authenticated: true,
      migrator_member_authenticated: false,
      maintenance_member_authenticated: false,
    });
    await runPrivilegedFixtureTx(migrator, 'SL4-PG-01 migrator role boundary inspection', async (c) => {
      await expectSqlStateInSavepoint(c, 'sp_migrator_set_role_denied', `SET LOCAL ROLE ${RESTRICTED_DB_ROLE};`, [], '42501');
    });

    const app = buildApp({ config: env, pool, logger: false });
    const cleanupTokens: string[] = [];
    let scenarioFailed = false;
    let cleanupFailures = 0;
    try {
      const stuLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: STU1_ID, password: 'StuSl4#2026!', role_hint: 'SISWA', device_id: 'pg-sl4-s1' },
      });
      expectHttpStatus(stuLogin, 'POST /api/auth/login (STU1)', 200);
      const stuJwt = stuLogin.json().accessToken as string;
      cleanupTokens.push(stuJwt);

      const procLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: PROC_ID, password: 'StaffSl4#2026!', role_hint: 'PENGAWAS', device_id: 'pg-sl4-p1' },
      });
      expectHttpStatus(procLogin, 'POST /api/auth/login (PROC)', 200);
      const procJwt = procLogin.json().accessToken as string;
      cleanupTokens.push(procJwt);

      const guruLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: GURU_ID, password: 'StaffSl4#2026!', role_hint: 'GURU', device_id: 'pg-sl4-g1' },
      });
      expectHttpStatus(guruLogin, 'POST /api/auth/login (GURU)', 200);
      const guruJwt = guruLogin.json().accessToken as string;
      cleanupTokens.push(guruJwt);

      // 2. Start official exam via RPC gateway
      const startRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { p_sesi_id: SESI_1, p_paket_id: PAKET_1, p_session_token: SESI_TOKEN_1, p_continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501' },
      });
      expectHttpStatus(startRes, 'POST rpc_start_official_exam (STU1)', 200);
      const attempt1Id = String(
        (startRes.json().attempt as { id?: string } | undefined)?.id ?? startRes.json().attempt_id ?? ''
      );
      expect(attempt1Id).toMatch(/^[0-9a-f-]{36}$/i);

      // 3. Student cannot read the raw question table; use attempt-scoped RPC without answer keys.
      const deniedRestQ = await app.inject({
        method: 'GET',
        url: `/api/database/records/questions?paket_id=eq.${PAKET_1}&order=urutan.asc`,
        headers: { authorization: `Bearer ${stuJwt}`, prefer: 'count=exact' },
      });
      expectHttpStatus(deniedRestQ, 'GET questions (SISWA raw table denied)', 403);
      expect(deniedRestQ.json().code).toBe('FORBIDDEN_TABLE');
      const stuRpcQ = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_get_attempt_questions',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { p_attempt_id: attempt1Id },
      });
      expectHttpStatus(stuRpcQ, 'POST rpc_get_attempt_questions (SISWA)', 200);
      const stuQuestions = stuRpcQ.json<{ attempt_id: string; questions: Array<Record<string, unknown>> }>();
      expect(stuQuestions.attempt_id).toBe(attempt1Id);
      expect(stuQuestions.questions).toHaveLength(2);
      for (const row of stuQuestions.questions) {
        expect(Object.prototype.hasOwnProperty.call(row, 'kunci_jawaban')).toBe(false);
      }

      // Authorized teacher REST exact count and column restrictions; teacher RPC includes keys.
      const restQ = await app.inject({
        method: 'GET',
        url: `/api/database/records/questions?paket_id=eq.${PAKET_1}&order=urutan.asc`,
        headers: { authorization: `Bearer ${guruJwt}`, prefer: 'count=exact' },
      });
      expectHttpStatus(restQ, 'GET questions (GURU scoped REST)', 200);
      expect(restQ.headers['content-range']).toBe('0-1/2');
      const restRows = restQ.json<Array<Record<string, unknown>>>();
      expect(restRows).toHaveLength(2);
      expect(Object.prototype.hasOwnProperty.call(restRows[0]!, 'kunci_jawaban')).toBe(false);

      const guruRpcQ = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_admin_list_questions',
        headers: { authorization: `Bearer ${guruJwt}` },
        payload: { p_paket_id: PAKET_1 },
      });
      expectHttpStatus(guruRpcQ, 'POST rpc_admin_list_questions (GURU)', 200);
      const guruRows = guruRpcQ.json<Array<Record<string, unknown>>>();
      expect(Array.isArray(guruRows)).toBe(true);
      expect(guruRows[0]!.kunci_jawaban).toBe('B');

      // 4. Reject >250 canonical answers batch AND malformed `{ answer }` items before DB mutation
      const tooManyRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          p_attempt_id: attempt1Id,
          p_answers: Array.from({ length: 251 }, (_, i) => ({
            id_soal: `SOAL-${i}`,
            answer_json: { type: 'PG', value: 'A' },
            legacy_answer: 'A',
            is_doubt: false,
            revision: 1,
            source: 'CLIENT_AUTOSAVE',
          })),
        },
      });
      expectHttpStatus(tooManyRes, 'POST rpc_save_answer_batch (>250 cap)', 400);

      const badShapeRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          p_attempt_id: attempt1Id,
          p_answers: [{ id_soal: 'SOAL-001', answer: 'B', revision: 1 }],
        },
      });
      expectHttpStatus(badShapeRes, 'POST rpc_save_answer_batch (malformed)', 400);
      expect(badShapeRes.json().code).toBe('INPUT_INVALID');

      // 5. Monotonic revision merge + equal-revision idempotency vs conflict (409)
      const saveRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          p_attempt_id: attempt1Id,
          p_expected_reset_count: 0,
          p_continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          p_operation_id: crypto.randomUUID(),
          p_answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'B' },
              legacy_answer: 'B',
              is_doubt: false,
              revision: 5,
              source: 'CLIENT_AUTOSAVE',
            },
          ],
          p_heartbeat: true,
        },
      });
      expectHttpStatus(saveRes, 'POST rpc_save_answer_batch (rev 5)', 200);
      expect(saveRes.json().saved).toBe(true);
      expect(saveRes.json().upserted_count).toBe(1);

      const staleSave = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          p_attempt_id: attempt1Id,
          p_expected_reset_count: 0,
          p_continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          p_operation_id: crypto.randomUUID(),
          p_answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'A' },
              legacy_answer: 'A',
              is_doubt: true,
              revision: 2,
              source: 'CLIENT_AUTOSAVE',
            },
          ],
        },
      });
      expectHttpStatus(staleSave, 'POST rpc_save_answer_batch (stale rev 2)', 200);

      const ansCheck = await migrator.query<{ legacy_answer: string; revision: number; is_doubt: boolean }>(
        `SELECT legacy_answer, revision, is_doubt FROM public.exam_answers WHERE attempt_id = $1::uuid AND id_soal = 'SOAL-001';`,
        [attempt1Id]
      );
      expect(ansCheck.rows[0]).toEqual({ legacy_answer: 'B', revision: 5, is_doubt: false });

      const eqReplayRes = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'B' },
              legacy_answer: 'B',
              is_doubt: false,
              revision: 5,
              source: 'BEACON_FLUSH',
            },
          ],
        },
      });
      expectHttpStatus(eqReplayRes, 'POST reconcile-answers (equal replay)', 200);
      expect(eqReplayRes.json()).toMatchObject({
        reconciled: true,
        upserted_count: 0,
        idempotent_replays: 1,
      });

      const eqConflictRes = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'C' },
              legacy_answer: 'C',
              is_doubt: false,
              revision: 5,
              source: 'BEACON_FLUSH',
            },
          ],
        },
      });
      expectHttpStatus(eqConflictRes, 'POST reconcile-answers (equal conflict)', 409);
      expect(eqConflictRes.json().code).toBe('EQUAL_REVISION_CONFLICT');

      const eqConflictIntegrityRes = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          event_uuid: crypto.randomUUID(),
          event_category: 'NON_CHEATING_SIGNAL',
          signal_code: 'NETWORK_OFFLINE',
          client_type: 'WEB_BROWSER',
          final_answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'D' },
              legacy_answer: 'D',
              is_doubt: false,
              revision: 5,
              source: 'VIOLATION_MERGE',
            },
          ],
        },
      });
      expectHttpStatus(eqConflictIntegrityRes, 'POST integrity/events (equal conflict)', 409);
      expect(eqConflictIntegrityRes.json().code).toBe('EQUAL_REVISION_CONFLICT');

      // Staff blocked from answer editing via HTTP (403) and direct PG SQL (42501 inside savepoint)
      const staffReconcileHttp = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${procJwt}`, 'x-action-confirmed': 'true', 'idempotency-key': `${RUN_PREFIX}-staff-rec` },
        payload: {
          attempt_id: attempt1Id,
          answers: [{ id_soal: 'SOAL-002', legacy_answer: 'A', revision: 9 }],
        },
      });
      expectHttpStatus(staffReconcileHttp, 'POST reconcile-answers (PENGAWAS forbidden)', 403);
      expect(staffReconcileHttp.json().code).toBe('FORBIDDEN_ROLE');

      // Direct PG16 staff denial executed as the real untrusted application role (mas_app_runtime -> authenticated)
      // with the proctor's ordinary verified live-session claims, so the ONLY reason for 42501 is the staff branch.
      const procClaims = await loadVerifiedActiveSessionClaims(migrator, PROC_UID, 'PENGAWAS', 'OFFICIAL');
      await withRestrictedAuthenticatedRollbackTx(pool, 'SL4-PG-01 staff answer mutation denial', procClaims, async (rc) => {
        await expectSqlStateInSavepoint(
          rc,
          'sp_staff_reconcile',
          `SELECT public.rpc_reconcile_supervised_answers($1::uuid, $2::jsonb, NULL, NULL, NULL, NULL);`,
          [attempt1Id, JSON.stringify([{ id_soal: 'SOAL-002', legacy_answer: 'A', revision: 9 }])],
          { sqlState: '42501', messageIncludes: 'dilarang menyunting atau menyisipkan jawaban peserta' }
        );
      });

      // 6. Violation block rejects reconcile/integrity answer mutations, F13/F20 guard token issuance, and 5-attempt exhaustion holds
      const blockRes = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          event_uuid: crypto.randomUUID(),
          event_category: 'VIOLATION_SIGNAL',
          signal_code: 'TAB_SWITCH_DETECTED',
          client_type: 'WEB_BROWSER',
          signals: { visibility_hidden_ms: 4200 },
        },
      });
      expectHttpStatus(blockRes, 'POST integrity/events (VIOLATION_SIGNAL)', 200);
      expect(blockRes.json().server_verdict).toBe('GRACE_PENDING');

      const incident = (await migrator.query<{ id: string; wait_ms: number }>(
        "SELECT id,GREATEST(0,ceil(EXTRACT(EPOCH FROM (release_margin_until-clock_timestamp()))*1000))::int AS wait_ms FROM public.exam_violation_incidents WHERE attempt_id=$1 AND status='PENDING'",
        [attempt1Id]
      )).rows[0];
      expect(incident).toBeDefined();
      expect(incident!.wait_ms).toBeLessThan(40_000);
      await new Promise((resolve) => setTimeout(resolve, incident!.wait_ms + 40));
      const finRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_finalize_violation_grace',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { p_attempt_id: attempt1Id, p_reason: 'TAB_SWITCH_DETECTED', p_final_answers: [], p_expected_reset_count: 0, p_continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501', p_incident_id: incident!.id },
      });
      expectHttpStatus(finRes, 'POST rpc_finalize_violation_grace', 200);

      const blockedReconcile = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 1 }],
        },
      });
      expectHttpStatus(blockedReconcile, 'POST reconcile-answers (ATTEMPT_BLOCKED)', 403);
      expect(blockedReconcile.json().code).toBe('ATTEMPT_BLOCKED');

      const blockedIntegrityMerge = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'nonce-pg-1-fixture-88703684d2d5f3f1e5440501',
          event_uuid: crypto.randomUUID(),
          event_category: 'NON_CHEATING_SIGNAL',
          signal_code: 'NETWORK_RECONNECT',
          client_type: 'WEB_BROWSER',
          final_answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 1 }],
        },
      });
      expectHttpStatus(blockedIntegrityMerge, 'POST integrity/events (ATTEMPT_BLOCKED)', 403);
      expect(blockedIntegrityMerge.json().code).toBe('ATTEMPT_BLOCKED');

      // Missing confirmation (428) & missing idempotency key (428 F20) before token issue
      const unconfirmedIssue = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_issue_proctor_token',
        headers: { authorization: `Bearer ${procJwt}` },
        payload: { p_attempt_id: attempt1Id, p_purpose: 'VIOLATION', p_ttl_minutes: 10, p_reason_code: 'PROCTOR_INSPECTION_CLEARED' },
      });
      expectHttpStatus(unconfirmedIssue, 'POST rpc_issue_proctor_token (no confirm)', 428);
      expect(unconfirmedIssue.json().code).toBe('CONFIRMATION_REQUIRED');

      const noIdemIssue = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_issue_proctor_token',
        headers: { authorization: `Bearer ${procJwt}`, 'x-action-confirmed': 'true' },
        payload: { p_attempt_id: attempt1Id, p_purpose: 'VIOLATION', p_ttl_minutes: 10, p_reason_code: 'PROCTOR_INSPECTION_CLEARED' },
      });
      expectHttpStatus(noIdemIssue, 'POST rpc_issue_proctor_token (F20 no idempotency)', 428);
      expect(noIdemIssue.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const issueRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_issue_proctor_token',
        headers: {
          authorization: `Bearer ${procJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-tok-1`,
        },
        payload: { p_attempt_id: attempt1Id, p_purpose: 'VIOLATION', p_ttl_minutes: 10, p_reason_code: 'PROCTOR_INSPECTION_CLEARED' },
      });
      expectHttpStatus(issueRes, 'POST rpc_issue_proctor_token (#1)', 200);
      const tokenCode1 = String(issueRes.json().token_code);
      expect(tokenCode1).toMatch(/^\d{6}$/);
      const wrongCode = tokenCode1 === '999999' ? '111111' : '999999';

      for (let i = 1; i <= 4; i += 1) {
        const failR = await app.inject({
          method: 'POST',
          url: '/api/exam/proctor-token/redeem',
          headers: { authorization: `Bearer ${stuJwt}` },
          payload: { attempt_id: attempt1Id, token_code: wrongCode },
        });
        expectHttpStatus(failR, `POST proctor-token/redeem (wrong #${i})`, 403);
        expect(failR.json().code).toBe('TOKEN_INVALID');
        expect(failR.json().attempts_used).toBe(i);
      }

      const fail5 = await app.inject({
        method: 'POST',
        url: '/api/exam/proctor-token/redeem',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { attempt_id: attempt1Id, token_code: wrongCode },
      });
      expectHttpStatus(fail5, 'POST proctor-token/redeem (wrong #5 exhausted)', 429);
      expect(fail5.json().code).toBe('TOKEN_ATTEMPTS_EXHAUSTED');
      expect(fail5.json().invalidated).toBe(true);

      const postExhaust = await app.inject({
        method: 'POST',
        url: '/api/exam/proctor-token/redeem',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { attempt_id: attempt1Id, token_code: tokenCode1 },
      });
      expectHttpStatus(postExhaust, 'POST proctor-token/redeem (correct code after exhaustion)', 429);
      expect(postExhaust.json().code).toBe('TOKEN_ATTEMPTS_EXHAUSTED');

      const issueRes2 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_issue_proctor_token',
        headers: {
          authorization: `Bearer ${procJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-tok-2`,
        },
        payload: { p_attempt_id: attempt1Id, p_purpose: 'VIOLATION', p_ttl_minutes: 10, p_reason_code: 'PROCTOR_INSPECTION_CLEARED' },
      });
      expectHttpStatus(issueRes2, 'POST rpc_issue_proctor_token (#2)', 200);
      const tokenCode2 = String(issueRes2.json().token_code);

      const okRedeem = await app.inject({
        method: 'POST',
        url: '/api/exam/proctor-token/redeem',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { attempt_id: attempt1Id, token_code: tokenCode2, new_continuity_nonce: 'nonce-pg-2-fixture-ce4b6a5b845df71547a4482d' },
      });
      expectHttpStatus(okRedeem, 'POST proctor-token/redeem (#2 valid)', 200);
      expect(okRedeem.json().redeemed).toBe(true);

      // Wrong nonce rejected without explicit recovery grant
      const wrongNonceReconcile = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: {
          attempt_id: attempt1Id,
          expected_reset_count: 0,
          continuity_nonce: 'hijack-nonce-attempt-1-fixture-ec1765b9b4a2213c6db16428',
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 2 }],
        },
      });
      expectHttpStatus(wrongNonceReconcile, 'POST reconcile-answers (wrong nonce without grant)', 409);
      expect(wrongNonceReconcile.json().code).toBe('CONTINUITY_NONCE_MISMATCH');

      // Deadline and reset-generation fences verified directly in PG16 (F29 model): the privileged fixture change is
      // COMMITTED (so the runtime connection can see it), the restricted student operation runs in a separate
      // always-rolled-back mas_app_runtime -> authenticated transaction, then the exact snapshot is restored.
      const stuClaims = await loadVerifiedActiveSessionClaims(migrator, STU1_UID, 'SISWA', 'OFFICIAL');
      const sampleResetAns = JSON.stringify([
        {
          id_soal: 'SOAL-002',
          answer_json: { type: 'PG', value: 'A' },
          legacy_answer: 'A',
          is_doubt: false,
          revision: 2,
          source: 'BEACON_FLUSH',
        },
      ]);

      await withCommittedSyntheticFixture(
        migrator,
        {
          label: 'SL4-PG-01 expired deadline fence',
          apply: async (c) => {
            const snap = await c.query<{ status: string; deadline_at_text: string | null }>(
              `SELECT status, ${isoUtcMicrosSql('deadline_at')} AS deadline_at_text FROM public.exam_attempts WHERE id = $1::uuid FOR UPDATE;`,
              [attempt1Id]
            );
            expect(snap.rows).toHaveLength(1);
            expect(snap.rows[0]!.status).toBe('IN_PROGRESS');
            expect(snap.rows[0]!.deadline_at_text).toBeTruthy();
            const upd = await c.query(
              `UPDATE public.exam_attempts SET deadline_at = now() - interval '2 minutes' WHERE id = $1::uuid;`,
              [attempt1Id]
            );
            expect(upd.rowCount).toBe(1);
            return { originalDeadlineText: snap.rows[0]!.deadline_at_text! };
          },
          restore: async (c, snap) => {
            const res = await c.query(
              `UPDATE public.exam_attempts SET deadline_at = $2::timestamptz WHERE id = $1::uuid;`,
              [attempt1Id, snap.originalDeadlineText]
            );
            expect(res.rowCount).toBe(1);
          },
          verifyRestored: async (c, snap) => {
            const res = await c.query<{ restored: boolean; still_future: boolean }>(
              `SELECT deadline_at IS NOT DISTINCT FROM $2::timestamptz AS restored, deadline_at > now() AS still_future
                 FROM public.exam_attempts WHERE id = $1::uuid;`,
              [attempt1Id, snap.originalDeadlineText]
            );
            expect(res.rows).toEqual([{ restored: true, still_future: true }]);
          },
        },
        async () =>
          withRestrictedAuthenticatedRollbackTx(pool, 'SL4-PG-01 expired deadline fence', stuClaims, async (rc) => {
            const expRec = await rc.query<{ res: Record<string, unknown> }>(
              `SELECT public.rpc_reconcile_supervised_answers($1::uuid, $2::jsonb, 'nonce-pg-2-fixture-ce4b6a5b845df71547a4482d', NULL, NULL, NULL) AS res;`,
              [attempt1Id, sampleResetAns]
            );
            expect(expRec.rows[0]?.res).toMatchObject({ reconciled: false, error_code: 'EXAM_DEADLINE_EXPIRED' });

            const expEv = await rc.query<{ res: Record<string, unknown> }>(
              `SELECT public.rpc_record_exam_integrity_event($1::uuid, $2::uuid, 'NON_CHEATING_SIGNAL', 'NETWORK_OFFLINE', 'WEB_BROWSER', NULL, '{}'::jsonb, 25, $3::jsonb) AS res;`,
              [attempt1Id, crypto.randomUUID(), sampleResetAns]
            );
            expect(expEv.rows[0]?.res).toMatchObject({ recorded: false, error_code: 'EXAM_DEADLINE_EXPIRED' });
          })
      );

      await withCommittedSyntheticFixture(
        migrator,
        {
          label: 'SL4-PG-01 reset generation fence',
          apply: async (c) => {
            const snap = await c.query<{ reset_count: number; answer_reset_at_text: string | null }>(
              `SELECT reset_count, ${isoUtcMicrosSql('answer_reset_at')} AS answer_reset_at_text FROM public.exam_attempts WHERE id = $1::uuid FOR UPDATE;`,
              [attempt1Id]
            );
            expect(snap.rows).toEqual([{ reset_count: 0, answer_reset_at_text: null }]);
            const upd = await c.query<{ reset_count: number; answer_reset_at_text: string }>(
              `UPDATE public.exam_attempts SET reset_count = reset_count + 1, answer_reset_at = now() WHERE id = $1::uuid
               RETURNING reset_count, ${isoUtcMicrosSql('answer_reset_at')} AS answer_reset_at_text;`,
              [attempt1Id]
            );
            expect(upd.rows).toHaveLength(1);
            expect(upd.rows[0]!.reset_count).toBe(1);
            return {
              originalResetCount: snap.rows[0]!.reset_count,
              originalResetAtText: snap.rows[0]!.answer_reset_at_text,
              newResetAtText: upd.rows[0]!.answer_reset_at_text,
            };
          },
          restore: async (c, snap) => {
            const res = await c.query(
              `UPDATE public.exam_attempts SET reset_count = $2::int, answer_reset_at = $3::timestamptz WHERE id = $1::uuid;`,
              [attempt1Id, snap.originalResetCount, snap.originalResetAtText]
            );
            expect(res.rowCount).toBe(1);
          },
          verifyRestored: async (c, snap) => {
            const res = await c.query<{ restored: boolean }>(
              `SELECT (reset_count = $2::int AND answer_reset_at IS NOT DISTINCT FROM $3::timestamptz) AS restored
                 FROM public.exam_attempts WHERE id = $1::uuid;`,
              [attempt1Id, snap.originalResetCount, snap.originalResetAtText]
            );
            expect(res.rows).toEqual([{ restored: true }]);
          },
        },
        async (snap) =>
          withRestrictedAuthenticatedRollbackTx(pool, 'SL4-PG-01 reset generation fence', stuClaims, async (rc) => {
            // Client presents the CURRENT reset timestamp but the stale pre-reset generation count (0).
            const staleResetRec = await rc.query<{ res: Record<string, unknown> }>(
              `SELECT public.rpc_reconcile_supervised_answers($1::uuid, $2::jsonb, 'nonce-pg-2-fixture-ce4b6a5b845df71547a4482d', $3::timestamptz, $4::int, NULL) AS res;`,
              [attempt1Id, sampleResetAns, snap.newResetAtText, snap.originalResetCount]
            );
            expect(staleResetRec.rows[0]?.res).toMatchObject({
              reconciled: false,
              error_code: 'RESET_GENERATION_MISMATCH',
            });

            const staleResetEv = await rc.query<{ res: Record<string, unknown> }>(
              `SELECT public.rpc_record_exam_integrity_event($1::uuid, $2::uuid, 'NON_CHEATING_SIGNAL', 'NETWORK_OFFLINE', 'WEB_BROWSER', NULL, $3::jsonb, 25, $4::jsonb) AS res;`,
              [
                attempt1Id,
                crypto.randomUUID(),
                JSON.stringify({
                  expected_answer_reset_at: snap.newResetAtText,
                  expected_reset_count: snap.originalResetCount,
                }),
                sampleResetAns,
              ]
            );
            expect(staleResetEv.rows[0]?.res).toMatchObject({
              recorded: false,
              error_code: 'RESET_GENERATION_MISMATCH',
            });
          })
      );

      // Finalize attempt1 so later isolated scenarios start cleanly
      const sub1 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_submit_exam_attempt',
        headers: { authorization: `Bearer ${stuJwt}` },
        payload: { p_attempt_id: attempt1Id, p_final_answers: [], p_status: 'SELESAI', p_expected_reset_count: 0, p_continuity_nonce: 'nonce-pg-2-fixture-ce4b6a5b845df71547a4482d', p_operation_id: crypto.randomUUID() },
      });
      expectHttpStatus(sub1, 'POST rpc_submit_exam_attempt (STU1)', 200);
      const attempt1Final = await migrator.query<{ status: string; reset_count: number; answer_reset_at: string | null }>(
        `SELECT status, reset_count, ${isoUtcMicrosSql('answer_reset_at')} AS answer_reset_at FROM public.exam_attempts WHERE id = $1::uuid;`,
        [attempt1Id]
      );
      // Restored fixtures leave the authoritative generation untouched; the attempt is normally SUBMITTED (not TIMED_OUT).
      expect(attempt1Final.rows).toEqual([{ status: 'SUBMITTED', reset_count: 0, answer_reset_at: null }]);
    } catch (err) {
      scenarioFailed = true;
      throw err;
    } finally {
      // Cleanup also runs on assertion failures: do not leave active SAS sessions for F19.
      cleanupFailures += await logoutTrackedSessions(app, cleanupTokens);
      try {
        await app.close();
      } catch {
        cleanupFailures += 1;
      }
      if (cleanupFailures > 0 && scenarioFailed) {
        console.warn('SL4-PG-01 scoped session cleanup failed after original test failure');
      }
    }
    if (cleanupFailures > 0) throw new Error('SL4-PG-01 scoped session cleanup failed');
  }, SL4_PG_SCENARIO_TIMEOUT_MS);

  it('F14 & F19: narrow exam_recovery_grants authorization, negative misuse matrix, single consumption, idempotent replay, and fenced session rejection', async () => {
    const migrator = migratorClient!;
    const pool = runtimePool!;
    const env = testEnv!;

    const app = buildApp({ config: env, pool, logger: false });
    const cleanupTokens: string[] = [];
    let scenarioFailed = false;
    let cleanupFailures = 0;
    try {
      const procLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: PROC_ID, password: 'StaffSl4#2026!', role_hint: 'PENGAWAS', device_id: 'pg-f19-p1' },
      });
      expectHttpStatus(procLogin, 'POST /api/auth/login (PROC F19)', 200);
      const procJwt = procLogin.json().accessToken as string;
      cleanupTokens.push(procJwt);

      const stu3Login1 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: STU3_ID, password: 'StuSl4#2026!', role_hint: 'SISWA', device_id: 'pg-f19-s3-d1' },
      });
      expectHttpStatus(stu3Login1, 'POST /api/auth/login (STU3 d1)', 200);
      const stu3Jwt1 = stu3Login1.json().accessToken as string;
      cleanupTokens.push(stu3Jwt1);

      const stu4Login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: STU4_ID, password: 'StuSl4#2026!', role_hint: 'SISWA', device_id: 'pg-f19-s4-d1' },
      });
      expectHttpStatus(stu4Login, 'POST /api/auth/login (STU4 d1)', 200);
      const stu4Jwt = stu4Login.json().accessToken as string;
      cleanupTokens.push(stu4Jwt);

      const start3 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: { authorization: `Bearer ${stu3Jwt1}` },
        payload: { p_sesi_id: SESI_1, p_paket_id: PAKET_1, p_session_token: SESI_TOKEN_1, p_continuity_nonce: 'nonce-f19-1-fixture-81c57c83609d111ecf4d44bf' },
      });
      expectHttpStatus(start3, 'POST rpc_start_official_exam (STU3)', 200);
      const attempt3Id = String(
        (start3.json().attempt as { id?: string } | undefined)?.id ?? start3.json().attempt_id ?? ''
      );

      const start4 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: { authorization: `Bearer ${stu4Jwt}` },
        payload: { p_sesi_id: SESI_1, p_paket_id: PAKET_1, p_session_token: SESI_TOKEN_1, p_continuity_nonce: 'nonce-f19-other-fixture-4fff3a94f32740c94aba59e2' },
      });
      expectHttpStatus(start4, 'POST rpc_start_official_exam (STU4)', 200);
      const attempt4Id = String(
        (start4.json().attempt as { id?: string } | undefined)?.id ?? start4.json().attempt_id ?? ''
      );

      // 1. Generic transfer (`exam_attempt_id IS NULL`) MUST NOT authorize an exam recovery grant (`GENERIC_TRANSFER_FORBIDDEN`)
      const genericXferRes = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': `${RUN_PREFIX}-generic-transfer` },
        payload: {
          target_user_id: STU3_UID,
          reason: 'Transfer umum tanpa ikatan ujian F19',
          confirm_action: true,
          reauth_password: 'StaffSl4#2026!',
        },
      });
      expectHttpStatus(genericXferRes, 'POST /api/auth/sessions/transfer (generic)', 200);
      const genericTransferId = String(genericXferRes.json().transferId);
      const genericTicket = String(genericXferRes.json().transferTicket);

      const stu3Login2 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          identifier: STU3_ID,
          password: 'StuSl4#2026!',
          role_hint: 'SISWA',
          device_id: 'pg-f19-s3-d2',
          transfer_ticket: genericTicket,
        },
      });
      expectHttpStatus(stu3Login2, 'POST /api/auth/login (STU3 d2 via generic transfer)', 200);
      const stu3Jwt2 = stu3Login2.json().accessToken as string;
      cleanupTokens.push(stu3Jwt2);

      const rejectGenericGrant = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
        headers: {
          authorization: `Bearer ${procJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-grant-generic`,
        },
        payload: {
          p_attempt_id: attempt3Id,
          p_transfer_id: genericTransferId,
          p_reason: 'Tolak transfer generic',
          p_ttl_minutes: 10,
        },
      });
      expectHttpStatus(rejectGenericGrant, 'POST rpc_authorize_exam_recovery_grant (generic rejected)', 403);
      expect(rejectGenericGrant.json().code).toBe('GENERIC_TRANSFER_FORBIDDEN');

      // Also proves completed transfer WITHOUT explicit grant has ZERO implicit fallback for mismatched nonce
      const noImplicitFallback = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu3Jwt2}` },
        payload: {
          attempt_id: attempt3Id,
          continuity_nonce: 'nonce-f19-no-grant-fixture-f4e0a4847a7b8791dc093dc0',
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 2 }],
        },
      });
      expectHttpStatus(noImplicitFallback, 'POST reconcile-answers (no implicit transfer fallback)', 409);
      expect(noImplicitFallback.json().code).toBe('CONTINUITY_NONCE_MISMATCH');

      // 2. Attempt-bound transfer fences old stu3Jwt2 immediately (F14) and requires explicit recovery grant (F19)
      const xferRes = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': `${RUN_PREFIX}-attempt-transfer` },
        payload: {
          target_user_id: STU3_UID,
          reason: 'Transfer khusus attempt3 F19',
          exam_attempt_id: attempt3Id,
          confirm_action: true,
          reauth_password: 'StaffSl4#2026!',
        },
      });
      expectHttpStatus(xferRes, 'POST /api/auth/sessions/transfer (attempt3)', 200);
      const transfer3Id = String(xferRes.json().transferId);
      const transfer3Ticket = String(xferRes.json().transferTicket);

      const fencedOldMut = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: { authorization: `Bearer ${stu3Jwt2}` },
        payload: {
          p_attempt_id: attempt3Id,
          p_answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', revision: 9 }],
        },
      });
      expectHttpStatus(fencedOldMut, 'POST rpc_save_answer_batch (F14 fenced old session)', 401);
      expect(fencedOldMut.json().code).toBe('SESSION_FENCED_OR_REVOKED');

      const stu3Login3 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          identifier: STU3_ID,
          password: 'StuSl4#2026!',
          role_hint: 'SISWA',
          device_id: 'pg-f19-s3-d3',
          transfer_ticket: transfer3Ticket,
        },
      });
      expectHttpStatus(stu3Login3, 'POST /api/auth/login (STU3 d3 via attempt3 transfer)', 200);
      const stu3Jwt3 = stu3Login3.json().accessToken as string;
      cleanupTokens.push(stu3Jwt3);

      // Cross-account grant authorization rejected before the later exact-attempt guard (attempt4 using transfer bound to attempt3)
      const crossGrantAuth = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
        headers: {
          authorization: `Bearer ${procJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-grant-cross-auth`,
        },
        payload: {
          p_attempt_id: attempt4Id,
          p_transfer_id: transfer3Id,
          p_reason: 'Tolak lintas attempt',
          p_ttl_minutes: 10,
        },
      });
      expectHttpStatus(crossGrantAuth, 'POST rpc_authorize_exam_recovery_grant (cross attempt)', 403);
      expect(crossGrantAuth.json().code).toBe('TRANSFER_TARGET_MISMATCH');

      // Legitimate narrow recovery grant issued for attempt3
      const grantAuth = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
        headers: {
          authorization: `Bearer ${procJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-grant-3-ok`,
        },
        payload: {
          p_attempt_id: attempt3Id,
          p_transfer_id: transfer3Id,
          p_reason: 'Pemulihan sah perangkat baru STU3',
          p_ttl_minutes: 10,
        },
      });
      expectHttpStatus(grantAuth, 'POST rpc_authorize_exam_recovery_grant (valid)', 200);
      expect(grantAuth.json().granted).toBe(true);
      const grant3Id = String(grantAuth.json().grant_id);
      expect(grant3Id).toMatch(/^[0-9a-f-]{36}$/i);

      // Direct raw transferId passed as recovery_grant_id MUST fail (must be issued grant ID)
      const rawTransferAsGrant = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu3Jwt3}` },
        payload: {
          attempt_id: attempt3Id,
          continuity_nonce: 'nonce-f19-xfer-fixture-5719a69a35281ca81b8d6414',
          recovery_grant_id: transfer3Id,
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 2 }],
        },
      });
      expectHttpStatus(rawTransferAsGrant, 'POST reconcile-answers (raw transfer_id rejected)', 409);
      expect(rawTransferAsGrant.json().code).toBe('RECOVERY_GRANT_INVALID');

      // Cross-attempt consumption: STU4 using STU3's grant on attempt4 -> 403 CROSS_ATTEMPT_GRANT_FORBIDDEN
      const crossConsume = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu4Jwt}` },
        payload: {
          attempt_id: attempt4Id,
          continuity_nonce: 'nonce-f19-steal-fixture-63a978b31e6d2650c9fb6687',
          recovery_grant_id: grant3Id,
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', revision: 2 }],
        },
      });
      expectHttpStatus(crossConsume, 'POST reconcile-answers (cross-attempt grant consume)', 403);
      expect(crossConsume.json().code).toBe('CROSS_ATTEMPT_GRANT_FORBIDDEN');

      // Direct PG16 checks (F29 model) for RECOVERY_GRANT_EXPIRED, RECOVERY_GRANT_STALE_RESET, invalid caller session,
      // and RECOVERY_SESSION_MISMATCH. Each fixture change is committed by mas_migrator, probed by the real
      // mas_app_runtime -> authenticated role in a separate rolled-back transaction, and restored exactly afterwards.
      const stu3Claims = await loadVerifiedActiveSessionClaims(migrator, STU3_UID, 'SISWA', 'OFFICIAL');
      const stu4Claims = await loadVerifiedActiveSessionClaims(migrator, STU4_UID, 'SISWA', 'OFFICIAL');
      const ansGrantJson = JSON.stringify([
        { id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 2, source: 'BEACON_FLUSH' },
      ]);

      // Privileged inspection: the issued grant is bound to exactly the live d3 session and the current generation,
      // so each negative probe below can only fail on its own intended fence.
      // The grant's OLD (d2) session must already be fenced, so the later session-mismatch probe can only be rejected
      // by the redirected new-session binding (not by the "old session still ACTIVE" branch).
      const grantBinding = await migrator.query<{
        status: string;
        new_session_id: string;
        old_is_caller: boolean;
        old_session_live: boolean;
        expected_reset_count: number;
        expected_answer_reset_at: string | null;
        not_expired: boolean;
      }>(
        `SELECT g.status, g.new_session_id::text AS new_session_id,
                (g.old_session_id::text = $2) AS old_is_caller,
                (o.status = 'ACTIVE' AND o.fenced_at IS NULL) AS old_session_live,
                g.expected_reset_count,
                ${isoUtcMicrosSql('g.expected_answer_reset_at')} AS expected_answer_reset_at,
                g.expires_at > now() AS not_expired
           FROM public.exam_recovery_grants g
           JOIN auth.sessions o ON o.id = g.old_session_id
          WHERE g.id = $1::uuid;`,
        [grant3Id, stu3Claims.sid]
      );
      expect(grantBinding.rows).toEqual([
        {
          status: 'ISSUED',
          new_session_id: stu3Claims.sid,
          old_is_caller: false,
          old_session_live: false,
          expected_reset_count: 0,
          expected_answer_reset_at: null,
          not_expired: true,
        },
      ]);

      const reconcileWithGrantSql = `SELECT public.rpc_reconcile_supervised_answers($1::uuid, $2::jsonb, 'nonce-f19-xfer-fixture-5719a69a35281ca81b8d6414', $3::timestamptz, $4::int, $5::uuid) AS res;`;

      await withCommittedSyntheticFixture(
        migrator,
        {
          label: 'F19 expired recovery grant',
          apply: async (c) => {
            const snap = await c.query<{ status: string; expires_at_text: string }>(
              `SELECT status, ${isoUtcMicrosSql('expires_at')} AS expires_at_text FROM public.exam_recovery_grants WHERE id = $1::uuid FOR UPDATE;`,
              [grant3Id]
            );
            expect(snap.rows).toHaveLength(1);
            expect(snap.rows[0]!.status).toBe('ISSUED');
            const upd = await c.query(
              `UPDATE public.exam_recovery_grants SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid;`,
              [grant3Id]
            );
            expect(upd.rowCount).toBe(1);
            return { originalExpiresAtText: snap.rows[0]!.expires_at_text };
          },
          restore: async (c, snap) => {
            const res = await c.query(
              `UPDATE public.exam_recovery_grants SET expires_at = $2::timestamptz WHERE id = $1::uuid;`,
              [grant3Id, snap.originalExpiresAtText]
            );
            expect(res.rowCount).toBe(1);
          },
          verifyRestored: async (c, snap) => {
            const res = await c.query<{ restored: boolean; status: string; not_expired: boolean }>(
              `SELECT expires_at IS NOT DISTINCT FROM $2::timestamptz AS restored, status, expires_at > now() AS not_expired
                 FROM public.exam_recovery_grants WHERE id = $1::uuid;`,
              [grant3Id, snap.originalExpiresAtText]
            );
            // The restricted probe's EXPIRED transition was rolled back, so the grant must still be ISSUED.
            expect(res.rows).toEqual([{ restored: true, status: 'ISSUED', not_expired: true }]);
          },
        },
        async () =>
          withRestrictedAuthenticatedRollbackTx(pool, 'F19 expired recovery grant', stu3Claims, async (rc) => {
            const expiredRes = await rc.query<{ res: Record<string, unknown> }>(reconcileWithGrantSql, [
              attempt3Id,
              ansGrantJson,
              null,
              null,
              grant3Id,
            ]);
            expect(expiredRes.rows[0]?.res).toMatchObject({ reconciled: false, error_code: 'RECOVERY_GRANT_EXPIRED' });
          })
      );

      await withCommittedSyntheticFixture(
        migrator,
        {
          label: 'F19 stale-reset recovery grant',
          apply: async (c) => {
            const snap = await c.query<{ reset_count: number; answer_reset_at_text: string | null }>(
              `SELECT reset_count, ${isoUtcMicrosSql('answer_reset_at')} AS answer_reset_at_text FROM public.exam_attempts WHERE id = $1::uuid FOR UPDATE;`,
              [attempt3Id]
            );
            expect(snap.rows).toEqual([{ reset_count: 0, answer_reset_at_text: null }]);
            const upd = await c.query<{ reset_count: number; answer_reset_at_text: string }>(
              `UPDATE public.exam_attempts SET reset_count = reset_count + 1, answer_reset_at = now() WHERE id = $1::uuid
               RETURNING reset_count, ${isoUtcMicrosSql('answer_reset_at')} AS answer_reset_at_text;`,
              [attempt3Id]
            );
            expect(upd.rows).toHaveLength(1);
            expect(upd.rows[0]!.reset_count).toBe(1);
            return {
              originalResetCount: snap.rows[0]!.reset_count,
              originalResetAtText: snap.rows[0]!.answer_reset_at_text,
              newResetCount: upd.rows[0]!.reset_count,
              newResetAtText: upd.rows[0]!.answer_reset_at_text,
            };
          },
          restore: async (c, snap) => {
            const res = await c.query(
              `UPDATE public.exam_attempts SET reset_count = $2::int, answer_reset_at = $3::timestamptz WHERE id = $1::uuid;`,
              [attempt3Id, snap.originalResetCount, snap.originalResetAtText]
            );
            expect(res.rowCount).toBe(1);
          },
          verifyRestored: async (c, snap) => {
            const res = await c.query<{ restored: boolean }>(
              `SELECT (reset_count = $2::int AND answer_reset_at IS NOT DISTINCT FROM $3::timestamptz) AS restored
                 FROM public.exam_attempts WHERE id = $1::uuid;`,
              [attempt3Id, snap.originalResetCount, snap.originalResetAtText]
            );
            expect(res.rows).toEqual([{ restored: true }]);
            // The restricted probe's REVOKED transition was rolled back, so the grant must still be ISSUED.
            const grantState = await c.query<{ status: string }>(
              `SELECT status FROM public.exam_recovery_grants WHERE id = $1::uuid;`,
              [grant3Id]
            );
            expect(grantState.rows).toEqual([{ status: 'ISSUED' }]);
          },
        },
        async (snap) =>
          withRestrictedAuthenticatedRollbackTx(pool, 'F19 stale-reset recovery grant', stu3Claims, async (rc) => {
            // Client presents the CURRENT generation, so the attempt-level reset fences pass and only the grant's
            // stale generation binding (expected_reset_count=0) can reject the request.
            const staleResetRes = await rc.query<{ res: Record<string, unknown> }>(reconcileWithGrantSql, [
              attempt3Id,
              ansGrantJson,
              snap.newResetAtText,
              snap.newResetCount,
              grant3Id,
            ]);
            expect(staleResetRes.rows[0]?.res).toMatchObject({
              reconciled: false,
              error_code: 'RECOVERY_GRANT_STALE_RESET',
            });
          })
      );

      // DELIBERATE INVALID CLAIMS (not an ordinary verified HTTP operation): the student's real uid with a forged,
      // never-issued session id must be rejected by the live-session lookup itself.
      const forgedSidClaims: RestrictedJwtClaims = { ...stu3Claims, sid: crypto.randomUUID() };
      await withRestrictedAuthenticatedRollbackTx(pool, 'F19 forged caller session', forgedSidClaims, async (rc) => {
        await expectSqlStateInSavepoint(
          rc,
          'sp_invalid_caller_session',
          reconcileWithGrantSql,
          [attempt3Id, ansGrantJson, null, null, grant3Id],
          { sqlState: '42501', messageIncludes: 'Sesi peserta tidak lagi aktif atau telah dialihkan' }
        );
      });

      // Valid caller session must still be rejected when the grant's new-session binding is wrong.
      await withCommittedSyntheticFixture(
        migrator,
        {
          label: 'F19 recovery grant session binding mismatch',
          apply: async (c) => {
            const snap = await c.query<{ new_session_id: string; status: string }>(
              `SELECT new_session_id::text AS new_session_id, status FROM public.exam_recovery_grants WHERE id = $1::uuid FOR UPDATE;`,
              [grant3Id]
            );
            expect(snap.rows).toEqual([{ new_session_id: stu3Claims.sid, status: 'ISSUED' }]);
            const upd = await c.query(
              `UPDATE public.exam_recovery_grants SET new_session_id = $2::uuid WHERE id = $1::uuid;`,
              [grant3Id, stu4Claims.sid]
            );
            expect(upd.rowCount).toBe(1);
            return { originalNewSessionId: snap.rows[0]!.new_session_id };
          },
          restore: async (c, snap) => {
            const res = await c.query(
              `UPDATE public.exam_recovery_grants SET new_session_id = $2::uuid WHERE id = $1::uuid;`,
              [grant3Id, snap.originalNewSessionId]
            );
            expect(res.rowCount).toBe(1);
          },
          verifyRestored: async (c, snap) => {
            const res = await c.query<{ new_session_id: string; status: string }>(
              `SELECT new_session_id::text AS new_session_id, status FROM public.exam_recovery_grants WHERE id = $1::uuid;`,
              [grant3Id]
            );
            expect(res.rows).toEqual([{ new_session_id: snap.originalNewSessionId, status: 'ISSUED' }]);
          },
        },
        async () =>
          withRestrictedAuthenticatedRollbackTx(pool, 'F19 recovery grant session binding mismatch', stu3Claims, async (rc) => {
            const sessMismatchRes = await rc.query<{ res: Record<string, unknown> }>(reconcileWithGrantSql, [
              attempt3Id,
              ansGrantJson,
              null,
              null,
              grant3Id,
            ]);
            expect(sessMismatchRes.rows[0]?.res).toMatchObject({ reconciled: false, error_code: 'RECOVERY_SESSION_MISMATCH' });
          })
      );

      // 3. Valid single consumption rotates continuity_nonce, then allows identical-nonce replay ONLY, and blocks any 2nd rotation
      const consumeOk = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu3Jwt3}` },
        payload: {
          attempt_id: attempt3Id,
          continuity_nonce: 'nonce-f19-xfer-fixture-5719a69a35281ca81b8d6414',
          recovery_grant_id: grant3Id,
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 2, source: 'BEACON_FLUSH' }],
        },
      });
      expectHttpStatus(consumeOk, 'POST reconcile-answers (valid grant consume)', 200);
      expect(consumeOk.json()).toMatchObject({
        reconciled: true,
        upserted_count: 1,
        recovery_grant_id: grant3Id,
        grant_consumed_now: true,
        grant_replayed: false,
      });

      const replayOk = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu3Jwt3}` },
        payload: {
          attempt_id: attempt3Id,
          continuity_nonce: 'nonce-f19-xfer-fixture-5719a69a35281ca81b8d6414',
          recovery_grant_id: grant3Id,
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: 2, source: 'BEACON_FLUSH' }],
        },
      });
      expectHttpStatus(replayOk, 'POST reconcile-answers (same-nonce grant replay)', 200);
      expect(replayOk.json()).toMatchObject({
        reconciled: true,
        upserted_count: 0,
        idempotent_replays: 1,
        grant_replayed: true,
      });

      const secondRotationBlocked = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu3Jwt3}` },
        payload: {
          attempt_id: attempt3Id,
          continuity_nonce: 'nonce-f19-hijack-fixture-9c81cf705473b973da1b247d',
          recovery_grant_id: grant3Id,
          answers: [{ id_soal: 'SOAL-002', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', revision: 3 }],
        },
      });
      expectHttpStatus(secondRotationBlocked, 'POST reconcile-answers (2nd nonce rotation blocked)', 409);
      expect(secondRotationBlocked.json().code).toBe('RECOVERY_GRANT_ALREADY_CONSUMED');

      // Direct authenticated table access on exam_recovery_grants remains denied (privilege-level, not RLS-level)
      const grantTablePriv = await migrator.query<{ auth_sel: boolean; runtime_sel: boolean }>(
        `SELECT
           has_table_privilege('${RESTRICTED_DB_ROLE}', 'public.exam_recovery_grants', 'SELECT') AS auth_sel,
           has_table_privilege('${RUNTIME_LOGIN_ROLE}', 'public.exam_recovery_grants', 'SELECT') AS runtime_sel;`
      );
      expect(grantTablePriv.rows[0]).toEqual({ auth_sel: false, runtime_sel: false });
      const stu3ClaimsAfterConsume = await loadVerifiedActiveSessionClaims(migrator, STU3_UID, 'SISWA', 'OFFICIAL');
      await withRestrictedAuthenticatedRollbackTx(pool, 'F19 recovery grant table denial', stu3ClaimsAfterConsume, async (rc) => {
        await expectSqlStateInSavepoint(
          rc,
          'sp_grants_deny',
          `SELECT count(*)::int FROM public.exam_recovery_grants;`,
          [],
          '42501'
        );
      });

      // Finalize attempt3 & attempt4 cleanly
      for (const [label, tok, att] of [
        ['STU3', stu3Jwt3, attempt3Id],
        ['STU4', stu4Jwt, attempt4Id],
      ] as const) {
        const subR = await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_submit_exam_attempt',
          headers: { authorization: `Bearer ${tok}` },
          payload: { p_attempt_id: att, p_final_answers: [], p_status: 'SELESAI' },
        });
        expectHttpStatus(subR, `POST rpc_submit_exam_attempt (${label})`, 200);
      }

      const finalStates = await migrator.query<{ id: string; status: string }>(
        `SELECT id::text AS id, status FROM public.exam_attempts WHERE id = ANY($1::uuid[]) ORDER BY id;`,
        [[attempt3Id, attempt4Id]]
      );
      expect(finalStates.rows.map((r) => r.status)).toEqual(['SUBMITTED', 'SUBMITTED']);

      for (const tok of [stu3Jwt3, stu4Jwt, procJwt]) {
        const outRes = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${tok}` } });
        expectHttpStatus(outRes, 'POST /api/auth/logout (F19)', 200);
      }
    } catch (err) {
      scenarioFailed = true;
      throw err;
    } finally {
      // Revoke/logout cleanup also runs on assertion failures (idempotent for already-ended sessions).
      cleanupFailures += await logoutTrackedSessions(app, cleanupTokens);
      try {
        await app.close();
      } catch {
        cleanupFailures += 1;
      }
      if (cleanupFailures > 0 && scenarioFailed) {
        console.warn('F14/F19 scoped session cleanup failed after original test failure');
      }
    }
    if (cleanupFailures > 0) throw new Error('F14/F19 scoped session cleanup failed');
  }, SL4_PG_SCENARIO_TIMEOUT_MS);

  it('SL4-PG-03, SL4-PG-04 & F20: DI/AC 0-penalty, EC ACTIVE/INACTIVE gate, mandatory ACX idempotency (428), concurrency, audit immutability, & DS DB isolation', async () => {
    const migrator = migratorClient!;
    const pool = runtimePool!;
    const env = testEnv!;

    const app = buildApp({ config: env, pool, logger: false });
    const cleanupTokens: string[] = [];
    let scenarioFailed = false;
    let cleanupFailures = 0;
    try {
      const admLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: ADM_ID, password: 'AdminSl4#2026!', role_hint: 'ADMIN', device_id: 'pg-sl4-adm' },
      });
      expectHttpStatus(admLogin, 'POST /api/auth/login (ADM)', 200);
      const admJwt = admLogin.json().accessToken as string;
      cleanupTokens.push(admJwt);

      const stu2Login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: STU2_ID, password: 'StuSl4#2026!', role_hint: 'SISWA', device_id: 'pg-sl4-s2' },
      });
      expectHttpStatus(stu2Login, 'POST /api/auth/login (STU2)', 200);
      const stu2Jwt = stu2Login.json().accessToken as string;
      cleanupTokens.push(stu2Jwt);

      const start2 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: { p_sesi_id: SESI_2, p_paket_id: PAKET_2, p_session_token: SESI_TOKEN_2, p_continuity_nonce: 'nonce-s2-1-fixture-d03229479b7dcc4104aa2eab' },
      });
      expectHttpStatus(start2, 'POST rpc_start_official_exam (STU2)', 200);
      const attempt2Id = String(
        (start2.json().attempt as { id?: string } | undefined)?.id ?? start2.json().attempt_id ?? ''
      );

      // 1. DI/AC: AC-03/DI-02 invasive block + AC-04 0-penalty non-cheating signal + event_uuid deduplication
      const invasiveRes = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: {
          attempt_id: attempt2Id,
          expected_reset_count: 0,
          event_uuid: crypto.randomUUID(),
          event_category: 'DEVICE_INTEGRITY',
          signal_code: 'DI_CHECK',
          client_type: 'ANDROID_APP',
          signals: { camera_frame: 'blocked-binary', gps_coordinates: '0,0' },
        },
      });
      expectHttpStatus(invasiveRes, 'POST integrity/events (AC-03 invasive)', 400);
      expect(invasiveRes.json().code).toBe('INVASIVE_SURVEILLANCE_FORBIDDEN');

      const evUuid = crypto.randomUUID();
      const ev1 = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: {
          attempt_id: attempt2Id,
          expected_reset_count: 0,
          event_uuid: evUuid,
          event_category: 'NON_CHEATING_SIGNAL',
          signal_code: 'NETWORK_OFFLINE',
          client_type: 'WEB_BROWSER',
          signals: { offline_seconds: 18 },
        },
      });
      expectHttpStatus(ev1, 'POST integrity/events (AC-04 0-penalty)', 200);
      expect(ev1.json()).toMatchObject({
        recorded: true,
        idempotent_replay: false,
        server_verdict: 'ACCEPTED_NO_PENALTY',
        penalty_applied: false,
        answers_preserved: true,
      });

      const evDup = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: {
          attempt_id: attempt2Id,
          expected_reset_count: 0,
          event_uuid: evUuid,
          event_category: 'NON_CHEATING_SIGNAL',
          signal_code: 'NETWORK_OFFLINE',
          client_type: 'WEB_BROWSER',
        },
      });
      expectHttpStatus(evDup, 'POST integrity/events (event_uuid dedupe)', 200);
      expect(evDup.json().idempotent_replay).toBe(true);

      // 2. Supervised reconcile merges SOAL-002 rev 3 cleanly, then submit attempt2
      const recRes = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: {
          attempt_id: attempt2Id,
          expected_reset_count: 0,
          answers: [
            {
              id_soal: 'SOAL-002',
              answer_json: { type: 'PG', value: 'B' },
              legacy_answer: 'B',
              is_doubt: false,
              revision: 3,
              source: 'BEACON_FLUSH',
            },
          ],
          continuity_nonce: 'nonce-s2-1-fixture-d03229479b7dcc4104aa2eab',
        },
      });
      expectHttpStatus(recRes, 'POST reconcile-answers (STU2 rev 3)', 200);
      expect(recRes.json().reconciled).toBe(true);
      expect(recRes.json().upserted_count).toBe(1);

      const subRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_submit_exam_attempt',
        headers: { authorization: `Bearer ${stu2Jwt}` },
        payload: { p_attempt_id: attempt2Id, p_final_answers: [], p_status: 'SELESAI', p_expected_reset_count: 0, p_continuity_nonce: 'nonce-s2-1-fixture-d03229479b7dcc4104aa2eab', p_operation_id: crypto.randomUUID() },
      });
      expectHttpStatus(subRes, 'POST rpc_submit_exam_attempt (STU2)', 200);

      // 3. F20: Confirmed manual staff mutations WITHOUT Idempotency-Key MUST fail 428 IDEMPOTENCY_KEY_REQUIRED
      const noIdemPatch = await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${DISPOSABLE_PKG_ID}`,
        headers: { authorization: `Bearer ${admJwt}`, 'x-action-confirmed': 'true' },
        payload: { deskripsi: 'F20 Reject Tanpa Key' },
      });
      expectHttpStatus(noIdemPatch, 'PATCH question_packages (F20 no idempotency)', 428);
      expect(noIdemPatch.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const noIdemDelete = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/question_packages?paket_id=eq.${DISPOSABLE_PKG_ID}`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'x-reauth-password': 'AdminSl4#2026!',
        },
      });
      expectHttpStatus(noIdemDelete, 'DELETE question_packages (method forbidden)', 403);
      expect(noIdemDelete.json().code).toBe('FORBIDDEN_METHOD');

      const noIdemQuestionDelete = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-1`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'x-reauth-password': 'AdminSl4#2026!',
        },
      });
      expectHttpStatus(noIdemQuestionDelete, 'DELETE questions (F20 no idempotency)', 428);
      expect(noIdemQuestionDelete.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      // 4. EC ACTIVE while sessions remain open -> DELETE fails 409 EXAM_CONTINUITY_BLOCKED
      const ecActive = await app.inject({
        method: 'GET',
        url: `/api/exam/continuity/status?period_id=${encodeURIComponent(periodId)}`,
        headers: { authorization: `Bearer ${admJwt}` },
      });
      expectHttpStatus(ecActive, 'GET /api/exam/continuity/status (ACTIVE)', 200);
      expect(ecActive.json().continuityState).toBe('ACTIVE');
      expect(ecActive.json().disruptiveOpsBlocked).toBe(true);

      const blockedDel = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-1`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'x-reauth-password': 'AdminSl4#2026!',
          'idempotency-key': `${RUN_PREFIX}-idem-blocked-del`,
        },
      });
      expectHttpStatus(blockedDel, 'DELETE questions (EC ACTIVE blocked)', 409);
      expect(blockedDel.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

      // 5. Close ALL synthetic sessions and finish any lingering synthetic attempts -> EC becomes INACTIVE unconditionally
      // (committed privileged synthetic fixture transition; intentionally not restored: closure is the end state)
      await runPrivilegedFixtureTx(migrator, 'SL4-PG-03 synthetic exam closure', async (c) => {
        const closedSessions = await c.query(
          `UPDATE public.exam_sessions SET status = 'SELESAI' WHERE sesi_id IN ($1, $2);`,
          [SESI_1, SESI_2]
        );
        expect(closedSessions.rowCount).toBe(2);
        await c.query(
          `UPDATE public.exam_attempts SET status = 'STOPPED', submitted_at = now()
            WHERE status = 'IN_PROGRESS' AND sesi_id IN ($1, $2) AND id_siswa = ANY($3::text[]);`,
          [SESI_1, SESI_2, [STU1_ID, STU2_ID, STU3_ID, STU4_ID]]
        );
      });
      const ecCheck = await app.inject({
        method: 'GET',
        url: '/api/exam/continuity/status',
        headers: { authorization: `Bearer ${admJwt}` },
      });
      expectHttpStatus(ecCheck, 'GET /api/exam/continuity/status (INACTIVE)', 200);
      expect(ecCheck.json().continuityState).toBe('INACTIVE');
      expect(ecCheck.json().disruptiveOpsBlocked).toBe(false);

      // F13: Missing confirmation returns 428 CONFIRMATION_REQUIRED
      const unconfPatch = await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${DISPOSABLE_PKG_ID}`,
        headers: { authorization: `Bearer ${admJwt}` },
        payload: { deskripsi: 'Uji Tanpa Konfirmasi' },
      });
      expectHttpStatus(unconfPatch, 'PATCH question_packages (no confirm)', 428);
      expect(unconfPatch.json().code).toBe('CONFIRMATION_REQUIRED');

      // F13/F20: Atomic concurrent duplicate idempotency in real PG16
      const idemDel = `${RUN_PREFIX}-idem-del`;
      const [delA, delB] = await Promise.all([
        app.inject({
          method: 'DELETE',
          url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-1`,
          headers: {
            authorization: `Bearer ${admJwt}`,
            'x-action-confirmed': 'true',
            'x-reauth-password': 'AdminSl4#2026!',
            'idempotency-key': idemDel,
          },
        }),
        app.inject({
          method: 'DELETE',
          url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-1`,
          headers: {
            authorization: `Bearer ${admJwt}`,
            'x-action-confirmed': 'true',
            'x-reauth-password': 'AdminSl4#2026!',
            'idempotency-key': idemDel,
          },
        }),
      ]);
      expectHttpStatus(delA, 'DELETE questions concurrent A', 200);
      expectHttpStatus(delB, 'DELETE questions concurrent B', 200);
      const replayFlags = [delA.json().idempotentReplay === true, delB.json().idempotentReplay === true];
      expect(replayFlags.filter(Boolean)).toHaveLength(1);

      const delReplay = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-1`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'x-reauth-password': 'AdminSl4#2026!',
          'idempotency-key': idemDel,
        },
      });
      expectHttpStatus(delReplay, 'DELETE questions sequential replay', 200);
      expect(delReplay.json().idempotentReplay).toBe(true);

      const delConflict = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/questions?paket_id=eq.${DISPOSABLE_PKG_ID}&id_soal=eq.SOAL-DEL-2`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'x-reauth-password': 'AdminSl4#2026!',
          'idempotency-key': idemDel,
        },
      });
      expectHttpStatus(delConflict, 'DELETE questions key reuse conflict', 409);
      expect(delConflict.json().code).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');
      const remaining = await migrator.query<{ id_soal: string }>(
        `SELECT id_soal FROM public.questions WHERE paket_id = $1 ORDER BY id_soal;`,
        [DISPOSABLE_PKG_ID]
      );
      expect(remaining.rows).toEqual([{ id_soal: 'SOAL-DEL-2' }]);
      const packageRetained = await migrator.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.question_packages WHERE paket_id = $1;`,
        [DISPOSABLE_PKG_ID]
      );
      expect(packageRetained.rows[0]?.n).toBe(1);

      // 6. Verify single truthful audit row & savepoint-isolated 42501 checks (no 25P02 aborted tx)
      const auditRes = await migrator.query<{ id: string; confirmed_explicitly: boolean }>(
        `SELECT id, confirmed_explicitly FROM public.operational_action_audit WHERE actor_user_id = $1::uuid AND action_name = 'REST_DELETE_QUESTIONS';`,
        [ADM_UID]
      );
      expect(auditRes.rows).toHaveLength(1);
      expect(auditRes.rows[0]!.confirmed_explicitly).toBe(true);

      // Privilege-level denials (catalog proof first, so the 42501 below is the privilege branch, not RLS/claims),
      // executed by the real application role with the Admin's ordinary verified live-session claims.
      const internalTablePriv = await migrator.query<{
        audit_del: boolean;
        audit_upd: boolean;
        idem_sel: boolean;
        grants_sel: boolean;
        runtime_audit_del: boolean;
      }>(
        `SELECT
           has_table_privilege('${RESTRICTED_DB_ROLE}', 'public.operational_action_audit', 'DELETE') AS audit_del,
           has_table_privilege('${RESTRICTED_DB_ROLE}', 'public.operational_action_audit', 'UPDATE') AS audit_upd,
           has_table_privilege('${RESTRICTED_DB_ROLE}', 'public.operational_action_idempotency', 'SELECT') AS idem_sel,
           has_table_privilege('${RESTRICTED_DB_ROLE}', 'public.exam_recovery_grants', 'SELECT') AS grants_sel,
           has_table_privilege('${RUNTIME_LOGIN_ROLE}', 'public.operational_action_audit', 'DELETE') AS runtime_audit_del;`
      );
      expect(internalTablePriv.rows[0]).toEqual({
        audit_del: false,
        audit_upd: false,
        idem_sel: false,
        grants_sel: false,
        runtime_audit_del: false,
      });
      const admClaims = await loadVerifiedActiveSessionClaims(migrator, ADM_UID, 'ADMIN', 'OFFICIAL');
      await withRestrictedAuthenticatedRollbackTx(pool, 'SL4-PG-04 audit/idempotency/grant privilege denials', admClaims, async (rc) => {
        await expectSqlStateInSavepoint(
          rc,
          'sp_audit_del_deny',
          `DELETE FROM public.operational_action_audit WHERE id = $1::uuid;`,
          [auditRes.rows[0]!.id],
          '42501'
        );
        await expectSqlStateInSavepoint(
          rc,
          'sp_idem_sel_deny',
          `SELECT count(*)::int FROM public.operational_action_idempotency;`,
          [],
          '42501'
        );
        await expectSqlStateInSavepoint(
          rc,
          'sp_grants_sel_deny',
          `SELECT count(*)::int FROM public.exam_recovery_grants;`,
          [],
          '42501'
        );
      });
      const auditStillPresent = await migrator.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.operational_action_audit WHERE id = $1::uuid;`,
        [auditRes.rows[0]!.id]
      );
      expect(auditStillPresent.rows[0]?.n).toBe(1);

      // F14: Log out ADM_UID then verify revoked token cannot pass lock_for_mutation: true REST PATCH
      const admLogout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${admJwt}` } });
      expectHttpStatus(admLogout, 'POST /api/auth/logout (ADM)', 200);

      const revokedAdmPatch = await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${PAKET_2}`,
        headers: {
          authorization: `Bearer ${admJwt}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `${RUN_PREFIX}-revoked-adm`,
        },
        payload: { deskripsi: 'Mutasi Sesi Dicabut' },
      });
      expectHttpStatus(revokedAdmPatch, 'PATCH question_packages (revoked ADM session)', 401);
      expect(revokedAdmPatch.json().code).toBe('SESSION_FENCED_OR_REVOKED');

      const stu2Out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${stu2Jwt}` } });
      expectHttpStatus(stu2Out, 'POST /api/auth/logout (STU2)', 200);

      // 7. DS: DB-level assert_official_jwt_env() blocks SIMULATION claim env directly inside PostgreSQL (savepoint).
      // The SIM account logs in first so the restricted probe carries its genuine SIMULATION live-session claims;
      // EXECUTE is granted to authenticated, so the 42501 can only come from the environment isolation guard.
      const simLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: `sl4.sim.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, password: 'AdminSl4#2026!', device_id: 'pg-sl4-sim' },
      });
      expectHttpStatus(simLogin, 'POST /api/auth/login (SIM)', 200);
      const simJwt = simLogin.json().accessToken as string;
      cleanupTokens.push(simJwt);

      const continuityExec = await migrator.query<{ auth_exec: boolean }>(
        `SELECT has_function_privilege('${RESTRICTED_DB_ROLE}', 'public.rpc_get_exam_continuity_status(text)', 'EXECUTE') AS auth_exec;`
      );
      expect(continuityExec.rows[0]).toEqual({ auth_exec: true });
      const simClaims = await loadVerifiedActiveSessionClaims(migrator, SIM_UID, 'ADMIN', 'SIMULATION');
      await withRestrictedAuthenticatedRollbackTx(pool, 'DS simulation env DB guard', simClaims, async (rc) => {
        await expectSqlStateInSavepoint(
          rc,
          'sp_ds_env_deny',
          `SELECT public.rpc_get_exam_continuity_status(NULL);`,
          [],
          { sqlState: '42501', messageIncludes: 'Sesi simulasi dilarang mengakses atau memutasi data ujian resmi' }
        );
      });

      const simGateway = await app.inject({
        method: 'GET',
        url: '/api/database/records/exam_periods',
        headers: { authorization: `Bearer ${simJwt}` },
      });
      expectHttpStatus(simGateway, 'GET exam_periods (SIM denied)', 403);
      expect(simGateway.json().code).toBe('ENV_SCOPE_MISMATCH');

      const simIso = await app.inject({
        method: 'GET',
        url: '/api/simulation/isolation-status',
        headers: { authorization: `Bearer ${simJwt}` },
      });
      expectHttpStatus(simIso, 'GET /api/simulation/isolation-status (SIM)', 200);
      expect(simIso.json().callerEnv).toBe('SIMULATION');

      const simOut = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${simJwt}` } });
      expectHttpStatus(simOut, 'POST /api/auth/logout (SIM)', 200);
    } catch (err) {
      scenarioFailed = true;
      throw err;
    } finally {
      // Revoke/logout cleanup also runs on assertion failures (idempotent for already-ended sessions).
      cleanupFailures += await logoutTrackedSessions(app, cleanupTokens);
      try {
        await app.close();
      } catch {
        cleanupFailures += 1;
      }
      if (cleanupFailures > 0 && scenarioFailed) {
        console.warn('SL4-PG-03/04 scoped session cleanup failed after original test failure');
      }
    }
    if (cleanupFailures > 0) throw new Error('SL4-PG-03/04 scoped session cleanup failed');
  }, SL4_PG_SCENARIO_TIMEOUT_MS);
});
