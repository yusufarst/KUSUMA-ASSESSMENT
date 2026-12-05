import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL8_F1_BASELINE_COUNT,
  SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl6F39BaselinePinned,
  assertSl8F1BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';

/**
 * SL8 F2 (owner decisions SL8-D1..D6, approved 2026-12-01) — database-free contract checks for append-only migration step 34 (0014):
 *   D1 the proctor branch of exam_results_select_policy hides ARCHIVED results (one added predicate, nothing else changes);
 *   D2 a resumed reassessment / bonus batch never mutates a score that became published (two added predicates);
 *   D3..D6 are already enforced by the accepted ledger (static evidence below; behaviour in the PostgreSQL suite).
 * The PostgreSQL behaviour is exercised in sl8-f2-archived-result-rls-and-scoring-policy-postgres-integration.test.ts on the host.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const MIG14 = '0014_sl8_f2_owner_approved_archived_result_rls_and_published_score_guard.sql';
const sql14 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG14), 'utf8');
const POLICY_STEP = 'migrations/20261125040150_phase4-exam-periods-grade-metadata-and-readiness.sql';
const SCORING_STEP = 'apps/server/db/standalone-migrations/0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql';
const LCR_STEP = 'apps/server/db/standalone-migrations/0009_sl5_media_storage_and_realtime_contracts.sql';
const readRepo = (p: string) => fs.readFileSync(path.join(repoRoot, p), 'utf8');
const stripComments = (s: string) => s.replace(/--[^\n]*/g, '');

