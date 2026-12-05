-- Migration SL5 (step 29 / 0009, forward-only append-only)
-- Preserves all 28 accepted migration steps (migrations/*.sql + 0001..0008) byte-for-byte.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS,
-- no auth.* functions created). Executed as mas_migrator (STANDALONE_POST_HARDENING).
--
-- SL5 scope (CF-05 / CF-06 / realtime):
--   1. Owner-approved FINAL media-management authorization (supersedes Admin-only and unrestricted-teacher policies):
--        * ADMIN  : may upload/manage/retire application-managed media for every subject in the OFFICIAL environment.
--        * GURU   : ONLY for subjects officially assigned in public.proctors.assigned_mapel (exact subject match,
--                   across all packages of that subject; package ownership alone and the '*' wildcard do NOT grant
--                   media mutations). Dual GURU/PENGAWAS accounts keep their subject-scoped GURU rights.
--        * PENGAWAS-only and SISWA: no media-management mutation rights.
--        * The subject is ALWAYS resolved server-side from public.question_packages (never from client input);
--          missing/ambiguous subject, archived (immutable) packages and simulation sessions are denied.
--   2. Local media read authorization RPC for /functions/exam-media-guard (environment-isolated, evaluated per request,
--      returns serving metadata only — never answer keys).
--   3. Race-safe upload preflight/registration (transaction advisory lock + in-transaction dedupe) and
--      NON-DESTRUCTIVE retirement (metadata snapshot kept in append-only exam_media_asset_retirements; bytes retained).
--   4. Admin-only reconciliation lookup for the CF-05 filesystem journal.
--   5. Realtime outbox commit-horizon ordering (tx_xid8), NOTIFY wake-up and gap-free cursor fetch RPC, preserving the
--      existing rpc_fetch_realtime_events contract unchanged.
--   6. LCR (Live Correction & Revision): atomic, audited, optimistic-concurrency question revisions during active exams,
--      answers preserved (never remapped), review flags, transactional targeted student notices + staff events,
--      truthful retrieval/acknowledgement tracking and a read-only reassessment preview (no result modification).

-- ============================================================================
-- 1. Subject-scoped media-management capability (single source of truth)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_manage_exam_content_for_package(p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_paket      TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
    v_teacher_id TEXT;
BEGIN
    IF v_uid IS NULL OR v_paket IS NULL OR v_paket !~ '^[A-Za-z0-9_-]+$' THEN
        RETURN FALSE;
    END IF;

    -- Authoritative subject association: the package must exist, be non-archived (archived rows are immutable)
    -- and carry a non-empty subject. Anything else is missing/ambiguous and fails closed.
    IF NOT EXISTS (
        SELECT 1
        FROM public.question_packages qp
        WHERE qp.paket_id = v_paket
          AND qp.archived_at IS NULL
          AND btrim(COALESCE(qp.mapel, '')) NOT IN ('', '*')
    ) THEN
        RETURN FALSE;
    END IF;

    IF public.is_admin() THEN
        RETURN TRUE;
    END IF;

    v_teacher_id := public.current_teacher_id();
    IF v_teacher_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.question_packages qp
        JOIN public.proctors pr ON pr.id_pengawas = v_teacher_id
        WHERE qp.paket_id = v_paket
          AND qp.archived_at IS NULL
          AND pr.auth_user_id = v_uid
          AND pr.status = 'AKTIF'
          AND pr.credential_state <> 'LOCKED'
          AND pr.is_teacher = TRUE
          AND EXISTS (
              SELECT 1
              FROM unnest(COALESCE(pr.assigned_mapel, '{}'::text[])) AS m(mapel)
              WHERE btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')
                AND upper(btrim(m.mapel)) = upper(btrim(qp.mapel))
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.can_manage_exam_content_for_package(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.can_manage_exam_content_for_package(TEXT) TO authenticated;

-- Realign the historical write predicate to the final subject-scoped policy (grants preserved by CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION public.can_write_exam_media_object(
    p_bucket TEXT,
    p_key TEXT,
    p_mime_type TEXT,
    p_size INT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_exam_media_storage_enabled()
       AND p_bucket = 'exam-media'
       AND public.can_manage_exam_content_for_package(pg_catalog.split_part(COALESCE(p_key, ''), '/', 2))
       AND p_mime_type IN ('image/png', 'image/jpeg', 'image/webp')
       AND COALESCE(p_size, 0) BETWEEN 1 AND 2097152
       AND COALESCE(p_key, '') ~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$';
$$;

-- RLS realignment on public.exam_media_assets: read visibility for teachers is preserved unchanged, while every
-- teacher write path (INSERT/UPDATE/DELETE) now requires the subject-scoped capability. Admin policy unchanged.
DROP POLICY IF EXISTS exam_media_assets_teacher_write_policy ON public.exam_media_assets;

DROP POLICY IF EXISTS exam_media_assets_teacher_read_policy ON public.exam_media_assets;
CREATE POLICY exam_media_assets_teacher_read_policy ON public.exam_media_assets
    FOR SELECT TO authenticated
    USING ((SELECT public.is_teacher_for_package(exam_media_assets.paket_id)));

DROP POLICY IF EXISTS exam_media_assets_subject_insert_policy ON public.exam_media_assets;
CREATE POLICY exam_media_assets_subject_insert_policy ON public.exam_media_assets
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.can_manage_exam_content_for_package(exam_media_assets.paket_id)));

DROP POLICY IF EXISTS exam_media_assets_subject_update_policy ON public.exam_media_assets;
CREATE POLICY exam_media_assets_subject_update_policy ON public.exam_media_assets
    FOR UPDATE TO authenticated
    USING ((SELECT public.can_manage_exam_content_for_package(exam_media_assets.paket_id)))
    WITH CHECK ((SELECT public.can_manage_exam_content_for_package(exam_media_assets.paket_id)));

DROP POLICY IF EXISTS exam_media_assets_subject_delete_policy ON public.exam_media_assets;
CREATE POLICY exam_media_assets_subject_delete_policy ON public.exam_media_assets
    FOR DELETE TO authenticated
    USING ((SELECT public.can_manage_exam_content_for_package(exam_media_assets.paket_id)));

-- ============================================================================
-- 2. Non-destructive retirement ledger (CF-06: metadata preserved, bytes retained on disk)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_media_asset_retirements (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_id           UUID NOT NULL,
    bucket             TEXT NOT NULL CHECK (bucket = 'exam-media'),
    object_key         TEXT NOT NULL
                       CHECK (object_key ~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$'),
    paket_id           TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    id_soal            TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    subject_mapel      TEXT NOT NULL CHECK (btrim(subject_mapel) <> ''),
    mime_type          TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
    size_bytes         INT NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
    sha256_hex         TEXT NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
    uploaded_by        UUID,
    asset_created_at   TIMESTAMPTZ NOT NULL,
    retired_by         UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    retired_by_role    TEXT NOT NULL CHECK (retired_by_role IN ('ADMIN', 'GURU')),
    reason             TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 300),
    bytes_disposition  TEXT NOT NULL DEFAULT 'RETAINED_ON_DISK' CHECK (bytes_disposition = 'RETAINED_ON_DISK'),
    retired_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sl5_media_retirements_object_key
    ON public.exam_media_asset_retirements (object_key);

DROP TRIGGER IF EXISTS trg_sl5_media_retirements_append_only ON public.exam_media_asset_retirements;
CREATE TRIGGER trg_sl5_media_retirements_append_only
    BEFORE UPDATE OR DELETE ON public.exam_media_asset_retirements
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.exam_media_asset_retirements ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.exam_media_asset_retirements
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 3. Per-request media read authorization for the local guard (zero positive cache)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_authorize_exam_media_object(p_object_key TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid   UUID := (SELECT auth.uid());
    v_auth  JSONB;
    v_asset public.exam_media_assets%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR public.current_app_role() IS NULL THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    v_auth := public.rpc_authorize_exam_media_read('exam-media', p_object_key);
    IF COALESCE((v_auth ->> 'allowed')::boolean, FALSE) IS NOT TRUE THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reason', CASE WHEN v_auth ->> 'reason' = 'STORAGE_DISABLED' THEN 'STORAGE_DISABLED' ELSE 'FORBIDDEN' END
        );
    END IF;

    SELECT * INTO v_asset
    FROM public.exam_media_assets ema
    WHERE ema.bucket = 'exam-media'
      AND ema.object_key = p_object_key;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'reason', 'OK',
        'object_key', v_asset.object_key,
        'mime_type', v_asset.mime_type,
        'size_bytes', v_asset.size_bytes,
        'sha256_hex', v_asset.sha256_hex
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_authorize_exam_media_object(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_authorize_exam_media_object(TEXT) TO authenticated;

-- ============================================================================
-- 4. Race-safe upload preflight + registration (same transaction, advisory xact lock, in-tx dedupe)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_media_upload_preflight(
    p_paket_id TEXT,
    p_id_soal TEXT,
    p_sha256_hex TEXT,
    p_mime_type TEXT,
    p_size_bytes INT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT := public.current_app_role();
    v_paket    TEXT := btrim(COALESCE(p_paket_id, ''));
    v_soal     TEXT := btrim(COALESCE(p_id_soal, ''));
    v_sha      TEXT := lower(btrim(COALESCE(p_sha256_hex, '')));
    v_mime     TEXT := lower(btrim(COALESCE(p_mime_type, '')));
    v_mapel    TEXT;
    v_existing public.exam_media_assets%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    IF v_paket !~ '^[A-Za-z0-9_-]{1,128}$'
       OR v_soal !~ '^[A-Za-z0-9_-]{1,128}$'
       OR v_sha !~ '^[0-9a-f]{64}$'
       OR v_mime NOT IN ('image/png', 'image/jpeg', 'image/webp')
       OR COALESCE(p_size_bytes, 0) NOT BETWEEN 1 AND 2097152
    THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED');
    END IF;

    SELECT btrim(qp.mapel) INTO v_mapel
    FROM public.question_packages qp
    WHERE qp.paket_id = v_paket
      AND qp.archived_at IS NULL;

    IF NOT FOUND OR COALESCE(v_mapel, '') IN ('', '*') THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_UNRESOLVED');
    END IF;

    IF NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    -- Serializes concurrent identical uploads (same package/question/content) until COMMIT/ROLLBACK.
    PERFORM pg_advisory_xact_lock(hashtextextended('mas-v4-sl5-media:' || v_paket || ':' || v_soal || ':' || v_sha, 0));

    SELECT * INTO v_existing
    FROM public.exam_media_assets ema
    WHERE ema.paket_id = v_paket
      AND ema.id_soal = v_soal
      AND ema.sha256_hex = v_sha
    ORDER BY ema.created_at ASC, ema.id ASC
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'ok', TRUE,
            'deduplicated', TRUE,
            'object_key', v_existing.object_key,
            'mime_type', v_existing.mime_type,
            'size_bytes', v_existing.size_bytes,
            'sha256_hex', v_existing.sha256_hex,
            'paket_id', v_paket,
            'id_soal', v_soal,
            'subject_mapel', v_mapel,
            'actor_role', v_role
        );
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'deduplicated', FALSE,
        'paket_id', v_paket,
        'id_soal', v_soal,
        'subject_mapel', v_mapel,
        'actor_role', v_role
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_media_upload_preflight(TEXT, TEXT, TEXT, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_media_upload_preflight(TEXT, TEXT, TEXT, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl5_register_exam_media_asset(
    p_object_key TEXT,
    p_paket_id TEXT,
    p_id_soal TEXT,
    p_mime_type TEXT,
    p_size_bytes INT,
    p_sha256_hex TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_key      TEXT := btrim(COALESCE(p_object_key, ''));
    v_paket    TEXT := btrim(COALESCE(p_paket_id, ''));
    v_soal     TEXT := btrim(COALESCE(p_id_soal, ''));
    v_sha      TEXT := lower(btrim(COALESCE(p_sha256_hex, '')));
    v_mime     TEXT := lower(btrim(COALESCE(p_mime_type, '')));
    v_ext      TEXT;
    v_mapel    TEXT;
    v_existing public.exam_media_assets%ROWTYPE;
    v_row      public.exam_media_assets%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR public.current_app_role() IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    IF v_key !~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$'
       OR pg_catalog.split_part(v_key, '/', 2) <> v_paket
       OR pg_catalog.split_part(v_key, '/', 3) <> v_soal
       OR v_sha !~ '^[0-9a-f]{64}$'
       OR COALESCE(p_size_bytes, 0) NOT BETWEEN 1 AND 2097152
    THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    v_ext := lower(substring(v_key FROM '\.([A-Za-z]+)$'));
    IF NOT (
        (v_mime = 'image/png' AND v_ext = 'png')
        OR (v_mime = 'image/jpeg' AND v_ext IN ('jpg', 'jpeg'))
        OR (v_mime = 'image/webp' AND v_ext = 'webp')
    ) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED');
    END IF;

    SELECT btrim(qp.mapel) INTO v_mapel
    FROM public.question_packages qp
    WHERE qp.paket_id = v_paket
      AND qp.archived_at IS NULL;

    IF NOT FOUND OR COALESCE(v_mapel, '') IN ('', '*') THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_UNRESOLVED');
    END IF;

    IF NOT public.can_manage_exam_content_for_package(v_paket) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    -- Re-entrant within the same transaction as the preflight; re-check dedupe defensively.
    PERFORM pg_advisory_xact_lock(hashtextextended('mas-v4-sl5-media:' || v_paket || ':' || v_soal || ':' || v_sha, 0));

    SELECT * INTO v_existing
    FROM public.exam_media_assets ema
    WHERE ema.paket_id = v_paket
      AND ema.id_soal = v_soal
      AND ema.sha256_hex = v_sha
    ORDER BY ema.created_at ASC, ema.id ASC
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'ok', TRUE,
            'inserted', FALSE,
            'deduplicated', TRUE,
            'object_key', v_existing.object_key,
            'mime_type', v_existing.mime_type,
            'size_bytes', v_existing.size_bytes,
            'sha256_hex', v_existing.sha256_hex,
            'subject_mapel', v_mapel
        );
    END IF;

    INSERT INTO public.exam_media_assets (
        bucket, object_key, paket_id, id_soal, mime_type, size_bytes, sha256_hex, uploaded_by
    )
    VALUES (
        'exam-media', v_key, v_paket, v_soal, v_mime, p_size_bytes, v_sha, v_uid
    )
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'inserted', TRUE,
        'deduplicated', FALSE,
        'asset_id', v_row.id,
        'object_key', v_row.object_key,
        'mime_type', v_row.mime_type,
        'size_bytes', v_row.size_bytes,
        'sha256_hex', v_row.sha256_hex,
        'subject_mapel', v_mapel
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_register_exam_media_asset(TEXT, TEXT, TEXT, TEXT, INT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_register_exam_media_asset(TEXT, TEXT, TEXT, TEXT, INT, TEXT) TO authenticated;

-- ============================================================================
-- 5. Non-destructive, subject-scoped, reference-safe retirement
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_retire_exam_media_asset(
    p_object_key TEXT,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_key    TEXT := btrim(COALESCE(p_object_key, ''));
    v_reason TEXT := left(COALESCE(NULLIF(btrim(COALESCE(p_reason, '')), ''), 'MEDIA_RETIRE_REQUEST'), 300);
    v_asset  public.exam_media_assets%ROWTYPE;
    v_mapel  TEXT;
    v_ret_id UUID;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    IF v_key !~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED');
    END IF;

    SELECT * INTO v_asset
    FROM public.exam_media_assets ema
    WHERE ema.bucket = 'exam-media'
      AND ema.object_key = v_key
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_NOT_FOUND');
    END IF;

    -- The authoritative subject comes from the registered asset row; the key segment must agree with it.
    IF pg_catalog.split_part(v_key, '/', 2) <> v_asset.paket_id THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_UNRESOLVED');
    END IF;

    SELECT btrim(qp.mapel) INTO v_mapel
    FROM public.question_packages qp
    WHERE qp.paket_id = v_asset.paket_id
      AND qp.archived_at IS NULL;

    IF NOT FOUND OR COALESCE(v_mapel, '') IN ('', '*') THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_UNRESOLVED');
    END IF;

    IF NOT public.can_manage_exam_content_for_package(v_asset.paket_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_SUBJECT_FORBIDDEN');
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.exam_attempts ea
        WHERE ea.paket_id = v_asset.paket_id
          AND ea.status = 'IN_PROGRESS'
    ) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'ACTIVE_EXAM_MEDIA_LOCKED');
    END IF;

    -- Shared-reference safety: ANY question of ANY package/subject that still references the key blocks retirement
    -- (structured media_keys and any embedded textual reference), without disclosing the referencing questions.
    IF EXISTS (
        SELECT 1
        FROM public.questions q
        WHERE (jsonb_typeof(q.media_keys) = 'array' AND q.media_keys ? v_key)
           OR strpos(q::text, v_key) > 0
    ) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_REFERENCED_BY_QUESTION');
    END IF;

    -- LCR: media still referenced by any preserved question revision (previous or new snapshot) is retained.
    IF EXISTS (
        SELECT 1
        FROM public.question_revisions qr
        WHERE strpos(qr.previous_snapshot::text, v_key) > 0
           OR strpos(qr.new_snapshot::text, v_key) > 0
    ) THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'MEDIA_REFERENCED_BY_REVISION_HISTORY');
    END IF;

    INSERT INTO public.exam_media_asset_retirements (
        asset_id, bucket, object_key, paket_id, id_soal, subject_mapel, mime_type, size_bytes, sha256_hex,
        uploaded_by, asset_created_at, retired_by, retired_by_role, reason
    )
    VALUES (
        v_asset.id, v_asset.bucket, v_asset.object_key, v_asset.paket_id, v_asset.id_soal, v_mapel,
        v_asset.mime_type, v_asset.size_bytes, v_asset.sha256_hex, v_asset.uploaded_by, v_asset.created_at,
        v_uid, CASE WHEN v_role = 'ADMIN' THEN 'ADMIN' ELSE 'GURU' END, v_reason
    )
    RETURNING id INTO v_ret_id;

    DELETE FROM public.exam_media_assets WHERE id = v_asset.id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'retired', TRUE,
        'retirement_id', v_ret_id,
        'object_key', v_asset.object_key,
        'paket_id', v_asset.paket_id,
        'subject_mapel', v_mapel,
        'sha256_hex', v_asset.sha256_hex,
        'size_bytes', v_asset.size_bytes,
        'bytes_disposition', 'RETAINED_ON_DISK'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_retire_exam_media_asset(TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_retire_exam_media_asset(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 6. Admin-only CF-05 reconciliation lookup (read-only)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl5_media_reconcile_lookup(p_object_keys TEXT[])
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_keys TEXT[] := COALESCE(p_object_keys, '{}'::text[]);
    v_out  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: rekonsiliasi media hanya untuk Admin aktif.' USING ERRCODE = '42501';
    END IF;

    IF cardinality(v_keys) > 200 THEN
        RAISE EXCEPTION 'Batch rekonsiliasi media maksimal 200 kunci.' USING ERRCODE = '22023';
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'object_key', k.key,
            'asset_present', ema.id IS NOT NULL,
            'asset_sha256_hex', ema.sha256_hex,
            'asset_size_bytes', ema.size_bytes,
            'retired_present', EXISTS (
                SELECT 1 FROM public.exam_media_asset_retirements r WHERE r.object_key = k.key
            )
        )
        ORDER BY k.ord
    ), '[]'::jsonb)
    INTO v_out
    FROM unnest(v_keys) WITH ORDINALITY AS k(key, ord)
    LEFT JOIN public.exam_media_assets ema
      ON ema.bucket = 'exam-media'
     AND ema.object_key = k.key;

    RETURN jsonb_build_object('items', v_out, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_media_reconcile_lookup(TEXT[])
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_media_reconcile_lookup(TEXT[]) TO authenticated;

-- ============================================================================
-- 7. Realtime: commit-horizon ordering, NOTIFY wake-up and gap-free cursor fetch
-- ============================================================================
-- Every outbox row records its inserting top-level transaction. Rows are only delivered once every older
-- transaction has finished (tx_xid8 < snapshot xmin), and ordered by (tx_xid8, id), so a cursor can never skip a
-- row that commits later with a lower BIGSERIAL id. Existing inserts use explicit column lists and need no change.
ALTER TABLE public.realtime_event_outbox
    ADD COLUMN IF NOT EXISTS tx_xid8 xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE INDEX IF NOT EXISTS idx_sl5_realtime_outbox_channel_xid_id
    ON public.realtime_event_outbox (channel_name, tx_xid8, id);

CREATE OR REPLACE FUNCTION public._sl5_notify_realtime_outbox()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    -- Wake-up hint only (channel name, no payload); delivered by PostgreSQL strictly after COMMIT.
    PERFORM pg_notify('mas_v4_realtime_outbox', left(NEW.channel_name, 1000));
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_notify_realtime_outbox()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl5_realtime_outbox_notify ON public.realtime_event_outbox;
CREATE TRIGGER trg_sl5_realtime_outbox_notify
    AFTER INSERT ON public.realtime_event_outbox
    FOR EACH ROW EXECUTE FUNCTION public._sl5_notify_realtime_outbox();

CREATE OR REPLACE FUNCTION public.rpc_sl5_fetch_realtime_events(
    p_channel_name TEXT,
    p_after_xid8 TEXT DEFAULT NULL,
    p_after_id BIGINT DEFAULT 0,
    p_limit INT DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_lim       INT := LEAST(200, GREATEST(1, COALESCE(p_limit, 100)));
    v_after_xid xid8 := '0'::xid8;
    v_after_id  BIGINT := GREATEST(0, COALESCE(p_after_id, 0));
    v_horizon   xid8 := pg_snapshot_xmin(pg_current_snapshot());
    v_xmax      xid8 := pg_snapshot_xmax(pg_current_snapshot());
    v_min_id    BIGINT;
    v_events    JSONB := '[]'::jsonb;
    v_count     INT := 0;
    v_has_more  BOOLEAN := FALSE;
    v_last_xid  xid8;
    v_last_id   BIGINT;
    v_rec       RECORD;
    v_held      BOOLEAN := FALSE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR NOT public.can_subscribe_realtime_channel(p_channel_name) THEN
        RAISE EXCEPTION 'Akses langganan kanal realtime ditolak' USING ERRCODE = '42501';
    END IF;

    -- 'HEAD' = start after the newest deliverable event (fresh subscriber that already holds an authoritative snapshot).
    IF upper(btrim(COALESCE(p_after_xid8, ''))) = 'HEAD' THEN
        SELECT e.tx_xid8, e.id INTO v_last_xid, v_last_id
        FROM public.realtime_event_outbox e
        WHERE e.channel_name = p_channel_name
          AND e.tx_xid8 < v_horizon
        ORDER BY e.tx_xid8 DESC, e.id DESC
        LIMIT 1;
        -- Committed rows still held back by an older in-flight transaction (delivered once it finishes).
        SELECT EXISTS (
            SELECT 1 FROM public.realtime_event_outbox e
            WHERE e.channel_name = p_channel_name
              AND e.tx_xid8 >= v_horizon
              AND e.tx_xid8 < v_xmax
        ) INTO v_held;
        RETURN jsonb_build_object(
            'channel', p_channel_name,
            'events', '[]'::jsonb,
            'count', 0,
            'has_more', FALSE,
            'next_cursor', COALESCE(v_last_xid, '0'::xid8)::text || ':' || COALESCE(v_last_id, 0)::text,
            'resync_required', FALSE,
            'pending_behind_horizon', v_held,
            'server_now', now()
        );
    END IF;

    IF p_after_xid8 IS NOT NULL AND btrim(p_after_xid8) <> '' THEN
        IF btrim(p_after_xid8) !~ '^[0-9]{1,19}$' THEN
            RAISE EXCEPTION 'Kursor realtime tidak valid.' USING ERRCODE = '22023';
        END IF;
        v_after_xid := btrim(p_after_xid8)::xid8;
    END IF;

    -- A live cursor always points below xmax (it came from a delivered row). A cursor at/after xmax was issued by a
    -- different cluster history (e.g. logical restore): never trust it, reset to HEAD and require a snapshot reload.
    IF v_after_xid >= v_xmax THEN
        SELECT e.tx_xid8, e.id INTO v_last_xid, v_last_id
        FROM public.realtime_event_outbox e
        WHERE e.channel_name = p_channel_name
          AND e.tx_xid8 < v_horizon
        ORDER BY e.tx_xid8 DESC, e.id DESC
        LIMIT 1;
        RETURN jsonb_build_object(
            'channel', p_channel_name,
            'events', '[]'::jsonb,
            'count', 0,
            'has_more', FALSE,
            'next_cursor', COALESCE(v_last_xid, '0'::xid8)::text || ':' || COALESCE(v_last_id, 0)::text,
            'resync_required', TRUE,
            'cursor_reset', TRUE,
            'pending_behind_horizon', FALSE,
            'server_now', now()
        );
    END IF;

    v_last_xid := v_after_xid;
    v_last_id := v_after_id;

    FOR v_rec IN
        SELECT e.id, e.tx_xid8, e.channel_name, e.event_name, e.payload, e.created_at
        FROM public.realtime_event_outbox e
        WHERE e.channel_name = p_channel_name
          AND e.tx_xid8 < v_horizon
          AND (e.tx_xid8, e.id) > (v_after_xid, v_after_id)
        ORDER BY e.tx_xid8 ASC, e.id ASC
        LIMIT v_lim + 1
    LOOP
        IF v_count >= v_lim THEN
            v_has_more := TRUE;
            EXIT;
        END IF;
        v_count := v_count + 1;
        v_last_xid := v_rec.tx_xid8;
        v_last_id := v_rec.id;
        v_events := v_events || jsonb_build_array(jsonb_build_object(
            'id', v_rec.id,
            'cursor', v_rec.tx_xid8::text || ':' || v_rec.id::text,
            'channel_name', v_rec.channel_name,
            'event_name', v_rec.event_name,
            'payload', v_rec.payload,
            'created_at', v_rec.created_at
        ));
    END LOOP;

    SELECT min(o.id) INTO v_min_id FROM public.realtime_event_outbox o;

    -- Visible (= committed) rows of this channel at/after the horizon are held back only until every older
    -- transaction finishes; the hub re-polls shortly instead of waiting for the periodic fallback fetch.
    IF NOT v_has_more THEN
        SELECT EXISTS (
            SELECT 1 FROM public.realtime_event_outbox e
            WHERE e.channel_name = p_channel_name
              AND e.tx_xid8 >= v_horizon
              AND e.tx_xid8 < v_xmax
              AND (e.tx_xid8, e.id) > (v_last_xid, v_last_id)
        ) INTO v_held;
    END IF;

    RETURN jsonb_build_object(
        'channel', p_channel_name,
        'events', v_events,
        'count', v_count,
        'has_more', v_has_more,
        'pending_behind_horizon', v_held,
        'next_cursor', v_last_xid::text || ':' || v_last_id::text,
        -- Conservative pruning signal: rows older than the oldest retained id may have been removed, so the client
        -- must re-read its authoritative snapshot instead of trusting the delta stream (never silent loss).
        'resync_required', (v_after_id > 0 AND (v_min_id IS NULL OR v_min_id > v_after_id + 1)),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_fetch_realtime_events(TEXT, TEXT, BIGINT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_fetch_realtime_events(TEXT, TEXT, BIGINT, INT) TO authenticated;

-- ============================================================================
-- 8. LCR — Live Correction & Revision (owner-approved requirement)
-- ============================================================================
-- Atomic, auditable question corrections while an examination is active. Scope: ADMIN all subjects, GURU only for
-- officially assigned subjects (can_manage_exam_content_for_package). Student answers are NEVER rewritten or remapped:
-- option identity is the canonical option column (A..E); removed/meaning-changed options and answer-key changes on
-- finalized attempts are FLAGGED for review (originals preserved). Exam results are never modified here; any
-- reassessment of finalized attempts requires an explicit owner-approved scoring policy (status recorded).
-- Student notifications are written to the transactional realtime outbox in the SAME transaction as the revision, so
-- they become visible only after COMMIT and never for rolled-back revisions.

CREATE TABLE IF NOT EXISTS public.question_revisions (
    id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id                   UUID NOT NULL REFERENCES public.questions(id) ON DELETE RESTRICT,
    paket_id                      TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    id_soal                       TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    subject_mapel                 TEXT NOT NULL CHECK (btrim(subject_mapel) <> ''),
    revision_no                   INT NOT NULL CHECK (revision_no >= 1),
    previous_content_sha256       TEXT NOT NULL CHECK (previous_content_sha256 ~ '^[0-9a-f]{64}$'),
    new_content_sha256            TEXT NOT NULL CHECK (new_content_sha256 ~ '^[0-9a-f]{64}$'),
    change_kind                   TEXT NOT NULL CHECK (change_kind IN ('VISIBLE_CONTENT', 'ANSWER_KEY_ONLY', 'VISIBLE_AND_ANSWER_KEY')),
    visible_parts_changed         TEXT[] NOT NULL DEFAULT '{}'::text[],
    option_changes                JSONB NOT NULL DEFAULT '{}'::jsonb,
    answer_key_changed            BOOLEAN NOT NULL,
    previous_snapshot             JSONB NOT NULL,
    new_snapshot                  JSONB NOT NULL,
    reason                        TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 500),
    actor_user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role                    TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'GURU')),
    exam_active_at_commit         BOOLEAN NOT NULL,
    affected_in_progress_attempts INT NOT NULL CHECK (affected_in_progress_attempts >= 0),
    affected_finalized_attempts   INT NOT NULL CHECK (affected_finalized_attempts >= 0),
    reassessment_status           TEXT NOT NULL CHECK (reassessment_status IN ('NOT_REQUIRED', 'OWNER_POLICY_DECISION_REQUIRED')),
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (question_id, revision_no)
);

CREATE INDEX IF NOT EXISTS idx_sl5_question_revisions_paket_soal
    ON public.question_revisions (paket_id, id_soal, revision_no DESC);

DROP TRIGGER IF EXISTS trg_sl5_question_revisions_append_only ON public.question_revisions;
CREATE TRIGGER trg_sl5_question_revisions_append_only
    BEFORE UPDATE OR DELETE ON public.question_revisions
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.question_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_revisions FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.question_revision_notices (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    revision_id        UUID NOT NULL REFERENCES public.question_revisions(id) ON DELETE RESTRICT,
    attempt_id         UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    id_soal            TEXT NOT NULL,
    display_number     INT NOT NULL CHECK (display_number >= 1),
    changed_parts      TEXT[] NOT NULL DEFAULT '{}'::text[],
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    first_retrieved_at TIMESTAMPTZ,
    acknowledged_at    TIMESTAMPTZ,
    UNIQUE (revision_id, attempt_id)
);

CREATE INDEX IF NOT EXISTS idx_sl5_revision_notices_attempt
    ON public.question_revision_notices (attempt_id, created_at);

ALTER TABLE public.question_revision_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_revision_notices FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.question_revision_answer_reviews (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    revision_id               UUID NOT NULL REFERENCES public.question_revisions(id) ON DELETE RESTRICT,
    attempt_id                UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    id_soal                   TEXT NOT NULL,
    preserved_legacy_answer   TEXT NOT NULL,
    preserved_answer_revision INT NOT NULL,
    attempt_status_at_commit  TEXT NOT NULL,
    review_reason             TEXT NOT NULL CHECK (review_reason IN (
                                  'OPTION_REMOVED_OR_MEANING_CHANGED',
                                  'ANSWER_KEY_CHANGED_AFTER_FINALIZATION'
                              )),
    review_status             TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (review_status IN ('PENDING_REVIEW')),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (revision_id, attempt_id, id_soal)
);

ALTER TABLE public.question_revision_answer_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_revision_answer_reviews FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Canonical revisable content (used for the optimistic-concurrency token; staff-only).
CREATE OR REPLACE FUNCTION public._sl5_question_content_json(p_q public.questions)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'jenis_soal', p_q.jenis_soal,
        'pertanyaan_html', p_q.pertanyaan_html,
        'opsi_a', p_q.opsi_a,
        'opsi_b', p_q.opsi_b,
        'opsi_c', p_q.opsi_c,
        'opsi_d', p_q.opsi_d,
        'opsi_e', p_q.opsi_e,
        'kunci_jawaban', p_q.kunci_jawaban,
        'media_keys', p_q.media_keys,
        'poin', p_q.poin,
        'status', p_q.status
    );
$$;

CREATE OR REPLACE FUNCTION public._sl5_question_content_sha256(p_q public.questions)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT encode(pg_catalog.sha256(convert_to(public._sl5_question_content_json(p_q)::text, 'UTF8')), 'hex');
$$;

REVOKE ALL ON FUNCTION public._sl5_question_content_json(public.questions) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION public._sl5_question_content_sha256(public.questions) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Does a preserved answer select any option whose meaning changed / was removed? (canonical letters; BS => any)
CREATE OR REPLACE FUNCTION public._sl5_lcr_answer_hits_letters(p_jenis TEXT, p_legacy_answer TEXT, p_letters TEXT[])
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN cardinality(COALESCE(p_letters, '{}'::text[])) = 0 THEN FALSE
        WHEN btrim(COALESCE(p_legacy_answer, '')) IN ('', '-') THEN FALSE
        WHEN upper(btrim(p_jenis)) = 'BS' THEN TRUE
        ELSE EXISTS (
            SELECT 1
            FROM unnest(string_to_array(upper(p_legacy_answer), ',')) AS t(tok)
            WHERE btrim(t.tok) = ANY (p_letters)
        )
    END;
$$;

REVOKE ALL ON FUNCTION public._sl5_lcr_answer_hits_letters(TEXT, TEXT, TEXT[]) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Per-student displayed question number (same ordering as rpc_get_attempt_questions).
CREATE OR REPLACE FUNCTION public._sl5_lcr_display_number(p_attempt_seed TEXT, p_paket_id TEXT, p_id_soal TEXT)
RETURNS INT
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT x.rn::int
    FROM (
        SELECT q.id_soal,
               row_number() OVER (ORDER BY md5(p_attempt_seed || ':' || q.id_soal) ASC, q.id_soal ASC) AS rn
        FROM public.questions q
        WHERE q.paket_id = p_paket_id
          AND q.status = 'AKTIF'
          AND q.archived_at IS NULL
    ) x
    WHERE x.id_soal = p_id_soal;
$$;

REVOKE ALL ON FUNCTION public._sl5_lcr_display_number(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Pure diff/validation of a proposed revision (no side effects). Returns ok/error_code plus the merged content.
CREATE OR REPLACE FUNCTION public._sl5_lcr_compute_revision(
    p_q public.questions,
    p_new JSONB,
    p_option_semantics JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_new         JSONB := COALESCE(p_new, '{}'::jsonb);
    v_sem         JSONB := CASE WHEN jsonb_typeof(p_option_semantics) = 'object' THEN p_option_semantics ELSE '{}'::jsonb END;
    v_key         TEXT;
    v_html        TEXT;
    v_opts_old    TEXT[];
    v_opts_new    TEXT[];
    v_letters     TEXT[] := ARRAY['A', 'B', 'C', 'D', 'E'];
    v_idx         INT;
    v_old_o       TEXT;
    v_new_o       TEXT;
    v_decl        TEXT;
    v_opt_changes JSONB := '{}'::jsonb;
    v_affected    TEXT[] := '{}'::text[];
    v_parts       TEXT[] := '{}'::text[];
    v_kunci_new   TEXT;
    v_kunci_norm  TEXT;
    v_key_changed BOOLEAN;
    v_media       JSONB;
    v_mk          TEXT;
    v_tok         TEXT;
    v_tok_count   INT := 0;
    v_found       TEXT;
    v_all_text    TEXT;
    v_change_kind TEXT;
BEGIN
    IF jsonb_typeof(v_new) <> 'object' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID');
    END IF;

    FOR v_key IN SELECT jsonb_object_keys(v_new) LOOP
        IF v_key NOT IN ('pertanyaan_html', 'opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e', 'kunci_jawaban', 'media_keys') THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_FIELD_NOT_REVISABLE', 'field', left(v_key, 64));
        END IF;
        IF v_key <> 'media_keys' AND jsonb_typeof(v_new -> v_key) <> 'string' THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID', 'field', v_key);
        END IF;
    END LOOP;

    v_html := COALESCE(v_new ->> 'pertanyaan_html', p_q.pertanyaan_html);
    IF btrim(v_html) = '' OR length(v_html) > 200000 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID', 'field', 'pertanyaan_html');
    END IF;

    v_opts_old := ARRAY[p_q.opsi_a, p_q.opsi_b, p_q.opsi_c, p_q.opsi_d, p_q.opsi_e];
    v_opts_new := ARRAY[
        COALESCE(v_new ->> 'opsi_a', p_q.opsi_a),
        COALESCE(v_new ->> 'opsi_b', p_q.opsi_b),
        COALESCE(v_new ->> 'opsi_c', p_q.opsi_c),
        COALESCE(v_new ->> 'opsi_d', p_q.opsi_d),
        COALESCE(v_new ->> 'opsi_e', p_q.opsi_e)
    ];

    FOR v_idx IN 1..5 LOOP
        v_old_o := btrim(COALESCE(v_opts_old[v_idx], ''));
        v_new_o := btrim(COALESCE(v_opts_new[v_idx], ''));
        IF length(COALESCE(v_opts_new[v_idx], '')) > 50000 THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'INPUT_INVALID', 'field', 'opsi_' || lower(v_letters[v_idx]));
        END IF;
        IF v_opts_old[v_idx] IS NOT DISTINCT FROM v_opts_new[v_idx] OR (v_old_o = '' AND v_new_o = '') THEN
            v_opt_changes := v_opt_changes || jsonb_build_object(v_letters[v_idx], 'UNCHANGED');
        ELSIF v_old_o = '' THEN
            v_opt_changes := v_opt_changes || jsonb_build_object(v_letters[v_idx], 'ADDED');
        ELSIF v_new_o = '' THEN
            v_opt_changes := v_opt_changes || jsonb_build_object(v_letters[v_idx], 'REMOVED');
            v_affected := v_affected || v_letters[v_idx];
        ELSE
            -- Text changed on an existing option: the author MUST declare whether the meaning is preserved
            -- (no silent assumption, no silent remapping of earlier answers).
            v_decl := upper(btrim(COALESCE(v_sem ->> v_letters[v_idx], '')));
            IF v_decl NOT IN ('TEXT_CORRECTED_SAME_MEANING', 'MEANING_CHANGED') THEN
                RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_OPTION_SEMANTICS_REQUIRED', 'option', v_letters[v_idx]);
            END IF;
            v_opt_changes := v_opt_changes || jsonb_build_object(v_letters[v_idx], v_decl);
            IF v_decl = 'MEANING_CHANGED' THEN
                v_affected := v_affected || v_letters[v_idx];
            END IF;
        END IF;
    END LOOP;

    -- Answer key validation against the unchanged question structure.
    v_kunci_new := COALESCE(v_new ->> 'kunci_jawaban', p_q.kunci_jawaban);
    v_kunci_norm := public.normalize_answer_key(p_q.jenis_soal, v_kunci_new);
    IF btrim(COALESCE(v_kunci_norm, '')) = '' OR btrim(v_kunci_new) = '' THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_ANSWER_KEY_INVALID');
    END IF;
    IF p_q.jenis_soal IN ('PG', 'PGK') THEN
        FOREACH v_tok IN ARRAY string_to_array(v_kunci_norm, ',') LOOP
            v_tok_count := v_tok_count + 1;
            v_idx := array_position(v_letters, v_tok);
            IF v_idx IS NULL OR btrim(COALESCE(v_opts_new[v_idx], '')) = '' THEN
                RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_ANSWER_KEY_INVALID');
            END IF;
        END LOOP;
        IF p_q.jenis_soal = 'PG' AND v_tok_count <> 1 THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_ANSWER_KEY_INVALID');
        END IF;
    ELSE
        FOREACH v_tok IN ARRAY string_to_array(v_kunci_norm, ',') LOOP
            v_tok_count := v_tok_count + 1;
            IF v_tok NOT IN ('B', 'S') THEN
                RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_ANSWER_KEY_INVALID');
            END IF;
        END LOOP;
        IF v_tok_count < 1 OR v_tok_count > 5 THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_ANSWER_KEY_INVALID');
        END IF;
    END IF;
    v_key_changed := public.normalize_answer_key(p_q.jenis_soal, p_q.kunci_jawaban) IS DISTINCT FROM v_kunci_norm;

    -- Media references: every key must be a registered asset of THIS package, and every key embedded in the
    -- visible text must be declared in media_keys (no dangling or cross-package references).
    v_media := CASE WHEN v_new ? 'media_keys' THEN v_new -> 'media_keys' ELSE p_q.media_keys END;
    IF jsonb_typeof(v_media) <> 'array' OR jsonb_array_length(v_media) > 20 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_MEDIA_REFERENCE_INVALID');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_media) AS e(v) WHERE jsonb_typeof(e.v) <> 'string') THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_MEDIA_REFERENCE_INVALID');
    END IF;
    FOR v_mk IN SELECT jsonb_array_elements_text(v_media) LOOP
        IF v_mk !~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$'
           OR pg_catalog.split_part(v_mk, '/', 2) <> p_q.paket_id
           OR NOT EXISTS (SELECT 1 FROM public.exam_media_assets ema WHERE ema.object_key = v_mk AND ema.paket_id = p_q.paket_id)
        THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_MEDIA_REFERENCE_INVALID');
        END IF;
    END LOOP;
    v_all_text := v_html || ' ' || array_to_string(v_opts_new, ' ');
    FOR v_found IN
        SELECT m[1]
        FROM regexp_matches(v_all_text, '(packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp))', 'g') AS m
    LOOP
        IF NOT (v_media ? v_found) THEN
            RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_MEDIA_REFERENCE_INVALID');
        END IF;
    END LOOP;

    IF v_html IS DISTINCT FROM p_q.pertanyaan_html THEN
        v_parts := v_parts || 'TEKS_SOAL'::text;
    END IF;
    IF v_opts_new IS DISTINCT FROM v_opts_old THEN
        v_parts := v_parts || 'PILIHAN_JAWABAN'::text;
    END IF;
    IF v_media IS DISTINCT FROM p_q.media_keys THEN
        v_parts := v_parts || 'GAMBAR'::text;
    END IF;

    v_change_kind := CASE
        WHEN cardinality(v_parts) > 0 AND v_key_changed THEN 'VISIBLE_AND_ANSWER_KEY'
        WHEN cardinality(v_parts) > 0 THEN 'VISIBLE_CONTENT'
        WHEN v_key_changed OR v_kunci_new IS DISTINCT FROM p_q.kunci_jawaban THEN 'ANSWER_KEY_ONLY'
        ELSE 'NO_CHANGE'
    END;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'change_kind', v_change_kind,
        'visible_parts_changed', to_jsonb(v_parts),
        'option_changes', v_opt_changes,
        'review_letters', to_jsonb(v_affected),
        'answer_key_changed', v_key_changed,
        'new', jsonb_build_object(
            'pertanyaan_html', v_html,
            'opsi_a', v_opts_new[1],
            'opsi_b', v_opts_new[2],
            'opsi_c', v_opts_new[3],
            'opsi_d', v_opts_new[4],
            'opsi_e', v_opts_new[5],
            'kunci_jawaban', v_kunci_new,
            'media_keys', v_media
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl5_lcr_compute_revision(public.questions, JSONB, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_get_question_state(p_paket_id TEXT, p_id_soal TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_q      public.questions%ROWTYPE;
    v_mapel  TEXT;
    v_rev    INT;
    v_inprog INT;
    v_final  INT;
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

    SELECT btrim(qp.mapel) INTO v_mapel FROM public.question_packages qp WHERE qp.paket_id = v_q.paket_id;
    SELECT COALESCE(max(qr.revision_no), 0) INTO v_rev FROM public.question_revisions qr WHERE qr.question_id = v_q.id;
    SELECT count(*) FILTER (WHERE ea.status = 'IN_PROGRESS'),
           count(*) FILTER (WHERE ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT'))
      INTO v_inprog, v_final
    FROM public.exam_attempts ea WHERE ea.paket_id = v_q.paket_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'paket_id', v_q.paket_id,
        'id_soal', v_q.id_soal,
        'subject_mapel', v_mapel,
        'jenis_soal', v_q.jenis_soal,
        'content', public._sl5_question_content_json(v_q),
        'content_sha256', public._sl5_question_content_sha256(v_q),
        'revision_no', v_rev,
        'exam_active', v_inprog > 0,
        'in_progress_attempts', v_inprog,
        'finalized_attempts', v_final,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_get_question_state(TEXT, TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_get_question_state(TEXT, TEXT) TO authenticated;

-- Read-only impact preview (ACX "before publishing" screen). Cancelling has no side effects by construction.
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
        'estimated_student_notices', CASE WHEN v_visible THEN v_inprog ELSE 0 END,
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
    VALUES (pg_current_xact_id(), v_q.id, (v_calc ->> 'change_kind') = 'ANSWER_KEY_ONLY')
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

    IF EXISTS (
        SELECT 1 FROM public.exam_answers a JOIN public.exam_attempts ea ON ea.id = a.attempt_id
        WHERE ea.paket_id = v_q.paket_id AND a.id_soal = v_q.id_soal
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') AND btrim(a.legacy_answer) NOT IN ('', '-')
          AND (v_key_changed OR public._sl5_lcr_answer_hits_letters(v_q.jenis_soal, a.legacy_answer, v_letters))
    ) THEN
        v_reassess := 'OWNER_POLICY_DECISION_REQUIRED';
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

    -- Targeted, durable student notices for VISIBLE changes only (answer-key-only changes are never disclosed).
    IF v_visible THEN
        FOR v_att IN
            SELECT ea.id, ea.sesi_id, ea.ruang_id, ea.question_seed
            FROM public.exam_attempts ea
            WHERE ea.paket_id = v_q.paket_id AND ea.status = 'IN_PROGRESS'
            ORDER BY ea.id
        LOOP
            v_display := public._sl5_lcr_display_number(v_att.question_seed, v_q.paket_id, v_q.id_soal);
            CONTINUE WHEN v_display IS NULL;
            v_notice_id := NULL;
            INSERT INTO public.question_revision_notices (revision_id, attempt_id, id_soal, display_number, changed_parts)
            VALUES (v_rev_id, v_att.id, v_q.id_soal, v_display, v_parts)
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
                    'revision_no', v_rev_no,
                    'id_soal', v_q.id_soal,
                    'display_number', v_display,
                    'changed_parts', to_jsonb(v_parts),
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
                'change_kind', v_calc ->> 'change_kind',
                'affected_in_room', v_room.n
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

-- Student: own notices (records truthful "retrieved by client" — never treated as acknowledgement).
CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_my_revision_notices(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sid   TEXT := public.current_student_id();
    v_owner TEXT;
    v_out   JSONB;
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

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'notice_id', n.id,
        'revision_no', qr.revision_no,
        'id_soal', n.id_soal,
        'display_number', n.display_number,
        'changed_parts', to_jsonb(n.changed_parts),
        'created_at', n.created_at,
        'acknowledged', n.acknowledged_at IS NOT NULL,
        'acknowledged_at', n.acknowledged_at
    ) ORDER BY n.created_at, n.id), '[]'::jsonb)
    INTO v_out
    FROM public.question_revision_notices n
    JOIN public.question_revisions qr ON qr.id = n.revision_id
    WHERE n.attempt_id = p_attempt_id;

    RETURN jsonb_build_object('attempt_id', p_attempt_id, 'notices', v_out, 'answers_preserved', TRUE, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_my_revision_notices(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_my_revision_notices(UUID) TO authenticated;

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
    v_replay := v_n.acknowledged_at IS NOT NULL;
    UPDATE public.question_revision_notices
    SET acknowledged_at = COALESCE(acknowledged_at, now()),
        first_retrieved_at = COALESCE(first_retrieved_at, now())
    WHERE id = v_n.id
    RETURNING * INTO v_n;
    RETURN jsonb_build_object('acknowledged', TRUE, 'notice_id', v_n.id, 'acknowledged_at', v_n.acknowledged_at, 'idempotent_replay', v_replay);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(UUID) TO authenticated;

-- Staff: truthful delivery visibility (retrieved-by-client vs acknowledged-by-student are distinct facts).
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
               'pending_acknowledgement', count(*) FILTER (WHERE x.acknowledged_at IS NULL)
           ),
           COALESCE(jsonb_agg(jsonb_build_object(
               'attempt_id', x.attempt_id,
               'id_siswa', x.id_siswa,
               'display_number', x.display_number,
               'first_retrieved_at', x.first_retrieved_at,
               'acknowledged_at', x.acknowledged_at
           ) ORDER BY x.id_siswa), '[]'::jsonb)
      INTO v_tot, v_rows
    FROM (
        SELECT n.attempt_id, n.display_number, n.first_retrieved_at, n.acknowledged_at, ea.id_siswa
        FROM public.question_revision_notices n
        JOIN public.exam_attempts ea ON ea.id = n.attempt_id
        WHERE n.revision_id = v_rev.id
          AND (v_full OR public.is_proctor_for_attempt(n.attempt_id))
        ORDER BY ea.id_siswa
        LIMIT 2000
    ) x;

    -- Proctors (no subject capability) never learn about revisions outside their rooms, including answer-key-only
    -- corrections (which create no student notices).
    IF NOT v_full AND COALESCE((v_tot ->> 'notices')::int, 0) = 0 THEN
        RETURN jsonb_build_object('ok', FALSE, 'error_code', 'LCR_SUBJECT_FORBIDDEN');
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'revision_id', v_rev.id,
        'paket_id', v_rev.paket_id,
        'id_soal', v_rev.id_soal,
        'revision_no', v_rev.revision_no,
        'change_kind', v_rev.change_kind,
        'created_at', v_rev.created_at,
        'scope', CASE WHEN v_full THEN 'SUBJECT_OR_ADMIN' ELSE 'PROCTOR_ASSIGNED_ROOMS' END,
        'totals', v_tot,
        'rows', v_rows,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_revision_delivery_status(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_revision_delivery_status(UUID) TO authenticated;

-- Read-only reassessment preview: NEVER modifies results; finalized-attempt rescoring awaits an owner-approved policy.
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
        'policy_note', 'Exact-match counts only; no partial-credit rule applied. Results are NOT modified; rescoring of finalized attempts requires an explicit owner-approved policy.',
        'results_modified', FALSE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_reassessment_preview(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_reassessment_preview(UUID) TO authenticated;

-- Active-exam question lock + LCR write capability.
-- The historical Bank Soal lock (trg_guard_questions) keeps rejecting EVERY client-JWT INSERT/UPDATE/DELETE on a
-- package that has IN_PROGRESS attempts (generic REST edits, imports, deletions: unchanged contract, 42501).
-- LCR is the single, tracked exception: rpc_sl5_lcr_commit_question_revision grants itself a transaction-scoped
-- capability row for exactly one question (table not accessible to any client role), performs the in-place content
-- update, and removes the capability before returning. A rolled-back transaction leaves no capability behind.
CREATE TABLE IF NOT EXISTS public.sl5_lcr_write_grants (
    tx_xid8     xid8 NOT NULL,
    question_id UUID NOT NULL,
    preserve_updated_at BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tx_xid8, question_id)
);

ALTER TABLE public.sl5_lcr_write_grants ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.sl5_lcr_write_grants
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Byte-faithful re-statement of the historical guard (phase5b2a) with ONLY the LCR capability exception added.
CREATE OR REPLACE FUNCTION public.trg_fn_guard_questions()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis      TEXT;
    v_norm_key   TEXT;
    v_key_count  INT;
    v_stmt_count INT;
    v_opt_count  INT;
    v_pkg_status TEXT;
    v_remaining  INT;
    v_letter     TEXT;
    v_opt_text   TEXT;
BEGIN
    IF public.is_client_jwt_caller() THEN
        IF ((TG_OP IN ('UPDATE', 'DELETE') AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.paket_id = OLD.paket_id
                  AND ea.status = 'IN_PROGRESS'
            ))
           OR (TG_OP IN ('INSERT', 'UPDATE') AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.paket_id = NEW.paket_id
                  AND ea.status = 'IN_PROGRESS'
            )))
           -- SL5 LCR: the ONLY exception is an in-place content revision of this very question performed by
           -- rpc_sl5_lcr_commit_question_revision inside the current transaction (unforgeable write capability).
           AND NOT (
               TG_OP = 'UPDATE'
               AND NEW.id = OLD.id
               AND NEW.paket_id IS NOT DISTINCT FROM OLD.paket_id
               AND NEW.status IS NOT DISTINCT FROM OLD.status
               AND EXISTS (
                   SELECT 1
                   FROM public.sl5_lcr_write_grants g
                   WHERE g.tx_xid8 = pg_current_xact_id_if_assigned()
                     AND g.question_id = OLD.id
               )
           )
        THEN
            RAISE EXCEPTION 'Bank Soal paket "%" terkunci selama ada peserta berstatus IN_PROGRESS.', COALESCE(OLD.paket_id, NEW.paket_id)
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.status = 'AKTIF' AND NEW.status <> 'AKTIF') THEN
        IF public.is_client_jwt_caller() THEN
            SELECT qp.status INTO v_pkg_status
            FROM public.question_packages qp
            WHERE qp.paket_id = OLD.paket_id;

            IF v_pkg_status = 'AKTIF' THEN
                SELECT count(*)::int INTO v_remaining
                FROM public.questions q
                WHERE q.paket_id = OLD.paket_id
                  AND q.status = 'AKTIF'
                  AND q.id <> OLD.id;

                IF v_remaining < 1 THEN
                    RAISE EXCEPTION 'Paket "%" berstatus AKTIF harus mempertahankan minimal 1 soal aktif. Ubah status paket ke DRAFT terlebih dahulu.', OLD.paket_id
                        USING ERRCODE = '22023';
                END IF;
            END IF;
        END IF;

        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
    END IF;

    v_jenis := upper(btrim(COALESCE(NEW.jenis_soal, '')));
    NEW.jenis_soal := v_jenis;
    v_norm_key := public.normalize_answer_key(v_jenis, NEW.kunci_jawaban);

    v_opt_count := (CASE WHEN btrim(COALESCE(NEW.opsi_a, '')) <> '' THEN 1 ELSE 0 END)
                 + (CASE WHEN btrim(COALESCE(NEW.opsi_b, '')) <> '' THEN 1 ELSE 0 END)
                 + (CASE WHEN btrim(COALESCE(NEW.opsi_c, '')) <> '' THEN 1 ELSE 0 END)
                 + (CASE WHEN btrim(COALESCE(NEW.opsi_d, '')) <> '' THEN 1 ELSE 0 END)
                 + (CASE WHEN btrim(COALESCE(NEW.opsi_e, '')) <> '' THEN 1 ELSE 0 END);

    IF v_jenis = 'PG' THEN
        IF v_norm_key NOT IN ('A', 'B', 'C', 'D', 'E') THEN
            RAISE EXCEPTION 'Kunci jawaban PG ("%") harus satu huruf A sampai E.', NEW.kunci_jawaban
                USING ERRCODE = '22023';
        END IF;
        IF v_opt_count < 2 THEN
            RAISE EXCEPTION 'Soal PG (%) wajib memiliki minimal 2 pilihan jawaban terisi.', NEW.id_soal
                USING ERRCODE = '22023';
        END IF;
        v_opt_text := CASE v_norm_key
            WHEN 'A' THEN NEW.opsi_a
            WHEN 'B' THEN NEW.opsi_b
            WHEN 'C' THEN NEW.opsi_c
            WHEN 'D' THEN NEW.opsi_d
            WHEN 'E' THEN NEW.opsi_e
            ELSE ''
        END;
        IF btrim(COALESCE(v_opt_text, '')) = '' THEN
            RAISE EXCEPTION 'Kunci jawaban PG "%" menunjuk ke pilihan % yang masih kosong.', v_norm_key, v_norm_key
                USING ERRCODE = '22023';
        END IF;
    ELSIF v_jenis = 'PGK' THEN
        IF v_norm_key = '' OR v_norm_key !~ '^[A-E](,[A-E])*$' THEN
            RAISE EXCEPTION 'Kunci jawaban PGK ("%") harus daftar huruf A-E dipisahkan koma.', NEW.kunci_jawaban
                USING ERRCODE = '22023';
        END IF;
        IF v_opt_count < 2 THEN
            RAISE EXCEPTION 'Soal PGK (%) wajib memiliki minimal 2 pilihan jawaban terisi.', NEW.id_soal
                USING ERRCODE = '22023';
        END IF;
        FOREACH v_letter IN ARRAY string_to_array(v_norm_key, ',')
        LOOP
            v_opt_text := CASE v_letter
                WHEN 'A' THEN NEW.opsi_a
                WHEN 'B' THEN NEW.opsi_b
                WHEN 'C' THEN NEW.opsi_c
                WHEN 'D' THEN NEW.opsi_d
                WHEN 'E' THEN NEW.opsi_e
                ELSE ''
            END;
            IF btrim(COALESCE(v_opt_text, '')) = '' THEN
                RAISE EXCEPTION 'Kunci PGK "%" menunjuk ke pilihan % yang masih kosong.', v_norm_key, v_letter
                    USING ERRCODE = '22023';
            END IF;
        END LOOP;
    ELSIF v_jenis = 'BS' THEN
        IF v_norm_key = '' OR v_norm_key !~ '^[BS](,[BS])*$' THEN
            RAISE EXCEPTION 'Kunci jawaban BS ("%") harus kombinasi B/S dipisahkan koma.', NEW.kunci_jawaban
                USING ERRCODE = '22023';
        END IF;
        v_key_count := array_length(string_to_array(v_norm_key, ','), 1);
        v_stmt_count := v_opt_count;
        IF v_stmt_count < 1 THEN
            RAISE EXCEPTION 'Soal Benar/Salah (%) wajib memiliki minimal 1 pernyataan.', NEW.id_soal
                USING ERRCODE = '22023';
        END IF;
        IF v_key_count <> v_stmt_count THEN
            RAISE EXCEPTION 'Jumlah kunci BS (%) harus sama dengan jumlah pernyataan tidak kosong (%).', v_key_count, v_stmt_count
                USING ERRCODE = '22023';
        END IF;
    END IF;

    NEW.kunci_jawaban := v_norm_key;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_questions() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Answer-key-only LCR corrections must not be observable by students through question metadata: the student RPC
-- returns questions.updated_at, which trg_questions_updated_at would otherwise bump. BEFORE ROW triggers fire in name
-- order, so this trigger runs after trg_questions_updated_at and restores the previous value ONLY when the
-- transaction-scoped LCR capability for this question says so (not reachable by any client role).
CREATE OR REPLACE FUNCTION public.trg_fn_sl5_lcr_preserve_key_only_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.sl5_lcr_write_grants g
        WHERE g.tx_xid8 = pg_current_xact_id_if_assigned()
          AND g.question_id = OLD.id
          AND g.preserve_updated_at
    ) THEN
        NEW.updated_at := OLD.updated_at;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_sl5_lcr_preserve_key_only_updated_at() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl5_lcr_preserve_key_only_updated_at ON public.questions;
CREATE TRIGGER trg_sl5_lcr_preserve_key_only_updated_at
    BEFORE UPDATE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_sl5_lcr_preserve_key_only_updated_at();
