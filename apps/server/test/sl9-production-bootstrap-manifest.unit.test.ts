import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  PRODUCTION_BOOTSTRAP_VARIANT_STEP23,
  PRODUCTION_MIGRATION_MANIFEST,
  assertProductionManifestContract,
  assertStagingManifestContract,
  isProductionBootstrapManifest,
  verifyDatabaseLedgerAgainstManifest,
  verifyFilesystemMigrationsAgainstManifest,
  type ApprovedMigrationEntry,
} from '../src/db/migrationManifest.js';
import type { QueryableClient } from '../src/db/isolationGuard.js';
import { readinessManifestFor } from '../src/db/pool.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL9-F1 successor (D-SL9-10 local preparation): production bootstrap manifest + pinned variant 0003p of ledger step 23.
 * Unit-level only (no database): manifest contract, byte-level difference contract, filesystem verification, provider binding, ledger verification,
 * readiness manifest selection. The fresh production bootstrap itself is proven ONLY on the real 16/mas_v4_prod cluster (owner-run acceptance).
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const standaloneDir = path.join(serverRoot, 'db/standalone-migrations');
const productionDir = path.join(serverRoot, 'db/production-migrations');
const migrationsDir = path.join(repoRoot, 'migrations');
const ORIGINAL_23 = '0003_standalone_default_privileges_and_isolation_marker.sql';
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const tmpCopy = (dir: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sl9-prodman-')); for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, f), path.join(d, f)); return d; };
const ledgerClient = (manifest: readonly ApprovedMigrationEntry[], mutate?: (rows: Record<string, unknown>[]) => void): QueryableClient => {
  const rows = manifest.map((m) => ({ seq_no: m.seqNo, migration_name: m.migrationName, source_category: m.sourceCategory, sha256_hex: m.sha256, byte_size: m.byteSize }));
  mutate?.(rows);
  return { query: (async (sql: string) => (sql.includes('to_regclass') ? { rows: [{ tbl: 'mas_meta.schema_migrations' }] } : { rows })) as QueryableClient['query'] } as QueryableClient;
};

describe('SL9-F1 production bootstrap manifest contract', () => {
  it('PBM-01 the production manifest equals the staging manifest except seq 23 = the pinned variant 0003p', () => {
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(36);
    expect(APPROVED_MIGRATION_MANIFEST).toHaveLength(PRODUCTION_MIGRATION_MANIFEST.length);
    PRODUCTION_MIGRATION_MANIFEST.forEach((p, i) => {
      if (p.seqNo === 23) expect(p).toBe(PRODUCTION_BOOTSTRAP_VARIANT_STEP23);
      else expect(p).toBe(APPROVED_MIGRATION_MANIFEST[i]);
    });
    expect(PRODUCTION_BOOTSTRAP_VARIANT_STEP23).toMatchObject({ seqNo: 23, migrationName: '0003p_production_bootstrap_default_privileges_and_isolation_marker.sql', byteSize: 10516, sha256: '85c1465d744cf45bb35b1d89d2d48f86641cf099bb979c34d95095cbbc714a52', productionVariantOf: ORIGINAL_23, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator' });
    expect(() => assertProductionManifestContract()).not.toThrow();
  });
  it('PBM-02 the staging manifest is untouched: original step 23 (a6dcc1d9...) and step 35 (f9e5569b...), no production variant', () => {
    expect(APPROVED_MIGRATION_MANIFEST[22]).toMatchObject({ migrationName: ORIGINAL_23, sha256: 'a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37', byteSize: 9239 });
    expect(APPROVED_MIGRATION_MANIFEST[34]!.sha256).toBe('f9e5569ba9000f35b30cdf05f2a31631a4c103fc238fde3ada9a2ce183b8fe8d');
    expect(isProductionBootstrapManifest(APPROVED_MIGRATION_MANIFEST)).toBe(false);
    expect(isProductionBootstrapManifest(PRODUCTION_MIGRATION_MANIFEST)).toBe(true);
    expect(() => assertStagingManifestContract(APPROVED_MIGRATION_MANIFEST)).not.toThrow();
    expect(() => assertStagingManifestContract(PRODUCTION_MIGRATION_MANIFEST)).toThrow(expect.objectContaining({ code: 'PRODUCTION_MANIFEST_OUTSIDE_PRODUCTION' }));
  });
  it('PBM-03 any other deviation of a production manifest fails closed (wrong variant hash, wrong historical hash, extra/missing step, wrong order)', () => {
    const variantWrongHash = PRODUCTION_MIGRATION_MANIFEST.map((e) => (e.seqNo === 23 ? { ...e, sha256: '0'.repeat(64) } : e));
    const historicalWrongHash = PRODUCTION_MIGRATION_MANIFEST.map((e) => (e.seqNo === 5 ? { ...e, sha256: 'f'.repeat(64) } : e));
    const truncated = PRODUCTION_MIGRATION_MANIFEST.slice(0, 34);
    const swapped = [...PRODUCTION_MIGRATION_MANIFEST]; [swapped[30], swapped[31]] = [swapped[31]!, swapped[30]!];
    const variantOfOther = PRODUCTION_MIGRATION_MANIFEST.map((e) => (e.seqNo === 23 ? { ...e, productionVariantOf: 'x.sql' } : e));
    for (const m of [variantWrongHash, historicalWrongHash, truncated, swapped, variantOfOther]) expect(() => assertProductionManifestContract(m)).toThrow(expect.objectContaining({ code: 'PRODUCTION_MANIFEST_CONTRACT' }));
  });
});

describe('SL9-F1 variant 0003p bytes and documented differences', () => {
  const original = fs.readFileSync(path.join(standaloneDir, ORIGINAL_23), 'utf8');
  const variant = fs.readFileSync(path.join(productionDir, PRODUCTION_BOOTSTRAP_VARIANT_STEP23.migrationName), 'utf8');
  it('PBM-04 the variant on disk equals its pin; the original 0003 on disk is still the accepted staging bytes', () => {
    expect(sha(Buffer.from(variant))).toBe(PRODUCTION_BOOTSTRAP_VARIANT_STEP23.sha256);
    expect(Buffer.byteLength(variant)).toBe(PRODUCTION_BOOTSTRAP_VARIANT_STEP23.byteSize);
    expect(sha(Buffer.from(original))).toBe('a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37');
    expect(variant).not.toBe(original);
  });
  it('PBM-05 the ONLY differences are the header, the database guard and the two transitional labels (every other byte identical)', () => {
    const header = variant.slice(0, variant.indexOf('-- MAS V4 ') === 0 ? variant.indexOf(original.slice(0, 40)) : 0);
    expect(header.startsWith('-- MAS V4 SL9 - PRODUCTION BOOTSTRAP VARIANT of ledger step 23 (0003p).')).toBe(true);
    const body = variant.slice(header.length);
    const restored = body
      .replace("    IF v_db_name <> 'mas_v4_prod' OR COALESCE(current_setting('cluster_name', true), '') <> '16/mas_v4_prod' THEN\n        RAISE EXCEPTION 'SL9_PRODUCTION_BOOTSTRAP_VIOLATION: 0003p production bootstrap variant refuses database \"%\" (only mas_v4_prod in cluster 16/mas_v4_prod)', v_db_name;\n",
        "    IF v_db_name <> 'mas_v4_sl2_dev' AND v_db_name NOT LIKE 'mas\\_v4\\_sl2\\_test%' ESCAPE '\\' THEN\n        RAISE EXCEPTION 'SL2_ISOLATION_VIOLATION: 0003 standalone hardening refuses non-isolated database \"%\"', v_db_name;\n")
      .replace("    'mas-v4-prod-bootstrap',\n    '16/mas_v4_prod',\n", "    'mas-v4-sl2-pg16',\n    'mas-v4-sl2-postgres16',\n");
    expect(restored).toBe(original);
    expect(header.split('\n').every((l) => l === '' || l.startsWith('--'))).toBe(true);
  });
  it('PBM-06 the variant guard refuses every staging database name and accepts only mas_v4_prod in cluster 16/mas_v4_prod', () => {
    expect(variant).toContain("IF v_db_name <> 'mas_v4_prod' OR COALESCE(current_setting('cluster_name', true), '') <> '16/mas_v4_prod' THEN");
    expect(variant).not.toMatch(/IF v_db_name <> 'mas_v4_sl2_dev'/);
    expect(variant).toContain("WHEN current_database() LIKE 'mas\\_v4\\_sl2\\_test%' ESCAPE '\\' THEN TRUE");
  });
});

describe('SL9-F1 filesystem verification of the production manifest', () => {
  it('PBM-07 production verification loads the variant at seq 23 from production-migrations/; staging verification is unchanged', () => {
    const prod = verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: standaloneDir, productionMigrationsDir: productionDir, manifest: PRODUCTION_MIGRATION_MANIFEST });
    expect(prod).toHaveLength(PRODUCTION_MIGRATION_MANIFEST.length);
    expect(prod[22]!.absPath).toBe(path.join(productionDir, PRODUCTION_BOOTSTRAP_VARIANT_STEP23.migrationName));
    expect(prod[22]!.sql).toContain('SL9_PRODUCTION_BOOTSTRAP_VIOLATION');
    const staging = verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: standaloneDir });
    expect(staging).toHaveLength(APPROVED_MIGRATION_MANIFEST.length);
    expect(staging[22]!.absPath).toBe(path.join(standaloneDir, ORIGINAL_23));
  });
  it('PBM-08 missing production directory, unlisted or tampered variant, or a modified superseded original fail closed', () => {
    expect(() => verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: standaloneDir, manifest: PRODUCTION_MIGRATION_MANIFEST })).toThrow(expect.objectContaining({ code: 'PRODUCTION_MIGRATIONS_DIR_MISSING' }));
    const extra = tmpCopy(productionDir); fs.writeFileSync(path.join(extra, 'zz_extra.sql'), 'SELECT 1;');
    expect(() => verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: standaloneDir, productionMigrationsDir: extra, manifest: PRODUCTION_MIGRATION_MANIFEST })).toThrow(expect.objectContaining({ code: 'UNAPPROVED_PRODUCTION_MIGRATION_FILE' }));
    const tampered = tmpCopy(productionDir); fs.appendFileSync(path.join(tampered, PRODUCTION_BOOTSTRAP_VARIANT_STEP23.migrationName), '\n-- x');
    expect(() => verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: standaloneDir, productionMigrationsDir: tampered, manifest: PRODUCTION_MIGRATION_MANIFEST })).toThrow(expect.objectContaining({ code: 'MANIFEST_CHECKSUM_MISMATCH' }));
    const st = tmpCopy(standaloneDir); fs.appendFileSync(path.join(st, ORIGINAL_23), '\n-- x');
    expect(() => verifyFilesystemMigrationsAgainstManifest({ migrationsDir, standaloneMigrationsDir: st, productionMigrationsDir: productionDir, manifest: PRODUCTION_MIGRATION_MANIFEST })).toThrow(expect.objectContaining({ code: 'SUPERSEDED_ORIGINAL_MODIFIED' }));
    for (const d of [extra, tampered, st]) fs.rmSync(d, { recursive: true, force: true });
  });
});

