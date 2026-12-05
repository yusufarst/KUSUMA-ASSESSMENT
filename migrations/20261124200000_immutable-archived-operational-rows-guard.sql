-- Migration 11: Server-Side Immutability & Referential Integrity Guard for Archived Operational Records
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE/INDEX).
--
-- Enforces at database RLS + trigger level:
-- 1. All 8 operational tables split Admin write RLS into explicit INSERT/UPDATE/DELETE policies
--    requiring `archived_at IS NULL` in both USING and WITH CHECK so client JWT callers cannot
--    mutate, reactivate, set `archived_at`, or delete archived operational records via REST.
--    All legitimate archival & restore transitions happen solely through SECURITY DEFINER RPCs
--    (`rpc_admin_archive_operational_exam_data`, `rpc_admin_restore_archived_exam_item`).
-- 2. Teacher (`GURU`) RLS policies on `question_packages` explicitly require `archived_at IS NULL`
--    across SELECT, UPDATE, and DELETE so permissive policy OR-ing never exposes archived rows.
-- 3. `BEFORE DELETE` trigger on all 8 operational tables unconditionally prevents deleting any
--    archived operational row (`OLD.archived_at IS NOT NULL`), preserving audit history forever.
-- 4. `BEFORE INSERT OR UPDATE` referential-archival triggers prevent creating or modifying active
--    child assignments (`questions`, `exam_participants`, `proctor_session_assignments`,
--    `practice_package_assignments`, `practice_proctor_assignments`) referencing archived parents.

-- ============================================================================
-- 1. Unconditional Archived-Row Delete Lock Trigger (All 8 Operational Tables)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_block_delete_archived_operational_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF OLD.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'Data arsip pada % tidak boleh dihapus; seluruh arsip dijaga permanen.', TG_TABLE_NAME
            USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_block_delete_archived_operational_row() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_block_delete_archived_question_packages ON public.question_packages;
CREATE TRIGGER trg_block_delete_archived_question_packages
    BEFORE DELETE ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_questions ON public.questions;
CREATE TRIGGER trg_block_delete_archived_questions
    BEFORE DELETE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_rooms ON public.rooms;
CREATE TRIGGER trg_block_delete_archived_rooms
    BEFORE DELETE ON public.rooms
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_exam_sessions ON public.exam_sessions;
CREATE TRIGGER trg_block_delete_archived_exam_sessions
    BEFORE DELETE ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_exam_participants ON public.exam_participants;
CREATE TRIGGER trg_block_delete_archived_exam_participants
    BEFORE DELETE ON public.exam_participants
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_proctor_session_assignments ON public.proctor_session_assignments;
CREATE TRIGGER trg_block_delete_archived_proctor_session_assignments
    BEFORE DELETE ON public.proctor_session_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_practice_package_assignments ON public.practice_package_assignments;
CREATE TRIGGER trg_block_delete_archived_practice_package_assignments
    BEFORE DELETE ON public.practice_package_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

DROP TRIGGER IF EXISTS trg_block_delete_archived_practice_proctor_assignments ON public.practice_proctor_assignments;
CREATE TRIGGER trg_block_delete_archived_practice_proctor_assignments
    BEFORE DELETE ON public.practice_proctor_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_block_delete_archived_operational_row();

