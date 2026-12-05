-- Migration SL5 corrections (step 30 / 0010, forward-only append-only)
-- Preserves all 29 earlier steps byte-for-byte, including 0009_sl5_media_storage_and_realtime_contracts.sql.
-- Basis for append-only: application of the step-29 archive (cd3797a8...) to the persistent staging databases has
-- not been explicitly confirmed absent, so 0009 is treated as possibly applied and is NEVER edited. Every superseded
-- 0009 behaviour is replaced here with CREATE OR REPLACE / DROP+CREATE POLICY (grants preserved). The runner's
-- ledger verification fails closed on any unexpected starting ledger (prefix mismatch, unknown step, wrong digest).
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* functions).
-- Executed as mas_migrator (STANDALONE_POST_HARDENING).
--
-- Scope (owner-approved F30-F33 consolidated corrections):
--   F30  Every committed material live revision (text, image, table, formula, diagram, options, answer key alone or
--        combined) creates exactly one NEUTRAL notice per affected IN_PROGRESS attempt, using that student's displayed
--        number. Student-facing payloads never carry change_kind / changed_parts / answer_key_changed / reason / hashes.
--        No LCR revision changes the student-visible questions.updated_at (uniform, kind-independent).
--   F30b Durable notice resolution: ACKNOWLEDGED ("Baik, saya mengerti") and DISMISSED (X) are distinct, mutually
--        exclusive, idempotent by notice identity, persistent across refresh/reconnect and accept offline-queued replay.
--   F31  Auditable reassessment of finalized attempts and versioned bonus credit, computed by ONE shared item scorer
--        (_sl5_score_item) that is also used by the authoritative finalization (_grade_and_finalize_attempt,
--        re-stated from 20261125171500 with only the item loop delegated, evidence capture and a scoring lock added).
--   F32  Subject-scoped Bank Soal mutation policies (questions / question_packages): ADMIN all subjects, GURU only
--        officially assigned subjects across packages; ownership or '*' alone never grant mutation rights.
--   F33  Content safety guard for stored question content and reference-aware deletion guard.

