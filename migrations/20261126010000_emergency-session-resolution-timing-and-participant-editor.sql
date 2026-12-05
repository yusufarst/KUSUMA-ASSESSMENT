-- Migration 19: Emergency Authoritative Session Resolution, Server Timing Guards (C1/C2),
-- Canonical Admin Participant Pagination, and Transactional Safe Participant Editor.
-- Safe for InsForge transactional migration runner (no explicit transaction statements, no CONCURRENTLY, no DROP TABLE).
--
-- Rollback guide (if ever needed, run inside project_admin SQL migration):
-- -- 1. Re-apply previous definitions from Migration 10 (rpc_start_official_exam)
-- --    and Migration 18 (rpc_get_attempt_questions, can_read_exam_media_object).
-- -- 2. Drop newly added functions if reverting completely:
-- --    rpc_get_student_official_schedule(), rpc_resolve_student_session_token(TEXT),
-- --    rpc_admin_list_participants(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER),
-- --    rpc_admin_update_exam_participant(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ).

-- ============================================================================
-- 1. Student Non-Secret Official Schedule RPC (Chronological, Never Exposes Token)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_student_official_schedule()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa  TEXT := public.current_student_id();
    v_period_id TEXT := public.current_exam_period_id();
    v_items     JSONB := '[]'::jsonb;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat membaca jadwal ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'peserta_id', ep.peserta_id,
                'sesi_id', ep.sesi_id,
                'kode_sesi', COALESCE(NULLIF(btrim(es.kode_sesi), ''), ep.sesi_id),
                'nama_sesi', COALESCE(NULLIF(btrim(es.nama_sesi), ''), ep.sesi_id),
                'tanggal', es.tanggal,
                'jam_mulai', to_char(es.jam_mulai, 'HH24:MI'),
                'jam_selesai', to_char(es.jam_selesai, 'HH24:MI'),
                'durasi_menit', COALESCE(es.durasi_menit, qp.durasi_menit, 90),
                'session_status', es.status,
                'show_score_after_submit', COALESCE(es.show_score_after_submit, qp.show_score_after_submit, FALSE),
                'checkin_opens_at', ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - interval '15 minutes',
                'official_start_at', (es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta',
                'official_end_at', CASE
                    WHEN es.jam_selesai IS NOT NULL AND es.jam_selesai > es.jam_mulai
                    THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta'
                    ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 90))
                END,
                'paket_id', ep.paket_id,
                'nama_paket', COALESCE(qp.nama_paket, ep.paket_id),
                'mapel', COALESCE(NULLIF(btrim(ep.mapel), ''), qp.mapel, '-'),
                'ruang_id', ep.ruang_id,
                'ruang_nama', COALESCE(rm.nama_ruang, ep.ruang_id),
                'physical_room_id', rm.physical_room_id,
                'ruang_fisik_nama', COALESCE(pr.nama_ruang_fisik, rm.nama_ruang_fisik, rm.nama_ruang, ep.ruang_id)
            )
            ORDER BY
                es.tanggal ASC,
                es.jam_mulai ASC,
                COALESCE(NULLIF(regexp_replace(COALESCE(es.kode_sesi, ep.sesi_id), '[^0-9]', '', 'g'), ''), '999999')::int ASC,
                ep.sesi_id ASC,
                ep.peserta_id ASC
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM public.exam_participants ep
    JOIN public.exam_sessions es
      ON es.sesi_id = ep.sesi_id
     AND es.archived_at IS NULL
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    LEFT JOIN public.physical_rooms pr
      ON pr.physical_room_id = rm.physical_room_id
     AND pr.archived_at IS NULL
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND (v_period_id IS NULL OR es.period_id = v_period_id);

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'assignments', v_items
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_student_official_schedule() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_student_official_schedule() TO authenticated;