-- ============================================================================
-- 2. Referential Archived-Parent Integrity Trigger (Child Operational Tables)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_guard_archived_parent_links()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NEW.archived_at IS NOT NULL THEN
        RETURN NEW;
    END IF;

    -- Allow RPC transition from archived -> unarchived (validated inside rpc_admin_restore_archived_exam_item)
    IF TG_OP = 'UPDATE' AND OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
        RETURN NEW;
    END IF;

    IF TG_TABLE_NAME IN ('questions', 'practice_package_assignments', 'practice_proctor_assignments') THEN
        IF EXISTS (
            SELECT 1
            FROM public.question_packages qp
            WHERE qp.paket_id = NEW.paket_id
              AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Paket soal "%" sedang berada di arsip sehingga tidak dapat ditautkan atau diubah.', NEW.paket_id
                USING ERRCODE = '42501';
        END IF;
    ELSIF TG_TABLE_NAME = 'exam_participants' THEN
        IF EXISTS (
            SELECT 1 FROM public.exam_sessions es
            WHERE es.sesi_id = NEW.sesi_id AND es.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Sesi ujian "%" sudah diarsipkan sehingga peserta tidak dapat ditempatkan.', NEW.sesi_id
                USING ERRCODE = '42501';
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.rooms r
            WHERE r.ruang_id = NEW.ruang_id AND r.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Ruang ujian "%" sudah diarsipkan sehingga peserta tidak dapat ditempatkan.', NEW.ruang_id
                USING ERRCODE = '42501';
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.question_packages qp
            WHERE qp.paket_id = NEW.paket_id AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Paket soal "%" sudah diarsipkan sehingga tidak dapat digunakan untuk penempatan.', NEW.paket_id
                USING ERRCODE = '42501';
        END IF;
    ELSIF TG_TABLE_NAME = 'proctor_session_assignments' THEN
        IF EXISTS (
            SELECT 1 FROM public.exam_sessions es
            WHERE es.sesi_id = NEW.sesi_id AND es.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Sesi ujian "%" sudah diarsipkan sehingga penugasan pengawas ditolak.', NEW.sesi_id
                USING ERRCODE = '42501';
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.rooms r
            WHERE r.ruang_id = NEW.ruang_id AND r.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Ruang ujian "%" sudah diarsipkan sehingga penugasan pengawas ditolak.', NEW.ruang_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_archived_parent_links() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_archived_parent_questions ON public.questions;
CREATE TRIGGER trg_guard_archived_parent_questions
    BEFORE INSERT OR UPDATE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_archived_parent_links();

DROP TRIGGER IF EXISTS trg_guard_archived_parent_exam_participants ON public.exam_participants;
CREATE TRIGGER trg_guard_archived_parent_exam_participants
    BEFORE INSERT OR UPDATE ON public.exam_participants
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_archived_parent_links();

DROP TRIGGER IF EXISTS trg_guard_archived_parent_proctor_assignments ON public.proctor_session_assignments;
CREATE TRIGGER trg_guard_archived_parent_proctor_assignments
    BEFORE INSERT OR UPDATE ON public.proctor_session_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_archived_parent_links();

DROP TRIGGER IF EXISTS trg_guard_archived_parent_practice_packages ON public.practice_package_assignments;
CREATE TRIGGER trg_guard_archived_parent_practice_packages
    BEFORE INSERT OR UPDATE ON public.practice_package_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_archived_parent_links();

DROP TRIGGER IF EXISTS trg_guard_archived_parent_practice_proctors ON public.practice_proctor_assignments;
CREATE TRIGGER trg_guard_archived_parent_practice_proctors
    BEFORE INSERT OR UPDATE ON public.practice_proctor_assignments
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_archived_parent_links();

-- ============================================================================
-- 3. Restrict Admin Write RLS Policies to Unarchived Rows Only (All 8 Tables)
-- ============================================================================
DROP POLICY IF EXISTS rooms_admin_write_policy ON public.rooms;
DROP POLICY IF EXISTS rooms_admin_insert_policy ON public.rooms;
DROP POLICY IF EXISTS rooms_admin_update_policy ON public.rooms;
DROP POLICY IF EXISTS rooms_admin_delete_policy ON public.rooms;
CREATE POLICY rooms_admin_insert_policy ON public.rooms
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY rooms_admin_update_policy ON public.rooms
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY rooms_admin_delete_policy ON public.rooms
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS question_packages_admin_write_policy ON public.question_packages;
DROP POLICY IF EXISTS question_packages_admin_insert_policy ON public.question_packages;
DROP POLICY IF EXISTS question_packages_admin_update_policy ON public.question_packages;
DROP POLICY IF EXISTS question_packages_admin_delete_policy ON public.question_packages;
CREATE POLICY question_packages_admin_insert_policy ON public.question_packages
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY question_packages_admin_update_policy ON public.question_packages
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY question_packages_admin_delete_policy ON public.question_packages
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS questions_admin_write_policy ON public.questions;
DROP POLICY IF EXISTS questions_admin_insert_policy ON public.questions;
DROP POLICY IF EXISTS questions_admin_update_policy ON public.questions;
DROP POLICY IF EXISTS questions_admin_delete_policy ON public.questions;
CREATE POLICY questions_admin_insert_policy ON public.questions
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY questions_admin_update_policy ON public.questions
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY questions_admin_delete_policy ON public.questions
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS exam_sessions_admin_write_policy ON public.exam_sessions;
DROP POLICY IF EXISTS exam_sessions_admin_insert_policy ON public.exam_sessions;
DROP POLICY IF EXISTS exam_sessions_admin_update_policy ON public.exam_sessions;
DROP POLICY IF EXISTS exam_sessions_admin_delete_policy ON public.exam_sessions;
CREATE POLICY exam_sessions_admin_insert_policy ON public.exam_sessions
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY exam_sessions_admin_update_policy ON public.exam_sessions
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY exam_sessions_admin_delete_policy ON public.exam_sessions
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS exam_participants_admin_write_policy ON public.exam_participants;
DROP POLICY IF EXISTS exam_participants_admin_insert_policy ON public.exam_participants;
DROP POLICY IF EXISTS exam_participants_admin_update_policy ON public.exam_participants;
DROP POLICY IF EXISTS exam_participants_admin_delete_policy ON public.exam_participants;
CREATE POLICY exam_participants_admin_insert_policy ON public.exam_participants
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY exam_participants_admin_update_policy ON public.exam_participants
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY exam_participants_admin_delete_policy ON public.exam_participants
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS proctor_session_assignments_admin_write_policy ON public.proctor_session_assignments;
DROP POLICY IF EXISTS proctor_session_assignments_admin_insert_policy ON public.proctor_session_assignments;
DROP POLICY IF EXISTS proctor_session_assignments_admin_update_policy ON public.proctor_session_assignments;
DROP POLICY IF EXISTS proctor_session_assignments_admin_delete_policy ON public.proctor_session_assignments;
CREATE POLICY proctor_session_assignments_admin_insert_policy ON public.proctor_session_assignments
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY proctor_session_assignments_admin_update_policy ON public.proctor_session_assignments
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY proctor_session_assignments_admin_delete_policy ON public.proctor_session_assignments
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS practice_package_assignments_admin_write_policy ON public.practice_package_assignments;
DROP POLICY IF EXISTS practice_package_assignments_admin_insert_policy ON public.practice_package_assignments;
DROP POLICY IF EXISTS practice_package_assignments_admin_update_policy ON public.practice_package_assignments;
DROP POLICY IF EXISTS practice_package_assignments_admin_delete_policy ON public.practice_package_assignments;
CREATE POLICY practice_package_assignments_admin_insert_policy ON public.practice_package_assignments
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY practice_package_assignments_admin_update_policy ON public.practice_package_assignments
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY practice_package_assignments_admin_delete_policy ON public.practice_package_assignments
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

DROP POLICY IF EXISTS practice_proctor_assignments_admin_write_policy ON public.practice_proctor_assignments;
DROP POLICY IF EXISTS practice_proctor_assignments_admin_insert_policy ON public.practice_proctor_assignments;
DROP POLICY IF EXISTS practice_proctor_assignments_admin_update_policy ON public.practice_proctor_assignments;
DROP POLICY IF EXISTS practice_proctor_assignments_admin_delete_policy ON public.practice_proctor_assignments;
CREATE POLICY practice_proctor_assignments_admin_insert_policy ON public.practice_proctor_assignments
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY practice_proctor_assignments_admin_update_policy ON public.practice_proctor_assignments
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL)
    WITH CHECK ((SELECT public.is_admin()) AND archived_at IS NULL AND archived_previous_status IS NULL);
CREATE POLICY practice_proctor_assignments_admin_delete_policy ON public.practice_proctor_assignments
    FOR DELETE TO authenticated
    USING ((SELECT public.is_admin()) AND archived_at IS NULL);

-- ============================================================================
-- 4. Tighten Teacher RLS Policies on question_packages to Exclude Archived Rows
-- ============================================================================
DROP POLICY IF EXISTS question_packages_teacher_select_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(question_packages.paket_id))
    );