-- ============================================================================
-- 1. Stored-content safety (section 7): bounded sizes, no active content / event handlers / dangerous URL schemes
-- ============================================================================
-- Applied ONLY to fields that are inserted or actually changed, so untouched historical content is never rewritten
-- or blocked. Legitimate rich text, tables, MathML, data:image/(png|jpeg|gif|webp) and media-key images remain valid.
CREATE OR REPLACE FUNCTION public._sl5_content_safety_violation(p_text TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p_text IS NULL OR p_text = '' THEN NULL
        WHEN p_text ~* '<\s*/?\s*(script|iframe|frame|frameset|object|embed|applet|link|meta|base|form|style|svg)([\s/>]|$)'
            THEN 'ACTIVE_CONTENT_TAG'
        -- Attribute position only: after whitespace, after a CLOSING quote ("x"onclick=), or right after the tag name
        -- (<img/onerror=). A quote that opens a value (alt="one=1") or a slash inside a URL (/online=) is not a match.
        WHEN p_text ~* '(<[^>]*(\s|[^=\s]["''])on[a-z]+\s*=)|(<[a-z0-9:-]+/+on[a-z]+\s*=)'
            THEN 'EVENT_HANDLER_ATTRIBUTE'
        WHEN p_text ~* '<[^>]*\s(srcdoc|formaction|xlink:href)\s*='
            THEN 'DANGEROUS_ATTRIBUTE'
        -- Scheme split by whitespace/control characters (browsers strip TAB/LF/CR inside URL schemes) is still caught.
        WHEN p_text ~* '<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["'']?\s*(j\s*a\s*v\s*a|v\s*b|l\s*i\s*v\s*e)\s*s\s*c\s*r\s*i\s*p\s*t\s*:'
            THEN 'DANGEROUS_URL_SCHEME'
        -- Character references anywhere inside a URL-bearing attribute value (&#58; &#x09; &colon; &tab; &newline;)
        -- are rejected; ordinary query separators written as &amp; stay valid.
        WHEN p_text ~* '<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["'']?[^"''>]*&(#|colon;|tab;|newline;)'
            THEN 'OBFUSCATED_URL'
        WHEN p_text ~* '<[^>]*\s(href|src|action|data|poster|background|srcset|cite|longdesc)\s*=\s*["'']?\s*data\s*:(?!\s*image/(png|jpe?g|gif|webp)[;,])'
            THEN 'DANGEROUS_DATA_URI'
        WHEN p_text ~* '<[^>]*\sstyle\s*=\s*["''][^"'']*(expression\s*\(|javascript\s*:|behavior\s*:|-moz-binding)'
            THEN 'DANGEROUS_INLINE_STYLE'
        ELSE NULL
    END;
$$;

REVOKE ALL ON FUNCTION public._sl5_content_safety_violation(TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Media reference shape (format/count only; ownership of LCR references is validated by _sl5_lcr_compute_revision).
CREATE OR REPLACE FUNCTION public._sl5_media_keys_shape_violation(p_keys JSONB)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p_keys IS NULL THEN NULL
        WHEN jsonb_typeof(p_keys) <> 'array' THEN 'MEDIA_KEYS_NOT_ARRAY'
        WHEN jsonb_array_length(p_keys) > 20 THEN 'MEDIA_KEYS_TOO_MANY'
        WHEN EXISTS (
            SELECT 1
            FROM jsonb_array_elements(p_keys) AS e(v)
            WHERE jsonb_typeof(e.v) <> 'string'
               OR length(e.v #>> '{}') NOT BETWEEN 1 AND 512
               OR (e.v #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$'
               OR position('..' IN (e.v #>> '{}')) > 0
               OR position('//' IN (e.v #>> '{}')) > 0
        ) THEN 'MEDIA_KEY_INVALID'
        ELSE NULL
    END;
$$;

REVOKE ALL ON FUNCTION public._sl5_media_keys_shape_violation(JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- First unsafe CHANGED field of a proposed LCR revision (NULL when safe). Only keys present in p_new are checked.
CREATE OR REPLACE FUNCTION public._sl5_question_unsafe_field(p_q public.questions, p_new JSONB)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_new   JSONB := CASE WHEN jsonb_typeof(p_new) = 'object' THEN p_new ELSE '{}'::jsonb END;
    v_field TEXT;
    v_old   TEXT;
BEGIN
    FOREACH v_field IN ARRAY ARRAY['pertanyaan_html', 'opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e'] LOOP
        CONTINUE WHEN NOT (v_new ? v_field) OR jsonb_typeof(v_new -> v_field) <> 'string';
        v_old := CASE v_field
            WHEN 'pertanyaan_html' THEN p_q.pertanyaan_html
            WHEN 'opsi_a' THEN p_q.opsi_a
            WHEN 'opsi_b' THEN p_q.opsi_b
            WHEN 'opsi_c' THEN p_q.opsi_c
            WHEN 'opsi_d' THEN p_q.opsi_d
            ELSE p_q.opsi_e
        END;
        CONTINUE WHEN (v_new ->> v_field) IS NOT DISTINCT FROM v_old;
        IF public._sl5_content_safety_violation(v_new ->> v_field) IS NOT NULL THEN
            RETURN v_field;
        END IF;
    END LOOP;
    IF (v_new ? 'media_keys') AND (v_new -> 'media_keys') IS DISTINCT FROM p_q.media_keys
       AND public._sl5_media_keys_shape_violation(v_new -> 'media_keys') IS NOT NULL THEN
        RETURN 'media_keys';
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_question_unsafe_field(public.questions, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.trg_fn_sl5_question_content_safety()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_viol TEXT;
BEGIN
    -- OLD is NULL for INSERT (PostgreSQL >= 11): every non-NULL field of a new row is checked.
    IF NEW.pertanyaan_html IS DISTINCT FROM OLD.pertanyaan_html THEN
        IF length(COALESCE(NEW.pertanyaan_html, '')) > 200000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (pertanyaan_html).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.pertanyaan_html);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (pertanyaan_html: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.opsi_a IS DISTINCT FROM OLD.opsi_a THEN
        IF length(COALESCE(NEW.opsi_a, '')) > 50000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (opsi_a).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.opsi_a);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (opsi_a: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.opsi_b IS DISTINCT FROM OLD.opsi_b THEN
        IF length(COALESCE(NEW.opsi_b, '')) > 50000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (opsi_b).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.opsi_b);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (opsi_b: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.opsi_c IS DISTINCT FROM OLD.opsi_c THEN
        IF length(COALESCE(NEW.opsi_c, '')) > 50000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (opsi_c).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.opsi_c);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (opsi_c: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.opsi_d IS DISTINCT FROM OLD.opsi_d THEN
        IF length(COALESCE(NEW.opsi_d, '')) > 50000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (opsi_d).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.opsi_d);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (opsi_d: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.opsi_e IS DISTINCT FROM OLD.opsi_e THEN
        IF length(COALESCE(NEW.opsi_e, '')) > 50000 THEN
            RAISE EXCEPTION 'Konten soal melebihi batas ukuran (opsi_e).' USING ERRCODE = '22023';
        END IF;
        v_viol := public._sl5_content_safety_violation(NEW.opsi_e);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Konten soal ditolak demi keamanan (opsi_e: %).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    IF NEW.media_keys IS DISTINCT FROM OLD.media_keys THEN
        v_viol := public._sl5_media_keys_shape_violation(NEW.media_keys);
        IF v_viol IS NOT NULL THEN
            RAISE EXCEPTION 'Referensi media soal tidak valid (%).', v_viol USING ERRCODE = '22023';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_sl5_question_content_safety() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl5_question_content_safety ON public.questions;
CREATE TRIGGER trg_sl5_question_content_safety
    BEFORE INSERT OR UPDATE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_sl5_question_content_safety();

-- ============================================================================
-- 2. F32 — subject-scoped Bank Soal mutation authorization (REST, imports, package management)
-- ============================================================================
-- Exact assigned-subject predicate for the caller's active teacher record ('' and '*' never match). Used for package
-- INSERT/UPDATE checks where the package row does not exist yet or its subject is being set.
CREATE OR REPLACE FUNCTION public.sl5_is_assigned_teacher_subject(p_mapel TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_mapel      TEXT := btrim(COALESCE(p_mapel, ''));
    v_teacher_id TEXT;
BEGIN
    IF v_uid IS NULL OR v_mapel IN ('', '*') THEN
        RETURN FALSE;
    END IF;
    v_teacher_id := public.current_teacher_id();
    IF v_teacher_id IS NULL THEN
        RETURN FALSE;
    END IF;
    RETURN EXISTS (
        SELECT 1
        FROM public.proctors pr
        WHERE pr.id_pengawas = v_teacher_id
          AND pr.auth_user_id = v_uid
          AND pr.status = 'AKTIF'
          AND pr.credential_state <> 'LOCKED'
          AND pr.is_teacher = TRUE
          AND EXISTS (
              SELECT 1
              FROM unnest(COALESCE(pr.assigned_mapel, '{}'::text[])) AS m(mapel)
              WHERE btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')
                AND upper(btrim(m.mapel)) = upper(v_mapel)
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.sl5_is_assigned_teacher_subject(TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.sl5_is_assigned_teacher_subject(TEXT) TO authenticated;

-- questions: teacher read visibility unchanged (questions_teacher_select_policy); every teacher WRITE path now requires
-- the authoritative subject capability. Admin policies (questions_admin_*_policy) are unchanged.
DROP POLICY IF EXISTS questions_teacher_write_policy ON public.questions;

DROP POLICY IF EXISTS questions_teacher_insert_policy ON public.questions;
CREATE POLICY questions_teacher_insert_policy ON public.questions
    FOR INSERT TO authenticated
    WITH CHECK (
        questions.archived_at IS NULL
        AND questions.archived_previous_status IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(questions.paket_id))
    );

DROP POLICY IF EXISTS questions_teacher_update_policy ON public.questions;
CREATE POLICY questions_teacher_update_policy ON public.questions
    FOR UPDATE TO authenticated
    USING (
        questions.archived_at IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(questions.paket_id))
    )
    WITH CHECK (
        questions.archived_at IS NULL
        AND questions.archived_previous_status IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(questions.paket_id))
    );

DROP POLICY IF EXISTS questions_teacher_delete_policy ON public.questions;
CREATE POLICY questions_teacher_delete_policy ON public.questions
    FOR DELETE TO authenticated
    USING (
        questions.archived_at IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(questions.paket_id))
    );

-- question_packages: teacher read visibility unchanged; create/edit/delete require an exact assigned subject.
DROP POLICY IF EXISTS question_packages_teacher_insert_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_insert_policy ON public.question_packages
    FOR INSERT TO authenticated
    WITH CHECK (
        archived_at IS NULL
        AND archived_previous_status IS NULL
        AND (SELECT public.is_teacher())
        AND (owner_staff_id IS NULL OR owner_staff_id = (SELECT public.current_teacher_id()))
        AND (SELECT public.sl5_is_assigned_teacher_subject(mapel))
    );

DROP POLICY IF EXISTS question_packages_teacher_update_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_update_policy ON public.question_packages
    FOR UPDATE TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(question_packages.paket_id))
    )
    WITH CHECK (
        question_packages.archived_at IS NULL
        AND archived_previous_status IS NULL
        AND (SELECT public.sl5_is_assigned_teacher_subject(mapel))
    );

DROP POLICY IF EXISTS question_packages_teacher_delete_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_delete_policy ON public.question_packages
    FOR DELETE TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.can_manage_exam_content_for_package(question_packages.paket_id))
    );

-- ============================================================================
-- 3. Grading evidence, score versions, bonus decisions and reassessment runs (F31)
-- ============================================================================
-- Per-item grading evidence captured by the authoritative finalization. result_id is intentionally NOT a foreign key:
-- an explicit owner-governed reset (rpc_reset_participant_attempt) may remove a result row, and its grading evidence
-- must survive it. Attempts referenced by evidence cannot be deleted (ON DELETE RESTRICT). question_id is deliberately
-- not a foreign key either: an FK would take FOR KEY SHARE on the question row during every finalization and could
-- deadlock with a concurrent live correction (LCR holds the question FOR UPDATE and then references the attempt).
-- Question deletion is instead blocked by trg_sl5_question_delete_evidence_guard while evidence exists.
CREATE TABLE IF NOT EXISTS public.exam_result_item_evidence (
    result_id         UUID NOT NULL,
    attempt_id        UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE RESTRICT,
    question_id       UUID NOT NULL,
    paket_id          TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    id_soal           TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    jenis_soal        TEXT NOT NULL,
    poin              NUMERIC(8, 2) NOT NULL,
    normalized_answer TEXT NOT NULL,
    normalized_key    TEXT NOT NULL,
    answer_revision   INT,
    item_status       TEXT NOT NULL CHECK (item_status IN ('BENAR', 'SALAH', 'KOSONG')),
    earned_points     NUMERIC(12, 4) NOT NULL CHECK (earned_points >= 0),
    bonus_applied     BOOLEAN NOT NULL DEFAULT FALSE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (result_id, id_soal)
);

CREATE INDEX IF NOT EXISTS idx_sl5_result_item_evidence_question
    ON public.exam_result_item_evidence (question_id);
CREATE INDEX IF NOT EXISTS idx_sl5_result_item_evidence_attempt
    ON public.exam_result_item_evidence (attempt_id);

DROP TRIGGER IF EXISTS trg_sl5_result_item_evidence_append_only ON public.exam_result_item_evidence;
CREATE TRIGGER trg_sl5_result_item_evidence_append_only
    BEFORE UPDATE OR DELETE ON public.exam_result_item_evidence
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.exam_result_item_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_result_item_evidence FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Append-only score history: version 1 = the authoritative original grading, later versions = reviewed reassessments.
CREATE TABLE IF NOT EXISTS public.exam_result_score_versions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    result_id          UUID NOT NULL,
    attempt_id         UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE RESTRICT,
    paket_id           TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    version_no         INT NOT NULL CHECK (version_no >= 1),
    source             TEXT NOT NULL CHECK (source IN ('ORIGINAL_GRADING', 'REASSESSMENT')),
    jumlah_benar       INT NOT NULL CHECK (jumlah_benar >= 0),
    jumlah_salah       INT NOT NULL CHECK (jumlah_salah >= 0),
    tidak_dijawab      INT NOT NULL CHECK (tidak_dijawab >= 0),
    nilai              NUMERIC(6, 2) NOT NULL CHECK (nilai >= 0 AND nilai <= 100),
    earned_points      NUMERIC(12, 4),
    total_points       NUMERIC(12, 4),
    bonus_question_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
    run_id             UUID,
    actor_user_id      UUID,
    actor_role         TEXT,
    reason             TEXT CHECK (reason IS NULL OR length(reason) <= 500),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (result_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_sl5_result_score_versions_attempt
    ON public.exam_result_score_versions (attempt_id, version_no DESC);
CREATE INDEX IF NOT EXISTS idx_sl5_result_score_versions_paket
    ON public.exam_result_score_versions (paket_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_sl5_result_score_versions_append_only ON public.exam_result_score_versions;
CREATE TRIGGER trg_sl5_result_score_versions_append_only
    BEFORE UPDATE OR DELETE ON public.exam_result_score_versions
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.exam_result_score_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_result_score_versions FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Versioned bonus decisions (never a falsified key or answer). The current state of a question is its latest version.
CREATE TABLE IF NOT EXISTS public.question_bonus_decisions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id    UUID NOT NULL REFERENCES public.questions(id) ON DELETE RESTRICT,
    paket_id       TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    id_soal        TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    subject_mapel  TEXT NOT NULL CHECK (btrim(subject_mapel) <> ''),
    version_no     INT NOT NULL CHECK (version_no >= 1),
    action         TEXT NOT NULL CHECK (action IN ('GRANT', 'REVOKE')),
    policy         TEXT NOT NULL CHECK (policy IN ('FULL_ITEM_CREDIT_ALL_ASSIGNED')),
    reason         TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 500),
    preview_sha256 TEXT NOT NULL CHECK (preview_sha256 ~ '^[0-9a-f]{64}$'),
    run_id         UUID,
    actor_user_id  UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role     TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'GURU')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (question_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_sl5_bonus_decisions_question
    ON public.question_bonus_decisions (question_id, version_no DESC);
CREATE INDEX IF NOT EXISTS idx_sl5_bonus_decisions_paket
    ON public.question_bonus_decisions (paket_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_sl5_bonus_decisions_append_only ON public.question_bonus_decisions;
CREATE TRIGGER trg_sl5_bonus_decisions_append_only
    BEFORE UPDATE OR DELETE ON public.question_bonus_decisions
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.question_bonus_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_bonus_decisions FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Reviewed reassessment runs (bounded, resumable batches with truthful PARTIAL / COMPLETED / STALE_ABORTED status).
CREATE TABLE IF NOT EXISTS public.score_reassessment_runs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    paket_id           TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    subject_mapel      TEXT NOT NULL CHECK (btrim(subject_mapel) <> ''),
    run_kind           TEXT NOT NULL CHECK (run_kind IN ('RESCORE_CURRENT_STATE', 'BONUS_GRANT', 'BONUS_REVOKE')),
    preview_sha256     TEXT NOT NULL CHECK (preview_sha256 ~ '^[0-9a-f]{64}$'),
    state_sha256       TEXT NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
    status             TEXT NOT NULL CHECK (status IN ('PARTIAL', 'COMPLETED', 'STALE_ABORTED')),
    reason             TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 500),
    bonus_question_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
    total_items        INT NOT NULL DEFAULT 0 CHECK (total_items >= 0),
    applied_items      INT NOT NULL DEFAULT 0 CHECK (applied_items >= 0),
    stale_items        INT NOT NULL DEFAULT 0 CHECK (stale_items >= 0),
    pending_items      INT NOT NULL DEFAULT 0 CHECK (pending_items >= 0),
    increased          INT NOT NULL DEFAULT 0,
    decreased          INT NOT NULL DEFAULT 0,
    unchanged          INT NOT NULL DEFAULT 0,
    changed_counts_only INT NOT NULL DEFAULT 0,
    ambiguous          INT NOT NULL DEFAULT 0,
    excluded           INT NOT NULL DEFAULT 0,
    actor_user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role         TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'GURU')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (paket_id, preview_sha256)
);

CREATE INDEX IF NOT EXISTS idx_sl5_reassessment_runs_paket
    ON public.score_reassessment_runs (paket_id, created_at DESC);

ALTER TABLE public.score_reassessment_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.score_reassessment_runs FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.score_reassessment_run_items (
    run_id                 UUID NOT NULL REFERENCES public.score_reassessment_runs(id) ON DELETE RESTRICT,
    result_id              UUID NOT NULL,
    attempt_id             UUID NOT NULL,
    item_seq               INT NOT NULL CHECK (item_seq >= 1),
    status                 TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'STALE_SKIPPED')),
    prev_benar             INT NOT NULL,
    prev_salah             INT NOT NULL,
    prev_kosong            INT NOT NULL,
    prev_nilai             NUMERIC(6, 2) NOT NULL,
    new_benar              INT NOT NULL,
    new_salah              INT NOT NULL,
    new_kosong             INT NOT NULL,
    new_nilai              NUMERIC(6, 2) NOT NULL CHECK (new_nilai >= 0 AND new_nilai <= 100),
    new_earned             NUMERIC(12, 4) NOT NULL,
    new_total              NUMERIC(12, 4) NOT NULL,
    new_bonus_question_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
    changed_items          JSONB NOT NULL DEFAULT '[]'::jsonb,
    applied_at             TIMESTAMPTZ,
    PRIMARY KEY (run_id, result_id),
    UNIQUE (run_id, item_seq)
);

ALTER TABLE public.score_reassessment_run_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.score_reassessment_run_items FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Current bonus state of one question (latest decision wins; no decision = no bonus).
CREATE OR REPLACE FUNCTION public._sl5_question_bonus_active(p_question_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE((
        SELECT d.action = 'GRANT'
        FROM public.question_bonus_decisions d
        WHERE d.question_id = p_question_id
        ORDER BY d.version_no DESC
        LIMIT 1
    ), FALSE);
$$;

REVOKE ALL ON FUNCTION public._sl5_question_bonus_active(UUID) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- The single authoritative item scorer (exact semantics of the historical finalization loop: normalized answer,
-- blank detection, BS trailing-blank tolerance, exact comparison, all-or-nothing item weight). Bonus credit grants the
-- full original item weight and can never reduce credit; the correctness status stays truthful.
CREATE OR REPLACE FUNCTION public._sl5_score_item(
    p_jenis TEXT,
    p_kunci TEXT,
    p_poin NUMERIC,
    p_u_norm TEXT,
    p_bonus BOOLEAN,
    OUT o_status TEXT,
    OUT o_earned NUMERIC,
    OUT o_k_norm TEXT
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_u_norm      TEXT := COALESCE(p_u_norm, '');
    v_k_norm      TEXT := public.normalize_answer_key(p_jenis, p_kunci);
    v_u_parts     TEXT[];
    v_k_parts     TEXT[];
    v_u_len       INT;
    v_k_len       INT;
    v_idx         INT;
    v_extra_blank BOOLEAN;
BEGIN
    o_earned := 0;
    o_k_norm := v_k_norm;
    IF public.is_answer_blank(p_jenis, v_u_norm) THEN
        o_status := 'KOSONG';
    ELSE
        IF p_jenis = 'BS' THEN
            v_u_parts := string_to_array(v_u_norm, ',');
            v_k_parts := string_to_array(v_k_norm, ',');
            v_u_len := COALESCE(array_length(v_u_parts, 1), 0);
            v_k_len := COALESCE(array_length(v_k_parts, 1), 0);
            IF v_k_len > 0 AND v_u_len > v_k_len THEN
                v_extra_blank := TRUE;
                FOR v_idx IN (v_k_len + 1)..v_u_len LOOP
                    IF v_u_parts[v_idx] <> '-' THEN
                        v_extra_blank := FALSE;
                        EXIT;
                    END IF;
                END LOOP;
                IF v_extra_blank THEN
                    v_u_norm := array_to_string(v_u_parts[1:v_k_len], ',');
                END IF;
            END IF;
        END IF;

        IF v_u_norm = v_k_norm THEN
            o_status := 'BENAR';
            o_earned := p_poin;
        ELSE
            o_status := 'SALAH';
        END IF;
    END IF;
    IF COALESCE(p_bonus, FALSE) THEN
        o_earned := GREATEST(COALESCE(o_earned, 0), COALESCE(p_poin, 0));
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_score_item(TEXT, TEXT, NUMERIC, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 4. Authoritative finalization re-stated (20261125171500_phase6b1b-backend-advisor-security-hardening.sql)
-- ============================================================================
-- Byte-faithful re-statement EXCEPT: (a) a shared per-package scoring lock (serializes against bonus/reassessment
-- commits so a concurrent submission is either graded with the committed bonus state or included in the run);
-- (b) the item loop delegates to _sl5_score_item (identical semantics) and applies the active bonus state;
-- (c) per-item grading evidence and score version 1 are recorded with the result. Return payload unchanged.
CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(
    p_attempt_id UUID,
    p_result_status TEXT,
    p_attempt_status TEXT,
    p_log_activity TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea              public.exam_attempts%ROWTYPE;
    v_existing        public.exam_results%ROWTYPE;
    v_student         public.students%ROWTYPE;
    v_pkg             public.question_packages%ROWTYPE;
    v_sesi            public.exam_sessions%ROWTYPE;
    v_mapel           TEXT;
    v_q               RECORD;
    v_saved_json      JSONB;
    v_saved_legacy    TEXT;
    v_u_norm          TEXT;
    v_k_norm          TEXT;
    v_benar           INT := 0;
    v_salah           INT := 0;
    v_kosong          INT := 0;
    v_earned_points   NUMERIC(12, 4) := 0;
    v_total_points    NUMERIC(12, 4) := 0;
    v_nilai           NUMERIC(6, 2) := 0;
    v_now             TIMESTAMPTZ := now();
    v_id_hasil        TEXT;
    v_show_score      BOOLEAN := FALSE;
    v_u_parts         TEXT[];
    v_k_parts         TEXT[];
    v_u_len           INT;
    v_k_len           INT;
    v_idx             INT;
    v_extra_blank     BOOLEAN;
    v_item_status     TEXT;
    v_item_earned     NUMERIC;
    v_item_k_norm     TEXT;
    v_bonus           BOOLEAN;
    v_answer_revision INT;
    v_result_id       UUID;
    v_items           JSONB := '[]'::jsonb;
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_existing
    FROM public.exam_results
    WHERE attempt_id = p_attempt_id
      AND archived_at IS NULL
    LIMIT 1;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ea.paket_id;

    IF v_ea.sesi_id IS NOT NULL THEN
        SELECT * INTO v_sesi
        FROM public.exam_sessions
        WHERE sesi_id = v_ea.sesi_id;
    END IF;

    v_show_score := public.is_admin()
        OR public.is_proctor()
        OR v_ea.mode = 'PRACTICE'
        OR COALESCE(v_sesi.show_score_after_submit, FALSE)
        OR COALESCE(v_pkg.show_score_after_submit, FALSE);

    IF v_existing.id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'submitted', TRUE,
            'duplicate', TRUE,
            'attempt_id', p_attempt_id,
            'id_hasil', v_existing.id_hasil,
            'status', v_existing.status,
            'jumlah_benar', v_existing.jumlah_benar,
            'jumlah_salah', v_existing.jumlah_salah,
            'tidak_dijawab', v_existing.tidak_dijawab,
            'show_score', v_show_score,
            'nilai', CASE WHEN v_show_score THEN v_existing.nilai ELSE NULL END,
            'waktu_mulai', v_existing.waktu_mulai,
            'waktu_selesai', v_existing.waktu_selesai,
            'server_now', v_now
        );
    END IF;

    -- SL5 F31: shared scoring lock — a concurrent bonus/reassessment commit of this package either completes first
    -- (and its bonus state is applied below) or waits until this finalization is committed.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('mas_scoring:' || v_ea.paket_id, 0));

    SELECT * INTO v_student
    FROM public.students
    WHERE id_siswa = v_ea.id_siswa;

    SELECT COALESCE(
        (
            SELECT ep.mapel
            FROM public.exam_participants ep
            WHERE ep.sesi_id = v_ea.sesi_id
              AND ep.id_siswa = v_ea.id_siswa
              AND ep.paket_id = v_ea.paket_id
            LIMIT 1
        ),
        v_pkg.mapel
    ) INTO v_mapel;

    FOR v_q IN
        SELECT q.id AS question_id, q.id_soal, q.jenis_soal, q.kunci_jawaban, q.poin
        FROM public.questions q
        WHERE q.paket_id = v_ea.paket_id
          AND q.status = 'AKTIF'
          AND q.archived_at IS NULL
        ORDER BY q.urutan, q.id_soal
    LOOP
        v_saved_json := NULL;
        v_saved_legacy := NULL;
        v_answer_revision := NULL;

        SELECT a.answer_json, a.legacy_answer, a.revision
        INTO v_saved_json, v_saved_legacy, v_answer_revision
        FROM public.exam_answers a
        WHERE a.attempt_id = p_attempt_id
          AND a.id_soal = v_q.id_soal;

        v_u_norm := public.normalize_student_answer(v_q.jenis_soal, v_saved_json, v_saved_legacy);
        v_total_points := v_total_points + v_q.poin;
        v_bonus := public._sl5_question_bonus_active(v_q.question_id);

        -- Single authoritative item scorer (identical semantics to the historical inline loop).
        SELECT s.o_status, s.o_earned, s.o_k_norm
        INTO v_item_status, v_item_earned, v_item_k_norm
        FROM public._sl5_score_item(v_q.jenis_soal, v_q.kunci_jawaban, v_q.poin, v_u_norm, v_bonus) AS s;

        IF v_item_status = 'KOSONG' THEN
            v_kosong := v_kosong + 1;
        ELSIF v_item_status = 'BENAR' THEN
            v_benar := v_benar + 1;
        ELSE
            v_salah := v_salah + 1;
        END IF;
        v_earned_points := v_earned_points + v_item_earned;

        v_items := v_items || jsonb_build_array(jsonb_build_object(
            'question_id', v_q.question_id,
            'id_soal', v_q.id_soal,
            'jenis_soal', v_q.jenis_soal,
            'poin', v_q.poin,
            'u_norm', v_u_norm,
            'k_norm', v_item_k_norm,
            'answer_revision', v_answer_revision,
            'status', v_item_status,
            'earned', v_item_earned,
            'bonus', v_bonus
        ));
    END LOOP;

    IF v_total_points > 0 THEN
        v_nilai := round((v_earned_points / v_total_points) * 100.0, 2);
    ELSE
        v_nilai := 0.00;
    END IF;

    v_id_hasil := 'HSL-' || replace(gen_random_uuid()::text, '-', '');

    UPDATE public.exam_attempts
    SET
        status       = p_attempt_status,
        submitted_at = COALESCE(submitted_at, v_now)
    WHERE id = p_attempt_id;

    INSERT INTO public.exam_results (
        id_hasil,
        attempt_id,
        mode,
        sesi_id,
        paket_id,
        id_siswa,
        nis,
        nama,
        kelas,
        mapel,
        ruang_id,
        waktu_mulai,
        waktu_selesai,
        jumlah_benar,
        jumlah_salah,
        tidak_dijawab,
        nilai,
        status
    )
    VALUES (
        v_id_hasil,
        p_attempt_id,
        v_ea.mode,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_student.nis, ''),
        COALESCE(v_student.nama, v_ea.id_siswa),
        COALESCE(v_student.kelas, '-'),
        COALESCE(v_mapel, v_ea.paket_id),
        v_ea.ruang_id,
        COALESCE(v_ea.started_at, v_ea.created_at, v_now),
        v_now,
        v_benar,
        v_salah,
        v_kosong,
        v_nilai,
        p_result_status
    )
    RETURNING id INTO v_result_id;

    -- SL5 F31: immutable per-item grading evidence (assigned items, weights, normalized answer/key, outcome) and
    -- score version 1, written atomically with the result.
    INSERT INTO public.exam_result_item_evidence (
        result_id, attempt_id, question_id, paket_id, id_soal, jenis_soal, poin, normalized_answer, normalized_key,
        answer_revision, item_status, earned_points, bonus_applied
    )
    SELECT v_result_id,
           p_attempt_id,
           (e.v ->> 'question_id')::uuid,
           v_ea.paket_id,
           e.v ->> 'id_soal',
           e.v ->> 'jenis_soal',
           (e.v ->> 'poin')::numeric,
           COALESCE(e.v ->> 'u_norm', ''),
           COALESCE(e.v ->> 'k_norm', ''),
           (e.v ->> 'answer_revision')::int,
           e.v ->> 'status',
           (e.v ->> 'earned')::numeric,
           COALESCE((e.v ->> 'bonus')::boolean, FALSE)
    FROM jsonb_array_elements(v_items) AS e(v);

    INSERT INTO public.exam_result_score_versions (
        result_id, attempt_id, paket_id, version_no, source, jumlah_benar, jumlah_salah, tidak_dijawab, nilai,
        earned_points, total_points, bonus_question_ids, actor_user_id, actor_role, reason
    )
    VALUES (
        v_result_id, p_attempt_id, v_ea.paket_id, 1, 'ORIGINAL_GRADING', v_benar, v_salah, v_kosong, v_nilai,
        v_earned_points, v_total_points,
        ARRAY(SELECT (e.v ->> 'question_id')::uuid FROM jsonb_array_elements(v_items) AS e(v)
              WHERE COALESCE((e.v ->> 'bonus')::boolean, FALSE)),
        (SELECT auth.uid()), 'GRADING_ENGINE', NULL
    );

    INSERT INTO public.activity_logs (
        attempt_id,
        sesi_id,
        paket_id,
        id_siswa,
        nama,
        kelas,
        mapel,
        ruang_id,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        p_attempt_id,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa),
        COALESCE(v_student.kelas, '-'),
        COALESCE(v_mapel, v_ea.paket_id),
        v_ea.ruang_id,
        p_log_activity,
        'Benar: ' || v_benar || ', Salah: ' || v_salah || ', Kosong: ' || v_kosong,
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'submitted', TRUE,
        'duplicate', FALSE,
        'attempt_id', p_attempt_id,
        'id_hasil', v_id_hasil,
        'status', p_result_status,
        'jumlah_benar', v_benar,
        'jumlah_salah', v_salah,
        'tidak_dijawab', v_kosong,
        'show_score', v_show_score,
        'nilai', CASE WHEN v_show_score THEN v_nilai ELSE NULL END,
        'waktu_mulai', COALESCE(v_ea.started_at, v_ea.created_at, v_now),
        'waktu_selesai', v_now,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public._grade_and_finalize_attempt(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 5. Reassessment / bonus computation (read-only; one implementation for preview, execution and resume)
-- ============================================================================
-- Scoring-state fingerprint of a package: every question's identity, type, normalized key, weight, status, archival,
-- LCR revision count and effective bonus state (with an optional hypothetical bonus override for previews).
CREATE OR REPLACE FUNCTION public._sl5_scoring_state_sha(p_paket_id TEXT, p_grant UUID[], p_revoke UUID[])
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT encode(pg_catalog.sha256(convert_to(
        'MAS-SCORING-STATE-V1' || E'\n' || COALESCE((
            SELECT string_agg(
                q.id::text || '|' || q.id_soal || '|' || COALESCE(q.jenis_soal, '') || '|'
                || COALESCE(public.normalize_answer_key(q.jenis_soal, q.kunci_jawaban), '') || '|'
                || COALESCE(q.poin::text, '') || '|' || COALESCE(q.status, '') || '|' || (q.archived_at IS NULL)::text || '|'
                || COALESCE((SELECT max(qr.revision_no) FROM public.question_revisions qr WHERE qr.question_id = q.id), 0)::text || '|'
                || (CASE
                        WHEN q.id = ANY (COALESCE(p_grant, '{}'::uuid[])) THEN TRUE
                        WHEN q.id = ANY (COALESCE(p_revoke, '{}'::uuid[])) THEN FALSE
                        ELSE public._sl5_question_bonus_active(q.id)
                    END)::text,
                E'\n' ORDER BY q.id_soal, q.id)
            FROM public.questions q
            WHERE q.paket_id = btrim(COALESCE(p_paket_id, ''))
        ), ''),
        'UTF8')), 'hex');
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_state_sha(TEXT, UUID[], UUID[]) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Per-result recomputation against the ORIGINAL grading evidence (assigned items, original weights = stable
-- denominator, original normalized answers) with the CURRENT answer keys and effective bonus state.
-- Fail-closed classifications (never executable): published scores, missing evidence, baseline mismatch (stored result
-- differs from its latest recorded version), changed question type, and option meaning changes affecting an answer
-- that was not re-answered afterwards (unless the item is a bonus item, which resolves it).
CREATE OR REPLACE FUNCTION public._sl5_scoring_compute(p_paket_id TEXT, p_grant UUID[], p_revoke UUID[])
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket      TEXT := btrim(COALESCE(p_paket_id, ''));
    v_grant      UUID[] := COALESCE(p_grant, '{}'::uuid[]);
    v_revoke     UUID[] := COALESCE(p_revoke, '{}'::uuid[]);
    v_state_sha  TEXT;
    v_r          RECORD;
    v_e          RECORD;
    v_ver        public.exam_result_score_versions%ROWTYPE;
    v_ev_count   INT;
    v_rows       JSONB := '[]'::jsonb;
    v_fp         TEXT[] := '{}'::text[];
    v_n          INT := 0;
    v_class      TEXT;
    v_direction  TEXT;
    v_ambiguous  TEXT;
    v_items      JSONB;
    v_bonus_ids  UUID[];
    v_bonus      BOOLEAN;
    v_status     TEXT;
    v_earned     NUMERIC;
    v_k_norm     TEXT;
    v_new_b      INT;
    v_new_s      INT;
    v_new_k      INT;
    v_new_earned NUMERIC(12, 4);
    v_new_total  NUMERIC(12, 4);
    v_new_nilai  NUMERIC(6, 2);
    v_increased  INT := 0;
    v_decreased  INT := 0;
    v_unchanged  INT := 0;
    v_counts_only INT := 0;
    v_changed    INT := 0;
    v_ambig_n    INT := 0;
    v_ex_pub     INT := 0;
    v_ex_noev    INT := 0;
    v_ex_base    INT := 0;
BEGIN
    v_state_sha := public._sl5_scoring_state_sha(v_paket, v_grant, v_revoke);

    FOR v_r IN
        SELECT er.id AS result_id, er.attempt_id, er.id_siswa, er.nama, er.kelas, er.sesi_id, er.ruang_id,
               er.jumlah_benar, er.jumlah_salah, er.tidak_dijawab, er.nilai, er.status AS result_status,
               ea.status AS attempt_status,
               (COALESCE(es.show_score_after_submit, FALSE) OR COALESCE(qp.show_score_after_submit, FALSE)) AS published
        FROM public.exam_results er
        JOIN public.exam_attempts ea ON ea.id = er.attempt_id
        JOIN public.question_packages qp ON qp.paket_id = er.paket_id
        LEFT JOIN public.exam_sessions es ON es.sesi_id = er.sesi_id
        WHERE er.paket_id = v_paket
          AND er.archived_at IS NULL
          AND er.mode = 'OFFICIAL'
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
        ORDER BY er.attempt_id
    LOOP
        v_n := v_n + 1;
        IF v_n > 2000 THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'REASSESSMENT_SCOPE_TOO_LARGE');
        END IF;
        v_class := NULL;
        v_direction := NULL;
        v_ambiguous := NULL;
        v_items := '[]'::jsonb;
        v_bonus_ids := '{}'::uuid[];
        v_new_b := 0;
        v_new_s := 0;
        v_new_k := 0;
        v_new_earned := 0;
        v_new_total := 0;
        v_new_nilai := NULL;

        SELECT * INTO v_ver
        FROM public.exam_result_score_versions v
        WHERE v.result_id = v_r.result_id
        ORDER BY v.version_no DESC
        LIMIT 1;
        SELECT count(*)::int INTO v_ev_count FROM public.exam_result_item_evidence e WHERE e.result_id = v_r.result_id;

        IF v_r.published THEN
            v_class := 'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED';
            v_ex_pub := v_ex_pub + 1;
        ELSIF v_ev_count = 0 OR v_ver.id IS NULL THEN
            v_class := 'EXCLUDED_NO_ITEM_EVIDENCE';
            v_ex_noev := v_ex_noev + 1;
        ELSIF ROW(v_r.jumlah_benar, v_r.jumlah_salah, v_r.tidak_dijawab, v_r.nilai)
              IS DISTINCT FROM ROW(v_ver.jumlah_benar, v_ver.jumlah_salah, v_ver.tidak_dijawab, v_ver.nilai) THEN
            v_class := 'EXCLUDED_BASELINE_MISMATCH';
            v_ex_base := v_ex_base + 1;
        END IF;

        IF v_class IS NULL THEN
            FOR v_e IN
                SELECT e.question_id, e.id_soal, e.jenis_soal, e.poin, e.normalized_answer, e.answer_revision,
                       e.item_status AS orig_status, e.earned_points AS orig_earned,
                       q.id AS cur_id, q.jenis_soal AS cur_jenis, q.kunci_jawaban AS cur_kunci
                FROM public.exam_result_item_evidence e
                LEFT JOIN public.questions q ON q.id = e.question_id
                WHERE e.result_id = v_r.result_id
                ORDER BY e.id_soal
            LOOP
                IF v_e.cur_id IS NULL THEN
                    -- The graded question no longer exists: never reinterpret, keep the original evidence.
                    v_ambiguous := COALESCE(v_ambiguous, 'AMBIGUOUS_QUESTION_MISSING');
                END IF;
                v_bonus := CASE
                    WHEN v_e.question_id = ANY (v_grant) THEN TRUE
                    WHEN v_e.question_id = ANY (v_revoke) THEN FALSE
                    ELSE public._sl5_question_bonus_active(v_e.question_id)
                END;
                IF upper(btrim(COALESCE(v_e.cur_jenis, ''))) IS DISTINCT FROM upper(btrim(COALESCE(v_e.jenis_soal, ''))) THEN
                    v_ambiguous := COALESCE(v_ambiguous, 'AMBIGUOUS_QUESTION_TYPE_CHANGED');
                END IF;
                IF NOT v_bonus AND EXISTS (
                    SELECT 1
                    FROM public.question_revision_answer_reviews rv
                    JOIN public.question_revisions qr ON qr.id = rv.revision_id
                    WHERE rv.attempt_id = v_r.attempt_id
                      AND rv.id_soal = v_e.id_soal
                      AND qr.question_id = v_e.question_id
                      AND rv.review_reason = 'OPTION_REMOVED_OR_MEANING_CHANGED'
                      AND (v_e.answer_revision IS NULL OR v_e.answer_revision <= rv.preserved_answer_revision)
                ) THEN
                    v_ambiguous := COALESCE(v_ambiguous, 'AMBIGUOUS_OPTION_SEMANTICS_CHANGED');
                END IF;

                SELECT s.o_status, s.o_earned, s.o_k_norm INTO v_status, v_earned, v_k_norm
                FROM public._sl5_score_item(v_e.jenis_soal, v_e.cur_kunci, v_e.poin, v_e.normalized_answer, v_bonus) AS s;

                v_new_total := v_new_total + v_e.poin;
                v_new_earned := v_new_earned + v_earned;
                IF v_status = 'KOSONG' THEN
                    v_new_k := v_new_k + 1;
                ELSIF v_status = 'BENAR' THEN
                    v_new_b := v_new_b + 1;
                ELSE
                    v_new_s := v_new_s + 1;
                END IF;
                IF v_bonus THEN
                    v_bonus_ids := v_bonus_ids || v_e.question_id;
                END IF;
                IF v_status IS DISTINCT FROM v_e.orig_status OR v_earned IS DISTINCT FROM v_e.orig_earned THEN
                    v_items := v_items || jsonb_build_array(jsonb_build_object(
                        'id_soal', v_e.id_soal,
                        'original_status', v_e.orig_status,
                        'proposed_status', v_status,
                        'original_points', v_e.orig_earned,
                        'proposed_points', v_earned,
                        'bonus', v_bonus
                    ));
                END IF;
            END LOOP;

            IF v_new_total > 0 THEN
                v_new_nilai := round((v_new_earned / v_new_total) * 100.0, 2);
            ELSE
                v_new_nilai := 0.00;
            END IF;

            IF v_ambiguous IS NOT NULL THEN
                v_class := v_ambiguous;
                v_ambig_n := v_ambig_n + 1;
            ELSIF ROW(v_new_b, v_new_s, v_new_k, v_new_nilai)
                  IS NOT DISTINCT FROM ROW(v_r.jumlah_benar, v_r.jumlah_salah, v_r.tidak_dijawab, v_r.nilai) THEN
                v_class := 'UNCHANGED';
                v_direction := 'UNCHANGED';
                v_unchanged := v_unchanged + 1;
            ELSE
                v_class := 'CHANGED';
                v_changed := v_changed + 1;
                IF v_new_nilai > v_r.nilai THEN
                    v_direction := 'INCREASED';
                    v_increased := v_increased + 1;
                ELSIF v_new_nilai < v_r.nilai THEN
                    v_direction := 'DECREASED';
                    v_decreased := v_decreased + 1;
                ELSE
                    v_direction := 'COUNTS_ONLY';
                    v_counts_only := v_counts_only + 1;
                END IF;
            END IF;
        END IF;

        v_rows := v_rows || jsonb_build_array(jsonb_build_object(
            'result_id', v_r.result_id,
            'attempt_id', v_r.attempt_id,
            'id_siswa', v_r.id_siswa,
            'nama', v_r.nama,
            'kelas', v_r.kelas,
            'sesi_id', v_r.sesi_id,
            'ruang_id', v_r.ruang_id,
            'result_status', v_r.result_status,
            'classification', v_class,
            'direction', v_direction,
            'executable', v_class = 'CHANGED',
            'score_version', v_ver.version_no,
            'previous', jsonb_build_object(
                'nilai', v_r.nilai, 'jumlah_benar', v_r.jumlah_benar,
                'jumlah_salah', v_r.jumlah_salah, 'tidak_dijawab', v_r.tidak_dijawab
            ),
            'proposed', CASE WHEN v_class IN ('CHANGED', 'UNCHANGED') THEN jsonb_build_object(
                'nilai', v_new_nilai, 'jumlah_benar', v_new_b, 'jumlah_salah', v_new_s, 'tidak_dijawab', v_new_k,
                'earned_points', v_new_earned, 'total_points', v_new_total
            ) ELSE NULL END,
            'nilai_delta', CASE WHEN v_class IN ('CHANGED', 'UNCHANGED') THEN v_new_nilai - v_r.nilai ELSE NULL END,
            'bonus_question_ids', to_jsonb(v_bonus_ids),
            'items_changed_vs_original', v_items
        ));
        v_fp := v_fp || (
            v_r.result_id::text || '|' || v_r.jumlah_benar::text || '|' || v_r.jumlah_salah::text || '|'
            || v_r.tidak_dijawab::text || '|' || v_r.nilai::text || '|' || COALESCE(v_ver.version_no::text, '-') || '|'
            || v_class || '|' || COALESCE(v_new_nilai::text, '-') || '|' || v_new_b::text || '|' || v_new_s::text || '|'
            || v_new_k::text
        );
    END LOOP;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'paket_id', v_paket,
        'state_sha256', v_state_sha,
        'fingerprint_sha256', encode(pg_catalog.sha256(convert_to(
            'MAS-SCORING-PREVIEW-V1' || E'\n' || v_state_sha || E'\n' || array_to_string(v_fp, E'\n'), 'UTF8')), 'hex'),
        'rows', v_rows,
        'summary', jsonb_build_object(
            'finalized_results', v_n,
            'executable_changes', v_changed,
            'increased', v_increased,
            'decreased', v_decreased,
            'unchanged', v_unchanged,
            'changed_counts_only', v_counts_only,
            'ambiguous', v_ambig_n,
            'excluded_published_score_policy_required', v_ex_pub,
            'excluded_no_item_evidence', v_ex_noev,
            'excluded_baseline_mismatch', v_ex_base
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_compute(TEXT, UUID[], UUID[]) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl5_scoring_preview_sha(p_scope TEXT, p_fingerprint TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT encode(pg_catalog.sha256(convert_to('MAS-SCORING-SCOPE-V1|' || p_scope || '|' || p_fingerprint, 'UTF8')), 'hex');
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_preview_sha(TEXT, TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Staff-only context shown with every preview (package, sessions, latest revisions, active bonus, live attempts).
CREATE OR REPLACE FUNCTION public._sl5_scoring_context(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'package', (
            SELECT jsonb_build_object('paket_id', qp.paket_id, 'nama_paket', qp.nama_paket, 'mapel', btrim(qp.mapel),
                                      'show_score_after_submit', qp.show_score_after_submit)
            FROM public.question_packages qp WHERE qp.paket_id = p_paket_id
        ),
        'sessions', COALESCE((
            SELECT jsonb_agg(DISTINCT er.sesi_id) FROM public.exam_results er
            WHERE er.paket_id = p_paket_id AND er.archived_at IS NULL AND er.sesi_id IS NOT NULL
        ), '[]'::jsonb),
        'latest_revisions', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'revision_id', x.id, 'id_soal', x.id_soal, 'revision_no', x.revision_no,
                       'change_kind', x.change_kind, 'reassessment_status', x.reassessment_status, 'created_at', x.created_at
                   ) ORDER BY x.id_soal)
            FROM (
                SELECT DISTINCT ON (qr.question_id) qr.*
                FROM public.question_revisions qr
                WHERE qr.paket_id = p_paket_id
                ORDER BY qr.question_id, qr.revision_no DESC
            ) x
        ), '[]'::jsonb),
        'active_bonus', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('question_id', q.id, 'id_soal', q.id_soal) ORDER BY q.id_soal)
            FROM public.questions q
            WHERE q.paket_id = p_paket_id AND public._sl5_question_bonus_active(q.id)
        ), '[]'::jsonb),
        'in_progress_attempts', (
            SELECT count(*) FROM public.exam_attempts ea WHERE ea.paket_id = p_paket_id AND ea.status = 'IN_PROGRESS'
        ),
        'grading_note', 'Peserta yang masih mengerjakan dinilai otomatis saat selesai dengan ketentuan penilaian dan status bonus terbaru.'
    );
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_context(TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Applies up to p_max PENDING items of a run (row-locked, each revalidated against the exact previous values).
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

CREATE OR REPLACE FUNCTION public._sl5_scoring_run_summary(p_run_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'ok', TRUE,
        'run_id', r.id,
        'paket_id', r.paket_id,
        'subject_mapel', r.subject_mapel,
        'run_kind', r.run_kind,
        'status', r.status,
        'preview_sha256', r.preview_sha256,
        'total_items', r.total_items,
        'applied_items', r.applied_items,
        'stale_items', r.stale_items,
        'pending_items', r.pending_items,
        'increased', r.increased,
        'decreased', r.decreased,
        'unchanged', r.unchanged,
        'changed_counts_only', r.changed_counts_only,
        'ambiguous', r.ambiguous,
        'excluded', r.excluded,
        'bonus_question_ids', to_jsonb(r.bonus_question_ids),
        'actor_role', r.actor_role,
        'reason', r.reason,
        'created_at', r.created_at,
        'updated_at', r.updated_at,
        'answers_preserved', TRUE,
        'previous_scores_preserved', TRUE
    )
    FROM public.score_reassessment_runs r
    WHERE r.id = p_run_id;
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_run_summary(UUID) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Creates a run from a fresh computation (only CHANGED rows become items) and applies the first bounded batch.
CREATE OR REPLACE FUNCTION public._sl5_scoring_create_run(
    p_paket_id TEXT,
    p_kind TEXT,
    p_preview_sha TEXT,
    p_calc JSONB,
    p_reason TEXT,
    p_bonus_ids UUID[],
    p_max INT
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_run_id UUID := gen_random_uuid();
    v_mapel  TEXT;
    v_sum    JSONB := p_calc -> 'summary';
BEGIN
    SELECT btrim(qp.mapel) INTO v_mapel FROM public.question_packages qp WHERE qp.paket_id = p_paket_id;
    INSERT INTO public.score_reassessment_runs (
        id, paket_id, subject_mapel, run_kind, preview_sha256, state_sha256, status, reason, bonus_question_ids,
        total_items, applied_items, stale_items, pending_items, increased, decreased, unchanged, changed_counts_only,
        ambiguous, excluded, actor_user_id, actor_role
    )
    VALUES (
        v_run_id, p_paket_id, v_mapel, p_kind, p_preview_sha, p_calc ->> 'state_sha256', 'PARTIAL', p_reason,
        COALESCE(p_bonus_ids, '{}'::uuid[]),
        COALESCE((v_sum ->> 'executable_changes')::int, 0), 0, 0, COALESCE((v_sum ->> 'executable_changes')::int, 0),
        COALESCE((v_sum ->> 'increased')::int, 0), COALESCE((v_sum ->> 'decreased')::int, 0),
        COALESCE((v_sum ->> 'unchanged')::int, 0), COALESCE((v_sum ->> 'changed_counts_only')::int, 0),
        COALESCE((v_sum ->> 'ambiguous')::int, 0),
        COALESCE((v_sum ->> 'excluded_published_score_policy_required')::int, 0)
            + COALESCE((v_sum ->> 'excluded_no_item_evidence')::int, 0)
            + COALESCE((v_sum ->> 'excluded_baseline_mismatch')::int, 0),
        (SELECT auth.uid()),
        CASE WHEN public.current_app_role() = 'ADMIN' THEN 'ADMIN' ELSE 'GURU' END
    );

    INSERT INTO public.score_reassessment_run_items (
        run_id, result_id, attempt_id, item_seq, status, prev_benar, prev_salah, prev_kosong, prev_nilai,
        new_benar, new_salah, new_kosong, new_nilai, new_earned, new_total, new_bonus_question_ids, changed_items
    )
    SELECT v_run_id,
           (x.v ->> 'result_id')::uuid,
           (x.v ->> 'attempt_id')::uuid,
           row_number() OVER (ORDER BY x.ord)::int,
           'PENDING',
           (x.v -> 'previous' ->> 'jumlah_benar')::int,
           (x.v -> 'previous' ->> 'jumlah_salah')::int,
           (x.v -> 'previous' ->> 'tidak_dijawab')::int,
           (x.v -> 'previous' ->> 'nilai')::numeric,
           (x.v -> 'proposed' ->> 'jumlah_benar')::int,
           (x.v -> 'proposed' ->> 'jumlah_salah')::int,
           (x.v -> 'proposed' ->> 'tidak_dijawab')::int,
           (x.v -> 'proposed' ->> 'nilai')::numeric,
           (x.v -> 'proposed' ->> 'earned_points')::numeric,
           (x.v -> 'proposed' ->> 'total_points')::numeric,
           ARRAY(SELECT b::uuid FROM jsonb_array_elements_text(x.v -> 'bonus_question_ids') AS t(b)),
           COALESCE(x.v -> 'items_changed_vs_original', '[]'::jsonb)
    FROM jsonb_array_elements(p_calc -> 'rows') WITH ORDINALITY AS x(v, ord)
    WHERE x.v ->> 'classification' = 'CHANGED';

    PERFORM public._sl5_scoring_apply_batch(v_run_id, p_max);
    RETURN v_run_id;
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_scoring_create_run(TEXT, TEXT, TEXT, JSONB, TEXT, UUID[], INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 6. Reassessment RPCs (ADMIN all subjects, GURU assigned subjects; PENGAWAS / SISWA never)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_reassessment_preview(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket TEXT := btrim(COALESCE(p_paket_id, ''));
    v_calc  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    v_calc := public._sl5_scoring_compute(v_paket, '{}'::uuid[], '{}'::uuid[]);
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    RETURN v_calc
        || public._sl5_scoring_context(v_paket)
        || jsonb_build_object(
            'scope', 'RESCORE_CURRENT_STATE',
            'preview_sha256', public._sl5_scoring_preview_sha('RESCORE_CURRENT_STATE', v_calc ->> 'fingerprint_sha256'),
            'read_only', TRUE,
            'results_modified', FALSE,
            'policy', 'Penilaian ulang memakai mesin penilaian resmi (PG/PGK/BS, bobot poin, pembulatan 2 desimal) terhadap bukti penilaian asli; nilai dapat naik atau turun dan hanya berlaku setelah konfirmasi eksplisit. Kasus ambigu, nilai yang sudah dipublikasikan dan hasil tanpa bukti per butir tidak dieksekusi.',
            'server_now', now()
        );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_reassessment_preview(TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_reassessment_preview(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_reassessment_execute(
    p_paket_id TEXT,
    p_expected_preview_sha256 TEXT,
    p_reason TEXT,
    p_max_items INT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket    TEXT := btrim(COALESCE(p_paket_id, ''));
    v_expected TEXT := lower(btrim(COALESCE(p_expected_preview_sha256, '')));
    v_reason   TEXT := left(btrim(COALESCE(p_reason, '')), 500);
    v_existing UUID;
    v_calc     JSONB;
    v_sha      TEXT;
    v_run_id   UUID;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    IF length(v_reason) < 3 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_REASON_REQUIRED');
    END IF;
    IF v_expected !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('mas_scoring:' || v_paket, 0));

    SELECT r.id INTO v_existing FROM public.score_reassessment_runs r
    WHERE r.paket_id = v_paket AND r.preview_sha256 = v_expected;
    IF FOUND THEN
        RETURN public._sl5_scoring_run_summary(v_existing) || jsonb_build_object('idempotent_replay', TRUE);
    END IF;

    v_calc := public._sl5_scoring_compute(v_paket, '{}'::uuid[], '{}'::uuid[]);
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    v_sha := public._sl5_scoring_preview_sha('RESCORE_CURRENT_STATE', v_calc ->> 'fingerprint_sha256');
    IF v_sha IS DISTINCT FROM v_expected THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'REASSESSMENT_PREVIEW_STALE', 'current_preview_sha256', v_sha);
    END IF;

    v_run_id := public._sl5_scoring_create_run(v_paket, 'RESCORE_CURRENT_STATE', v_sha, v_calc, v_reason, '{}'::uuid[], p_max_items);
    RETURN public._sl5_scoring_run_summary(v_run_id) || jsonb_build_object('idempotent_replay', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_reassessment_execute(TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_reassessment_execute(TEXT, TEXT, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_reassessment_resume(p_run_id UUID, p_max_items INT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_run   public.score_reassessment_runs%ROWTYPE;
    v_state TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    SELECT * INTO v_run FROM public.score_reassessment_runs WHERE id = p_run_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'REASSESSMENT_RUN_NOT_FOUND');
    END IF;
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_run.paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('mas_scoring:' || v_run.paket_id, 0));
    SELECT * INTO v_run FROM public.score_reassessment_runs WHERE id = p_run_id FOR UPDATE;
    IF v_run.status <> 'PARTIAL' THEN
        RETURN public._sl5_scoring_run_summary(v_run.id) || jsonb_build_object('idempotent_replay', TRUE);
    END IF;

    v_state := public._sl5_scoring_state_sha(v_run.paket_id, '{}'::uuid[], '{}'::uuid[]);
    IF v_state IS DISTINCT FROM v_run.state_sha256 THEN
        UPDATE public.score_reassessment_run_items SET status = 'STALE_SKIPPED' WHERE run_id = v_run.id AND status = 'PENDING';
        UPDATE public.score_reassessment_runs r
        SET status = 'STALE_ABORTED',
            stale_items = (SELECT count(*) FROM public.score_reassessment_run_items i WHERE i.run_id = r.id AND i.status = 'STALE_SKIPPED'),
            pending_items = 0,
            updated_at = now()
        WHERE r.id = v_run.id;
        RETURN public._sl5_scoring_run_summary(v_run.id) || jsonb_build_object('idempotent_replay', FALSE, 'stale_reason', 'SCORING_STATE_CHANGED');
    END IF;

    PERFORM public._sl5_scoring_apply_batch(v_run.id, p_max_items);
    RETURN public._sl5_scoring_run_summary(v_run.id) || jsonb_build_object('idempotent_replay', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_reassessment_resume(UUID, INT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_reassessment_resume(UUID, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_reassessment_run_status(p_run_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_run   public.score_reassessment_runs%ROWTYPE;
    v_items JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    SELECT * INTO v_run FROM public.score_reassessment_runs WHERE id = p_run_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'REASSESSMENT_RUN_NOT_FOUND');
    END IF;
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_run.paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'item_seq', i.item_seq, 'result_id', i.result_id, 'attempt_id', i.attempt_id, 'status', i.status,
               'previous_nilai', i.prev_nilai, 'new_nilai', i.new_nilai,
               'previous', jsonb_build_object('jumlah_benar', i.prev_benar, 'jumlah_salah', i.prev_salah, 'tidak_dijawab', i.prev_kosong),
               'new', jsonb_build_object('jumlah_benar', i.new_benar, 'jumlah_salah', i.new_salah, 'tidak_dijawab', i.new_kosong),
               'changed_items', i.changed_items, 'applied_at', i.applied_at
           ) ORDER BY i.item_seq), '[]'::jsonb)
      INTO v_items
    FROM public.score_reassessment_run_items i
    WHERE i.run_id = v_run.id;
    RETURN public._sl5_scoring_run_summary(v_run.id) || jsonb_build_object('items', v_items, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_reassessment_run_status(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_reassessment_run_status(UUID) TO authenticated;

-- ============================================================================
-- 7. Bonus questions (owner-approved capability; technical default FULL_ITEM_CREDIT_ALL_ASSIGNED)
-- ============================================================================
-- Resolves the selected questions of a package (non-archived, all must exist) into sorted ids and the scope string.
CREATE OR REPLACE FUNCTION public._sl5_bonus_resolve(p_paket_id TEXT, p_id_soal TEXT[], p_action TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action TEXT := upper(btrim(COALESCE(p_action, '')));
    v_wanted TEXT[];
    v_ids    UUID[];
    v_found  INT;
    v_bad    INT;
BEGIN
    IF v_action NOT IN ('GRANT', 'REVOKE') THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID', 'field', 'action');
    END IF;
    SELECT ARRAY(SELECT DISTINCT btrim(x) FROM unnest(COALESCE(p_id_soal, '{}'::text[])) AS t(x) WHERE btrim(COALESCE(x, '')) <> '')
      INTO v_wanted;
    IF cardinality(v_wanted) < 1 OR cardinality(v_wanted) > 50 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID', 'field', 'id_soal');
    END IF;
    SELECT ARRAY(SELECT q.id FROM public.questions q
                 WHERE q.paket_id = p_paket_id AND q.id_soal = ANY (v_wanted) AND q.archived_at IS NULL
                 ORDER BY q.id),
           (SELECT count(*)::int FROM public.questions q
             WHERE q.paket_id = p_paket_id AND q.id_soal = ANY (v_wanted) AND q.archived_at IS NULL)
      INTO v_ids, v_found;
    IF v_found <> cardinality(v_wanted) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'BONUS_QUESTION_NOT_FOUND');
    END IF;
    SELECT count(*)::int INTO v_bad FROM unnest(v_ids) AS u(id)
    WHERE public._sl5_question_bonus_active(u.id) = (v_action = 'GRANT');
    IF v_bad > 0 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', CASE WHEN v_action = 'GRANT' THEN 'BONUS_ALREADY_GRANTED' ELSE 'BONUS_NOT_ACTIVE' END);
    END IF;
    RETURN jsonb_build_object(
        'ok', TRUE,
        'action', v_action,
        'question_ids', to_jsonb(v_ids),
        'id_soal', to_jsonb(ARRAY(SELECT unnest(v_wanted) ORDER BY 1)),
        'scope', 'BONUS_' || v_action || ':' || array_to_string(ARRAY(SELECT u::text FROM unnest(v_ids) AS u ORDER BY 1), ',')
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_bonus_resolve(TEXT, TEXT[], TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_sl5_bonus_preview(p_paket_id TEXT, p_id_soal TEXT[], p_action TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket TEXT := btrim(COALESCE(p_paket_id, ''));
    v_res   JSONB;
    v_ids   UUID[];
    v_calc  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    v_res := public._sl5_bonus_resolve(v_paket, p_id_soal, p_action);
    IF NOT COALESCE((v_res ->> 'ok')::boolean, FALSE) THEN
        RETURN v_res;
    END IF;
    SELECT ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(v_res -> 'question_ids') AS t(x)) INTO v_ids;
    IF v_res ->> 'action' = 'GRANT' THEN
        v_calc := public._sl5_scoring_compute(v_paket, v_ids, '{}'::uuid[]);
    ELSE
        v_calc := public._sl5_scoring_compute(v_paket, '{}'::uuid[], v_ids);
    END IF;
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    RETURN v_calc
        || public._sl5_scoring_context(v_paket)
        || jsonb_build_object(
            'scope', v_res ->> 'scope',
            'action', v_res ->> 'action',
            'id_soal', v_res -> 'id_soal',
            'question_ids', v_res -> 'question_ids',
            'bonus_policy', 'FULL_ITEM_CREDIT_ALL_ASSIGNED',
            'bonus_policy_note', 'Default teknis: seluruh peserta yang mendapat soal tersebut menerima poin penuh butir (salah, kosong maupun benar), tanpa poin ganda, penyebut total tetap, tidak pernah mengurangi nilai.',
            'preview_sha256', public._sl5_scoring_preview_sha(v_res ->> 'scope', v_calc ->> 'fingerprint_sha256'),
            'read_only', TRUE,
            'results_modified', FALSE,
            'server_now', now()
        );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_bonus_preview(TEXT, TEXT[], TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_bonus_preview(TEXT, TEXT[], TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_bonus_commit(
    p_paket_id TEXT,
    p_id_soal TEXT[],
    p_action TEXT,
    p_expected_preview_sha256 TEXT,
    p_reason TEXT,
    p_max_items INT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket    TEXT := btrim(COALESCE(p_paket_id, ''));
    v_expected TEXT := lower(btrim(COALESCE(p_expected_preview_sha256, '')));
    v_reason   TEXT := left(btrim(COALESCE(p_reason, '')), 500);
    v_role     TEXT := public.current_app_role();
    v_existing UUID;
    v_res      JSONB;
    v_ids      UUID[];
    v_calc     JSONB;
    v_sha      TEXT;
    v_run_id   UUID;
    v_mapel    TEXT;
    v_qid      UUID;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    IF length(v_reason) < 3 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_REASON_REQUIRED');
    END IF;
    IF v_expected !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    -- Lock order (deadlock-safe): the selected question rows FOR KEY SHARE (needed by the decision FK) BEFORE the
    -- exclusive scoring lock, so a concurrent LCR commit (question FOR UPDATE -> attempt FK) can never wait on this
    -- transaction while this transaction waits on a finalization holding that attempt.
    PERFORM 1 FROM public.questions q
    WHERE q.paket_id = v_paket AND q.id_soal = ANY (COALESCE(p_id_soal, '{}'::text[]))
    ORDER BY q.id
    FOR KEY SHARE;

    -- Serializes against every finalization (shared lock) and every other scoring commit of this package.
    PERFORM pg_advisory_xact_lock(hashtextextended('mas_scoring:' || v_paket, 0));

    SELECT r.id INTO v_existing FROM public.score_reassessment_runs r
    WHERE r.paket_id = v_paket AND r.preview_sha256 = v_expected;
    IF FOUND THEN
        RETURN public._sl5_scoring_run_summary(v_existing) || jsonb_build_object('idempotent_replay', TRUE);
    END IF;

    v_res := public._sl5_bonus_resolve(v_paket, p_id_soal, p_action);
    IF NOT COALESCE((v_res ->> 'ok')::boolean, FALSE) THEN
        RETURN v_res;
    END IF;
    SELECT ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(v_res -> 'question_ids') AS t(x)) INTO v_ids;
    IF v_res ->> 'action' = 'GRANT' THEN
        v_calc := public._sl5_scoring_compute(v_paket, v_ids, '{}'::uuid[]);
    ELSE
        v_calc := public._sl5_scoring_compute(v_paket, '{}'::uuid[], v_ids);
    END IF;
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    v_sha := public._sl5_scoring_preview_sha(v_res ->> 'scope', v_calc ->> 'fingerprint_sha256');
    IF v_sha IS DISTINCT FROM v_expected THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'REASSESSMENT_PREVIEW_STALE', 'current_preview_sha256', v_sha);
    END IF;

    -- The run (items precomputed under the new bonus state) and the versioned decisions are written in ONE transaction
    -- while the package scoring lock is held, so no reader or finalization can observe one without the other.
    v_run_id := public._sl5_scoring_create_run(
        v_paket,
        CASE WHEN v_res ->> 'action' = 'GRANT' THEN 'BONUS_GRANT' ELSE 'BONUS_REVOKE' END,
        v_sha, v_calc, v_reason, v_ids, p_max_items
    );

    SELECT btrim(qp.mapel) INTO v_mapel FROM public.question_packages qp WHERE qp.paket_id = v_paket;
    FOREACH v_qid IN ARRAY v_ids LOOP
        INSERT INTO public.question_bonus_decisions (
            question_id, paket_id, id_soal, subject_mapel, version_no, action, policy, reason, preview_sha256,
            run_id, actor_user_id, actor_role
        )
        SELECT q.id, q.paket_id, q.id_soal, v_mapel,
               COALESCE((SELECT max(d.version_no) FROM public.question_bonus_decisions d WHERE d.question_id = q.id), 0) + 1,
               v_res ->> 'action', 'FULL_ITEM_CREDIT_ALL_ASSIGNED', v_reason, v_sha,
               v_run_id, (SELECT auth.uid()), CASE WHEN v_role = 'ADMIN' THEN 'ADMIN' ELSE 'GURU' END
        FROM public.questions q
        WHERE q.id = v_qid;
    END LOOP;

    RETURN public._sl5_scoring_run_summary(v_run_id)
        || jsonb_build_object(
            'idempotent_replay', FALSE,
            'bonus_action', v_res ->> 'action',
            'id_soal', v_res -> 'id_soal',
            'bonus_policy', 'FULL_ITEM_CREDIT_ALL_ASSIGNED',
            'student_notices_created', 0
        );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_bonus_commit(TEXT, TEXT[], TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_bonus_commit(TEXT, TEXT[], TEXT, TEXT, TEXT, INT) TO authenticated;

-- "Riwayat Penilaian": versioned bonus decisions and reassessment runs of a package (staff, subject-scoped).
CREATE OR REPLACE FUNCTION public.rpc_sl5_scoring_history(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket TEXT := btrim(COALESCE(p_paket_id, ''));
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF (SELECT auth.uid()) IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    RETURN jsonb_build_object(
        'ok', TRUE,
        'paket_id', v_paket,
        'bonus_decisions', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'decision_id', d.id, 'id_soal', d.id_soal, 'version_no', d.version_no, 'action', d.action,
                       'policy', d.policy, 'reason', d.reason, 'actor_role', d.actor_role, 'created_at', d.created_at
                   ) ORDER BY d.created_at DESC, d.id_soal)
            FROM (SELECT * FROM public.question_bonus_decisions WHERE paket_id = v_paket ORDER BY created_at DESC LIMIT 200) d
        ), '[]'::jsonb),
        'runs', COALESCE((
            SELECT jsonb_agg(public._sl5_scoring_run_summary(r.id) ORDER BY r.created_at DESC)
            FROM (SELECT id, created_at FROM public.score_reassessment_runs WHERE paket_id = v_paket ORDER BY created_at DESC LIMIT 100) r
        ), '[]'::jsonb),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_scoring_history(TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_scoring_history(TEXT) TO authenticated;

-- Score versions of one result (original grading + every reviewed reassessment), staff subject-scoped.
CREATE OR REPLACE FUNCTION public.rpc_sl5_result_score_versions(p_result_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_paket TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    SELECT v.paket_id INTO v_paket FROM public.exam_result_score_versions v WHERE v.result_id = p_result_id LIMIT 1;
    IF v_paket IS NULL THEN
        SELECT er.paket_id INTO v_paket FROM public.exam_results er WHERE er.id = p_result_id;
    END IF;
    IF (SELECT auth.uid()) IS NULL OR v_paket IS NULL OR NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    RETURN jsonb_build_object(
        'ok', TRUE,
        'result_id', p_result_id,
        'versions', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'version_no', v.version_no, 'source', v.source, 'nilai', v.nilai, 'jumlah_benar', v.jumlah_benar,
                       'jumlah_salah', v.jumlah_salah, 'tidak_dijawab', v.tidak_dijawab, 'earned_points', v.earned_points,
                       'total_points', v.total_points, 'bonus_question_ids', to_jsonb(v.bonus_question_ids), 'run_id', v.run_id,
                       'actor_role', v.actor_role, 'reason', v.reason, 'created_at', v.created_at
                   ) ORDER BY v.version_no)
            FROM public.exam_result_score_versions v
            WHERE v.result_id = p_result_id
        ), '[]'::jsonb),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_result_score_versions(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_result_score_versions(UUID) TO authenticated;

-- ============================================================================
-- 8. Reference-aware deletion guard (questions): never destroy answer / grading / revision / bonus evidence
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_sl5_question_delete_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF EXISTS (
           SELECT 1
           FROM public.exam_answers a
           JOIN public.exam_attempts ea ON ea.id = a.attempt_id
           WHERE ea.paket_id = OLD.paket_id
             AND a.id_soal = OLD.id_soal
       )
       OR EXISTS (SELECT 1 FROM public.exam_result_item_evidence e WHERE e.question_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.question_revisions r WHERE r.question_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.question_bonus_decisions d WHERE d.question_id = OLD.id)
    THEN
        RAISE EXCEPTION 'Soal "%" pada paket "%" memiliki jawaban, nilai, revisi atau keputusan bonus peserta; gunakan arsip non-destruktif, bukan hapus.', OLD.id_soal, OLD.paket_id
            USING ERRCODE = '23503';
    END IF;
    RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_sl5_question_delete_evidence_guard() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl5_question_delete_evidence_guard ON public.questions;
CREATE TRIGGER trg_sl5_question_delete_evidence_guard
    BEFORE DELETE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_sl5_question_delete_evidence_guard();

-- ============================================================================
-- 9. F30 — neutral, durable, persistent student notices for EVERY material live revision
-- ============================================================================
-- reassessment_status now distinguishes an answer-key correction of finalized answers (explicit reviewed
-- reassessment available, never automatic) from option meaning changes (academic owner policy, fail closed).
DO $$
DECLARE
    v_name TEXT;
BEGIN
    FOR v_name IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.question_revisions'::regclass
          AND c.contype = 'c'
          AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%reassessment_status%'
    LOOP
        EXECUTE format('ALTER TABLE public.question_revisions DROP CONSTRAINT %I', v_name);
    END LOOP;
END;
$$;

ALTER TABLE public.question_revisions
    ADD CONSTRAINT question_revisions_reassessment_status_check
    CHECK (reassessment_status IN ('NOT_REQUIRED', 'OWNER_POLICY_DECISION_REQUIRED', 'REVIEWED_REASSESSMENT_AVAILABLE'));

-- Durable resolution state: ACKNOWLEDGED ("Baik, saya mengerti") and DISMISSED (X) are distinct and mutually exclusive.
ALTER TABLE public.question_revision_notices
    ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS client_resolved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resolution_channel TEXT;

ALTER TABLE public.question_revision_notices
    ADD CONSTRAINT question_revision_notices_single_resolution_check
    CHECK (acknowledged_at IS NULL OR dismissed_at IS NULL);

ALTER TABLE public.question_revision_notices
    ADD CONSTRAINT question_revision_notices_resolution_channel_check
    CHECK (resolution_channel IS NULL OR resolution_channel IN ('ONLINE', 'OFFLINE_QUEUE'));

-- Neutral student-facing notice body (identical for every revision kind; never discloses keys or the kind of change).
CREATE OR REPLACE FUNCTION public._sl5_neutral_notice_json(p_n public.question_revision_notices)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'notice_id', p_n.id,
        'id_soal', p_n.id_soal,
        'display_number', p_n.display_number,
        'title', 'Pembaruan soal',
        'body', 'Terdapat pembaruan pada soal nomor ' || p_n.display_number::text || '. Jawaban Anda tetap tersimpan.',
        'created_at', p_n.created_at,
        'state', CASE
            WHEN p_n.acknowledged_at IS NOT NULL THEN 'ACKNOWLEDGED'
            WHEN p_n.dismissed_at IS NOT NULL THEN 'DISMISSED'
            ELSE 'UNRESOLVED'
        END,
        'resolved', p_n.acknowledged_at IS NOT NULL OR p_n.dismissed_at IS NOT NULL,
        'acknowledged', p_n.acknowledged_at IS NOT NULL,
        'acknowledged_at', p_n.acknowledged_at,
        'dismissed_at', p_n.dismissed_at,
        'answers_preserved', TRUE
    );
$$;

REVOKE ALL ON FUNCTION public._sl5_neutral_notice_json(public.question_revision_notices) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_preview_question_revision(
    p_paket_id TEXT,
    p_id_soal TEXT,
    p_expected_content_sha256 TEXT,
    p_new JSONB,
    p_option_semantics JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid          UUID := (SELECT auth.uid());
    v_q            public.questions%ROWTYPE;
    v_mapel        TEXT;
    v_calc         JSONB;
    v_letters      TEXT[];
    v_visible      BOOLEAN;
    v_inprog       INT;
    v_final        INT;
    v_rooms        INT;
    v_hits_ip      INT;
    v_hits_fin     INT;
    v_answered_fin INT;
    v_unsafe       TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR NOT public.can_manage_exam_content_for_package(p_paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;

    SELECT * INTO v_q FROM public.questions q
    WHERE q.paket_id = btrim(p_paket_id) AND q.id_soal = btrim(COALESCE(p_id_soal, '')) AND q.archived_at IS NULL;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_QUESTION_NOT_FOUND');
    END IF;

    IF public._sl5_question_content_sha256(v_q) IS DISTINCT FROM lower(btrim(COALESCE(p_expected_content_sha256, ''))) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_REVISION_CONFLICT',
                                  'current_content_sha256', public._sl5_question_content_sha256(v_q));
    END IF;

    v_calc := public._sl5_lcr_compute_revision(v_q, p_new, p_option_semantics);
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    v_unsafe := public._sl5_question_unsafe_field(v_q, p_new);
    IF v_unsafe IS NOT NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_CONTENT_UNSAFE', 'field', v_unsafe);
    END IF;

    SELECT btrim(qp.mapel) INTO v_mapel FROM public.question_packages qp WHERE qp.paket_id = v_q.paket_id;
    SELECT ARRAY(SELECT jsonb_array_elements_text(v_calc -> 'review_letters')) INTO v_letters;
    v_visible := jsonb_array_length(v_calc -> 'visible_parts_changed') > 0;

    SELECT count(*) FILTER (WHERE ea.status = 'IN_PROGRESS'),
           count(*) FILTER (WHERE ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')),
           count(DISTINCT (ea.sesi_id, ea.ruang_id)) FILTER (WHERE ea.status = 'IN_PROGRESS')
      INTO v_inprog, v_final, v_rooms
    FROM public.exam_attempts ea WHERE ea.paket_id = v_q.paket_id;

    SELECT count(*) FILTER (WHERE ea.status = 'IN_PROGRESS' AND public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters)),
           count(*) FILTER (WHERE ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters)),
           count(*) FILTER (WHERE ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-'))
      INTO v_hits_ip, v_hits_fin, v_answered_fin
    FROM public.exam_answers a
    JOIN public.exam_attempts ea ON ea.id = a.attempt_id
    WHERE ea.paket_id = v_q.paket_id AND a.id_soal = v_q.id_soal;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'estimate', TRUE,
        'paket_id', v_q.paket_id,
        'id_soal', v_q.id_soal,
        'subject_mapel', v_mapel,
        'change_kind', v_calc ->> 'change_kind',
        'visible_parts_changed', v_calc -> 'visible_parts_changed',
        'option_changes', v_calc -> 'option_changes',
        'answer_key_changed', (v_calc ->> 'answer_key_changed')::boolean,
        'exam_active', v_inprog > 0,
        'estimated_in_progress_attempts', v_inprog,
        'estimated_finalized_attempts', v_final,
        'estimated_rooms', v_rooms,
        -- F30: every material revision (visible and/or answer key) notifies every affected IN_PROGRESS attempt.
        'estimated_student_notices', CASE WHEN v_q.status = 'AKTIF' AND (v_calc ->> 'change_kind') <> 'NO_CHANGE' THEN v_inprog ELSE 0 END,
        'student_notice_title', 'Pembaruan soal',
        'student_notice_template', 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.',
        'estimated_in_progress_answers_to_review', v_hits_ip,
        'estimated_finalized_answers_to_review', v_hits_fin,
        'estimated_finalized_answers_affected_by_key_change',
            CASE WHEN (v_calc ->> 'answer_key_changed')::boolean THEN v_answered_fin ELSE 0 END,
        'answers_preserved', TRUE,
        'results_modified', FALSE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_preview_question_revision(TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_preview_question_revision(TEXT, TEXT, TEXT, JSONB, JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_commit_question_revision(
    p_paket_id TEXT,
    p_id_soal TEXT,
    p_expected_content_sha256 TEXT,
    p_new JSONB,
    p_option_semantics JSONB,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_role        TEXT := public.current_app_role();
    v_reason      TEXT := left(btrim(COALESCE(p_reason, '')), 500);
    v_q           public.questions%ROWTYPE;
    v_q_new       public.questions%ROWTYPE;
    v_mapel       TEXT;
    v_calc        JSONB;
    v_new         JSONB;
    v_letters     TEXT[];
    v_parts       TEXT[];
    v_visible     BOOLEAN;
    v_key_changed BOOLEAN;
    v_rev_no      INT;
    v_rev_id      UUID := gen_random_uuid();
    v_prev_sha    TEXT;
    v_new_sha     TEXT;
    v_att         RECORD;
    v_room        RECORD;
    v_display     INT;
    v_notice_id   UUID;
    v_inprog      INT := 0;
    v_final       INT := 0;
    v_notices     INT := 0;
    v_staff       INT := 0;
    v_flagged     INT := 0;
    v_reassess    TEXT := 'NOT_REQUIRED';
    v_lock_key    TEXT;
    v_locked      INT := 0;
    v_wanted      INT := 0;
    v_unsafe      TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL OR NOT public.can_manage_exam_content_for_package(p_paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;
    IF v_reason = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_REASON_REQUIRED');
    END IF;

    -- Serialize concurrent corrections of the same question and validate the optimistic-concurrency token.
    SELECT * INTO v_q FROM public.questions q
    WHERE q.paket_id = btrim(p_paket_id) AND q.id_soal = btrim(COALESCE(p_id_soal, '')) AND q.archived_at IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_QUESTION_NOT_FOUND');
    END IF;

    v_prev_sha := public._sl5_question_content_sha256(v_q);
    IF v_prev_sha IS DISTINCT FROM lower(btrim(COALESCE(p_expected_content_sha256, ''))) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_REVISION_CONFLICT', 'current_content_sha256', v_prev_sha);
    END IF;

    v_calc := public._sl5_lcr_compute_revision(v_q, p_new, p_option_semantics);
    IF NOT COALESCE((v_calc ->> 'ok')::boolean, FALSE) THEN
        RETURN v_calc;
    END IF;
    IF v_calc ->> 'change_kind' = 'NO_CHANGE' THEN
        RETURN jsonb_build_object('ok', TRUE, 'no_change', TRUE, 'content_sha256', v_prev_sha);
    END IF;
    -- Stored-content safety (section 7): only fields actually changed by this revision are evaluated.
    v_unsafe := public._sl5_question_unsafe_field(v_q, p_new);
    IF v_unsafe IS NOT NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_CONTENT_UNSAFE', 'field', v_unsafe);
    END IF;

    v_new := v_calc -> 'new';

    -- Race-safe shared-reference protection: every referenced asset row is locked FOR KEY SHARE. A concurrent
    -- retirement (FOR UPDATE + DELETE) either waits for this commit and then sees the new reference, or has already
    -- removed the asset, in which case this revision is rejected instead of publishing a dangling reference.
    FOR v_lock_key IN
        SELECT ema.object_key
        FROM public.exam_media_assets ema
        WHERE ema.paket_id = v_q.paket_id
          AND ema.object_key IN (SELECT jsonb_array_elements_text(v_new -> 'media_keys'))
        FOR KEY SHARE
    LOOP
        v_locked := v_locked + 1;
    END LOOP;
    SELECT count(DISTINCT k.key) INTO v_wanted FROM jsonb_array_elements_text(v_new -> 'media_keys') AS k(key);
    IF v_locked <> v_wanted THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_MEDIA_REFERENCE_INVALID');
    END IF;
    SELECT ARRAY(SELECT jsonb_array_elements_text(v_calc -> 'review_letters')) INTO v_letters;
    SELECT ARRAY(SELECT jsonb_array_elements_text(v_calc -> 'visible_parts_changed')) INTO v_parts;
    v_visible := cardinality(v_parts) > 0;
    v_key_changed := COALESCE((v_calc ->> 'answer_key_changed')::boolean, FALSE);
    SELECT btrim(qp.mapel) INTO v_mapel FROM public.question_packages qp WHERE qp.paket_id = v_q.paket_id;

    -- Single atomic content publication (a partially published revision is never visible). The historical
    -- active-exam Bank Soal lock admits this one update through a transaction-scoped capability (see below).
    INSERT INTO public.sl5_lcr_write_grants (tx_xid8, question_id, preserve_updated_at)
    -- F30: student-visible questions.updated_at is preserved for EVERY LCR revision kind (no kind-specific signal);
    -- revision existence is conveyed solely by the neutral notice.
    VALUES (pg_current_xact_id(), v_q.id, TRUE)
    ON CONFLICT (tx_xid8, question_id) DO UPDATE SET preserve_updated_at = EXCLUDED.preserve_updated_at;

    UPDATE public.questions
    SET pertanyaan_html = v_new ->> 'pertanyaan_html',
        opsi_a = v_new ->> 'opsi_a',
        opsi_b = v_new ->> 'opsi_b',
        opsi_c = v_new ->> 'opsi_c',
        opsi_d = v_new ->> 'opsi_d',
        opsi_e = v_new ->> 'opsi_e',
        kunci_jawaban = v_new ->> 'kunci_jawaban',
        media_keys = v_new -> 'media_keys'
    WHERE id = v_q.id
    RETURNING * INTO v_q_new;

    DELETE FROM public.sl5_lcr_write_grants
    WHERE tx_xid8 = pg_current_xact_id() AND question_id = v_q.id;

    v_new_sha := public._sl5_question_content_sha256(v_q_new);

    SELECT COALESCE(max(qr.revision_no), 0) + 1 INTO v_rev_no FROM public.question_revisions qr WHERE qr.question_id = v_q.id;
    SELECT count(*) FILTER (WHERE ea.status = 'IN_PROGRESS'),
           count(*) FILTER (WHERE ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT'))
      INTO v_inprog, v_final
    FROM public.exam_attempts ea WHERE ea.paket_id = v_q.paket_id;

    -- Option meaning changes affecting finalized answers stay an explicit academic policy decision (fail closed);
    -- a pure answer-key correction of finalized answers is eligible for the explicit reviewed reassessment workflow.
    IF EXISTS (
        SELECT 1 FROM public.exam_answers a JOIN public.exam_attempts ea ON ea.id = a.attempt_id
        WHERE ea.paket_id = v_q.paket_id AND a.id_soal = v_q.id_soal
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-')
          AND public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters)
    ) THEN
        v_reassess := 'OWNER_POLICY_DECISION_REQUIRED';
    ELSIF v_key_changed AND EXISTS (
        SELECT 1 FROM public.exam_answers a JOIN public.exam_attempts ea ON ea.id = a.attempt_id
        WHERE ea.paket_id = v_q.paket_id AND a.id_soal = v_q.id_soal
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-')
    ) THEN
        v_reassess := 'REVIEWED_REASSESSMENT_AVAILABLE';
    END IF;

    INSERT INTO public.question_revisions (
        id, question_id, paket_id, id_soal, subject_mapel, revision_no, previous_content_sha256, new_content_sha256,
        change_kind, visible_parts_changed, option_changes, answer_key_changed, previous_snapshot, new_snapshot, reason,
        actor_user_id, actor_role, exam_active_at_commit, affected_in_progress_attempts, affected_finalized_attempts,
        reassessment_status
    )
    VALUES (
        v_rev_id, v_q.id, v_q.paket_id, v_q.id_soal, v_mapel, v_rev_no, v_prev_sha, v_new_sha,
        v_calc ->> 'change_kind', v_parts, v_calc -> 'option_changes', v_key_changed,
        public._sl5_question_content_json(v_q), public._sl5_question_content_json(v_q_new), v_reason,
        v_uid, CASE WHEN v_role = 'ADMIN' THEN 'ADMIN' ELSE 'GURU' END, v_inprog > 0, v_inprog, v_final,
        v_reassess
    );

    -- Answer preservation: originals are never rewritten or remapped; affected answers are flagged for review.
    INSERT INTO public.question_revision_answer_reviews (
        revision_id, attempt_id, id_soal, preserved_legacy_answer, preserved_answer_revision, attempt_status_at_commit, review_reason
    )
    SELECT v_rev_id, a.attempt_id, a.id_soal, a.legacy_answer, a.revision, ea.status,
           CASE
               WHEN public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters)
                   THEN 'OPTION_REMOVED_OR_MEANING_CHANGED'
               ELSE 'ANSWER_KEY_CHANGED_AFTER_FINALIZATION'
           END
    FROM public.exam_answers a
    JOIN public.exam_attempts ea ON ea.id = a.attempt_id
    WHERE ea.paket_id = v_q.paket_id
      AND a.id_soal = v_q.id_soal
      AND (
          public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters)
          OR (v_key_changed AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-'))
      )
    ON CONFLICT (revision_id, attempt_id, id_soal) DO NOTHING;
    GET DIAGNOSTICS v_flagged = ROW_COUNT;

    -- F30: every committed MATERIAL revision (visible content and/or answer key; NO_CHANGE returned earlier) notifies
    -- every affected IN_PROGRESS attempt exactly once (unique per revision+attempt) with a NEUTRAL payload.
    IF (v_calc ->> 'change_kind') <> 'NO_CHANGE' THEN
        FOR v_att IN
            SELECT ea.id, ea.sesi_id, ea.ruang_id, ea.question_seed
            FROM public.exam_attempts ea
            WHERE ea.paket_id = v_q.paket_id AND ea.status = 'IN_PROGRESS'
            ORDER BY ea.id
        LOOP
            v_display := public._sl5_lcr_display_number(v_att.question_seed, v_q.paket_id, v_q.id_soal);
            CONTINUE WHEN v_display IS NULL;
            v_notice_id := NULL;
            INSERT INTO public.question_revision_notices (revision_id, attempt_id, id_soal, display_number)
            VALUES (v_rev_id, v_att.id, v_q.id_soal, v_display)
            ON CONFLICT (revision_id, attempt_id) DO NOTHING
            RETURNING id INTO v_notice_id;
            CONTINUE WHEN v_notice_id IS NULL;
            v_notices := v_notices + 1;
            PERFORM public._dispatch_realtime_delta(
                'attempt_control:' || v_att.id::text,
                'question_revised',
                v_att.sesi_id,
                v_att.ruang_id,
                v_att.id,
                jsonb_build_object(
                    'notice_id', v_notice_id,
                    'id_soal', v_q.id_soal,
                    'display_number', v_display,
                    'title', 'Pembaruan soal',
                    'body', 'Terdapat pembaruan pada soal nomor ' || v_display::text || '. Jawaban Anda tetap tersimpan.',
                    'answers_preserved', TRUE
                )
            );
        END LOOP;
    END IF;

    -- Staff-only, non-disclosing room events (no question content, no answer key).
    FOR v_room IN
        SELECT ea.sesi_id, ea.ruang_id, count(*)::int AS n
        FROM public.exam_attempts ea
        WHERE ea.paket_id = v_q.paket_id AND ea.status = 'IN_PROGRESS' AND ea.sesi_id IS NOT NULL AND ea.ruang_id IS NOT NULL
        GROUP BY ea.sesi_id, ea.ruang_id
        ORDER BY ea.sesi_id, ea.ruang_id
    LOOP
        PERFORM public._dispatch_realtime_delta(
            'exam_session:' || v_room.sesi_id || ':' || v_room.ruang_id,
            'question_revised_staff',
            v_room.sesi_id,
            v_room.ruang_id,
            NULL,
            jsonb_build_object(
                'revision_id', v_rev_id,
                'paket_id', v_q.paket_id,
                'id_soal', v_q.id_soal,
                'revision_no', v_rev_no,
                'affected_in_room', v_room.n,
                'notice_title', 'Pembaruan soal'
            )
        );
        v_staff := v_staff + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'no_change', FALSE,
        'revision_id', v_rev_id,
        'revision_no', v_rev_no,
        'paket_id', v_q.paket_id,
        'id_soal', v_q.id_soal,
        'subject_mapel', v_mapel,
        'change_kind', v_calc ->> 'change_kind',
        'visible_parts_changed', to_jsonb(v_parts),
        'option_changes', v_calc -> 'option_changes',
        'answer_key_changed', v_key_changed,
        'previous_content_sha256', v_prev_sha,
        'content_sha256', v_new_sha,
        'exam_active', v_inprog > 0,
        'verified_in_progress_attempts', v_inprog,
        'verified_finalized_attempts', v_final,
        'student_notices_created', v_notices,
        'staff_events_created', v_staff,
        'answers_flagged_for_review', v_flagged,
        'reassessment_status', v_reassess,
        'answers_preserved', TRUE,
        'results_modified', FALSE,
        'timers_modified', FALSE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_commit_question_revision(TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_commit_question_revision(TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) TO authenticated;

-- Student: own notices, durable queue (unresolved first, never dropped), truthful "retrieved by client".
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_my_revision_notices(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sid        TEXT := public.current_student_id();
    v_owner      TEXT;
    v_out        JSONB;
    v_total      INT;
    v_unresolved INT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_sid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT ea.id_siswa INTO v_owner FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND OR v_owner IS DISTINCT FROM v_sid THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    UPDATE public.question_revision_notices n
    SET first_retrieved_at = now()
    WHERE n.attempt_id = p_attempt_id AND n.first_retrieved_at IS NULL;

    SELECT count(*)::int,
           count(*) FILTER (WHERE n.acknowledged_at IS NULL AND n.dismissed_at IS NULL)::int
      INTO v_total, v_unresolved
    FROM public.question_revision_notices n
    WHERE n.attempt_id = p_attempt_id;

    SELECT COALESCE(jsonb_agg(public._sl5_neutral_notice_json(x.nrow) ORDER BY x.created_at, x.id), '[]'::jsonb)
      INTO v_out
    FROM (
        SELECT n AS nrow, n.created_at, n.id
        FROM public.question_revision_notices n
        WHERE n.attempt_id = p_attempt_id
        ORDER BY (n.acknowledged_at IS NULL AND n.dismissed_at IS NULL) DESC, n.created_at DESC, n.id
        LIMIT 500
    ) x;

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'notices', v_out,
        'total', v_total,
        'unresolved_count', v_unresolved,
        'truncated', v_total > 500,
        'answers_preserved', TRUE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_my_revision_notices(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_my_revision_notices(UUID) TO authenticated;

-- Student: batch resolution (online or offline-queued replay). First resolution wins; replays and conflicting later
-- resolutions are idempotent no-ops reported truthfully. Never touches answers, timers or attempt status.
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_resolve_revision_notices(p_attempt_id UUID, p_items JSONB)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sid      TEXT := public.current_student_id();
    v_owner    TEXT;
    v_item     JSONB;
    v_id       UUID;
    v_kind     TEXT;
    v_channel  TEXT;
    v_client   TIMESTAMPTZ;
    v_n        public.question_revision_notices%ROWTYPE;
    v_prev     TEXT;
    v_results  JSONB := '[]'::jsonb;
    v_applied  INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_sid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT ea.id_siswa INTO v_owner FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND OR v_owner IS DISTINCT FROM v_sid THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'Daftar penyelesaian pemberitahuan tidak valid' USING ERRCODE = '22023';
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
        IF jsonb_typeof(v_item) <> 'object'
           OR COALESCE(v_item ->> 'notice_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR COALESCE(v_item ->> 'resolution', '') NOT IN ('ACKNOWLEDGED', 'DISMISSED')
        THEN
            RAISE EXCEPTION 'Format penyelesaian pemberitahuan tidak valid' USING ERRCODE = '22023';
        END IF;
        v_id := (v_item ->> 'notice_id')::uuid;
        v_kind := v_item ->> 'resolution';
        v_channel := CASE WHEN v_item ->> 'channel' = 'OFFLINE_QUEUE' THEN 'OFFLINE_QUEUE' ELSE 'ONLINE' END;
        v_client := NULL;
        IF COALESCE(v_item ->> 'client_resolved_at', '') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$' THEN
            BEGIN
                v_client := (v_item ->> 'client_resolved_at')::timestamptz;
            EXCEPTION WHEN others THEN
                v_client := NULL;
            END;
        END IF;

        SELECT * INTO v_n FROM public.question_revision_notices n
        WHERE n.id = v_id AND n.attempt_id = p_attempt_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
        END IF;
        -- Client clocks are recorded only when plausible (never trusted as the authoritative resolution time).
        IF v_client IS NOT NULL AND (v_client < v_n.created_at - interval '5 minutes' OR v_client > now() + interval '5 minutes') THEN
            v_client := NULL;
        END IF;

        v_prev := CASE
            WHEN v_n.acknowledged_at IS NOT NULL THEN 'ACKNOWLEDGED'
            WHEN v_n.dismissed_at IS NOT NULL THEN 'DISMISSED'
            ELSE NULL
        END;
        IF v_prev IS NULL THEN
            UPDATE public.question_revision_notices
            SET acknowledged_at = CASE WHEN v_kind = 'ACKNOWLEDGED' THEN now() ELSE NULL END,
                dismissed_at = CASE WHEN v_kind = 'DISMISSED' THEN now() ELSE NULL END,
                first_retrieved_at = COALESCE(first_retrieved_at, now()),
                client_resolved_at = v_client,
                resolution_channel = v_channel
            WHERE id = v_n.id
            RETURNING * INTO v_n;
            v_applied := v_applied + 1;
        END IF;
        v_results := v_results || jsonb_build_array(
            public._sl5_neutral_notice_json(v_n)
            || jsonb_build_object(
                'requested_resolution', v_kind,
                'idempotent_replay', v_prev IS NOT NULL,
                'conflicting_request_ignored', v_prev IS NOT NULL AND v_prev <> v_kind
            )
        );
    END LOOP;

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'results', v_results,
        'applied', v_applied,
        'unresolved_count', (
            SELECT count(*) FROM public.question_revision_notices n
            WHERE n.attempt_id = p_attempt_id AND n.acknowledged_at IS NULL AND n.dismissed_at IS NULL
        ),
        'answers_preserved', TRUE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_resolve_revision_notices(UUID, JSONB) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_resolve_revision_notices(UUID, JSONB) TO authenticated;

-- Backward-compatible single acknowledgement ("Baik, saya mengerti"); never overrides an earlier dismissal.
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(p_notice_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sid    TEXT := public.current_student_id();
    v_n      public.question_revision_notices%ROWTYPE;
    v_owner  TEXT;
    v_replay BOOLEAN;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_sid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_n FROM public.question_revision_notices n WHERE n.id = p_notice_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT ea.id_siswa INTO v_owner FROM public.exam_attempts ea WHERE ea.id = v_n.attempt_id;
    IF v_owner IS DISTINCT FROM v_sid THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    v_replay := v_n.acknowledged_at IS NOT NULL OR v_n.dismissed_at IS NOT NULL;
    IF NOT v_replay THEN
        UPDATE public.question_revision_notices
        SET acknowledged_at = now(),
            first_retrieved_at = COALESCE(first_retrieved_at, now()),
            resolution_channel = 'ONLINE'
        WHERE id = v_n.id
        RETURNING * INTO v_n;
    END IF;
    RETURN jsonb_build_object(
        'acknowledged', v_n.acknowledged_at IS NOT NULL,
        'notice_id', v_n.id,
        'acknowledged_at', v_n.acknowledged_at,
        'dismissed_at', v_n.dismissed_at,
        'state', CASE WHEN v_n.acknowledged_at IS NOT NULL THEN 'ACKNOWLEDGED' ELSE 'DISMISSED' END,
        'idempotent_replay', v_replay
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(UUID) TO authenticated;

-- Staff: truthful delivery monitoring. created / retrieved-by-client / acknowledged / dismissed / unresolved are
-- distinct facts. Subject staff and Admin see the revision kind; proctors see neutral counts for their rooms only.
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_revision_delivery_status(p_revision_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
    v_rev  public.question_revisions%ROWTYPE;
    v_full BOOLEAN;
    v_rows JSONB;
    v_tot  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_rev FROM public.question_revisions qr WHERE qr.id = p_revision_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_REVISION_NOT_FOUND');
    END IF;
    v_full := public.can_manage_exam_content_for_package(v_rev.paket_id);
    IF NOT v_full AND v_role <> 'PENGAWAS' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;

    SELECT jsonb_build_object(
               'notices', count(*),
               'retrieved_by_client', count(*) FILTER (WHERE x.first_retrieved_at IS NOT NULL),
               'acknowledged_by_student', count(*) FILTER (WHERE x.acknowledged_at IS NOT NULL),
               'dismissed_by_student', count(*) FILTER (WHERE x.dismissed_at IS NOT NULL),
               'unresolved', count(*) FILTER (WHERE x.acknowledged_at IS NULL AND x.dismissed_at IS NULL),
               'pending_acknowledgement', count(*) FILTER (WHERE x.acknowledged_at IS NULL)
           ),
           COALESCE(jsonb_agg(jsonb_build_object(
               'attempt_id', x.attempt_id,
               'id_siswa', x.id_siswa,
               'ruang_id', x.ruang_id,
               'display_number', x.display_number,
               'created_at', x.created_at,
               'first_retrieved_at', x.first_retrieved_at,
               'acknowledged_at', x.acknowledged_at,
               'dismissed_at', x.dismissed_at,
               'state', CASE
                   WHEN x.acknowledged_at IS NOT NULL THEN 'ACKNOWLEDGED'
                   WHEN x.dismissed_at IS NOT NULL THEN 'DISMISSED'
                   WHEN x.first_retrieved_at IS NOT NULL THEN 'RETRIEVED'
                   ELSE 'CREATED'
               END
           ) ORDER BY x.id_siswa), '[]'::jsonb)
      INTO v_tot, v_rows
    FROM (
        SELECT n.attempt_id, n.display_number, n.created_at, n.first_retrieved_at, n.acknowledged_at, n.dismissed_at,
               ea.id_siswa, ea.ruang_id
        FROM public.question_revision_notices n
        JOIN public.exam_attempts ea ON ea.id = n.attempt_id
        WHERE n.revision_id = v_rev.id
          AND (v_full OR public.is_proctor_for_attempt(n.attempt_id))
        ORDER BY ea.id_siswa
        LIMIT 2000
    ) x;

    -- Proctors (no subject capability) never learn about revisions outside their rooms.
    IF NOT v_full AND COALESCE((v_tot ->> 'notices')::int, 0) = 0 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'revision_id', v_rev.id,
        'paket_id', v_rev.paket_id,
        'id_soal', v_rev.id_soal,
        'revision_no', v_rev.revision_no,
        'created_at', v_rev.created_at,
        'scope', CASE WHEN v_full THEN 'SUBJECT_OR_ADMIN' ELSE 'PROCTOR_ASSIGNED_ROOMS' END,
        'totals', v_tot,
        'rows', v_rows,
        'server_now', now()
    ) || CASE WHEN v_full THEN jsonb_build_object('change_kind', v_rev.change_kind) ELSE '{}'::jsonb END;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_revision_delivery_status(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_revision_delivery_status(UUID) TO authenticated;

-- Read-only per-revision summary kept for compatibility; execution goes through rpc_sl5_reassessment_* (F31).
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_reassessment_preview(p_revision_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid   UUID := (SELECT auth.uid());
    v_rev   public.question_revisions%ROWTYPE;
    v_jenis TEXT;
    v_old   TEXT;
    v_new   TEXT;
    v_out   JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_rev FROM public.question_revisions qr WHERE qr.id = p_revision_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_REVISION_NOT_FOUND');
    END IF;
    IF NOT public.can_manage_exam_content_for_package(v_rev.paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;
    v_jenis := v_rev.previous_snapshot ->> 'jenis_soal';
    v_old := public.normalize_answer_key(v_jenis, v_rev.previous_snapshot ->> 'kunci_jawaban');
    v_new := public.normalize_answer_key(v_jenis, v_rev.new_snapshot ->> 'kunci_jawaban');

    SELECT jsonb_build_object(
        'finalized_answers', count(*),
        'exact_match_previous_key', count(*) FILTER (WHERE public.normalize_answer_key(v_jenis, a.legacy_answer) = v_old),
        'exact_match_new_key', count(*) FILTER (WHERE public.normalize_answer_key(v_jenis, a.legacy_answer) = v_new),
        'exact_match_changed', count(*) FILTER (
            WHERE (public.normalize_answer_key(v_jenis, a.legacy_answer) = v_old)
                  IS DISTINCT FROM (public.normalize_answer_key(v_jenis, a.legacy_answer) = v_new)
        )
    )
    INTO v_out
    FROM public.exam_answers a
    JOIN public.exam_attempts ea ON ea.id = a.attempt_id
    WHERE ea.paket_id = v_rev.paket_id
      AND a.id_soal = v_rev.id_soal
      AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
      AND btrim(a.legacy_answer) NOT IN ('', '-');

    RETURN jsonb_build_object(
        'ok', TRUE,
        'revision_id', v_rev.id,
        'answer_key_changed', v_rev.answer_key_changed,
        'reassessment_status', v_rev.reassessment_status,
        'exact_match_summary', v_out,
        'policy_note', 'Ringkasan baca-saja. Penilaian ulang resmi dilakukan lewat pratinjau paket (rpc_sl5_reassessment_preview) lalu konfirmasi eksplisit; nilai tidak pernah diubah otomatis.',
        'reassessment_preview_path', '/api/scoring/reassessment/preview',
        'results_modified', FALSE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_reassessment_preview(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_reassessment_preview(UUID) TO authenticated;

-- ============================================================================
-- 10. F32 — authorization gap report for legitimate SL7 reconstruction (Admin, read-only, never fabricates)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_bank_soal_authorization_gaps()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'SCORING_SUBJECT_FORBIDDEN');
    END IF;
    RETURN jsonb_build_object(
        'ok', TRUE,
        'packages_without_resolvable_subject', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('paket_id', qp.paket_id, 'mapel', qp.mapel) ORDER BY qp.paket_id)
            FROM (SELECT * FROM public.question_packages
                  WHERE archived_at IS NULL AND btrim(COALESCE(mapel, '')) IN ('', '*')
                  ORDER BY paket_id LIMIT 500) qp
        ), '[]'::jsonb),
        'packages_without_assigned_teacher', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('paket_id', qp.paket_id, 'mapel', btrim(qp.mapel)) ORDER BY qp.paket_id)
            FROM (SELECT * FROM public.question_packages p
                  WHERE p.archived_at IS NULL
                    AND btrim(COALESCE(p.mapel, '')) NOT IN ('', '*')
                    AND NOT EXISTS (
                        SELECT 1 FROM public.proctors pr
                        WHERE pr.status = 'AKTIF' AND pr.is_teacher = TRUE AND pr.credential_state <> 'LOCKED'
                          AND EXISTS (SELECT 1 FROM unnest(COALESCE(pr.assigned_mapel, '{}'::text[])) AS m(mapel)
                                      WHERE upper(btrim(m.mapel)) = upper(btrim(p.mapel)))
                    )
                  ORDER BY p.paket_id LIMIT 500) qp
        ), '[]'::jsonb),
        'teachers_with_wildcard_assignment', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id_pengawas', pr.id_pengawas, 'nama', pr.nama) ORDER BY pr.id_pengawas)
            FROM (SELECT * FROM public.proctors
                  WHERE is_teacher = TRUE AND status = 'AKTIF' AND '*' = ANY (COALESCE(assigned_mapel, '{}'::text[]))
                  ORDER BY id_pengawas LIMIT 500) pr
        ), '[]'::jsonb),
        'teachers_without_exact_subject', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id_pengawas', pr.id_pengawas, 'nama', pr.nama) ORDER BY pr.id_pengawas)
            FROM (SELECT * FROM public.proctors p
                  WHERE p.is_teacher = TRUE AND p.status = 'AKTIF'
                    AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.assigned_mapel, '{}'::text[])) AS m(mapel)
                                    WHERE btrim(COALESCE(m.mapel, '')) NOT IN ('', '*'))
                  ORDER BY p.id_pengawas LIMIT 500) pr
        ), '[]'::jsonb),
        'owned_packages_outside_owner_subject', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('paket_id', x.paket_id, 'mapel', x.mapel, 'owner_staff_id', x.owner_staff_id) ORDER BY x.paket_id)
            FROM (SELECT p.paket_id, btrim(p.mapel) AS mapel, p.owner_staff_id
                  FROM public.question_packages p
                  JOIN public.proctors pr ON pr.id_pengawas = p.owner_staff_id
                  WHERE p.archived_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(pr.assigned_mapel, '{}'::text[])) AS m(mapel)
                                    WHERE btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')
                                      AND upper(btrim(m.mapel)) = upper(btrim(p.mapel)))
                  ORDER BY p.paket_id LIMIT 500) x
        ), '[]'::jsonb),
        'results_without_item_evidence', (
            SELECT count(*) FROM public.exam_results er
            WHERE er.archived_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM public.exam_result_item_evidence e WHERE e.result_id = er.id)
        ),
        'note', 'Laporan baca-saja untuk rekonstruksi SL7 yang sah. Tidak ada penugasan atau bukti nilai yang dibuat otomatis.',
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_bank_soal_authorization_gaps() FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_bank_soal_authorization_gaps() TO authenticated;
