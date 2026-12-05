-- Migration 17: Phase 5.0 Physical Examination Rooms (12), Placement Groups (24),
-- Stable Student Placements, Physical-Room Proctor Scope, and Recalculated Readiness.
-- Preserves Migration 11 archive immutability, Migration 12 SECURITY INVOKER / single-pass RLS,
-- Migration 16 dynamic allocation compatibility, and non-secret readiness contract.

-- ============================================================================
-- 1. Physical Examination Rooms Registry
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.physical_rooms (
    physical_room_id   TEXT PRIMARY KEY CHECK (btrim(physical_room_id) <> ''),
    period_id          TEXT NOT NULL REFERENCES public.exam_periods(period_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    room_number        INTEGER NOT NULL CHECK (room_number >= 1),
    kode_ruang_fisik   TEXT NOT NULL CHECK (btrim(kode_ruang_fisik) <> ''),
    nama_ruang_fisik   TEXT NOT NULL CHECK (btrim(nama_ruang_fisik) <> ''),
    kapasitas_fisik    INTEGER NOT NULL CHECK (kapasitas_fisik >= 0),
    kapasitas_status   TEXT NOT NULL DEFAULT 'PROVISIONAL_FROM_GROUPS'
                           CHECK (kapasitas_status IN ('PROVISIONAL_FROM_GROUPS', 'ADMIN_VERIFIED')),
    group_a_ruang_id   TEXT REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE SET NULL,
    group_b_ruang_id   TEXT REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE SET NULL,
    status             TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    notes              TEXT,
    archived_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_physical_rooms_period_id
    ON public.physical_rooms (period_id)
    WHERE archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_physical_rooms_period_kode
    ON public.physical_rooms (period_id, kode_ruang_fisik)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_physical_rooms_groups
    ON public.physical_rooms (group_a_ruang_id, group_b_ruang_id)
    WHERE archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_physical_rooms_updated_at ON public.physical_rooms;
CREATE TRIGGER trg_physical_rooms_updated_at
    BEFORE UPDATE ON public.physical_rooms
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_default_period_physical_rooms ON public.physical_rooms;
CREATE TRIGGER trg_default_period_physical_rooms
    BEFORE INSERT ON public.physical_rooms
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_default_operational_period();

ALTER TABLE public.physical_rooms ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.physical_rooms FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.physical_rooms TO authenticated;

-- ============================================================================
-- 2. Backward-Compatible Placement-Group & Stable-Placement Columns
-- ============================================================================
ALTER TABLE public.rooms
    ADD COLUMN IF NOT EXISTS physical_room_id TEXT REFERENCES public.physical_rooms(physical_room_id) ON UPDATE CASCADE ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS nama_ruang_fisik TEXT,
    ADD COLUMN IF NOT EXISTS group_slot TEXT,
    ADD COLUMN IF NOT EXISTS kode_kelompok TEXT,
    ADD COLUMN IF NOT EXISTS nama_kelompok TEXT,
    ADD COLUMN IF NOT EXISTS primary_rombel TEXT,
    ADD COLUMN IF NOT EXISTS primary_grade TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_rooms_group_slot'
          AND conrelid = 'public.rooms'::regclass
    ) THEN
        ALTER TABLE public.rooms
            ADD CONSTRAINT chk_rooms_group_slot CHECK (group_slot IS NULL OR group_slot IN ('A', 'B'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_rooms_physical_room_id
    ON public.rooms (physical_room_id)
    WHERE archived_at IS NULL;

ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS stable_ruang_id TEXT REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS stable_physical_room_id TEXT REFERENCES public.physical_rooms(physical_room_id) ON UPDATE CASCADE ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_students_stable_physical_room_id
    ON public.students (stable_physical_room_id, stable_ruang_id);

ALTER TABLE public.room_session_allocations
    ADD COLUMN IF NOT EXISTS physical_room_id TEXT REFERENCES public.physical_rooms(physical_room_id) ON UPDATE CASCADE ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_room_session_allocations_physical_room_id
    ON public.room_session_allocations (physical_room_id)
    WHERE archived_at IS NULL;

-- Policies for public.physical_rooms (added after rooms.physical_room_id exists)
DROP POLICY IF EXISTS physical_rooms_select_policy ON public.physical_rooms;
CREATE POLICY physical_rooms_select_policy ON public.physical_rooms
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (SELECT public.is_proctor())
                OR (
                    (SELECT public.is_student())
                    AND EXISTS (
                        SELECT 1
                        FROM public.exam_participants ep
                        JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                        WHERE ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
                          AND rm.archived_at IS NULL
                          AND (
                              rm.physical_room_id = physical_rooms.physical_room_id
                              OR ep.ruang_id = physical_rooms.group_a_ruang_id
                              OR ep.ruang_id = physical_rooms.group_b_ruang_id
                          )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS physical_rooms_admin_write_policy ON public.physical_rooms;
CREATE POLICY physical_rooms_admin_write_policy ON public.physical_rooms
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- ============================================================================
-- 3. Physical-Room Equivalence & Whole-Room Proctor Authorization
-- ============================================================================
CREATE OR REPLACE FUNCTION public.are_rooms_in_same_physical_room(
    p_ruang_1 TEXT,
    p_ruang_2 TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN NULLIF(btrim(COALESCE(p_ruang_1, '')), '') IS NULL
          OR NULLIF(btrim(COALESCE(p_ruang_2, '')), '') IS NULL THEN FALSE
        WHEN p_ruang_1 = p_ruang_2 THEN TRUE
        ELSE EXISTS (
            SELECT 1
            FROM public.rooms r1
            JOIN public.rooms r2 ON r2.ruang_id = p_ruang_2
            WHERE r1.ruang_id = p_ruang_1
              AND r1.archived_at IS NULL
              AND r2.archived_at IS NULL
              AND r1.physical_room_id IS NOT NULL
              AND r1.physical_room_id = r2.physical_room_id
              AND COALESCE(r1.period_id, '') = COALESCE(r2.period_id, '')
        )
    END;
$$;

REVOKE ALL ON FUNCTION public.are_rooms_in_same_physical_room(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.are_rooms_in_same_physical_room(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.is_proctor_for_room(p_sesi_id TEXT, p_ruang_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.proctor_session_assignments psa
        JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
        JOIN public.rooms rm_psa ON rm_psa.ruang_id = psa.ruang_id
        JOIN public.rooms rm_req ON rm_req.ruang_id = p_ruang_id
        WHERE psa.id_pengawas = v_proctor_id
          AND psa.sesi_id = p_sesi_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
          AND es.archived_at IS NULL
          AND rm_psa.archived_at IS NULL
          AND rm_req.archived_at IS NULL
          AND public.are_rooms_in_same_physical_room(psa.ruang_id, p_ruang_id)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.is_proctor_for_attempt(p_attempt_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.exam_attempts ea
        WHERE ea.id = p_attempt_id
          AND (
              (
                  ea.mode = 'OFFICIAL'
                  AND EXISTS (
                      SELECT 1
                      FROM public.proctor_session_assignments psa
                      JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                      JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                      WHERE psa.id_pengawas = v_proctor_id
                        AND psa.sesi_id = ea.sesi_id
                        AND public.are_rooms_in_same_physical_room(psa.ruang_id, ea.ruang_id)
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                        AND es.archived_at IS NULL
                        AND rm.archived_at IS NULL
                  )
              )
              OR (
                  ea.mode = 'PRACTICE'
                  AND EXISTS (
                      SELECT 1
                      FROM public.students s
                      JOIN public.practice_proctor_assignments ppa ON ppa.paket_id = ea.paket_id
                      JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                      WHERE s.id_siswa = ea.id_siswa
                        AND ppa.id_pengawas = v_proctor_id
                        AND ppa.status = 'AKTIF'
                        AND ppa.archived_at IS NULL
                        AND qp.archived_at IS NULL
                        AND (
                            upper(btrim(ppa.kelas)) = 'SEMUA'
                            OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
                        )
                  )
              )
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_proctor_for_attempt(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_attempt(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.is_proctor_for_student(p_id_siswa TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.exam_participants ep
        JOIN public.proctor_session_assignments psa
          ON psa.sesi_id = ep.sesi_id
         AND public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id)
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        WHERE ep.id_siswa = p_id_siswa
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND psa.id_pengawas = v_proctor_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
          AND es.archived_at IS NULL
          AND rm.archived_at IS NULL
    )
    OR EXISTS (
        SELECT 1
        FROM public.practice_package_assignments pkg
        JOIN public.students s ON s.id_siswa = pkg.id_siswa
        JOIN public.practice_proctor_assignments ppa ON ppa.paket_id = pkg.paket_id
        JOIN public.question_packages qp ON qp.paket_id = pkg.paket_id
        WHERE pkg.id_siswa = p_id_siswa
          AND pkg.status = 'AKTIF'
          AND pkg.archived_at IS NULL
          AND ppa.id_pengawas = v_proctor_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
          AND qp.archived_at IS NULL
          AND (
              upper(btrim(ppa.kelas)) = 'SEMUA'
              OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_proctor_for_student(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_student(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_subscribe_realtime_channel(p_channel_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_role       TEXT;
    v_prefix     TEXT;
    v_sesi_id    TEXT;
    v_ruang_id   TEXT;
    v_attempt_id UUID;
BEGIN
    IF v_uid IS NULL OR p_channel_name IS NULL OR btrim(p_channel_name) = '' THEN
        RETURN FALSE;
    END IF;

    v_prefix := split_part(p_channel_name, ':', 1);
    v_role := public.current_app_role();
    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_prefix = 'exam_session' THEN
        v_sesi_id := NULLIF(btrim(split_part(p_channel_name, ':', 2)), '');
        v_ruang_id := NULLIF(btrim(split_part(p_channel_name, ':', 3)), '');
        IF v_sesi_id IS NULL OR v_ruang_id IS NULL OR split_part(p_channel_name, ':', 4) <> '' THEN
            RETURN FALSE;
        END IF;

        IF v_role = 'ADMIN' THEN
            RETURN TRUE;
        END IF;

        IF v_role = 'PENGAWAS' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.proctors pr
                JOIN public.proctor_session_assignments psa
                  ON psa.id_pengawas = pr.id_pengawas
                JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                WHERE pr.auth_user_id = v_uid
                  AND pr.status = 'AKTIF'
                  AND pr.credential_state <> 'LOCKED'
                  AND pr.is_proctor = TRUE
                  AND psa.sesi_id = v_sesi_id
                  AND (
                      public.are_rooms_in_same_physical_room(psa.ruang_id, v_ruang_id)
                      OR rm.physical_room_id = v_ruang_id
                  )
                  AND psa.status = 'AKTIF'
                  AND psa.archived_at IS NULL
                  AND es.archived_at IS NULL
                  AND rm.archived_at IS NULL
            );
        END IF;

        RETURN FALSE;
    END IF;

    IF v_prefix = 'attempt_control' THEN
        IF split_part(p_channel_name, ':', 3) <> '' THEN
            RETURN FALSE;
        END IF;

        v_attempt_id := public.safe_try_uuid(split_part(p_channel_name, ':', 2));
        IF v_attempt_id IS NULL THEN
            RETURN FALSE;
        END IF;

        IF v_role = 'ADMIN' THEN
            RETURN TRUE;
        END IF;

        IF v_role = 'SISWA' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                JOIN public.students st ON st.id_siswa = ea.id_siswa
                JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                WHERE ea.id = v_attempt_id
                  AND st.auth_user_id = v_uid
                  AND st.status = 'AKTIF'
                  AND st.credential_state <> 'LOCKED'
                  AND qp.archived_at IS NULL
            );
        END IF;

        IF v_role = 'PENGAWAS' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                JOIN public.proctors pr ON pr.auth_user_id = v_uid
                WHERE ea.id = v_attempt_id
                  AND pr.status = 'AKTIF'
                  AND pr.credential_state <> 'LOCKED'
                  AND pr.is_proctor = TRUE
                  AND (
                      (
                          ea.mode = 'OFFICIAL'
                          AND EXISTS (
                              SELECT 1
                              FROM public.proctor_session_assignments psa
                              JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                              JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                              WHERE psa.id_pengawas = pr.id_pengawas
                                AND psa.sesi_id = ea.sesi_id
                                AND public.are_rooms_in_same_physical_room(psa.ruang_id, ea.ruang_id)
                                AND psa.status = 'AKTIF'
                                AND psa.archived_at IS NULL
                                AND es.archived_at IS NULL
                                AND rm.archived_at IS NULL
                          )
                      )
                      OR (
                          ea.mode = 'PRACTICE'
                          AND EXISTS (
                              SELECT 1
                              FROM public.students st
                              JOIN public.practice_package_assignments pkg
                                ON pkg.id_siswa = st.id_siswa
                               AND pkg.paket_id = ea.paket_id
                              JOIN public.practice_proctor_assignments ppa
                                ON ppa.paket_id = ea.paket_id
                              JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                              WHERE st.id_siswa = ea.id_siswa
                                AND pkg.status = 'AKTIF'
                                AND pkg.archived_at IS NULL
                                AND qp.archived_at IS NULL
                                AND ppa.id_pengawas = pr.id_pengawas
                                AND ppa.status = 'AKTIF'
                                AND ppa.archived_at IS NULL
                                AND (
                                    upper(btrim(ppa.kelas)) = 'SEMUA'
                                    OR btrim(ppa.kelas) = btrim(COALESCE(st.kelas, ''))
                                )
                          )
                      )
                  )
            );
        END IF;

        RETURN FALSE;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_subscribe_realtime_channel(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_read_exam_media_object(p_bucket TEXT, p_key TEXT)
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
                      WHERE ep.paket_id = v_paket_id
                        AND ep.archived_at IS NULL
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea ON ea.id_siswa = st.id_siswa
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
        );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

DROP POLICY IF EXISTS question_packages_select_policy ON public.question_packages;
CREATE POLICY question_packages_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                ((SELECT public.is_student()) AND public.student_can_access_package(paket_id))
                OR (
                    (SELECT public.is_proctor())
                    AND (
                        EXISTS (
                            SELECT 1
                            FROM public.practice_proctor_assignments ppa
                            WHERE ppa.id_pengawas = (SELECT public.current_proctor_id())
                              AND ppa.paket_id = question_packages.paket_id
                              AND ppa.status = 'AKTIF'
                              AND ppa.archived_at IS NULL
                        )
                        OR EXISTS (
                            SELECT 1
                            FROM public.exam_participants ep
                            JOIN public.proctor_session_assignments psa
                              ON psa.sesi_id = ep.sesi_id
                             AND public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id)
                            WHERE ep.paket_id = question_packages.paket_id
                              AND ep.archived_at IS NULL
                              AND psa.id_pengawas = (SELECT public.current_proctor_id())
                              AND psa.status = 'AKTIF'
                              AND psa.archived_at IS NULL
                        )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS rooms_select_policy ON public.rooms;
CREATE POLICY rooms_select_policy ON public.rooms
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (SELECT public.is_proctor())
                OR (
                    (SELECT public.is_student())
                    AND EXISTS (
                        SELECT 1
                        FROM public.exam_participants ep
                        WHERE public.are_rooms_in_same_physical_room(ep.ruang_id, rooms.ruang_id)
                          AND ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
                    )
                )
            )
        )
    );

-- ============================================================================
-- 4. Admin RPCs: Physical Rooms, Allocations & Stable Placement Corrections
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_update_physical_room(
    p_physical_room_id TEXT,
    p_nama_ruang_fisik TEXT DEFAULT NULL,
    p_kapasitas_fisik INTEGER DEFAULT NULL,
    p_kapasitas_status TEXT DEFAULT 'ADMIN_VERIFIED',
    p_status TEXT DEFAULT 'AKTIF',
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_phys        public.physical_rooms%ROWTYPE;
    v_next_name   TEXT;
    v_next_cap    INTEGER;
    v_next_cap_st TEXT;
    v_next_status TEXT;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat memperbarui ruang fisik.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = p_physical_room_id
      AND pr.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik % tidak ditemukan atau telah diarsipkan.', p_physical_room_id
            USING ERRCODE = 'P0002';
    END IF;

    v_next_name := COALESCE(NULLIF(btrim(COALESCE(p_nama_ruang_fisik, '')), ''), v_phys.nama_ruang_fisik);
    v_next_cap := COALESCE(p_kapasitas_fisik, v_phys.kapasitas_fisik);
    IF v_next_cap < 0 THEN
        RAISE EXCEPTION 'Kapasitas fisik ruang tidak boleh negatif.' USING ERRCODE = '22023';
    END IF;

    v_next_cap_st := upper(btrim(COALESCE(p_kapasitas_status, v_phys.kapasitas_status)));
    IF v_next_cap_st NOT IN ('PROVISIONAL_FROM_GROUPS', 'ADMIN_VERIFIED') THEN
        RAISE EXCEPTION 'Status verifikasi kapasitas fisik tidak valid.' USING ERRCODE = '22023';
    END IF;

    v_next_status := upper(btrim(COALESCE(p_status, v_phys.status)));
    IF v_next_status NOT IN ('AKTIF', 'NONAKTIF') THEN
        RAISE EXCEPTION 'Status ruang fisik harus AKTIF atau NONAKTIF.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.physical_rooms
    SET
        nama_ruang_fisik = v_next_name,
        kapasitas_fisik = v_next_cap,
        kapasitas_status = v_next_cap_st,
        status = v_next_status,
        notes = CASE WHEN p_notes IS NOT NULL THEN NULLIF(btrim(p_notes), '') ELSE notes END,
        updated_at = now()
    WHERE physical_room_id = p_physical_room_id
    RETURNING * INTO v_phys;

    UPDATE public.rooms
    SET
        nama_ruang_fisik = v_next_name,
        status = v_next_status,
        updated_at = now()
    WHERE physical_room_id = p_physical_room_id
      AND archived_at IS NULL;

    RETURN jsonb_build_object(
        'physical_room_id', v_phys.physical_room_id,
        'kode_ruang_fisik', v_phys.kode_ruang_fisik,
        'nama_ruang_fisik', v_phys.nama_ruang_fisik,
        'kapasitas_fisik', v_phys.kapasitas_fisik,
        'kapasitas_status', v_phys.kapasitas_status,
        'status', v_phys.status,
        'notes', v_phys.notes
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_update_physical_room(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_update_physical_room(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) TO authenticated;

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
    v_mode                  TEXT := upper(btrim(COALESCE(p_mode, 'MANUAL')));
    v_session               public.exam_sessions%ROWTYPE;
    v_room                  public.rooms%ROWTYPE;
    v_phys                  public.physical_rooms%ROWTYPE;
    v_has_phys              BOOLEAN := FALSE;
    v_required_seats        INTEGER := 0;
    v_effective_seats       INTEGER := 0;
    v_other_group_seats     INTEGER := 0;
    v_physical_ceiling      INTEGER := 0;
    v_period_id             TEXT;
    v_alloc_key             TEXT;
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
        RAISE EXCEPTION 'Kelompok/ruang ujian % tidak ditemukan atau telah diarsipkan.', p_ruang_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_phys
        FROM public.physical_rooms pr
        WHERE pr.physical_room_id = v_room.physical_room_id
          AND pr.archived_at IS NULL
        LIMIT 1;
        v_has_phys := FOUND;
    END IF;

    v_physical_ceiling := CASE WHEN v_has_phys THEN v_phys.kapasitas_fisik ELSE v_room.kapasitas END;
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

    IF v_has_phys THEN
        SELECT COALESCE(sum(
            CASE
                WHEN rsa.allocation_mode = 'MANUAL' AND rsa.allocated_seats IS NOT NULL THEN rsa.allocated_seats
                ELSE (
                    SELECT count(DISTINCT ep2.id_siswa)::int
                    FROM public.exam_participants ep2
                    JOIN public.students st2 ON st2.id_siswa = ep2.id_siswa AND st2.status = 'AKTIF'
                    WHERE ep2.sesi_id = p_sesi_id
                      AND ep2.ruang_id = r_other.ruang_id
                      AND ep2.archived_at IS NULL
                      AND ep2.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep2.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                )
            END
        ), 0)::int
        INTO v_other_group_seats
        FROM public.rooms r_other
        LEFT JOIN public.room_session_allocations rsa
          ON rsa.sesi_id = p_sesi_id
         AND rsa.ruang_id = r_other.ruang_id
         AND rsa.archived_at IS NULL
        WHERE r_other.physical_room_id = v_phys.physical_room_id
          AND r_other.ruang_id <> p_ruang_id
          AND r_other.archived_at IS NULL;
    END IF;

    IF v_mode = 'AUTO' THEN
        v_effective_seats := v_required_seats;
    ELSE
        IF p_allocated_seats IS NULL OR p_allocated_seats < 0 THEN
            RAISE EXCEPTION 'Jumlah alokasi kursi manual tidak boleh kosong atau negatif.'
                USING ERRCODE = '22023';
        END IF;
        IF p_allocated_seats > v_physical_ceiling THEN
            RAISE EXCEPTION 'Alokasi operasional (% kursi) tidak boleh melebihi kapasitas fisik ruang % (% kursi).',
                p_allocated_seats, COALESCE(v_phys.nama_ruang_fisik, v_room.nama_ruang), v_physical_ceiling
                USING ERRCODE = 'P0001';
        END IF;
        IF v_has_phys AND (p_allocated_seats + v_other_group_seats) > v_physical_ceiling THEN
            RAISE EXCEPTION 'Gabungan alokasi kelompok (% + % = % kursi) melebihi kapasitas fisik % (% kursi).',
                p_allocated_seats, v_other_group_seats, p_allocated_seats + v_other_group_seats, v_phys.nama_ruang_fisik, v_physical_ceiling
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
        physical_room_id,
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
        CASE WHEN v_has_phys THEN v_phys.physical_room_id ELSE NULL END,
        v_effective_seats,
        v_mode,
        NULLIF(btrim(COALESCE(p_notes, '')), ''),
        NULL
    )
    ON CONFLICT (allocation_key) DO UPDATE SET
        period_id = EXCLUDED.period_id,
        physical_room_id = EXCLUDED.physical_room_id,
        allocated_seats = EXCLUDED.allocated_seats,
        allocation_mode = EXCLUDED.allocation_mode,
        notes = EXCLUDED.notes,
        archived_at = NULL,
        updated_at = now();

    RETURN jsonb_build_object(
        'sesi_id', p_sesi_id,
        'ruang_id', p_ruang_id,
        'physical_room_id', CASE WHEN v_has_phys THEN v_phys.physical_room_id ELSE NULL END,
        'period_id', v_period_id,
        'physical_capacity', v_physical_ceiling,
        'required_seats', v_required_seats,
        'allocated_seats', v_effective_seats,
        'allocation_mode', v_mode,
        'remaining_physical_seats', GREATEST(0, v_physical_ceiling - GREATEST(v_required_seats + v_other_group_seats, v_effective_seats + v_other_group_seats)),
        'over_physical_seats', GREATEST(0, GREATEST(v_required_seats + v_other_group_seats, v_effective_seats + v_other_group_seats) - v_physical_ceiling),
        'allocation_deficit_seats', CASE WHEN v_mode = 'MANUAL' THEN GREATEST(0, v_required_seats - v_effective_seats) ELSE 0 END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_set_physical_room_session_allocation(
    p_sesi_id TEXT,
    p_physical_room_id TEXT,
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
    v_mode           TEXT := upper(btrim(COALESCE(p_mode, 'MANUAL')));
    v_phys           public.physical_rooms%ROWTYPE;
    v_session        public.exam_sessions%ROWTYPE;
    v_period_id      TEXT;
    v_req_a          INTEGER := 0;
    v_req_b          INTEGER := 0;
    v_total_req      INTEGER := 0;
    v_alloc_a        INTEGER := 0;
    v_alloc_b        INTEGER := 0;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat mengatur alokasi ruang fisik.'
            USING ERRCODE = '42501';
    END IF;

    IF v_mode NOT IN ('AUTO', 'MANUAL') THEN
        RAISE EXCEPTION 'Mode alokasi harus AUTO atau MANUAL.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_session
    FROM public.exam_sessions es
    WHERE es.sesi_id = p_sesi_id AND es.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian % tidak ditemukan atau telah diarsipkan.', p_sesi_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = p_physical_room_id AND pr.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik % tidak ditemukan atau telah diarsipkan.', p_physical_room_id USING ERRCODE = 'P0002';
    END IF;

    v_period_id := COALESCE(v_session.period_id, v_phys.period_id, public.current_exam_period_id());

    IF v_phys.group_a_ruang_id IS NOT NULL THEN
        SELECT count(DISTINCT ep.id_siswa)::int INTO v_req_a
        FROM public.exam_participants ep
        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
        WHERE ep.sesi_id = p_sesi_id AND ep.ruang_id = v_phys.group_a_ruang_id
          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');
    END IF;

    IF v_phys.group_b_ruang_id IS NOT NULL THEN
        SELECT count(DISTINCT ep.id_siswa)::int INTO v_req_b
        FROM public.exam_participants ep
        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
        WHERE ep.sesi_id = p_sesi_id AND ep.ruang_id = v_phys.group_b_ruang_id
          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');
    END IF;

    v_total_req := v_req_a + v_req_b;

    IF v_mode = 'AUTO' THEN
        v_alloc_a := v_req_a;
        v_alloc_b := v_req_b;
    ELSE
        IF p_allocated_seats IS NULL OR p_allocated_seats < 0 THEN
            RAISE EXCEPTION 'Alokasi kursi manual tidak boleh kosong atau negatif.' USING ERRCODE = '22023';
        END IF;
        IF p_allocated_seats > v_phys.kapasitas_fisik THEN
            RAISE EXCEPTION 'Alokasi kursi (% kursi) melebihi kapasitas fisik % (% kursi).',
                p_allocated_seats, v_phys.nama_ruang_fisik, v_phys.kapasitas_fisik USING ERRCODE = 'P0001';
        END IF;
        IF v_phys.group_b_ruang_id IS NULL THEN
            v_alloc_a := p_allocated_seats;
            v_alloc_b := 0;
        ELSIF v_total_req > 0 THEN
            v_alloc_a := LEAST(p_allocated_seats, round((p_allocated_seats::numeric * v_req_a::numeric) / v_total_req::numeric)::int);
            v_alloc_b := p_allocated_seats - v_alloc_a;
        ELSE
            v_alloc_a := ceil(p_allocated_seats::numeric / 2.0)::int;
            v_alloc_b := p_allocated_seats - v_alloc_a;
        END IF;
    END IF;

    IF v_phys.group_a_ruang_id IS NOT NULL THEN
        INSERT INTO public.room_session_allocations (
            allocation_key, period_id, sesi_id, ruang_id, physical_room_id, allocated_seats, allocation_mode, notes, archived_at
        )
        VALUES (
            p_sesi_id || '::' || v_phys.group_a_ruang_id, v_period_id, p_sesi_id, v_phys.group_a_ruang_id, v_phys.physical_room_id,
            v_alloc_a, v_mode, NULLIF(btrim(COALESCE(p_notes, '')), ''), NULL
        )
        ON CONFLICT (allocation_key) DO UPDATE SET
            period_id = EXCLUDED.period_id,
            physical_room_id = EXCLUDED.physical_room_id,
            allocated_seats = EXCLUDED.allocated_seats,
            allocation_mode = EXCLUDED.allocation_mode,
            notes = EXCLUDED.notes,
            archived_at = NULL,
            updated_at = now();
    END IF;

    IF v_phys.group_b_ruang_id IS NOT NULL THEN
        INSERT INTO public.room_session_allocations (
            allocation_key, period_id, sesi_id, ruang_id, physical_room_id, allocated_seats, allocation_mode, notes, archived_at
        )
        VALUES (
            p_sesi_id || '::' || v_phys.group_b_ruang_id, v_period_id, p_sesi_id, v_phys.group_b_ruang_id, v_phys.physical_room_id,
            v_alloc_b, v_mode, NULLIF(btrim(COALESCE(p_notes, '')), ''), NULL
        )
        ON CONFLICT (allocation_key) DO UPDATE SET
            period_id = EXCLUDED.period_id,
            physical_room_id = EXCLUDED.physical_room_id,
            allocated_seats = EXCLUDED.allocated_seats,
            allocation_mode = EXCLUDED.allocation_mode,
            notes = EXCLUDED.notes,
            archived_at = NULL,
            updated_at = now();
    END IF;

    RETURN jsonb_build_object(
        'sesi_id', p_sesi_id,
        'physical_room_id', v_phys.physical_room_id,
        'nama_ruang_fisik', v_phys.nama_ruang_fisik,
        'physical_capacity', v_phys.kapasitas_fisik,
        'required_seats', v_total_req,
        'allocated_seats', v_alloc_a + v_alloc_b,
        'allocation_mode', v_mode
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_physical_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_physical_room_session_allocation(TEXT, TEXT, INTEGER, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_move_student_stable_placement(
    p_student_ids TEXT[],
    p_target_ruang_id TEXT,
    p_only_future_sessions BOOLEAN DEFAULT TRUE,
    p_allow_overcapacity BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id               TEXT := public.current_exam_period_id();
    v_target_room             public.rooms%ROWTYPE;
    v_target_phys             public.physical_rooms%ROWTYPE;
    v_has_phys                BOOLEAN := FALSE;
    v_in_progress_count       INTEGER := 0;
    v_moved_students          INTEGER := 0;
    v_updated_placements      INTEGER := 0;
    v_skipped_protected       INTEGER := 0;
    v_overcapacity_sessions   JSONB := '[]'::jsonb;
    v_affected_rooms          TEXT[];
    v_cur_now_wib             TIMESTAMP := (now() AT TIME ZONE 'Asia/Jakarta');
    v_rec                     RECORD;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat memindahkan penempatan stabil siswa.'
            USING ERRCODE = '42501';
    END IF;

    IF p_student_ids IS NULL OR COALESCE(array_length(p_student_ids, 1), 0) = 0 THEN
        RAISE EXCEPTION 'Daftar siswa yang akan dipindahkan tidak boleh kosong.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_target_room
    FROM public.rooms rm
    WHERE rm.ruang_id = p_target_ruang_id
      AND rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Kelompok penempatan tujuan % tidak ditemukan atau tidak aktif.', p_target_ruang_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_target_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_target_phys
        FROM public.physical_rooms pr
        WHERE pr.physical_room_id = v_target_room.physical_room_id
          AND pr.archived_at IS NULL
        LIMIT 1;
        v_has_phys := FOUND;
    END IF;

    SELECT count(*)::int INTO v_in_progress_count
    FROM public.exam_attempts ea
    WHERE ea.id_siswa = ANY(p_student_ids)
      AND ea.status = 'IN_PROGRESS';
    IF v_in_progress_count > 0 THEN
        RAISE EXCEPTION 'Pemindahan dibatalkan: terdapat % peserta yang sedang mengerjakan ujian aktif (IN_PROGRESS).', v_in_progress_count
            USING ERRCODE = '42501';
    END IF;

    SELECT array_agg(DISTINCT ep.ruang_id)
    INTO v_affected_rooms
    FROM public.exam_participants ep
    WHERE ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL;

    v_affected_rooms := array_append(COALESCE(v_affected_rooms, '{}'::text[]), p_target_ruang_id);

    SELECT count(*)::int INTO v_skipped_protected
    FROM public.exam_participants ep
    JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
    WHERE ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND (
          EXISTS (
              SELECT 1
              FROM public.exam_attempts ea
              WHERE ea.id_siswa = ep.id_siswa
                AND ea.sesi_id = ep.sesi_id
                AND ea.mode = 'OFFICIAL'
                AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT', 'IN_PROGRESS')
          )
          OR (
              p_only_future_sessions
              AND (es.tanggal + COALESCE(es.jam_selesai, '23:59:59'::time)) < v_cur_now_wib
          )
      );

    UPDATE public.exam_participants ep
    SET
        ruang_id = p_target_ruang_id,
        updated_at = now()
    FROM public.exam_sessions es
    WHERE ep.sesi_id = es.sesi_id
      AND es.archived_at IS NULL
      AND ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.exam_attempts ea
          WHERE ea.id_siswa = ep.id_siswa
            AND ea.sesi_id = ep.sesi_id
            AND ea.mode = 'OFFICIAL'
            AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT', 'IN_PROGRESS')
      )
      AND (
          NOT p_only_future_sessions
          OR (es.tanggal + COALESCE(es.jam_selesai, '23:59:59'::time)) >= v_cur_now_wib
      );
    GET DIAGNOSTICS v_updated_placements = ROW_COUNT;

    UPDATE public.students st
    SET
        stable_ruang_id = p_target_ruang_id,
        stable_physical_room_id = CASE WHEN v_has_phys THEN v_target_phys.physical_room_id ELSE NULL END,
        updated_at = now()
    WHERE st.id_siswa = ANY(p_student_ids)
      AND st.status = 'AKTIF';
    GET DIAGNOSTICS v_moved_students = ROW_COUNT;

    -- Refresh AUTO operational allocations on affected slots
    UPDATE public.room_session_allocations rsa
    SET
        allocated_seats = (
            SELECT count(DISTINCT ep.id_siswa)::int
            FROM public.exam_participants ep
            JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
            WHERE ep.sesi_id = rsa.sesi_id
              AND ep.ruang_id = rsa.ruang_id
              AND ep.archived_at IS NULL
              AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        ),
        updated_at = now()
    WHERE rsa.period_id = v_period_id
      AND rsa.archived_at IS NULL
      AND rsa.allocation_mode = 'AUTO'
      AND rsa.ruang_id = ANY(v_affected_rooms);

    IF v_has_phys THEN
        FOR v_rec IN
            SELECT
                es.sesi_id,
                es.nama_sesi,
                count(DISTINCT ep.id_siswa)::int AS phys_occupancy
            FROM public.exam_participants ep
            JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
            JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id AND rm.archived_at IS NULL
            JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
            WHERE es.period_id = v_period_id
              AND rm.physical_room_id = v_target_phys.physical_room_id
              AND ep.archived_at IS NULL
              AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
            GROUP BY es.sesi_id, es.nama_sesi
            HAVING count(DISTINCT ep.id_siswa) > v_target_phys.kapasitas_fisik
            ORDER BY es.sesi_id
        LOOP
            IF NOT p_allow_overcapacity THEN
                RAISE EXCEPTION 'Pemindahan membuat kapasitas fisik % (% kursi) terlampaui pada % (% peserta).',
                    v_target_phys.nama_ruang_fisik, v_target_phys.kapasitas_fisik, v_rec.nama_sesi, v_rec.phys_occupancy
                    USING ERRCODE = 'P0001';
            END IF;
            v_overcapacity_sessions := v_overcapacity_sessions || jsonb_build_array(
                jsonb_build_object(
                    'sesi_id', v_rec.sesi_id,
                    'nama_sesi', v_rec.nama_sesi,
                    'occupancy', v_rec.phys_occupancy,
                    'physical_capacity', v_target_phys.kapasitas_fisik
                )
            );
        END LOOP;
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        ruang_id,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'ADMIN_PLACEMENT_CORRECTION',
        p_target_ruang_id,
        'ADMIN_MOVE_STABLE_PLACEMENT',
        format(
            'Pemindahan penempatan stabil %s siswa ke kelompok %s (%s penempatan sesi diperbarui, %s dilewati).',
            v_moved_students, p_target_ruang_id, v_updated_placements, v_skipped_protected
        ),
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'moved_students', v_moved_students,
        'updated_placements', v_updated_placements,
        'skipped_protected_placements', v_skipped_protected,
        'target_ruang_id', p_target_ruang_id,
        'target_physical_room_id', CASE WHEN v_has_phys THEN v_target_phys.physical_room_id ELSE NULL END,
        'target_physical_room_name', CASE WHEN v_has_phys THEN v_target_phys.nama_ruang_fisik ELSE v_target_room.nama_ruang END,
        'overcapacity_sessions', v_overcapacity_sessions
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_move_student_stable_placement(TEXT[], TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_move_student_stable_placement(TEXT[], TEXT, BOOLEAN, BOOLEAN) TO authenticated;

-- ============================================================================
-- 5. Authoritative Readiness RPC Adapted to 12 Physical Rooms & 24 Placement Groups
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
    v_use_physical_rooms     BOOLEAN := FALSE;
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
    v_unused_phys_slots      INT := 0;
    v_total_proctor_records  INT := 0;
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
    v_physical_rooms_count   INT := 0;
    v_placement_groups_count INT := 0;
    v_rombel_count           INT := 0;
    v_unique_placed_students INT := 0;
    v_total_physical_cap     INT := 0;
    v_total_cum_placements   INT := 0;
    v_peak_concurrent_req    INT := 0;
    v_by_grade               JSONB := '[]'::jsonb;
    v_by_rombel              JSONB := '[]'::jsonb;
    v_by_date                JSONB := '[]'::jsonb;
    v_by_session             JSONB := '[]'::jsonb;
    v_by_subject             JSONB := '[]'::jsonb;
    v_by_room                JSONB := '[]'::jsonb;
    v_by_physical_room       JSONB := '[]'::jsonb;
    v_by_placement_group     JSONB := '[]'::jsonb;
    v_room_session_slots     JSONB := '[]'::jsonb;
    v_phys_session_slots     JSONB := '[]'::jsonb;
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

    SELECT EXISTS (
        SELECT 1
        FROM public.physical_rooms pr
        WHERE pr.period_id = v_period_id
          AND pr.archived_at IS NULL
          AND pr.status = 'AKTIF'
    ) INTO v_use_physical_rooms;

    SELECT count(DISTINCT rm.ruang_id)::int
    INTO v_placement_groups_count
    FROM public.rooms rm
    WHERE rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
      AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    IF v_use_physical_rooms THEN
        SELECT count(*)::int, COALESCE(sum(pr.kapasitas_fisik), 0)::int
        INTO v_physical_rooms_count, v_total_physical_cap
        FROM public.physical_rooms pr
        WHERE pr.period_id = v_period_id
          AND pr.archived_at IS NULL
          AND pr.status = 'AKTIF';
    ELSE
        v_physical_rooms_count := v_placement_groups_count;
        SELECT COALESCE(sum(rm.kapasitas), 0)::int
        INTO v_total_physical_cap
        FROM public.rooms rm
        WHERE rm.archived_at IS NULL
          AND rm.status = 'AKTIF'
          AND COALESCE(rm.period_id, v_period_id) = v_period_id;
    END IF;

    SELECT count(*)::int, count(DISTINCT ep.id_siswa)::int
    INTO v_total_cum_placements, v_unique_placed_students
    FROM public.exam_participants ep
    JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
    WHERE es.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND ep.status = 'AKTIF'
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    SELECT count(DISTINCT st.kelas)::int
    INTO v_rombel_count
    FROM public.students st
    WHERE st.status = 'AKTIF';

    SELECT count(*)::int
    INTO v_total_proctor_records
    FROM public.proctor_session_assignments psa
    JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
    WHERE es.period_id = v_period_id
      AND psa.archived_at IS NULL
      AND psa.status = 'AKTIF';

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
                'physical_room_id', NULL,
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
            'methodology', 'Evaluasi kesiapan memisahkan ruang fisik, kelompok penempatan, kebutuhan sesi, dan alokasi operasional.',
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
                'physical_rooms_count', v_physical_rooms_count,
                'placement_groups_count', v_placement_groups_count,
                'rombel_count', v_rombel_count,
                'total_physical_capacity', v_total_physical_cap,
                'total_cumulative_placements', v_total_cum_placements,
                'peak_concurrent_required_seats', 0
            ),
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

    -- Package readiness
    FOR v_tmp_rec IN
        SELECT
            epr.paket_id,
            epr.grade,
            epr.mapel,
            epr.min_question_count,
            epr.expected_sessions,
            qp.paket_id AS live_paket_id,
            qp.status AS live_status,
            qp.archived_at AS live_archived_at,
            qp.period_id AS live_period_id,
            qp.grade AS live_grade,
            qp.mapel AS live_mapel,
            (
                SELECT count(*)::int FROM public.questions q
                WHERE q.paket_id = epr.paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL
            ) AS active_q_count,
            (
                SELECT count(*)::int
                FROM public.questions q
                WHERE q.paket_id = epr.paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL
                  AND jsonb_typeof(q.media_keys) = 'array' AND jsonb_array_length(q.media_keys) > 0
                  AND EXISTS (
                      SELECT 1 FROM jsonb_array_elements_text(q.media_keys) AS mk
                      WHERE NOT EXISTS (
                          SELECT 1 FROM public.exam_media_assets ema
                          WHERE ema.paket_id = q.paket_id AND ema.object_key = mk
                      )
                  )
            ) AS broken_media_q_count
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF'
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
                    'grade', v_tmp_rec.grade,
                    'subject', v_tmp_rec.mapel,
                    'paket_id', v_tmp_rec.paket_id,
                    'expected_count', v_tmp_rec.min_question_count,
                    'actual_count', LEAST(v_tmp_rec.active_q_count, v_tmp_rec.min_question_count),
                    'missing_count', GREATEST(0, v_tmp_rec.min_question_count - v_tmp_rec.active_q_count),
                    'message_id', format('Paket soal "%s" (%s · Kelas %s) perlu dilengkapi (%s/%s soal aktif).', v_tmp_rec.paket_id, v_tmp_rec.mapel, v_tmp_rec.grade, v_tmp_rec.active_q_count, v_tmp_rec.min_question_count),
                    'route', '/admin/bank-soal',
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

    -- Session & token checks
    FOR v_tmp_rec IN
        WITH expected_sess AS (
            SELECT
                eer.sesi_id,
                min(eer.kode_sesi) AS kode_sesi,
                min(eer.exam_date) AS exam_date,
                bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id
        )
        SELECT
            xs.*,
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
                    'expected_count', 1,
                    'actual_count', 0,
                    'missing_count', 1,
                    'message_id', format('Jadwal atau token sesi %s (%s) perlu dilengkapi.', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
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

    -- Participant completeness per expected requirement (rombel x session)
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
                      AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                      AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                      AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                      AND ep.paket_id = ANY(eer.expected_paket_ids)
                ) AS actual_valid_count
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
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
                    'expected_count', v_tmp_rec.expected_student_count,
                    'actual_count', v_tmp_rec.actual_valid_count,
                    'missing_count', (v_tmp_rec.expected_student_count - v_tmp_rec.actual_valid_count),
                    'message_id', format('Rombel %s belum lengkap pada %s (%s): %s/%s peserta ditempatkan.', v_tmp_rec.rombel, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.subject_label, v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count),
                    'route', '/admin/peserta',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'kelas', v_tmp_rec.rombel, 'paket', v_tmp_rec.expected_paket_ids[1])
                )
            );
        END IF;
    END LOOP;

    -- Duplicate student-session check
    FOR v_tmp_rec IN
        SELECT ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date, es.nama_sesi, count(*)::int AS dup_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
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
                'nama_sesi', v_tmp_rec.nama_sesi,
                'expected_count', 1,
                'actual_count', v_tmp_rec.dup_rows,
                'missing_count', 0,
                'message_id', format('Terdapat penempatan ganda untuk siswa yang sama pada sesi %s.', v_tmp_rec.nama_sesi),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Invalid package check
    FOR v_tmp_rec IN
        SELECT ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date, es.nama_sesi, ep.paket_id, count(*)::int AS bad_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
        WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
          AND (
              qp.paket_id IS NULL OR qp.archived_at IS NOT NULL OR qp.status <> 'AKTIF'
              OR NOT EXISTS (
                  SELECT 1 FROM public.expected_exam_requirements eer
                  WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF' AND eer.sesi_id = ep.sesi_id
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
                'nama_sesi', v_tmp_rec.nama_sesi,
                'paket_id', v_tmp_rec.paket_id,
                'expected_count', 0,
                'actual_count', v_tmp_rec.bad_rows,
                'missing_count', v_tmp_rec.bad_rows,
                'message_id', format('Terdapat %s peserta pada sesi %s memakai paket tidak valid (%s).', v_tmp_rec.bad_rows, v_tmp_rec.nama_sesi, v_tmp_rec.paket_id),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id, 'paket', v_tmp_rec.paket_id)
            )
        );
    END LOOP;

    -- Build placement-group-level room_session_slots (backward compatibility)
    FOR v_tmp_rec IN
        WITH req_groups AS (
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
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id, eer.kode_sesi, eer.exam_date, (eer.is_first_day OR eer.exam_date = v_first_day_date), rm_id
            UNION
            SELECT DISTINCT
                ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date,
                (es.tanggal = v_first_day_date) AS is_first_day,
                ep.ruang_id, NULL::text, NULL::text
            FROM public.exam_participants ep
            JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
            WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        ),
        dedup_groups AS (
            SELECT sesi_id, min(kode_sesi) AS kode_sesi, min(exam_date) AS exam_date, bool_or(is_first_day) AS is_first_day, ruang_id
            FROM req_groups GROUP BY sesi_id, ruang_id
        ),
        group_eval AS (
            SELECT
                dg.*,
                es.nama_sesi,
                es.jam_mulai,
                es.jam_selesai,
                rm.ruang_id AS live_ruang_id,
                rm.kode_ruang,
                rm.nama_ruang,
                rm.kapasitas AS group_cap,
                rm.physical_room_id,
                pr.nama_ruang_fisik,
                pr.kapasitas_fisik,
                (
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                    WHERE ep.sesi_id = dg.sesi_id AND ep.ruang_id = dg.ruang_id
                      AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                ) AS required_seats,
                COALESCE(rsa.allocation_mode, 'AUTO') AS allocation_mode,
                rsa.allocated_seats AS manual_allocated_seats,
                rsa.notes AS alloc_notes,
                (
                    SELECT count(*)::int
                    FROM public.proctor_session_assignments psa
                    JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                    LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                    WHERE psa.sesi_id = dg.sesi_id
                      AND public.are_rooms_in_same_physical_room(psa.ruang_id, dg.ruang_id)
                      AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                      AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                      AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                ) AS active_proctor_count
            FROM dedup_groups dg
            LEFT JOIN public.exam_sessions es ON es.sesi_id = dg.sesi_id AND es.archived_at IS NULL
            LEFT JOIN public.rooms rm ON rm.ruang_id = dg.ruang_id
            LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id AND pr.archived_at IS NULL
            LEFT JOIN public.room_session_allocations rsa ON rsa.sesi_id = dg.sesi_id AND rsa.ruang_id = dg.ruang_id AND rsa.archived_at IS NULL
        )
        SELECT
            ge.*,
            COALESCE(ge.kapasitas_fisik, ge.group_cap, 0) AS eff_physical_cap,
            CASE WHEN ge.allocation_mode = 'MANUAL' AND ge.manual_allocated_seats IS NOT NULL THEN ge.manual_allocated_seats ELSE ge.required_seats END AS allocated_seats
        FROM group_eval ge
        ORDER BY ge.exam_date, ge.jam_mulai, ge.sesi_id, ge.ruang_id
    LOOP
        v_room_session_slots := v_room_session_slots || jsonb_build_array(
            jsonb_build_object(
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                'exam_date', v_tmp_rec.exam_date::text,
                'jam_mulai', substring(COALESCE(v_tmp_rec.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
                'jam_selesai', substring(COALESCE(v_tmp_rec.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
                'ruang_id', v_tmp_rec.ruang_id,
                'physical_room_id', v_tmp_rec.physical_room_id,
                'nama_ruang_fisik', v_tmp_rec.nama_ruang_fisik,
                'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                'nama_ruang', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id),
                'physical_capacity', v_tmp_rec.eff_physical_cap,
                'required_seats', v_tmp_rec.required_seats,
                'allocated_seats', v_tmp_rec.allocated_seats,
                'allocation_mode', v_tmp_rec.allocation_mode,
                'remaining_physical_seats', GREATEST(0, v_tmp_rec.eff_physical_cap - GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)),
                'over_physical_seats', GREATEST(0, GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.eff_physical_cap),
                'allocation_deficit_seats', CASE WHEN v_tmp_rec.allocation_mode = 'MANUAL' THEN GREATEST(0, v_tmp_rec.required_seats - v_tmp_rec.allocated_seats) ELSE 0 END,
                'concurrent_window_seats', v_tmp_rec.required_seats,
                'is_overcapacity', (
                    v_tmp_rec.required_seats > v_tmp_rec.eff_physical_cap
                    OR v_tmp_rec.allocated_seats > v_tmp_rec.eff_physical_cap
                    OR (v_tmp_rec.allocation_mode = 'MANUAL' AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats)
                ),
                'active_proctor_count', v_tmp_rec.active_proctor_count,
                'notes', v_tmp_rec.alloc_notes
            )
        );
    END LOOP;

    -- Physical-Room x Session evaluation (12 physical rooms x 16 sessions when physical_rooms exist)
    IF v_use_physical_rooms THEN
        FOR v_tmp_rec IN
            WITH active_sess AS (
                SELECT DISTINCT
                    eer.sesi_id,
                    min(eer.kode_sesi) AS kode_sesi,
                    min(eer.exam_date) AS exam_date,
                    bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day
                FROM public.expected_exam_requirements eer
                WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
                GROUP BY eer.sesi_id
            ),
            phys_sess AS (
                SELECT
                    ac.sesi_id,
                    ac.kode_sesi,
                    es.nama_sesi,
                    ac.exam_date,
                    ac.is_first_day,
                    es.jam_mulai,
                    es.jam_selesai,
                    pr.physical_room_id,
                    pr.room_number,
                    pr.kode_ruang_fisik,
                    pr.nama_ruang_fisik,
                    pr.kapasitas_fisik,
                    pr.kapasitas_status,
                    pr.group_a_ruang_id,
                    pr.group_b_ruang_id,
                    ra.nama_ruang AS group_a_nama,
                    rb.nama_ruang AS group_b_nama,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_a_ruang_id
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS group_a_required,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_b_ruang_id
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS group_b_required,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS required_seats,
                    (
                        SELECT string_agg(DISTINCT split_part(st.kelas, '/', 1), ',' ORDER BY split_part(st.kelas, '/', 1))
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                    ) AS grades_csv,
                    (
                        SELECT string_agg(DISTINCT st.kelas, ',' ORDER BY st.kelas)
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                    ) AS rombels_csv,
                    (
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.exam_sessions es2 ON es2.sesi_id = ep.sesi_id AND es2.archived_at IS NULL
                        JOIN public.students st2 ON st2.id_siswa = ep.id_siswa AND st2.status = 'AKTIF'
                        JOIN public.rooms rm2 ON rm2.ruang_id = ep.ruang_id AND rm2.archived_at IS NULL
                        WHERE es2.period_id = v_period_id
                          AND (rm2.physical_room_id = pr.physical_room_id OR ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id))
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                          AND es2.tanggal = es.tanggal
                          AND (es2.sesi_id = es.sesi_id OR (es.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es.jam_selesai))
                    ) AS concurrent_window_seats,
                    (
                        CASE WHEN pr.group_a_ruang_id IS NOT NULL THEN COALESCE((
                            SELECT CASE WHEN rsa.allocation_mode = 'MANUAL' THEN rsa.allocated_seats ELSE NULL END
                            FROM public.room_session_allocations rsa
                            WHERE rsa.sesi_id = ac.sesi_id AND rsa.ruang_id = pr.group_a_ruang_id AND rsa.archived_at IS NULL
                            LIMIT 1
                        ), (
                            SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                            WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_a_ruang_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        )) ELSE 0 END
                        +
                        CASE WHEN pr.group_b_ruang_id IS NOT NULL THEN COALESCE((
                            SELECT CASE WHEN rsa.allocation_mode = 'MANUAL' THEN rsa.allocated_seats ELSE NULL END
                            FROM public.room_session_allocations rsa
                            WHERE rsa.sesi_id = ac.sesi_id AND rsa.ruang_id = pr.group_b_ruang_id AND rsa.archived_at IS NULL
                            LIMIT 1
                        ), (
                            SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                            WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_b_ruang_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        )) ELSE 0 END
                    ) AS allocated_seats,
                    EXISTS (
                        SELECT 1 FROM public.room_session_allocations rsa
                        WHERE rsa.sesi_id = ac.sesi_id
                          AND rsa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND rsa.archived_at IS NULL
                          AND rsa.allocation_mode = 'MANUAL'
                    ) AS has_manual_allocation,
                    COALESCE((
                        SELECT count(DISTINCT psa.id_pengawas)::int
                        FROM public.proctor_session_assignments psa
                        JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                        LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                        WHERE psa.sesi_id = ac.sesi_id
                          AND psa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                          AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                          AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                    ), 0) AS effective_proctor_count,
                    COALESCE((
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'id_pengawas', psa.id_pengawas,
                                'nama', pc.nama,
                                'ruang_id', psa.ruang_id,
                                'nama_kelompok', COALESCE(rmp.nama_ruang, psa.ruang_id)
                            )
                            ORDER BY psa.ruang_id, pc.nama
                        )
                        FROM public.proctor_session_assignments psa
                        JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                        LEFT JOIN public.rooms rmp ON rmp.ruang_id = psa.ruang_id
                        LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                        WHERE psa.sesi_id = ac.sesi_id
                          AND psa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                          AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                          AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                    ), '[]'::jsonb) AS assigned_proctors
                FROM active_sess ac
                CROSS JOIN public.physical_rooms pr
                LEFT JOIN public.exam_sessions es ON es.sesi_id = ac.sesi_id AND es.archived_at IS NULL
                LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
                LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
                WHERE pr.period_id = v_period_id AND pr.archived_at IS NULL AND pr.status = 'AKTIF'
            )
            SELECT * FROM phys_sess
            ORDER BY exam_date, jam_mulai, sesi_id, room_number
        LOOP
            IF v_tmp_rec.required_seats = 0 THEN
                v_unused_phys_slots := v_unused_phys_slots + 1;
            ELSE
                v_expected_proctor_slots := v_expected_proctor_slots + 1;
                IF v_tmp_rec.is_first_day THEN
                    v_day1_exp_proctors := v_day1_exp_proctors + 1;
                END IF;
            END IF;

            v_phys_session_slots := v_phys_session_slots || jsonb_build_array(
                jsonb_build_object(
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'exam_date', v_tmp_rec.exam_date::text,
                    'jam_mulai', substring(COALESCE(v_tmp_rec.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
                    'jam_selesai', substring(COALESCE(v_tmp_rec.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
                    'physical_room_id', v_tmp_rec.physical_room_id,
                    'kode_ruang_fisik', v_tmp_rec.kode_ruang_fisik,
                    'nama_ruang_fisik', v_tmp_rec.nama_ruang_fisik,
                    'physical_capacity', v_tmp_rec.kapasitas_fisik,
                    'kapasitas_status', v_tmp_rec.kapasitas_status,
                    'group_a_ruang_id', v_tmp_rec.group_a_ruang_id,
                    'group_a_nama', COALESCE(v_tmp_rec.group_a_nama, v_tmp_rec.group_a_ruang_id),
                    'group_a_required', v_tmp_rec.group_a_required,
                    'group_b_ruang_id', v_tmp_rec.group_b_ruang_id,
                    'group_b_nama', COALESCE(v_tmp_rec.group_b_nama, v_tmp_rec.group_b_ruang_id),
                    'group_b_required', v_tmp_rec.group_b_required,
                    'required_seats', v_tmp_rec.required_seats,
                    'allocated_seats', v_tmp_rec.allocated_seats,
                    'allocation_mode', CASE WHEN v_tmp_rec.has_manual_allocation THEN 'MANUAL' ELSE 'AUTO' END,
                    'remaining_physical_seats', GREATEST(0, v_tmp_rec.kapasitas_fisik - GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)),
                    'over_physical_seats', GREATEST(0, GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.kapasitas_fisik),
                    'allocation_deficit_seats', CASE WHEN v_tmp_rec.has_manual_allocation THEN GREATEST(0, v_tmp_rec.required_seats - v_tmp_rec.allocated_seats) ELSE 0 END,
                    'concurrent_window_seats', v_tmp_rec.concurrent_window_seats,
                    'is_intentionally_unused', (v_tmp_rec.required_seats = 0),
                    'is_overcapacity', (
                        v_tmp_rec.required_seats > v_tmp_rec.kapasitas_fisik
                        OR v_tmp_rec.allocated_seats > v_tmp_rec.kapasitas_fisik
                        OR v_tmp_rec.concurrent_window_seats > v_tmp_rec.kapasitas_fisik
                        OR (v_tmp_rec.has_manual_allocation AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats)
                    ),
                    'effective_proctor_count', v_tmp_rec.effective_proctor_count,
                    'assigned_proctors', v_tmp_rec.assigned_proctors
                )
            );

            IF v_tmp_rec.required_seats > 0 THEN
                IF GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) > v_tmp_rec.kapasitas_fisik THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'CAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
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
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.kapasitas_fisik,
                            'actual_count', GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats),
                            'missing_count', (GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.kapasitas_fisik),
                            'message_id', format('%s melebihi kapasitas fisik pada %s: %s kursi untuk %s kursi fisik.', v_tmp_rec.nama_ruang_fisik, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats), v_tmp_rec.kapasitas_fisik),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                ELSIF v_tmp_rec.has_manual_allocation AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'ALLOC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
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
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.required_seats,
                            'actual_count', v_tmp_rec.allocated_seats,
                            'missing_count', (v_tmp_rec.required_seats - v_tmp_rec.allocated_seats),
                            'message_id', format('Alokasi kursi manual %s pada %s kurang (%s/%s kursi dibutuhkan).', v_tmp_rec.nama_ruang_fisik, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.allocated_seats, v_tmp_rec.required_seats),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                END IF;

                IF v_tmp_rec.concurrent_window_seats > v_tmp_rec.kapasitas_fisik
                   AND v_tmp_rec.concurrent_window_seats > GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)
                THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'CONCAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
                            'issue_type', 'CONCURRENT_ROOM_OVERCAPACITY',
                            'severity', 'BLOCKER',
                            'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                            'exam_date', v_tmp_rec.exam_date::text,
                            'is_first_day', v_tmp_rec.is_first_day,
                            'sesi_id', v_tmp_rec.sesi_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.kapasitas_fisik,
                            'actual_count', v_tmp_rec.concurrent_window_seats,
                            'missing_count', (v_tmp_rec.concurrent_window_seats - v_tmp_rec.kapasitas_fisik),
                            'message_id', format('Okupansi serentak %s mencapai %s peserta (kapasitas fisik %s).', v_tmp_rec.nama_ruang_fisik, v_tmp_rec.concurrent_window_seats, v_tmp_rec.kapasitas_fisik),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                END IF;

                IF v_tmp_rec.effective_proctor_count < 1 THEN
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'PROC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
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
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', 1,
                            'actual_count', 0,
                            'missing_count', 1,
                            'message_id', format('%s belum memiliki pengawas pada %s, %s.', v_tmp_rec.nama_ruang_fisik, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                            'route', '/admin/penugasan-pengawas',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                ELSE
                    v_actual_proctor_slots := v_actual_proctor_slots + 1;
                    IF v_tmp_rec.is_first_day THEN
                        v_day1_act_proctors := v_day1_act_proctors + 1;
                    END IF;
                END IF;
            END IF;
        END LOOP;
    ELSE
        -- Fallback when no physical_rooms configured (synthetic or legacy periods)
        FOR v_tmp_rec IN
            SELECT
                (rs->>'sesi_id') AS sesi_id,
                (rs->>'exam_date')::date AS exam_date,
                COALESCE((rs->>'is_first_day')::boolean, FALSE) AS is_first_day,
                (rs->>'ruang_id') AS ruang_id,
                (rs->>'nama_ruang') AS nama_ruang,
                (rs->>'physical_capacity')::int AS cap,
                (rs->>'required_seats')::int AS req,
                (rs->>'allocated_seats')::int AS alloc,
                (rs->>'allocation_mode') AS mode,
                (rs->>'active_proctor_count')::int AS proc_cnt
            FROM jsonb_array_elements(v_room_session_slots) AS rs
        LOOP
            v_expected_proctor_slots := v_expected_proctor_slots + 1;
            IF v_tmp_rec.exam_date = v_first_day_date THEN v_day1_exp_proctors := v_day1_exp_proctors + 1; END IF;
            IF v_tmp_rec.req > v_tmp_rec.cap OR v_tmp_rec.alloc > v_tmp_rec.cap OR (v_tmp_rec.mode = 'MANUAL' AND v_tmp_rec.alloc < v_tmp_rec.req) THEN
                v_capacity_violations := v_capacity_violations + 1;
            END IF;
            IF v_tmp_rec.proc_cnt >= 1 THEN
                v_actual_proctor_slots := v_actual_proctor_slots + 1;
                IF v_tmp_rec.exam_date = v_first_day_date THEN v_day1_act_proctors := v_day1_act_proctors + 1; END IF;
            END IF;
        END LOOP;
    END IF;

    -- Peak concurrent distinct students across overlapping sessions on same day
    SELECT COALESCE(max(win_sum), 0)::int
    INTO v_peak_concurrent_req
    FROM (
        SELECT es1.sesi_id, count(DISTINCT ep2.id_siswa)::int AS win_sum
        FROM public.exam_sessions es1
        JOIN public.exam_sessions es2 ON es2.tanggal = es1.tanggal
          AND es2.archived_at IS NULL AND es2.period_id = v_period_id AND es2.status <> 'NONAKTIF'
          AND (es2.sesi_id = es1.sesi_id OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai))
        JOIN public.exam_participants ep2 ON ep2.sesi_id = es2.sesi_id
          AND ep2.archived_at IS NULL AND ep2.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep2.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        WHERE es1.archived_at IS NULL AND es1.period_id = v_period_id AND es1.status <> 'NONAKTIF'
        GROUP BY es1.sesi_id
    ) w;

    -- Genuine Proctor Overlapping Conflicts Across DIFFERENT Physical Rooms
    FOR v_tmp_rec IN
        SELECT
            psa1.id_pengawas,
            pc.nama AS proctor_name,
            es1.sesi_id,
            es1.kode_sesi,
            es1.nama_sesi,
            es1.tanggal AS exam_date,
            psa1.ruang_id AS ruang_1,
            psa2.ruang_id AS ruang_2
        FROM public.proctor_session_assignments psa1
        JOIN public.exam_sessions es1 ON es1.sesi_id = psa1.sesi_id AND es1.archived_at IS NULL
        JOIN public.proctor_session_assignments psa2 ON psa2.id_pengawas = psa1.id_pengawas
          AND psa2.archived_at IS NULL AND psa2.status = 'AKTIF' AND psa1.id < psa2.id
        JOIN public.exam_sessions es2 ON es2.sesi_id = psa2.sesi_id AND es2.archived_at IS NULL
        LEFT JOIN public.proctors pc ON pc.id_pengawas = psa1.id_pengawas
        WHERE es1.period_id = v_period_id AND es2.period_id = v_period_id
          AND psa1.archived_at IS NULL AND psa1.status = 'AKTIF'
          AND es1.tanggal = es2.tanggal
          AND (es1.sesi_id = es2.sesi_id OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai))
          AND NOT public.are_rooms_in_same_physical_room(psa1.ruang_id, psa2.ruang_id)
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
                'nama_sesi', v_tmp_rec.nama_sesi,
                'ruang_id', v_tmp_rec.ruang_1,
                'expected_count', 1,
                'actual_count', 2,
                'missing_count', 0,
                'message_id', format('Konflik jadwal pengawas %s pada %s di dua ruang fisik berbeda (%s & %s).', COALESCE(v_tmp_rec.proctor_name, v_tmp_rec.id_pengawas), v_tmp_rec.nama_sesi, v_tmp_rec.ruang_1, v_tmp_rec.ruang_2),
                'route', '/admin/penugasan-pengawas',
                'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Proctor readiness summary
    SELECT
        count(DISTINCT psa.id_pengawas)::int,
        count(DISTINCT psa.id_pengawas) FILTER (
            WHERE pc.status = 'AKTIF' AND pc.is_proctor = TRUE AND pc.credential_state <> 'LOCKED'
              AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
        )::int
    INTO v_req_proctors_count, v_ready_proctors_count
    FROM public.proctor_session_assignments psa
    JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
    LEFT JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
    LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
    WHERE es.period_id = v_period_id AND psa.archived_at IS NULL AND psa.status = 'AKTIF';

    -- Rombel Breakdown (with placement group & physical room metadata)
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
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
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
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count)) FILTER (WHERE eer.is_first_day OR eer.exam_date = v_first_day_date)::int AS day1_actual
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
        GROUP BY eer.grade, eer.rombel
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'grade', rb.grade,
            'rombel', rb.rombel,
            'expected_students', COALESCE((SELECT count(*)::int FROM public.students st WHERE st.kelas = rb.rombel AND st.status = 'AKTIF'), 0),
            'active_accounts', COALESCE((SELECT count(*)::int FROM public.students st JOIN public.user_roles ur ON ur.user_id = st.auth_user_id WHERE st.kelas = rb.rombel AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED' AND ur.active = TRUE AND ur.must_change_password = FALSE), 0),
            'placement_groups', COALESCE((
                SELECT jsonb_agg(DISTINCT ep.ruang_id ORDER BY ep.ruang_id)
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND st.kelas = rb.rombel
            ), '[]'::jsonb),
            'physical_rooms', COALESCE((
                SELECT jsonb_agg(DISTINCT pr.nama_ruang_fisik ORDER BY pr.nama_ruang_fisik)
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND st.kelas = rb.rombel
            ), '[]'::jsonb),
            'expected_participants', rb.expected_participants,
            'actual_participants', rb.actual_participants,
            'missing_participants', GREATEST(0, rb.expected_participants - rb.actual_participants),
            'first_day_expected', COALESCE(rb.day1_expected, 0),
            'first_day_actual', COALESCE(rb.day1_actual, 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
            ),
            'completion_pct', CASE
                WHEN rb.expected_participants <= 0 THEN 0
                WHEN rb.actual_participants < rb.expected_participants THEN LEAST(99, floor((rb.actual_participants::numeric / rb.expected_participants::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 99
                ELSE 100
            END,
            'status', CASE
                WHEN rb.expected_participants <= 0 THEN 'NOT_VERIFIED'
                WHEN rb.actual_participants >= rb.expected_participants AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END
        )
        ORDER BY CASE rb.grade WHEN 'X' THEN 1 WHEN 'XI' THEN 2 WHEN 'XII' THEN 3 ELSE 4 END, rb.rombel
    ), '[]'::jsonb)
    INTO v_by_rombel
    FROM rombel_base rb;

    -- Grade Breakdown
    FOR v_grade_val IN SELECT unnest(ARRAY['X', 'XI', 'XII'])
    LOOP
        SELECT COALESCE(sum((r->>'expected_participants')::int), 0), COALESCE(sum((r->>'actual_participants')::int), 0)
        INTO v_expected_num, v_actual_num
        FROM jsonb_array_elements(v_by_rombel) AS r
        WHERE r->>'grade' = v_grade_val;

        SELECT jsonb_build_object(
            'grade', v_grade_val,
            'expected_students', COALESCE((SELECT count(*)::int FROM public.students st WHERE split_part(st.kelas, '/', 1) = v_grade_val AND st.status = 'AKTIF'), 0),
            'expected_participants', v_expected_num,
            'actual_participants', v_actual_num,
            'missing_participants', GREATEST(0, v_expected_num - v_actual_num),
            'expected_packages', (SELECT count(*)::int FROM public.expected_package_requirements epr WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val),
            'actual_packages', (
                SELECT count(*)::int FROM public.expected_package_requirements epr JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
                WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val AND qp.archived_at IS NULL AND qp.status = 'AKTIF'
            ),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
            ),
            'completion_pct', CASE
                WHEN v_expected_num <= 0 THEN 0
                WHEN v_actual_num < v_expected_num THEN LEAST(99, floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 99
                ELSE 100
            END,
            'is_fully_ready', (
                v_expected_num > 0 AND v_actual_num >= v_expected_num AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                )
            ),
            'status', CASE
                WHEN v_expected_num <= 0 THEN 'NOT_VERIFIED'
                WHEN v_actual_num >= v_expected_num AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END,
            'rombels', (SELECT COALESCE(jsonb_agg(r), '[]'::jsonb) FROM jsonb_array_elements(v_by_rombel) AS r WHERE r->>'grade' = v_grade_val)
        )
        INTO v_grade_json;

        v_by_grade := v_by_grade || jsonb_build_array(v_grade_json);
    END LOOP;

    -- Session & Date Breakdowns
    WITH sess_agg AS (
        SELECT
            eer.sesi_id,
            min(eer.kode_sesi) AS kode_sesi,
            min(eer.exam_date) AS exam_date,
            bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
            sum(eer.expected_student_count)::int AS expected_participants,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count))::int AS actual_participants
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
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
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id),
            'is_fully_ready', (
                sa.expected_participants > 0 AND sa.actual_participants >= sa.expected_participants
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id)
            )
        )
        ORDER BY sa.exam_date, substring(COALESCE(es.jam_mulai::text, '00:00:00') FROM 1 FOR 5), sa.sesi_id
    ), '[]'::jsonb)
    INTO v_by_session
    FROM sess_agg sa
    LEFT JOIN public.exam_sessions es ON es.sesi_id = sa.sesi_id AND es.archived_at IS NULL;

    WITH date_agg AS (
        SELECT (s->>'exam_date')::date AS exam_date, count(*)::int AS sessions_count,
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
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text),
            'is_fully_ready', (
                da.expected_participants > 0 AND da.actual_participants >= da.expected_participants
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text)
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
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND upper(COALESCE(iss->>'subject', '')) = upper(sub.mapel)),
            'status', CASE WHEN sub.actual_packages >= sub.expected_packages THEN 'READY' ELSE 'INCOMPLETE' END
        )
        ORDER BY sub.mapel
    ), '[]'::jsonb)
    INTO v_by_subject
    FROM (
        SELECT upper(btrim(epr.mapel)) AS mapel, array_agg(DISTINCT epr.grade ORDER BY epr.grade) AS grades,
               count(*)::int AS expected_packages,
               count(*) FILTER (WHERE qp.paket_id IS NOT NULL AND qp.archived_at IS NULL AND qp.status = 'AKTIF')::int AS actual_packages
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF'
        GROUP BY upper(btrim(epr.mapel))
    ) sub;

    -- Physical Room Summary (12 physical rooms)
    IF v_use_physical_rooms THEN
        WITH phys_stats AS (
            SELECT
                ps->>'physical_room_id' AS physical_room_id,
                max((ps->>'required_seats')::int)::int AS peak_concurrent_seats,
                max((ps->>'allocated_seats')::int)::int AS peak_allocated_seats,
                sum((ps->>'required_seats')::int)::int AS cumulative_placements,
                count(*) FILTER (WHERE (ps->>'required_seats')::int > 0)::int AS active_sessions_used,
                count(*) FILTER (WHERE (ps->>'required_seats')::int = 0)::int AS unused_sessions_count,
                bool_or((ps->>'allocation_mode') = 'MANUAL') AS has_manual_allocation,
                count(*) FILTER (WHERE COALESCE((ps->>'is_overcapacity')::boolean, FALSE))::int AS overcapacity_slots
            FROM jsonb_array_elements(v_phys_session_slots) AS ps
            GROUP BY ps->>'physical_room_id'
        )
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'physical_room_id', pr.physical_room_id,
                'room_number', pr.room_number,
                'kode_ruang_fisik', pr.kode_ruang_fisik,
                'nama_ruang_fisik', pr.nama_ruang_fisik,
                'kapasitas_fisik', pr.kapasitas_fisik,
                'kapasitas_status', pr.kapasitas_status,
                'status', pr.status,
                'group_a_ruang_id', pr.group_a_ruang_id,
                'group_a_kode', COALESCE(ra.kode_ruang, pr.group_a_ruang_id),
                'group_a_nama', COALESCE(ra.nama_ruang, pr.group_a_ruang_id),
                'group_a_rombels', COALESCE((
                    SELECT jsonb_agg(DISTINCT st.kelas ORDER BY st.kelas)
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_a_ruang_id
                ), '[]'::jsonb),
                'group_a_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_a_ruang_id
                ), 0),
                'group_b_ruang_id', pr.group_b_ruang_id,
                'group_b_kode', COALESCE(rb.kode_ruang, pr.group_b_ruang_id),
                'group_b_nama', COALESCE(rb.nama_ruang, pr.group_b_ruang_id),
                'group_b_rombels', COALESCE((
                    SELECT jsonb_agg(DISTINCT st.kelas ORDER BY st.kelas)
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_b_ruang_id
                ), '[]'::jsonb),
                'group_b_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_b_ruang_id
                ), 0),
                'unique_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                ), 0),
                'grades', COALESCE((
                    SELECT jsonb_agg(DISTINCT split_part(st.kelas, '/', 1) ORDER BY split_part(st.kelas, '/', 1))
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                ), '[]'::jsonb),
                'peak_concurrent_seats', COALESCE(pst.peak_concurrent_seats, 0),
                'peak_allocated_seats', COALESCE(pst.peak_allocated_seats, 0),
                'min_remaining_physical_seats', GREATEST(0, pr.kapasitas_fisik - COALESCE(pst.peak_concurrent_seats, 0)),
                'cumulative_placements', COALESCE(pst.cumulative_placements, 0),
                'active_sessions_used', COALESCE(pst.active_sessions_used, 0),
                'unused_sessions_count', COALESCE(pst.unused_sessions_count, 0),
                'has_manual_allocation', COALESCE(pst.has_manual_allocation, FALSE),
                'overcapacity_slots', COALESCE(pst.overcapacity_slots, 0),
                'blocker_count', (
                    SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND iss->>'physical_room_id' = pr.physical_room_id
                )
            )
            ORDER BY pr.room_number, pr.physical_room_id
        ), '[]'::jsonb)
        INTO v_by_physical_room
        FROM public.physical_rooms pr
        LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
        LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
        LEFT JOIN phys_stats pst ON pst.physical_room_id = pr.physical_room_id
        WHERE pr.period_id = v_period_id AND pr.archived_at IS NULL;
    END IF;

    -- Placement group summary (24 groups, kept compatible with by_room)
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
            'physical_room_id', rm.physical_room_id,
            'nama_ruang_fisik', pr.nama_ruang_fisik,
            'group_slot', rm.group_slot,
            'primary_rombel', rm.primary_rombel,
            'primary_grade', rm.primary_grade,
            'kapasitas', rm.kapasitas,
            'physical_capacity', COALESCE(pr.kapasitas_fisik, rm.kapasitas),
            'status', CASE WHEN COALESCE(rst.active_sessions_used, 0) = 0 AND rm.status = 'AKTIF' THEN 'NOT_APPLICABLE' ELSE rm.status END,
            'unique_students', COALESCE((
                SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = rm.ruang_id
            ), 0),
            'peak_required_seats', COALESCE(rst.peak_required_seats, 0),
            'peak_allocated_seats', COALESCE(rst.peak_allocated_seats, 0),
            'peak_concurrent_seats', COALESCE(rst.peak_concurrent_seats, 0),
            'min_remaining_physical_seats', GREATEST(0, COALESCE(pr.kapasitas_fisik, rm.kapasitas) - COALESCE(rst.peak_concurrent_seats, 0)),
            'cumulative_placements', COALESCE(rst.cumulative_placements, 0),
            'active_sessions_used', COALESCE(rst.active_sessions_used, 0),
            'has_manual_allocation', COALESCE(rst.has_manual_allocation, FALSE),
            'overcapacity_slots', COALESCE(rst.overcapacity_slots, 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER'
                  AND (iss->>'ruang_id' = rm.ruang_id OR (rm.physical_room_id IS NOT NULL AND iss->>'physical_room_id' = rm.physical_room_id))
            )
        )
        ORDER BY substring(COALESCE(rm.kode_ruang, rm.ruang_id) from '[0-9]+')::int NULLS LAST, rm.ruang_id
    ), '[]'::jsonb)
    INTO v_by_room
    FROM public.rooms rm
    LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id AND pr.archived_at IS NULL
    LEFT JOIN room_stats rst ON rst.ruang_id = rm.ruang_id
    WHERE rm.archived_at IS NULL AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    v_by_placement_group := v_by_room;

    -- Overall & First-Day Percentages
    SELECT count(*)::int INTO v_blocker_count
    FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER';

    SELECT count(*)::int INTO v_day1_blockers
    FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND COALESCE((iss->>'is_first_day')::boolean, FALSE) = TRUE;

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
        'methodology', 'Evaluasi kesiapan memisahkan 12 ruang fisik, 24 kelompok penempatan, 12 rombel, penugasan pengawas ruang fisik, dan kapasitas operasional per sesi.',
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
            'expected_physical_room_slots', v_expected_proctor_slots,
            'actual_physical_room_slots', v_actual_proctor_slots,
            'unused_physical_room_slots', v_unused_phys_slots,
            'total_proctor_assignment_records', v_total_proctor_records,
            'expected_accounts', v_total_students_active,
            'actual_accounts', v_ready_students_auth,
            'expected_proctors', v_req_proctors_count,
            'ready_proctors', v_ready_proctors_count,
            'physical_rooms_count', v_physical_rooms_count,
            'placement_groups_count', v_placement_groups_count,
            'rombel_count', v_rombel_count,
            'unique_students_placed', v_unique_placed_students,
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
        'by_physical_room', v_by_physical_room,
        'by_placement_group', v_by_placement_group,
        'by_room', v_by_room,
        'room_session_slots', v_room_session_slots,
        'physical_room_session_slots', v_phys_session_slots,
        'issues', v_issues
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_exam_readiness(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_readiness(TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
