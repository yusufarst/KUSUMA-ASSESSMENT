import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L40_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L40BaselinePinned,
  assertStagingManifestContract,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';

const serverRoot = path.resolve(import.meta.dirname, '..');
const MIG21 = '0021_sl9_owner_approved_features_and_hardening.sql';
const sql21Path = path.join(serverRoot, 'db/standalone-migrations', MIG21);
const sql21Buf = fs.readFileSync(sql21Path);
const sql21 = sql21Buf.toString('utf8');
const MIG22 = '0022_sl9_staff_session_authorization.sql';
const sql22Buf = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG22));

function sha(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('SL9 ledger 41 (L41P) - forward-only owner-approved schema & hardening contracts', () => {
  it('appends step 41 while pinning immutable 40-step L40P baseline and strict ASCII/LF hygiene', () => {
    expect(APPROVED_MIGRATION_MANIFEST.slice(0, 41)).toHaveLength(41);
    expect(PRODUCTION_MIGRATION_MANIFEST.slice(0, 41)).toHaveLength(41);
    expect(HISTORICAL_SL9_L40_BASELINE_COUNT).toBe(40);

    assertStagingManifestContract(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);
    assertSl9L40BaselinePinned(APPROVED_MIGRATION_MANIFEST);

    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 40, 'SQL_STRING_AGG')).toBe(
      SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 40, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step41 = APPROVED_MIGRATION_MANIFEST[40]!;
    expect(step41).toMatchObject({
      seqNo: 41,
      migrationName: MIG21,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql21Buf.includes(0x0d)).toBe(false);
    expect(Array.from(sql21Buf).every((b) => b === 0x09 || b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
    expect(sql21Buf.length).toBe(step41.byteSize);
    expect(sha(sql21Buf)).toBe(step41.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[40]).toBe(step41);

    for (const idx of [0, 22, 38, 39]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === idx ? { ...m, sha256: '0'.repeat(64) } : m));
      expect(() => assertSl9L40BaselinePinned(tampered)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    }
    expect(() => assertSl9L40BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 39))).toThrow(
      expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' })
    );
  });

  it('appends migration 0022 and resolves both staff identities by the effective session role', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(42);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(42);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 42, 'PSQL_TERMINAL_NEWLINE')).toBe(
      'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795'
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 41, 'PSQL_TERMINAL_NEWLINE')).toBe(
      'ae1324a43886d3e5b78b9bbb4ea23890759bfbbd5008bddd41c7dff052cde39a'
    );
    expect(APPROVED_MIGRATION_MANIFEST[41]).toMatchObject({
      seqNo: 42,
      migrationName: MIG22,
      byteSize: sql22Buf.length,
      sha256: sha(sql22Buf),
      executionRole: 'mas_migrator',
    });
    expect(PRODUCTION_MIGRATION_MANIFEST[41]).toBe(APPROVED_MIGRATION_MANIFEST[41]);
    const code = sql22Buf.toString('utf8');
    for (const [helper, capability, role] of [
      ['current_proctor_id', 'is_proctor', 'PENGAWAS'],
      ['current_teacher_id', 'is_teacher', 'GURU'],
    ]) {
      const body = code.split(`FUNCTION public.${helper}()`)[1]?.split('$$;')[0];
      expect(body).toContain(`AND (SELECT public.current_app_role()) = '${role}'`);
      expect(body).toContain(`AND p.${capability} = TRUE`);
      expect(body).toContain("AND p.credential_state <> 'LOCKED'");
      expect(body).toContain('AND ur.must_change_password = FALSE');
      expect(body).not.toMatch(/ur\.role\s*=/);
    }
    expect(code).not.toMatch(/\b(?:GRANT|REVOKE|TRUNCATE|DELETE|UPDATE)\b/i);
  });

  it('0021 satisfies PostgreSQL 16 transactional safety, security guards, single current_app_role eval, and zero secret leaks', () => {
    const code = sql21.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toMatch(/FORCE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(code).not.toMatch(/=\s*(?:ANY|ALL)\s*\(\s*\(\s*SELECT\b/i);

    // FD-SEC-02: assert_official_jwt_env present on all public entrypoints updated/created
    expect(code).toContain('PERFORM public.assert_official_jwt_env();');
    const schedIdx = code.indexOf('CREATE OR REPLACE FUNCTION public.rpc_get_student_official_schedule');
    const physIdx = code.indexOf('CREATE OR REPLACE FUNCTION public.rpc_admin_update_physical_room');
    expect(code.slice(schedIdx, physIdx)).toContain('PERFORM public.assert_official_jwt_env();');
    expect(code.slice(physIdx, physIdx + 900)).toContain('PERFORM public.assert_official_jwt_env();');

    // FD-PERF-03: rpc_get_proctor_room_snapshot evaluates current_app_role() once
    const snapStart = code.indexOf('CREATE OR REPLACE FUNCTION public.rpc_get_proctor_room_snapshot');
    const snapEnd = code.indexOf('CREATE OR REPLACE FUNCTION auth.rpc_internal_batch_validate_sessions');
    const snapBody = code.slice(snapStart, snapEnd);
    expect((snapBody.match(/public\.current_app_role\(\)/g) ?? []).length).toBe(1);
    expect(snapBody).toContain('SET jit = off');

    // FD-SIS-05: no direct SELECT grant on questions.pembahasan, and strict official-reuse guards
    expect(code).not.toMatch(/GRANT\s+SELECT[^;]*pembahasan/i);
    expect(code).toContain('PRACTICE_REVIEW_OFFICIAL_FORBIDDEN');
    expect(code).toContain('OFFICIAL_EXAM_REUSE_BLOCKED');
    expect(code).toContain('SHARED_WITH_OFFICIAL_EXAM');

    // FD-PGW-02/03 & FD-ADM-06 & FD-ADM-04 objects present
    for (const tbl of [
      'public.school_announcements',
      'public.exam_room_attendance',
      'public.exam_room_attendance_history',
      'public.exam_room_minutes',
      'public.exam_room_incidents',
    ]) {
      expect(code).toContain(`CREATE TABLE IF NOT EXISTS ${tbl}`);
    }
    expect(code).toContain('REVOKE ALL ON FUNCTION auth.rpc_internal_batch_validate_sessions(JSONB) FROM PUBLIC, anon, authenticated');
    expect(code).toContain('GRANT EXECUTE ON FUNCTION auth.rpc_internal_batch_validate_sessions(JSONB) TO mas_app_runtime');
    expect(code).toContain('REVOKE ALL ON FUNCTION auth.rpc_internal_list_active_sessions_filtered(JSONB) FROM PUBLIC, anon, authenticated');
    expect(code).toContain('GRANT EXECUTE ON FUNCTION auth.rpc_internal_list_active_sessions_filtered(JSONB) TO mas_app_runtime');
  });
});