describe('SL9-F1 provider binding, ledger and readiness', () => {
  const base = { host: '127.0.0.1', database: 'mas_v4_prod', port: 5432, bootstrapPassword: 'x'.repeat(20), migratorPassword: 'y'.repeat(20), runtimePassword: 'z'.repeat(20), maintenancePassword: 'w'.repeat(20), migrationsDir, standaloneMigrationsDir: standaloneDir, productionMigrationsDir: productionDir, log: () => undefined };
  it('PBM-09 the production provider refuses the staging manifest (wrong manifest) before any filesystem, cluster or connection step', async () => {
    await expect(runStandaloneMigrations({ ...base, clusterProvider: 'NATIVE_PG16_PRODUCTION', productionMigrationAuthorized: true, manifest: APPROVED_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'WRONG_MANIFEST_FOR_PROVIDER' });
    const copy = PRODUCTION_MIGRATION_MANIFEST.map((e) => e);
    await expect(runStandaloneMigrations({ ...base, clusterProvider: 'NATIVE_PG16_PRODUCTION', productionMigrationAuthorized: true, manifest: copy })).rejects.toMatchObject({ code: 'WRONG_MANIFEST_FOR_PROVIDER' });
  });
  it('PBM-10 a staging provider refuses the production manifest (wrong provider)', async () => {
    await expect(runStandaloneMigrations({ ...base, database: 'mas_v4_sl2_dev', port: 55432, clusterProvider: 'NATIVE_PG16_STAGING', manifest: PRODUCTION_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'PRODUCTION_MANIFEST_OUTSIDE_PRODUCTION' });
  });
  it('PBM-11 ledger verification: a production ledger passes ONLY against the production manifest (wrong-manifest, duplicate, order and hash rejected)', async () => {
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(PRODUCTION_MIGRATION_MANIFEST), { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST })).resolves.toMatchObject({ appliedCount: PRODUCTION_MIGRATION_MANIFEST.length });
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(APPROVED_MIGRATION_MANIFEST), { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'LEDGER_NAME_MISMATCH' });
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(PRODUCTION_MIGRATION_MANIFEST), { requireComplete: true, manifest: APPROVED_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'LEDGER_NAME_MISMATCH' });
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(PRODUCTION_MIGRATION_MANIFEST, (r) => { r[22]!.sha256_hex = '0'.repeat(64); }), { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'LEDGER_CHECKSUM_MISMATCH' });
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(PRODUCTION_MIGRATION_MANIFEST, (r) => { r.splice(23, 0, { ...r[22]! }); r.pop(); }), { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'LEDGER_SEQUENCE_GAP_OR_CONFLICT' });
    await expect(verifyDatabaseLedgerAgainstManifest(ledgerClient(PRODUCTION_MIGRATION_MANIFEST, (r) => { r.length = 22; }), { requireComplete: true, manifest: PRODUCTION_MIGRATION_MANIFEST })).rejects.toMatchObject({ code: 'MIGRATIONS_INCOMPLETE' });
  });
  it('PBM-12 a PRODUCTION runtime verifies its ledger against the production manifest; every other runtime against the staging manifest', () => {
    expect(readinessManifestFor('PRODUCTION')).toBe(PRODUCTION_MIGRATION_MANIFEST);
    expect(readinessManifestFor('NON_PRODUCTION')).toBe(APPROVED_MIGRATION_MANIFEST);
    expect(readinessManifestFor(undefined)).toBe(APPROVED_MIGRATION_MANIFEST);
  });
});
