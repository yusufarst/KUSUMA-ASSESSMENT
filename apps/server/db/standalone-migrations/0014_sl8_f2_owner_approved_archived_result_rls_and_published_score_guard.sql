-- Migration SL8 F2 (step 34 / 0014, forward-only append-only)
-- Steps 1..33 (including 0013, accepted on the actual host in Stage 06 run 20261201T093358Z-2d1033, ledger 33) are never edited.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* objects).
-- Executed as mas_migrator (STANDALONE_POST_HARDENING). No row is read for change, deleted or rewritten: no result, score, answer,
-- grading evidence or score version is modified by this step.
--
-- OWNER DECISIONS (approved 2026-12-01, recorded in SL7-OWNER-DECISIONS.json as SL8-D1..SL8-D6):
--   D1 (OBL-01): an assigned proctor must not see ARCHIVED exam results. Actual-host runtime finding (rehearsal run
--      20261201T144007Z-9797ad, rehearsal-generated result, gateway REST read): assigned proctor unarchived=1 archived=1;
--      unassigned proctor unarchived=0 archived=0. Effective definition corrected: exam_results_select_policy as last defined in
--      step 14 (20261125040150_phase4-exam-periods-grade-metadata-and-readiness.sql); no later step (15..33) redefines it.
--      The policy below is that definition BYTE FOR BYTE except ONE added line in the proctor branch: exam_results.archived_at IS NULL
--      (the condition the teacher and student branches already carry). Admin, teacher, student branches, the room/physical-room/
--      session assignment helpers (is_proctor, is_proctor_for_room, is_proctor_for_practice) and the PRACTICE branch are unchanged.
--      Access is only narrowed, never broadened.
--   D2: published grades are excluded from reassessment and bonus execution. The planning engine (_sl5_scoring_compute) already
--      classifies them EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED; the only remaining path was a run left PARTIAL by its batch bound and
--      resumed AFTER the session or package was published. _sl5_scoring_apply_batch (step 30 / 0010, not redefined since) is restated
--      BYTE FOR BYTE except TWO added predicates: such a result is skipped (STALE_SKIPPED, counted, never mutated, versions untouched).
--   D3..D6 are already enforced by the accepted ledger and need no SQL change (documented in docs/school-local/30-*):
--      D3 ambiguous option-meaning changes are never reinterpreted (AMBIGUOUS_OPTION_SEMANTICS_CHANGED, not executable; the bonus
--         workflow is the remedy; no bonus decision is ever created by a question edit);
--      D4 FULL_ITEM_CREDIT_ALL_ASSIGNED: the original item weight from the per-attempt grading evidence (assigned items only, incl.
--         unanswered), GREATEST(earned, weight) per item (no double credit), stable denominator, nilai <= 100, idempotent decisions;
--      D5 the live question correction cannot change poin / jenis_soal (LCR_FIELD_NOT_REVISABLE); scoring uses the evidence weights;
--      D6 reassessment is package-wide; per-question selection exists only for bonus decisions.

-- 1. D1 - exam_results SELECT policy: archived results are hidden from the proctor branch
-- ============================================================================
DROP POLICY IF EXISTS exam_results_select_policy ON public.exam_results;
CREATE POLICY exam_results_select_policy ON public.exam_results
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            exam_results.archived_at IS NULL
            AND (SELECT public.is_teacher_for_package(exam_results.paket_id))
        )
        OR (
            exam_results.archived_at IS NULL
            AND (SELECT public.is_proctor())
            AND (
                (mode = 'OFFICIAL' AND public.is_proctor_for_room(exam_results.sesi_id, exam_results.ruang_id))
                OR (mode = 'PRACTICE' AND public.is_proctor_for_practice(exam_results.kelas, exam_results.paket_id))
            )
        )
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
            AND archived_at IS NULL
            AND (
                mode = 'PRACTICE'
                OR EXISTS (
                    SELECT 1
                    FROM public.exam_sessions es
                    WHERE es.sesi_id = exam_results.sesi_id
                      AND es.show_score_after_submit = TRUE
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.question_packages qp
                    WHERE qp.paket_id = exam_results.paket_id
                      AND qp.show_score_after_submit = TRUE
                )
            )
        )
    );

