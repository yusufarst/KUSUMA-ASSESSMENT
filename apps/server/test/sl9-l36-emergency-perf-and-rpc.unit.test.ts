import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L35_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L35BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const MIG16 = '0016_sl9_emergency_query_perf_indexes_and_set_based_teacher_rls.sql';
const sql16Path = path.join(serverRoot, 'db/standalone-migrations', MIG16);
const sql16Buf = fs.readFileSync(sql16Path);
const sql16 = sql16Buf.toString('utf8');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe('SL9 ledger 36 - emergency query performance, set-based teacher RLS, and count RPC', () => {
  it('appends step 36 cleanly without modifying steps 1..35 (L35P immutable baseline)', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(36);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(36);
    expect(HISTORICAL_SL9_L35_BASELINE_COUNT).toBe(35);

    assertSl9L35BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 35, 'SQL_STRING_AGG')).toBe(
      SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 35, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step36 = APPROVED_MIGRATION_MANIFEST[35]!;
    expect(step36).toMatchObject({
      seqNo: 36,
      migrationName: MIG16,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql16Buf.includes(0x0d)).toBe(false);
    expect(sql16Buf.length).toBe(step36.byteSize);
    expect(sha(sql16Buf)).toBe(step36.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[35]).toBe(step36);
  });

  it('rejects any edit or truncation of the accepted 35-step L35P prefix', () => {
    for (const idx of [0, 22, 33, 34]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) =>
        i === idx ? { ...m, sha256: '0'.repeat(64) } : m
      );
      expect(() => assertSl9L35BaselinePinned(tampered), `step ${idx + 1}`).toThrow(
        expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' })
      );
    }
    expect(() =>
      assertSl9L35BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 34))
    ).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
  });

  it('step 36 SQL is strictly non-destructive, safe for transactional migrator, and eliminates per-row RLS loops', () => {
    const code = sql16.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);

    // 4 covering indexes
    expect(code).toContain('idx_m36_exam_attempts_paket_status');
    expect(code).toContain('idx_m36_questions_paket_status_active');
    expect(code).toContain('idx_m36_questions_paket_urutan_active');
    expect(code).toContain('idx_m36_question_packages_mapel_upper_active');

    // Set-based SELECT policies use (SELECT public.current_teacher_id()) once instead of correlated is_teacher_for_package(row)
    const pkgPol = code.slice(
      code.indexOf('CREATE POLICY question_packages_teacher_select_policy'),
      code.indexOf('DROP POLICY IF EXISTS questions_teacher_select_policy')
    );
    expect(pkgPol).toContain('(SELECT public.current_teacher_id())');
    expect(pkgPol).toContain('question_packages.archived_at IS NULL');
    expect(pkgPol).not.toContain('is_teacher_for_package(');

    const qPol = code.slice(
      code.indexOf('CREATE POLICY questions_teacher_select_policy'),
      code.indexOf('CREATE OR REPLACE FUNCTION public.rpc_admin_list_questions')
    );
    expect(qPol).toContain('(SELECT public.current_teacher_id())');
    expect(qPol).toContain('questions.archived_at IS NULL');
    expect(qPol).toContain('qp.archived_at IS NULL');
    expect(qPol).not.toContain('is_teacher_for_package(');

    // Bank soal & count RPCs keep search_path, official env guard, teacher mapel isolation, and strict grants
    for (const fn of [
      'rpc_admin_list_questions',
      'rpc_package_attempt_summary',
      'rpc_list_package_question_counts',
    ]) {
      expect(code).toContain(`CREATE OR REPLACE FUNCTION public.${fn}(`);
      const sigStart = code.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
      const nextFn = code.indexOf('REVOKE ALL ON FUNCTION', sigStart);
      const body = code.slice(sigStart, nextFn);
      expect(body).toContain('SECURITY DEFINER');
      expect(body).toContain('SET search_path = pg_catalog, public, pg_temp');
      expect(body).toContain('PERFORM public.assert_official_jwt_env();');
    }

    const qCountSql = code.slice(code.indexOf('CREATE OR REPLACE FUNCTION public.rpc_list_package_question_counts'));
    expect(qCountSql).toContain("USING ERRCODE = '42501'");
    expect(qCountSql).toContain('REVOKE ALL ON FUNCTION public.rpc_list_package_question_counts(TEXT[])');
    expect(qCountSql).toContain('FROM PUBLIC, anon, mas_app_runtime, mas_maintenance');
    expect(qCountSql).toContain('GRANT EXECUTE ON FUNCTION public.rpc_list_package_question_counts(TEXT[]) TO authenticated;');
  });

  it('registers rpc_list_package_question_counts in RPC_REGISTRY as ADMIN/GURU read-only', () => {
    const spec = RPC_REGISTRY.rpc_list_package_question_counts;
    expect(spec).toBeDefined();
    expect(spec!.isMutation).toBe(false);
    expect(spec!.allowMustChangePassword).toBe(false);
    expect(spec!.returnMode).toBe('rows');
    expect(spec!.allowedRoles).toEqual(['ADMIN', 'GURU']);
    expect(spec!.allowedRoles).not.toContain('SISWA');
    expect(spec!.allowedRoles).not.toContain('PENGAWAS');
    expect(spec!.paramsSchema.safeParse({ p_paket_ids: ['BIO-10', 'EKO-11-ASAS26'] }).success).toBe(true);
    expect(spec!.paramsSchema.safeParse({}).success).toBe(true);
    expect(spec!.paramsSchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(DENIED_RPCS.rpc_list_package_question_counts).toBeUndefined();
    expect(fs.existsSync(path.join(repoRoot, APPROVED_MIGRATION_MANIFEST[35]!.relativePath))).toBe(true);
  });
});
