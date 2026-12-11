import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  EnvValidationError,
  ISOLATED_SL2_DB_PORT,
  loadLocalEnvFileIfPresent,
  validateEnv,
  type ServerConfig,
} from '../src/config/env.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import {
  createRuntimePool,
  verifyDatabaseReadiness,
  verifyRuntimeRoleSafetyOnClient,
} from '../src/db/pool.js';

const { Pool } = pg;

function loadTestConfig(overrides?: Partial<Record<string, string>>): ServerConfig {
  const __filename = fileURLToPath(import.meta.url);
  const serverRoot = path.resolve(path.dirname(__filename), '..');
  loadLocalEnvFileIfPresent(serverRoot);
  return validateEnv({
    ...process.env,
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_NAME: 'mas_v4_sl2_dev',
    ...overrides,
  });
}

describe('SL2 Environment Validation, Bounded Readiness & Package Security', () => {
  it('rejects privileged users, default host port 5432, non-loopback hosts, and unapproved DB names fail-closed', () => {
    for (const forbiddenUser of ['postgres', 'mas_migrator', 'mas_maintenance', 'supabase_admin']) {
      expect(() =>
        validateEnv({
          NODE_ENV: 'development',
          MAS_DB_HOST: '127.0.0.1',
          MAS_DB_PORT: String(ISOLATED_SL2_DB_PORT),
          MAS_DB_NAME: 'mas_v4_sl2_dev',
          MAS_DB_RUNTIME_USER: forbiddenUser,
          MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
        })
      ).toThrowError(EnvValidationError);
    }

    // SL2-R04: Must reject default host Windows PostgreSQL 18 port 5432 and non-loopback targets
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        MAS_DB_HOST: '127.0.0.1',
        MAS_DB_PORT: '5432',
        MAS_DB_NAME: 'mas_v4_sl2_dev',
        MAS_DB_RUNTIME_USER: 'mas_app_runtime',
        MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
      })
    ).toThrowError(EnvValidationError);

    for (const forbiddenHost of ['203.0.113.64', '10.2.0.10', 'service.example.invalid', 'localhost']) {
      expect(() =>
        validateEnv({
          NODE_ENV: 'development',
          MAS_DB_HOST: forbiddenHost,
          MAS_DB_PORT: String(ISOLATED_SL2_DB_PORT),
          MAS_DB_NAME: 'mas_v4_sl2_dev',
          MAS_DB_RUNTIME_USER: 'mas_app_runtime',
          MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
        })
      ).toThrowError(EnvValidationError);
    }

    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        MAS_DB_HOST: '127.0.0.1',
        MAS_DB_PORT: String(ISOLATED_SL2_DB_PORT),
        MAS_DB_NAME: 'mas_production_db',
        MAS_DB_RUNTIME_USER: 'mas_app_runtime',
        MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
      })
    ).toThrowError(EnvValidationError);
  });

  it('does not silently fall back to development defaults in production mode', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        MAS_DB_HOST: '127.0.0.1',
        MAS_DB_PORT: String(ISOLATED_SL2_DB_PORT),
        MAS_DB_NAME: 'mas_v4_sl2_dev',
        MAS_DB_RUNTIME_USER: 'mas_app_runtime',
        MAS_DB_RUNTIME_PASSWORD: 'valid_strong_prod_secret_value_123',
      })
    ).toThrowError(EnvValidationError);

    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        MAS_SERVER_HOST: '0.0.0.0',
        MAS_SERVER_PORT: '3100',
        MAS_PUBLIC_ORIGIN: 'https://asesmen.sman1mlati.sch.id',
        MAS_DB_HOST: '127.0.0.1',
        MAS_DB_PORT: String(ISOLATED_SL2_DB_PORT),
        MAS_DB_NAME: 'mas_v4_sl2_dev',
        MAS_DB_RUNTIME_USER: 'mas_app_runtime',
        MAS_DB_RUNTIME_PASSWORD: 'valid_strong_prod_secret_value_123',
      })
    ).toThrowError(EnvValidationError);
  });

  it('SL2-R02: passes /readyz on poolMax=1 and under concurrent /readyz requests without connection starvation', async () => {
    const config = loadTestConfig();
    const singlePool = createRuntimePool({
      ...config.db,
      poolMax: 1,
      connectTimeoutMs: 2_000,
    });
    const app = buildApp({ config, pool: singlePool, logger: false });

    try {
      const addr = await app.listen({ host: '127.0.0.1', port: 0 });
      const healthRes = await fetch(`${addr}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('x-request-id')).toBeTruthy();
      expect(healthRes.headers.get('cache-control')).toBe('no-store');
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      expect(healthJson.status).toBe('ok');
      expect(healthJson.liveness).toBe('alive');
      expect(healthJson.maintenance).toBe(false);
      expect(healthJson.operationalAuthorization).toBe('UNVERIFIED');
      expect(JSON.stringify(healthJson)).not.toMatch(/55432|mas_app_runtime|password/i);

      // Single /readyz call on poolMax=1 (previously self-deadlocked before SL2-R02 fix)
      const directProbe = await verifyDatabaseReadiness(singlePool, { timeoutMs: 2_000 });
      expect(directProbe).toEqual({ ready: true });

      const readyRes = await fetch(`${addr}/readyz`);
      expect(readyRes.status).toBe(200);
      const readyJson = (await readyRes.json()) as Record<string, unknown>;
      expect(readyJson).toMatchObject({
        status: 'ready',
        liveness: 'alive',
        readiness: 'ready',
        degraded: false,
        maintenance: false,
        database: 'ok',
        operationalAuthorization: 'UNVERIFIED',
      });

      // 8 concurrent /readyz calls sharing poolMax=1 must serialize cleanly with zero starvation
      const concurrentResponses = await Promise.all(
        Array.from({ length: 8 }, () => fetch(`${addr}/readyz`).then((r) => r.status))
      );
      expect(concurrentResponses).toEqual(Array(8).fill(200));
    } finally {
      await app.close();
      await singlePool.end();
    }
  });

  it('SL2-R02: fails readiness with sanitized HTTP 503 on saturated pool, bad privileges, missing/tampered manifest, or unreachable DB while keeping /healthz 200', async () => {
    const config = loadTestConfig();

    // 1. Saturated pool (poolMax=1 held by another operation) bounds duration and returns HTTP 503
    const saturatedPool = createRuntimePool({
      ...config.db,
      poolMax: 1,
      connectTimeoutMs: 5_000,
    });
    const satApp = buildApp({
      config,
      pool: saturatedPool,
      readinessProbe: () => verifyDatabaseReadiness(saturatedPool, { timeoutMs: 250 }),
      logger: false,
    });
    const holder = await saturatedPool.connect();
    try {
      const start = Date.now();
      const res = await satApp.inject({ method: 'GET', url: '/readyz' });
      const elapsed = Date.now() - start;
      expect(res.statusCode).toBe(503);
      expect(elapsed).toBeLessThan(2_000);
      expect(res.json()).toMatchObject({
        status: 'not_ready',
        liveness: 'alive',
        readiness: 'not_ready',
        degraded: true,
        maintenance: false,
        database: 'unavailable',
        operationalAuthorization: 'UNVERIFIED',
      });

      // /healthz remains strictly independent and HTTP 200 even when DB pool is saturated
      const healthRes = await satApp.inject({ method: 'GET', url: '/healthz' });
      expect(healthRes.statusCode).toBe(200);
    } finally {
      holder.release();
      // Give queued pool cleanup microtask time before closing
      await new Promise((r) => setTimeout(r, 30));
      await satApp.close();
      await saturatedPool.end();
    }

    // 2. Unreachable DB port -> HTTP 503 without internal error leaks
    const brokenPool = createRuntimePool({
      ...config.db,
      port: 55439,
      connectTimeoutMs: 400,
    });
    const brokenApp = buildApp({
      config,
      pool: brokenPool,
      readinessProbe: () => verifyDatabaseReadiness(brokenPool, { timeoutMs: 400 }),
      logger: false,
    });
    try {
      const res = await brokenApp.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      const serialized = res.body;
      expect(serialized).not.toMatch(/55439|ECONNREFUSED|mas_app_runtime|password|stack/i);
      const h = await brokenApp.inject({ method: 'GET', url: '/healthz' });
      expect(h.statusCode).toBe(200);
    } finally {
      await brokenApp.close();
      await brokenPool.end();
    }

    // 3. Elevated DB role (postgres superuser pool) fails role safety check -> HTTP 503
    const privilegedPool = new Pool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: 'postgres',
      password: process.env.MAS_PG_BOOTSTRAP_PASSWORD,
      max: 1,
    });
    const privApp = buildApp({
      config,
      pool: privilegedPool,
      readinessProbe: () => verifyDatabaseReadiness(privilegedPool),
      logger: false,
    });
    try {
      const roleCheckClient = await privilegedPool.connect();
      try {
        const safety = await verifyRuntimeRoleSafetyOnClient(roleCheckClient);
        expect(safety.safe).toBe(false);
        expect(safety.reasons).toContain('UNEXPECTED_DB_USER');
      } finally {
        roleCheckClient.release();
      }
      const res = await privApp.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
    } finally {
      await privApp.close();
      await privilegedPool.end();
    }

    // 4. Tampered expected manifest checksum -> readiness fails fail-closed -> HTTP 503
    const validPool = createRuntimePool({ ...config.db, poolMax: 1 });
    const tamperedManifest = APPROVED_MIGRATION_MANIFEST.map((m, idx) =>
      idx === APPROVED_MIGRATION_MANIFEST.length - 1 ? { ...m, sha256: '0'.repeat(64) } : m
    );
    const badManifestApp = buildApp({
      config,
      pool: validPool,
      readinessProbe: () => verifyDatabaseReadiness(validPool, { expectedManifest: tamperedManifest }),
      logger: false,
    });
    try {
      const res = await badManifestApp.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
    } finally {
      await badManifestApp.close();
      await validPool.end();
    }
  });

  it('SL2-R01: confirms zero @insforge/* dependencies, exact pinned semver, and disabled Vitest API/UI exposure', () => {
    const __filename = fileURLToPath(import.meta.url);
    const serverRoot = path.resolve(path.dirname(__filename), '..');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(serverRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const allDeps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
    for (const [name, version] of Object.entries(allDeps)) {
      expect(name.toLowerCase()).not.toContain('insforge');
      expect(version).not.toMatch(/^[\^~*]/);
    }
    const lockText = fs.readFileSync(path.join(serverRoot, 'package-lock.json'), 'utf8');
    expect(lockText).not.toMatch(/@insforge/i);

    const vitestConfigText = fs.readFileSync(path.join(serverRoot, 'vitest.config.ts'), 'utf8');
    expect(vitestConfigText).toContain('api: false');
    expect(vitestConfigText).toContain('ui: false');
  });
});
