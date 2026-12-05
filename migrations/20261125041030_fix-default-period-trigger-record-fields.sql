-- Migration 14: Harden cross-table `trg_fn_default_operational_period()` against PL/pgSQL record field resolution
-- across tables that omit optional columns (e.g., `proctor_session_assignments` has no `paket_id`,
-- `exam_attempts`/`exam_results`/`violation_logs` share triggers cleanly via `to_jsonb(NEW)`).
-- Non-destructive CREATE OR REPLACE FUNCTION preserving REVOKE ALL privileges.

CREATE OR REPLACE FUNCTION public.trg_fn_default_operational_period()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_new_json    JSONB := to_jsonb(NEW);
    v_period      TEXT := NULLIF(btrim(COALESCE(v_new_json ->> 'period_id', '')), '');
    v_sesi_id     TEXT := NULLIF(btrim(COALESCE(v_new_json ->> 'sesi_id', '')), '');
    v_paket_id    TEXT := NULLIF(btrim(COALESCE(v_new_json ->> 'paket_id', '')), '');
    v_archived_at TEXT := NULLIF(btrim(COALESCE(v_new_json ->> 'archived_at', '')), '');
    v_cur_ep      public.exam_periods%ROWTYPE;
BEGIN
    IF v_period IS NULL THEN
        IF TG_TABLE_NAME IN ('exam_participants', 'proctor_session_assignments', 'exam_attempts', 'exam_results', 'violation_logs')
           AND v_sesi_id IS NOT NULL
        THEN
            SELECT es.period_id INTO v_period
            FROM public.exam_sessions es
            WHERE es.sesi_id = v_sesi_id
            LIMIT 1;
        END IF;

        IF v_period IS NULL
           AND TG_TABLE_NAME IN ('exam_attempts', 'exam_results', 'violation_logs')
           AND v_paket_id IS NOT NULL
        THEN
            SELECT qp.period_id INTO v_period
            FROM public.question_packages qp
            WHERE qp.paket_id = v_paket_id
            LIMIT 1;
        END IF;

        IF v_period IS NULL THEN
            IF v_archived_at IS NOT NULL THEN
                v_period := 'LEGACY-2026-ARSIP';
            ELSE
                v_period := public.current_exam_period_id();
            END IF;
        END IF;

        NEW.period_id := v_period;
    END IF;

    IF TG_TABLE_NAME = 'question_packages' AND v_period IS NOT NULL THEN
        SELECT * INTO v_cur_ep
        FROM public.exam_periods ep
        WHERE ep.period_id = v_period
        LIMIT 1;
        IF FOUND THEN
            NEW.academic_year := COALESCE(NULLIF(btrim(COALESCE(NEW.academic_year, '')), ''), v_cur_ep.academic_year);
            NEW.semester := COALESCE(NEW.semester, v_cur_ep.semester);
            NEW.exam_type := COALESCE(NULLIF(btrim(COALESCE(NEW.exam_type, '')), ''), v_cur_ep.exam_type);
        END IF;
    ELSIF TG_TABLE_NAME = 'rooms' THEN
        NEW.kode_ruang := COALESCE(NULLIF(btrim(COALESCE(NEW.kode_ruang, '')), ''), NEW.ruang_id);
    ELSIF TG_TABLE_NAME = 'exam_sessions' THEN
        NEW.kode_sesi := COALESCE(NULLIF(btrim(COALESCE(NEW.kode_sesi, '')), ''), NEW.sesi_id);
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_default_operational_period() FROM PUBLIC, anon, authenticated;