-- 2. D2 - resumed reassessment / bonus batches never mutate a score that became published
-- ============================================================================
CREATE OR REPLACE FUNCTION public._sl5_scoring_apply_batch(p_run_id UUID, p_max INT)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_run     public.score_reassessment_runs%ROWTYPE;
    v_it      public.score_reassessment_run_items%ROWTYPE;
    v_er      public.exam_results%ROWTYPE;
    v_ver_no  INT;
    v_max     INT := LEAST(GREATEST(COALESCE(p_max, 200), 1), 500);
    v_done    INT := 0;
BEGIN
    SELECT * INTO v_run FROM public.score_reassessment_runs WHERE id = p_run_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Run penilaian ulang tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    FOR v_it IN
        SELECT * FROM public.score_reassessment_run_items
        WHERE run_id = p_run_id AND status = 'PENDING'
        ORDER BY item_seq
        LIMIT v_max
    LOOP
        -- Lock order (deadlock-safe): the attempt (FOR KEY SHARE, as the version FK needs) before its result row,
        -- matching flows that lock the attempt first (e.g. reset/stop) instead of the reverse.
        PERFORM 1 FROM public.exam_attempts ea WHERE ea.id = v_it.attempt_id FOR KEY SHARE;
        SELECT * INTO v_er FROM public.exam_results WHERE id = v_it.result_id FOR UPDATE;
        IF NOT FOUND
           OR v_er.archived_at IS NOT NULL
           OR ROW(v_er.jumlah_benar, v_er.jumlah_salah, v_er.tidak_dijawab, v_er.nilai)
              IS DISTINCT FROM ROW(v_it.prev_benar, v_it.prev_salah, v_it.prev_kosong, v_it.prev_nilai)
           OR EXISTS (SELECT 1 FROM public.question_packages qp WHERE qp.paket_id = v_er.paket_id AND COALESCE(qp.show_score_after_submit, FALSE))
           OR EXISTS (SELECT 1 FROM public.exam_sessions es WHERE es.sesi_id = v_er.sesi_id AND COALESCE(es.show_score_after_submit, FALSE))
        THEN
            UPDATE public.score_reassessment_run_items SET status = 'STALE_SKIPPED'
            WHERE run_id = p_run_id AND result_id = v_it.result_id;
            CONTINUE;
        END IF;

        SELECT max(v.version_no) INTO v_ver_no FROM public.exam_result_score_versions v WHERE v.result_id = v_er.id;
        IF v_ver_no IS NULL THEN
            UPDATE public.score_reassessment_run_items SET status = 'STALE_SKIPPED'
            WHERE run_id = p_run_id AND result_id = v_it.result_id;
            CONTINUE;
        END IF;

        INSERT INTO public.exam_result_score_versions (
            result_id, attempt_id, paket_id, version_no, source, jumlah_benar, jumlah_salah, tidak_dijawab, nilai,
            earned_points, total_points, bonus_question_ids, run_id, actor_user_id, actor_role, reason
        )
        VALUES (
            v_er.id, v_er.attempt_id, v_er.paket_id, v_ver_no + 1, 'REASSESSMENT', v_it.new_benar, v_it.new_salah,
            v_it.new_kosong, v_it.new_nilai, v_it.new_earned, v_it.new_total, v_it.new_bonus_question_ids, p_run_id,
            v_run.actor_user_id, v_run.actor_role, v_run.reason
        );

        UPDATE public.exam_results
        SET jumlah_benar = v_it.new_benar,
            jumlah_salah = v_it.new_salah,
            tidak_dijawab = v_it.new_kosong,
            nilai = v_it.new_nilai
        WHERE id = v_er.id;

        UPDATE public.score_reassessment_run_items SET status = 'APPLIED', applied_at = now()
        WHERE run_id = p_run_id AND result_id = v_it.result_id;
        v_done := v_done + 1;
    END LOOP;

    UPDATE public.score_reassessment_runs r
    SET applied_items = (SELECT count(*) FROM public.score_reassessment_run_items i WHERE i.run_id = r.id AND i.status = 'APPLIED'),
        stale_items = (SELECT count(*) FROM public.score_reassessment_run_items i WHERE i.run_id = r.id AND i.status = 'STALE_SKIPPED'),
        pending_items = (SELECT count(*) FROM public.score_reassessment_run_items i WHERE i.run_id = r.id AND i.status = 'PENDING'),
        status = CASE
            WHEN EXISTS (SELECT 1 FROM public.score_reassessment_run_items i WHERE i.run_id = r.id AND i.status = 'PENDING')
                THEN 'PARTIAL'
            ELSE 'COMPLETED'
        END,
        updated_at = now()
    WHERE r.id = p_run_id;
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_apply_batch(UUID, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
