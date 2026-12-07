-- ============================================================================
-- SL10-RC8 Wave 4 (Migration seqNo 47 -- WP-07: Items 021, 022, 041, 042 & F13)
-- Deterministic PG/PGK canonical option order, position-dependent opt-out,
-- optional contiguous stimulus groups, attempt-pinned presentation persistence,
-- lockstep LCR display numbering, and seed suppression on official DTOs.
-- Zero modification to seqNo 1..46 or archived/historical records.
-- ============================================================================

-- 1. Strip legacy question_seed leak from rpc_resume_official_exam (#021, F13)
CREATE OR REPLACE FUNCTION public.rpc_resume_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_continuity_nonce TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa          TEXT := public.current_student_id();
    v_period_id         TEXT := public.current_exam_period_id();
    v_sesi              public.exam_sessions%ROWTYPE;
    v_ep                public.exam_participants%ROWTYPE;
    v_pkg               public.question_packages%ROWTYPE;
    v_ea                public.exam_attempts%ROWTYPE;
    v_vs                public.violation_states%ROWTYPE;
    v_now               TIMESTAMPTZ := clock_timestamp();
    v_official_start    TIMESTAMPTZ;
    v_official_end      TIMESTAMPTZ;
    v_nonce_in          TEXT := btrim(COALESCE(p_continuity_nonce, ''));
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat melanjutkan ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_nonce_in = '' THEN
        RAISE EXCEPTION 'Token sesi ujian wajib diisi untuk memulai atau masuk kembali ke ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = p_sesi_id
      AND es.archived_at IS NULL
      AND (v_period_id IS NULL OR es.period_id IS NULL OR es.period_id = v_period_id)
    FOR SHARE;

    IF NOT FOUND OR v_sesi.status <> 'AKTIF' THEN
        RAISE EXCEPTION 'Sesi ujian belum atau tidak aktif.' USING ERRCODE = '42501';
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => v_sesi.durasi_menit);
    END IF;

    IF v_now < v_official_start THEN
        RAISE EXCEPTION 'Sesi ujian belum dimulai.' USING ERRCODE = '42501';
    END IF;
    IF v_now > v_official_end + interval '15 seconds' THEN
        RAISE EXCEPTION 'Waktu sesi ujian resmi telah berakhir.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ep
    FROM public.exam_participants ep
    WHERE ep.id_siswa = v_id_siswa
      AND ep.sesi_id = p_sesi_id
      AND ep.paket_id = p_paket_id
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ujian ini.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = p_paket_id
      AND qp.status = 'AKTIF'
      AND qp.archived_at IS NULL
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.id_siswa = v_id_siswa
      AND ea.sesi_id = p_sesi_id
      AND ea.paket_id = p_paket_id
      AND ea.mode = 'OFFICIAL'
    FOR UPDATE;

    IF NOT FOUND OR v_ea.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'Belum ada sesi ujian aktif untuk dilanjutkan; masukkan token sesi resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RAISE EXCEPTION 'Batas waktu ujian telah berakhir.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states vs
    WHERE vs.attempt_id = v_ea.id
    FOR UPDATE;

    IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reentry_required', (COALESCE(v_vs.is_blocked, FALSE) AND COALESCE(v_vs.pending_reason, '') = 'REENTRY_REQUIRED'),
            'attempt_id', v_ea.id,
            'attempt_code', v_ea.attempt_code,
            'mode', v_ea.mode,
            'sesi_id', v_ea.sesi_id,
            'nama_sesi', v_sesi.nama_sesi,
            'paket_id', v_ea.paket_id,
            'mapel', v_ep.mapel,
            'ruang_id', v_ea.ruang_id,
            'durasi_menit', v_sesi.durasi_menit,
            'continuity_nonce', NULL,
            'first_login_at', v_ea.first_login_at,
            'started_at', v_ea.started_at,
            'deadline_at', v_ea.deadline_at,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', v_ea.reset_count,
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'pending_reason', v_vs.pending_reason,
            'violation_count', COALESCE(v_vs.violation_count, 0),
            'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
            'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
            'server_now', v_now
        );
    END IF;

    IF NULLIF(btrim(COALESCE(v_ea.continuity_nonce, '')), '') IS NULL
       OR btrim(v_ea.continuity_nonce) <> v_nonce_in THEN
        RAISE EXCEPTION 'Kode kontinuitas perangkat tidak cocok; masukkan token sesi resmi atau minta kode buka kunci pengawas.'
            USING ERRCODE = '42501';
    END IF;

    UPDATE public.violation_states
    SET last_heartbeat_at = v_now
    WHERE attempt_id = v_ea.id;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'reentry_required', FALSE,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'sesi_id', v_ea.sesi_id,
        'nama_sesi', v_sesi.nama_sesi,
        'paket_id', v_ea.paket_id,
        'mapel', v_ep.mapel,
        'ruang_id', v_ea.ruang_id,
        'durasi_menit', v_sesi.durasi_menit,
        'continuity_nonce', v_ea.continuity_nonce,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'is_blocked', FALSE,
        'pending_reason', v_vs.pending_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
        'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resume_official_exam(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resume_official_exam(TEXT, TEXT, TEXT) TO authenticated;

