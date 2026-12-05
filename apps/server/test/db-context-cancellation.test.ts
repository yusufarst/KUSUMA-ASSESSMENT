import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import {
  DbCommitAmbiguousError,
  DbContextValidationError,
  DbTransactionRolledBackError,
  withDbContext,
  type DbIdentityContext,
  type DbTransactionClient,
} from '../src/db/context.js';
import {
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
} from '../src/db/isolationGuard.js';
import { createRuntimePool } from '../src/db/pool.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
loadLocalEnvFileIfPresent(serverRoot);

const dbConfig = validateEnv({
  ...process.env,
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_NAME: 'mas_v4_sl2_test',
}).db;

const ADMIN_UID = '00000000-0000-4000-8000-000000000001';
const RUN_TAG = `SL2R08-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

describe('SL2-R08 & SL2-R08A: Transaction Lifecycle, Session-State Hygiene, Confirmed COMMIT & Cancellation Hardening', () => {
  let runtimePool: PgPool;
  let migratorClient: PgClient;

  beforeAll(async () => {
    runtimePool = createRuntimePool(dbConfig);
    migratorClient = new Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: 'mas_migrator',
      password: process.env.MAS_PG_MIGRATOR_PASSWORD,
      connectionTimeoutMillis: 5000,
    });
    await migratorClient.connect();
    const provider = resolveConfiguredClusterProvider();
    await verifyIsolatedPostgres16Target(migratorClient, {
      requireDisposableTestDb: true,
      bootstrapMode: 'EXISTING_DATABASE',
      ...(provider === 'NATIVE_PG16_STAGING'
        ? {
            nativeClusterBinding: {
              host: dbConfig.host,
              port: dbConfig.port,
              expectedDatabase: dbConfig.database,
            },
          }
        : {
            dockerClusterBinding: {
              host: dbConfig.host,
              port: dbConfig.port,
              expectedDatabase: dbConfig.database,
            },
          }),
    });

    await migratorClient.query(
      `INSERT INTO auth.users (id, email, email_verified, profile) VALUES
        ($1, 'sl2-syn-admin-anchor@mas.sman1mlati.local', TRUE, '{"name":"Admin Sintetis SL2"}'::jsonb)
       ON CONFLICT (id) DO NOTHING;`,
      [ADMIN_UID]
    );
    await migratorClient.query(
      `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES
        ($1, 'ADMIN', 'SL2-SYN-ADM-ANCHOR', TRUE, FALSE)
       ON CONFLICT (user_id) DO NOTHING;`,
      [ADMIN_UID]
    );
  });

  afterAll(async () => {
    await migratorClient
      .query(`DELETE FROM public.rooms WHERE ruang_id LIKE $1`, [`${RUN_TAG}-%`])
      .catch(() => undefined);
    await migratorClient?.end().catch(() => undefined);
    await runtimePool?.end();
  });

  it('SL2-R08A (Part A): prevents callback lifecycle hijack, post-completion reuse, unawaited queries, and session-level state leakage across poolMax=1', async () => {
    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    let capturedHandle: DbTransactionClient | undefined;

    try {
      // 1. Callback receives frozen restricted handle (no release/end/connection) and preserves pooling (same backend PID)
      const firstPid = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (tx) => {
          capturedHandle = tx;
          expect(Object.isFrozen(tx)).toBe(true);
          expect('release' in tx).toBe(false);
          expect('end' in tx).toBe(false);
          expect('connection' in tx).toBe(false);
          expect('on' in tx).toBe(false);

          // Legitimate string literals containing SQL keywords must NOT be falsely rejected
          const litRes = await tx.query<{ a: string; b: string }>(`SELECT 'COMMIT' AS a, 'SET ROLE' AS b;`);
          expect(litRes.rows[0]).toEqual({ a: 'COMMIT', b: 'SET ROLE' });

          // Sneaky session-scoped mutations via SQL function `set_config(..., false)` (bypassing static SET checks)
          await tx.query(`SELECT set_config('app.leaked_secret', 'ADMIN_SECRET', false);`);
          await tx.query(`SELECT set_config('statement_timeout', '99999', false);`);
          await tx.query(`SELECT set_config('role', 'authenticated', false);`);
          await tx.query(
            `SELECT set_config('request.jwt.claims', $1, false);`,
            [JSON.stringify({ sub: ADMIN_UID, role: 'authenticated' })]
          );

          const pidRes = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
          return pidRes.rows[0]!.pid;
        }
      );

      // 2. Post-completion callback reuse MUST fail closed without touching the pooled connection
      expect(capturedHandle).toBeDefined();
      await expect(capturedHandle!.query('SELECT 1')).rejects.toMatchObject({
        code: 'TRANSACTION_CONTEXT_CLOSED',
      });

      // 3. Immediate next request on poolMax=1 reuses the SAME backend PID cleanly with ZERO leaked session state
      const secondCheck = await withDbContext(singlePool, { mode: 'anon' }, async (tx) => {
        const res = await tx.query<{
          pid: number;
          cur_user: string;
          uid: string | null;
          role: string | null;
          leaked: string | null;
          timeout: string;
        }>(`
          SELECT
            pg_backend_pid() AS pid,
            current_user AS cur_user,
            auth.uid() AS uid,
            auth.role() AS role,
            NULLIF(current_setting('app.leaked_secret', true), '') AS leaked,
            current_setting('statement_timeout') AS timeout;
        `);
        return res.rows[0]!;
      });

      expect(secondCheck).toEqual({
        pid: firstPid, // Proves pooling is preserved (healthy connection reused after DISCARD ALL)
        cur_user: 'anon',
        uid: null,
        role: 'anon',
        leaked: null,
        timeout: '15s',
      });

      // 4. Error path session-state hygiene: set_config(..., false) + thrown error MUST NOT leak to next borrower
      await expect(
        withDbContext(singlePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (tx) => {
          await tx.query(`SELECT set_config('app.leaked_on_err', 'ERR_SECRET', false);`);
          throw new Error('SIMULATED_APP_ERROR');
        })
      ).rejects.toThrow('SIMULATED_APP_ERROR');

      const afterErrCheck = await withDbContext(singlePool, { mode: 'anon' }, async (tx) => {
        const res = await tx.query<{ pid: number; leaked: string | null }>(
          `SELECT pg_backend_pid() AS pid, NULLIF(current_setting('app.leaked_on_err', true), '') AS leaked;`
        );
        return res.rows[0]!;
      });
      expect(afterErrCheck).toEqual({ pid: firstPid, leaked: null });

      // 5. Direct transaction lifecycle control & session-level SET/RESET commands blocked by Layer 1
      for (const forbiddenLifecycle of [
        'COMMIT',
        'ROLLBACK',
        'BEGIN',
        'START TRANSACTION',
        'END',
        'SELECT 1; COMMIT;',
        '/* nested /* comment */ */ COMMIT',
      ]) {
        await expect(
          withDbContext(singlePool, { mode: 'anon' }, (tx) => tx.query(forbiddenLifecycle))
        ).rejects.toMatchObject({ code: 'TRANSACTION_LIFECYCLE_CONTROL_FORBIDDEN' });
      }

      for (const forbiddenSession of [
        "SET work_mem = '64MB'",
        "SET app.custom_leak = '1'",
        'SET ROLE anon',
        'RESET ROLE',
        'RESET ALL',
        'DISCARD ALL',
        'CREATE TEMP TABLE leaked_tmp (id INT)',
      ]) {
        await expect(
          withDbContext(singlePool, { mode: 'anon' }, (tx) => tx.query(forbiddenSession))
        ).rejects.toMatchObject({ code: 'SESSION_STATE_MUTATION_FORBIDDEN' });
      }

      // 6. Unawaited / fire-and-forget callback query MUST fail closed without committing & safely recover pool
      const unawaitedRoomId = `${RUN_TAG}-UNAWAITED`;
      let danglingPromise: Promise<unknown> | undefined;
      await expect(
        withDbContext(singlePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (tx) => {
          await tx.query(
            `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Unawaited', 20, 'AKTIF')`,
            [unawaitedRoomId]
          );
          danglingPromise = tx.query('SELECT pg_sleep(1)');
          danglingPromise.catch(() => undefined);
          return 'false-success';
        })
      ).rejects.toMatchObject({ code: 'UNAWAITED_TRANSACTION_QUERIES' });

      // Pool recovers cleanly and uncommitted insert was NOT persisted
      const verifyUnawaited = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (tx) => {
          const r = await tx.query(`SELECT 1 FROM public.rooms WHERE ruang_id = $1`, [unawaitedRoomId]);
          return r.rowCount;
        }
      );
      expect(verifyUnawaited).toBe(0);
    } finally {
      await singlePool.end();
    }
  });

  it('SL2-R08A (Part B): distinguishes confirmed COMMIT vs confirmed ROLLBACK on aborted tx without false success and keeps pool reusable', async () => {
    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    const committedRoomId = `${RUN_TAG}-CONFIRMED-COMMIT`;
    const rolledBackRoomId = `${RUN_TAG}-CONFIRMED-ROLLBACK`;
    const hijackRoomId = `${RUN_TAG}-LIFECYCLE-HIJACK`;

    try {
      // 1. Normal successful COMMIT persists data and returns callback value
      const committedRes = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Valid Commit', 30, 'AKTIF')`,
            [committedRoomId]
          );
          const pid = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
          return { saved: true, pid: pid.rows[0]!.pid };
        }
      );
      expect(committedRes.saved).toBe(true);

      // 2, 3, 4, 5. Write succeeds, subsequent SQL error is CAUGHT inside callback (leaving tx in 25P02 aborted state),
      // callback tries to return { saved: true } -> PostgreSQL COMMIT returns 'ROLLBACK' tag -> MUST throw DbTransactionRolledBackError!
      await expect(
        withDbContext(singlePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (tx) => {
          await tx.query(
            `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Must Not Persist', 30, 'AKTIF')`,
            [rolledBackRoomId]
          );
          try {
            await tx.query(`SELECT 1 / 0 AS boom;`);
          } catch {
            // Intentionally swallowed error leaving PostgreSQL transaction aborted (25P02)
          }
          // Callback erroneously returns success — wrapper MUST refuse and throw DbTransactionRolledBackError
          return { saved: true, answerSaved: true };
        })
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof DbTransactionRolledBackError &&
          err.code === 'TRANSACTION_ROLLED_BACK' &&
          err.confirmedRollback === true &&
          err.commitOutcomeAmbiguous === false &&
          err.commandTag === 'ROLLBACK'
        );
      });

      // 6. Callback attempting COMMIT after insert is blocked and write is rolled back
      await expect(
        withDbContext(singlePool, { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' }, async (tx) => {
          await tx.query(
            `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Must Not Commit Via Hijack', 30, 'AKTIF')`,
            [hijackRoomId]
          );
          await tx.query('COMMIT');
          return { saved: true };
        })
      ).rejects.toMatchObject({ code: 'TRANSACTION_LIFECYCLE_CONTROL_FORBIDDEN' });

      // 7. Connection reuse remains safe on poolMax=1 and verifies exact persistence state
      const postCheck = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (tx) => {
          const rows = await tx.query<{ ruang_id: string }>(
            `SELECT ruang_id FROM public.rooms WHERE ruang_id IN ($1, $2, $3) ORDER BY ruang_id;`,
            [committedRoomId, rolledBackRoomId, hijackRoomId]
          );
          const pid = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
          return {
            persisted: rows.rows.map((r) => r.ruang_id),
            pid: pid.rows[0]!.pid,
          };
        }
      );

      expect(postCheck.persisted).toEqual([committedRoomId]);
      expect(postCheck.pid).toBe(committedRes.pid);
    } finally {
      await singlePool.end();
    }
  });

  it('rejects invalid statementTimeoutMs strictly instead of clamping and enforces fail-closed JWT claim matrix', async () => {
    for (const invalidTimeout of [Number.NaN, 0, -50, 50, 120_001, 1_500.25, Number.POSITIVE_INFINITY]) {
      await expect(
        withDbContext(runtimePool, { mode: 'anon' }, async () => true, {
          statementTimeoutMs: invalidTimeout,
        })
      ).rejects.toMatchObject({ code: 'INVALID_STATEMENT_TIMEOUT' });
    }

    await expect(
      withDbContext(runtimePool, { mode: 'authenticated', userId: 'not-a-uuid' }, async () => true)
    ).rejects.toBeInstanceOf(DbContextValidationError);

    await expect(
      withDbContext(
        runtimePool,
        { mode: 'mas_migrator' } as unknown as DbIdentityContext,
        async () => true
      )
    ).rejects.toBeInstanceOf(DbContextValidationError);

    await expect(
      withDbContext(
        runtimePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'SUPERADMIN' as unknown as 'ADMIN' },
        async () => true
      )
    ).rejects.toBeInstanceOf(DbContextValidationError);

    const sqlClient = await runtimePool.connect();
    try {
      await sqlClient.query('BEGIN');
      await sqlClient.query('SET LOCAL ROLE authenticated');

      let res = await sqlClient.query<{ uid: string | null; role: string | null }>(
        `SELECT auth.uid() AS uid, auth.role() AS role;`
      );
      expect(res.rows[0]).toEqual({ uid: null, role: null });

      await sqlClient.query(
        `SELECT
          set_config('request.jwt.claims', '', true),
          set_config('request.jwt.claim.sub', $1, true),
          set_config('request.jwt.claim.role', 'authenticated', true);`,
        [ADMIN_UID]
      );
      res = await sqlClient.query<{ uid: string | null; role: string | null }>(
        `SELECT auth.uid() AS uid, auth.role() AS role;`
      );
      expect(res.rows[0]).toEqual({ uid: null, role: null });

      await sqlClient.query(
        `SELECT set_config('request.jwt.claims', $1, true);`,
        [JSON.stringify({ sub: ADMIN_UID })]
      );
      res = await sqlClient.query<{ uid: string | null; role: string | null }>(
        `SELECT auth.uid() AS uid, auth.role() AS role;`
      );
      expect(res.rows[0]).toEqual({ uid: null, role: null });

      await sqlClient.query(
        `SELECT
          set_config('request.jwt.claims', $1, true),
          set_config('request.jwt.claim.sub', $2, true),
          set_config('request.jwt.claim.role', 'authenticated', true);`,
        [JSON.stringify({ sub: ADMIN_UID, role: 'authenticated' }), crypto.randomUUID()]
      );
      res = await sqlClient.query<{ uid: string | null; role: string | null }>(
        `SELECT auth.uid() AS uid, auth.role() AS role;`
      );
      expect(res.rows[0]?.uid).toBeNull();

      await sqlClient.query(
        `SELECT
          set_config('request.jwt.claims', $1, true),
          set_config('request.jwt.claim.sub', '', true),
          set_config('request.jwt.claim.role', 'anon', true);`,
        [JSON.stringify({ sub: ADMIN_UID, role: 'anon' })]
      );
      res = await sqlClient.query<{ uid: string | null; role: string | null }>(
        `SELECT auth.uid() AS uid, auth.role() AS role;`
      );
      expect(res.rows[0]).toEqual({ uid: null, role: null });

      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }
  });

  it('handles AbortSignal while waiting on saturated poolMax=1 acquisition without leaking connections', async () => {
    const singlePool = createRuntimePool({
      ...dbConfig,
      poolMax: 1,
      connectTimeoutMs: 5_000,
    });

    const holder = await singlePool.connect();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 50);

    try {
      const t0 = Date.now();
      await expect(
        withDbContext(singlePool, { mode: 'anon' }, async () => true, { signal: ac.signal })
      ).rejects.toMatchObject({ code: 'ABORTED_WHILE_WAITING_FOR_CONNECTION' });
      expect(Date.now() - t0).toBeLessThan(1_000);
    } finally {
      clearTimeout(timer);
      holder.release();
    }

    await new Promise((r) => setTimeout(r, 50));
    try {
      const ok = await withDbContext(singlePool, { mode: 'anon' }, async (c) => {
        const res = await c.query<{ v: number }>('SELECT 1 AS v');
        return res.rows[0]?.v;
      });
      expect(ok).toBe(1);
    } finally {
      await singlePool.end();
    }
  });

  it('aborts in-flight query promptly, discards connection, rolls back server writes, and handles abort-before-COMMIT', async () => {
    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    const inFlightRoomId = `${RUN_TAG}-ABORT-INFLIGHT`;
    const beforeCommitRoomId = `${RUN_TAG}-ABORT-PRECOMMIT`;

    try {
      const ac1 = new AbortController();
      setTimeout(() => ac1.abort(), 60);
      const t0 = Date.now();
      await expect(
        withDbContext(
          singlePool,
          { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
          async (c) => {
            await c.query(
              `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Harus Batal InFlight', 20, 'AKTIF')`,
              [inFlightRoomId]
            );
            await c.query('SELECT pg_sleep(5)');
          },
          { signal: ac1.signal }
        )
      ).rejects.toMatchObject({ code: 'ABORTED_IN_TRANSACTION' });
      expect(Date.now() - t0).toBeLessThan(1_500);

      const ac2 = new AbortController();
      await expect(
        withDbContext(
          singlePool,
          { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
          async (c) => {
            await c.query(
              `INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES ($1, 'Harus Batal PreCommit', 20, 'AKTIF')`,
              [beforeCommitRoomId]
            );
            ac2.abort();
            return true;
          },
          { signal: ac2.signal }
        )
      ).rejects.toMatchObject({ code: 'ABORTED_IN_TRANSACTION' });

      const checkRes = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (c) => {
          const r = await c.query(
            `SELECT ruang_id FROM public.rooms WHERE ruang_id IN ($1, $2)`,
            [inFlightRoomId, beforeCommitRoomId]
          );
          return r.rowCount;
        }
      );
      expect(checkRes).toBe(0);
    } finally {
      await singlePool.end();
    }
  });

  it('throws DbCommitAmbiguousError on COMMIT failure or abort during COMMIT without claiming rollback or auto-retrying', async () => {
    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    let callbackRuns = 0;
    try {
      const acCommit = new AbortController();
      await expect(
        withDbContext(
          singlePool,
          { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
          async (c) => {
            callbackRuns += 1;
            await c.query('SELECT 1');
            return 'done';
          },
          {
            signal: acCommit.signal,
            beforeCommitQuery: async () => {
              acCommit.abort();
            },
          }
        )
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof DbCommitAmbiguousError &&
          err.code === 'COMMIT_OUTCOME_AMBIGUOUS' &&
          err.confirmedRollback === false &&
          err.commitOutcomeAmbiguous === true &&
          err.discardConnection === true
        );
      });
      expect(callbackRuns).toBe(1); // Proves zero automatic retry

      await expect(
        withDbContext(
          singlePool,
          { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
          async (c) => {
            await c.query('SELECT 1');
            return 'done';
          },
          {
            beforeCommitQuery: async (c) => {
              const stream = (c as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream;
              stream?.destroy();
            },
          }
        )
      ).rejects.toBeInstanceOf(DbCommitAmbiguousError);

      const ok = await withDbContext(singlePool, { mode: 'anon' }, async (c) => {
        const r = await c.query<{ v: number }>('SELECT 42 AS v');
        return r.rows[0]?.v;
      });
      expect(ok).toBe(42);
    } finally {
      await singlePool.end();
    }
  });

  it('enforces statementTimeoutMs (57014) and recovers pool cleanly when ROLLBACK also fails', async () => {
    const singlePool = createRuntimePool({ ...dbConfig, poolMax: 1 });
    try {
      await expect(
        withDbContext(
          singlePool,
          { mode: 'anon' },
          (c) => c.query('SELECT pg_sleep(1)'),
          { statementTimeoutMs: 120 }
        )
      ).rejects.toMatchObject({ code: '57014' });

      await expect(
        withDbContext(
          singlePool,
          { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
          async () => {
            throw new Error('SIMULATED_ERROR_BEFORE_BROKEN_ROLLBACK');
          },
          {
            beforeRollbackQuery: async (c) => {
              const stream = (c as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream;
              stream?.destroy();
            },
          }
        )
      ).rejects.toThrow('SIMULATED_ERROR_BEFORE_BROKEN_ROLLBACK');

      const next = await withDbContext(
        singlePool,
        { mode: 'authenticated', userId: ADMIN_UID, appRole: 'ADMIN' },
        async (c) => {
          const r = await c.query<{ uid: string; role: string }>(
            `SELECT auth.uid()::text AS uid, public.current_app_role() AS role;`
          );
          return r.rows[0];
        }
      );
      expect(next).toEqual({ uid: ADMIN_UID, role: 'ADMIN' });
    } finally {
      await singlePool.end();
    }
  });
});
