import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { withVerifiedSessionDbContext } from '../src/auth/internalAuthDb.js';
import { hashPasswordArgon2id, sha256Hex } from '../src/auth/password.js';
import { verifyIsolatedPostgres16Target } from '../src/db/isolationGuard.js';
import { createRuntimePool } from '../src/db/pool.js';
import { loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
loadLocalEnvFileIfPresent(serverRoot);

// Synthetic SL3 integration suite runs EXCLUSIVELY against isolated `mas_v4_sl2_test`
const testEnv = validateEnv({
  ...process.env,
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_NAME: 'mas_v4_sl2_test',
  MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_BOOTSTRAP_SECRET: 'DISABLED',
});

const RUN_HEX = crypto.randomBytes(3).toString('hex').toUpperCase();
const RUN_PREFIX = `SL3-SYN-${RUN_HEX}`;
const ADM_UID = crypto.randomUUID();
const PROC_UID = crypto.randomUUID();
const GURU_UID = crypto.randomUUID();
const STU1_UID = crypto.randomUUID();
const STU2_UID = crypto.randomUUID();

const PR_1 = `${RUN_PREFIX}-PR1`;
const PR_2 = `${RUN_PREFIX}-PR2`;
const R_1A = `${RUN_PREFIX}-R1A`;
const R_1B = `${RUN_PREFIX}-R1B`;
const R_2 = `${RUN_PREFIX}-R2`;
const SESI_ID = `${RUN_PREFIX}-SESI`;
const SESI_TOKEN = `S3${RUN_HEX}`;
const PAKET_ID = `${RUN_PREFIX}-PAKET`;

describe('SL3 PostgreSQL 16.16 Native Staging Integration Suite (mas_v4_sl2_test only)', () => {
  let migratorClient: PgClient;
  let maintClient: PgClient;
  let runtimePool: PgPool;
  let periodId: string;
  let adminHash: string;
  let staffHash: string;
  let studentHash: string;

  beforeAll(async () => {
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    const maintPassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;
    expect(bootstrapPassword).toBeTruthy();
    expect(migratorPassword).toBeTruthy();
    expect(maintPassword).toBeTruthy();

    runtimePool = createRuntimePool(testEnv.db);

    migratorClient = new Client({
      host: testEnv.db.host,
      port: testEnv.db.port,
      database: testEnv.db.database,
      user: 'mas_migrator',
      password: migratorPassword,
    });
    await migratorClient.connect();
    await verifyIsolatedPostgres16Target(migratorClient, { bootstrapMode: 'EXISTING_DATABASE' });

    maintClient = new Client({
      host: testEnv.db.host,
      port: testEnv.db.port,
      database: testEnv.db.database,
      user: 'mas_maintenance',
      password: maintPassword,
    });
    await maintClient.connect();

    adminHash = await hashPasswordArgon2id('AdmSyn2026!');
    staffHash = await hashPasswordArgon2id('StaffSyn2026!');
    studentHash = await hashPasswordArgon2id('StuSyn2026!');

    const pRes = await migratorClient.query<{ period_id: string | null }>(
      `SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`
    );
    const resolvedPeriod = pRes.rows[0]?.period_id;
    expect(resolvedPeriod).toBeTruthy();
    periodId = resolvedPeriod!;

    await migratorClient.query('BEGIN');
    try {
      await migratorClient.query(
        `INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env)
         VALUES
           ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL'),
           ($4, $5, TRUE, $6, 'argon2id', 'OFFICIAL'),
           ($7, $8, TRUE, $6, 'argon2id', 'OFFICIAL'),
           ($9, $10, TRUE, $11, 'argon2id', 'OFFICIAL'),
           ($12, $13, TRUE, $11, 'argon2id', 'OFFICIAL');`,
        [
          ADM_UID, `${RUN_PREFIX.toLowerCase()}-adm@test.local`, adminHash,
          PROC_UID, `${RUN_PREFIX.toLowerCase()}-proc@test.local`, staffHash,
          GURU_UID, `${RUN_PREFIX.toLowerCase()}-guru@test.local`,
          STU1_UID, `${RUN_PREFIX.toLowerCase()}-s1@test.local`, studentHash,
          STU2_UID, `${RUN_PREFIX.toLowerCase()}-s2@test.local`,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
         VALUES
           ($1, 'ADMIN', $2, TRUE, FALSE),
           ($3, 'PENGAWAS', $4, TRUE, FALSE),
           ($5, 'GURU', $6, TRUE, FALSE),
           ($7, 'SISWA', $8, TRUE, TRUE),
           ($9, 'SISWA', $10, TRUE, FALSE);`,
        [
          ADM_UID, `${RUN_PREFIX}-ADM`,
          PROC_UID, `${RUN_PREFIX}-PROC`,
          GURU_UID, `${RUN_PREFIX}-GURU`,
          STU1_UID, `${RUN_PREFIX}-STU1`,
          STU2_UID, `${RUN_PREFIX}-STU2`,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.physical_rooms (
           physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, status
         ) VALUES
           ($1, $3, 9101, $1, 'Ruang Fisik Sintetik 1', 36, 'AKTIF'),
           ($2, $3, 9102, $2, 'Ruang Fisik Sintetik 2', 36, 'AKTIF');`,
        [PR_1, PR_2, periodId]
      );

      await migratorClient.query(
        `INSERT INTO public.rooms (
           ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status
         ) VALUES
           ($1, $1, 'Kelompok 1A', 18, $4, $6, 'A', 'AKTIF'),
           ($2, $2, 'Kelompok 1B', 18, $4, $6, 'B', 'AKTIF'),
           ($3, $3, 'Kelompok 2', 36, $5, $6, 'A', 'AKTIF');`,
        [R_1A, R_1B, R_2, PR_1, PR_2, periodId]
      );

      await migratorClient.query(
        `UPDATE public.physical_rooms
         SET group_a_ruang_id = $1, group_b_ruang_id = $2
         WHERE physical_room_id = $3;`,
        [R_1A, R_1B, PR_1]
      );

      await migratorClient.query(
        `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
         VALUES
           ($1, $2, 'Pengawas Sintetik', $3, 'AKTIF', 'ACTIVE', TRUE, TRUE, ARRAY['MAT-12']::text[]),
           ($4, $5, 'Guru Sintetik', $6, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['BIO-12']::text[]);`,
        [PROC_UID, `${RUN_PREFIX}-PROC`, `${RUN_PREFIX.toLowerCase()}_proc`, GURU_UID, `${RUN_PREFIX}-GURU`, `${RUN_PREFIX.toLowerCase()}_guru`]
      );

      await migratorClient.query(
        `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
         VALUES
           ($1, $2, $3, 'Siswa 1', 'XII-A', $4, 'AKTIF', 'PIN_PRINTED', $5, $6),
           ($7, $8, $9, 'Siswa 2', 'XII-B', $10, 'AKTIF', 'ACTIVE', $11, $12);`,
        [
          STU1_UID, `${RUN_PREFIX}-STU1`, `${RUN_PREFIX}-NIS1`, `${RUN_PREFIX.toLowerCase()}_s1`, R_1A, PR_1,
          STU2_UID, `${RUN_PREFIX}-STU2`, `${RUN_PREFIX}-NIS2`, `${RUN_PREFIX.toLowerCase()}_s2`, R_2, PR_2,
        ]
      );

      await migratorClient.query(
        `INSERT INTO public.question_packages (
           paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id, owner_staff_id
         ) VALUES ($1, 'Paket Sintetik SL3', 'MAT-12', 120, 'OFFICIAL', 'AKTIF', $2, $3);`,
        [PAKET_ID, periodId, `${RUN_PREFIX}-PROC`]
      );

      await migratorClient.query(
        `INSERT INTO public.questions (
           paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status
         ) VALUES ($1, $2, 1, 'PG', '<p>Soal Sintetik SL3</p>', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'A', 1, 'AKTIF');`,
        [PAKET_ID, `${RUN_PREFIX}-Q1`]
      );

      // Scheduled open window anchored in Asia/Jakarta with jam_selesai = jam_mulai so resolver uses durasi_menit even near midnight
      await migratorClient.query(
        `INSERT INTO public.exam_sessions (
           sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id
         ) VALUES (
           $1, $1, 'Sesi Sintetik SL3',
           ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
           ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
           ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
           120, $2, FALSE, 'AKTIF', $3
         );`,
        [SESI_ID, SESI_TOKEN, periodId]
      );

      // Proctor assigned to R_1B (paired in same PR_1 physical room as STU1 in R_1A)
      await migratorClient.query(
        `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id)
         VALUES ($1, $2, $3, $4, 'AKTIF', $5);`,
        [`${RUN_PREFIX}-ASG1`, SESI_ID, `${RUN_PREFIX}-PROC`, R_1B, periodId]
      );

      await migratorClient.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
         VALUES
           ($1, $2, $3, $4, 'MAT-12', $5, 'AKTIF', 'AKTIF', $9),
           ($6, $2, $7, $4, 'MAT-12', $8, 'AKTIF', 'AKTIF', $9);`,
        [
          `${RUN_PREFIX}-PES1`, SESI_ID, `${RUN_PREFIX}-STU1`, PAKET_ID, R_1A,
          `${RUN_PREFIX}-PES2`, `${RUN_PREFIX}-STU2`, R_2, periodId,
        ]
      );

      await migratorClient.query('COMMIT');
    } catch (err) {
      await migratorClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });

  afterAll(async () => {
    if (migratorClient) {
      await migratorClient.query('BEGIN').catch(() => undefined);
      try {
        const uids = [ADM_UID, PROC_UID, GURU_UID, STU1_UID, STU2_UID];
        await migratorClient.query(
          `DELETE FROM public.activity_logs WHERE actor_user_id = ANY($1::uuid[]) OR nama LIKE $2 OR keterangan LIKE $2;`,
          [uids, `${RUN_PREFIX}%`]
        );
        await migratorClient.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id = $1 AND status='AKTIF'", [SESI_ID]);
        await migratorClient.query(`DELETE FROM public.exam_participants WHERE sesi_id = $1;`, [SESI_ID]);
        await migratorClient.query(`DELETE FROM public.proctor_session_assignments WHERE sesi_id = $1;`, [SESI_ID]);
        await migratorClient.query(`DELETE FROM public.exam_sessions WHERE sesi_id = $1;`, [SESI_ID]);
        await migratorClient.query(`DELETE FROM public.questions WHERE paket_id = $1;`, [PAKET_ID]);
        await migratorClient.query(`DELETE FROM public.question_packages WHERE paket_id = $1;`, [PAKET_ID]);
        await migratorClient.query(`DELETE FROM public.students WHERE auth_user_id IN ($1, $2);`, [STU1_UID, STU2_UID]);
        await migratorClient.query(`DELETE FROM public.proctors WHERE auth_user_id IN ($1, $2);`, [PROC_UID, GURU_UID]);
        await migratorClient.query(
          `UPDATE public.physical_rooms SET group_a_ruang_id = NULL, group_b_ruang_id = NULL WHERE physical_room_id IN ($1, $2);`,
          [PR_1, PR_2]
        );
        await migratorClient.query(`DELETE FROM public.rooms WHERE ruang_id IN ($1, $2, $3);`, [R_1A, R_1B, R_2]);
        await migratorClient.query(`DELETE FROM public.physical_rooms WHERE physical_room_id IN ($1, $2);`, [PR_1, PR_2]);
        await migratorClient.query(`DELETE FROM public.user_roles WHERE user_id = ANY($1::uuid[]);`, [uids]);
        await migratorClient.query(`DELETE FROM auth.action_idempotency_keys WHERE actor_user_id = ANY($1::uuid[]);`, [uids]);
        await migratorClient.query(
          `DELETE FROM auth.session_transfer_records WHERE target_user_id = ANY($1::uuid[]) OR authorized_by_user_id = ANY($1::uuid[]);`,
          [uids]
        );
        await migratorClient.query(
          `DELETE FROM auth.recovery_revocation_events WHERE target_user_id = ANY($1::uuid[]) OR actor_user_id = ANY($1::uuid[]);`,
          [uids]
        );
        await migratorClient.query(
          `DELETE FROM auth.session_audit_logs WHERE user_id = ANY($1::uuid[]) OR actor_user_id = ANY($1::uuid[]);`,
          [uids]
        );
        await migratorClient.query(`DELETE FROM auth.refresh_tokens WHERE user_id = ANY($1::uuid[]);`, [uids]);
        await migratorClient.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[]);`, [uids]);
        await migratorClient.query(`DELETE FROM auth.users WHERE id = ANY($1::uuid[]);`, [uids]);
        await migratorClient.query('COMMIT');
      } finally {
        await migratorClient.end().catch(() => undefined);
      }
    }
    await maintClient?.end().catch(() => undefined);
    await runtimePool?.end().catch(() => undefined);
  });

  it('F05/F07: enforces PG16 role isolation and engine-level secret CHECK constraint on action_idempotency_keys', async () => {
    await expect(maintClient.query('SELECT password_hash FROM auth.users LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(maintClient.query("SELECT auth.rpc_internal_login_prepare('CHECK', 'x')")).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query('SELECT id FROM auth.sessions LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(runtimePool.query('SELECT idempotency_key_hash FROM auth.action_idempotency_keys LIMIT 1')).rejects.toMatchObject({ code: '42501' });

    // Engine CHECK constraint forbids plaintext transferTicket / secret persistence inside action_idempotency_keys
    await migratorClient.query('BEGIN');
    try {
      const sessA = crypto.randomUUID();
      const sessB = crypto.randomUUID();
      // Real FK parents, both inactive; no interference with SAS or later login tests.
      await migratorClient.query(
        `INSERT INTO auth.sessions (id, user_id, app_role, client_type, device_id, status, expires_at)
         VALUES ($1, $3, 'ADMIN', 'API_CLIENT', 'pg-idem-a', 'LOGGED_OUT', now() + interval '1 hour'),
                ($2, $3, 'ADMIN', 'API_CLIENT', 'pg-idem-b', 'LOGGED_OUT', now() + interval '1 hour');`,
        [sessA, sessB, ADM_UID]
      );
      await migratorClient.query('SAVEPOINT secret_check');
      await expect(
        migratorClient.query(
          `INSERT INTO auth.action_idempotency_keys (
             idempotency_key_hash, actor_user_id, actor_session_id, action_name,
             request_fingerprint_hash, status, response_status, response_body, expires_at
           ) VALUES ($1, $2, $4, 'AUTHORIZE_TRANSFER', $3, 'COMPLETED', 200, '{"transferTicket":"leak"}'::jsonb, now() + interval '1 hour');`,
          [sha256Hex(`${RUN_PREFIX}-chk`), ADM_UID, sha256Hex(`${RUN_PREFIX}-fp`), sessA]
        )
      ).rejects.toMatchObject({ code: '23514' });
      await migratorClient.query('ROLLBACK TO SAVEPOINT secret_check');
      await migratorClient.query('RELEASE SAVEPOINT secret_check');
      // F07 residual: RESERVED idempotency record enforces actor, session, action, and request fingerprint in PG16
      const resvKeyHash = sha256Hex(`${RUN_PREFIX}-resv-key`);
      const resvFpHash = sha256Hex(`${RUN_PREFIX}-resv-fp-a`);
      await migratorClient.query(
        `INSERT INTO auth.action_idempotency_keys (
           idempotency_key_hash, actor_user_id, actor_session_id, action_name,
           request_fingerprint_hash, status, response_status, response_body, expires_at
         ) VALUES ($1, $2, $3, 'AUTHORIZE_TRANSFER', $4, 'RESERVED', 200, '{}'::jsonb, now() + interval '1 hour');`,
        [resvKeyHash, ADM_UID, sessA, resvFpHash]
      );

      const badActor = await migratorClient.query<{ res: Record<string, unknown> }>(
        `SELECT auth.internal_claim_idempotency($1, $2, 'AUTHORIZE_TRANSFER', $3, $4) AS res;`,
        [PROC_UID, sessA, resvKeyHash, resvFpHash]
      );
      expect(badActor.rows[0]?.res).toMatchObject({ claimed: false, conflict: true, code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' });

      const badSess = await migratorClient.query<{ res: Record<string, unknown> }>(
        `SELECT auth.internal_claim_idempotency($1, $2, 'AUTHORIZE_TRANSFER', $3, $4) AS res;`,
        [ADM_UID, sessB, resvKeyHash, resvFpHash]
      );
      expect(badSess.rows[0]?.res).toMatchObject({ claimed: false, conflict: true, code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' });

      const badAct = await migratorClient.query<{ res: Record<string, unknown> }>(
        `SELECT auth.internal_claim_idempotency($1, $2, 'REVOKE_SESSION', $3, $4) AS res;`,
        [ADM_UID, sessA, resvKeyHash, resvFpHash]
      );
      expect(badAct.rows[0]?.res).toMatchObject({ claimed: false, conflict: true, code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' });

      const badFp = await migratorClient.query<{ res: Record<string, unknown> }>(
        `SELECT auth.internal_claim_idempotency($1, $2, 'AUTHORIZE_TRANSFER', $3, $4) AS res;`,
        [ADM_UID, sessA, resvKeyHash, sha256Hex(`${RUN_PREFIX}-resv-fp-b`)]
      );
      expect(badFp.rows[0]?.res).toMatchObject({ claimed: false, conflict: true, code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' });

      const sameResv = await migratorClient.query<{ res: Record<string, unknown> }>(
        `SELECT auth.internal_claim_idempotency($1, $2, 'AUTHORIZE_TRANSFER', $3, $4) AS res;`,
        [ADM_UID, sessA, resvKeyHash, resvFpHash]
      );
      expect(sameResv.rows[0]?.res).toMatchObject({ claimed: false, conflict: true, code: 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' });

      await expect(
        migratorClient.query(
          `SELECT auth.internal_complete_idempotency($1, $2, 'REVOKE_SESSION', $3, $4, 200, '{}'::jsonb);`,
          [ADM_UID, sessA, resvKeyHash, resvFpHash]
        )
      ).rejects.toMatchObject({ code: 'P0001' });
    } finally {
      await migratorClient.query('ROLLBACK');
    }
  });

  it('F05/F06/F07: proves PG16 SAS race, atomic transfer hold (no bypass), concurrent ticket consumption, transactional idempotency, CF-02/CF-03 & resolver', async () => {
    const app = buildApp({ config: testEnv, pool: runtimePool, logger: false });
    try {
      // 1. Concurrent login race: SAS on SISWA via uq_auth_sessions_single_active_student; multi-session allowed for staff
      const stuRace = await Promise.all([
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s1-race-1' } }),
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s1-race-2' } }),
      ]);
      expect(stuRace.map((x) => x.statusCode).sort()).toEqual([200, 409]);
      const stuRaceWin = stuRace.find((x) => x.statusCode === 200)!.json();
      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${stuRaceWin.accessToken}` } });

      const procRace = await Promise.all([
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-PROC`, password: 'StaffSyn2026!', role_hint: 'PENGAWAS', device_id: 'pg-proc-1' } }),
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-PROC`, password: 'StaffSyn2026!', role_hint: 'PENGAWAS', device_id: 'pg-proc-2' } }),
      ]);
      expect(procRace.map((x) => x.statusCode).sort()).toEqual([200, 200]);
      const procWin = procRace[0]!.json();

      // Dual-role switch GURU <-> PENGAWAS on same session in PG16
      const sw = await app.inject({
        method: 'POST',
        url: '/api/auth/staff/switch-role',
        headers: { authorization: `Bearer ${procWin.accessToken}` },
        payload: { target_role: 'GURU' },
      });
      expect(sw.statusCode).toBe(200);
      expect(sw.json().role).toBe('GURU');

      const swBack = await app.inject({
        method: 'POST',
        url: '/api/auth/staff/switch-role',
        headers: { authorization: `Bearer ${sw.json().accessToken}` },
        payload: { target_role: 'PENGAWAS' },
      });
      expect(swBack.statusCode).toBe(200);
      const procJwt = swBack.json().accessToken as string;

      // Student 1 & Student 2 login
      const s1 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s1-a' } });
      const s2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU2`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s2-a' } });
      expect(s1.statusCode).toBe(200);
      expect(s2.statusCode).toBe(200);

      // Student 1 changes initial password & verifies session token resolver with real Asia/Jakarta open window
      const s1Chg = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { authorization: `Bearer ${s1.json().accessToken}` },
        payload: { current_password: 'StuSyn2026!', new_password: 'StuNew2026!' },
      });
      expect(s1Chg.statusCode).toBe(200);
      const s1Jwt = s1Chg.json().accessToken as string;
      const s1RefreshOld = s1Chg.json().refreshToken as string;
      const s1SessionOld = s1Chg.json().session.sessionId as string;

      const entryRes = await app.inject({
        method: 'POST',
        url: '/api/auth/student/verify-entry-code',
        headers: { authorization: `Bearer ${s1Jwt}` },
        payload: { session_token: SESI_TOKEN },
      });
      expect(entryRes.statusCode).toBe(200);
      expect(entryRes.json()).toMatchObject({
        authorized: true,
        period_id: periodId,
        sesi_id: SESI_ID,
        paket_id: PAKET_ID,
        ruang_id: R_1A,
        physical_room_id: PR_1,
        can_start_now: true,
        timing_phase: 'OPEN',
      });

      // F11: the authenticated proctor sees the paired group, not another physical room.
      const scoped = await app.inject({
        method: 'GET', url: '/api/auth/sessions/active',
        headers: { authorization: `Bearer ${procJwt}` },
      });
      expect(scoped.statusCode).toBe(200);
      const scopedUsers = (scoped.json().sessions as Array<{ user_id: string }>).map((x) => x.user_id);
      expect(scopedUsers).toContain(STU1_UID);
      expect(scopedUsers).not.toContain(STU2_UID);

      // F07: Concurrent duplicate AUTHORIZE_TRANSFER with SAME Idempotency-Key -> serializes inside PG16, ZERO plaintext secret stored!
      const idemKey = `${RUN_PREFIX}-idem-xfer`;
      const [trA, trB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/auth/sessions/transfer',
          headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': idemKey },
          payload: { target_user_id: STU1_UID, reason: 'Pindah perangkat fisik sama', confirm_action: true, reauth_password: 'StaffSyn2026!' },
        }),
        app.inject({
          method: 'POST',
          url: '/api/auth/sessions/transfer',
          headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': idemKey },
          payload: { target_user_id: STU1_UID, reason: 'Pindah perangkat fisik sama', confirm_action: true, reauth_password: 'StaffSyn2026!' },
        }),
      ]);
      const safeTransferCodes = [trA, trB].map((r) => {
        const code: unknown = r.json().error;
        return typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'NO_ERROR_CODE';
      });
      expect([trA.statusCode, trB.statusCode], `Transfer codes: ${safeTransferCodes.join(', ')}`).toEqual([200, 200]);
      const trBodies = [trA.json(), trB.json()];
      const freshTr = trBodies.find((b) => !b.idempotentReplay)!;
      const replayTr = trBodies.find((b) => b.idempotentReplay === true)!;
      expect(typeof freshTr.transferTicket).toBe('string');
      expect(replayTr.ticketNotReplayed).toBe(true);
      expect(replayTr.transferTicket).toBeUndefined();
      expect(replayTr.transferId).toBe(freshTr.transferId);

      // Verify PG16 action_idempotency_keys has NO plaintext transferTicket
      const dbIdem = await migratorClient.query<{ response_body: Record<string, unknown>; status: string }>(
        `SELECT status, response_body FROM auth.action_idempotency_keys WHERE actor_user_id = $1 ORDER BY created_at DESC LIMIT 1;`,
        [PROC_UID]
      );
      expect(dbIdem.rows[0]?.status).toBe('COMPLETED');
      expect(JSON.stringify(dbIdem.rows[0]?.response_body)).not.toContain(String(freshTr.transferTicket));

      // Reusing same Idempotency-Key with DIFFERENT payload must be rejected 409
      const idemConflict = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': idemKey },
        payload: { target_user_id: STU1_UID, reason: 'Alasan berbeda', confirm_action: true, reauth_password: 'StaffSyn2026!' },
      });
      expect(idemConflict.statusCode).toBe(409);
      expect(idemConflict.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

      // F06: Ordinary login WITHOUT transfer_ticket MUST NOT bypass pending transfer!
      const noTicketLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuNew2026!', role_hint: 'SISWA', device_id: 'attacker-dev' },
      });
      expect(noTicketLogin.statusCode).toBe(409);
      expect(noTicketLogin.json().error).toBe('SUPERVISED_TRANSFER_REQUIRED');

      // Wrong ticket rejected
      const badTicketLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuNew2026!', role_hint: 'SISWA', device_id: 'attacker-dev', transfer_ticket: 'wrong-ticket-000' },
      });
      expect(badTicketLogin.statusCode).toBe(409);
      expect(badTicketLogin.json().error).toBe('INVALID_OR_EXPIRED_TRANSFER_TICKET');

      // Old session fenced in PG16 & refresh rejected
      await expect(
        withVerifiedSessionDbContext(
          runtimePool,
          { userId: STU1_UID, sessionId: s1SessionOld, authVersion: 2, sessionVersion: 1, accountEnv: 'OFFICIAL' },
          async (tx) => tx.query('SELECT 1;')
        )
      ).rejects.toThrow();
      const oldRef = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: s1RefreshOld, device_id: 'pg-s1-a' } });
      expect(oldRef.statusCode).toBe(401);

      // Concurrent consumption race with valid ticket -> strictly 1 wins, 1 rejected
      const [c1, c2] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuNew2026!', role_hint: 'SISWA', device_id: 'pg-s1-new1', transfer_ticket: freshTr.transferTicket } }),
        app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU1`, password: 'StuNew2026!', role_hint: 'SISWA', device_id: 'pg-s1-new2', transfer_ticket: freshTr.transferTicket } }),
      ]);
      expect([c1.statusCode, c2.statusCode].sort()).toEqual([200, 409]);

      // F11: same physical-room proctor can also cancel a supervised hold.
      const holdAgain = await app.inject({
        method: 'POST', url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': `${RUN_PREFIX}-hold-again` },
        payload: { target_user_id: STU1_UID, reason: 'Uji pembatalan satu ruang', confirm_action: true, reauth_password: 'StaffSyn2026!' },
      });
      expect(holdAgain.statusCode).toBe(200);
      const cancelPaired = await app.inject({
        method: 'POST', url: '/api/auth/sessions/transfer/cancel',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': `${RUN_PREFIX}-cancel-paired` },
        payload: { target_user_id: STU1_UID, reason: 'Uji pembatalan satu ruang', confirm_action: true, reauth_password: 'StaffSyn2026!' },
      });
      expect(cancelPaired.statusCode).toBe(200);
      expect(cancelPaired.json()).toMatchObject({ cancelled: true, status: 'CANCELLED' });

      // Proctor CANNOT transfer out-of-room STU2 in PR_2 AND rejected op MUST NOT leave RESERVED idempotency row in PG16
      const rejIdemKey = `${RUN_PREFIX}-pg-rej-key`;
      const badTr = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${procJwt}`, 'idempotency-key': rejIdemKey },
        payload: { target_user_id: STU2_UID, reason: 'Luar ruang', confirm_action: true, reauth_password: 'StaffSyn2026!' },
      });
      expect(badTr.statusCode).toBe(403);
      expect(badTr.json().error).toBe('PROCTOR_OUT_OF_SCOPE');

      const rejHash = sha256Hex(`${PROC_UID}:${rejIdemKey}`);
      const orphanChk = await migratorClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM auth.action_idempotency_keys WHERE idempotency_key_hash = $1;`,
        [rejHash]
      );
      expect(orphanChk.rows[0]?.cnt).toBe(0);

      // CF-02 live PG16 rotation + bounded recovery + replay revocation on STU2
      const rt1 = s2.json().refreshToken as string;
      const ref1 = await app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refresh_token: rt1, device_id: 'pg-s2-a', refresh_request_id: `${RUN_PREFIX}-req` },
      });
      expect(ref1.statusCode, `Refresh HTTP status; code=${String(ref1.statusCode === 200 ? 'OK' : ref1.json().error ?? 'UNKNOWN')}`).toBe(200);
      const checkTokenState = async (oldToken: string, activeToken: string, oldStatus: string) => {
        const state = await migratorClient.query<{ active_count: number; old_matches: boolean; active_matches: boolean }>(
          `SELECT count(*) FILTER (WHERE status = 'ACTIVE')::int AS active_count,
                  count(*) FILTER (WHERE token_hash = $2 AND status = $4)::int = 1 AS old_matches,
                  count(*) FILTER (WHERE token_hash = $3 AND status = 'ACTIVE')::int = 1 AS active_matches
           FROM auth.refresh_tokens WHERE user_id = $1;`,
          [STU2_UID, sha256Hex(oldToken), sha256Hex(activeToken), oldStatus]
        );
        expect(state.rows[0]).toEqual({ active_count: 1, old_matches: true, active_matches: true });
      };
      await checkTokenState(rt1, ref1.json().refreshToken as string, 'ROTATED');

      const recOnce = await app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refresh_token: rt1, device_id: 'pg-s2-a', refresh_request_id: `${RUN_PREFIX}-req` },
      });
      expect(recOnce.statusCode).toBe(200);
      expect(recOnce.json().recovered).toBe(true);
      await checkTokenState(ref1.json().refreshToken as string, recOnce.json().refreshToken as string, 'REVOKED');

      const recTwice = await app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refresh_token: rt1, device_id: 'pg-s2-a', refresh_request_id: `${RUN_PREFIX}-req` },
      });
      expect(recTwice.statusCode).toBe(401);
      expect(recTwice.json().error).toBe('REFRESH_TOKEN_REPLAY_DETECTED');
      const replayState = await migratorClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM auth.refresh_tokens WHERE user_id = $1 AND status = 'ACTIVE';`,
        [STU2_UID]
      );
      expect(replayState.rows[0]?.cnt).toBe(0);

      // F06 PG16 Cancel transfer verification on STU2 via Admin
      const s2Re = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU2`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s2-re' } });
      expect(s2Re.statusCode).toBe(200);
      const admPreCancel = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-ADM`, password: 'AdmSyn2026!', role_hint: 'ADMIN', device_id: 'pg-adm-cancel' } });
      expect(admPreCancel.statusCode).toBe(200);
      const admJwtPre = admPreCancel.json().accessToken as string;
      const trS2 = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${admJwtPre}` },
        payload: { target_user_id: STU2_UID, reason: 'PG16 cancel verification', confirm_action: true, reauth_password: 'AdmSyn2026!' },
      });
      expect(trS2.statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU2`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s2-blocked' } })).statusCode).toBe(409);
      const cancelS2 = await app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer/cancel',
        headers: { authorization: `Bearer ${admJwtPre}` },
        payload: { target_user_id: STU2_UID, reason: 'Release hold in PG16', confirm_action: true, reauth_password: 'AdmSyn2026!' },
      });
      expect(cancelS2.statusCode).toBe(200);
      expect(cancelS2.json()).toMatchObject({ cancelled: true, status: 'CANCELLED' });
      expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${s2Re.json().accessToken}` } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: `${RUN_PREFIX}-STU2`, password: 'StuSyn2026!', role_hint: 'SISWA', device_id: 'pg-s2-after-cancel' } })).statusCode).toBe(200);
      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${admJwtPre}` } });

      // CF-03 Trigger check: Admin logs in -> trigger deactivation emits ADMIN_DEACTIVATED
      const admLog = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: `${RUN_PREFIX}-ADM`, password: 'AdmSyn2026!', role_hint: 'ADMIN', device_id: 'pg-adm-1' },
      });
      expect(admLog.statusCode).toBe(200);

      await migratorClient.query(`UPDATE public.user_roles SET active = FALSE WHERE user_id = $1;`, [ADM_UID]);
      const revRes = await migratorClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM auth.recovery_revocation_events WHERE target_user_id = $1 AND event_type = 'ADMIN_DEACTIVATED';`,
        [ADM_UID]
      );
      expect(revRes.rows[0]?.cnt).toBeGreaterThanOrEqual(1);
      const fencedAdm = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${admLog.json().accessToken}` } });
      expect(fencedAdm.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