-- 2. Additive presentation & stimulus metadata columns on public.questions & public.exam_attempts
ALTER TABLE public.questions
    ADD COLUMN IF NOT EXISTS option_shuffle_mode TEXT NOT NULL DEFAULT 'AUTO',
    ADD COLUMN IF NOT EXISTS stimulus_group_id TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS stimulus_order INT NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_sl10_questions_option_shuffle_mode'
          AND conrelid = 'public.questions'::regclass
    ) THEN
        ALTER TABLE public.questions
            ADD CONSTRAINT chk_sl10_questions_option_shuffle_mode
            CHECK (option_shuffle_mode IN ('AUTO', 'SHUFFLE', 'FIXED'));
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_sl10_questions_stimulus_group_id'
          AND conrelid = 'public.questions'::regclass
    ) THEN
        ALTER TABLE public.questions
            ADD CONSTRAINT chk_sl10_questions_stimulus_group_id
            CHECK (
                stimulus_group_id IS NULL
                OR (btrim(stimulus_group_id) <> '' AND length(btrim(stimulus_group_id)) <= 64)
            );
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_sl10_questions_stimulus_order'
          AND conrelid = 'public.questions'::regclass
    ) THEN
        ALTER TABLE public.questions
            ADD CONSTRAINT chk_sl10_questions_stimulus_order
            CHECK (stimulus_order >= 0 AND stimulus_order <= 10000);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_sl10_questions_stimulus_group
    ON public.questions (paket_id, stimulus_group_id, stimulus_order)
    WHERE stimulus_group_id IS NOT NULL AND archived_at IS NULL;

ALTER TABLE public.exam_attempts
    ADD COLUMN IF NOT EXISTS presentation_version INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS presentation_question_order TEXT[] DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS presentation_option_orders JSONB DEFAULT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_sl10_attempts_presentation_version'
          AND conrelid = 'public.exam_attempts'::regclass
    ) THEN
        ALTER TABLE public.exam_attempts
            ADD CONSTRAINT chk_sl10_attempts_presentation_version
            CHECK (presentation_version >= 1);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_sl10_attempts_seed_paket
    ON public.exam_attempts (paket_id, question_seed)
    WHERE presentation_question_order IS NOT NULL;

