import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPasswordArgon2id } from '../src/auth/password.js';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import { createVerifiedDisposableTestDatabase, dropVerifiedDisposableTestDatabase } from '../src/db/disposableTestDb.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { createRuntimePool } from '../src/db/pool.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL8 F2 (owner decisions SL8-D1..D6, approved 2026-12-01) — native PostgreSQL 16 acceptance suite for ledger step 34 (run-scoped disposable DB,
 * SYNTHETIC fixtures only). Every untrusted action goes through the real HTTP app (student exam flow, gateway REST read, /api/scoring, /api/lcr);
 * only fixtures and fact-reading use mas_migrator. No exam_results row is ever inserted by the suite: every result comes from a real submission.
 *   D1 archived results are hidden from the assigned proctor; assignment / physical-room / role rules and the Admin, Guru, Siswa branches unchanged
 *   D2 published scores are excluded from planning AND from a resumed batch (the step-34 correction)
 *   D3 an option-meaning change is never reinterpreted; no automatic bonus
 *   D4 FULL_ITEM_CREDIT_ALL_ASSIGNED from the actual per-attempt evidence (correct / incorrect / unanswered), never above the maximum, idempotent
 *   D5 weights and denominators immutable through live correction, reassessment and bonus; D6 package-wide reassessment
 * SL9 time-independent fixtures: every session is anchored on the database now() through the duration branch (valid across WIB midnight), so the
 * suite runs at any time of day; a missing prerequisite is a FAILURE, never a skip.
 */
const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

const dbHost = process.env.MAS_DB_HOST ?? '127.0.0.1';
const dbPort = Number(process.env.MAS_DB_PORT ?? ISOLATED_SL2_DB_PORT);
const RUN_HEX = crypto.randomBytes(3).toString('hex').toUpperCase();
const P = `SL8F2-SYN-${RUN_HEX}`;
const LOWER = P.toLowerCase();
const PASS_STU = 'StuSl8F2#2026!';
const PASS_STAFF = 'StaffSl8F2#2026!';
const STAFF_KEYS = ['ADM', 'G_MTK', 'G_BIO', 'PROC_A', 'PROC_PHY', 'PROC_B', 'PROC_REV', 'PROC_ARC'] as const;
const STU_KEYS = ['STU1', 'STU2', 'STU3', 'STU4', 'STU5', 'STU6', 'STU7'] as const;
type StaffKey = (typeof STAFF_KEYS)[number];
type StuKey = (typeof STU_KEYS)[number];
type Key = StaffKey | StuKey;
const ALL_KEYS: readonly Key[] = [...STAFF_KEYS, ...STU_KEYS];
const U = Object.fromEntries(ALL_KEYS.map((k) => [k, crypto.randomUUID()])) as Record<Key, string>;
const ID = (k: Key) => `${P}-${k}`;
const ROLE: Record<Key, 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA'> = {
  ADM: 'ADMIN', G_MTK: 'GURU', G_BIO: 'GURU', PROC_A: 'PENGAWAS', PROC_PHY: 'PENGAWAS', PROC_B: 'PENGAWAS', PROC_REV: 'PENGAWAS', PROC_ARC: 'PENGAWAS',
  STU1: 'SISWA', STU2: 'SISWA', STU3: 'SISWA', STU4: 'SISWA', STU5: 'SISWA', STU6: 'SISWA', STU7: 'SISWA',
};
const PR = `${P}-PR`;
const R_A = `${P}-RA`;
const R_B = `${P}-RB`;
// One session and one package per scenario family (attempts are unique per session/package/student; sessions are taken sequentially).
const SESSIONS = ['A', 'B', 'P', 'O', 'M'] as const;
type SKey = (typeof SESSIONS)[number];
const SESI = (s: SKey) => `${P}-SESI-${s}`;
const SESI_TOKEN = (s: SKey) => `F2${SESSIONS.indexOf(s) + 1}${RUN_HEX}`;
const PKG = (s: SKey) => `${P}-PKG-${s}`;
// A: main (weights 10/20/30), B: resumed-batch publication (D2), P: published from the start, O: another package (not assigned Q2 of A), M: option meaning (D3)
const QUESTIONS: Record<SKey, Array<[string, string, number]>> = {
  A: [['Q1', 'A', 10], ['Q2', 'B', 20], ['Q3', 'C', 30]],
  B: [['Q1', 'A', 10], ['Q2', 'B', 10]],
  P: [['Q1', 'A', 10]],
  O: [['Q1', 'A', 10]],
  M: [['Q1', 'A', 10]],
};
const PARTICIPANTS: Record<SKey, StuKey[]> = { A: ['STU1', 'STU2', 'STU3', 'STU7'], B: ['STU1', 'STU2'], P: ['STU4'], O: ['STU4'], M: ['STU5', 'STU6'] };

interface Res {
  statusCode: number;
  body: string;
  json: () => Record<string, unknown>;
}
type App = ReturnType<typeof buildApp>;
type Row = Record<string, unknown>;
const answer = (idSoal: string, value: string, revision: number) => ({ id_soal: idSoal, answer_json: { type: 'PG', value }, legacy_answer: value, is_doubt: false, revision, source: 'CLIENT_AUTOSAVE' });

