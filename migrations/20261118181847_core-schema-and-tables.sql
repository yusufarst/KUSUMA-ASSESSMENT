-- Migration 1: Core Schema & 18 Normalized Tables for MAS V4
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK).
-- Fixes CRIT-01 (no plaintext passwords), CRIT-02 (NOT NULL & non-blank CHECK constraints),
-- CRIT-04 (UUID PKs + ACID row locks), HIGH-01 (question_seed), HIGH-05 (persistent is_doubt),
-- and LOW-02 (primary-keyed school_settings preventing duplicate keys like nip_waka).

-- ============================================================================
-- 0. Trigger Helper for updated_at Maintenance
-- ============================================================================
CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

-- ============================================================================
-- 1. public.school_settings (PENGATURAN_SEKOLAH)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.school_settings (
    key         TEXT PRIMARY KEY CHECK (btrim(key) <> ''),
    value       TEXT NOT NULL DEFAULT '',
    description TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_school_settings_updated_at
    BEFORE UPDATE ON public.school_settings
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 2. public.rooms (RUANG)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.rooms (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ruang_id    TEXT UNIQUE NOT NULL CHECK (btrim(ruang_id) <> ''),
    nama_ruang  TEXT NOT NULL CHECK (btrim(nama_ruang) <> ''),
    kapasitas   INT NOT NULL DEFAULT 36 CHECK (kapasitas >= 0),
    status      TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_rooms_updated_at
    BEFORE UPDATE ON public.rooms
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 3. public.user_roles (RBAC Identity Map referencing auth.users(id))
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_roles (
    user_id              UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    role                 TEXT NOT NULL CHECK (role IN ('ADMIN', 'PENGAWAS', 'SISWA')),
    linked_entity_id     TEXT,
    active               BOOLEAN NOT NULL DEFAULT TRUE,
    must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_roles_role_active
    ON public.user_roles (role, active);

CREATE INDEX IF NOT EXISTS idx_user_roles_linked_entity
    ON public.user_roles (linked_entity_id)
    WHERE linked_entity_id IS NOT NULL;

CREATE TRIGGER trg_user_roles_updated_at
    BEFORE UPDATE ON public.user_roles
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 4. public.students (SISWA — zero plaintext passwords)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.students (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    auth_user_id            UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
    id_siswa                TEXT UNIQUE NOT NULL CHECK (btrim(id_siswa) <> ''),
    nis                     TEXT UNIQUE CHECK (nis IS NULL OR btrim(nis) <> ''),
    nama                    TEXT NOT NULL CHECK (btrim(nama) <> ''),
    kelas                   TEXT NOT NULL CHECK (btrim(kelas) <> ''),
    username                TEXT NOT NULL CHECK (btrim(username) <> ''),
    status                  TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    credential_state        TEXT NOT NULL DEFAULT 'PENDING_MIGRATION'
                            CHECK (credential_state IN ('PENDING_MIGRATION', 'PROVISIONED', 'PIN_PRINTED', 'ACTIVE', 'LOCKED')),
    initial_pin_printed_at  TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_students_username_ci
    ON public.students (lower(btrim(username)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_students_id_siswa_ci
    ON public.students (lower(btrim(id_siswa)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_students_nis_ci
    ON public.students (lower(btrim(nis)))
    WHERE nis IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_students_kelas_status
    ON public.students (kelas, status);

CREATE TRIGGER trg_students_updated_at
    BEFORE UPDATE ON public.students
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 5. public.proctors (PENGAWAS — zero plaintext passwords)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.proctors (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    auth_user_id            UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
    id_pengawas             TEXT UNIQUE NOT NULL CHECK (btrim(id_pengawas) <> ''),
    nama                    TEXT NOT NULL CHECK (btrim(nama) <> ''),
    username                TEXT NOT NULL CHECK (btrim(username) <> ''),
    status                  TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    credential_state        TEXT NOT NULL DEFAULT 'PENDING_MIGRATION'
                            CHECK (credential_state IN ('PENDING_MIGRATION', 'PROVISIONED', 'PIN_PRINTED', 'ACTIVE', 'LOCKED')),
    initial_pin_printed_at  TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_proctors_username_ci
    ON public.proctors (lower(btrim(username)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_proctors_id_pengawas_ci
    ON public.proctors (lower(btrim(id_pengawas)));

CREATE INDEX IF NOT EXISTS idx_proctors_status
    ON public.proctors (status);

CREATE TRIGGER trg_proctors_updated_at
    BEFORE UPDATE ON public.proctors
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 6. public.question_packages (PAKET_LATIHAN + Paket Bank Soal)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.question_packages (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    paket_id                TEXT UNIQUE NOT NULL CHECK (btrim(paket_id) <> ''),
    nama_paket              TEXT NOT NULL CHECK (btrim(nama_paket) <> ''),
    mapel                   TEXT NOT NULL CHECK (btrim(mapel) <> ''),
    deskripsi               TEXT NOT NULL DEFAULT '',
    durasi_menit            INT NOT NULL DEFAULT 60 CHECK (durasi_menit BETWEEN 1 AND 600),
    mode_default            TEXT NOT NULL DEFAULT 'BOTH' CHECK (mode_default IN ('OFFICIAL', 'PRACTICE', 'BOTH')),
    show_score_after_submit BOOLEAN NOT NULL DEFAULT FALSE,
    status                  TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF', 'DRAFT')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_question_packages_mode_status
    ON public.question_packages (mode_default, status);

CREATE TRIGGER trg_question_packages_updated_at
    BEFORE UPDATE ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 7. public.questions (SOAL — kunci_jawaban protected by column privilege)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.questions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    package_id      UUID NOT NULL REFERENCES public.question_packages(id) ON DELETE CASCADE,
    paket_id        TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE CASCADE,
    id_soal         TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    urutan          INT NOT NULL DEFAULT 0 CHECK (urutan >= 0),
    jenis_soal      TEXT NOT NULL CHECK (jenis_soal IN ('PG', 'PGK', 'BS')),
    pertanyaan_html TEXT NOT NULL CHECK (btrim(pertanyaan_html) <> ''),
    opsi_a          TEXT NOT NULL DEFAULT '',
    opsi_b          TEXT NOT NULL DEFAULT '',
    opsi_c          TEXT NOT NULL DEFAULT '',
    opsi_d          TEXT NOT NULL DEFAULT '',
    opsi_e          TEXT NOT NULL DEFAULT '',
    kunci_jawaban   TEXT NOT NULL CHECK (btrim(kunci_jawaban) <> ''),
    media_keys      JSONB NOT NULL DEFAULT '[]'::jsonb,
    poin            NUMERIC(8, 2) NOT NULL DEFAULT 1 CHECK (poin > 0),
    status          TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (paket_id, id_soal),
    UNIQUE (package_id, id_soal)
);

CREATE INDEX IF NOT EXISTS idx_questions_paket_status_urutan
    ON public.questions (paket_id, status, urutan, id_soal);

CREATE OR REPLACE FUNCTION public.sync_question_package_id()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_pkg_id   UUID;
    v_paket_id TEXT;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.package_id IS NULL AND NEW.paket_id IS NOT NULL THEN
            SELECT id INTO v_pkg_id
            FROM public.question_packages
            WHERE paket_id = NEW.paket_id;
            NEW.package_id := v_pkg_id;
        ELSIF NEW.paket_id IS NULL AND NEW.package_id IS NOT NULL THEN
            SELECT paket_id INTO v_paket_id
            FROM public.question_packages
            WHERE id = NEW.package_id;
            NEW.paket_id := v_paket_id;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.paket_id IS DISTINCT FROM OLD.paket_id
           AND NEW.package_id IS NOT DISTINCT FROM OLD.package_id THEN
            SELECT id INTO v_pkg_id
            FROM public.question_packages
            WHERE paket_id = NEW.paket_id;
            NEW.package_id := v_pkg_id;
        ELSIF NEW.package_id IS DISTINCT FROM OLD.package_id
              AND NEW.paket_id IS NOT DISTINCT FROM OLD.paket_id THEN
            SELECT paket_id INTO v_paket_id
            FROM public.question_packages
            WHERE id = NEW.package_id;
            NEW.paket_id := v_paket_id;
        END IF;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.question_packages qp
        WHERE qp.id = NEW.package_id
          AND qp.paket_id = NEW.paket_id
    ) THEN
        RAISE EXCEPTION 'Question package mismatch or missing (package_id=%, paket_id=%)',
            NEW.package_id, NEW.paket_id
            USING ERRCODE = '23503';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_questions_sync_package
    BEFORE INSERT OR UPDATE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.sync_question_package_id();

CREATE TRIGGER trg_questions_updated_at
    BEFORE UPDATE ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 8. public.exam_sessions (SESI_UJIAN)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_sessions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id                 TEXT UNIQUE NOT NULL CHECK (btrim(sesi_id) <> ''),
    nama_sesi               TEXT NOT NULL CHECK (btrim(nama_sesi) <> ''),
    tanggal                 DATE NOT NULL,
    jam_mulai               TIME NOT NULL,
    jam_selesai             TIME NOT NULL,
    durasi_menit            INT NOT NULL CHECK (durasi_menit BETWEEN 1 AND 600),
    token                   TEXT NOT NULL CHECK (btrim(token) <> ''),
    show_score_after_submit BOOLEAN NOT NULL DEFAULT FALSE,
    status                  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'AKTIF', 'NONAKTIF', 'SELESAI')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (jam_selesai >= jam_mulai)
);

CREATE INDEX IF NOT EXISTS idx_exam_sessions_status_tanggal
    ON public.exam_sessions (status, tanggal);

CREATE TRIGGER trg_exam_sessions_updated_at
    BEFORE UPDATE ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 9. public.exam_participants (PESERTA_UJIAN)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_participants (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    peserta_id     TEXT UNIQUE NOT NULL CHECK (btrim(peserta_id) <> ''),
    sesi_id        TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    id_siswa       TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    paket_id       TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    mapel          TEXT NOT NULL CHECK (btrim(mapel) <> ''),
    ruang_id       TEXT NOT NULL REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    status         TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    pilihan_status TEXT NOT NULL DEFAULT 'AKTIF' CHECK (btrim(pilihan_status) <> ''),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (sesi_id, id_siswa, paket_id)
);

CREATE INDEX IF NOT EXISTS idx_exam_participants_siswa_status
    ON public.exam_participants (id_siswa, status);

CREATE INDEX IF NOT EXISTS idx_exam_participants_sesi_ruang
    ON public.exam_participants (sesi_id, ruang_id, status);

CREATE INDEX IF NOT EXISTS idx_exam_participants_paket
    ON public.exam_participants (paket_id);

CREATE TRIGGER trg_exam_participants_updated_at
    BEFORE UPDATE ON public.exam_participants
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 10. public.proctor_session_assignments (PENUGASAN_PENGAWAS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.proctor_session_assignments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_penugasan TEXT UNIQUE NOT NULL CHECK (btrim(id_penugasan) <> ''),
    sesi_id      TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    id_pengawas  TEXT NOT NULL REFERENCES public.proctors(id_pengawas) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id     TEXT NOT NULL REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    status       TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (sesi_id, id_pengawas, ruang_id)
);

CREATE INDEX IF NOT EXISTS idx_proctor_session_assignments_pengawas
    ON public.proctor_session_assignments (id_pengawas, status);

CREATE INDEX IF NOT EXISTS idx_proctor_session_assignments_sesi_ruang
    ON public.proctor_session_assignments (sesi_id, ruang_id, status);

CREATE TRIGGER trg_proctor_session_assignments_updated_at
    BEFORE UPDATE ON public.proctor_session_assignments
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 11. public.practice_package_assignments (PAKET_PESERTA)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.practice_package_assignments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_penugasan TEXT UNIQUE NOT NULL CHECK (btrim(id_penugasan) <> ''),
    id_siswa     TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    paket_id     TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    dibuat_pada  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (id_siswa, paket_id)
);

CREATE INDEX IF NOT EXISTS idx_practice_package_assignments_siswa
    ON public.practice_package_assignments (id_siswa, status);

CREATE INDEX IF NOT EXISTS idx_practice_package_assignments_paket
    ON public.practice_package_assignments (paket_id);

CREATE TRIGGER trg_practice_package_assignments_updated_at
    BEFORE UPDATE ON public.practice_package_assignments
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 12. public.practice_proctor_assignments (PENUGASAN_PENGAWAS_LATIHAN)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.practice_proctor_assignments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_penugasan TEXT UNIQUE NOT NULL CHECK (btrim(id_penugasan) <> ''),
    id_pengawas  TEXT NOT NULL REFERENCES public.proctors(id_pengawas) ON UPDATE CASCADE ON DELETE CASCADE,
    kelas        TEXT NOT NULL DEFAULT 'SEMUA' CHECK (btrim(kelas) <> ''),
    paket_id     TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'AKTIF' CHECK (status IN ('AKTIF', 'NONAKTIF')),
    dibuat_pada  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (id_pengawas, kelas, paket_id)
);

CREATE INDEX IF NOT EXISTS idx_practice_proctor_assignments_pengawas
    ON public.practice_proctor_assignments (id_pengawas, status);

CREATE INDEX IF NOT EXISTS idx_practice_proctor_assignments_paket_kelas
    ON public.practice_proctor_assignments (paket_id, kelas, status);

CREATE TRIGGER trg_practice_proctor_assignments_updated_at
    BEFORE UPDATE ON public.practice_proctor_assignments
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 13. public.exam_attempts (Official Sessions + LATIHAN_SESI)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_attempts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_code     TEXT UNIQUE NOT NULL CHECK (btrim(attempt_code) <> ''),
    mode             TEXT NOT NULL CHECK (mode IN ('OFFICIAL', 'PRACTICE')),
    sesi_id          TEXT REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    paket_id         TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    id_siswa         TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id         TEXT REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    first_login_at   TIMESTAMPTZ,
    started_at       TIMESTAMPTZ,
    deadline_at      TIMESTAMPTZ,
    submitted_at     TIMESTAMPTZ,
    question_seed    TEXT NOT NULL DEFAULT gen_random_uuid()::text CHECK (btrim(question_seed) <> ''),
    continuity_nonce TEXT NOT NULL DEFAULT gen_random_uuid()::text CHECK (btrim(continuity_nonce) <> ''),
    reset_count      INT NOT NULL DEFAULT 0 CHECK (reset_count >= 0),
    answer_reset_at  TIMESTAMPTZ,
    status           TEXT NOT NULL DEFAULT 'NOT_STARTED'
                     CHECK (status IN ('NOT_STARTED', 'IN_PROGRESS', 'SUBMITTED', 'STOPPED', 'TIMED_OUT')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((mode = 'OFFICIAL' AND sesi_id IS NOT NULL) OR (mode = 'PRACTICE' AND sesi_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_attempts_official_unique
    ON public.exam_attempts (sesi_id, paket_id, id_siswa)
    WHERE mode = 'OFFICIAL';

CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_attempts_active_practice
    ON public.exam_attempts (id_siswa, paket_id)
    WHERE mode = 'PRACTICE' AND status IN ('NOT_STARTED', 'IN_PROGRESS');

CREATE INDEX IF NOT EXISTS idx_exam_attempts_siswa_mode_status
    ON public.exam_attempts (id_siswa, mode, status);

CREATE INDEX IF NOT EXISTS idx_exam_attempts_sesi_ruang_status
    ON public.exam_attempts (sesi_id, ruang_id, status)
    WHERE sesi_id IS NOT NULL;

CREATE TRIGGER trg_exam_attempts_updated_at
    BEFORE UPDATE ON public.exam_attempts
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 14. public.exam_answers (JAWABAN_BUFFER + JAWABAN_SEMENTARA + persistent Ragu-ragu)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_answers (
    attempt_id    UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    id_soal       TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    answer_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    legacy_answer TEXT NOT NULL DEFAULT '',
    is_doubt      BOOLEAN NOT NULL DEFAULT FALSE,
    revision      INT NOT NULL DEFAULT 1 CHECK (revision >= 1),
    source        TEXT NOT NULL DEFAULT 'CLIENT_AUTOSAVE'
                  CHECK (source IN ('CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (attempt_id, id_soal)
);

CREATE INDEX IF NOT EXISTS idx_exam_answers_attempt_revision
    ON public.exam_answers (attempt_id, revision DESC);

CREATE INDEX IF NOT EXISTS idx_exam_answers_attempt_doubt
    ON public.exam_answers (attempt_id)
    WHERE is_doubt = TRUE;

CREATE TRIGGER trg_exam_answers_updated_at
    BEFORE UPDATE ON public.exam_answers
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 15. public.violation_states (STATUS_PELANGGARAN — authoritative server state)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.violation_states (
    attempt_id            UUID PRIMARY KEY REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    violation_count       INT NOT NULL DEFAULT 0 CHECK (violation_count BETWEEN 0 AND 4),
    violation_tokens_used INT NOT NULL DEFAULT 0 CHECK (violation_tokens_used BETWEEN 0 AND 3),
    reentry_tokens_used   INT NOT NULL DEFAULT 0 CHECK (reentry_tokens_used >= 0),
    active_token_hash     TEXT,
    token_purpose         TEXT CHECK (token_purpose IS NULL OR token_purpose IN ('VIOLATION', 'REENTRY')),
    token_expires_at      TIMESTAMPTZ,
    pending_grace_until   TIMESTAMPTZ,
    pending_reason        TEXT,
    is_blocked            BOOLEAN NOT NULL DEFAULT FALSE,
    is_stopped            BOOLEAN NOT NULL DEFAULT FALSE,
    last_heartbeat_at     TIMESTAMPTZ,
    last_violation_reason TEXT,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_violation_states_grace
    ON public.violation_states (pending_grace_until)
    WHERE pending_grace_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_violation_states_blocked
    ON public.violation_states (attempt_id)
    WHERE is_blocked = TRUE OR is_stopped = TRUE;

CREATE TRIGGER trg_violation_states_updated_at
    BEFORE UPDATE ON public.violation_states
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 16. public.exam_results (HASIL)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_results (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_hasil      TEXT UNIQUE NOT NULL CHECK (btrim(id_hasil) <> ''),
    attempt_id    UUID UNIQUE NOT NULL REFERENCES public.exam_attempts(id) ON DELETE RESTRICT,
    mode          TEXT NOT NULL DEFAULT 'OFFICIAL' CHECK (mode IN ('OFFICIAL', 'PRACTICE')),
    sesi_id       TEXT REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    paket_id      TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    id_siswa      TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    nis           TEXT NOT NULL DEFAULT '',
    nama          TEXT NOT NULL CHECK (btrim(nama) <> ''),
    kelas         TEXT NOT NULL CHECK (btrim(kelas) <> ''),
    mapel         TEXT NOT NULL CHECK (btrim(mapel) <> ''),
    ruang_id      TEXT,
    waktu_mulai   TIMESTAMPTZ NOT NULL,
    waktu_selesai TIMESTAMPTZ NOT NULL,
    jumlah_benar  INT NOT NULL CHECK (jumlah_benar >= 0),
    jumlah_salah  INT NOT NULL CHECK (jumlah_salah >= 0),
    tidak_dijawab INT NOT NULL CHECK (tidak_dijawab >= 0),
    nilai         NUMERIC(6, 2) NOT NULL CHECK (nilai >= 0 AND nilai <= 100),
    status        TEXT NOT NULL CHECK (status IN ('SELESAI', 'DIBERHENTIKAN')),
    archived_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((mode = 'OFFICIAL' AND sesi_id IS NOT NULL) OR (mode = 'PRACTICE' AND sesi_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_results_active_official
    ON public.exam_results (sesi_id, paket_id, id_siswa)
    WHERE mode = 'OFFICIAL' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_exam_results_sesi_ruang_status
    ON public.exam_results (sesi_id, ruang_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_exam_results_siswa_mode_finished
    ON public.exam_results (id_siswa, mode, waktu_selesai DESC);

CREATE INDEX IF NOT EXISTS idx_exam_results_paket
    ON public.exam_results (paket_id);

CREATE TRIGGER trg_exam_results_updated_at
    BEFORE UPDATE ON public.exam_results
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ============================================================================
-- 17. public.violation_logs (LOG_PELANGGARAN — Append-Only Immutable Audit)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.violation_logs (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_pelanggaran TEXT UNIQUE NOT NULL CHECK (btrim(id_pelanggaran) <> ''),
    attempt_id     UUID REFERENCES public.exam_attempts(id) ON DELETE SET NULL,
    sesi_id        TEXT,
    paket_id       TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    id_siswa       TEXT NOT NULL CHECK (btrim(id_siswa) <> ''),
    nama           TEXT NOT NULL CHECK (btrim(nama) <> ''),
    kelas          TEXT NOT NULL CHECK (btrim(kelas) <> ''),
    mapel          TEXT NOT NULL DEFAULT '',
    ruang_id       TEXT,
    jenis          TEXT NOT NULL CHECK (btrim(jenis) <> ''),
    tingkat        TEXT NOT NULL CHECK (btrim(tingkat) <> ''),
    keterangan     TEXT NOT NULL DEFAULT '',
    tindakan       TEXT NOT NULL DEFAULT '',
    actor_role     TEXT NOT NULL DEFAULT 'SYSTEM' CHECK (actor_role IN ('SYSTEM', 'SISWA', 'PENGAWAS', 'ADMIN')),
    actor_user_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_violation_logs_sesi_ruang_created
    ON public.violation_logs (sesi_id, ruang_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_violation_logs_attempt_created
    ON public.violation_logs (attempt_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_violation_logs_siswa_created
    ON public.violation_logs (id_siswa, created_at DESC);

-- ============================================================================
-- 18. public.activity_logs (LOG_AKTIVITAS — Append-Only Lifecycle Events)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.activity_logs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_id    UUID REFERENCES public.exam_attempts(id) ON DELETE SET NULL,
    sesi_id       TEXT,
    paket_id      TEXT,
    id_siswa      TEXT,
    nama          TEXT NOT NULL DEFAULT '',
    kelas         TEXT NOT NULL DEFAULT '',
    mapel         TEXT NOT NULL DEFAULT '',
    ruang_id      TEXT,
    aktivitas     TEXT NOT NULL CHECK (btrim(aktivitas) <> ''),
    browser       TEXT,
    device        TEXT,
    ip            TEXT,
    keterangan    TEXT NOT NULL DEFAULT '',
    actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_sesi_ruang_created
    ON public.activity_logs (sesi_id, ruang_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_attempt_created
    ON public.activity_logs (attempt_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_siswa_created
    ON public.activity_logs (id_siswa, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_aktivitas_created
    ON public.activity_logs (aktivitas, created_at DESC);
