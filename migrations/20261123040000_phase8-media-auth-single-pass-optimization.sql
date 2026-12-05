-- MAS V4 — Migration 8: Single-Pass Private Media Authorization Optimization
-- Non-destructive optimization (CREATE OR REPLACE FUNCTION only; zero schema drops).
-- Eliminates 4-6 redundant lookups across `user_roles` and `storage.foldername`
-- inside `public.can_read_exam_media_object(p_bucket, p_key)` during concurrent
-- image-heavy examination delivery via `exam-media-guard`.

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

    -- Fail closed: reject unregistered objects even if present directly in bucket storage
    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN FALSE;
    END IF;

    -- Single authoritative role lookup against active account state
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

    IF v_role = 'PENGAWAS' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.practice_proctor_assignments ppa
                      WHERE ppa.id_pengawas = pr.id_pengawas
                        AND ppa.paket_id = v_paket_id
                        AND ppa.status = 'AKTIF'
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.exam_participants ep
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND psa.ruang_id = ep.ruang_id
                      WHERE ep.paket_id = v_paket_id
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea
              ON ea.id_siswa = st.id_siswa
            LEFT JOIN public.violation_states vs
              ON vs.attempt_id = ea.id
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

-- 2. Single-pass `can_subscribe_realtime_channel`: eliminates 5-6 redundant `user_roles` & role helper calls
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
    IF p_channel_name IS NULL OR btrim(p_channel_name) = '' OR v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    v_prefix := pg_catalog.split_part(p_channel_name, ':', 1);
    IF v_prefix NOT IN ('exam_session', 'attempt_control') THEN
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

    IF v_prefix = 'exam_session' THEN
        v_sesi_id := NULLIF(btrim(pg_catalog.split_part(p_channel_name, ':', 2)), '');
        v_ruang_id := NULLIF(btrim(pg_catalog.split_part(p_channel_name, ':', 3)), '');
        IF v_sesi_id IS NULL OR v_ruang_id IS NULL OR pg_catalog.split_part(p_channel_name, ':', 4) <> '' THEN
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
                WHERE pr.auth_user_id = v_uid
                  AND pr.status = 'AKTIF'
                  AND pr.credential_state <> 'LOCKED'
                  AND psa.sesi_id = v_sesi_id
                  AND psa.ruang_id = v_ruang_id
                  AND psa.status = 'AKTIF'
            );
        END IF;

        RETURN FALSE;
    END IF;

    -- v_prefix = 'attempt_control'
    IF pg_catalog.split_part(p_channel_name, ':', 3) <> '' THEN
        RETURN FALSE;
    END IF;

    v_attempt_id := public.safe_try_uuid(pg_catalog.split_part(p_channel_name, ':', 2));
    IF v_attempt_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN TRUE;
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea
              ON ea.id_siswa = st.id_siswa
            WHERE st.auth_user_id = v_uid
              AND st.status = 'AKTIF'
              AND st.credential_state <> 'LOCKED'
              AND ea.id = v_attempt_id
        );
    END IF;

    IF v_role = 'PENGAWAS' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.exam_attempts ea
              ON ea.id = v_attempt_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND (
                  (
                      ea.mode = 'OFFICIAL'
                      AND EXISTS (
                          SELECT 1
                          FROM public.proctor_session_assignments psa
                          WHERE psa.id_pengawas = pr.id_pengawas
                            AND psa.sesi_id = ea.sesi_id
                            AND psa.ruang_id = ea.ruang_id
                            AND psa.status = 'AKTIF'
                      )
                  )
                  OR (
                      ea.mode = 'PRACTICE'
                      AND EXISTS (
                          SELECT 1
                          FROM public.practice_package_assignments pkg
                          JOIN public.students st
                            ON st.id_siswa = pkg.id_siswa
                          JOIN public.practice_proctor_assignments ppa
                            ON ppa.paket_id = pkg.paket_id
                          WHERE pkg.id_siswa = ea.id_siswa
                            AND pkg.paket_id = ea.paket_id
                            AND pkg.status = 'AKTIF'
                            AND ppa.id_pengawas = pr.id_pengawas
                            AND ppa.status = 'AKTIF'
                            AND (
                                upper(btrim(ppa.kelas)) = 'SEMUA'
                                OR btrim(ppa.kelas) = btrim(st.kelas)
                            )
                      )
                  )
              )
        );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_subscribe_realtime_channel(TEXT) TO authenticated;

-- Rollback:
-- Restore the prior definitions of `public.can_read_exam_media_object(TEXT, TEXT)`
-- and `public.can_subscribe_realtime_channel(TEXT)` from
-- `migrations/20261119130500_phase1b-auth-storage-realtime.sql`.