describe('SL8 F2 PostgreSQL 16 native suite — archived-result RLS (D1) and owner-approved academic policy (D2..D6)', () => {
  let createdDb: Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>> | undefined;
  let migrator: PgClient | undefined;
  let pool: PgPool | undefined;
  let env: ReturnType<typeof validateEnv> | undefined;
  let periodId = '';
  let flowDone = false;
  const appFor = (): App => buildApp({ config: env!, pool: pool!, logger: false, mediaStore: null, realtime: { notifications: false } });
  const tokens = new Map<Key, string>();
  const att: Partial<Record<string, string>> = {};
  const attKey = (s: SKey, k: StuKey) => `${s}:${k}`;

  async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}, payload?: Record<string, unknown>): Promise<Res> {
    const app = appFor();
    try {
      return (await app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) })) as unknown as Res;
    } finally {
      await app.close();
    }
  }
  async function tok(key: Key): Promise<string> {
    const cached = tokens.get(key);
    if (cached) return cached;
    const res = await call('POST', '/api/auth/login', {}, { identifier: ID(key), password: ROLE[key] === 'SISWA' ? PASS_STU : PASS_STAFF, role_hint: ROLE[key], device_id: `sl8f2-${key.toLowerCase()}-${RUN_HEX.toLowerCase()}` });
    expect(res.statusCode, `login ${key}`).toBe(200);
    const t = res.json().accessToken as string;
    tokens.set(key, t);
    return t;
  }
  const bearer = async (key: Key) => ({ authorization: `Bearer ${await tok(key)}` });
  const acx = async (key: Key, idem: string, reauth?: string) => ({ ...(await bearer(key)), 'x-action-confirmed': 'true', 'idempotency-key': `${P}-${idem}`, ...(reauth !== undefined ? { 'x-reauth-password': reauth } : {}) });
  const rpc = async (key: Key, name: string, payload: Record<string, unknown>) => call('POST', `/api/database/rpc/${name}`, await bearer(key), payload);
  const nonce = () => `sl8f2-${crypto.randomBytes(16).toString('hex')}`;

  async function fixture(label: string, sql: string, values: unknown[]): Promise<number> {
    await migrator!.query('BEGIN');
    try {
      await migrator!.query(`SELECT set_config('lock_timeout', '5000ms', true), set_config('statement_timeout', '20000ms', true);`);
      const r = await migrator!.query(sql, values);
      await migrator!.query('COMMIT');
      return r.rowCount ?? 0;
    } catch (err) {
      await migrator!.query('ROLLBACK').catch(() => undefined);
      throw new Error(`fixture ${label} failed: ${(err as Error).message.slice(0, 200)}`, { cause: err });
    }
  }
  const result = async (attemptId: string) =>
    (await migrator!.query<{ id: string; id_hasil: string; nilai: string; b: number; s: number; k: number; archived: boolean }>(
      `SELECT id::text AS id, id_hasil, nilai::text AS nilai, jumlah_benar AS b, jumlah_salah AS s, tidak_dijawab AS k, archived_at IS NOT NULL AS archived FROM public.exam_results WHERE attempt_id = $1::uuid;`,
      [attemptId]
    )).rows;
  const score = async (attemptId: string) => {
    const r = (await result(attemptId))[0]!;
    return { nilai: r.nilai, b: r.b, s: r.s, k: r.k };
  };
  const versions = async (attemptId: string) =>
    (await migrator!.query<{ v: number; src: string; nilai: string; total: string }>(
      `SELECT version_no AS v, source AS src, nilai::text AS nilai, total_points::text AS total FROM public.exam_result_score_versions WHERE attempt_id = $1::uuid ORDER BY version_no;`,
      [attemptId]
    )).rows;
  /** Digest of what D4/D5 must never change: answers, grading evidence (incl. original weights), question weights and keys of a package. */
  const immutableDigest = async (s: SKey) =>
    (await migrator!.query<{ d: string }>(
      `SELECT md5(
         coalesce((SELECT string_agg(a::text, '|' ORDER BY a.attempt_id::text, a.id_soal) FROM public.exam_answers a JOIN public.exam_attempts ea ON ea.id = a.attempt_id WHERE ea.paket_id = $1), '') || '#' ||
         coalesce((SELECT string_agg(e::text, '|' ORDER BY e.attempt_id::text, e.id_soal) FROM public.exam_result_item_evidence e WHERE e.paket_id = $1), '') || '#' ||
         coalesce((SELECT string_agg(q.id_soal || ':' || q.poin::text, '|' ORDER BY q.id_soal) FROM public.questions q WHERE q.paket_id = $1), '')) AS d;`,
      [PKG(s)]
    )).rows[0]!.d;
  const resultsDigest = async (s: SKey) =>
    (await migrator!.query<{ d: string; n: number }>(
      `SELECT md5(coalesce(string_agg(r::text, '|' ORDER BY r.id::text), '')) AS d, count(*)::int AS n FROM public.exam_results r WHERE r.paket_id = $1;`,
      [PKG(s)]
    )).rows[0]!;
  const rowOf = (j: Row, attemptId: string) => ((j.rows as Row[] | undefined) ?? []).find((r) => r.attempt_id === attemptId) ?? {};

  /** The approved student flow: resolve token -> start (32+ char nonce) -> questions -> autosave -> submit twice (idempotent). */
  async function takeExam(s: SKey, stu: StuKey, answers: Record<string, string | null>): Promise<string> {
    const rs = await rpc(stu, 'rpc_resolve_student_session_token', { p_session_token: SESI_TOKEN(s) });
    expect(rs.statusCode, `resolve ${s}/${stu}`).toBe(200);
    const continuity = nonce();
    const st = await rpc(stu, 'rpc_start_official_exam', {
      p_sesi_id: SESI(s), p_paket_id: PKG(s), p_session_token: SESI_TOKEN(s),
      p_continuity_nonce: continuity, p_identity_confirmed: true,
    });
    expect(st.statusCode, `start ${s}/${stu}`).toBe(200);
    expect(st.json().allowed).toBe(true);
    const id = String(st.json().attempt_id);
    const q = await rpc(stu, 'rpc_get_attempt_questions', { p_attempt_id: id });
    expect(q.statusCode).toBe(200);
    expect(((q.json().questions as Row[]) ?? []).map((x) => x.id_soal).sort()).toEqual(QUESTIONS[s].map(([soal]) => soal).sort());
    const device = ['sl8f2', stu.toLowerCase(), RUN_HEX.toLowerCase()].join('-');
    const writer = await rpc(stu, 'rpc_claim_exam_writer_lease', {
      p_attempt_id: id, p_tab_id: 'sl8f2-fixture', p_continuity_nonce: continuity, p_expected_reset_count: 0, p_device_id: device,
    });
    expect(writer.statusCode).toBe(200);
    expect(writer.json().claimed).toBe(true);
    const ownership = { p_continuity_nonce: continuity, p_expected_reset_count: 0, p_writer_lease_epoch: writer.json().writer_lease_epoch };
    for (const [soal, value] of Object.entries(answers)) {
      if (value === null) continue;
      const sv = await rpc(stu, 'rpc_save_answer_batch', { p_attempt_id: id, p_answers: [answer(soal, value, 1)], ...ownership, p_operation_id: crypto.randomUUID() });
      expect(sv.statusCode).toBe(200);
      expect(sv.json().saved).toBe(true);
    }
    const submission = { p_attempt_id: id, p_final_answers: [], p_status: 'SELESAI', ...ownership, p_operation_id: crypto.randomUUID() };
    for (let i = 0; i < 2; i += 1) expect((await rpc(stu, 'rpc_submit_exam_attempt', submission)).statusCode).toBe(200);
    expect(await result(id)).toHaveLength(1);
    att[attKey(s, stu)] = id;
    return id;
  }
  const A = (s: SKey, k: StuKey) => att[attKey(s, k)]!;

  // scoring / LCR through the supported routes
  const preview = async (key: Key, s: SKey) => call('GET', `/api/scoring/reassessment/preview?paket_id=${PKG(s)}`, await bearer(key));
  const execute = async (key: Key, s: SKey, idem: string, sha: string, maxItems?: number, reauth: string | undefined = PASS_STAFF) =>
    call('POST', '/api/scoring/reassessment/execute', await acx(key, idem, reauth), { paket_id: PKG(s), expected_preview_sha256: sha, reason: 'Penilaian ulang SL8 F2', ...(maxItems ? { max_items: maxItems } : {}) });
  const bonusPreview = async (key: Key, s: SKey, soal: string[]) => call('POST', '/api/scoring/bonus/preview', await bearer(key), { paket_id: PKG(s), id_soal: soal, action: 'GRANT' });
  const bonusCommit = async (key: Key, s: SKey, soal: string[], idem: string, sha: string, headers?: Record<string, string>) =>
    call('POST', '/api/scoring/bonus/commit', headers ?? (await acx(key, idem, PASS_STAFF)), { paket_id: PKG(s), id_soal: soal, action: 'GRANT', expected_preview_sha256: sha, reason: 'Soal dinyatakan tidak valid' });
  async function lcr(s: SKey, soal: string, changes: Record<string, unknown>, idem: string, semantics?: Record<string, string>): Promise<Res> {
    const st = await call('GET', `/api/lcr/questions/state?paket_id=${PKG(s)}&id_soal=${soal}`, await bearer('G_MTK'));
    expect(st.statusCode).toBe(200);
    return call('POST', '/api/lcr/questions/revise', await acx('G_MTK', idem, PASS_STAFF), {
      paket_id: PKG(s), id_soal: soal, expected_content_sha256: String(st.json().content_sha256), changes, ...(semantics ? { option_semantics: semantics } : {}), reason: 'Koreksi pasca-ujian SL8 F2',
    });
  }
  const visible = async (key: Key, idHasil: string) => {
    const r = await call('GET', `/api/database/records/exam_results?select=id_hasil&id_hasil=eq.${encodeURIComponent(idHasil)}`, await bearer(key));
    expect(r.statusCode, `REST read ${key}`).toBe(200);
    return (JSON.parse(r.body) as unknown[]).length;
  };

  beforeAll(async () => {
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD;
    const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;
    expect(bootstrapPassword && migratorPassword && runtimePassword && maintenancePassword).toBeTruthy();

    createdDb = await createVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: bootstrapPassword! });
    const migRun = await runStandaloneMigrations({
      host: dbHost,
      port: dbPort,
      database: createdDb.databaseName,
      bootstrapPassword: bootstrapPassword!,
      migratorPassword: migratorPassword!,
      runtimePassword: runtimePassword!,
      maintenancePassword: maintenancePassword!,
      migrationsDir: path.join(repoRoot, 'migrations'),
      standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
      manifest: APPROVED_MIGRATION_MANIFEST,
      allowInitialBootstrap: true,
      clusterProvider: createdDb.clusterProvider,
      ...(createdDb.dockerCluster ? { dockerCluster: createdDb.dockerCluster } : {}),
      ...(createdDb.nativeCluster ? { nativeCluster: createdDb.nativeCluster } : {}),
      log: () => undefined,
    });
    expect(migRun.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);

    env = validateEnv({
      ...process.env,
      NODE_ENV: 'test',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: '3109',
      MAS_DB_HOST: dbHost,
      MAS_DB_PORT: String(dbPort),
      MAS_DB_NAME: createdDb.databaseName,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: runtimePassword!,
      MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_BOOTSTRAP_SECRET: 'DISABLED',
    });
    pool = createRuntimePool(env.db);
    migrator = new Client({ host: dbHost, port: dbPort, database: createdDb.databaseName, user: 'mas_migrator', password: migratorPassword! });
    await migrator.connect();
    const ledger = await migrator.query<{ n: number; last: string }>(`SELECT count(*)::int AS n, max(migration_name) FILTER (WHERE seq_no = 34) AS last FROM mas_meta.schema_migrations;`);
    expect(ledger.rows[0]!.n).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(ledger.rows[0]!.last).toBe('0014_sl8_f2_owner_approved_archived_result_rls_and_published_score_guard.sql');

    const stuHash = await hashPasswordArgon2id(PASS_STU);
    const staffHash = await hashPasswordArgon2id(PASS_STAFF);
    await migrator.query('BEGIN');
    try {
      periodId = (await migrator.query<{ period_id: string }>(`SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`)).rows[0]!.period_id;
      for (const k of ALL_KEYS) {
        await migrator.query(
          `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env)
           VALUES ($1, $2, TRUE, jsonb_build_object('name', $3::text, 'username', $4::text), $5, 'argon2id', 1, 'OFFICIAL');`,
          [U[k], `sl8f2.${k.toLowerCase()}.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `Sintetis ${k}`, `${LOWER}_${k.toLowerCase()}`, ROLE[k] === 'SISWA' ? stuHash : staffHash]
        );
        await migrator.query(`INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, $2, $3, TRUE, FALSE);`, [U[k], ROLE[k], ID(k)]);
      }
      await migrator.query(
        `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, kapasitas_status, status)
         VALUES ($1, $2, $3, $1, 'Ruang Fisik SL8F2', 36, 'ADMIN_VERIFIED', 'AKTIF');`,
        [PR, periodId, 700000 + (Number.parseInt(RUN_HEX, 16) % 200000)]
      );
      await migrator.query(
        `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
         VALUES ($1, $1, 'Ruang SL8F2-A', 18, $3, $4, 'A', 'AKTIF'), ($2, $2, 'Ruang SL8F2-B', 18, $3, $4, 'B', 'AKTIF');`,
        [R_A, R_B, PR, periodId]
      );
      await migrator.query(`UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;`, [R_A, R_B, PR]);
      const staff: Array<[StaffKey, boolean, boolean, string[]]> = [
        ['G_MTK', true, false, ['MTK']],
        ['G_BIO', true, false, ['BIO']],
        ['PROC_A', false, true, []],
        ['PROC_PHY', false, true, []],
        ['PROC_B', false, true, []],
        ['PROC_REV', false, true, []],
        ['PROC_ARC', false, true, []],
      ];
      for (const [k, teacher, proctor, mapel] of staff) {
        await migrator.query(
          `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
           VALUES ($1, $2, $3, $4, 'AKTIF', 'ACTIVE', $5, $6, $7::text[]);`,
          [U[k], ID(k), `Staf ${k}`, `${LOWER}_${k.toLowerCase()}`, teacher, proctor, mapel]
        );
      }
      for (const k of STU_KEYS) {
        await migrator.query(
          `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
           VALUES ($1, $2, $3, $4, 'X-SL8F2', $5, 'AKTIF', 'ACTIVE', $6, $7);`,
          [U[k], ID(k), `${P}-NIS-${k}`, `Siswa ${k}`, `${LOWER}_${k.toLowerCase()}`, R_A, PR]
        );
      }
      // every session is OPEN at any time of day (time-independent fixture): official start 3 min ago through the duration branch (jam_selesai =
      // jam_mulai: official end = start + 90 min, valid across WIB midnight); the session window itself is not under test in this suite
      for (const s of SESSIONS) {
        await migrator.query(
          `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
           VALUES ($1, $1, 'Sesi SL8F2',
            ((now() - interval '180 seconds') AT TIME ZONE 'Asia/Jakarta')::date,
            ((now() - interval '180 seconds') AT TIME ZONE 'Asia/Jakarta')::time(0),
            ((now() - interval '180 seconds') AT TIME ZONE 'Asia/Jakarta')::time(0),
            90, $2, FALSE, 'AKTIF', $3);`,
          [SESI(s), SESI_TOKEN(s), periodId]
        );
        await migrator.query(
          `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade)
           VALUES ($1, $2, 'MTK', 'SL8F2', 90, 'OFFICIAL', $3, 'AKTIF', NULL, $4, 'X');`,
          [PKG(s), `MTK SL8F2 ${s}`, s === 'P', periodId]
        );
        const pk = (await migrator.query<{ id: string }>(`SELECT id FROM public.question_packages WHERE paket_id = $1;`, [PKG(s)])).rows[0]!.id;
        for (const [i, [soal, key, poin]] of QUESTIONS[s].entries()) {
          await migrator.query(
            `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status)
             VALUES ($1, $2, $3, $4, 'PG', $5, 'satu', 'dua', 'tiga', 'empat', $6, $7, 'AKTIF');`,
            [pk, PKG(s), soal, i + 1, `<p>Soal ${soal}</p>`, key, poin]
          );
        }
        for (const k of PARTICIPANTS[s]) {
          await migrator.query(
            `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
             VALUES ($1, $2, $3, $4, 'MTK', $5, 'AKTIF', 'AKTIF', $6);`,
            [`${P}-PST-${s}-${k}`, SESI(s), ID(k), PKG(s), R_A, periodId]
          );
        }
      }
      // proctor assignments for session A: A = the attempt's room, PHY = the other group room of the SAME physical room and period,
      // REV = revoked (NONAKTIF), ARC = archived; B has no assignment in session A at all
      const asg: Array<[StaffKey, string]> = [['PROC_A', R_A], ['PROC_PHY', R_B], ['PROC_REV', R_A], ['PROC_ARC', R_A]];
      for (const [k, room] of asg) {
        await migrator.query(
          `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id) VALUES ($1, $2, $3, $4, 'AKTIF', $5);`,
          [`${P}-ASG-${k}`, SESI('A'), ID(k), room, periodId]
        );
      }
      await migrator.query(`UPDATE public.proctor_session_assignments SET status = 'NONAKTIF' WHERE id_penugasan = $1;`, [`${P}-ASG-PROC_REV`]);
      await migrator.query(`UPDATE public.proctor_session_assignments SET archived_previous_status = status, archived_at = now() WHERE id_penugasan = $1;`, [`${P}-ASG-PROC_ARC`]);
      await migrator.query('COMMIT');
    } catch (err) {
      await migrator.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
    for (const k of ALL_KEYS) await tok(k); // every account logs in exactly once (single active session)
  }, 180_000);

  afterAll(async () => {
    const failures: string[] = [];
    if (pool && env) {
      for (const [key, t] of tokens) {
        try {
          const r = await call('POST', '/api/auth/logout', { authorization: `Bearer ${t}` });
          if (r.statusCode !== 200 && r.statusCode !== 401) failures.push(`logout ${key} ${r.statusCode}`);
        } catch (err) {
          failures.push(`logout ${key} ${(err as Error).message}`);
        }
      }
    }
    for (const [label, fn] of [
      ['migrator end', async () => migrator?.end()],
      ['pool end', async () => pool?.end()],
    ] as const) {
      try {
        await fn();
      } catch (err) {
        failures.push(`${label}: ${(err as Error).message}`);
      }
    }
    if (createdDb) {
      try {
        await dropVerifiedDisposableTestDatabase({
          host: dbHost,
          port: dbPort,
          bootstrapPassword: process.env.MAS_PG_BOOTSTRAP_PASSWORD ?? '',
          databaseName: createdDb.databaseName,
          clusterProvider: createdDb.clusterProvider,
          ...(createdDb.dockerCluster ? { dockerCluster: createdDb.dockerCluster } : {}),
          ...(createdDb.nativeCluster ? { nativeCluster: createdDb.nativeCluster } : {}),
        });
      } catch (err) {
        failures.push(`drop disposable DB: ${(err as Error).message}`);
      }
    }
    if (failures.length > 0) throw new Error(`SL8 F2 PG suite cleanup failed: ${failures.join(' | ')}`);
  }, 60_000);

  it('SL8F2-PG-00: ledger 34 is live - the proctor branch hides archived rows and the batch applier guards published scores', async () => {
    const pol = await migrator!.query<{ q: string }>(`SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polrelid = 'public.exam_results'::regclass AND polname = 'exam_results_select_policy';`);
    expect(pol.rows).toHaveLength(1);
    expect(pol.rows[0]!.q.match(/archived_at IS NULL/g)?.length).toBe(3);
    const fn = await migrator!.query<{ d: string }>(`SELECT pg_get_functiondef('public._sl5_scoring_apply_batch(uuid,integer)'::regprocedure) AS d;`);
    expect(fn.rows[0]!.d.match(/show_score_after_submit/g)?.length).toBe(2);
  });

  it('SL8F2-PG-01: rehearsal fixtures come ONLY from the approved student flow (correct, incorrect, unanswered, never started)', async () => {
    // proven eligibility on the DATABASE clock: every session takes the duration branch and stays open for at least 30 more minutes
    const open = await migrator!.query<{ n: number; open: number }>(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE jam_selesai = jam_mulai AND now() >= ((tanggal + jam_mulai) AT TIME ZONE 'Asia/Jakarta')
                                 AND now() + interval '30 minutes' < ((tanggal + jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => durasi_menit))::int AS open
       FROM public.exam_sessions WHERE sesi_id = ANY($1::text[]);`,
      [SESSIONS.map((s) => SESI(s))]
    );
    expect(open.rows[0]).toEqual({ n: SESSIONS.length, open: SESSIONS.length });
    await takeExam('A', 'STU1', { Q1: 'A', Q2: 'B', Q3: 'C' }); // all correct
    await takeExam('A', 'STU2', { Q1: 'A', Q2: 'A', Q3: null }); // Q2 incorrect, Q3 unanswered
    await takeExam('A', 'STU3', { Q1: 'B', Q2: null, Q3: 'C' }); // Q1 incorrect, Q2 unanswered
    await takeExam('B', 'STU1', { Q1: 'A', Q2: 'B' });
    await takeExam('B', 'STU2', { Q1: 'A', Q2: 'A' });
    await takeExam('P', 'STU4', { Q1: 'B' }); // published package
    await takeExam('O', 'STU4', { Q1: 'B' }); // another package: never assigned Q2 of package A
    await takeExam('M', 'STU5', { Q1: 'A' });
    await takeExam('M', 'STU6', { Q1: 'B' });
    expect(await score(A('A', 'STU1'))).toEqual({ nilai: '100.00', b: 3, s: 0, k: 0 });
    expect(await score(A('A', 'STU2'))).toEqual({ nilai: '16.67', b: 1, s: 1, k: 1 });
    expect(await score(A('A', 'STU3'))).toEqual({ nilai: '50.00', b: 1, s: 1, k: 1 });
    for (const k of ['STU1', 'STU2', 'STU3'] as const) {
      expect(await versions(A('A', k))).toHaveLength(1);
      const ev = await migrator!.query<{ n: number; total: string }>(`SELECT count(*)::int AS n, sum(poin)::text AS total FROM public.exam_result_item_evidence WHERE attempt_id = $1::uuid;`, [A('A', k)]);
      expect(ev.rows[0]).toEqual({ n: 3, total: '60.00' }); // every assigned item has evidence with its ORIGINAL weight
    }
    expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_attempts WHERE id_siswa = $1;`, [ID('STU7')])).rows[0]!.n).toBe(0);
    flowDone = true;
  }, 120_000);

  it('SL8F2-PG-02 (D1): the assigned proctor reads the unarchived result but NOT the archived one; invalid assignments never authorize; other roles unchanged', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    const r1 = (await result(A('A', 'STU1')))[0]!;
    const pub = (await result(A('P', 'STU4')))[0]!;
    const inSessionA = (await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_results WHERE sesi_id = $1 AND archived_at IS NULL;`, [SESI('A')])).rows[0]!.n;
    expect(inSessionA).toBe(3); // zero fixture rows can never satisfy this probe
    const before: Record<string, number> = {};
    for (const k of ['PROC_A', 'PROC_PHY', 'PROC_B', 'PROC_REV', 'PROC_ARC', 'ADM', 'G_MTK', 'G_BIO', 'STU1'] as const) before[k] = await visible(k, r1.id_hasil);
    expect(before).toEqual({ PROC_A: 1, PROC_PHY: 1, PROC_B: 0, PROC_REV: 0, PROC_ARC: 0, ADM: 1, G_MTK: 1, G_BIO: 0, STU1: 0 });
    expect(await visible('STU4', pub.id_hasil)).toBe(1); // student branch (published score) unchanged
    // explicitly isolated, reversible fixture: no approved RPC archives exam_results; ONLY this synthetic result is archived and restored
    expect(await fixture('archive one result', `UPDATE public.exam_results SET archived_at = now() WHERE id = $1::uuid AND archived_at IS NULL;`, [r1.id])).toBe(1);
    try {
      const after: Record<string, number> = {};
      for (const k of ['PROC_A', 'PROC_PHY', 'PROC_B', 'PROC_REV', 'PROC_ARC', 'ADM', 'G_MTK', 'G_BIO', 'STU1'] as const) after[k] = await visible(k, r1.id_hasil);
      // D1: archived -> hidden from every proctor (also the physical-room one); Admin keeps full access; Guru/Siswa unchanged (already archived-filtered)
      expect(after).toEqual({ PROC_A: 0, PROC_PHY: 0, PROC_B: 0, PROC_REV: 0, PROC_ARC: 0, ADM: 1, G_MTK: 0, G_BIO: 0, STU1: 0 });
      // the unarchived sibling in the same session/room stays visible to the assigned proctor (the change only removes archived rows)
      expect(await visible('PROC_A', (await result(A('A', 'STU2')))[0]!.id_hasil)).toBe(1);
    } finally {
      await fixture('restore archived result', `UPDATE public.exam_results SET archived_at = NULL WHERE id = $1::uuid;`, [r1.id]);
    }
    expect((await result(A('A', 'STU1')))[0]!.archived).toBe(false);
    expect(await visible('PROC_A', r1.id_hasil)).toBe(1);
  });

  it('SL8F2-PG-03 (D2, D4, D6): bonus preview is read-only; unauthorized teacher, proctor and student are rejected; confirmation and re-authentication are required', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    const h0 = await resultsDigest('A');
    const i0 = await immutableDigest('A');
    const bp = await bonusPreview('G_MTK', 'A', ['Q2']);
    expect(bp.statusCode).toBe(200);
    expect(bp.json()).toMatchObject({ ok: true, read_only: true, results_modified: false, bonus_policy: 'FULL_ITEM_CREDIT_ALL_ASSIGNED' });
    expect(bp.json().summary).toMatchObject({ finalized_results: 3, executable_changes: 2, increased: 2, decreased: 0, unchanged: 1 });
    expect(rowOf(bp.json(), A('A', 'STU1'))).toMatchObject({ classification: 'UNCHANGED', proposed: { nilai: 100 } }); // correct answer: never above the maximum
    expect(rowOf(bp.json(), A('A', 'STU2'))).toMatchObject({ classification: 'CHANGED', direction: 'INCREASED', proposed: { nilai: 50, jumlah_benar: 1, jumlah_salah: 1, tidak_dijawab: 1, total_points: 60 } });
    expect(rowOf(bp.json(), A('A', 'STU3'))).toMatchObject({ classification: 'CHANGED', direction: 'INCREASED', proposed: { nilai: 83.33, tidak_dijawab: 1, total_points: 60 } });
    expect(await resultsDigest('A')).toEqual(h0);
    const sha = String(bp.json().preview_sha256);
    // unauthorized mutation: another subject's teacher, a proctor, a student, the direct RPC
    for (const [k, code] of [['G_BIO', 'SCORING_SUBJECT_FORBIDDEN'], ['PROC_A', 'SCORING_SUBJECT_FORBIDDEN'], ['STU2', 'FORBIDDEN_ROLE']] as const) {
      const r = await bonusCommit(k, 'A', ['Q2'], `deny-${k}`, sha, { ...(await acx(k, `deny-${k}`, ROLE[k] === 'SISWA' ? PASS_STU : PASS_STAFF)) });
      expect(r.statusCode, k).toBe(403);
      expect(r.json().code).toBe(code);
    }
    const direct = await rpc('G_MTK', 'rpc_sl5_bonus_commit', { p_paket_id: PKG('A'), p_id_soal: ['Q2'], p_action: 'GRANT', p_expected_preview_sha256: sha, p_reason: 'x', p_max_items: 10 });
    expect(direct.statusCode).toBe(403);
    expect(direct.json().code).toBe('FORBIDDEN_RPC');
    // explicit confirmation, then re-authentication (a stale re-authentication window and a wrong password are both refused)
    const noConfirm = await bonusCommit('G_MTK', 'A', ['Q2'], 'nc', sha, { ...(await bearer('G_MTK')), 'idempotency-key': `${P}-nc`, 'x-reauth-password': PASS_STAFF });
    expect([noConfirm.statusCode, noConfirm.json().code]).toEqual([428, 'CONFIRMATION_REQUIRED']);
    await fixture('age the re-authentication window', `UPDATE auth.sessions SET last_reauth_at = now() - interval '2 hours' WHERE user_id = $1::uuid AND revoked_at IS NULL;`, [U.G_MTK]);
    const stale = await bonusCommit('G_MTK', 'A', ['Q2'], 'stale', sha, { ...(await bearer('G_MTK')), 'x-action-confirmed': 'true', 'idempotency-key': `${P}-stale` });
    expect([stale.statusCode, stale.json().code]).toEqual([428, 'REAUTH_REQUIRED']);
    const wrong = await bonusCommit('G_MTK', 'A', ['Q2'], 'wrong', sha, { ...(await acx('G_MTK', 'wrong', 'not-the-password-SL8F2')) });
    expect([wrong.statusCode, wrong.json().code]).toEqual([401, 'INVALID_CURRENT_PASSWORD']);
    expect(await resultsDigest('A')).toEqual(h0);
    expect(await immutableDigest('A')).toBe(i0);
    expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.question_bonus_decisions WHERE paket_id = $1;`, [PKG('A')])).rows[0]!.n).toBe(0);
  });

  it('SL8F2-PG-04 (D4, D5): FULL_ITEM_CREDIT_ALL_ASSIGNED - full original credit for incorrect and unanswered assigned items, no change for a correct one or an unassigned attempt, idempotent, versioned', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    const i0 = await immutableDigest('A');
    const other0 = await score(A('O', 'STU4'));
    const nA = (await resultsDigest('A')).n;
    const sha = String((await bonusPreview('G_MTK', 'A', ['Q2'])).json().preview_sha256);
    const c1 = await bonusCommit('G_MTK', 'A', ['Q2'], 'grant-q2', sha);
    expect(c1.statusCode).toBe(200);
    expect(c1.json()).toMatchObject({ ok: true, run_kind: 'BONUS_GRANT', status: 'COMPLETED', total_items: 2, applied_items: 2, pending_items: 0, increased: 2, decreased: 0, bonus_policy: 'FULL_ITEM_CREDIT_ALL_ASSIGNED' });
    expect(await score(A('A', 'STU1'))).toEqual({ nilai: '100.00', b: 3, s: 0, k: 0 }); // correct: unchanged, never above 100
    expect(await score(A('A', 'STU2'))).toEqual({ nilai: '50.00', b: 1, s: 1, k: 1 }); // incorrect -> full credit; status stays truthful
    expect(await score(A('A', 'STU3'))).toEqual({ nilai: '83.33', b: 1, s: 1, k: 1 }); // unanswered -> full credit
    expect(await score(A('O', 'STU4'))).toEqual(other0); // an attempt that was never assigned the question
    expect((await resultsDigest('A')).n).toBe(nA); // no fabricated result (STU7 never started)
    expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_results WHERE id_siswa = $1;`, [ID('STU7')])).rows[0]!.n).toBe(0);
    expect(await versions(A('A', 'STU2'))).toEqual([
      { v: 1, src: 'ORIGINAL_GRADING', nilai: '16.67', total: '60.0000' },
      { v: 2, src: 'REASSESSMENT', nilai: '50.00', total: '60.0000' },
    ]);
    expect(await versions(A('A', 'STU1'))).toHaveLength(1);
    expect(await immutableDigest('A')).toBe(i0); // answers, grading evidence, weights and denominators untouched
    // idempotency and duplicate prevention
    expect((await bonusCommit('G_MTK', 'A', ['Q2'], 'grant-q2', sha)).json()).toMatchObject({ idempotentReplay: true });
    expect((await bonusCommit('G_MTK', 'A', ['Q2'], 'grant-q2-again', sha)).json()).toMatchObject({ idempotent_replay: true, run_id: c1.json().run_id });
    const again = await bonusPreview('G_MTK', 'A', ['Q2']);
    expect([again.statusCode, again.json().code]).toEqual([409, 'BONUS_ALREADY_GRANTED']);
    expect(await versions(A('A', 'STU2'))).toHaveLength(2);
    const hist = await call('GET', `/api/scoring/results/${(await result(A('A', 'STU2')))[0]!.id}/versions`, await bearer('G_MTK'));
    expect(hist.statusCode).toBe(200);
    expect((hist.json().versions as Row[]).map((v) => v.version_no)).toEqual([1, 2]);
  });

  it('SL8F2-PG-05 (D5, D6): a score-changing package-wide reassessment after an answer-key correction; weights cannot be revised', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    const weight = await lcr('A', 'Q2', { poin: 50 }, 'weight');
    expect(weight.statusCode).toBe(400); // the live correction cannot change a weight (strict body; LCR_FIELD_NOT_REVISABLE in SQL)
    const i0 = await immutableDigest('A');
    const key = await lcr('A', 'Q1', { kunci_jawaban: 'B' }, 'key-q1');
    expect(key.statusCode).toBe(200);
    expect(key.json()).toMatchObject({ change_kind: 'ANSWER_KEY_ONLY', results_modified: false });
    const p = await preview('G_MTK', 'A');
    expect(p.json()).toMatchObject({ ok: true, read_only: true, results_modified: false });
    expect(p.json().summary).toMatchObject({ finalized_results: 3, executable_changes: 3, increased: 1, decreased: 2 });
    const e = await execute('G_MTK', 'A', 'rescore-a', String(p.json().preview_sha256));
    expect(e.json()).toMatchObject({ ok: true, run_kind: 'RESCORE_CURRENT_STATE', status: 'COMPLETED', total_items: 3, applied_items: 3, pending_items: 0 });
    expect(await score(A('A', 'STU1'))).toEqual({ nilai: '83.33', b: 2, s: 1, k: 0 }); // Q1 now wrong; bonus Q2 kept
    expect(await score(A('A', 'STU2'))).toEqual({ nilai: '33.33', b: 0, s: 2, k: 1 });
    expect(await score(A('A', 'STU3'))).toEqual({ nilai: '100.00', b: 2, s: 0, k: 1 }); // 10 + 20 (bonus) + 30 = 60/60, never above 100
    expect((await versions(A('A', 'STU3'))).map((v) => [v.v, v.src, v.total])).toEqual([[1, 'ORIGINAL_GRADING', '60.0000'], [2, 'REASSESSMENT', '60.0000'], [3, 'REASSESSMENT', '60.0000']]);
    // answers, grading evidence (incl. the original weights) and the question weights are untouched by the correction and the reassessment
    expect(await immutableDigest('A')).toBe(i0);
  });

  it('SL8F2-PG-06 (D2): published scores are excluded from planning, and a batch resumed AFTER publication never mutates them', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    // published from the start: excluded by the planning engine (reassessment and bonus)
    const pp = await preview('G_MTK', 'P');
    expect(pp.json().summary).toMatchObject({ finalized_results: 1, excluded_published_score_policy_required: 1, executable_changes: 0 });
    const pubBefore = await score(A('P', 'STU4'));
    const bpp = await bonusPreview('G_MTK', 'P', ['Q1']);
    expect(rowOf(bpp.json(), A('P', 'STU4')).classification).toBe('EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED');
    const cpp = await bonusCommit('G_MTK', 'P', ['Q1'], 'grant-pub', String(bpp.json().preview_sha256));
    expect(cpp.json()).toMatchObject({ status: 'COMPLETED', total_items: 0, applied_items: 0 });
    expect(await score(A('P', 'STU4'))).toEqual(pubBefore);
    expect(await versions(A('P', 'STU4'))).toHaveLength(1);
    // bounded batch (1 item) on package B, then the scores are PUBLISHED, then the run is resumed: the pending item is skipped, never applied
    expect((await lcr('B', 'Q2', { kunci_jawaban: 'A' }, 'key-b-q2')).statusCode).toBe(200);
    const p = await preview('G_MTK', 'B');
    expect(p.json().summary).toMatchObject({ executable_changes: 2 });
    const before = { s1: await score(A('B', 'STU1')), s2: await score(A('B', 'STU2')) };
    const e1 = await execute('G_MTK', 'B', 'rescore-b', String(p.json().preview_sha256), 1);
    expect(e1.json()).toMatchObject({ status: 'PARTIAL', total_items: 2, applied_items: 1, pending_items: 1 });
    const runId = String(e1.json().run_id);
    await fixture('publish package B scores', `UPDATE public.question_packages SET show_score_after_submit = TRUE WHERE paket_id = $1;`, [PKG('B')]);
    const r = await call('POST', `/api/scoring/reassessment/runs/${runId}/resume`, await acx('G_MTK', 'resume-b', PASS_STAFF), { max_items: 10 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'COMPLETED', applied_items: 1, stale_items: 1, pending_items: 0 });
    const run = await call('GET', `/api/scoring/reassessment/runs/${runId}`, await bearer('G_MTK'));
    const items = run.json().items as Array<{ attempt_id: string; status: string }>;
    expect(items.map((i) => i.status).sort()).toEqual(['APPLIED', 'STALE_SKIPPED']);
    const skipped = items.find((i) => i.status === 'STALE_SKIPPED')!.attempt_id;
    const skippedKey = skipped === A('B', 'STU1') ? 's1' : 's2';
    expect(await score(skipped)).toEqual(before[skippedKey]); // the published score was not mutated
    expect(await versions(skipped)).toHaveLength(1); // and its history was not extended
    expect((await preview('G_MTK', 'B')).json().summary).toMatchObject({ excluded_published_score_policy_required: 2, executable_changes: 0 });
  });

  it('SL8F2-PG-07 (D3): an option-meaning change is never reinterpreted and never creates a bonus automatically', async () => {
    expect(flowDone, 'SL8F2-PG-01 created every fixture through the student flow (a missing fixture is a FAILURE, never a skip)').toBe(true);
    const h0 = await resultsDigest('M');
    const m = await lcr('M', 'Q1', { opsi_a: 'satu (makna diubah)' }, 'meaning-m', { A: 'MEANING_CHANGED' });
    expect(m.statusCode).toBe(200);
    const p = await preview('G_MTK', 'M');
    expect(rowOf(p.json(), A('M', 'STU5'))).toMatchObject({ classification: 'AMBIGUOUS_OPTION_SEMANTICS_CHANGED', proposed: null });
    expect(p.json().summary).toMatchObject({ ambiguous: 1, executable_changes: 0 });
    const e = await execute('G_MTK', 'M', 'rescore-m', String(p.json().preview_sha256));
    expect(e.json()).toMatchObject({ status: 'COMPLETED', total_items: 0, applied_items: 0, ambiguous: 1 });
    expect(await resultsDigest('M')).toEqual(h0);
    expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.question_bonus_decisions WHERE paket_id = $1;`, [PKG('M')])).rows[0]!.n).toBe(0);
  });
});
