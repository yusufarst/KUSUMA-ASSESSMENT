-- Migration 16: Phase 4B Dynamic Room Capacity Separation, Per-Session Operational Seat Allocations
-- & Concurrent-Window Physical Capacity Validation.
-- Preserves Migration 11 archive immutability, Migration 12 SECURITY INVOKER / single-pass RLS hygiene,
-- and non-secret readiness contract while cleanly decoupling:
--   1. Physical room ceiling (`rooms.kapasitas`)
--   2. Session-specific required seats (`required_seats` = distinct valid assigned participants)
--   3. Session-specific operational seat allocation (`room_session_allocations` AUTO / MANUAL)
--   4. Authoritative denominator (`expected_exam_requirements.expected_student_count`, never reduced to mask missing students)

-- ============================================================================
-- 1. Session-Room Operational Seat Allocations Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.room_session_allocations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    allocation_key  TEXT NOT NULL UNIQUE CHECK (btrim(allocation_key) <> ''),
    period_id       TEXT NOT NULL REFERENCES public.exam_periods(period_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    sesi_id         TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id        TEXT NOT NULL REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE CASCADE,
    allocated_seats INTEGER NOT NULL CHECK (allocated_seats >= 0),
    allocation_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (allocation_mode IN ('AUTO', 'MANUAL')),
    notes           TEXT,
    archived_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_room_session_allocations_active_slot
    ON public.room_session_allocations (sesi_id, ruang_id)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_room_session_allocations_period_id
    ON public.room_session_allocations (period_id)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_room_session_allocations_ruang_id
    ON public.room_session_allocations (ruang_id)
    WHERE archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_room_session_allocations_updated_at ON public.room_session_allocations;
CREATE TRIGGER trg_room_session_allocations_updated_at
    BEFORE UPDATE ON public.room_session_allocations
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_default_period_room_session_allocations ON public.room_session_allocations;
CREATE TRIGGER trg_default_period_room_session_allocations
    BEFORE INSERT ON public.room_session_allocations
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_default_operational_period();

ALTER TABLE public.room_session_allocations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.room_session_allocations FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.room_session_allocations TO authenticated;

DROP POLICY IF EXISTS room_session_allocations_select_policy ON public.room_session_allocations;
CREATE POLICY room_session_allocations_select_policy ON public.room_session_allocations
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (SELECT public.is_proctor())
            AND (SELECT public.is_proctor_for_room(sesi_id, ruang_id))
        )
    );

