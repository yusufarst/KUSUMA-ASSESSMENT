import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import { createVerifiedDisposableTestDatabase, dropVerifiedDisposableTestDatabase } from '../src/db/disposableTestDb.js';
import { verifyIsolatedPostgres16Target } from '../src/db/isolationGuard.js';
import { APPROVED_MIGRATION_MANIFEST, PRODUCTION_BOOTSTRAP_VARIANT_STEP23, PRODUCTION_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { createRuntimePool, verifyDatabaseReadiness } from '../src/db/pool.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL9 successor (ledger 35) - native PostgreSQL 16 acceptance suite for step 35 (database-enforced PRODUCTION identity) on the STAGING
 * cluster with run-scoped DISPOSABLE databases only (no official data, no persistent database touched, no production database created).
 *   PG-01 fresh bootstrap through all 35 steps: staging identity unchanged by step 35; v35 constraints + binding/immutability triggers live
 *   PG-02 database-level wrong-database / wrong-cluster rejection: a staging database can never take the production identity
 *   PG-03 the accepted staging semantic is preserved (inconsistent staging rows remain writable and are rejected by the TS guard)
 *   PG-04 existing-staging upgrade path 34 -> 35 (forward, no ledger rewrite, identity unchanged) + idempotent replay
 *   PG-05 the verified runner never targets mas_v4_prod / port 5432 through the staging cluster provider
 *   PG-06 a production runtime refuses a staging database; a non-production runtime stays ready
 * The FRESH PRODUCTION bootstrap itself (identity MAS_V4_PRODUCTION) can only be proven on the real 16/mas_v4_prod cluster (owner-run).
 */
const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

const dbHost = process.env.MAS_DB_HOST ?? '127.0.0.1';
const dbPort = Number(process.env.MAS_DB_PORT ?? ISOLATED_SL2_DB_PORT);
type Created = Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>>;

describe('SL9 PostgreSQL 16 native suite - database-enforced PRODUCTION identity (ledger 35) on run-scoped disposable databases', () => {
  const created: Created[] = [];
  let a: Created | undefined;
  const pw = () => ({
    bootstrapPassword: process.env.MAS_PG_BOOTSTRAP_PASSWORD ?? '',
    migratorPassword: process.env.MAS_PG_MIGRATOR_PASSWORD ?? '',
    runtimePassword: process.env.MAS_PG_RUNTIME_PASSWORD ?? '',
    maintenancePassword: process.env.MAS_PG_MAINTENANCE_PASSWORD ?? '',
  });
  const clusterOpts = (c: Created) => ({
    clusterProvider: c.clusterProvider,
    ...(c.dockerCluster ? { dockerCluster: c.dockerCluster } : {}),
    ...(c.nativeCluster ? { nativeCluster: c.nativeCluster } : {}),
  });
  const migrate = (c: Created, manifest = APPROVED_MIGRATION_MANIFEST, bootstrap = false, standaloneDir = path.join(serverRoot, 'db/standalone-migrations')) =>
    runStandaloneMigrations({
      host: dbHost, port: dbPort, database: c.databaseName, ...pw(),
      migrationsDir: path.join(repoRoot, 'migrations'), standaloneMigrationsDir: standaloneDir,
      manifest, ...(bootstrap ? { allowInitialBootstrap: true } : {}), ...clusterOpts(c), log: () => undefined,
    });
  async function withMigrator<T>(db: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new Client({ host: dbHost, port: dbPort, database: db, user: 'mas_migrator', password: pw().migratorPassword });
    await c.connect();
    try { return await fn(c); } finally { await c.end().catch(() => undefined); }
  }
  const identity = (c: pg.Client) =>
    c.query<{ environment_class: string; allow_synthetic_fixtures: boolean; compose_project: string; container_name: string; database_name: string }>(
      'SELECT environment_class, allow_synthetic_fixtures, compose_project, container_name, database_name FROM mas_meta.environment_identity WHERE singleton_id = 1;'
    ).then((r) => r.rows[0]!);
  const pgErr = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e as { code?: string; message: string }; } };

  beforeAll(async () => {
    const p = pw();
    expect(p.bootstrapPassword && p.migratorPassword && p.runtimePassword && p.maintenancePassword).toBeTruthy();
    a = await createVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: p.bootstrapPassword });
    created.push(a);
    const run = await migrate(a, APPROVED_MIGRATION_MANIFEST, true);
    expect(run.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(run.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
  }, 180_000);

  afterAll(async () => {
    const failures: string[] = [];
    for (const c of created) {
      try {
        await dropVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: pw().bootstrapPassword, databaseName: c.databaseName, ...clusterOpts(c) });
      } catch (err) { failures.push(`drop ${c.databaseName}: ${(err as Error).message}`); }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it('PG-01 fresh bootstrap: staging identity unchanged by steps 35/36; v35 constraints and triggers live; not the production cluster', async () => {
    await withMigrator(a!.databaseName, async (c) => {
      const led = await c.query<{ n: number; max: number; sha: string }>(`SELECT count(*)::int AS n, max(seq_no)::int AS max, max(sha256_hex) FILTER (WHERE seq_no = 35) AS sha FROM mas_meta.schema_migrations;`);
      expect(led.rows[0]).toMatchObject({ n: APPROVED_MIGRATION_MANIFEST.length, max: APPROVED_MIGRATION_MANIFEST.length, sha: APPROVED_MIGRATION_MANIFEST[34]!.sha256 });
      expect(await identity(c)).toMatchObject({ environment_class: 'MAS_V4_SL2_DISPOSABLE_TEST', allow_synthetic_fixtures: true, compose_project: 'mas-v4-sl2-pg16', container_name: 'mas-v4-sl2-postgres16', database_name: a!.databaseName });
      const cons = await c.query<{ conname: string; def: string }>(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'mas_meta.environment_identity'::regclass AND contype = 'c' ORDER BY conname;`);
      const names = cons.rows.map((r) => r.conname);
      expect(names).toContain('environment_identity_environment_class_check_v35');
      expect(names).toContain('environment_identity_production_invariants_v35');
      expect(names).not.toContain('environment_identity_environment_class_check');
      expect(cons.rows.find((r) => r.conname === 'environment_identity_environment_class_check_v35')!.def).toContain('MAS_V4_PRODUCTION');
      const trg = await c.query<{ tgname: string }>(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'mas_meta.environment_identity'::regclass AND NOT tgisinternal ORDER BY tgname;`);
      expect(trg.rows.map((r) => r.tgname)).toEqual(['trg_sl9_production_environment_identity', 'trg_sl9_production_environment_identity_truncate']);
      const cn = await c.query<{ cn: string }>(`SELECT COALESCE(current_setting('cluster_name', true), '') AS cn;`);
      expect(cn.rows[0]!.cn).not.toBe('16/mas_v4_prod');
    });
  });

  it('PG-02 a staging database can never take the production identity (wrong database / wrong cluster rejected IN the database)', async () => {
    await withMigrator(a!.databaseName, async (c) => {
      await c.query('BEGIN');
      try {
        const e1 = await pgErr(c.query(`UPDATE mas_meta.environment_identity SET environment_class = 'MAS_V4_PRODUCTION' WHERE singleton_id = 1;`));
        expect(e1?.code).toBe('P0001');
        expect(e1?.message).toContain('SL9_PRODUCTION_IDENTITY_FORBIDDEN');
      } finally { await c.query('ROLLBACK'); }
      await c.query('BEGIN');
      try {
        const e2 = await pgErr(c.query(`UPDATE mas_meta.environment_identity SET environment_class = 'MAS_V4_PRODUCTION', allow_synthetic_fixtures = FALSE, compose_project = 'mas-v4-prod-native', container_name = '16/mas_v4_prod', database_name = 'mas_v4_prod' WHERE singleton_id = 1;`));
        expect(e2?.code).toBe('P0001');
        expect(e2?.message).toContain('SL9_PRODUCTION_IDENTITY_FORBIDDEN');
      } finally { await c.query('ROLLBACK'); }
      expect((await identity(c)).environment_class).toBe('MAS_V4_SL2_DISPOSABLE_TEST');
    });
  });

  it('PG-03 the accepted staging semantic is preserved: an inconsistent staging row stays writable and the TS guard rejects it', async () => {
    await withMigrator(a!.databaseName, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE mas_meta.environment_identity SET environment_class = 'MAS_V4_SL2_ISOLATED_DEV', allow_synthetic_fixtures = FALSE WHERE singleton_id = 1;`);
        await expect(verifyIsolatedPostgres16Target(c, { bootstrapMode: 'EXISTING_DATABASE' })).rejects.toMatchObject({ code: 'IDENTITY_MARKER_INCONSISTENT' });
      } finally { await c.query('ROLLBACK'); }
      const t = await verifyIsolatedPostgres16Target(c, { bootstrapMode: 'EXISTING_DATABASE' });
      expect(t).toMatchObject({ environmentClass: 'MAS_V4_SL2_DISPOSABLE_TEST', allowSyntheticFixtures: true });
    });
  });

  it('PG-04 existing staging upgrade path 34 -> 35: forward only, ledger prefix untouched, identity unchanged, idempotent replay', async () => {
    const b = await createVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: pw().bootstrapPassword });
    created.push(b);
    // the accepted 34-step ledger exactly as installed before this successor (only its own standalone files on disk)
    const tmpStandalone = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-v4-sl9-34step-'));
    try {
      for (const m of APPROVED_MIGRATION_MANIFEST.slice(0, 34)) {
        if (m.relativePath.startsWith('apps/server/db/standalone-migrations/')) fs.copyFileSync(path.join(repoRoot, m.relativePath), path.join(tmpStandalone, m.migrationName));
      }
      const r34 = await migrate(b, APPROVED_MIGRATION_MANIFEST.slice(0, 34), true, tmpStandalone);
      expect(r34.totalSteps).toBe(34);
    } finally {
      fs.rmSync(tmpStandalone, { recursive: true, force: true });
    }
    const before = await withMigrator(b.databaseName, async (c) => ({
      id: await identity(c),
      led: (await c.query<{ d: string }>(`SELECT md5(string_agg(seq_no::text || ':' || sha256_hex || ':' || applied_at::text, ',' ORDER BY seq_no)) AS d FROM mas_meta.schema_migrations;`)).rows[0]!.d,
      oldCheck: (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'environment_identity_environment_class_check';`)).rows[0]!.n,
    }));
    expect(before.oldCheck).toBe(1);
    const r35 = await migrate(b);
    expect(r35.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(r35.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length - 34);
    expect(r35.skippedCount).toBe(34);
    expect(r35.passwordsRotatedOrInitialized).toEqual([]);
    await withMigrator(b.databaseName, async (c) => {
      expect(await identity(c)).toEqual(before.id);
      const ledAfter = (await c.query<{ d: string }>(`SELECT md5(string_agg(seq_no::text || ':' || sha256_hex || ':' || applied_at::text, ',' ORDER BY seq_no)) AS d FROM mas_meta.schema_migrations WHERE seq_no <= 34;`)).rows[0]!.d;
      expect(ledAfter).toBe(before.led);
    });
    const replay = await migrate(b);
    expect(replay.appliedCount).toBe(0);
    expect(replay.skippedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
  }, 180_000);

  it('PG-05 the verified runner never targets the production database or port through the staging cluster provider', async () => {
    const base = { host: dbHost, ...pw(), migrationsDir: path.join(repoRoot, 'migrations'), standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'), log: () => undefined };
    await expect(runStandaloneMigrations({ ...base, port: dbPort, database: 'mas_v4_prod', ...clusterOpts(a!) })).rejects.toMatchObject({ code: 'UNAPPROVED_TARGET_DATABASE' });
    await expect(runStandaloneMigrations({ ...base, port: 5432, database: 'mas_v4_sl2_dev', ...clusterOpts(a!) })).rejects.toMatchObject({ code: 'UNAPPROVED_DB_PORT' });
    await expect(runStandaloneMigrations({ ...base, port: dbPort, database: a!.databaseName, productionMigrationAuthorized: true, ...clusterOpts(a!) })).rejects.toMatchObject({ code: 'PRODUCTION_FLAG_WITHOUT_PRODUCTION_PROVIDER' });
    await expect(runStandaloneMigrations({ ...base, port: dbPort, database: 'mas_v4_prod', clusterProvider: 'NATIVE_PG16_PRODUCTION', productionMigrationAuthorized: true })).rejects.toMatchObject({ code: 'UNAPPROVED_DB_PORT' });
  });

  it('PG-06 a production runtime refuses a staging database; the same database stays ready for a non-production runtime', async () => {
    const env = validateEnv({
      ...process.env, NODE_ENV: 'test', MAS_SERVER_HOST: '127.0.0.1', MAS_SERVER_PORT: '3109', MAS_DB_HOST: dbHost, MAS_DB_PORT: String(dbPort), MAS_DB_NAME: a!.databaseName,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime', MAS_DB_RUNTIME_PASSWORD: pw().runtimePassword,
      MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'), MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'), MAS_BOOTSTRAP_SECRET: 'DISABLED',
    });
    const pool = createRuntimePool(env.db);
    try {
      expect(await verifyDatabaseReadiness(pool, { expectedEnvironment: 'NON_PRODUCTION' })).toEqual({ ready: true });
      expect(await verifyDatabaseReadiness(pool, { expectedEnvironment: 'PRODUCTION' })).toEqual({ ready: false, reason: 'DATABASE_ISOLATION_FAILED' });
    } finally { await pool.end().catch(() => undefined); }
  });

  it('PG-07 SL9-F1 successor: the production variant of step 23 (0003p) refuses a staging database IN the database, and the staging provider refuses the production manifest', async () => {
    const variantSql = fs.readFileSync(path.join(serverRoot, 'db/production-migrations', PRODUCTION_BOOTSTRAP_VARIANT_STEP23.migrationName), 'utf8');
    await withMigrator(a!.databaseName, async (c) => {
      await c.query('BEGIN');
      try {
        const e = await pgErr(c.query(variantSql));
        expect(e?.code).toBe('P0001');
        expect(e?.message).toContain('SL9_PRODUCTION_BOOTSTRAP_VIOLATION');
      } finally { await c.query('ROLLBACK'); }
      const id = await identity(c);
      expect(id.environment_class).toBe('MAS_V4_SL2_DISPOSABLE_TEST');
      expect(id.compose_project).toBe('mas-v4-sl2-pg16');
    });
    await expect(migrate(a!, PRODUCTION_MIGRATION_MANIFEST)).rejects.toMatchObject({ code: 'PRODUCTION_MANIFEST_OUTSIDE_PRODUCTION' });
  });
});
