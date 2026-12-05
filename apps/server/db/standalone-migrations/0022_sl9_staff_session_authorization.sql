-- Resolve staff capabilities using the verified session role introduced in migration 0020.
-- Keep the account, capability and credential checks on both scoped identities.
CREATE OR REPLACE FUNCTION public.current_proctor_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT p.id_pengawas
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
    WHERE p.auth_user_id = (SELECT auth.uid())
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
      AND p.is_proctor = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND (SELECT public.current_app_role()) = 'PENGAWAS'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_teacher_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT p.id_pengawas
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
    WHERE p.auth_user_id = (SELECT auth.uid())
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
      AND p.is_teacher = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND (SELECT public.current_app_role()) = 'GURU'
    LIMIT 1;
$$;