DROP POLICY IF EXISTS room_session_allocations_admin_write_policy ON public.room_session_allocations;
CREATE POLICY room_session_allocations_admin_write_policy ON public.room_session_allocations
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- ============================================================================
-- 2. Admin RPC to Configure or Reset Per-Session Operational Allocation
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_set_room_session_allocation(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_allocated_seats INTEGER DEFAULT NULL,
    p_mode TEXT DEFAULT 'MANUAL',
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_mode             TEXT := upper(btrim(COALESCE(p_mode, 'MANUAL')));
    v_session          public.exam_sessions%ROWTYPE;
    v_room             public.rooms%ROWTYPE;
    v_required_seats   INTEGER := 0;
    v_effective_seats  INTEGER := 0;
    v_period_id        TEXT;
    v_alloc_key        TEXT;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat mengatur alokasi kursi sesi-ruang.'
            USING ERRCODE = '42501';
    END IF;

    IF v_mode NOT IN ('AUTO', 'MANUAL') THEN
        RAISE EXCEPTION 'Mode alokasi harus AUTO atau MANUAL.'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_session
    FROM public.exam_sessions es
    WHERE es.sesi_id = p_sesi_id
      AND es.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian % tidak ditemukan atau telah diarsipkan.', p_sesi_id
            USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_room
    FROM public.rooms rm
    WHERE rm.ruang_id = p_ruang_id
      AND rm.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang ujian % tidak ditemukan atau telah diarsipkan.', p_ruang_id
            USING ERRCODE = 'P0002';
    END IF;

    v_period_id := COALESCE(v_session.period_id, public.current_exam_period_id());

    SELECT count(DISTINCT ep.id_siswa)::int
    INTO v_required_seats
    FROM public.exam_participants ep
    JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
    WHERE ep.sesi_id = p_sesi_id
      AND ep.ruang_id = p_ruang_id
      AND ep.archived_at IS NULL
      AND ep.status = 'AKTIF'
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_mode = 'AUTO' THEN
        v_effective_seats := v_required_seats;
    ELSE
        IF p_allocated_seats IS NULL OR p_allocated_seats < 0 THEN
            RAISE EXCEPTION 'Jumlah alokasi kursi manual tidak boleh kosong atau negatif.'
                USING ERRCODE = '22023';
        END IF;
        IF p_allocated_seats > v_room.kapasitas THEN
            RAISE EXCEPTION 'Alokasi operasional (% kursi) tidak boleh melebihi kapasitas fisik ruang % (% kursi).',
                p_allocated_seats, v_room.nama_ruang, v_room.kapasitas
                USING ERRCODE = 'P0001';
        END IF;
        v_effective_seats := p_allocated_seats;
    END IF;

    v_alloc_key := p_sesi_id || '::' || p_ruang_id;

    INSERT INTO public.room_session_allocations (
        allocation_key,
        period_id,
        sesi_id,
        ruang_id,
        allocated_seats,
        allocation_mode,
        notes,
        archived_at
    )
    VALUES (
        v_alloc_key,
        v_period_id,
        p_sesi_id,
        p_ruang_id,
        v_effective_seats,
        v_mode,
        NULLIF(btrim(COALESCE(p_notes, '')), ''),
        NULL
    )
    ON CONFLICT (allocation_key) DO UPDATE SET
        period_id = EXCLUDED.period_id,
        allocated_seats = EXCLUDED.allocated_seats,
        allocation_mode = EXCLUDED.allocation_mode,
        notes = EXCLUDED.notes,
        archived_at = NULL,
        updated_at = now();

    RETURN jsonb_build_object(
        'sesi_id', p_sesi_id,
        'ruang_id', p_ruang_id,
        'period_id', v_period_id,
        'physical_capacity', v_room.kapasitas,
        'required_seats', v_required_seats,
        'allocated_seats', v_effective_seats,
        'allocation_mode', v_mode,
        'remaining_physical_seats', GREATEST(0, v_room.kapasitas - GREATEST(v_required_seats, v_effective_seats)),
        'over_physical_seats', GREATEST(0, GREATEST(v_required_seats, v_effective_seats) - v_room.kapasitas),
        'allocation_deficit_seats', CASE WHEN v_mode = 'MANUAL' THEN GREATEST(0, v_required_seats - v_effective_seats) ELSE 0 END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 3. Authoritative Dynamic Readiness RPC (Separating Physical Capacity vs Session Need vs Allocation)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_exam_readiness(
    p_period_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id              TEXT := COALESCE(NULLIF(btrim(p_period_id), ''), public.current_exam_period_id());
    v_period_row             public.exam_periods%ROWTYPE;
    v_has_req                BOOLEAN := FALSE;
    v_total_students_active  INT := 0;
    v_ready_students_auth    INT := 0;
    v_pending_students_auth  INT := 0;
    v_locked_students_auth   INT := 0;
    v_unlinked_students      INT := 0;
    v_req_proctors_count     INT := 0;
    v_ready_proctors_count   INT := 0;
    v_issues                 JSONB := '[]'::jsonb;
    v_first_day_date         DATE;
    v_expected_participants  INT := 0;
    v_actual_participants    INT := 0;
    v_expected_packages      INT := 0;
    v_actual_packages        INT := 0;
    v_expected_sessions      INT := 0;
    v_actual_sessions        INT := 0;
    v_expected_proctor_slots INT := 0;
    v_actual_proctor_slots   INT := 0;
    v_day1_exp_parts         INT := 0;
    v_day1_act_parts         INT := 0;
    v_day1_exp_sessions      INT := 0;
    v_day1_act_sessions      INT := 0;
    v_day1_exp_pkgs          INT := 0;
    v_day1_act_pkgs          INT := 0;
    v_day1_exp_proctors      INT := 0;
    v_day1_act_proctors      INT := 0;
    v_day1_blockers          INT := 0;
    v_capacity_violations    INT := 0;
    v_schedule_conflicts     INT := 0;
    v_blocker_count          INT := 0;
    v_overall_pct            INT := 0;
    v_day1_pct               INT := 0;
    v_overall_status         TEXT := 'NOT_VERIFIED';
    v_day1_status            TEXT := 'NOT_VERIFIED';
    v_total_physical_cap     INT := 0;
    v_total_cum_placements   INT := 0;
    v_peak_concurrent_req    INT := 0;
    v_by_grade               JSONB := '[]'::jsonb;
    v_by_rombel              JSONB := '[]'::jsonb;
    v_by_date                JSONB := '[]'::jsonb;
    v_by_session             JSONB := '[]'::jsonb;
    v_by_subject             JSONB := '[]'::jsonb;
    v_by_room                JSONB := '[]'::jsonb;
    v_room_session_slots     JSONB := '[]'::jsonb;
    v_tmp_rec                RECORD;
    v_grade_val              TEXT;
    v_grade_json             JSONB;
    v_first_day_sesi_ids     TEXT[] := '{}'::text[];
    v_expected_num           BIGINT;
    v_actual_num             BIGINT;
    v_raw_pct                INT;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat membaca kesiapan ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_period_id IS NULL THEN
        RETURN jsonb_build_object(
            'available', TRUE,
            'period', NULL,
            'overall', jsonb_build_object(
                'status', 'NOT_VERIFIED',
                'completion_pct', 0,
                'is_fully_ready', FALSE,
                'blocker_count', 1
            ),
            'issues', jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'NO-ACTIVE-PERIOD',
                    'issue_type', 'UNKNOWN_REQUIREMENTS',
                    'severity', 'BLOCKER',
                    'scope', 'PERIOD',
                    'message_id', 'Belum ada periode ujian aktif yang ditetapkan di sistem.',
                    'route', '/admin/pengaturan',
                    'filters', '{}'::jsonb
                )
            )
        );
    END IF;

    SELECT * INTO v_period_row
    FROM public.exam_periods ep
    WHERE ep.period_id = v_period_id
    LIMIT 1;

    SELECT EXISTS (
        SELECT 1
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF'
    ) INTO v_has_req;

    -- Physical ceiling sum and cumulative placements separated cleanly
    SELECT COALESCE(sum(rm.kapasitas), 0)::int
    INTO v_total_physical_cap
    FROM public.rooms rm
    WHERE rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
      AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    SELECT count(*)::int
    INTO v_total_cum_placements
    FROM public.exam_participants ep
    JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
    WHERE es.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND ep.status = 'AKTIF'
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    -- Account health checks
    SELECT
        count(*)::int,
        count(*) FILTER (
            WHERE st.auth_user_id IS NOT NULL
              AND st.credential_state <> 'LOCKED'
              AND ur.active = TRUE
              AND ur.must_change_password = FALSE
        )::int,
        count(*) FILTER (
            WHERE st.auth_user_id IS NOT NULL
              AND st.credential_state <> 'LOCKED'
              AND ur.active = TRUE
              AND ur.must_change_password = TRUE
        )::int,
        count(*) FILTER (
            WHERE st.credential_state = 'LOCKED' OR ur.active = FALSE
        )::int,
        count(*) FILTER (WHERE st.auth_user_id IS NULL OR ur.user_id IS NULL)::int
    INTO
        v_total_students_active,
        v_ready_students_auth,
        v_pending_students_auth,
        v_locked_students_auth,
        v_unlinked_students
    FROM public.students st
    LEFT JOIN public.user_roles ur ON ur.user_id = st.auth_user_id
    WHERE st.status = 'AKTIF';

    IF v_unlinked_students > 0 OR v_locked_students_auth > 0 OR v_pending_students_auth > 0 THEN
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'ACC-STUDENTS-AUTH',
                'issue_type', 'ACCOUNT_NOT_READY',
                'severity', CASE WHEN (v_unlinked_students + v_locked_students_auth) > 0 THEN 'BLOCKER' ELSE 'WARNING' END,
                'scope', 'PERIOD',
                'exam_date', NULL,
                'is_first_day', FALSE,
                'sesi_id', NULL,
                'kode_sesi', NULL,
                'nama_sesi', NULL,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', NULL,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', v_total_students_active,
                'actual_count', v_ready_students_auth,
                'missing_count', GREATEST(0, v_total_students_active - v_ready_students_auth),
                'message_id', format(
                    '%s dari %s akun siswa aktif belum siap login langsung (%s belum tertaut, %s terkunci, %s wajib ubah sandi).',
                    GREATEST(0, v_total_students_active - v_ready_students_auth),
                    v_total_students_active,
                    v_unlinked_students,
                    v_locked_students_auth,
                    v_pending_students_auth
                ),
                'route', '/admin/pengguna/siswa',
                'filters', jsonb_build_object('status', 'AKTIF')
            )
        );
    END IF;

    IF NOT v_has_req THEN
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'NO-EXPECTED-REQUIREMENTS',
                'issue_type', 'UNKNOWN_REQUIREMENTS',
                'severity', 'BLOCKER',
                'scope', 'PERIOD',
                'exam_date', COALESCE(v_period_row.start_date::text, NULL),
                'is_first_day', FALSE,
                'sesi_id', NULL,
                'kode_sesi', NULL,
                'nama_sesi', NULL,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', NULL,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', 0,
                'actual_count', 0,
                'missing_count', 0,
                'message_id', format('Kebutuhan resmi periode "%s" belum dimuat sehingga kesiapan belum dapat diverifikasi.', COALESCE(v_period_row.nama_periode, v_period_id)),
                'route', '/admin/persiapan',
                'filters', '{}'::jsonb
            )
        );

        RETURN jsonb_build_object(
            'available', TRUE,
            'period', jsonb_build_object(
                'period_id', v_period_id,
                'nama_periode', COALESCE(v_period_row.nama_periode, v_period_id),
                'academic_year', COALESCE(v_period_row.academic_year, ''),
                'semester', COALESCE(v_period_row.semester, 'GANJIL'),
                'exam_type', COALESCE(v_period_row.exam_type, 'ASAS')
            ),
            'methodology', 'Perbandingan menyeluruh terhadap kebutuhan resmi terjadwal; data kosong atau belum terverifikasi tidak pernah dibulatkan menjadi 100%.',
            'overall', jsonb_build_object(
                'status', 'NOT_VERIFIED',
                'completion_pct', 0,
                'is_fully_ready', FALSE,
                'blocker_count', jsonb_array_length(v_issues),
                'expected_participants', 0,
                'actual_participants', 0,
                'expected_packages', 0,
                'actual_packages', 0,
                'expected_sessions', 0,
                'actual_sessions', 0,
                'expected_proctor_slots', 0,
                'actual_proctor_slots', 0,
                'expected_accounts', v_total_students_active,
                'actual_accounts', v_ready_students_auth,
                'capacity_violations', 0,
                'schedule_conflicts', 0,
                'pending_activation_accounts', v_pending_students_auth,
                'total_physical_capacity', v_total_physical_cap,
                'total_cumulative_placements', v_total_cum_placements,
                'peak_concurrent_required_seats', 0
            ),
            'first_day', jsonb_build_object(
                'exam_date', COALESCE(v_period_row.start_date::text, NULL),
                'status', 'NOT_VERIFIED',
                'completion_pct', 0,
                'is_fully_ready', FALSE,
                'blocker_count', 1,
                'expected_participants', 0,
                'actual_participants', 0,
                'expected_sessions', 0,
                'actual_sessions', 0,
                'expected_packages', 0,
                'actual_packages', 0,
                'expected_proctor_slots', 0,
                'actual_proctor_slots', 0,
                'sessions', '[]'::jsonb
            ),
            'by_grade', '[]'::jsonb,
            'by_rombel', '[]'::jsonb,
            'by_date', '[]'::jsonb,
            'by_session', '[]'::jsonb,
            'by_subject', '[]'::jsonb,
            'by_room', '[]'::jsonb,
            'room_session_slots', '[]'::jsonb,
            'issues', v_issues
        );
    END IF;

    SELECT MIN(eer.exam_date) INTO v_first_day_date
    FROM public.expected_exam_requirements eer
    WHERE eer.period_id = v_period_id
      AND eer.status = 'AKTIF'
      AND eer.is_first_day = TRUE;

    IF v_first_day_date IS NULL THEN
        SELECT MIN(eer.exam_date) INTO v_first_day_date
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF';
    END IF;

    SELECT COALESCE(array_agg(DISTINCT eer.sesi_id), '{}'::text[])
    INTO v_first_day_sesi_ids
    FROM public.expected_exam_requirements eer
    WHERE eer.period_id = v_period_id
      AND eer.status = 'AKTIF'
      AND (eer.is_first_day = TRUE OR eer.exam_date = v_first_day_date);

    -- ------------------------------------------------------------------------
    -- Package Readiness Checks
    -- ------------------------------------------------------------------------
    FOR v_tmp_rec IN
        SELECT
            epr.paket_id,
            epr.grade,
            epr.mapel,
            epr.min_question_count,
            epr.expected_student_count,
            epr.expected_sessions,
            epr.is_religious_package,
            qp.paket_id AS live_paket_id,
            qp.status AS live_status,
            qp.archived_at AS live_archived_at,
            qp.period_id AS live_period_id,
            qp.grade AS live_grade,
            qp.mapel AS live_mapel,
            (
                SELECT count(*)::int
                FROM public.questions q
                WHERE q.paket_id = epr.paket_id
                  AND q.status = 'AKTIF'
                  AND q.archived_at IS NULL
            ) AS active_q_count,
            (
                SELECT count(*)::int
                FROM public.questions q
                WHERE q.paket_id = epr.paket_id
                  AND q.status = 'AKTIF'
                  AND q.archived_at IS NULL
                  AND jsonb_typeof(q.media_keys) = 'array'
                  AND jsonb_array_length(q.media_keys) > 0
                  AND EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements_text(q.media_keys) AS mk
                      WHERE NOT EXISTS (
                          SELECT 1
                          FROM public.exam_media_assets ema
                          WHERE ema.paket_id = q.paket_id
                            AND ema.object_key = mk
                      )
                  )
            ) AS broken_media_q_count
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id
          AND epr.status = 'AKTIF'
        ORDER BY epr.grade, epr.mapel, epr.paket_id
    LOOP
        v_expected_packages := v_expected_packages + 1;
        IF v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN
            v_day1_exp_pkgs := v_day1_exp_pkgs + 1;
        END IF;

        IF v_tmp_rec.live_paket_id IS NULL
           OR v_tmp_rec.live_archived_at IS NOT NULL
           OR COALESCE(v_tmp_rec.live_period_id, v_period_id) <> v_period_id
           OR v_tmp_rec.live_status <> 'AKTIF'
           OR v_tmp_rec.active_q_count < v_tmp_rec.min_question_count
           OR COALESCE(v_tmp_rec.live_grade, v_tmp_rec.grade) <> v_tmp_rec.grade
           OR upper(btrim(COALESCE(v_tmp_rec.live_mapel, ''))) <> upper(btrim(v_tmp_rec.mapel))
           OR v_tmp_rec.broken_media_q_count > 0
        THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'PKG-' || v_tmp_rec.paket_id,
                    'issue_type', CASE
                        WHEN v_tmp_rec.live_paket_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL THEN 'MISSING_PACKAGE'
                        WHEN v_tmp_rec.live_status <> 'AKTIF' THEN 'INACTIVE_PACKAGE'
                        WHEN v_tmp_rec.broken_media_q_count > 0 THEN 'MISSING_MEDIA'
                        WHEN COALESCE(v_tmp_rec.live_grade, '') <> v_tmp_rec.grade OR upper(btrim(COALESCE(v_tmp_rec.live_mapel, ''))) <> upper(btrim(v_tmp_rec.mapel)) THEN 'PACKAGE_METADATA_MISMATCH'
                        ELSE 'INCOMPLETE_QUESTIONS'
                    END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', NULL,
                    'is_first_day', (v_tmp_rec.expected_sessions && v_first_day_sesi_ids),
                    'sesi_id', COALESCE(v_tmp_rec.expected_sessions[1], NULL),
                    'kode_sesi', NULL,
                    'nama_sesi', NULL,
                    'grade', v_tmp_rec.grade,
                    'rombel', NULL,
                    'subject', v_tmp_rec.mapel,
                    'paket_id', v_tmp_rec.paket_id,
                    'ruang_id', NULL,
                    'kode_ruang', NULL,
                    'nama_ruang', NULL,
                    'expected_count', v_tmp_rec.min_question_count,
                    'actual_count', LEAST(v_tmp_rec.active_q_count, v_tmp_rec.min_question_count),
                    'missing_count', GREATEST(0, v_tmp_rec.min_question_count - v_tmp_rec.active_q_count),
                    'message_id', CASE
                        WHEN v_tmp_rec.live_paket_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL
                            THEN format('Paket soal resmi "%s" (Kelas %s · %s) belum tersedia.', v_tmp_rec.paket_id, v_tmp_rec.grade, v_tmp_rec.mapel)
                        WHEN v_tmp_rec.live_status <> 'AKTIF'
                            THEN format('Paket soal "%s" berstatus %s (harus AKTIF).', v_tmp_rec.paket_id, v_tmp_rec.live_status)
                        WHEN v_tmp_rec.broken_media_q_count > 0
                            THEN format('Paket soal "%s" memiliki %s butir soal dengan aset gambar privat belum terdaftar.', v_tmp_rec.paket_id, v_tmp_rec.broken_media_q_count)
                        WHEN COALESCE(v_tmp_rec.live_grade, '') <> v_tmp_rec.grade
                            THEN format('Metadata kelas paket "%s" tercatat "%s", seharusnya "%s".', v_tmp_rec.paket_id, COALESCE(v_tmp_rec.live_grade, 'Kosong'), v_tmp_rec.grade)
                        ELSE format('Paket soal "%s" baru memiliki %s/%s butir soal aktif.', v_tmp_rec.paket_id, v_tmp_rec.active_q_count, v_tmp_rec.min_question_count)
                    END,
                    'route', '/admin/paket-soal',
                    'filters', jsonb_build_object('paket', v_tmp_rec.paket_id, 'grade', v_tmp_rec.grade, 'mapel', v_tmp_rec.mapel)
                )
            );
        ELSE
            v_actual_packages := v_actual_packages + 1;
            IF v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN
                v_day1_act_pkgs := v_day1_act_pkgs + 1;
            END IF;
        END IF;
    END LOOP;

    -- ------------------------------------------------------------------------
    -- Session & Token Readiness Checks
    -- ------------------------------------------------------------------------
    FOR v_tmp_rec IN
        WITH expected_sess AS (
            SELECT
                eer.sesi_id,
                min(eer.kode_sesi) AS kode_sesi,
                min(eer.exam_date) AS exam_date,
                bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id
              AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id
        )
        SELECT
            xs.sesi_id,
            xs.kode_sesi,
            xs.exam_date,
            xs.is_first_day,
            es.sesi_id AS live_sesi_id,
            es.nama_sesi,
            es.tanggal AS live_tanggal,
            es.jam_mulai,
            es.jam_selesai,
            es.durasi_menit,
            es.status AS live_status,
            es.archived_at AS live_archived_at,
            es.period_id AS live_period_id,
            (btrim(COALESCE(es.token, '')) <> '') AS has_valid_token
        FROM expected_sess xs
        LEFT JOIN public.exam_sessions es ON es.sesi_id = xs.sesi_id
        ORDER BY xs.exam_date, xs.sesi_id
    LOOP
        v_expected_sessions := v_expected_sessions + 1;
        IF v_tmp_rec.is_first_day THEN
            v_day1_exp_sessions := v_day1_exp_sessions + 1;
        END IF;

        IF v_tmp_rec.live_sesi_id IS NULL
           OR v_tmp_rec.live_archived_at IS NOT NULL
           OR COALESCE(v_tmp_rec.live_period_id, v_period_id) <> v_period_id
           OR v_tmp_rec.live_status = 'NONAKTIF'
           OR v_tmp_rec.live_tanggal IS DISTINCT FROM v_tmp_rec.exam_date
           OR v_tmp_rec.jam_mulai IS NULL
           OR v_tmp_rec.jam_selesai IS NULL
           OR v_tmp_rec.jam_selesai <= v_tmp_rec.jam_mulai
           OR COALESCE(v_tmp_rec.durasi_menit, 0) <= 0
           OR NOT v_tmp_rec.has_valid_token
        THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'SES-' || v_tmp_rec.sesi_id,
                    'issue_type', CASE
                        WHEN v_tmp_rec.live_sesi_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL THEN 'MISSING_SESSION'
                        WHEN NOT v_tmp_rec.has_valid_token THEN 'MISSING_TOKEN'
                        WHEN v_tmp_rec.live_status = 'NONAKTIF' THEN 'INACTIVE_SESSION'
                        ELSE 'INVALID_SESSION_SCHEDULE'
                    END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', NULL,
                    'rombel', NULL,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', NULL,
                    'kode_ruang', NULL,
                    'nama_ruang', NULL,
                    'expected_count', 1,
                    'actual_count', 0,
                    'missing_count', 1,
                    'message_id', CASE
                        WHEN v_tmp_rec.live_sesi_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL
                            THEN format('Jadwal sesi resmi %s (%s) belum tersedia.', v_tmp_rec.kode_sesi, to_char(v_tmp_rec.exam_date, 'DD Mon YYYY'))
                        WHEN NOT v_tmp_rec.has_valid_token
                            THEN format('Token masuk sesi %s (%s) belum dikonfigurasi.', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY'))
                        WHEN v_tmp_rec.live_status = 'NONAKTIF'
                            THEN format('Sesi %s berstatus NONAKTIF.', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi))
                        ELSE format('Konfigurasi tanggal/waktu sesi %s tidak sesuai jadwal resmi (%s).', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY'))
                    END,
                    'route', '/admin/sesi',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id)
                )
            );
        ELSE
            v_actual_sessions := v_actual_sessions + 1;
            IF v_tmp_rec.is_first_day THEN
                v_day1_act_sessions := v_day1_act_sessions + 1;
            END IF;
        END IF;
    END LOOP;

    -- ------------------------------------------------------------------------
    -- Participant Assignment Checks (Per Rombel x Session against Expected Slots)
    -- ------------------------------------------------------------------------
    FOR v_tmp_rec IN
        WITH slot_eval AS (
            SELECT
                eer.sesi_id,
                eer.kode_sesi,
                eer.exam_date,
                (eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
                eer.grade,
                eer.rombel,
                eer.subject_label,
                eer.expected_paket_ids,
                eer.expected_student_count,
                eer.expected_room_ids,
                (
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    JOIN public.students st ON st.id_siswa = ep.id_siswa
                    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                    WHERE ep.sesi_id = eer.sesi_id
                      AND ep.archived_at IS NULL
                      AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                      AND st.status = 'AKTIF'
                      AND st.kelas = eer.rombel
                      AND rm.archived_at IS NULL
                      AND rm.status = 'AKTIF'
                      AND ep.paket_id = ANY(eer.expected_paket_ids)
                ) AS actual_valid_count
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id
              AND eer.status = 'AKTIF'
        )
        SELECT se.*, es.nama_sesi
        FROM slot_eval se
        LEFT JOIN public.exam_sessions es ON es.sesi_id = se.sesi_id AND es.archived_at IS NULL
        ORDER BY se.exam_date, se.sesi_id, se.grade, se.rombel
    LOOP
        v_expected_participants := v_expected_participants + v_tmp_rec.expected_student_count;
        v_actual_participants := v_actual_participants + LEAST(v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count);

        IF v_tmp_rec.is_first_day THEN
            v_day1_exp_parts := v_day1_exp_parts + v_tmp_rec.expected_student_count;
            v_day1_act_parts := v_day1_act_parts + LEAST(v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count);
        END IF;

        IF v_tmp_rec.actual_valid_count < v_tmp_rec.expected_student_count THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'PART-' || v_tmp_rec.sesi_id || '-' || replace(v_tmp_rec.rombel, '/', ''),
                    'issue_type', CASE WHEN v_tmp_rec.actual_valid_count = 0 THEN 'MISSING_ROMBEL_ASSIGNMENT' ELSE 'MISSING_PARTICIPANT_ASSIGNMENT' END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grade,
                    'rombel', v_tmp_rec.rombel,
                    'subject', v_tmp_rec.subject_label,
                    'paket_id', v_tmp_rec.expected_paket_ids[1],
                    'ruang_id', COALESCE(v_tmp_rec.expected_room_ids[cardinality(v_tmp_rec.expected_room_ids)], NULL),
                    'kode_ruang', NULL,
                    'nama_ruang', NULL,
                    'expected_count', v_tmp_rec.expected_student_count,
                    'actual_count', v_tmp_rec.actual_valid_count,
                    'missing_count', (v_tmp_rec.expected_student_count - v_tmp_rec.actual_valid_count),
                    'message_id', format(
                        'Rombel %s belum lengkap pada %s (%s · %s): %s/%s peserta ditempatkan (kurang %s siswa).',
                        v_tmp_rec.rombel,
                        COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                        to_char(v_tmp_rec.exam_date, 'DD Mon YYYY'),
                        v_tmp_rec.subject_label,
                        v_tmp_rec.actual_valid_count,
                        v_tmp_rec.expected_student_count,
                        (v_tmp_rec.expected_student_count - v_tmp_rec.actual_valid_count)
                    ),
                    'route', '/admin/peserta',
                    'filters', jsonb_build_object(
                        'tanggal', v_tmp_rec.exam_date::text,
                        'sesi', v_tmp_rec.sesi_id,
                        'kelas', v_tmp_rec.rombel,
                        'paket', v_tmp_rec.expected_paket_ids[1]
                    )
                )
            );
        END IF;
    END LOOP;

    -- Detect conflicting duplicate student-session assignments
    FOR v_tmp_rec IN
        SELECT
            ep.sesi_id,
            es.kode_sesi,
            es.tanggal AS exam_date,
            es.nama_sesi,
            count(*)::int AS dup_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        WHERE es.period_id = v_period_id
          AND ep.archived_at IS NULL
          AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        GROUP BY ep.sesi_id, es.kode_sesi, es.tanggal, es.nama_sesi, ep.id_siswa
        HAVING count(*) > 1
    LOOP
        v_schedule_conflicts := v_schedule_conflicts + 1;
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'DUP-PART-' || v_tmp_rec.sesi_id,
                'issue_type', 'DUPLICATE_PARTICIPANT_CONFLICT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', NULL,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', 1,
                'actual_count', v_tmp_rec.dup_rows,
                'missing_count', 0,
                'message_id', format('Terdapat penempatan ganda untuk siswa yang sama pada sesi %s.', v_tmp_rec.nama_sesi),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Invalid/archived package assignments
    FOR v_tmp_rec IN
        SELECT
            ep.sesi_id,
            es.kode_sesi,
            es.tanggal AS exam_date,
            es.nama_sesi,
            ep.paket_id,
            count(*)::int AS bad_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
        WHERE es.period_id = v_period_id
          AND ep.archived_at IS NULL
          AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
          AND (
              qp.paket_id IS NULL
              OR qp.archived_at IS NOT NULL
              OR qp.status <> 'AKTIF'
              OR NOT EXISTS (
                  SELECT 1
                  FROM public.expected_exam_requirements eer
                  WHERE eer.period_id = v_period_id
                    AND eer.status = 'AKTIF'
                    AND eer.sesi_id = ep.sesi_id
                    AND ep.paket_id = ANY(eer.expected_paket_ids)
              )
          )
        GROUP BY ep.sesi_id, es.kode_sesi, es.tanggal, es.nama_sesi, ep.paket_id
    LOOP
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'BAD-PKG-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.paket_id,
                'issue_type', 'INVALID_PACKAGE_ASSIGNMENT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', v_tmp_rec.paket_id,
                'ruang_id', NULL,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', 0,
                'actual_count', v_tmp_rec.bad_rows,
                'missing_count', v_tmp_rec.bad_rows,
                'message_id', format('Terdapat %s peserta pada sesi %s memakai paket tidak valid/tidak aktif (%s).', v_tmp_rec.bad_rows, v_tmp_rec.nama_sesi, v_tmp_rec.paket_id),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id, 'paket', v_tmp_rec.paket_id)
            )
        );
    END LOOP;

    -- ------------------------------------------------------------------------
    -- Dynamic Per-Session Room Capacity, Allocation, Concurrent Window & Proctor Checks
    -- ------------------------------------------------------------------------
    FOR v_tmp_rec IN
        WITH req_rooms AS (
            SELECT DISTINCT
                eer.sesi_id,
                eer.kode_sesi,
                eer.exam_date,
                (eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
                rm_id AS ruang_id,
                string_agg(DISTINCT eer.grade, ',' ORDER BY eer.grade) AS grades_csv,
                string_agg(DISTINCT eer.rombel, ',' ORDER BY eer.rombel) AS rombels_csv
            FROM public.expected_exam_requirements eer
            CROSS JOIN LATERAL unnest(eer.expected_room_ids) AS rm_id
            WHERE eer.period_id = v_period_id
              AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id, eer.kode_sesi, eer.exam_date, (eer.is_first_day OR eer.exam_date = v_first_day_date), rm_id
            UNION
            SELECT DISTINCT
                ep.sesi_id,
                es.kode_sesi,
                es.tanggal AS exam_date,
                (es.tanggal = v_first_day_date) AS is_first_day,
                ep.ruang_id,
                NULL::text AS grades_csv,
                NULL::text AS rombels_csv
            FROM public.exam_participants ep
            JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
            WHERE es.period_id = v_period_id
              AND ep.archived_at IS NULL
              AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        ),
        dedup_slots AS (
            SELECT
                sesi_id,
                min(kode_sesi) AS kode_sesi,
                min(exam_date) AS exam_date,
                bool_or(is_first_day) AS is_first_day,
                ruang_id,
                max(grades_csv) AS grades_csv,
                max(rombels_csv) AS rombels_csv
            FROM req_rooms
            GROUP BY sesi_id, ruang_id
        ),
        slot_counts AS (
            SELECT
                ds.*,
                es.nama_sesi,
                es.jam_mulai,
                es.jam_selesai,
                rm.ruang_id AS live_ruang_id,
                rm.kode_ruang,
                rm.nama_ruang,
                rm.kapasitas AS physical_capacity,
                rm.status AS room_status,
                rm.archived_at AS room_archived_at,
                (
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                    WHERE ep.sesi_id = ds.sesi_id
                      AND ep.ruang_id = ds.ruang_id
                      AND ep.archived_at IS NULL
                      AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                ) AS required_seats,
                COALESCE(rsa.allocation_mode, 'AUTO') AS allocation_mode,
                rsa.allocated_seats AS manual_allocated_seats,
                rsa.notes AS alloc_notes,
                (
                    SELECT count(DISTINCT ep2.id_siswa)::int
                    FROM public.exam_participants ep2
                    JOIN public.exam_sessions es2 ON es2.sesi_id = ep2.sesi_id AND es2.archived_at IS NULL
                    JOIN public.students st2 ON st2.id_siswa = ep2.id_siswa AND st2.status = 'AKTIF'
                    WHERE es2.period_id = v_period_id
                      AND ep2.ruang_id = ds.ruang_id
                      AND ep2.archived_at IS NULL
                      AND ep2.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep2.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                      AND es2.tanggal = es.tanggal
                      AND (
                          es2.sesi_id = es.sesi_id
                          OR (es.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es.jam_selesai)
                      )
                ) AS concurrent_window_seats,
                (
                    SELECT count(*)::int
                    FROM public.proctor_session_assignments psa
                    JOIN public.proctors pr ON pr.id_pengawas = psa.id_pengawas
                    LEFT JOIN public.user_roles ur ON ur.user_id = pr.auth_user_id
                    WHERE psa.sesi_id = ds.sesi_id
                      AND psa.ruang_id = ds.ruang_id
                      AND psa.archived_at IS NULL
                      AND psa.status = 'AKTIF'
                      AND pr.status = 'AKTIF'
                      AND pr.is_proctor = TRUE
                      AND pr.credential_state <> 'LOCKED'
                      AND pr.auth_user_id IS NOT NULL
                      AND ur.active = TRUE
                ) AS active_proctor_count
            FROM dedup_slots ds
            LEFT JOIN public.exam_sessions es ON es.sesi_id = ds.sesi_id AND es.archived_at IS NULL
            LEFT JOIN public.rooms rm ON rm.ruang_id = ds.ruang_id
            LEFT JOIN public.room_session_allocations rsa ON rsa.sesi_id = ds.sesi_id AND rsa.ruang_id = ds.ruang_id AND rsa.archived_at IS NULL
        )
        SELECT
            sc.*,
            CASE
                WHEN sc.allocation_mode = 'MANUAL' AND sc.manual_allocated_seats IS NOT NULL
                    THEN sc.manual_allocated_seats
                ELSE sc.required_seats
            END AS allocated_seats
        FROM slot_counts sc
        ORDER BY sc.exam_date, sc.jam_mulai, sc.sesi_id, sc.ruang_id
    LOOP
        v_expected_proctor_slots := v_expected_proctor_slots + 1;
        IF v_tmp_rec.is_first_day THEN
            v_day1_exp_proctors := v_day1_exp_proctors + 1;
        END IF;

        v_room_session_slots := v_room_session_slots || jsonb_build_array(
            jsonb_build_object(
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                'exam_date', v_tmp_rec.exam_date::text,
                'jam_mulai', substring(COALESCE(v_tmp_rec.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
                'jam_selesai', substring(COALESCE(v_tmp_rec.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
                'ruang_id', v_tmp_rec.ruang_id,
                'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                'nama_ruang', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id),
                'physical_capacity', COALESCE(v_tmp_rec.physical_capacity, 0),
                'required_seats', v_tmp_rec.required_seats,
                'allocated_seats', v_tmp_rec.allocated_seats,
                'allocation_mode', v_tmp_rec.allocation_mode,
                'remaining_physical_seats', GREATEST(0, COALESCE(v_tmp_rec.physical_capacity, 0) - GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)),
                'over_physical_seats', GREATEST(0, GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - COALESCE(v_tmp_rec.physical_capacity, 0)),
                'allocation_deficit_seats', CASE WHEN v_tmp_rec.allocation_mode = 'MANUAL' THEN GREATEST(0, v_tmp_rec.required_seats - v_tmp_rec.allocated_seats) ELSE 0 END,
                'concurrent_window_seats', v_tmp_rec.concurrent_window_seats,
                'is_overcapacity', (
                    v_tmp_rec.required_seats > COALESCE(v_tmp_rec.physical_capacity, 0)
                    OR v_tmp_rec.allocated_seats > COALESCE(v_tmp_rec.physical_capacity, 0)
                    OR v_tmp_rec.concurrent_window_seats > COALESCE(v_tmp_rec.physical_capacity, 0)
                    OR (v_tmp_rec.allocation_mode = 'MANUAL' AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats)
                ),
                'active_proctor_count', v_tmp_rec.active_proctor_count,
                'notes', v_tmp_rec.alloc_notes
            )
        );

        IF v_tmp_rec.live_ruang_id IS NULL
           OR v_tmp_rec.room_archived_at IS NOT NULL
           OR v_tmp_rec.room_status <> 'AKTIF'
           OR COALESCE(v_tmp_rec.physical_capacity, 0) <= 0
        THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'RM-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.ruang_id,
                    'issue_type', 'ROOM_UNAVAILABLE',
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grades_csv,
                    'rombel', v_tmp_rec.rombels_csv,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', v_tmp_rec.ruang_id,
                    'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                    'nama_ruang', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id),
                    'expected_count', GREATEST(1, v_tmp_rec.required_seats),
                    'actual_count', 0,
                    'missing_count', 1,
                    'message_id', format('Ruang %s belum aktif atau tidak ditemukan untuk sesi %s (%s).', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id), COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                    'route', '/admin/ruang',
                    'filters', jsonb_build_object('ruang', v_tmp_rec.ruang_id, 'sesi', v_tmp_rec.sesi_id)
                )
            );
        ELSIF GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) > v_tmp_rec.physical_capacity THEN
            v_capacity_violations := v_capacity_violations + 1;
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'CAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.ruang_id,
                    'issue_type', 'ROOM_OVERCAPACITY',
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grades_csv,
                    'rombel', v_tmp_rec.rombels_csv,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', v_tmp_rec.ruang_id,
                    'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                    'nama_ruang', v_tmp_rec.nama_ruang,
                    'expected_count', v_tmp_rec.physical_capacity,
                    'actual_count', GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats),
                    'missing_count', (GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.physical_capacity),
                    'message_id', format('%s melebihi kapasitas fisik pada %s (%s): %s kursi dibutuhkan/dialokasikan untuk %s kursi fisik.', v_tmp_rec.nama_ruang, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY'), GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats), v_tmp_rec.physical_capacity),
                    'route', '/admin/ruang',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruang', v_tmp_rec.ruang_id)
                )
            );
        ELSIF v_tmp_rec.allocation_mode = 'MANUAL' AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats THEN
            v_capacity_violations := v_capacity_violations + 1;
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'ALLOC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.ruang_id,
                    'issue_type', 'ALLOCATION_SHORTFALL',
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grades_csv,
                    'rombel', v_tmp_rec.rombels_csv,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', v_tmp_rec.ruang_id,
                    'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                    'nama_ruang', v_tmp_rec.nama_ruang,
                    'expected_count', v_tmp_rec.required_seats,
                    'actual_count', v_tmp_rec.allocated_seats,
                    'missing_count', (v_tmp_rec.required_seats - v_tmp_rec.allocated_seats),
                    'message_id', format('Alokasi operasional %s pada %s hanya %s kursi sedangkan kebutuhan peserta %s siswa.', v_tmp_rec.nama_ruang, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.allocated_seats, v_tmp_rec.required_seats),
                    'route', '/admin/ruang',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruang', v_tmp_rec.ruang_id)
                )
            );
        END IF;

        IF v_tmp_rec.live_ruang_id IS NOT NULL
           AND v_tmp_rec.room_archived_at IS NULL
           AND v_tmp_rec.room_status = 'AKTIF'
           AND COALESCE(v_tmp_rec.physical_capacity, 0) > 0
           AND v_tmp_rec.concurrent_window_seats > v_tmp_rec.physical_capacity
           AND v_tmp_rec.concurrent_window_seats > GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)
        THEN
            v_capacity_violations := v_capacity_violations + 1;
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'CONCAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.ruang_id,
                    'issue_type', 'CONCURRENT_ROOM_OVERCAPACITY',
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grades_csv,
                    'rombel', v_tmp_rec.rombels_csv,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', v_tmp_rec.ruang_id,
                    'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                    'nama_ruang', v_tmp_rec.nama_ruang,
                    'expected_count', v_tmp_rec.physical_capacity,
                    'actual_count', v_tmp_rec.concurrent_window_seats,
                    'missing_count', (v_tmp_rec.concurrent_window_seats - v_tmp_rec.physical_capacity),
                    'message_id', format('Pemakaian bersamaan %s pada jendela waktu %s mencapai %s peserta (kapasitas fisik %s kursi).', v_tmp_rec.nama_ruang, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.concurrent_window_seats, v_tmp_rec.physical_capacity),
                    'route', '/admin/ruang',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruang', v_tmp_rec.ruang_id)
                )
            );
        END IF;

        IF v_tmp_rec.active_proctor_count < 1 THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'PROC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.ruang_id,
                    'issue_type', 'MISSING_PROCTOR',
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grades_csv,
                    'rombel', v_tmp_rec.rombels_csv,
                    'subject', NULL,
                    'paket_id', NULL,
                    'ruang_id', v_tmp_rec.ruang_id,
                    'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                    'nama_ruang', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id),
                    'expected_count', 1,
                    'actual_count', 0,
                    'missing_count', 1,
                    'message_id', format('%s belum memiliki pengawas pada %s, %s.', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id), COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                    'route', '/admin/penugasan-pengawas',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruang', v_tmp_rec.ruang_id)
                )
            );
        ELSE
            v_actual_proctor_slots := v_actual_proctor_slots + 1;
            IF v_tmp_rec.is_first_day THEN
                v_day1_act_proctors := v_day1_act_proctors + 1;
            END IF;
        END IF;
    END LOOP;

    -- Peak concurrent distinct students across overlapping sessions on same day
    SELECT COALESCE(max(win_sum), 0)::int
    INTO v_peak_concurrent_req
    FROM (
        SELECT
            es1.sesi_id,
            count(DISTINCT (ep2.id_siswa, ep2.ruang_id))::int AS win_sum
        FROM public.exam_sessions es1
        JOIN public.exam_sessions es2 ON es2.tanggal = es1.tanggal
          AND es2.archived_at IS NULL
          AND es2.period_id = v_period_id
          AND es2.status <> 'NONAKTIF'
          AND (es2.sesi_id = es1.sesi_id OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai))
        JOIN public.exam_participants ep2 ON ep2.sesi_id = es2.sesi_id
          AND ep2.archived_at IS NULL
          AND ep2.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep2.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        WHERE es1.archived_at IS NULL
          AND es1.period_id = v_period_id
          AND es1.status <> 'NONAKTIF'
        GROUP BY es1.sesi_id
    ) w;

    -- Proctor overlapping schedule conflicts
    FOR v_tmp_rec IN
        SELECT
            psa1.id_pengawas,
            pr.nama AS proctor_name,
            es1.sesi_id,
            es1.kode_sesi,
            es1.nama_sesi,
            es1.tanggal AS exam_date,
            psa1.ruang_id AS ruang_1,
            psa2.ruang_id AS ruang_2
        FROM public.proctor_session_assignments psa1
        JOIN public.exam_sessions es1 ON es1.sesi_id = psa1.sesi_id AND es1.archived_at IS NULL
        JOIN public.proctor_session_assignments psa2 ON psa2.id_pengawas = psa1.id_pengawas
          AND psa2.archived_at IS NULL AND psa2.status = 'AKTIF'
          AND psa1.id < psa2.id
        JOIN public.exam_sessions es2 ON es2.sesi_id = psa2.sesi_id AND es2.archived_at IS NULL
        LEFT JOIN public.proctors pr ON pr.id_pengawas = psa1.id_pengawas
        WHERE es1.period_id = v_period_id
          AND es2.period_id = v_period_id
          AND psa1.archived_at IS NULL
          AND psa1.status = 'AKTIF'
          AND es1.tanggal = es2.tanggal
          AND (
              es1.sesi_id = es2.sesi_id
              OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai)
          )
    LOOP
        v_schedule_conflicts := v_schedule_conflicts + 1;
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'CONFLICT-PROC-' || v_tmp_rec.id_pengawas || '-' || v_tmp_rec.sesi_id,
                'issue_type', 'PROCTOR_SCHEDULE_CONFLICT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', v_tmp_rec.ruang_1,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', 1,
                'actual_count', 2,
                'missing_count', 0,
                'message_id', format('Konflik jadwal pengawas %s pada %s (%s & %s).', COALESCE(v_tmp_rec.proctor_name, v_tmp_rec.id_pengawas), v_tmp_rec.nama_sesi, v_tmp_rec.ruang_1, v_tmp_rec.ruang_2),
                'route', '/admin/penugasan-pengawas',
                'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Overlapping session room conflicts (including concurrent overcapacity awareness)
    FOR v_tmp_rec IN
        SELECT DISTINCT
            es1.sesi_id AS sesi_1,
            es2.sesi_id AS sesi_2,
            es1.tanggal AS exam_date,
            ep1.ruang_id
        FROM public.exam_sessions es1
        JOIN public.exam_sessions es2 ON es1.tanggal = es2.tanggal AND es1.sesi_id < es2.sesi_id
          AND es1.archived_at IS NULL AND es2.archived_at IS NULL
          AND es1.period_id = v_period_id AND es2.period_id = v_period_id
          AND es1.status <> 'NONAKTIF' AND es2.status <> 'NONAKTIF'
          AND es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai
        JOIN public.exam_participants ep1 ON ep1.sesi_id = es1.sesi_id AND ep1.archived_at IS NULL AND ep1.status = 'AKTIF'
        JOIN public.exam_participants ep2 ON ep2.sesi_id = es2.sesi_id AND ep2.ruang_id = ep1.ruang_id AND ep2.archived_at IS NULL AND ep2.status = 'AKTIF'
    LOOP
        v_schedule_conflicts := v_schedule_conflicts + 1;
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'CONFLICT-RM-' || v_tmp_rec.sesi_1 || '-' || v_tmp_rec.ruang_id,
                'issue_type', 'ROOM_SCHEDULE_CONFLICT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_1,
                'kode_sesi', NULL,
                'nama_sesi', NULL,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', v_tmp_rec.ruang_id,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', 1,
                'actual_count', 2,
                'missing_count', 0,
                'message_id', format('Konflik waktu pemakaian ruang %s antara sesi %s dan %s pada %s.', v_tmp_rec.ruang_id, v_tmp_rec.sesi_1, v_tmp_rec.sesi_2, to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                'route', '/admin/sesi',
                'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'ruang', v_tmp_rec.ruang_id)
            )
        );
    END LOOP;

    -- Proctor readiness summary
    SELECT
        count(DISTINCT psa.id_pengawas)::int,
        count(DISTINCT psa.id_pengawas) FILTER (
            WHERE pr.status = 'AKTIF'
              AND pr.is_proctor = TRUE
              AND pr.credential_state <> 'LOCKED'
              AND pr.auth_user_id IS NOT NULL
              AND ur.active = TRUE
        )::int
    INTO v_req_proctors_count, v_ready_proctors_count
    FROM public.proctor_session_assignments psa
    JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
    LEFT JOIN public.proctors pr ON pr.id_pengawas = psa.id_pengawas
    LEFT JOIN public.user_roles ur ON ur.user_id = pr.auth_user_id
    WHERE es.period_id = v_period_id
      AND psa.archived_at IS NULL
      AND psa.status = 'AKTIF';

    -- ------------------------------------------------------------------------
    -- Build Dimensional Breakdowns
    -- ------------------------------------------------------------------------
    WITH rombel_base AS (
        SELECT
            eer.grade,
            eer.rombel,
            sum(eer.expected_student_count)::int AS expected_participants,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id
                  AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count))::int AS actual_participants,
            sum(eer.expected_student_count) FILTER (WHERE eer.is_first_day OR eer.exam_date = v_first_day_date)::int AS day1_expected,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id
                  AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count)) FILTER (WHERE eer.is_first_day OR eer.exam_date = v_first_day_date)::int AS day1_actual
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF'
        GROUP BY eer.grade, eer.rombel
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'grade', rb.grade,
            'rombel', rb.rombel,
            'expected_students', COALESCE((SELECT count(*)::int FROM public.students st WHERE st.kelas = rb.rombel AND st.status = 'AKTIF'), 0),
            'active_accounts', COALESCE((SELECT count(*)::int FROM public.students st JOIN public.user_roles ur ON ur.user_id = st.auth_user_id WHERE st.kelas = rb.rombel AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED' AND ur.active = TRUE AND ur.must_change_password = FALSE), 0),
            'expected_participants', rb.expected_participants,
            'actual_participants', rb.actual_participants,
            'missing_participants', GREATEST(0, rb.expected_participants - rb.actual_participants),
            'first_day_expected', COALESCE(rb.day1_expected, 0),
            'first_day_actual', COALESCE(rb.day1_actual, 0),
            'blocker_count', (
                SELECT count(*)::int
                FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER'
                  AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
            ),
            'completion_pct', CASE
                WHEN rb.expected_participants <= 0 THEN 0
                WHEN rb.actual_participants < rb.expected_participants
                    THEN LEAST(99, floor((rb.actual_participants::numeric / rb.expected_participants::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER'
                      AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 99
                ELSE 100
            END,
            'status', CASE
                WHEN rb.expected_participants <= 0 THEN 'NOT_VERIFIED'
                WHEN rb.actual_participants >= rb.expected_participants AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER'
                      AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END
        )
        ORDER BY CASE rb.grade WHEN 'X' THEN 1 WHEN 'XI' THEN 2 WHEN 'XII' THEN 3 ELSE 4 END, rb.rombel
    ), '[]'::jsonb)
    INTO v_by_rombel
    FROM rombel_base rb;

    FOR v_grade_val IN SELECT unnest(ARRAY['X', 'XI', 'XII'])
    LOOP
        SELECT
            COALESCE(sum((r->>'expected_participants')::int), 0),
            COALESCE(sum((r->>'actual_participants')::int), 0)
        INTO v_expected_num, v_actual_num
        FROM jsonb_array_elements(v_by_rombel) AS r
        WHERE r->>'grade' = v_grade_val;

        SELECT jsonb_build_object(
            'grade', v_grade_val,
            'expected_participants', v_expected_num,
            'actual_participants', v_actual_num,
            'missing_participants', GREATEST(0, v_expected_num - v_actual_num),
            'expected_packages', (SELECT count(*)::int FROM public.expected_package_requirements epr WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val),
            'actual_packages', (
                SELECT count(*)::int
                FROM public.expected_package_requirements epr
                JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
                WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val
                  AND qp.archived_at IS NULL AND qp.status = 'AKTIF'
            ),
            'blocker_count', (
                SELECT count(*)::int
                FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER'
                  AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
            ),
            'completion_pct', CASE
                WHEN v_expected_num <= 0 THEN 0
                WHEN v_actual_num < v_expected_num
                    THEN LEAST(99, floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER'
                      AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 99
                ELSE 100
            END,
            'is_fully_ready', (
                v_expected_num > 0
                AND v_actual_num >= v_expected_num
                AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER'
                      AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                )
            ),
            'status', CASE
                WHEN v_expected_num <= 0 THEN 'NOT_VERIFIED'
                WHEN v_actual_num >= v_expected_num AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER'
                      AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END,
            'rombels', (
                SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
                FROM jsonb_array_elements(v_by_rombel) AS r
                WHERE r->>'grade' = v_grade_val
            )
        )
        INTO v_grade_json;

        v_by_grade := v_by_grade || jsonb_build_array(v_grade_json);
    END LOOP;

    WITH sess_agg AS (
        SELECT
            eer.sesi_id,
            min(eer.kode_sesi) AS kode_sesi,
            min(eer.exam_date) AS exam_date,
            bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
            sum(eer.expected_student_count)::int AS expected_participants,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id
                  AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count))::int AS actual_participants
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF'
        GROUP BY eer.sesi_id
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'sesi_id', sa.sesi_id,
            'kode_sesi', sa.kode_sesi,
            'nama_sesi', COALESCE(es.nama_sesi, sa.kode_sesi),
            'exam_date', sa.exam_date::text,
            'is_first_day', sa.is_first_day,
            'jam_mulai', substring(COALESCE(es.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
            'jam_selesai', substring(COALESCE(es.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
            'status', COALESCE(es.status, 'MISSING'),
            'has_valid_token', (btrim(COALESCE(es.token, '')) <> ''),
            'expected_participants', sa.expected_participants,
            'actual_participants', sa.actual_participants,
            'occupied_rooms_count', COALESCE((
                SELECT count(*)::int FROM jsonb_array_elements(v_room_session_slots) AS rs
                WHERE rs->>'sesi_id' = sa.sesi_id AND (rs->>'required_seats')::int > 0
            ), 0),
            'allocated_seats_total', COALESCE((
                SELECT sum((rs->>'allocated_seats')::int)::int FROM jsonb_array_elements(v_room_session_slots) AS rs
                WHERE rs->>'sesi_id' = sa.sesi_id
            ), 0),
            'physical_capacity_total', COALESCE((
                SELECT sum((rs->>'physical_capacity')::int)::int FROM jsonb_array_elements(v_room_session_slots) AS rs
                WHERE rs->>'sesi_id' = sa.sesi_id AND (rs->>'required_seats')::int > 0
            ), 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id
            ),
            'is_fully_ready', (
                sa.expected_participants > 0
                AND sa.actual_participants >= sa.expected_participants
                AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id
                )
            )
        )
        ORDER BY sa.exam_date, substring(COALESCE(es.jam_mulai::text, '00:00:00') FROM 1 FOR 5), sa.sesi_id
    ), '[]'::jsonb)
    INTO v_by_session
    FROM sess_agg sa
    LEFT JOIN public.exam_sessions es ON es.sesi_id = sa.sesi_id AND es.archived_at IS NULL;

    WITH date_agg AS (
        SELECT
            (s->>'exam_date')::date AS exam_date,
            count(*)::int AS sessions_count,
            sum((s->>'expected_participants')::int)::int AS expected_participants,
            sum((s->>'actual_participants')::int)::int AS actual_participants
        FROM jsonb_array_elements(v_by_session) AS s
        GROUP BY (s->>'exam_date')::date
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'exam_date', da.exam_date::text,
            'is_first_day', (da.exam_date = v_first_day_date),
            'sessions_count', da.sessions_count,
            'expected_participants', da.expected_participants,
            'actual_participants', da.actual_participants,
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text
            ),
            'is_fully_ready', (
                da.expected_participants > 0
                AND da.actual_participants >= da.expected_participants
                AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text
                )
            )
        )
        ORDER BY da.exam_date
    ), '[]'::jsonb)
    INTO v_by_date
    FROM date_agg da;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'subject', sub.mapel,
            'grades', sub.grades,
            'expected_packages', sub.expected_packages,
            'actual_packages', sub.actual_packages,
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND upper(COALESCE(iss->>'subject', '')) = upper(sub.mapel)
            ),
            'status', CASE WHEN sub.actual_packages >= sub.expected_packages THEN 'READY' ELSE 'INCOMPLETE' END
        )
        ORDER BY sub.mapel
    ), '[]'::jsonb)
    INTO v_by_subject
    FROM (
        SELECT
            upper(btrim(epr.mapel)) AS mapel,
            array_agg(DISTINCT epr.grade ORDER BY epr.grade) AS grades,
            count(*)::int AS expected_packages,
            count(*) FILTER (
                WHERE qp.paket_id IS NOT NULL AND qp.archived_at IS NULL AND qp.status = 'AKTIF'
            )::int AS actual_packages
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF'
        GROUP BY upper(btrim(epr.mapel))
    ) sub;

    WITH room_stats AS (
        SELECT
            rs->>'ruang_id' AS ruang_id,
            max((rs->>'required_seats')::int)::int AS peak_required_seats,
            max((rs->>'allocated_seats')::int)::int AS peak_allocated_seats,
            max((rs->>'concurrent_window_seats')::int)::int AS peak_concurrent_seats,
            sum((rs->>'required_seats')::int)::int AS cumulative_placements,
            count(*) FILTER (WHERE (rs->>'required_seats')::int > 0)::int AS active_sessions_used,
            bool_or((rs->>'allocation_mode') = 'MANUAL') AS has_manual_allocation,
            count(*) FILTER (WHERE COALESCE((rs->>'is_overcapacity')::boolean, FALSE))::int AS overcapacity_slots
        FROM jsonb_array_elements(v_room_session_slots) AS rs
        GROUP BY rs->>'ruang_id'
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'ruang_id', rm.ruang_id,
            'kode_ruang', COALESCE(rm.kode_ruang, rm.ruang_id),
            'nama_ruang', rm.nama_ruang,
            'kapasitas', rm.kapasitas,
            'physical_capacity', rm.kapasitas,
            'status', CASE WHEN COALESCE(rst.active_sessions_used, 0) = 0 AND rm.status = 'AKTIF' THEN 'NOT_APPLICABLE' ELSE rm.status END,
            'peak_required_seats', COALESCE(rst.peak_required_seats, 0),
            'peak_allocated_seats', COALESCE(rst.peak_allocated_seats, 0),
            'peak_concurrent_seats', COALESCE(rst.peak_concurrent_seats, 0),
            'min_remaining_physical_seats', GREATEST(0, rm.kapasitas - COALESCE(rst.peak_concurrent_seats, 0)),
            'cumulative_placements', COALESCE(rst.cumulative_placements, 0),
            'active_sessions_used', COALESCE(rst.active_sessions_used, 0),
            'has_manual_allocation', COALESCE(rst.has_manual_allocation, FALSE),
            'overcapacity_slots', COALESCE(rst.overcapacity_slots, 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND iss->>'ruang_id' = rm.ruang_id
            )
        )
        ORDER BY rm.ruang_id
    ), '[]'::jsonb)
    INTO v_by_room
    FROM public.rooms rm
    LEFT JOIN room_stats rst ON rst.ruang_id = rm.ruang_id
    WHERE rm.archived_at IS NULL
      AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    -- Overall & First-Day Percentages
    SELECT count(*)::int INTO v_blocker_count
    FROM jsonb_array_elements(v_issues) AS iss
    WHERE iss->>'severity' = 'BLOCKER';

    SELECT count(*)::int INTO v_day1_blockers
    FROM jsonb_array_elements(v_issues) AS iss
    WHERE iss->>'severity' = 'BLOCKER' AND COALESCE((iss->>'is_first_day')::boolean, FALSE) = TRUE;

    v_expected_num := v_expected_participants + v_expected_packages + v_expected_sessions + v_expected_proctor_slots + v_total_students_active;
    v_actual_num := v_actual_participants + v_actual_packages + v_actual_sessions + v_actual_proctor_slots + v_ready_students_auth;

    IF v_expected_num <= 0 THEN
        v_overall_pct := 0;
        v_overall_status := 'NOT_VERIFIED';
    ELSE
        v_raw_pct := floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int;
        IF v_blocker_count > 0 OR v_actual_num < v_expected_num THEN
            v_overall_pct := LEAST(99, GREATEST(0, v_raw_pct));
            v_overall_status := CASE WHEN v_capacity_violations > 0 OR v_schedule_conflicts > 0 THEN 'BLOCKED' ELSE 'INCOMPLETE' END;
        ELSE
            v_overall_pct := 100;
            v_overall_status := 'READY';
        END IF;
    END IF;

    v_expected_num := v_day1_exp_parts + v_day1_exp_pkgs + v_day1_exp_sessions + v_day1_exp_proctors;
    v_actual_num := v_day1_act_parts + v_day1_act_pkgs + v_day1_act_sessions + v_day1_act_proctors;

    IF v_expected_num <= 0 THEN
        v_day1_pct := 0;
        v_day1_status := 'NOT_VERIFIED';
    ELSE
        v_raw_pct := floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int;
        IF v_day1_blockers > 0 OR v_actual_num < v_expected_num THEN
            v_day1_pct := LEAST(99, GREATEST(0, v_raw_pct));
            v_day1_status := 'INCOMPLETE';
        ELSE
            v_day1_pct := 100;
            v_day1_status := 'READY';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'available', TRUE,
        'period', jsonb_build_object(
            'period_id', v_period_id,
            'nama_periode', COALESCE(v_period_row.nama_periode, v_period_id),
            'academic_year', COALESCE(v_period_row.academic_year, ''),
            'semester', COALESCE(v_period_row.semester, 'GANJIL'),
            'exam_type', COALESCE(v_period_row.exam_type, 'ASAS')
        ),
        'methodology', 'Evaluasi kesiapan memisahkan kapasitas fisik ruang (ceiling admin), kebutuhan kursi sesi (jumlah siswa valid per sesi-ruang), alokasi operasional per sesi, serta kebutuhan resmi rombel-sesi.',
        'overall', jsonb_build_object(
            'status', v_overall_status,
            'completion_pct', v_overall_pct,
            'is_fully_ready', (v_blocker_count = 0 AND v_expected_participants > 0 AND v_actual_participants >= v_expected_participants),
            'blocker_count', v_blocker_count,
            'expected_participants', v_expected_participants,
            'actual_participants', v_actual_participants,
            'expected_packages', v_expected_packages,
            'actual_packages', v_actual_packages,
            'expected_sessions', v_expected_sessions,
            'actual_sessions', v_actual_sessions,
            'expected_proctor_slots', v_expected_proctor_slots,
            'actual_proctor_slots', v_actual_proctor_slots,
            'expected_accounts', v_total_students_active,
            'actual_accounts', v_ready_students_auth,
            'expected_proctors', v_req_proctors_count,
            'ready_proctors', v_ready_proctors_count,
            'capacity_violations', v_capacity_violations,
            'schedule_conflicts', v_schedule_conflicts,
            'pending_activation_accounts', v_pending_students_auth,
            'total_physical_capacity', v_total_physical_cap,
            'total_cumulative_placements', v_total_cum_placements,
            'peak_concurrent_required_seats', v_peak_concurrent_req
        ),
        'first_day', jsonb_build_object(
            'exam_date', v_first_day_date::text,
            'status', v_day1_status,
            'completion_pct', v_day1_pct,
            'is_fully_ready', (v_day1_blockers = 0 AND v_day1_exp_parts > 0 AND v_day1_act_parts >= v_day1_exp_parts),
            'blocker_count', v_day1_blockers,
            'expected_participants', v_day1_exp_parts,
            'actual_participants', v_day1_act_parts,
            'expected_sessions', v_day1_exp_sessions,
            'actual_sessions', v_day1_act_sessions,
            'expected_packages', v_day1_exp_pkgs,
            'actual_packages', v_day1_act_pkgs,
            'expected_proctor_slots', v_day1_exp_proctors,
            'actual_proctor_slots', v_day1_act_proctors,
            'sessions', (
                SELECT COALESCE(jsonb_agg(s), '[]'::jsonb)
                FROM jsonb_array_elements(v_by_session) AS s
                WHERE COALESCE((s->>'is_first_day')::boolean, FALSE) = TRUE
            )
        ),
        'by_grade', v_by_grade,
        'by_rombel', v_by_rombel,
        'by_date', v_by_date,
        'by_session', v_by_session,
        'by_subject', v_by_subject,
        'by_room', v_by_room,
        'room_session_slots', v_room_session_slots,
        'issues', v_issues
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_exam_readiness(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_readiness(TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
