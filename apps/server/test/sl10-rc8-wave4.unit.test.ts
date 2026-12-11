import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { DENIED_RPCS, RPC_REGISTRY, buildRpcSql } from '../src/gateway/rpcRegistry.js';
import { GLOBAL_NEVER_READ_COLUMNS, REST_TABLE_REGISTRY } from '../src/gateway/tableRegistry.js';

const REPO_ROOT = path.resolve(process.cwd(), '../..');
const PATH_0026 = path.join(
  REPO_ROOT,
  'apps/server/db/standalone-migrations/0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql'
);
const PATH_0027 = path.join(
  REPO_ROOT,
  'apps/server/db/standalone-migrations/0027_sl10_wp07_deterministic_question_option_stimulus_order.sql'
);

const UUID_Q = '11111111-1111-4111-8111-111111111111';

describe('SL10 RC8 Wave 4 — Deterministic Question/Option/Stimulus Presentation (021, 022, 041, 042 & F13)', () => {
  it('registers migration 0027 at seqNo 47 with exact sha256, pure ASCII/LF hygiene, and zero temp/TX statements', () => {
    const buf = fs.readFileSync(PATH_0027);
    const txt = buf.toString('utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();

    const entry47 = APPROVED_MIGRATION_MANIFEST.find((m) => m.seqNo === 47);
    expect(entry47).toBeDefined();
    expect(entry47?.migrationName).toBe('0027_sl10_wp07_deterministic_question_option_stimulus_order.sql');
    expect(entry47?.byteSize).toBe(buf.length);
    expect(entry47?.sha256).toBe(sha256);

    expect(/[^\x00-\x7F]/.test(txt)).toBe(false);
    expect(txt.includes('\r')).toBe(false);
    expect(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i.test(txt)).toBe(false);
    expect(/(?:^|\n)\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/i.test(txt)).toBe(false);
  });

  it('eliminates question_seed leaks from official start/resume/get_questions DTOs and protects kunci_jawaban/pembahasan', () => {
    const sql0026 = fs.readFileSync(PATH_0026, 'utf8');
    const sql0027 = fs.readFileSync(PATH_0027, 'utf8');

    const startOfficialBlock = sql0026.slice(
      sql0026.indexOf('CREATE OR REPLACE FUNCTION public.rpc_start_official_exam('),
      sql0026.indexOf('GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(')
    );
    expect(startOfficialBlock).not.toContain("'question_seed'");

    const resumeOfficialBlock = sql0027.slice(
      sql0027.indexOf('CREATE OR REPLACE FUNCTION public.rpc_resume_official_exam('),
      sql0027.indexOf('GRANT EXECUTE ON FUNCTION public.rpc_resume_official_exam(')
    );
    expect(resumeOfficialBlock).not.toContain("'question_seed'");

    const getAttemptBlock = sql0027.slice(
      sql0027.indexOf('CREATE OR REPLACE FUNCTION public.rpc_get_attempt_questions('),
      sql0027.indexOf('GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(')
    );
    expect(getAttemptBlock).not.toContain("'question_seed'");
    expect(getAttemptBlock).not.toContain("'kunci_jawaban'");
    expect(getAttemptBlock).not.toContain("'pembahasan'");
    expect(getAttemptBlock).toContain("'option_order'");
    expect(getAttemptBlock).toContain("'option_shuffle_applied'");
    expect(getAttemptBlock).toContain("'stimulus_group_id'");
    expect(getAttemptBlock).toContain("'stimulus_order'");
    expect(getAttemptBlock).toContain("'presentation_version'");
  });

  it('implements legacy-compatible question ordering, contiguous stimulus grouping, lockstep LCR numbering, and BS/position-dependent protection', () => {
    const txt = fs.readFileSync(PATH_0027, 'utf8');

    // Legacy fallback uses exact md5(seed || ':' || id_soal) when stimulus_group_id is null
    expect(txt).toContain('CREATE OR REPLACE FUNCTION public._sl10_question_order_key(');
    expect(txt).toContain("'GRP:' || NULLIF(btrim(COALESCE(p_stimulus_group_id, '')), '')");

    // Position-dependent regex & BS/FIXED exclusion
    expect(txt).toContain('semua\\s+(jawaban|pilihan|pernyataan|opsi)\\s+(benar|salah)');
    expect(txt).toContain('all\\s+of\\s+the\\s+above');
    expect(txt).toContain("IF v_jenis NOT IN ('PG', 'PGK') OR cardinality(v_present) < 2 OR v_mode = 'FIXED' THEN");

    // Pinning trigger & lockstep _sl5_lcr_display_number
    expect(txt).toContain('CREATE TRIGGER trg_sl10_pin_attempt_presentation');
    expect(txt).toContain('BEFORE INSERT OR UPDATE OF question_seed, reset_count ON public.exam_attempts');
    const lcrBlock = txt.slice(
      txt.indexOf('CREATE OR REPLACE FUNCTION public._sl5_lcr_display_number('),
      txt.indexOf('REVOKE ALL ON FUNCTION public._sl5_lcr_display_number(')
    );
    expect(lcrBlock).toContain('ea.presentation_question_order');
    expect(lcrBlock).toContain('public._sl10_question_order_key(');
  });

  it('keeps presentation metadata writes and the confirmed presentation RPC restricted to ADMIN/GURU', () => {
    const qSpec = REST_TABLE_REGISTRY.questions!;
    const metadata = ['option_shuffle_mode', 'stimulus_group_id', 'stimulus_order'];
    for (const role of ['ADMIN', 'GURU'] as const) {
      expect(qSpec.writeColumnsByRole[role]).toEqual(expect.arrayContaining(metadata));
      for (const column of metadata) expect(qSpec.readColumnsByRole[role]).not.toContain(column);
    }
    expect(qSpec.writeColumnsByRole.SISWA).toBeUndefined();
    expect(qSpec.writeColumnsByRole.PENGAWAS).toBeUndefined();
    expect(qSpec.readColumnsByRole.SISWA).toEqual([]);
    expect(qSpec.readColumnsByRole.PENGAWAS).toEqual([]);
    for (const col of GLOBAL_NEVER_READ_COLUMNS) {
      expect(qSpec.readColumnsByRole.ADMIN).not.toContain(col);
      expect(qSpec.readColumnsByRole.GURU).not.toContain(col);
    }

    const rpc = RPC_REGISTRY.rpc_staff_set_question_presentation!;
    expect(rpc).toBeDefined();
    expect(rpc.allowedRoles).toEqual(['ADMIN', 'GURU']);
    expect(rpc.isMutation).toBe(true);
    expect(rpc.resolveAcxPolicy({ p_question_id: UUID_Q }).requiresConfirmationForStaff).toBe(true);
    expect(buildRpcSql(rpc)).toContain('public.rpc_staff_set_question_presentation(');

    const parsed = rpc.paramsSchema.safeParse({
      p_question_id: UUID_Q,
      p_option_shuffle_mode: 'fixed',
      p_stimulus_group_id: 'STIM-01',
      p_stimulus_order: 2,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.p_option_shuffle_mode).toBe('FIXED');
    }

    for (const helper of [
      '_sl10_question_order_key',
      '_sl10_is_position_dependent_option',
      '_sl10_compute_option_order',
      '_sl10_resolve_effective_option_order',
      '_sl10_pin_attempt_presentation_row',
    ] as const) {
      expect(DENIED_RPCS[helper]?.category, helper).toBe('INTERNAL_ONLY');
    }
  });
});