-- 3. Deterministic question & canonical option ordering helpers (#021, #022, #041, #042)
CREATE OR REPLACE FUNCTION public._sl10_question_order_key(
    p_seed TEXT,
    p_id_soal TEXT,
    p_stimulus_group_id TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT md5(
        COALESCE(p_seed, '')
        || ':'
        || COALESCE(
            'GRP:' || NULLIF(btrim(COALESCE(p_stimulus_group_id, '')), ''),
            COALESCE(p_id_soal, '')
        )
    );
$$;

REVOKE ALL ON FUNCTION public._sl10_question_order_key(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_is_position_dependent_option(
    p_text TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT regexp_replace(
        lower(btrim(regexp_replace(COALESCE(p_text, ''), '<[^>]+>', ' ', 'g'))),
        '\s+',
        ' ',
        'g'
    ) ~* '\m(semua\s+(jawaban|pilihan|pernyataan|opsi)\s+(benar|salah)|tidak\s+ada\s+(jawaban|pilihan|opsi)\s+yang\s+benar|bukan\s+salah\s+satu\s+di\s+atas|semuanya\s+(benar|salah)|(jawaban|pilihan|opsi)\s+[a-e]\s+(dan|&|atau)\s+[a-e]|[a-e]\s+(dan|&)\s+[a-e]\s+(benar|salah)|all\s+of\s+the\s+above|none\s+of\s+the\s+above|both\s+[a-e]\s+and\s+[a-e])\M';
$$;

REVOKE ALL ON FUNCTION public._sl10_is_position_dependent_option(TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_compute_option_order(
    p_seed TEXT,
    p_id_soal TEXT,
    p_jenis_soal TEXT,
    p_shuffle_mode TEXT,
    p_opsi_a TEXT,
    p_opsi_b TEXT,
    p_opsi_c TEXT,
    p_opsi_d TEXT,
    p_opsi_e TEXT
)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis   TEXT := upper(btrim(COALESCE(p_jenis_soal, '')));
    v_mode    TEXT := upper(btrim(COALESCE(p_shuffle_mode, 'AUTO')));
    v_present TEXT[] := ARRAY[]::TEXT[];
    v_has_pos BOOLEAN := FALSE;
BEGIN
    IF NULLIF(btrim(COALESCE(p_opsi_a, '')), '') IS NOT NULL THEN v_present := array_append(v_present, 'A'); END IF;
    IF NULLIF(btrim(COALESCE(p_opsi_b, '')), '') IS NOT NULL THEN v_present := array_append(v_present, 'B'); END IF;
    IF NULLIF(btrim(COALESCE(p_opsi_c, '')), '') IS NOT NULL THEN v_present := array_append(v_present, 'C'); END IF;
    IF NULLIF(btrim(COALESCE(p_opsi_d, '')), '') IS NOT NULL THEN v_present := array_append(v_present, 'D'); END IF;
    IF NULLIF(btrim(COALESCE(p_opsi_e, '')), '') IS NOT NULL THEN v_present := array_append(v_present, 'E'); END IF;

    -- BS options and empty/single-option items never permute
    IF v_jenis NOT IN ('PG', 'PGK') OR cardinality(v_present) < 2 OR v_mode = 'FIXED' THEN
        RETURN v_present;
    END IF;

    IF v_mode = 'AUTO' THEN
        v_has_pos := public._sl10_is_position_dependent_option(p_opsi_a)
            OR public._sl10_is_position_dependent_option(p_opsi_b)
            OR public._sl10_is_position_dependent_option(p_opsi_c)
            OR public._sl10_is_position_dependent_option(p_opsi_d)
            OR public._sl10_is_position_dependent_option(p_opsi_e);
        IF v_has_pos THEN
            RETURN v_present;
        END IF;
    END IF;

    RETURN ARRAY(
        SELECT t.letter
        FROM unnest(v_present) AS t(letter)
        ORDER BY md5(COALESCE(p_seed, '') || ':OPT:' || COALESCE(p_id_soal, '') || ':' || t.letter) ASC, t.letter ASC
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_compute_option_order(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_resolve_effective_option_order(
    p_pinned JSONB,
    p_computed TEXT[],
    p_canonical_present TEXT[],
    p_jenis_soal TEXT,
    p_shuffle_mode TEXT,
    p_has_pos_dep BOOLEAN
)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis TEXT := upper(btrim(COALESCE(p_jenis_soal, '')));
    v_mode  TEXT := upper(btrim(COALESCE(p_shuffle_mode, 'AUTO')));
    v_kept  TEXT[] := ARRAY[]::TEXT[];
    v_extra TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF v_jenis NOT IN ('PG', 'PGK') OR cardinality(COALESCE(p_canonical_present, '{}'::TEXT[])) < 2 THEN
        RETURN COALESCE(p_canonical_present, '{}'::TEXT[]);
    END IF;

    IF v_mode = 'FIXED' OR (v_mode = 'AUTO' AND COALESCE(p_has_pos_dep, FALSE)) THEN
        RETURN p_canonical_present;
    END IF;

    IF p_pinned IS NOT NULL AND jsonb_typeof(p_pinned) = 'array' THEN
        SELECT COALESCE(array_agg(x.val ORDER BY x.ord), '{}'::TEXT[])
        INTO v_kept
        FROM jsonb_array_elements_text(p_pinned) WITH ORDINALITY AS x(val, ord)
        WHERE x.val = ANY (p_canonical_present);

        SELECT COALESCE(array_agg(c.val ORDER BY c.ord), '{}'::TEXT[])
        INTO v_extra
        FROM unnest(p_canonical_present) WITH ORDINALITY AS c(val, ord)
        WHERE NOT (c.val = ANY (v_kept));

        IF cardinality(v_kept) > 0 THEN
            RETURN v_kept || v_extra;
        END IF;
    END IF;

    IF cardinality(COALESCE(p_computed, '{}'::TEXT[])) > 0 THEN
        RETURN p_computed;
    END IF;
    RETURN p_canonical_present;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_resolve_effective_option_order(JSONB, TEXT[], TEXT[], TEXT, TEXT, BOOLEAN)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- 4. Pin presentation question order and option permutations on attempt start or reset
CREATE OR REPLACE FUNCTION public._sl10_pin_attempt_presentation_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_q_order  TEXT[];
    v_opt_map  JSONB;
    v_repin    BOOLEAN := FALSE;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.presentation_question_order IS NULL
           AND NULLIF(btrim(COALESCE(NEW.paket_id, '')), '') IS NOT NULL THEN
            v_repin := TRUE;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.question_seed IS DISTINCT FROM OLD.question_seed
           OR NEW.reset_count IS DISTINCT FROM OLD.reset_count THEN
            v_repin := TRUE;
            NEW.presentation_version := COALESCE(OLD.presentation_version, 1) + 1;
        END IF;
    END IF;

    IF NOT v_repin OR NULLIF(btrim(COALESCE(NEW.paket_id, '')), '') IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT
        array_agg(
            q.id_soal
            ORDER BY
                public._sl10_question_order_key(NEW.question_seed, q.id_soal, q.stimulus_group_id) ASC,
                COALESCE(NULLIF(btrim(COALESCE(q.stimulus_group_id, '')), ''), '') ASC,
                q.stimulus_order ASC,
                q.urutan ASC,
                q.id_soal ASC
        ),
        jsonb_object_agg(
            q.id_soal,
            to_jsonb(
                public._sl10_compute_option_order(
                    NEW.question_seed,
                    q.id_soal,
                    q.jenis_soal,
                    q.option_shuffle_mode,
                    q.opsi_a,
                    q.opsi_b,
                    q.opsi_c,
                    q.opsi_d,
                    q.opsi_e
                )
            )
        )
    INTO v_q_order, v_opt_map
    FROM public.questions q
    WHERE q.paket_id = NEW.paket_id
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

    IF v_q_order IS NOT NULL AND cardinality(v_q_order) > 0 THEN
        NEW.presentation_question_order := v_q_order;
        NEW.presentation_option_orders := COALESCE(v_opt_map, '{}'::jsonb);
        IF TG_OP = 'INSERT' THEN
            NEW.presentation_version := COALESCE(NEW.presentation_version, 1);
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        NEW.presentation_question_order := NULL;
        NEW.presentation_option_orders := NULL;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_pin_attempt_presentation_row()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_pin_attempt_presentation ON public.exam_attempts;
CREATE TRIGGER trg_sl10_pin_attempt_presentation
    BEFORE INSERT OR UPDATE OF question_seed, reset_count ON public.exam_attempts
    FOR EACH ROW EXECUTE FUNCTION public._sl10_pin_attempt_presentation_row();

-- 5. Lockstep LCR display numbering (#042 / F13) matching rpc_get_attempt_questions order
CREATE OR REPLACE FUNCTION public._sl5_lcr_display_number(
    p_attempt_seed TEXT,
    p_paket_id TEXT,
    p_id_soal TEXT
)
RETURNS INT
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    WITH pinned AS (
        SELECT ea.presentation_question_order
        FROM public.exam_attempts ea
        WHERE ea.paket_id = p_paket_id
          AND ea.question_seed = p_attempt_seed
          AND ea.presentation_question_order IS NOT NULL
        ORDER BY ea.created_at DESC NULLS LAST, ea.id DESC
        LIMIT 1
    ),
    numbered AS (
        SELECT
            q.id_soal,
            row_number() OVER (
                ORDER BY
                    COALESCE(array_position((SELECT presentation_question_order FROM pinned), q.id_soal), 2147483647) ASC,
                    public._sl10_question_order_key(p_attempt_seed, q.id_soal, q.stimulus_group_id) ASC,
                    COALESCE(NULLIF(btrim(COALESCE(q.stimulus_group_id, '')), ''), '') ASC,
                    q.stimulus_order ASC,
                    q.urutan ASC,
                    q.id_soal ASC
            ) AS rn
        FROM public.questions q
        WHERE q.paket_id = p_paket_id
          AND q.status = 'AKTIF'
          AND q.archived_at IS NULL
    )
    SELECT numbered.rn::int
    FROM numbered
    WHERE numbered.id_soal = p_id_soal;
$$;

REVOKE ALL ON FUNCTION public._sl5_lcr_display_number(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- 6. Hardened rpc_get_attempt_questions with deterministic PG/PGK option_order,
--    contiguous stimulus grouping, pinned order reconciliation, and zero key/seed leakage
CREATE OR REPLACE FUNCTION public.rpc_get_attempt_questions(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT := public.current_app_role();
    v_is_admin  BOOLEAN := (v_role = 'ADMIN');
    v_owner_id  TEXT;
    v_ea        public.exam_attempts%ROWTYPE;
    v_sesi      public.exam_sessions%ROWTYPE;
    v_vs        public.violation_states%ROWTYPE;
    v_questions JSONB;
    v_answers   JSONB;
    v_now       TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF v_role = 'SISWA' THEN
        IF v_ea.status <> 'IN_PROGRESS' THEN
            RAISE EXCEPTION 'Sesi ujian belum dimulai atau sudah berakhir (%)', v_ea.status USING ERRCODE = '42501';
        END IF;

        IF v_ea.mode = 'OFFICIAL' THEN
            SELECT * INTO v_sesi
            FROM public.exam_sessions es
            WHERE es.sesi_id = v_ea.sesi_id
              AND es.archived_at IS NULL
              AND es.status = 'AKTIF'
            LIMIT 1;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = '42501';
            END IF;

            IF v_now < ((v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta') THEN
                RAISE EXCEPTION 'Akses soal resmi belum dibuka sebelum jadwal mulai resmi (% WIB)',
                    to_char(v_sesi.jam_mulai, 'HH24:MI')
                    USING ERRCODE = '42501';
            END IF;
        END IF;

        SELECT * INTO v_vs
        FROM public.violation_states
        WHERE attempt_id = p_attempt_id;

        IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
            RAISE EXCEPTION 'Akses soal ditahan sementara; masukkan token dari pengawas' USING ERRCODE = '42501';
        END IF;

        IF v_ea.mode = 'OFFICIAL'
           AND v_vs.pending_grace_until IS NOT NULL
           AND v_now > v_vs.pending_grace_until + interval '3 seconds'
        THEN
            RAISE EXCEPTION 'Masa toleransi peringatan 25 detik telah habis; selesaikan verifikasi pelanggaran'
                USING ERRCODE = '42501';
        END IF;

        IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
            RAISE EXCEPTION 'Batas waktu ujian telah berakhir' USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', q.id,
            'id_soal', q.id_soal,
            'jenis_soal', q.jenis_soal,
            'pertanyaan_html', q.pertanyaan_html,
            'opsi_a', q.opsi_a,
            'opsi_b', q.opsi_b,
            'opsi_c', q.opsi_c,
            'opsi_d', q.opsi_d,
            'opsi_e', q.opsi_e,
            'media_keys', q.media_keys,
            'poin', q.poin,
            'updated_at', q.updated_at,
            'option_order', to_jsonb(eff.eff_order),
            'option_shuffle_applied', (
                upper(btrim(COALESCE(q.jenis_soal, ''))) IN ('PG', 'PGK')
                AND eff.eff_order IS DISTINCT FROM pres.canonical_present
            ),
            'option_shuffle_mode', q.option_shuffle_mode,
            'stimulus_group_id', NULLIF(btrim(COALESCE(q.stimulus_group_id, '')), ''),
            'stimulus_order', q.stimulus_order
        )
        ORDER BY
            COALESCE(array_position(v_ea.presentation_question_order, q.id_soal), 2147483647) ASC,
            public._sl10_question_order_key(v_ea.question_seed, q.id_soal, q.stimulus_group_id) ASC,
            COALESCE(NULLIF(btrim(COALESCE(q.stimulus_group_id, '')), ''), '') ASC,
            q.stimulus_order ASC,
            q.urutan ASC,
            q.id_soal ASC
    ), '[]'::jsonb)
    INTO v_questions
    FROM public.questions q
    CROSS JOIN LATERAL (
        SELECT
            ARRAY_REMOVE(ARRAY[
                CASE WHEN NULLIF(btrim(COALESCE(q.opsi_a, '')), '') IS NOT NULL THEN 'A' END,
                CASE WHEN NULLIF(btrim(COALESCE(q.opsi_b, '')), '') IS NOT NULL THEN 'B' END,
                CASE WHEN NULLIF(btrim(COALESCE(q.opsi_c, '')), '') IS NOT NULL THEN 'C' END,
                CASE WHEN NULLIF(btrim(COALESCE(q.opsi_d, '')), '') IS NOT NULL THEN 'D' END,
                CASE WHEN NULLIF(btrim(COALESCE(q.opsi_e, '')), '') IS NOT NULL THEN 'E' END
            ], NULL) AS canonical_present,
            (
                public._sl10_is_position_dependent_option(q.opsi_a)
                OR public._sl10_is_position_dependent_option(q.opsi_b)
                OR public._sl10_is_position_dependent_option(q.opsi_c)
                OR public._sl10_is_position_dependent_option(q.opsi_d)
                OR public._sl10_is_position_dependent_option(q.opsi_e)
            ) AS has_pos_dep
    ) pres
    CROSS JOIN LATERAL (
        SELECT public._sl10_resolve_effective_option_order(
            CASE
                WHEN v_ea.presentation_option_orders IS NOT NULL THEN v_ea.presentation_option_orders -> q.id_soal
                ELSE NULL
            END,
            public._sl10_compute_option_order(
                v_ea.question_seed,
                q.id_soal,
                q.jenis_soal,
                q.option_shuffle_mode,
                q.opsi_a,
                q.opsi_b,
                q.opsi_c,
                q.opsi_d,
                q.opsi_e
            ),
            pres.canonical_present,
            q.jenis_soal,
            q.option_shuffle_mode,
            pres.has_pos_dep
        ) AS eff_order
    ) eff
    WHERE q.paket_id = v_ea.paket_id
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id_soal', a.id_soal,
            'answer_json', a.answer_json,
            'legacy_answer', a.legacy_answer,
            'is_doubt', a.is_doubt,
            'revision', a.revision,
            'updated_at', a.updated_at
        )
        ORDER BY a.id_soal
    ), '[]'::jsonb)
    INTO v_answers
    FROM public.exam_answers a
    WHERE a.attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'paket_id', v_ea.paket_id,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'presentation_version', COALESCE(v_ea.presentation_version, 1),
        'server_now', v_now,
        'questions', v_questions,
        'saved_answers', v_answers
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_attempt_questions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(UUID) TO authenticated;

-- 7. Scoped Admin/Teacher RPC for question shuffle mode & contiguous stimulus groups
CREATE OR REPLACE FUNCTION public.rpc_staff_set_question_presentation(
    p_question_id UUID,
    p_option_shuffle_mode TEXT DEFAULT 'AUTO',
    p_stimulus_group_id TEXT DEFAULT NULL,
    p_stimulus_order INT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_mode   TEXT := upper(btrim(COALESCE(p_option_shuffle_mode, 'AUTO')));
    v_grp    TEXT := NULLIF(left(btrim(COALESCE(p_stimulus_group_id, '')), 64), '');
    v_ord    INT := LEAST(10000, GREATEST(0, COALESCE(p_stimulus_order, 0)));
    v_q      public.questions%ROWTYPE;
    v_pkg    public.question_packages%ROWTYPE;
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'GURU') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Guru pengampu yang dapat mengatur penyajian soal.'
            USING ERRCODE = '42501';
    END IF;
    IF v_mode NOT IN ('AUTO', 'SHUFFLE', 'FIXED') THEN
        RAISE EXCEPTION 'Mode pengacakan opsi tidak valid (gunakan AUTO, SHUFFLE, atau FIXED).'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_q
    FROM public.questions q
    WHERE q.id = p_question_id
      AND q.archived_at IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Butir soal tidak ditemukan atau sudah diarsipkan.' USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_q.paket_id
    LIMIT 1;
    IF v_role = 'GURU' THEN
        IF v_pkg.mapel IS NULL OR NOT public.sl5_is_assigned_teacher_subject(v_pkg.mapel) THEN
            RAISE EXCEPTION 'Akses ditolak: paket soal berada di luar mata pelajaran penugasan Anda.'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    v_now := clock_timestamp();
    UPDATE public.questions
    SET option_shuffle_mode = v_mode,
        stimulus_group_id   = v_grp,
        stimulus_order      = v_ord,
        updated_at          = v_now
    WHERE id = v_q.id
    RETURNING * INTO v_q;

    INSERT INTO public.activity_logs (
        sesi_id, paket_id, id_siswa, nama, kelas, mapel, aktivitas, keterangan, actor_user_id
    )
    VALUES (
        NULL, v_q.paket_id, '-', '-', '-', v_pkg.mapel,
        'STAFF_SET_QUESTION_PRESENTATION',
        'Pembaruan penyajian ' || v_q.id_soal || ' (mode=' || v_mode || ', grup=' || COALESCE(v_grp, 'NONE') || ', urut=' || v_ord || ')',
        v_uid
    );

    RETURN jsonb_build_object(
        'updated', TRUE,
        'question_id', v_q.id,
        'paket_id', v_q.paket_id,
        'id_soal', v_q.id_soal,
        'option_shuffle_mode', v_q.option_shuffle_mode,
        'stimulus_group_id', v_q.stimulus_group_id,
        'stimulus_order', v_q.stimulus_order,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_set_question_presentation(UUID, TEXT, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_set_question_presentation(UUID, TEXT, TEXT, INT) TO authenticated;