function region(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  expect(a, `start of ${start.slice(0, 50)}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(start, a + 1), `unique ${start.slice(0, 50)}`).toBe(-1);
  const b = text.indexOf(end, a);
  expect(b).toBeGreaterThan(a);
  return text.slice(a, b + end.length);
}
const POLICY_START = 'DROP POLICY IF EXISTS exam_results_select_policy ON public.exam_results;\n';
const POLICY_END = '\n    );\n';
const BATCH_START = 'CREATE OR REPLACE FUNCTION public._sl5_scoring_apply_batch(p_run_id UUID, p_max INT)\n';
const BATCH_END = 'REVOKE ALL ON FUNCTION public._sl5_scoring_apply_batch(UUID, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;\n';
const PROCTOR_LINE = '            exam_results.archived_at IS NULL\n';
const PROCTOR_OLD = '        OR (\n            (SELECT public.is_proctor())\n';
const PROCTOR_NEW = `        OR (\n${PROCTOR_LINE}            AND (SELECT public.is_proctor())\n`;
const PUBLISHED_LINES =
  '           OR EXISTS (SELECT 1 FROM public.question_packages qp WHERE qp.paket_id = v_er.paket_id AND COALESCE(qp.show_score_after_submit, FALSE))\n' +
  '           OR EXISTS (SELECT 1 FROM public.exam_sessions es WHERE es.sesi_id = v_er.sesi_id AND COALESCE(es.show_score_after_submit, FALSE))\n';

describe('SL8 F2 — step 34 (0014) is a minimal append-only correction of the EFFECTIVE ledger-33 definitions', () => {
  it('is forward-only and non-destructive: no transaction control, no table DDL, no data rewrite', () => {
    expect(sql14.includes('\r')).toBe(false);
    const code = stripComments(sql14);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(code)).toBe(false);
    expect(/\bDROP\s+(TABLE|COLUMN|SCHEMA|FUNCTION|INDEX|TRIGGER)\b|\bTRUNCATE\b|\bALTER\s+TABLE\b|\bCREATE\s+TABLE\b|\bDELETE\s+FROM\b/i.test(code)).toBe(false);
    expect(/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b|\bauth\.(users|sessions)\b|\bGRANT\b/i.test(code)).toBe(false);
    // outside the two restated objects only comments remain: no statement touches rows (the restated function body is proven byte-equal below)
    const rest = stripComments(sql14.replace(region(sql14, POLICY_START, POLICY_END), '').replace(region(sql14, BATCH_START, BATCH_END), ''));
    expect(rest.trim()).toBe('');
  });

  it('D1: the policy is the step-14 definition byte for byte plus ONE predicate in the proctor branch (access only narrowed)', () => {
    const effective = region(readRepo(POLICY_STEP), POLICY_START, POLICY_END);
    const corrected = region(sql14, POLICY_START, POLICY_END);
    expect(corrected.split(PROCTOR_NEW).length - 1).toBe(1);
    expect(effective.split(PROCTOR_OLD).length - 1).toBe(1);
    expect(corrected.replace(PROCTOR_NEW, PROCTOR_OLD)).toBe(effective);
    expect(corrected.length - effective.length).toBe(PROCTOR_LINE.length + 'AND '.length);
    // the predicate sits in the proctor branch (between the teacher branch and is_proctor())
    expect(corrected).toMatch(/OR \(\n {12}exam_results\.archived_at IS NULL\n {12}AND \(SELECT public\.is_proctor\(\)\)\n {12}AND \(\n {16}\(mode = 'OFFICIAL' AND public\.is_proctor_for_room\(exam_results\.sesi_id, exam_results\.ruang_id\)\)/);
    // every branch except the admin branch now carries archived_at IS NULL (teacher, proctor, student); admin unchanged
    expect(corrected.match(/archived_at IS NULL/g)).toHaveLength(3);
    expect(effective.match(/archived_at IS NULL/g)).toHaveLength(2);
    expect(corrected).toMatch(/USING \(\n {8}\(SELECT public\.is_admin\(\)\)\n {8}OR \(/);
    // the room / physical-room / session assignment helpers and the PRACTICE branch are referenced unchanged
    expect(corrected).toContain("(mode = 'PRACTICE' AND public.is_proctor_for_practice(exam_results.kelas, exam_results.paket_id))");
    expect(corrected).toContain('FOR SELECT TO authenticated');
  });

  it('D1: step 14 holds the EFFECTIVE ledger-33 policy - no later step (15..33) redefines it', () => {
    const defs = APPROVED_MIGRATION_MANIFEST.filter((m) => /POLICY exam_results_select_policy\b/.test(readRepo(m.relativePath))).map((m) => m.seqNo);
    expect(defs.at(-1)).toBe(34);
    expect(defs.filter((n) => n < 34).at(-1)).toBe(14);
    expect(APPROVED_MIGRATION_MANIFEST[13]!.relativePath).toBe(POLICY_STEP);
  });

  it('D2: the batch applier is the step-30 definition byte for byte plus TWO published-score predicates in its skip condition', () => {
    const effective = region(readRepo(SCORING_STEP), BATCH_START, BATCH_END);
    const corrected = region(sql14, BATCH_START, BATCH_END);
    expect(corrected.split(PUBLISHED_LINES).length - 1).toBe(1);
    expect(corrected.replace(PUBLISHED_LINES, '')).toBe(effective);
    // a published result is SKIPPED (status STALE_SKIPPED, counted) - never updated, no score version inserted for it
    const skip = corrected.slice(corrected.indexOf('IF NOT FOUND'), corrected.indexOf('CONTINUE;'));
    expect(skip).toContain(PUBLISHED_LINES.trim().split('\n')[0]!.trim());
    expect(skip).toContain("SET status = 'STALE_SKIPPED'");
    // the published definition equals the planning engine's (session OR package show_score_after_submit)
    expect(readRepo(SCORING_STEP)).toContain('(COALESCE(es.show_score_after_submit, FALSE) OR COALESCE(qp.show_score_after_submit, FALSE)) AS published');
    const defs = APPROVED_MIGRATION_MANIFEST.filter((m) => /FUNCTION public\._sl5_scoring_apply_batch\(/.test(readRepo(m.relativePath))).map((m) => m.seqNo);
    expect(defs).toEqual([30, 34]);
  });

  it('the manifest appends step 34 with matching bytes; steps 1..33 stay pinned to the host-accepted ledger 33', () => {
    expect(HISTORICAL_SL8_F1_BASELINE_COUNT).toBe(33);
    assertSl6F39BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl8F1BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 33, 'SQL_STRING_AGG')).toBe(SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 33, 'PSQL_TERMINAL_NEWLINE')).toBe(SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    expect(SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL).toBe('fc593f872be19834f0d713c04c7308be53f59e1448afebe1be419daca32380d1');
    const step34 = APPROVED_MIGRATION_MANIFEST[33]!;
    expect(step34).toMatchObject({ seqNo: 34, migrationName: MIG14, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator', approvalClassification: 'APPROVED_STANDALONE' });
    const buf = fs.readFileSync(path.join(repoRoot, step34.relativePath));
    expect(buf.length).toBe(step34.byteSize);
    expect(sha(buf)).toBe(step34.sha256);
    // SL9 appends step 35 after this step; the exact current length is asserted by sl9-production-identity.unit.test.ts
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(34);
    expect(APPROVED_MIGRATION_MANIFEST[33]!.seqNo).toBe(34);
  });

  it('any edit of an already accepted step (1..33) or a truncated ledger fails closed; append-only stays possible', () => {
    for (const idx of [0, 17, 29, 31, 32]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === idx ? { ...m, sha256: '0'.repeat(64) } : m));
      expect(() => assertSl8F1BaselinePinned(tampered), `step ${idx + 1}`).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    }
    expect(() => assertSl8F1BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 32))).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
    const appended = [...APPROVED_MIGRATION_MANIFEST, { ...APPROVED_MIGRATION_MANIFEST[33]!, seqNo: 35, migrationName: '0015_future.sql' }];
    expect(() => assertSl8F1BaselinePinned(appended)).not.toThrow();
  });
});

describe('SL8 F2 — owner decisions D3..D6 are enforced by the accepted ledger (static evidence; behaviour in the PostgreSQL suite)', () => {
  const scoring = readRepo(SCORING_STEP);
  const lcr = readRepo(LCR_STEP);
  it('D5: the live question correction can revise only content, key and media - never the weight (poin) or the item type', () => {
    expect(lcr).toContain("IF v_key NOT IN ('pertanyaan_html', 'opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e', 'kunci_jawaban', 'media_keys') THEN");
    expect(lcr).toContain("'error_code', 'LCR_FIELD_NOT_REVISABLE'");
  });
  it('D4/D5: rescoring and bonus use the ORIGINAL per-attempt evidence weight (stable denominator) and never exceed the item weight', () => {
    const compute = region(scoring, 'CREATE OR REPLACE FUNCTION public._sl5_scoring_compute(', 'REVOKE ALL ON FUNCTION public._sl5_scoring_compute(');
    expect(compute).toContain('v_new_total := v_new_total + v_e.poin;');
    expect(compute).toContain('FROM public.exam_result_item_evidence e');
    expect(scoring).toContain('o_earned := GREATEST(COALESCE(o_earned, 0), COALESCE(p_poin, 0));');
    expect(scoring).toMatch(/new_nilai\s+NUMERIC\(6, 2\) NOT NULL CHECK \(new_nilai >= 0 AND new_nilai <= 100\)/);
    expect(scoring).toContain("policy         TEXT NOT NULL CHECK (policy IN ('FULL_ITEM_CREDIT_ALL_ASSIGNED')),");
  });
  it('D2/D3: published scores and option-meaning changes are classified non-executable by the planning engine', () => {
    expect(scoring).toContain("v_class := 'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED';");
    expect(scoring).toContain("v_ambiguous := COALESCE(v_ambiguous, 'AMBIGUOUS_OPTION_SEMANTICS_CHANGED');");
    expect(scoring).toContain("WHERE x.v ->> 'classification' = 'CHANGED';");
  });
  it('D3/D4: a bonus decision is created ONLY by the confirmed bonus commit - never by a question edit', () => {
    const writers = APPROVED_MIGRATION_MANIFEST.filter((m) => /INSERT INTO public\.question_bonus_decisions/.test(readRepo(m.relativePath)));
    expect(writers.map((m) => m.seqNo)).toEqual([30]);
    const commit = region(scoring, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_bonus_commit(', 'REVOKE ALL ON FUNCTION public.rpc_sl5_bonus_commit(');
    expect(scoring.split('INSERT INTO public.question_bonus_decisions').length - 1).toBe(1);
    expect(commit).toContain('INSERT INTO public.question_bonus_decisions');
  });
  it('D6: reassessment is package-wide (no per-question parameter); per-question selection exists only for bonus decisions', () => {
    expect(scoring).toMatch(/FUNCTION public\.rpc_sl5_reassessment_preview\(p_paket_id TEXT\)/);
    expect(scoring).toMatch(/FUNCTION public\.rpc_sl5_reassessment_execute\(\n {4}p_paket_id TEXT,\n {4}p_expected_preview_sha256 TEXT,\n {4}p_reason TEXT,\n {4}p_max_items INT\n\)/);
    expect(scoring).toMatch(/FUNCTION public\.rpc_sl5_bonus_preview\(p_paket_id TEXT, p_id_soal TEXT\[\], p_action TEXT\)/);
  });
});
