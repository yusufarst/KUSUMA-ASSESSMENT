-- Migration 21: Gate A6 Security Closure — Close Native InsForge v2.3.5 storage.objects Write Bypass
-- and Synchronize Production-Verified public.rooms RLS Recursion Fix.
-- Non-destructive forward migration: ZERO deletions of data, buckets, or objects.

-- ============================================================================
-- 1. Synchronize public.rooms SELECT RLS Policy (Eliminate 42P17 Self-Join Recursion)
--    Replaces Migration 20's self-referencing JOIN public.rooms r_ep with the
--    existing SECURITY DEFINER helper public.are_rooms_in_same_physical_room().
-- ============================================================================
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
                        WHERE ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
                          AND (
                              ep.ruang_id = rooms.ruang_id
                              OR public.are_rooms_in_same_physical_room(ep.ruang_id, rooms.ruang_id)
                          )
                    )
                )
            )
        )
    );

-- ============================================================================
-- 2. Close InsForge v2.3.5 Native Storage Write Bypass on storage.objects
--    Upstream InsForge migration 066_storage-objects-default-owner-policies.sql
--    installs permissive authenticated owner policies (storage_objects_owner_*),
--    allowing any authenticated student/staff JWT to call native
--    POST /api/storage/buckets/exam-media/upload-strategy and
--    PUT /api/storage/buckets/exam-media/objects/* directly.
--
--    Because InsForge v2.3.5 executes all end-user JWT storage routes inside
--    withUserContext(SET LOCAL ROLE authenticated) while API-key callers
--    (Edge Function exam-media-guard and service migration scripts) execute via
--    runWithRootAccess (postgres / BYPASSRLS), replacing permissive policies
--    with explicit fail-closed client deny policies + revoking direct write
--    privileges blocks ALL unauthorized client native storage writes/reads/deletes
--    before any provider blob is written or uploadUrl is issued, while preserving
--    exam-media-guard and service migration access 100%.
-- ============================================================================
DO $$
DECLARE
    v_pol RECORD;
BEGIN
    IF to_regclass('storage.objects') IS NOT NULL THEN
        FOR v_pol IN
            SELECT polname
            FROM pg_policy
            WHERE polrelid = 'storage.objects'::regclass
        LOOP
            EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', v_pol.polname);
        END LOOP;

        ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

        CREATE POLICY mas_storage_objects_deny_client_select ON storage.objects
            FOR SELECT TO authenticated, anon
            USING (FALSE);

        CREATE POLICY mas_storage_objects_deny_client_insert ON storage.objects
            FOR INSERT TO authenticated, anon
            WITH CHECK (FALSE);

        CREATE POLICY mas_storage_objects_deny_client_update ON storage.objects
            FOR UPDATE TO authenticated, anon
            USING (FALSE)
            WITH CHECK (FALSE);

        CREATE POLICY mas_storage_objects_deny_client_delete ON storage.objects
            FOR DELETE TO authenticated, anon
            USING (FALSE);

        REVOKE INSERT, UPDATE, DELETE ON TABLE storage.objects FROM PUBLIC, anon, authenticated;
    END IF;
END $$;