DROP POLICY IF EXISTS question_packages_teacher_insert_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_insert_policy ON public.question_packages
    FOR INSERT TO authenticated
    WITH CHECK (
        archived_at IS NULL
        AND archived_previous_status IS NULL
        AND (SELECT public.is_teacher())
        AND (owner_staff_id IS NULL OR owner_staff_id = (SELECT public.current_teacher_id()))
        AND (SELECT public.is_teacher_for_mapel(mapel))
    );

DROP POLICY IF EXISTS question_packages_teacher_update_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_update_policy ON public.question_packages
    FOR UPDATE TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(question_packages.paket_id))
    )
    WITH CHECK (
        question_packages.archived_at IS NULL
        AND archived_previous_status IS NULL
        AND (SELECT public.is_teacher_for_mapel(mapel))
    );

DROP POLICY IF EXISTS question_packages_teacher_delete_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_delete_policy ON public.question_packages
    FOR DELETE TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(question_packages.paket_id))
    );

-- ============================================================================
-- 5. Parent-Check Hardening inside rpc_admin_restore_archived_exam_item
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_restore_archived_exam_item(
    p_entity TEXT,
    p_entity_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_entity    TEXT := lower(btrim(COALESCE(p_entity, '')));
    v_id        TEXT := btrim(COALESCE(p_entity_id, ''));
    v_now       TIMESTAMPTZ := now();
    v_restored  INT := 0;
    v_q_rest    INT := 0;
BEGIN
    IF public.is_client_jwt_caller() AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat memulihkan arsip.'
            USING ERRCODE = '42501';
    END IF;

    IF v_id = '' THEN
        RAISE EXCEPTION 'ID entitas pemulihan wajib diisi.' USING ERRCODE = '22023';
    END IF;

    IF v_entity = 'package' THEN
        -- Restore questions first so trg_fn_guard_question_packages validates >=1 active question cleanly
        UPDATE public.questions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_q_rest = ROW_COUNT;

        UPDATE public.question_packages
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'room' THEN
        UPDATE public.rooms
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE ruang_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'session' THEN
        UPDATE public.exam_sessions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE sesi_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'participant' THEN
        IF EXISTS (
            SELECT 1
            FROM public.exam_participants ep
            LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
            LEFT JOIN public.rooms r ON r.ruang_id = ep.ruang_id
            LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
            WHERE ep.peserta_id = v_id
              AND ep.archived_at IS NOT NULL
              AND (es.archived_at IS NOT NULL OR r.archived_at IS NOT NULL OR qp.archived_at IS NOT NULL)
        ) THEN
            RAISE EXCEPTION 'Pulihkan sesi, ruang, dan paket soal induk terlebih dahulu sebelum memulihkan peserta "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.exam_participants
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE peserta_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'proctor_session_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.proctor_session_assignments psa
            LEFT JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
            LEFT JOIN public.rooms r ON r.ruang_id = psa.ruang_id
            WHERE psa.id_penugasan = v_id
              AND psa.archived_at IS NOT NULL
              AND (es.archived_at IS NOT NULL OR r.archived_at IS NOT NULL)
        ) THEN
            RAISE EXCEPTION 'Pulihkan sesi dan ruang ujian induk terlebih dahulu sebelum memulihkan penugasan pengawas "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.proctor_session_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_package_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.practice_package_assignments ppa
            JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
            WHERE ppa.id_penugasan = v_id
              AND ppa.archived_at IS NOT NULL
              AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Pulihkan paket soal induk terlebih dahulu sebelum memulihkan latihan "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.practice_package_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_proctor_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.practice_proctor_assignments ppa
            JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
            WHERE ppa.id_penugasan = v_id
              AND ppa.archived_at IS NOT NULL
              AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Pulihkan paket soal induk terlebih dahulu sebelum memulihkan tugas latihan pengawas "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.practice_proctor_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSE
        RAISE EXCEPTION 'Jenis entitas arsip tidak dikenal: %', p_entity USING ERRCODE = '22023';
    END IF;

    IF v_restored = 0 THEN
        RAISE EXCEPTION 'Item arsip (%: %) tidak ditemukan atau belum diarsipkan.', v_entity, v_id
            USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'SYSTEM_OPERATIONS',
        'ADMIN_RESTORE_ARCHIVED_ITEM',
        'Memulihkan arsip ' || v_entity || ' (' || v_id || ', soal ikut pulih=' || v_q_rest || ')',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'restored', TRUE,
        'entity', v_entity,
        'entity_id', v_id,
        'restored_count', v_restored,
        'restored_questions', v_q_rest
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) TO authenticated;
