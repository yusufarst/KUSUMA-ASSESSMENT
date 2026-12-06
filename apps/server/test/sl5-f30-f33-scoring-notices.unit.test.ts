import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createAuthService, type AuthService, type AuthenticatedContext } from '../src/auth/service.js';
import type { AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl4BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { validateEnv } from '../src/config/env.js';
import { executeStaffAcxInTransaction, type PreparedAcxGuard } from '../src/gateway/acxGuard.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { SL5_BANK_SOAL_REST_CONTRACT } from '../src/gateway/routes.js';
import { LCR_NOTICE_RESOLVE_BODY_SCHEMA, SL5_LCR_CLIENT_CONTRACT } from '../src/lcr/routes.js';
import {
  MAX_EXAM_MEDIA_DIMENSION_PX,
  MAX_EXAM_MEDIA_PIXELS,
  inspectImageHeader,
  validateExamMediaContent,
} from '../src/media/objectKey.js';
import {
  SCORING_BONUS_COMMIT_BODY_SCHEMA,
  SCORING_BONUS_PREVIEW_BODY_SCHEMA,
  SCORING_EXECUTE_BODY_SCHEMA,
  SL5_SCORING_CLIENT_CONTRACT,
} from '../src/scoring/routes.js';

/**
 * SL5 F30–F33 consolidated corrections — database-free unit coverage (the PostgreSQL behaviour itself is exercised by
 * SL5-PG-04/06/07 on the native host cluster).
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const STEP29_SHA = '31b0d261a271a896ce5ca00fee28d99ad76018a82574d9b0b30872fc44dfa571';
const MIG10 = '0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql';

function grabFunction(src: string, header: string): string {
  const start = src.indexOf(header);
  expect(start, header).toBeGreaterThanOrEqual(0);
  expect(src.indexOf(header, start + 1), `duplicate ${header}`).toBe(-1);
  const end = src.indexOf('\n$$;', src.indexOf('AS $$', start) + 5);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + 4);
}

function replaceOnce(text: string, a: string, b: string): string {
  expect(text.split(a).length - 1, a.slice(0, 80)).toBe(1);
  return text.replace(a, () => b);
}

const sql10 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG10), 'utf8');
const sql09 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations/0009_sl5_media_storage_and_realtime_contracts.sql'), 'utf8');
const histGrade = fs.readFileSync(path.join(repoRoot, 'migrations/20261125171500_phase6b1b-backend-advisor-security-hardening.sql'), 'utf8');

describe('SL5 corrections — migration step 30 is append-only and step 29 bytes are preserved', () => {
  it('keeps the accepted 28-step prefix and the unmodified step 29, and pins step 30 on disk', () => {
    assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'SQL_STRING_AGG')).toBe(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'PSQL_TERMINAL_NEWLINE')).toBe(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    // Superseded exact-length pin (SL6 final enhancement appends step 31); step 30 itself stays byte-pinned below.
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(30);
    const step29 = APPROVED_MIGRATION_MANIFEST[28]!;
    expect(step29).toMatchObject({ seqNo: 29, migrationName: '0009_sl5_media_storage_and_realtime_contracts.sql', byteSize: 87495, sha256: STEP29_SHA });
    expect(sha(fs.readFileSync(path.join(repoRoot, step29.relativePath)))).toBe(STEP29_SHA);
    const step30 = APPROVED_MIGRATION_MANIFEST[29]!;
    expect(step30).toMatchObject({ seqNo: 30, migrationName: MIG10, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator' });
    const buf = fs.readFileSync(path.join(repoRoot, step30.relativePath));
    expect(buf.length).toBe(step30.byteSize);
    expect(sha(buf)).toBe(step30.sha256);
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
  });

  it('0010 is runner-safe and every new RPC is reachable only through its dedicated route (never the generic gateway)', () => {
    expect(sql10.includes('\r')).toBe(false);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql10)).toBe(false);
    expect(/FORCE ROW LEVEL SECURITY/i.test(sql10)).toBe(false);
    expect(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(sql10)).toBe(false);
    expect((sql10.match(/\$\$/g) ?? []).length % 2).toBe(0);
    expect(/FUNCTION\s+public\.rpc_fetch_realtime_events\b/.test(sql10)).toBe(false);
    const rpcs = [...new Set([...sql10.matchAll(/CREATE OR REPLACE FUNCTION public\.(rpc_sl5_[a-z0-9_]+)\(/g)].map((m) => m[1]!))];
    expect(rpcs.length).toBeGreaterThanOrEqual(16);
    for (const name of rpcs) {
      expect(sql10).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`));
      expect(sql10).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\) TO authenticated;`));
      expect(DENIED_RPCS[name], name).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(RPC_REGISTRY, name)).toBe(false);
    }
    expect(DENIED_RPCS.sl5_is_assigned_teacher_subject).toBeDefined();
    for (const internal of [...sql10.matchAll(/CREATE OR REPLACE FUNCTION public\.((?:_sl5|trg_fn_sl5)[a-z0-9_]*)\(/g)].map((m) => m[1]!)) {
      expect(sql10).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${internal}\\([^)]*\\)\\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;`));
    }
    for (const tbl of ['exam_result_item_evidence', 'exam_result_score_versions', 'question_bonus_decisions', 'score_reassessment_runs', 'score_reassessment_run_items']) {
      expect(sql10).toContain(`CREATE TABLE IF NOT EXISTS public.${tbl}`);
      expect(sql10).toContain(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY;`);
      expect(sql10).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${tbl}\\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;`));
    }
    for (const appendOnly of ['exam_result_item_evidence', 'exam_result_score_versions', 'question_bonus_decisions']) {
      expect(sql10).toMatch(new RegExp(`BEFORE UPDATE OR DELETE ON public\\.${appendOnly}\\s+FOR EACH ROW EXECUTE FUNCTION public\\.prevent_audit_log_mutation\\(\\);`));
    }
    // No FK from finalization evidence to questions (avoids LCR/finalization lock-order deadlocks); deletion is guarded.
    expect(/question_id\s+UUID NOT NULL REFERENCES public\.questions/.test(grabTable(sql10, 'exam_result_item_evidence'))).toBe(false);
    expect(sql10).toContain('CREATE TRIGGER trg_sl5_question_delete_evidence_guard');
  });
});

function grabTable(src: string, name: string): string {
  const start = src.indexOf(`CREATE TABLE IF NOT EXISTS public.${name} (`);
  return src.slice(start, src.indexOf('\n);', start));
}

describe('SL5 F30 — neutral notices for every material revision', () => {
  it('student payloads are neutral and identical for every revision kind; updated_at preserved for every LCR kind', () => {
    const commit = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_commit_question_revision(');
    const studentBlock = commit.slice(commit.indexOf("'question_revised',"), commit.indexOf("-- Staff-only, non-disclosing room events"));
    expect(studentBlock).toContain("'title', 'Pembaruan soal'");
    expect(studentBlock).toContain("'Terdapat pembaruan pada soal nomor ' || v_display::text || '. Jawaban Anda tetap tersimpan.'");
    for (const forbidden of ['changed_parts', 'change_kind', 'answer_key_changed', 'revision_no', 'reason', 'sha256', 'kunci']) {
      expect(studentBlock.includes(forbidden), forbidden).toBe(false);
    }
    expect(commit).toContain("IF (v_calc ->> 'change_kind') <> 'NO_CHANGE' THEN");
    expect(commit).not.toContain('IF v_visible THEN');
    expect(commit).toContain('VALUES (pg_current_xact_id(), v_q.id, TRUE)');
    const staffBlock = commit.slice(commit.indexOf("'question_revised_staff',"), commit.indexOf('RETURN jsonb_build_object(', commit.indexOf("'question_revised_staff',")));
    expect(staffBlock).not.toContain('change_kind');
    const neutral = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public._sl5_neutral_notice_json(');
    expect(neutral).toContain("'title', 'Pembaruan soal'");
    for (const forbidden of ["'changed_parts'", "'change_kind'", "'revision_no'", 'kunci']) expect(neutral.includes(forbidden), forbidden).toBe(false);
    const delivery = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_revision_delivery_status(');
    expect(delivery).toContain("CASE WHEN v_full THEN jsonb_build_object('change_kind', v_rev.change_kind) ELSE '{}'::jsonb END");
    for (const fact of ['retrieved_by_client', 'acknowledged_by_student', 'dismissed_by_student', 'unresolved']) expect(delivery).toContain(`'${fact}'`);
    expect(sql10).toContain('CHECK (acknowledged_at IS NULL OR dismissed_at IS NULL)');
    expect(SL5_LCR_CLIENT_CONTRACT).toMatchObject({
      studentNoticeTitle: 'Pembaruan soal',
      studentNoticeTemplateId: 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.',
      answerKeyOnlyRevisionsNotify: true,
    });
  });

  it('re-states the 0009 preview/commit functions byte-faithfully except for the declared F30/section-7 deltas', () => {
    let preview = grabFunction(sql09, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_preview_question_revision(');
    preview = replaceOnce(preview, '    v_answered_fin INT;\n', '    v_answered_fin INT;\n    v_unsafe       TEXT;\n');
    preview = replaceOnce(
      preview,
      "    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN\n        RETURN v_calc;\n    END IF;\n",
      "    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN\n        RETURN v_calc;\n    END IF;\n" +
        '    v_unsafe := public._sl5_question_unsafe_field(v_q, p_new);\n    IF v_unsafe IS NOT NULL THEN\n' +
        "        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_CONTENT_UNSAFE', 'field', v_unsafe);\n    END IF;\n"
    );
    preview = replaceOnce(
      preview,
      "        'estimated_student_notices', CASE WHEN v_visible THEN v_inprog ELSE 0 END,\n",
      "        -- F30: every material revision (visible and/or answer key) notifies every affected IN_PROGRESS attempt.\n" +
        "        'estimated_student_notices', CASE WHEN v_q.status = 'AKTIF' AND (v_calc ->> 'change_kind') <> 'NO_CHANGE' THEN v_inprog ELSE 0 END,\n" +
        "        'student_notice_title', 'Pembaruan soal',\n" +
        "        'student_notice_template', 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.',\n"
    );
    expect(grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_preview_question_revision(')).toBe(preview);

    const restatedCommit = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_commit_question_revision(');
    const original = grabFunction(sql09, 'CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_commit_question_revision(');
    // Normalize the declared deltas away and require byte equality with the 0009 original.
    const normalized = restatedCommit
      .replace('    v_unsafe      TEXT;\n', '')
      .replace(/ {4}-- Stored-content safety \(section 7\)[\s\S]*?\n {4}END IF;\n/, '')
      .replace(/ {4}-- F30: student-visible questions\.updated_at[\s\S]*?\n {4}VALUES \(pg_current_xact_id\(\), v_q\.id, TRUE\)\n/, "    VALUES (pg_current_xact_id(), v_q.id, (v_calc ->> 'change_kind') = 'ANSWER_KEY_ONLY')\n")
      .replace(
        / {4}-- Option meaning changes affecting finalized answers[\s\S]*?v_reassess := 'REVIEWED_REASSESSMENT_AVAILABLE';\n {4}END IF;\n/,
        `    IF EXISTS (
        SELECT 1 FROM public.exam_answers a JOIN public.exam_attempts ea ON ea.id = a.attempt_id
        WHERE ea.paket_id = v_q.paket_id AND a.id_soal = v_q.id_soal
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-')
          AND (v_key_changed OR public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters))
    ) THEN
        v_reassess := 'OWNER_POLICY_DECISION_REQUIRED';
    END IF;
`
      )
      .replace(
        / {4}-- F30: every committed MATERIAL revision[\s\S]*?\n {4}IF \(v_calc ->> 'change_kind'\) <> 'NO_CHANGE' THEN\n/,
        '    -- Targeted, durable student notices for VISIBLE changes only (answer-key-only changes are never disclosed).\n    IF v_visible THEN\n'
      )
      .replace(
        'INSERT INTO public.question_revision_notices (revision_id, attempt_id, id_soal, display_number)\n            VALUES (v_rev_id, v_att.id, v_q.id_soal, v_display)\n',
        'INSERT INTO public.question_revision_notices (revision_id, attempt_id, id_soal, display_number, changed_parts)\n            VALUES (v_rev_id, v_att.id, v_q.id_soal, v_display, v_parts)\n'
      )
      .replace(
        / {20}'notice_id', v_notice_id,\n {20}'id_soal', v_q\.id_soal,\n[\s\S]*?'answers_preserved', TRUE\n/,
        "                    'notice_id', v_notice_id,\n                    'revision_no', v_rev_no,\n                    'id_soal', v_q.id_soal,\n                    'display_number', v_display,\n                    'changed_parts', to_jsonb(v_parts),\n                    'answers_preserved', TRUE\n"
      )
      .replace(
        "                'affected_in_room', v_room.n,\n                'notice_title', 'Pembaruan soal'\n",
        "                'change_kind', v_calc ->> 'change_kind',\n                'affected_in_room', v_room.n\n"
      );
    expect(normalized).toBe(original);
  });
});

describe('SL5 F31 — one authoritative scorer shared by finalization, reassessment and bonus', () => {
  it('re-states _grade_and_finalize_attempt byte-faithfully except for the scoring lock, shared scorer and evidence capture', () => {
    const restated = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(');
    const original = grabFunction(histGrade, 'CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(');
    const loopOf = (fn: string) => {
      const a = fn.indexOf('    FOR v_q IN\n');
      const b = fn.indexOf('\n    END LOOP;\n', a) + '\n    END LOOP;\n'.length;
      return [a, b] as const;
    };
    const [ra, rb] = loopOf(restated);
    const [oa, ob] = loopOf(original);
    const stripLoop = (fn: string, a: number, b: number) => `${fn.slice(0, a)}@@LOOP@@\n${fn.slice(b)}`;
    const normalized = stripLoop(restated, ra, rb)
      .replace(/ {4}v_item_status {5}TEXT;\n[\s\S]*? {4}v_items {11}JSONB := '\[\]'::jsonb;\n/, '')
      .replace(/ {4}-- SL5 F31: shared scoring lock[\s\S]*?0\)\);\n\n/, '')
      .replace(/ {4}\)\n {4}RETURNING id INTO v_result_id;\n\n {4}-- SL5 F31: immutable per-item grading evidence[\s\S]*?'GRADING_ENGINE', NULL\n {4}\);\n\n/, '    );\n\n');
    expect(normalized).toBe(stripLoop(original, oa, ob));
    // The loop delegates to the shared scorer and keeps the historical normalization, weighting and counters.
    const loop = restated.slice(ra, rb);
    expect(loop).toContain('v_u_norm := public.normalize_student_answer(v_q.jenis_soal, v_saved_json, v_saved_legacy);');
    expect(loop).toContain('v_total_points := v_total_points + v_q.poin;');
    expect(loop).toContain('FROM public._sl5_score_item(v_q.jenis_soal, v_q.kunci_jawaban, v_q.poin, v_u_norm, v_bonus) AS s;');
    expect(loop).toContain("ORDER BY q.urutan, q.id_soal");
    expect(restated).toContain("PERFORM pg_advisory_xact_lock_shared(hashtextextended('mas_scoring:' || v_ea.paket_id, 0));");
  });

  it('the shared item scorer carries the historical blank / BS-tolerance / exact-match block verbatim', () => {
    const scorer = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public._sl5_score_item(');
    const original = grabFunction(histGrade, 'CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(');
    const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
    const histBs = original.slice(original.indexOf("            IF v_q.jenis_soal = 'BS' THEN"), original.indexOf('            IF v_u_norm = v_k_norm THEN'));
    const newBs = scorer.slice(scorer.indexOf("        IF p_jenis = 'BS' THEN"), scorer.indexOf('        IF v_u_norm = v_k_norm THEN'));
    expect(squash(newBs)).toBe(squash(histBs).replace("IF v_q.jenis_soal = 'BS' THEN", "IF p_jenis = 'BS' THEN"));
    expect(scorer).toContain('IF public.is_answer_blank(p_jenis, v_u_norm) THEN');
    expect(scorer).toContain('v_k_norm      TEXT := public.normalize_answer_key(p_jenis, p_kunci);');
    // Bonus = full original item weight, never a reduction; correctness status stays truthful.
    expect(scorer).toContain('o_earned := GREATEST(COALESCE(o_earned, 0), COALESCE(p_poin, 0));');
    const compute = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public._sl5_scoring_compute(');
    expect(compute).toContain('FROM public._sl5_score_item(v_e.jenis_soal, v_e.cur_kunci, v_e.poin, v_e.normalized_answer, v_bonus) AS s;');
    expect(compute).toContain('v_new_nilai := round((v_new_earned / v_new_total) * 100.0, 2);');
    for (const failClosed of [
      'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED',
      'EXCLUDED_NO_ITEM_EVIDENCE',
      'EXCLUDED_BASELINE_MISMATCH',
      'AMBIGUOUS_OPTION_SEMANTICS_CHANGED',
      'AMBIGUOUS_QUESTION_TYPE_CHANGED',
      'AMBIGUOUS_QUESTION_MISSING',
    ]) {
      expect(compute).toContain(`'${failClosed}'`);
    }
    for (const fn of ['rpc_sl5_reassessment_execute', 'rpc_sl5_reassessment_resume', 'rpc_sl5_bonus_commit']) {
      expect(grabFunction(sql10, `CREATE OR REPLACE FUNCTION public.${fn}(`)).toContain("PERFORM pg_advisory_xact_lock(hashtextextended('mas_scoring:' || ");
    }
    for (const fn of ['rpc_sl5_reassessment_preview', 'rpc_sl5_bonus_preview']) {
      const body = grabFunction(sql10, `CREATE OR REPLACE FUNCTION public.${fn}(`);
      expect(body).toContain('STABLE');
      expect(/\b(INSERT|UPDATE|DELETE)\s/.test(body.replace(/'[^']*'/g, "''"))).toBe(false);
    }
  });

  it('validates scoring payloads before ACX/DB access and documents the SL6 labels', () => {
    const sha64 = 'a'.repeat(64);
    expect(SCORING_EXECUTE_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', expected_preview_sha256: sha64, reason: 'Kunci dikoreksi' }).success).toBe(true);
    expect(SCORING_EXECUTE_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', expected_preview_sha256: sha64, reason: 'x' }).success).toBe(false);
    expect(SCORING_EXECUTE_BODY_SCHEMA.safeParse({ paket_id: '../x', expected_preview_sha256: sha64, reason: 'Kunci dikoreksi' }).success).toBe(false);
    expect(SCORING_EXECUTE_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', expected_preview_sha256: sha64, reason: 'Kunci dikoreksi', max_items: 501 }).success).toBe(false);
    expect(SCORING_EXECUTE_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', expected_preview_sha256: sha64, reason: 'Kunci dikoreksi', nilai: 100 }).success).toBe(false);
    expect(SCORING_BONUS_PREVIEW_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', id_soal: ['SOAL-1', 'SOAL-2'], action: 'GRANT' }).success).toBe(true);
    expect(SCORING_BONUS_PREVIEW_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', id_soal: [], action: 'GRANT' }).success).toBe(false);
    expect(SCORING_BONUS_PREVIEW_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', id_soal: ['SOAL-1'], action: 'DOUBLE' }).success).toBe(false);
    expect(SCORING_BONUS_COMMIT_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', id_soal: ['SOAL-1'], action: 'REVOKE', expected_preview_sha256: sha64, reason: 'Bonus keliru' }).success).toBe(true);
    expect(SCORING_BONUS_COMMIT_BODY_SCHEMA.safeParse({ paket_id: 'PKG-A', id_soal: ['SOAL-1'], action: 'GRANT', expected_preview_sha256: sha64, reason: 'Bonus', poin: 5 }).success).toBe(false);
    expect(SL5_SCORING_CLIENT_CONTRACT.executeRequires).toEqual(['X-Action-Confirmed: true', 'Idempotency-Key', 'X-Reauth-Password']);
    expect(SL5_SCORING_CLIENT_CONTRACT.sl6Labels).toEqual([
      'Jadikan Soal Bonus',
      'Pilih Soal',
      'Simulasi Nilai',
      'Nilai Sebelum/Sesudah',
      'Selisih Nilai',
      'Alasan Pemberian Bonus',
      'Konfirmasi Penilaian Ulang',
      'Riwayat Penilaian',
    ]);
    const n = crypto.randomUUID();
    expect(LCR_NOTICE_RESOLVE_BODY_SCHEMA.safeParse({ items: [{ notice_id: n, resolution: 'DISMISSED' }] }).success).toBe(true);
    expect(LCR_NOTICE_RESOLVE_BODY_SCHEMA.safeParse({ items: [{ notice_id: n, resolution: 'ACKNOWLEDGED', channel: 'OFFLINE_QUEUE', client_resolved_at: new Date().toISOString() }] }).success).toBe(true);
    expect(LCR_NOTICE_RESOLVE_BODY_SCHEMA.safeParse({ items: [] }).success).toBe(false);
    expect(LCR_NOTICE_RESOLVE_BODY_SCHEMA.safeParse({ items: [{ notice_id: n, resolution: 'READ' }] }).success).toBe(false);
    expect(LCR_NOTICE_RESOLVE_BODY_SCHEMA.safeParse({ items: Array.from({ length: 101 }, () => ({ notice_id: n, resolution: 'DISMISSED' })) }).success).toBe(false);
  });
});

describe('SL5 F32 / section 7 — subject-scoped Bank Soal policies and stored-content safety (static)', () => {
  it('replaces the ownership/wildcard teacher write policies with the authoritative subject capability', () => {
    expect(sql10).toContain('DROP POLICY IF EXISTS questions_teacher_write_policy ON public.questions;');
    for (const pol of ['questions_teacher_insert_policy', 'questions_teacher_update_policy', 'questions_teacher_delete_policy']) {
      const start = sql10.indexOf(`CREATE POLICY ${pol} ON public.questions`);
      expect(start, pol).toBeGreaterThanOrEqual(0);
      const body = sql10.slice(start, sql10.indexOf(';', start));
      expect(body).toContain('public.can_manage_exam_content_for_package(questions.paket_id)');
      expect(body).not.toMatch(/is_teacher_for_package|owner_staff_id|'\*'/);
    }
    for (const pol of ['question_packages_teacher_insert_policy', 'question_packages_teacher_update_policy']) {
      const start = sql10.indexOf(`CREATE POLICY ${pol} ON public.question_packages`);
      const body = sql10.slice(start, sql10.indexOf(';', start));
      expect(body).toContain('public.sl5_is_assigned_teacher_subject(mapel)');
      expect(body).not.toContain('is_teacher_for_mapel');
    }
    const pred = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.sl5_is_assigned_teacher_subject(');
    expect(pred).toContain("IF v_uid IS NULL OR v_mapel IN ('', '*') THEN");
    expect(pred).toContain("WHERE btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')");
  });

  it('content-safety predicate covers active content, handlers, dangerous schemes and only checks changed fields', () => {
    const pred = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public._sl5_content_safety_violation(');
    for (const code of ['ACTIVE_CONTENT_TAG', 'EVENT_HANDLER_ATTRIBUTE', 'DANGEROUS_ATTRIBUTE', 'DANGEROUS_URL_SCHEME', 'OBFUSCATED_URL', 'DANGEROUS_DATA_URI', 'DANGEROUS_INLINE_STYLE']) {
      expect(pred).toContain(`'${code}'`);
    }
    // PostgreSQL ARE: \b is a backspace escape, so word boundaries must not be written with \b.
    expect(pred.includes('\\b')).toBe(false);
    const trg = grabFunction(sql10, 'CREATE OR REPLACE FUNCTION public.trg_fn_sl5_question_content_safety(');
    for (const f of ['pertanyaan_html', 'opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e', 'media_keys']) {
      expect(trg).toContain(`IF NEW.${f} IS DISTINCT FROM OLD.${f} THEN`);
    }
    // Mirror of the SQL rules in JS for representative cases (keeps the regexes honest against obvious mistakes).
    const rules: Array<[string, RegExp]> = [
      ['ACTIVE_CONTENT_TAG', /<\s*\/?\s*(script|iframe|frame|frameset|object|embed|applet|link|meta|base|form|style|svg)([\s/>]|$)/i],
      ['EVENT_HANDLER_ATTRIBUTE', /(<[^>]*(\s|[^=\s]["'])on[a-z]+\s*=)|(<[a-z0-9:-]+\/+on[a-z]+\s*=)/i],
      ['DANGEROUS_URL_SCHEME', /<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["']?\s*(j\s*a\s*v\s*a|v\s*b|l\s*i\s*v\s*e)\s*s\s*c\s*r\s*i\s*p\s*t\s*:/i],
      ['OBFUSCATED_URL', /<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["']?[^"'>]*&(#|colon;|tab;|newline;)/i],
      ['DANGEROUS_DATA_URI', /<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["']?\s*data\s*:(?!\s*image\/(png|jpe?g|gif|webp)[;,])/i],
    ];
    const hit = (t: string) => rules.find(([, re]) => re.test(t))?.[0] ?? null;
    expect(hit('<p onclick="x()">a</p>')).toBe('EVENT_HANDLER_ATTRIBUTE');
    expect(hit('<img src=x onerror=alert(1)>')).toBe('EVENT_HANDLER_ATTRIBUTE');
    expect(hit('<a href="javascript:alert(1)">x</a>')).toBe('DANGEROUS_URL_SCHEME');
    expect(hit('<iframe src="https://e.x"></iframe>')).toBe('ACTIVE_CONTENT_TAG');
    expect(hit('<img src="data:text/html;base64,PHN">')).toBe('DANGEROUS_DATA_URI');
    expect(hit('<img src="data:image/png;base64,iVBOR">')).toBeNull();
    expect(hit('<p>2 &lt; 3 dan <b>x</b> = 1</p><table><tr><td>1</td></tr></table>')).toBeNull();
    expect(hit('<img data-media-key="packages/P/S/0f8fad5b-d9cb-469f-a165-70867728950e-a.png">')).toBeNull();
    expect(hit('<math><mi>x</mi><mo>=</mo><mn>2</mn></math>')).toBeNull();
    expect(hit('Tuliskan sintaks javascript: alert(1) pada konsol')).toBeNull();
    // Entity / whitespace obfuscation of the scheme is caught; ordinary &amp; query separators and attribute values are not.
    expect(hit('<a href="javascript&#58;alert(1)">x</a>')).toBe('OBFUSCATED_URL');
    expect(hit('<a href="jav&#97;script:alert(1)">x</a>')).toBe('OBFUSCATED_URL');
    expect(hit('<a href="javascript&colon;alert(1)">x</a>')).toBe('OBFUSCATED_URL');
    expect(hit('<a href="java&#x09;script:alert(1)">x</a>')).toBe('OBFUSCATED_URL');
    expect(hit('<a href="java\tscript:alert(1)">x</a>')).toBe('DANGEROUS_URL_SCHEME');
    expect(hit('<a href="x"onclick=alert(1)>x</a>')).toBe('EVENT_HANDLER_ATTRIBUTE');
    expect(hit('<img/onerror=alert(1) src=x>')).toBe('EVENT_HANDLER_ATTRIBUTE');
    expect(hit('<img alt="one=1" src="data:image/png;base64,iVBOR">')).toBeNull();
    expect(hit('<img src="https://cdn.example/online=1?a=1&amp;b=2">')).toBeNull();
    // The JS mirror must stay identical to the SQL rules (same pattern text, SQL quote doubling undone).
    const sqlRules = [...pred.matchAll(/p_text ~\* '((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
    for (const [, re] of rules) expect(sqlRules, re.source).toContain(re.source.replace(/\\\//g, '/'));
  });
});

describe('SL5 F33 — truthful continuity in every ACX audit (verified ACTIVE/INACTIVE or UNKNOWN, never a default)', () => {
  function fakePool(mode: 'ACTIVE' | 'INACTIVE' | 'DB_ERROR', audits: unknown[][]): AuthDbPool {
    return {
      async connect(): Promise<AuthPoolClient> {
        return {
          async query(q: unknown, values?: unknown[]) {
            const sqlText = typeof q === 'string' ? q : String((q as { text?: string }).text ?? '');
            const ok = { rows: [], command: 'OK', rowCount: 0, oid: 0, fields: [] };
            const tag = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DISCARD)\b/i.exec(sqlText);
            if (tag) return { ...ok, command: tag[1]!.toUpperCase() } as never;
            if (sqlText.includes('SET LOCAL') || sqlText.includes('set_config(')) return { ...ok, command: 'SET' } as never;
            if (sqlText.includes('auth.rpc_internal_verify_session_and_credentials')) {
              return {
                ...ok,
                rows: [{ result: { valid: true, user_id: 'u-1', session_id: 's-1', role: 'GURU', linked_entity_id: 'G-1', display_name: 'Guru', must_change_password: false, credential_state: 'ACTIVE', is_teacher: true, is_proctor: false, assigned_mapel: ['MTK'], account_env: 'OFFICIAL', auth_version: 1, session_version: 1, last_reauth_at: null, device_id: 'd', client_type: 'WEB_BROWSER' } }],
                rowCount: 1,
              } as never;
            }
            if (sqlText.includes('public.rpc_get_exam_continuity_status') || sqlText.includes('public.rpc_lock_exam_maintenance')) {
              if (mode === 'DB_ERROR') throw new Error('SIMULATED_CONTINUITY_FAILURE');
              return { ...ok, rows: [{ status: {
                continuity_state: mode,
                disruptive_ops_blocked: mode !== 'INACTIVE',
                active_in_progress_attempts: mode === 'ACTIVE' ? 1 : 0,
                open_official_sessions: 0,
                recent_active_heartbeats: 0,
                server_now: '2026-11-29T10:00:00.000Z',
              } }], rowCount: 1 } as never;
            }
            if (sqlText.includes('rpc_claim_operational_action_idempotency')) {
              return { ...ok, rows: [{ res: { claimed: true, replay: false, conflict: false } }], rowCount: 1 } as never;
            }
            if (sqlText.includes('rpc_record_operational_action_audit')) {
              audits.push([...(values ?? [])]);
              return ok as never;
            }
            return { ...ok, rows: [{ res: {} }], rowCount: 1 } as never;
          },
          release() {},
          on() {},
          off() {},
          removeListener() {},
        } as unknown as AuthPoolClient;
      },
    } as unknown as AuthDbPool;
  }
  const authCtx = {
    session: { userId: 'u-1', sessionId: 's-1', role: 'GURU', linkedEntityId: 'G-1', displayName: 'Guru', mustChangePassword: false, credentialState: 'ACTIVE', isTeacher: true, isProctor: false, assignedMapel: ['MTK'], accountEnv: 'OFFICIAL', authVersion: 1, sessionVersion: 1, lastReauthAt: null, deviceId: 'd', clientType: 'WEB_BROWSER' },
    claimContext: { userId: 'u-1', sessionId: 's-1', authVersion: 1, sessionVersion: 1, accountEnv: 'OFFICIAL' },
  } as unknown as AuthenticatedContext;
  const guard = (blocked: boolean): PreparedAcxGuard => ({
    actionName: 'UNIT_NON_DISRUPTIVE_OPERATION',
    executionClass: 'MANUAL_STAFF_OPERATION',
    requiresConfirmationForStaff: true,
    requiresReauth: false,
    blockedDuringActiveExam: blocked,
    affectedCount: 1,
    confirmedExplicitly: true,
    reauthVerified: false,
    idempotencyKeyHash: 'h'.repeat(64),
    requestFingerprintHash: 'f'.repeat(64),
  });
  const run = (mode: 'ACTIVE' | 'INACTIVE' | 'DB_ERROR', blocked: boolean, audits: unknown[][]) =>
    executeStaffAcxInTransaction({
      pool: fakePool(mode, audits),
      authCtx,
      guard: guard(blocked),
      targetResource: '/unit',
      requiredRoles: ['GURU'],
      executeMutation: async () => ({ result: { ok: true }, auditSummary: { ok: true } }),
    });

  it('records the verified state for non-disruptive operations and UNKNOWN when it cannot be determined', async () => {
    for (const [mode, expected] of [
      ['ACTIVE', 'ACTIVE'],
      ['INACTIVE', 'INACTIVE'],
      ['DB_ERROR', 'UNKNOWN'],
    ] as const) {
      const audits: unknown[][] = [];
      await expect(run(mode, false, audits)).resolves.toMatchObject({ idempotentReplay: false });
      expect(audits).toHaveLength(1);
      expect(audits[0]![6], mode).toBe(expected);
    }
  });

  it('never runs a disruptive operation on ACTIVE or UNKNOWN continuity (fail closed, nothing audited as committed)', async () => {
    for (const mode of ['ACTIVE', 'DB_ERROR'] as const) {
      const audits: unknown[][] = [];
      await expect(run(mode, true, audits)).rejects.toMatchObject({ code: 'EXAM_CONTINUITY_BLOCKED' });
      expect(audits).toHaveLength(0);
    }
    const audits: unknown[][] = [];
    await run('INACTIVE', true, audits);
    expect(audits[0]![6]).toBe('INACTIVE');
  });
});

describe('SL5 section 8 — bounded image header inspection (no decoding, no transcoding)', () => {
  const png = (w: number, h: number, extra: number[] = []) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    Buffer.from([8, 6, 0, 0, 0]).copy(b, 24);
    return new Uint8Array(Buffer.concat([b, Buffer.from(extra)]));
  };
  const textChunk = (() => {
    const data = Buffer.from('Comment\0GPS 7.7,110.3', 'latin1');
    const c = Buffer.alloc(12 + data.length);
    c.writeUInt32BE(data.length, 0);
    c.write('tEXt', 4, 'latin1');
    data.copy(c, 8);
    return [...c];
  })();
  const jpeg = (w: number, h: number, exif = true) => {
    const parts: number[] = [0xff, 0xd8];
    if (exif) {
      const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(8)]);
      parts.push(0xff, 0xe1, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff, ...payload);
    }
    parts.push(0xff, 0xc0, 0x00, 0x11, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x03, ...Array(9).fill(0));
    parts.push(0xff, 0xd9);
    return new Uint8Array(parts);
  };
  const webpVp8x = (w: number, h: number) => {
    const b = Buffer.alloc(30);
    b.write('RIFF', 0, 'latin1');
    b.writeUInt32LE(22, 4);
    b.write('WEBP', 8, 'latin1');
    b.write('VP8X', 12, 'latin1');
    b.writeUInt32LE(10, 16);
    b.writeUIntLE(w - 1, 24, 3);
    b.writeUIntLE(h - 1, 27, 3);
    return new Uint8Array(b);
  };

  it('reads PNG / JPEG / WebP dimensions and reports privacy metadata without rewriting bytes', () => {
    expect(inspectImageHeader(png(1, 1), 'image/png')).toMatchObject({ width: 1, height: 1, metadata: { exif: false, textChunks: false } });
    expect(inspectImageHeader(png(640, 480, textChunk), 'image/png')).toMatchObject({ width: 640, height: 480, metadata: { textChunks: true } });
    expect(inspectImageHeader(jpeg(1200, 800), 'image/jpeg')).toMatchObject({ width: 1200, height: 800, metadata: { exif: true } });
    expect(inspectImageHeader(webpVp8x(300, 200), 'image/webp')).toMatchObject({ width: 300, height: 200 });
    const ok = validateExamMediaContent({ bytes: jpeg(1200, 800), declaredMime: 'image/jpeg' });
    expect(ok).toMatchObject({ ok: true, width: 1200, height: 800, metadataDetected: { exif: true } });
  });

  it('rejects unreadable headers and decompression-bomb dimensions before any storage or database work', () => {
    expect(validateExamMediaContent({ bytes: png(MAX_EXAM_MEDIA_DIMENSION_PX + 1, 10) })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_EXCEEDED' });
    expect(validateExamMediaContent({ bytes: png(5000, 5000) })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_EXCEEDED' });
    expect(5000 * 5000).toBeGreaterThan(MAX_EXAM_MEDIA_PIXELS);
    expect(validateExamMediaContent({ bytes: png(4096, 4096) })).toMatchObject({ ok: true });
    expect(validateExamMediaContent({ bytes: png(0, 10) })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_UNREADABLE' });
    const noIhdr = png(10, 10);
    noIhdr[12] = 0x78;
    expect(validateExamMediaContent({ bytes: noIhdr })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_UNREADABLE' });
    const noSof = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00]);
    expect(validateExamMediaContent({ bytes: noSof })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_UNREADABLE' });
    expect(validateExamMediaContent({ bytes: webpVp8x(9000, 10) })).toMatchObject({ ok: false, code: 'IMAGE_DIMENSIONS_EXCEEDED' });
  });
});

describe('SL5 corrections — packed contracts match the implemented constants and configuration defaults', () => {
  it('SL5 delivery contract v2 (notices, scoring, audit) and the F33 configuration contract stay consistent', () => {
    const c5 = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8'));
    expect(c5.version).toBe(2);
    expect(c5.notices.title).toBe(SL5_LCR_CLIENT_CONTRACT.studentNoticeTitle);
    expect(c5.notices.bodyTemplate).toBe(SL5_LCR_CLIENT_CONTRACT.studentNoticeTemplateId);
    expect(c5.notices.resolvePath).toBe(SL5_LCR_CLIENT_CONTRACT.resolvePath);
    expect(c5.notices.resolutions).toEqual(SL5_LCR_CLIENT_CONTRACT.noticeResolutions);
    expect(c5.notices.studentPayloadForbiddenFields).toEqual(SL5_LCR_CLIENT_CONTRACT.studentPayloadForbiddenFields);
    expect(c5.notices.sl6ToastRequirements.automaticTimeout).toBe(false);
    expect(c5.lcr.revisionKindDisclosedToStudents).toBe(false);
    expect(c5.scoring.previewPath).toBe(SL5_SCORING_CLIENT_CONTRACT.reassessmentPreviewPath);
    expect(c5.scoring.bonusCommitPath).toBe(SL5_SCORING_CLIENT_CONTRACT.bonusCommitPath);
    expect(c5.scoring.executeRequires).toEqual(SL5_SCORING_CLIENT_CONTRACT.executeRequires);
    expect(c5.scoring.sl6Labels).toEqual(SL5_SCORING_CLIENT_CONTRACT.sl6Labels);
    expect(c5.scoring.maxItemsPerBatch).toBe(SL5_SCORING_CLIENT_CONTRACT.maxItemsPerBatch);
    expect(c5.media.imageHeaderLimits).toMatchObject({ maxDimensionPx: MAX_EXAM_MEDIA_DIMENSION_PX, maxDecodedPixels: MAX_EXAM_MEDIA_PIXELS });
    expect(c5.audit.defaultInactiveAssumed).toBe(false);

    const c33 = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
    expect(c33).toMatchObject({ installationStage: 'SL9', installationPerformedInSl5: false, capacityValuesGuessed: false });
    expect(c33.nginx).toMatchObject({ installed: false, artifactPackagedInStagingSource: true, internalMediaLocation: c5.media.xAccelInternalPrefixDefault });
    expect(c33.limits).toMatchObject({ maxImageBytes: c5.media.maxImageBytes, uploadBodyLimitBytes: c5.media.uploadBodyLimitBytes, maxImageDimensionPx: MAX_EXAM_MEDIA_DIMENSION_PX, maxDecodedPixels: MAX_EXAM_MEDIA_PIXELS });
    const env = validateEnv({
      NODE_ENV: 'test',
      MAS_DB_HOST: '127.0.0.1',
      MAS_DB_PORT: '55432',
      MAS_DB_NAME: 'mas_v4_sl2_test',
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: 'Unit-Test-Runtime-Password-9f3a',
      MAS_MEDIA_ROOT: path.resolve(os.tmpdir(), 'mas-media-f33-contract'),
    });
    expect(env.media?.xAccelPrefix).toBe(c33.environmentVariables.MAS_MEDIA_XACCEL_PREFIX.default);
    expect(env.media?.minFreeBytes).toBe(c33.environmentVariables.MAS_MEDIA_MIN_FREE_MB.default * 1024 * 1024);
    expect(env.media?.maxConcurrentUploads).toBe(c33.environmentVariables.MAS_MEDIA_MAX_CONCURRENT_UPLOADS.default);
    expect(env.media?.reconcileGraceMs).toBe(c33.environmentVariables.MAS_MEDIA_RECONCILE_GRACE_SECONDS.default * 1000);
    expect(env.realtime?.maxStreams).toBe(c33.environmentVariables.MAS_REALTIME_MAX_STREAMS.default);
    const nginxTxt = fs.readFileSync(path.join(repoRoot, c33.nginx.referenceArtifact), 'utf8');
    for (const d of c33.nginx.requiredDirectives as string[]) expect(nginxTxt, d).toContain(d);
  });
});

describe('SL5 F34 — the staged archive carries every repository file the packed suites read', () => {
  interface DependencyRef {
    rel: string;
    sources: string[];
  }
  interface StagePacker {
    collectAllowlistedFiles: (root: string) => string[];
    collectTestDependencyReferences: (root: string) => DependencyRef[];
    assertTestDependencyClosure: (root: string, files: string[], refs?: DependencyRef[]) => DependencyRef[];
  }

  it('closes the test-dependency set over the Stage 05 allowlist and fails closed on the pre-F34 omission', async () => {
    const packerUrl = pathToFileURL(path.join(repoRoot, 'scripts/ops/school-local/sl2e-05-pack-and-sync-source.mjs')).href;
    const packer = (await import(packerUrl)) as StagePacker;
    const files = packer.collectAllowlistedFiles(repoRoot);
    const refs = packer.assertTestDependencyClosure(repoRoot, files);
    const NGINX = 'apps/server/deploy/nginx/mas-v4-sl5-media-and-realtime.conf.example';
    const c33 = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
    expect(c33.nginx.referenceArtifact).toBe(NGINX);
    expect(files).toContain(NGINX);
    expect(refs.find((r) => r.rel === NGINX)?.sources).toContain('apps/server/contracts/sl5-f33-media-storage-proxy-configuration-contract.json');
    // The scanner is not vacuous: literal file and directory reads of the suites are detected.
    const rels = refs.map((r) => r.rel);
    for (const dep of [
      'apps/server/package.json',
      'apps/server/test/sql/sl2-standalone-security-and-integrity-rehearsal.sql',
      'apps/server/db/standalone-migrations',
      'apps/server/db/standalone-migrations/0009_sl5_media_storage_and_realtime_contracts.sql',
      'migrations',
      // relative imports (NodeNext `.js` specifiers resolve to the `.ts` source) and the packer read by this very test
      'apps/server/src/gateway/routes.ts',
      'scripts/ops/school-local/sl2e-05-pack-and-sync-source.mjs',
    ]) {
      expect(rels, dep).toContain(dep);
    }
    // Manifest-driven reads (every approved migration step) are packed byte paths too.
    for (const step of APPROVED_MIGRATION_MANIFEST) expect(files, step.relativePath).toContain(step.relativePath);
    // The exact pre-F34 payload (reference artifact excluded) is rejected before any archive could be written.
    expect(() => packer.assertTestDependencyClosure(repoRoot, files.filter((f) => f !== NGINX), refs)).toThrow(
      /F34 test-dependency closure violation: apps\/server\/deploy\/nginx\/mas-v4-sl5-media-and-realtime\.conf\.example/
    );
    // Workstation-only local overrides (.env.local etc.) are never part of the payload.
    expect(files.some((f) => /(^|\/)\.env(\.(?!example$)[^/]*)?$/.test(f))).toBe(false);
  });
});

describe('SL5 F35 — REST Bank Soal subject boundary is decided before any trigger (403, never 409)', () => {
  const config = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'Unit-Test-Runtime-Password-9f3a',
    MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
    MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
    MAS_BOOTSTRAP_SECRET: 'DISABLED',
  });
  const ctxFor = (role: 'GURU' | 'ADMIN'): AuthenticatedContext =>
    ({
      session: { userId: `u-${role}`, sessionId: `s-${role}`, role, linkedEntityId: `${role}-1`, displayName: role, mustChangePassword: false, credentialState: 'ACTIVE', isTeacher: role === 'GURU', isProctor: false, assignedMapel: role === 'GURU' ? ['MTK'] : [], accountEnv: 'OFFICIAL', authVersion: 1, sessionVersion: 1, lastReauthAt: null, deviceId: 'd', clientType: 'WEB_BROWSER' },
      claimContext: { userId: `u-${role}`, sessionId: `s-${role}`, authVersion: 1, sessionVersion: 1, accountEnv: 'OFFICIAL' },
    }) as unknown as AuthenticatedContext;

  it('denies a GURU INSERT / package move outside the assigned subject with BANK_SOAL_SUBJECT_FORBIDDEN and no mutation, and leaves row filters and Admin unchanged', async () => {
    const log: string[] = [];
    const precheckParams: unknown[] = [];
    const allow = { value: false };
    const pool = {
      async connect(): Promise<AuthPoolClient> {
        return {
          async query(q: unknown, values?: unknown[]) {
            const sqlText = typeof q === 'string' ? q : String((q as { text?: string }).text ?? '');
            const ok = { rows: [], command: 'OK', rowCount: 0, oid: 0, fields: [] };
            const tag = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DISCARD)\b/i.exec(sqlText);
            if (tag) {
              log.push(tag[1]!.toUpperCase());
              return { ...ok, command: tag[1]!.toUpperCase() } as never;
            }
            if (sqlText.includes('SET LOCAL') || sqlText.includes('set_config(') || sqlText.includes('RESET ROLE')) return { ...ok, command: 'SET' } as never;
            if (sqlText.includes('auth.rpc_internal_verify_session_and_credentials')) {
              const uid = String((JSON.parse(String(values?.[0] ?? '{}')) as { user_id?: string }).user_id ?? '');
              const role = uid === 'u-ADMIN' ? 'ADMIN' : 'GURU';
              return {
                ...ok,
                rows: [{ result: { valid: true, user_id: uid, session_id: `s-${role}`, role, linked_entity_id: `${role}-1`, display_name: role, must_change_password: false, credential_state: 'ACTIVE', is_teacher: role === 'GURU', is_proctor: false, assigned_mapel: role === 'GURU' ? ['MTK'] : [], account_env: 'OFFICIAL', auth_version: 1, session_version: 1, last_reauth_at: null, device_id: 'd', client_type: 'WEB_BROWSER' } }],
                rowCount: 1,
              } as never;
            }
            if (sqlText.includes('rpc_claim_operational_action_idempotency')) return { ...ok, rows: [{ res: { claimed: true, replay: false, conflict: false } }], rowCount: 1 } as never;
            if (sqlText.includes('rpc_get_exam_continuity_status')) return { ...ok, rows: [{ status: { continuity_state: 'ACTIVE' } }], rowCount: 1 } as never;
            if (sqlText.includes('can_manage_exam_content_for_package')) {
              log.push('PRECHECK');
              precheckParams.push(JSON.parse(String(values?.[0] ?? 'null')));
              return { ...ok, rows: [{ result: { ok: allow.value } }], rowCount: 1 } as never;
            }
            if (/^\s*(INSERT|UPDATE) /i.test(sqlText)) {
              log.push(sqlText.trim().split(/\s+/)[0]!.toUpperCase());
              return { ...ok, rows: [{ id: 'q-1' }], rowCount: 1 } as never;
            }
            if (sqlText.includes('rpc_record_operational_action_audit')) log.push('AUDIT');
            return { ...ok, rows: [{ res: {} }], rowCount: 1 } as never;
          },
          release() {},
          on() {},
          off() {},
          removeListener() {},
        } as unknown as AuthPoolClient;
      },
    } as unknown as AuthDbPool;
    const base = createAuthService({ config, pool });
    const authService: AuthService = {
      ...base,
      async authenticateBearer(token: string) {
        return ctxFor(token === 'tok-admin' ? 'ADMIN' : 'GURU');
      },
      async verifyReauthOrFreshWindow() {
        return true;
      },
    };
    const app = buildApp({ config, pool, authService, logger: false });
    const pkgId = crypto.randomUUID();
    const row = { package_id: pkgId, paket_id: 'PKT-FIS', id_soal: 'S-1', urutan: 1, jenis_soal: 'PG', pertanyaan_html: '<p>x</p>', opsi_a: '1', opsi_b: '2', kunci_jawaban: 'A', poin: 1, status: 'AKTIF' };
    const hdr = (token: string, idem: string) => ({ authorization: `Bearer ${token}`, 'x-action-confirmed': 'true', 'idempotency-key': idem });
    try {
      // 1. Teacher outside the assigned subject: deterministic 403, authorization evaluated BEFORE the INSERT.
      log.length = 0;
      const denied = await app.inject({ method: 'POST', url: '/api/database/records/questions', headers: hdr('tok-guru', 'k1'), payload: [row] });
      expect(denied.statusCode, denied.body).toBe(SL5_BANK_SOAL_REST_CONTRACT.subjectDenialHttpStatus);
      expect(denied.json()).toMatchObject({ code: 'BANK_SOAL_SUBJECT_FORBIDDEN', requiredCapability: 'ASSIGNED_SUBJECT' });
      expect(log).toContain('PRECHECK');
      expect(log).not.toContain('INSERT');
      expect(log).not.toContain('AUDIT');
      expect(log).not.toContain('COMMIT');
      expect(log).toContain('ROLLBACK');
      expect(precheckParams.at(-1)).toEqual([{ paket_id: 'PKT-FIS', package_id: pkgId }]);
      // 2. Authorized teacher: the same predicate passes first, then the INSERT runs and commits.
      allow.value = true;
      log.length = 0;
      const created = await app.inject({ method: 'POST', url: '/api/database/records/questions', headers: hdr('tok-guru', 'k2'), payload: [row] });
      expect(created.statusCode, created.body).toBe(201);
      expect(log.indexOf('PRECHECK')).toBeGreaterThanOrEqual(0);
      expect(log.indexOf('PRECHECK')).toBeLessThan(log.indexOf('INSERT'));
      expect(log).toContain('COMMIT');
      // 3. A content-only PATCH keeps the documented RLS row-filter contract (no package move => no pre-check).
      log.length = 0;
      const patched = await app.inject({ method: 'PATCH', url: '/api/database/records/questions?paket_id=eq.PKT-FIS&id_soal=eq.S-1', headers: hdr('tok-guru', 'k3'), payload: { pertanyaan_html: '<p>y</p>' } });
      expect(patched.statusCode, patched.body).toBe(200);
      expect(log).not.toContain('PRECHECK');
      expect(log).toContain('UPDATE');
      // 4. Moving a question to a package outside the assigned subject is denied before the UPDATE.
      allow.value = false;
      log.length = 0;
      const moved = await app.inject({ method: 'PATCH', url: '/api/database/records/questions?paket_id=eq.PKT-MTK&id_soal=eq.S-1', headers: hdr('tok-guru', 'k4'), payload: { paket_id: 'PKT-FIS' } });
      expect(moved.statusCode, moved.body).toBe(403);
      expect(moved.json().code).toBe('BANK_SOAL_SUBJECT_FORBIDDEN');
      expect(log).not.toContain('UPDATE');
      expect(precheckParams.at(-1)).toEqual([{ paket_id: 'PKT-FIS', package_id: null }]);
      // 5. Admin behaviour is unchanged (admin RLS policies decide; no teacher pre-check).
      log.length = 0;
      const admin = await app.inject({ method: 'POST', url: '/api/database/records/questions', headers: hdr('tok-admin', 'k5'), payload: [row] });
      expect(admin.statusCode, admin.body).toBe(201);
      expect(log).not.toContain('PRECHECK');
    } finally {
      await app.close();
    }
  });
});
