-- Migration 5 (Phase 5B2A — Admin Security Hardening & Data Integrity Guards):
-- Prepared and security-reviewed for controlled deployment to mas-mlati-staging (Approval Gate 5).
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK).
--
-- Enforces server-side:
-- 1. PostgreSQL-level immutability on protected school_settings keys
--    (auth_first_admin_bootstrapped, exam_media_storage_enabled, auth_*, exam_media_*,
--    security_*, realtime_*, system_*) against all client JWT callers (authenticated & anon).
-- 2. Crash-safe client JWT detection handling empty/unset request.jwt.claims GUCs.
-- 3. Integrity & 0-question Draft guard on question_packages at DB trigger level.
-- 4. Active-attempt (IN_PROGRESS) lock on both OLD.paket_id and NEW.paket_id for questions,
--    answer-key canonicalization (PG, PGK, BS), non-empty option consistency, and active package floor.
-- 5. Historical exam protection blocking DELETE on exam_sessions, students, and question_packages
--    referenced by exam_attempts or exam_results (neutralizing destructive ON DELETE CASCADE wipes),
--    plus immutability on finalized (SELESAI) and active IN_PROGRESS exam_sessions.

-- ============================================================================
-- 1. Crash-Safe Client JWT Caller Detection Helper
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_client_jwt_caller()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_claims_raw TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_role       TEXT := '';
BEGIN
    IF (SELECT auth.uid()) IS NOT NULL THEN
        RETURN TRUE;
    END IF;

    IF v_claims_raw IS NOT NULL AND left(v_claims_raw, 1) = '{' THEN
        BEGIN
            v_role := lower(btrim(COALESCE((v_claims_raw::jsonb ->> 'role'), '')));
        EXCEPTION WHEN others THEN
            RETURN TRUE;
        END;

        IF v_role IN ('authenticated', 'anon') THEN
            RETURN TRUE;
        END IF;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_client_jwt_caller() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_client_jwt_caller() TO authenticated;