-- ============================================================================
-- 2. Authoritative Student Token-to-Session Resolver (C1 Check-In & C2 Bounds)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_resolve_student_session_token(
    p_session_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa       TEXT := public.current_student_id();
    v_period_id      TEXT := public.current_exam_period_id();
    v_token          TEXT := upper(btrim(COALESCE(p_session_token, '')));
    v_now            TIMESTAMPTZ := now();
    v_sesi_count     INT := 0;
    v_sesi           public.exam_sessions%ROWTYPE;
    v_ep_count       INT := 0;
    v_ep             public.exam_participants%ROWTYPE;
    v_room           public.rooms%ROWTYPE;
    v_phys           public.physical_rooms%ROWTYPE;
    v_pkg            public.question_packages%ROWTYPE;
    v_ea             public.exam_attempts%ROWTYPE;
    v_vs             public.violation_states%ROWTYPE;
    v_official_start TIMESTAMPTZ;
    v_checkin_opens  TIMESTAMPTZ;
    v_official_end   TIMESTAMPTZ;
    v_overlap_sesi   TEXT;
    v_can_start_now  BOOLEAN := FALSE;
    v_timing_phase   TEXT := 'CHECKIN_WAIT';
    v_sec_to_start   INT := 0;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memverifikasi kode masuk ujian.'
            USING ERRCODE = '42501';
    END IF;

    IF v_token = '' THEN
        RAISE EXCEPTION 'Kode Masuk Ujian (Token Sesi) wajib diisi.'
            USING ERRCODE = '22023';
    END IF;

    IF v_period_id IS NULL THEN
        RAISE EXCEPTION 'Periode ujian resmi aktif belum tersedia.'
            USING ERRCODE = 'P0002';
    END IF;

    SELECT count(*)::int INTO v_sesi_count
    FROM public.exam_sessions es
    WHERE es.period_id = v_period_id
      AND es.archived_at IS NULL
      AND es.status = 'AKTIF'
      AND upper(btrim(es.token)) = v_token;

    IF v_sesi_count = 0 THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai atau sesi belum diaktifkan.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sesi_count > 1 THEN
        RAISE EXCEPTION 'Kode Masuk Ujian bersifat ambigu pada lebih dari satu sesi aktif. Hubungi Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.period_id = v_period_id
      AND es.archived_at IS NULL
      AND es.status = 'AKTIF'
      AND upper(btrim(es.token)) = v_token
    LIMIT 1;

    SELECT count(*)::int INTO v_ep_count
    FROM public.exam_participants ep
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.period_id = v_period_id
      AND ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_ep_count = 0 THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi ujian untuk kode masuk tersebut.'
            USING ERRCODE = '42501';
    END IF;

    IF v_ep_count > 1 THEN
        RAISE EXCEPTION 'Penempatan peserta ganda/ambigu terdeteksi pada sesi ini. Hubungi Pengawas atau Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.period_id = v_period_id
      AND ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    SELECT * INTO v_room FROM public.rooms WHERE ruang_id = v_ep.ruang_id;
    IF v_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_phys
        FROM public.physical_rooms
        WHERE physical_room_id = v_room.physical_room_id
          AND archived_at IS NULL;
    END IF;
    SELECT * INTO v_pkg FROM public.question_packages WHERE paket_id = v_ep.paket_id;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.mode = 'OFFICIAL'
      AND ea.sesi_id = v_sesi.sesi_id
      AND ea.paket_id = v_ep.paket_id
      AND ea.id_siswa = v_id_siswa
    LIMIT 1;

    IF v_ea.id IS NOT NULL THEN
        SELECT * INTO v_vs
        FROM public.violation_states vs
        WHERE vs.attempt_id = v_ea.id;
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    v_checkin_opens  := v_official_start - interval '15 minutes';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => COALESCE(v_sesi.durasi_menit, 90));
    END IF;

    -- Check C1 / C2 timing window boundaries when no existing attempt is active/finalized
    IF v_ea.id IS NULL OR v_ea.status = 'NOT_STARTED' THEN
        IF v_now < v_checkin_opens THEN
            RAISE EXCEPTION 'Sesi ujian belum dibuka. Persiapan (check-in) dibuka mulai pukul % WIB (%) dan soal dibuka pukul % WIB.',
                to_char(v_checkin_opens AT TIME ZONE 'Asia/Jakarta', 'HH24:MI'),
                to_char(v_sesi.tanggal, 'YYYY-MM-DD'),
                to_char(v_official_start AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;

        IF v_now >= v_official_end THEN
            RAISE EXCEPTION 'Waktu jadwal sesi ujian ini telah berakhir (% WIB) sehingga percobaan baru tidak dapat dimulai.',
                to_char(v_official_end AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;
    END IF;

    -- Detect overlapping active official exam on another session
    SELECT ea2.sesi_id INTO v_overlap_sesi
    FROM public.exam_attempts ea2
    WHERE ea2.mode = 'OFFICIAL'
      AND ea2.id_siswa = v_id_siswa
      AND ea2.sesi_id <> v_sesi.sesi_id
      AND ea2.status = 'IN_PROGRESS'
      AND (ea2.deadline_at IS NULL OR ea2.deadline_at > v_now)
    LIMIT 1;

    IF v_ea.id IS NOT NULL AND (v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE)) THEN
        v_timing_phase := 'FINALIZED';
        v_can_start_now := FALSE;
    ELSIF v_ea.id IS NOT NULL AND v_ea.status = 'IN_PROGRESS' THEN
        v_timing_phase := CASE WHEN v_now >= v_official_end THEN 'RECOVERY_ACTIVE' ELSE 'OPEN' END;
        v_can_start_now := TRUE;
    ELSIF v_overlap_sesi IS NOT NULL THEN
        v_timing_phase := 'OVERLAP_BLOCKED';
        v_can_start_now := FALSE;
    ELSIF v_now < v_official_start THEN
        v_timing_phase := 'CHECKIN_WAIT';
        v_can_start_now := FALSE;
        v_sec_to_start := GREATEST(0, ceil(extract(epoch FROM (v_official_start - v_now)))::int);
    ELSE
        v_timing_phase := 'OPEN';
        v_can_start_now := TRUE;
    END IF;

    RETURN jsonb_build_object(
        'authorized', TRUE,
        'period_id', v_period_id,
        'peserta_id', v_ep.peserta_id,
        'sesi_id', v_sesi.sesi_id,
        'kode_sesi', COALESCE(NULLIF(btrim(v_sesi.kode_sesi), ''), v_sesi.sesi_id),
        'nama_sesi', v_sesi.nama_sesi,
        'tanggal', v_sesi.tanggal,
        'jam_mulai', to_char(v_sesi.jam_mulai, 'HH24:MI'),
        'jam_selesai', to_char(v_sesi.jam_selesai, 'HH24:MI'),
        'durasi_menit', COALESCE(v_sesi.durasi_menit, v_pkg.durasi_menit, 90),
        'show_score_after_submit', COALESCE(v_sesi.show_score_after_submit, v_pkg.show_score_after_submit, FALSE),
        'paket_id', v_ep.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', COALESCE(NULLIF(btrim(v_ep.mapel), ''), v_pkg.mapel),
        'ruang_id', v_ep.ruang_id,
        'ruang_nama', v_room.nama_ruang,
        'physical_room_id', v_room.physical_room_id,
        'ruang_fisik_nama', COALESCE(v_phys.nama_ruang_fisik, v_room.nama_ruang_fisik, v_room.nama_ruang),
        'attempt_id', v_ea.id,
        'attempt_status', COALESCE(v_ea.status, 'NOT_STARTED'),
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
        'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
        'pending_reason', v_vs.pending_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
        'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
        'can_start_now', v_can_start_now,
        'timing_phase', v_timing_phase,
        'seconds_until_start', v_sec_to_start,
        'has_overlapping_active_attempt', (v_overlap_sesi IS NOT NULL),
        'overlapping_sesi_id', v_overlap_sesi,
        'checkin_opens_at', v_checkin_opens,
        'official_start_at', v_official_start,
        'official_end_at', v_official_end,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_student_session_token(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resolve_student_session_token(TEXT) TO authenticated;

-- ============================================================================
-- 3. Hardened rpc_start_official_exam (Server Timing Guard C1/C2 + Overlap Guard)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_session_token TEXT,
    p_continuity_nonce TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa         TEXT := public.current_student_id();
    v_period_id        TEXT := public.current_exam_period_id();
    v_sesi             public.exam_sessions%ROWTYPE;
    v_ep_count         INT := 0;
    v_ep               public.exam_participants%ROWTYPE;
    v_pkg              public.question_packages%ROWTYPE;
    v_ea               public.exam_attempts%ROWTYPE;
    v_vs               public.violation_states%ROWTYPE;
    v_now              TIMESTAMPTZ := now();
    v_official_start   TIMESTAMPTZ;
    v_official_end     TIMESTAMPTZ;
    v_overlap_sesi     TEXT;
    v_reentry_required BOOLEAN := FALSE;
    v_attempt_code     TEXT;
    v_inserted_id      UUID;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai ujian' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND status = 'AKTIF'
      AND archived_at IS NULL
      AND (v_period_id IS NULL OR period_id = v_period_id)
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = 'P0002';
    END IF;

    IF upper(btrim(COALESCE(p_session_token, ''))) <> upper(btrim(v_sesi.token)) THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
    END IF;

    -- Fail closed if missing or ambiguous active participant rows exist for this student+session
    SELECT count(*)::int INTO v_ep_count
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_ep_count = 0 THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    IF v_ep_count > 1 THEN
        RAISE EXCEPTION 'Penempatan peserta ganda/ambigu terdeteksi pada sesi ini. Hubungi Pengawas atau Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.paket_id = btrim(COALESCE(p_paket_id, ''))
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ep.paket_id
      AND status = 'AKTIF'
      AND archived_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => COALESCE(v_sesi.durasi_menit, 90));
    END IF;

    -- Inspect existing attempt BEFORE inserting so timing guards distinguish new start vs legitimate recovery
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'OFFICIAL'
      AND sesi_id = v_sesi.sesi_id
      AND paket_id = v_ep.paket_id
      AND id_siswa = v_id_siswa
    FOR UPDATE;

    IF NOT FOUND OR v_ea.status = 'NOT_STARTED' THEN
        -- C1: Authoritative server start-time guard (no premature attempt creation or timer start)
        IF v_now < v_official_start THEN
            RAISE EXCEPTION 'Ujian resmi belum dibuka. Soal hanya dapat dimulai mulai pukul % WIB (%) sesuai jadwal resmi.',
                to_char(v_official_start AT TIME ZONE 'Asia/Jakarta', 'HH24:MI'),
                to_char(v_sesi.tanggal, 'YYYY-MM-DD')
                USING ERRCODE = '42501';
        END IF;

        -- C2: Prevent new official attempts at or after scheduled session end
        IF v_now >= v_official_end THEN
            RAISE EXCEPTION 'Waktu jadwal sesi ujian ini telah berakhir (% WIB) sehingga percobaan baru tidak dapat dimulai.',
                to_char(v_official_end AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;

        -- C2: Reject overlapping active official exam on another session
        SELECT ea2.sesi_id INTO v_overlap_sesi
        FROM public.exam_attempts ea2
        WHERE ea2.mode = 'OFFICIAL'
          AND ea2.id_siswa = v_id_siswa
          AND ea2.sesi_id <> v_sesi.sesi_id
          AND ea2.status = 'IN_PROGRESS'
          AND (ea2.deadline_at IS NULL OR ea2.deadline_at > v_now)
        LIMIT 1;

        IF v_overlap_sesi IS NOT NULL THEN
            RAISE EXCEPTION 'Anda masih memiliki ujian resmi lain (%) yang sedang berlangsung. Selesaikan sesi tersebut terlebih dahulu.',
                v_overlap_sesi
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF v_ea.id IS NULL THEN
        v_attempt_code := v_sesi.sesi_id || ':' || v_ep.paket_id || ':' || v_id_siswa;

        INSERT INTO public.exam_attempts (
            attempt_code,
            mode,
            sesi_id,
            paket_id,
            id_siswa,
            ruang_id,
            first_login_at,
            started_at,
            deadline_at,
            status
        )
        VALUES (
            v_attempt_code,
            'OFFICIAL',
            v_sesi.sesi_id,
            v_ep.paket_id,
            v_id_siswa,
            v_ep.ruang_id,
            v_now,
            v_now,
            v_now + make_interval(mins => v_sesi.durasi_menit),
            'IN_PROGRESS'
        )
        ON CONFLICT (sesi_id, paket_id, id_siswa) WHERE mode = 'OFFICIAL'
        DO NOTHING
        RETURNING id INTO v_inserted_id;

        SELECT * INTO v_ea
        FROM public.exam_attempts
        WHERE mode = 'OFFICIAL'
          AND sesi_id = v_sesi.sesi_id
          AND paket_id = v_ep.paket_id
          AND id_siswa = v_id_siswa
        FOR UPDATE;
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (v_ea.id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = v_ea.id
    FOR UPDATE;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reason', 'ATTEMPT_ALREADY_FINALIZED',
            'attempt_id', v_ea.id,
            'status', v_ea.status,
            'is_stopped', v_vs.is_stopped,
            'server_now', v_now
        );
    END IF;

    IF v_ea.first_login_at IS NULL THEN
        UPDATE public.exam_attempts
        SET
            first_login_at = v_now,
            started_at     = COALESCE(started_at, v_now),
            deadline_at    = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status         = 'IN_PROGRESS',
            ruang_id       = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at  = COALESCE(started_at, v_now),
            deadline_at = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status      = 'IN_PROGRESS',
            ruang_id    = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_inserted_id IS NULL AND COALESCE(btrim(p_continuity_nonce), '') <> v_ea.continuity_nonce THEN
        UPDATE public.violation_states
        SET
            is_blocked        = TRUE,
            pending_reason    = CASE
                WHEN pending_reason = 'VIOLATION_TOKEN_REQUIRED' THEN 'VIOLATION_TOKEN_REQUIRED'
                ELSE 'REENTRY_REQUIRED'
            END,
            last_heartbeat_at = v_now
        WHERE attempt_id = v_ea.id
        RETURNING * INTO v_vs;
    END IF;

    v_reentry_required := (v_vs.is_blocked AND COALESCE(v_vs.pending_reason, '') = 'REENTRY_REQUIRED');

    RETURN jsonb_build_object(
        'allowed', NOT (v_vs.is_blocked OR v_vs.is_stopped),
        'reentry_required', v_reentry_required,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'sesi_id', v_ea.sesi_id,
        'nama_sesi', v_sesi.nama_sesi,
        'paket_id', v_ea.paket_id,
        'mapel', v_ep.mapel,
        'ruang_id', v_ea.ruang_id,
        'durasi_menit', v_sesi.durasi_menit,
        'question_seed', v_ea.question_seed,
        'continuity_nonce', CASE WHEN v_vs.is_blocked THEN NULL ELSE v_ea.continuity_nonce END,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'is_blocked', v_vs.is_blocked,
        'pending_reason', v_vs.pending_reason,
        'violation_count', v_vs.violation_count,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 4. Independent Official Start-Time Guards on Question & Media Read Paths
-- ============================================================================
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
    v_now       TIMESTAMPTZ := now();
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
            'updated_at', q.updated_at
        )
        ORDER BY md5(v_ea.question_seed || ':' || q.id_soal) ASC, q.id_soal ASC
    ), '[]'::jsonb)
    INTO v_questions
    FROM public.questions q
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
        'server_now', v_now,
        'questions', v_questions,
        'saved_answers', v_answers
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_attempt_questions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_read_exam_media_object(
    p_bucket TEXT,
    p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT;
    v_paket_id TEXT;
BEGIN
    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN FALSE;
    END IF;

    IF p_bucket <> 'exam-media' OR p_key IS NULL OR v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    IF pg_catalog.split_part(p_key, '/', 1) <> 'packages' THEN
        RETURN FALSE;
    END IF;

    v_paket_id := btrim(pg_catalog.split_part(p_key, '/', 2));
    IF v_paket_id = '' OR pg_catalog.split_part(p_key, '/', 3) = '' OR pg_catalog.split_part(p_key, '/', 4) = '' THEN
        RETURN FALSE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN FALSE;
    END IF;

    SELECT ur.role
      INTO v_role
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
    LIMIT 1;

    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN TRUE;
    END IF;

    IF v_role = 'GURU' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_teacher = TRUE
              AND qp.archived_at IS NULL
              AND (
                  qp.owner_staff_id = pr.id_pengawas
                  OR '*' = ANY(pr.assigned_mapel)
                  OR EXISTS (
                      SELECT 1
                      FROM unnest(pr.assigned_mapel) AS m
                      WHERE upper(btrim(m)) = upper(btrim(qp.mapel))
                  )
              )
        );
    END IF;

    IF v_role = 'PENGAWAS' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_proctor = TRUE
              AND qp.archived_at IS NULL
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.practice_proctor_assignments ppa
                      WHERE ppa.id_pengawas = pr.id_pengawas
                        AND ppa.paket_id = v_paket_id
                        AND ppa.status = 'AKTIF'
                        AND ppa.archived_at IS NULL
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.exam_participants ep
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id)
                      JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                      JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                      WHERE ep.paket_id = v_paket_id
                        AND ep.status = 'AKTIF'
                        AND ep.archived_at IS NULL
                        AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                        AND es.status = 'AKTIF'
                        AND es.archived_at IS NULL
                        AND rm.status = 'AKTIF'
                        AND rm.archived_at IS NULL
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea ON ea.id_siswa = st.id_siswa
            LEFT JOIN public.exam_sessions es ON es.sesi_id = ea.sesi_id
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE st.auth_user_id = v_uid
              AND st.status = 'AKTIF'
              AND st.credential_state <> 'LOCKED'
              AND ea.paket_id = v_paket_id
              AND ea.status = 'IN_PROGRESS'
              AND COALESCE(vs.is_blocked, FALSE) = FALSE
              AND COALESCE(vs.is_stopped, FALSE) = FALSE
              AND (ea.deadline_at IS NULL OR now() <= ea.deadline_at + interval '15 seconds')
              AND (vs.pending_grace_until IS NULL OR now() <= vs.pending_grace_until + interval '3 seconds')
              AND (
                  ea.mode <> 'OFFICIAL'
                  OR (
                      es.sesi_id IS NOT NULL
                      AND es.archived_at IS NULL
                      AND es.status = 'AKTIF'
                      AND now() >= ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta')
                  )
              )
        );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 5. Deterministic Canonical Admin Participant Listing & Pagination RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_list_participants(
    p_sesi_id TEXT DEFAULT 'ALL',
    p_physical_room_id TEXT DEFAULT 'ALL',
    p_ruang_id TEXT DEFAULT 'ALL',
    p_kelas TEXT DEFAULT 'ALL',
    p_search TEXT DEFAULT '',
    p_page INTEGER DEFAULT 1,
    p_page_size INTEGER DEFAULT 20
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id  TEXT := public.current_exam_period_id();
    v_page       INT := GREATEST(1, COALESCE(p_page, 1));
    v_page_size  INT := LEAST(50, GREATEST(5, COALESCE(p_page_size, 20)));
    v_offset     INT := (v_page - 1) * v_page_size;
    v_sesi       TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_phys       TEXT := NULLIF(btrim(COALESCE(p_physical_room_id, '')), '');
    v_ruang      TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_kelas      TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_search     TEXT := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
    v_total      INT := 0;
    v_rows       JSONB := '[]'::jsonb;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat melihat daftar peserta.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sesi = 'ALL' THEN v_sesi := NULL; END IF;
    IF v_phys = 'ALL' THEN v_phys := NULL; END IF;
    IF v_ruang = 'ALL' THEN v_ruang := NULL; END IF;
    IF v_kelas = 'ALL' THEN v_kelas := NULL; END IF;

    WITH filtered AS (
        SELECT
            ep.id,
            ep.peserta_id,
            ep.sesi_id,
            ep.id_siswa,
            ep.paket_id,
            ep.mapel,
            ep.ruang_id,
            ep.status,
            ep.pilihan_status,
            ep.period_id,
            ep.updated_at,
            COALESCE(st.nama, ep.id_siswa) AS student_nama,
            st.nis AS student_nis,
            COALESCE(st.kelas, '-') AS student_kelas,
            COALESCE(rm.nama_ruang, ep.ruang_id) AS room_nama,
            rm.physical_room_id,
            COALESCE(pr.nama_ruang_fisik, rm.nama_ruang_fisik) AS room_fisik_nama,
            COALESCE(pr.room_number, 9999) AS room_number,
            COALESCE(rm.group_slot, 'Z') AS group_slot,
            es.tanggal AS session_tanggal,
            to_char(es.jam_mulai, 'HH24:MI') AS session_jam_mulai,
            to_char(es.jam_selesai, 'HH24:MI') AS session_jam_selesai,
            COALESCE(es.kode_sesi, ep.sesi_id) AS session_kode,
            COALESCE(es.nama_sesi, ep.sesi_id) AS session_nama,
            (
                SELECT ea.status
                FROM public.exam_attempts ea
                WHERE ea.mode = 'OFFICIAL'
                  AND ea.sesi_id = ep.sesi_id
                  AND ea.id_siswa = ep.id_siswa
                ORDER BY ea.created_at DESC
                LIMIT 1
            ) AS attempt_status,
            EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.mode = 'OFFICIAL'
                  AND ea.sesi_id = ep.sesi_id
                  AND ea.id_siswa = ep.id_siswa
            ) OR EXISTS (
                SELECT 1
                FROM public.exam_results er
                WHERE er.mode = 'OFFICIAL'
                  AND er.sesi_id = ep.sesi_id
                  AND er.id_siswa = ep.id_siswa
            ) AS has_historical_attempt
        FROM public.exam_participants ep
        LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        LEFT JOIN public.students st ON st.id_siswa = ep.id_siswa
        LEFT JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id
        WHERE ep.archived_at IS NULL
          AND (v_period_id IS NULL OR ep.period_id = v_period_id)
          AND (v_sesi IS NULL OR ep.sesi_id = v_sesi)
          AND (v_ruang IS NULL OR ep.ruang_id = v_ruang)
          AND (v_phys IS NULL OR rm.physical_room_id = v_phys)
          AND (v_kelas IS NULL OR st.kelas = v_kelas)
          AND (
              v_search IS NULL
              OR lower(ep.peserta_id) LIKE '%' || v_search || '%'
              OR lower(ep.id_siswa) LIKE '%' || v_search || '%'
              OR lower(ep.paket_id) LIKE '%' || v_search || '%'
              OR lower(ep.mapel) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.nama, '')) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.nis, '')) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.kelas, '')) LIKE '%' || v_search || '%'
          )
    ),
    counted AS (
        SELECT count(*)::int AS total_cnt FROM filtered
    ),
    paged AS (
        SELECT f.*
        FROM filtered f
        ORDER BY
            f.session_tanggal ASC NULLS LAST,
            f.session_jam_mulai ASC NULLS LAST,
            COALESCE(NULLIF(regexp_replace(f.session_kode, '[^0-9]', '', 'g'), ''), '999999')::int ASC,
            f.sesi_id ASC,
            f.room_number ASC,
            f.group_slot ASC,
            COALESCE(NULLIF(regexp_replace(f.ruang_id, '[^0-9]', '', 'g'), ''), '999999')::int ASC,
            CASE split_part(f.student_kelas, '/', 1)
                WHEN 'X' THEN 1
                WHEN 'XI' THEN 2
                WHEN 'XII' THEN 3
                ELSE 9
            END ASC,
            f.student_kelas ASC,
            lower(f.student_nama) ASC,
            COALESCE(f.student_nis, '') ASC,
            f.peserta_id ASC
        LIMIT v_page_size
        OFFSET v_offset
    )
    SELECT
        COALESCE((SELECT total_cnt FROM counted), 0),
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', p.id,
                        'peserta_id', p.peserta_id,
                        'sesi_id', p.sesi_id,
                        'id_siswa', p.id_siswa,
                        'paket_id', p.paket_id,
                        'mapel', p.mapel,
                        'ruang_id', p.ruang_id,
                        'status', p.status,
                        'pilihan_status', p.pilihan_status,
                        'period_id', p.period_id,
                        'updated_at', p.updated_at,
                        'student_nama', p.student_nama,
                        'student_nis', p.student_nis,
                        'student_kelas', p.student_kelas,
                        'room_nama', p.room_nama,
                        'physical_room_id', p.physical_room_id,
                        'room_fisik_nama', p.room_fisik_nama,
                        'session_tanggal', p.session_tanggal,
                        'session_jam_mulai', p.session_jam_mulai,
                        'session_jam_selesai', p.session_jam_selesai,
                        'session_kode', p.session_kode,
                        'session_nama', p.session_nama,
                        'has_historical_attempt', p.has_historical_attempt,
                        'attempt_status', p.attempt_status
                    )
                )
                FROM paged p
            ),
            '[]'::jsonb
        )
    INTO v_total, v_rows;

    RETURN jsonb_build_object(
        'rows', v_rows,
        'total_count', v_total,
        'page', v_page,
        'page_size', v_page_size,
        'total_pages', GREATEST(1, ceil(v_total::numeric / v_page_size::numeric)::int)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_participants(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_participants(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

-- ============================================================================
-- 6. Safe Transactional Participant Placement Editor (Edit Penempatan Ujian)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_update_exam_participant(
    p_peserta_id TEXT,
    p_target_sesi_id TEXT,
    p_target_ruang_id TEXT,
    p_target_paket_id TEXT DEFAULT NULL,
    p_target_status TEXT DEFAULT 'AKTIF',
    p_reason TEXT DEFAULT NULL,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id         TEXT := public.current_exam_period_id();
    v_reason            TEXT := btrim(COALESCE(p_reason, ''));
    v_target_sesi_id    TEXT := btrim(COALESCE(p_target_sesi_id, ''));
    v_target_ruang_id   TEXT := btrim(COALESCE(p_target_ruang_id, ''));
    v_req_paket_id      TEXT := NULLIF(btrim(COALESCE(p_target_paket_id, '')), '');
    v_target_status     TEXT := upper(btrim(COALESCE(p_target_status, 'AKTIF')));
    v_ep                public.exam_participants%ROWTYPE;
    v_student           public.students%ROWTYPE;
    v_target_sesi       public.exam_sessions%ROWTYPE;
    v_target_room       public.rooms%ROWTYPE;
    v_target_phys       public.physical_rooms%ROWTYPE;
    v_has_phys          BOOLEAN := FALSE;
    v_has_schedule_defs BOOLEAN := FALSE;
    v_eer               public.expected_exam_requirements%ROWTYPE;
    v_resolved_paket_id TEXT;
    v_target_pkg        public.question_packages%ROWTYPE;
    v_current_occ       INT := 0;
    v_phys_cap          INT := 0;
    v_has_proctor       BOOLEAN := FALSE;
    v_now               TIMESTAMPTZ := now();
    v_before            JSONB;
    v_after             JSONB;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat mengubah penempatan peserta.'
            USING ERRCODE = '42501';
    END IF;

    IF length(v_reason) < 5 THEN
        RAISE EXCEPTION 'Alasan perubahan penempatan wajib diisi (minimal 5 karakter).'
            USING ERRCODE = '22023';
    END IF;

    IF v_target_status NOT IN ('AKTIF', 'NONAKTIF') THEN
        RAISE EXCEPTION 'Status penempatan peserta harus AKTIF atau NONAKTIF.'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ep
    FROM public.exam_participants
    WHERE peserta_id = btrim(COALESCE(p_peserta_id, ''))
      AND archived_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Data penempatan peserta "%" tidak ditemukan atau telah diarsipkan.', p_peserta_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_period_id IS NOT NULL AND v_ep.period_id IS DISTINCT FROM v_period_id THEN
        RAISE EXCEPTION 'Penempatan peserta berada di luar periode ujian aktif (%) dan tidak dapat diubah.', v_period_id
            USING ERRCODE = '42501';
    END IF;

    -- Optimistic concurrency lock against stale concurrent edits
    IF p_expected_updated_at IS NOT NULL
       AND abs(extract(epoch FROM (v_ep.updated_at - p_expected_updated_at))) > 0.001
    THEN
        RAISE EXCEPTION 'Data penempatan peserta ini baru saja diubah oleh administrator lain. Muat ulang halaman sebelum menyimpan.'
            USING ERRCODE = '40001';
    END IF;

    -- Hard lock if ANY attempt or result exists for this student on source or target session
    IF EXISTS (
        SELECT 1
        FROM public.exam_attempts ea
        WHERE ea.mode = 'OFFICIAL'
          AND ea.id_siswa = v_ep.id_siswa
          AND ea.sesi_id IN (v_ep.sesi_id, v_target_sesi_id)
    ) OR EXISTS (
        SELECT 1
        FROM public.exam_results er
        WHERE er.mode = 'OFFICIAL'
          AND er.id_siswa = v_ep.id_siswa
          AND er.sesi_id IN (v_ep.sesi_id, v_target_sesi_id)
    ) THEN
        RAISE EXCEPTION 'Penempatan tidak dapat diubah karena peserta sudah memiliki riwayat percobaan atau hasil ujian pada sesi terkait.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_student
    FROM public.students
    WHERE id_siswa = v_ep.id_siswa;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Data induk siswa "%" tidak ditemukan.', v_ep.id_siswa USING ERRCODE = 'P0002';
    END IF;

    IF v_target_status = 'AKTIF' AND v_student.status <> 'AKTIF' THEN
        RAISE EXCEPTION 'Siswa "%" berstatus NONAKTIF sehingga penempatannya tidak dapat diaktifkan.', v_student.nama
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_target_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = v_target_sesi_id
      AND es.archived_at IS NULL
      AND (v_ep.period_id IS NULL OR es.period_id = v_ep.period_id)
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi tujuan "%" tidak ditemukan pada periode aktif.', v_target_sesi_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_target_status = 'AKTIF' AND v_target_sesi.status IN ('NONAKTIF', 'SELESAI') THEN
        RAISE EXCEPTION 'Sesi tujuan "%" berstatus % sehingga tidak dapat menerima penempatan aktif.',
            v_target_sesi.sesi_id, v_target_sesi.status
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_target_room
    FROM public.rooms rm
    WHERE rm.ruang_id = v_target_ruang_id
      AND rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang / kelompok tujuan "%" tidak ditemukan atau tidak aktif.', v_target_ruang_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_target_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_target_phys
        FROM public.physical_rooms pr
        WHERE pr.physical_room_id = v_target_room.physical_room_id
          AND pr.archived_at IS NULL
          AND pr.status = 'AKTIF'
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Ruang fisik induk (%) tidak aktif atau telah diarsipkan.', v_target_room.physical_room_id
                USING ERRCODE = '42501';
        END IF;
        v_has_phys := TRUE;
    END IF;

    -- Prevent duplicate or silent overwrite on destination session
    IF EXISTS (
        SELECT 1
        FROM public.exam_participants dup
        WHERE dup.id_siswa = v_ep.id_siswa
          AND dup.sesi_id = v_target_sesi.sesi_id
          AND dup.peserta_id <> v_ep.peserta_id
          AND dup.archived_at IS NULL
          AND (v_ep.period_id IS NULL OR dup.period_id = v_ep.period_id)
    ) THEN
        RAISE EXCEPTION 'Siswa "%" sudah memiliki penempatan pada sesi "%". Perubahan dibatalkan untuk mencegah duplikasi jadwal.',
            v_student.nama, v_target_sesi.sesi_id
            USING ERRCODE = '23505';
    END IF;

    -- Prevent overlapping time slots on the same date for active placements
    IF v_target_status = 'AKTIF' AND EXISTS (
        SELECT 1
        FROM public.exam_participants other_ep
        JOIN public.exam_sessions other_es
          ON other_es.sesi_id = other_ep.sesi_id
         AND other_es.archived_at IS NULL
        WHERE other_ep.id_siswa = v_ep.id_siswa
          AND other_ep.peserta_id <> v_ep.peserta_id
          AND other_ep.archived_at IS NULL
          AND other_ep.status = 'AKTIF'
          AND (v_ep.period_id IS NULL OR other_ep.period_id = v_ep.period_id)
          AND other_es.tanggal = v_target_sesi.tanggal
          AND other_es.jam_mulai < v_target_sesi.jam_selesai
          AND v_target_sesi.jam_mulai < other_es.jam_selesai
    ) THEN
        RAISE EXCEPTION 'Jadwal sesi tujuan (%) bentrok jam pelaksanaan dengan sesi aktif lain milik siswa pada tanggal %.',
            v_target_sesi.sesi_id, v_target_sesi.tanggal
            USING ERRCODE = '42501';
    END IF;

    -- Canonical schedule validation against expected_exam_requirements
    SELECT EXISTS (
        SELECT 1
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_ep.period_id
          AND eer.status = 'AKTIF'
    ) INTO v_has_schedule_defs;

    IF v_has_schedule_defs THEN
        SELECT * INTO v_eer
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_ep.period_id
          AND eer.sesi_id = v_target_sesi.sesi_id
          AND eer.rombel = v_student.kelas
          AND eer.status = 'AKTIF'
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Kelas % tidak dijadwalkan mengikuti sesi "%" berdasarkan jadwal resmi sekolah.',
                v_student.kelas, v_target_sesi.sesi_id
                USING ERRCODE = '42501';
        END IF;

        IF array_length(v_eer.expected_paket_ids, 1) = 1 THEN
            v_resolved_paket_id := v_eer.expected_paket_ids[1];
            IF v_req_paket_id IS NOT NULL AND v_req_paket_id <> v_resolved_paket_id THEN
                RAISE EXCEPTION 'Paket soal "%" tidak sesuai jadwal resmi kelas % pada sesi "%" (paket sah: %).',
                    v_req_paket_id, v_student.kelas, v_target_sesi.sesi_id, v_resolved_paket_id
                    USING ERRCODE = '42501';
            END IF;
        ELSE
            IF v_req_paket_id IS NOT NULL THEN
                IF NOT (v_req_paket_id = ANY(v_eer.expected_paket_ids)) THEN
                    RAISE EXCEPTION 'Paket soal "%" bukan paket sah untuk kelas % pada sesi "%" (pilihan resmi: %).',
                        v_req_paket_id, v_student.kelas, v_target_sesi.sesi_id, array_to_string(v_eer.expected_paket_ids, ', ')
                        USING ERRCODE = '42501';
                END IF;
                v_resolved_paket_id := v_req_paket_id;
            ELSIF v_ep.paket_id = ANY(v_eer.expected_paket_ids) THEN
                v_resolved_paket_id := v_ep.paket_id;
            ELSE
                RAISE EXCEPTION 'Sesi "%" untuk kelas % memiliki beberapa paket resmi (%); pilih paket yang sesuai terlebih dahulu.',
                    v_target_sesi.sesi_id, v_student.kelas, array_to_string(v_eer.expected_paket_ids, ', ')
                    USING ERRCODE = '22023';
            END IF;
        END IF;
    ELSE
        v_resolved_paket_id := COALESCE(v_req_paket_id, v_ep.paket_id);
    END IF;

    SELECT * INTO v_target_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_resolved_paket_id
      AND qp.archived_at IS NULL
      AND qp.status = 'AKTIF';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tujuan "%" tidak ditemukan atau belum berstatus AKTIF.', v_resolved_paket_id
            USING ERRCODE = 'P0002';
    END IF;

    -- Capacity & proctor coverage validation when activating or moving an active placement
    IF v_target_status = 'AKTIF' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.proctor_session_assignments psa
            WHERE psa.sesi_id = v_target_sesi.sesi_id
              AND psa.status = 'AKTIF'
              AND psa.archived_at IS NULL
              AND public.are_rooms_in_same_physical_room(psa.ruang_id, v_target_room.ruang_id)
        ) INTO v_has_proctor;

        IF NOT v_has_proctor THEN
            RAISE EXCEPTION 'Ruang tujuan (%) pada sesi "%" belum memiliki pengawas aktif sehingga penempatan tidak dapat diaktifkan.',
                COALESCE(v_target_phys.nama_ruang_fisik, v_target_room.nama_ruang), v_target_sesi.sesi_id
                USING ERRCODE = '42501';
        END IF;

        IF v_has_phys THEN
            v_phys_cap := v_target_phys.kapasitas_fisik;
            SELECT count(DISTINCT ep2.id_siswa)::int INTO v_current_occ
            FROM public.exam_participants ep2
            JOIN public.rooms rm2 ON rm2.ruang_id = ep2.ruang_id AND rm2.archived_at IS NULL
            WHERE ep2.sesi_id = v_target_sesi.sesi_id
              AND rm2.physical_room_id = v_target_phys.physical_room_id
              AND ep2.peserta_id <> v_ep.peserta_id
              AND ep2.status = 'AKTIF'
              AND ep2.archived_at IS NULL
              AND (v_ep.period_id IS NULL OR ep2.period_id = v_ep.period_id);
        ELSE
            v_phys_cap := v_target_room.kapasitas;
            SELECT count(DISTINCT ep2.id_siswa)::int INTO v_current_occ
            FROM public.exam_participants ep2
            WHERE ep2.sesi_id = v_target_sesi.sesi_id
              AND ep2.ruang_id = v_target_room.ruang_id
              AND ep2.peserta_id <> v_ep.peserta_id
              AND ep2.status = 'AKTIF'
              AND ep2.archived_at IS NULL
              AND (v_ep.period_id IS NULL OR ep2.period_id = v_ep.period_id);
        END IF;

        IF (v_current_occ + 1) > v_phys_cap THEN
            RAISE EXCEPTION 'Kapasitas ruang tujuan % sudah penuh (%/% kursi) pada sesi "%".',
                COALESCE(v_target_phys.nama_ruang_fisik, v_target_room.nama_ruang), v_current_occ, v_phys_cap, v_target_sesi.sesi_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    v_before := jsonb_build_object(
        'sesi_id', v_ep.sesi_id,
        'ruang_id', v_ep.ruang_id,
        'paket_id', v_ep.paket_id,
        'mapel', v_ep.mapel,
        'status', v_ep.status
    );

    UPDATE public.exam_participants
    SET
        sesi_id    = v_target_sesi.sesi_id,
        ruang_id   = v_target_room.ruang_id,
        paket_id   = v_target_pkg.paket_id,
        mapel      = v_target_pkg.mapel,
        status     = v_target_status,
        updated_at = v_now
    WHERE id = v_ep.id
    RETURNING * INTO v_ep;

    v_after := jsonb_build_object(
        'sesi_id', v_ep.sesi_id,
        'ruang_id', v_ep.ruang_id,
        'paket_id', v_ep.paket_id,
        'mapel', v_ep.mapel,
        'status', v_ep.status
    );

    INSERT INTO public.activity_logs (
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
        v_ep.sesi_id,
        v_ep.paket_id,
        v_ep.id_siswa,
        v_student.nama,
        v_student.kelas,
        v_ep.mapel,
        v_ep.ruang_id,
        'ADMIN_EDIT_PARTICIPANT',
        format(
            'Edit penempatan %s | sebelum=%s | sesudah=%s | alasan=%s',
            v_ep.peserta_id,
            v_before::text,
            v_after::text,
            v_reason
        ),
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'updated', TRUE,
        'peserta_id', v_ep.peserta_id,
        'id_siswa', v_ep.id_siswa,
        'student_nama', v_student.nama,
        'student_kelas', v_student.kelas,
        'before', v_before,
        'after', v_after,
        'reason', v_reason,
        'updated_at', v_ep.updated_at,
        'physical_room_id', CASE WHEN v_has_phys THEN v_target_phys.physical_room_id ELSE NULL END,
        'room_fisik_nama', CASE WHEN v_has_phys THEN v_target_phys.nama_ruang_fisik ELSE v_target_room.nama_ruang END,
        'room_nama', v_target_room.nama_ruang
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_update_exam_participant(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_update_exam_participant(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO authenticated;
