import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent } from '../src/config/env.js';
import {
  resolveConfiguredClusterProvider,
  verifyIsolatedPostgres16Target,
} from '../src/db/isolationGuard.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
loadLocalEnvFileIfPresent(serverRoot);

describe('SL2-R06: Standalone Full Security, Constraint & Integrity Rehearsal SQL', () => {
  it('executes 100% of standalone integrity rehearsal assertions with exact SQLSTATE checks and atomic rollback', async () => {
    const rehearsalPath = path.join(serverRoot, 'test/sql/sl2-standalone-security-and-integrity-rehearsal.sql');
    const sql = fs.readFileSync(rehearsalPath, 'utf8');

    const migratorClient = new Client({
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'mas_v4_sl2_test',
      user: 'mas_migrator',
      password: process.env.MAS_PG_MIGRATOR_PASSWORD,
      connectionTimeoutMillis: 5000,
    });

    await migratorClient.connect();
    try {
      const provider = resolveConfiguredClusterProvider();
      await verifyIsolatedPostgres16Target(migratorClient, {
        requireDisposableTestDb: true,
        bootstrapMode: 'EXISTING_DATABASE',
        ...(provider === 'NATIVE_PG16_STAGING'
          ? {
              nativeClusterBinding: {
                host: '127.0.0.1',
                port: ISOLATED_SL2_DB_PORT,
                expectedDatabase: 'mas_v4_sl2_test',
              },
            }
          : {
              dockerClusterBinding: {
                host: '127.0.0.1',
                port: ISOLATED_SL2_DB_PORT,
                expectedDatabase: 'mas_v4_sl2_test',
              },
            }),
      });

      const beforeCounts = await migratorClient.query<{ pkg_cnt: number; stu_cnt: number }>(`
        SELECT
          (SELECT count(*)::int FROM public.question_packages WHERE paket_id LIKE 'PKT-SYN-R0%') AS pkg_cnt,
          (SELECT count(*)::int FROM public.students WHERE id_siswa LIKE 'SIS-SYN-R0%') AS stu_cnt;
      `);
      expect(beforeCounts.rows[0]).toEqual({ pkg_cnt: 0, stu_cnt: 0 });

      let caughtMessage = '';
      try {
        await migratorClient.query(sql);
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMessage).toContain('REHEARSAL_PASSED_AND_ROLLED_BACK:');

      const afterCounts = await migratorClient.query<{ pkg_cnt: number; stu_cnt: number }>(`
        SELECT
          (SELECT count(*)::int FROM public.question_packages WHERE paket_id LIKE 'PKT-SYN-R0%') AS pkg_cnt,
          (SELECT count(*)::int FROM public.students WHERE id_siswa LIKE 'SIS-SYN-R0%') AS stu_cnt;
      `);
      expect(afterCounts.rows[0]).toEqual({ pkg_cnt: 0, stu_cnt: 0 });
    } finally {
      await migratorClient.end();
    }
  });
});