-- ============================================================================
-- 2. Protected school_settings Key Guard
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_protected_school_setting_key(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT lower(btrim(COALESCE(p_key, ''))) IN (
               'auth_first_admin_bootstrapped',
               'exam_media_storage_enabled'
           )
        OR lower(btrim(COALESCE(p_key, ''))) ~ '^(auth_|exam_media_|security_|realtime_|system_)';
$$;

REVOKE ALL ON FUNCTION public.is_protected_school_setting_key(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_protected_school_setting_key(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.trg_fn_guard_school_settings()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_target_key TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_target_key := lower(btrim(COALESCE(OLD.key, '')));
        IF public.is_protected_school_setting_key(v_target_key) THEN
            IF public.is_client_jwt_caller() OR v_target_key = 'auth_first_admin_bootstrapped' THEN
                RAISE EXCEPTION 'Kunci pengaturan sistem internal "%" tidak boleh dihapus (%).', v_target_key, TG_OP
                    USING ERRCODE = '42501';
            END IF;
        END IF;
        RETURN OLD;
    END IF;

    v_target_key := lower(btrim(COALESCE(NEW.key, '')));
    NEW.key := v_target_key;

    IF TG_OP = 'UPDATE' AND lower(btrim(COALESCE(OLD.key, ''))) <> v_target_key THEN
        IF public.is_protected_school_setting_key(OLD.key) OR public.is_protected_school_setting_key(v_target_key) THEN
            RAISE EXCEPTION 'Pengubahan nama kunci pengaturan internal "%" dilarang.', OLD.key
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF public.is_protected_school_setting_key(v_target_key) THEN
        IF public.is_client_jwt_caller() THEN
            RAISE EXCEPTION 'Kunci pengaturan sistem internal "%" tidak dapat diubah melalui API klien (%).', v_target_key, TG_OP
                USING ERRCODE = '42501';
        END IF;

        IF TG_OP = 'UPDATE'
           AND v_target_key = 'auth_first_admin_bootstrapped'
           AND lower(btrim(COALESCE(OLD.value, ''))) = 'true'
           AND lower(btrim(COALESCE(NEW.value, ''))) <> 'true'
        THEN
            RAISE EXCEPTION 'Kunci auth_first_admin_bootstrapped bersifat permanen satu-arah (true).'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_school_settings() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_school_settings ON public.school_settings;
CREATE TRIGGER trg_guard_school_settings
    BEFORE INSERT OR UPDATE OR DELETE ON public.school_settings
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_school_settings();

-- ============================================================================
-- 3. question_packages Integrity & Active-Exam Guard
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_guard_question_packages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_has_active_attempt BOOLEAN := FALSE;
    v_has_history        BOOLEAN := FALSE;
    v_active_questions   INT := 0;
BEGIN
    IF TG_OP = 'DELETE' THEN
        SELECT EXISTS (SELECT 1 FROM public.exam_attempts ea WHERE ea.paket_id = OLD.paket_id)
            OR EXISTS (SELECT 1 FROM public.exam_results er WHERE er.paket_id = OLD.paket_id)
        INTO v_has_history;

        IF v_has_history THEN
            RAISE EXCEPTION 'Paket soal "%" memiliki riwayat atau percobaan ujian aktif sehingga tidak dapat dihapus.', OLD.paket_id
                USING ERRCODE = '23503';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        IF public.is_client_jwt_caller() AND NEW.status = 'AKTIF' THEN
            SELECT count(*)::int INTO v_active_questions
            FROM public.questions q
            WHERE q.paket_id = NEW.paket_id
              AND q.status = 'AKTIF';

            IF v_active_questions < 1 THEN
                RAISE EXCEPTION 'Paket "%" belum memiliki minimal 1 butir soal aktif (0 soal).', NEW.paket_id
                    USING ERRCODE = '22023';
            END IF;
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.exam_attempts ea
            WHERE ea.paket_id = OLD.paket_id
              AND ea.status = 'IN_PROGRESS'
        ) INTO v_has_active_attempt;

        IF v_has_active_attempt AND NEW.status <> 'AKTIF' THEN
            RAISE EXCEPTION 'Paket "%" sedang dikerjakan peserta ujian aktif (IN_PROGRESS) dan tidak dapat dinonaktifkan.', OLD.paket_id
                USING ERRCODE = '42501';
        END IF;

        IF NEW.paket_id IS DISTINCT FROM OLD.paket_id THEN
            IF EXISTS (SELECT 1 FROM public.exam_attempts ea WHERE ea.paket_id = OLD.paket_id)
               OR EXISTS (SELECT 1 FROM public.exam_results er WHERE er.paket_id = OLD.paket_id)
            THEN
                RAISE EXCEPTION 'Kode paket "%" tidak dapat diubah karena sudah terhubung ke riwayat ujian.', OLD.paket_id
                    USING ERRCODE = '23503';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_question_packages() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_question_packages ON public.question_packages;
CREATE TRIGGER trg_guard_question_packages
    BEFORE INSERT OR UPDATE OR DELETE ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_question_packages();

-- ============================================================================
-- 4. questions Integrity, Key Canonicalization & Active-Attempt Lock
-- ============================================================================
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
        IF (TG_OP IN ('UPDATE', 'DELETE') AND EXISTS (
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
            ))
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

REVOKE ALL ON FUNCTION public.trg_fn_guard_questions() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_questions ON public.questions;
CREATE TRIGGER trg_guard_questions
    BEFORE INSERT OR UPDATE OR DELETE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_questions();

-- ============================================================================
-- 5. exam_sessions & students Cascade-Wipe & Immutability Guards
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_guard_exam_sessions()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM public.exam_attempts ea WHERE ea.sesi_id = OLD.sesi_id)
           OR EXISTS (SELECT 1 FROM public.exam_results er WHERE er.sesi_id = OLD.sesi_id)
        THEN
            RAISE EXCEPTION 'Sesi "%" masih memiliki riwayat atau percobaan ujian sehingga tidak boleh dihapus.', OLD.sesi_id
                USING ERRCODE = '23503';
        END IF;
        RETURN OLD;
    END IF;

    IF OLD.status = 'SELESAI' THEN
        IF NEW.status IS DISTINCT FROM 'SELESAI'
           OR NEW.durasi_menit IS DISTINCT FROM OLD.durasi_menit
           OR NEW.jam_mulai IS DISTINCT FROM OLD.jam_mulai
           OR NEW.jam_selesai IS DISTINCT FROM OLD.jam_selesai
           OR NEW.tanggal IS DISTINCT FROM OLD.tanggal
           OR NEW.sesi_id IS DISTINCT FROM OLD.sesi_id
           OR NEW.token IS DISTINCT FROM OLD.token
        THEN
            RAISE EXCEPTION 'Sesi ujian "%" sudah berstatus SELESAI dan terkunci.', OLD.sesi_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.exam_attempts ea
        WHERE ea.sesi_id = OLD.sesi_id
          AND ea.status = 'IN_PROGRESS'
    ) THEN
        IF NEW.sesi_id IS DISTINCT FROM OLD.sesi_id
           OR NEW.tanggal IS DISTINCT FROM OLD.tanggal
           OR NEW.durasi_menit IS DISTINCT FROM OLD.durasi_menit
           OR NEW.jam_mulai IS DISTINCT FROM OLD.jam_mulai
           OR NEW.status IN ('DRAFT', 'NONAKTIF')
        THEN
            RAISE EXCEPTION 'Sesi ujian "%" memiliki peserta aktif (IN_PROGRESS); jadwal dan durasi terkunci.', OLD.sesi_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_exam_sessions() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_exam_sessions ON public.exam_sessions;
CREATE TRIGGER trg_guard_exam_sessions
    BEFORE UPDATE OR DELETE ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_exam_sessions();

CREATE OR REPLACE FUNCTION public.trg_fn_guard_students()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM public.exam_attempts ea WHERE ea.id_siswa = OLD.id_siswa)
           OR EXISTS (SELECT 1 FROM public.exam_results er WHERE er.id_siswa = OLD.id_siswa)
        THEN
            RAISE EXCEPTION 'Data siswa "%" tidak boleh dihapus karena memiliki riwayat atau percobaan ujian; gunakan status NONAKTIF.', OLD.id_siswa
                USING ERRCODE = '23503';
        END IF;
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_students() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_students ON public.students;
CREATE TRIGGER trg_guard_students
    BEFORE DELETE ON public.students
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_students();
