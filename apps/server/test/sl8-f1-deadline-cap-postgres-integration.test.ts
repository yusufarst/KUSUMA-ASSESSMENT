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
import { SL8_F1_MAX_SETTLE_WAIT_SEC, SL8_F1_WINDOW_SPECS, planWindow, requiredWaitSec, type WindowPlan, type WindowSpec } from './support/wibSessionWindow.js';

/**
 * SL8 F1 (owner Option B) — native PostgreSQL 16 acceptance suite for migration step 33 (run-scoped disposable DB, SYNTHETIC fixtures only):
 *   deadline_at = LEAST(started_at + authorized_duration, official_session_end)
 * Every untrusted action goes through the real HTTP app (mas_app_runtime -> SET LOCAL ROLE authenticated); only fixtures and fact-reading use mas_migrator.
 * Scenarios: early check-in / premature access, on-time, late entry, short duration, session-end boundary, reconnect, forged client clock,
 * save + submit at the deadline (inside and outside the 15 s grace), idempotent submission, historical deadlines never rewritten.
 * SL9 time-independent fixtures: every explicit-end window is planned on the DATABASE clock by test/support/wibSessionWindow.ts (original offsets
 * whenever they fit one WIB date; otherwise only the side at the date boundary is shortened, never below the scenario's floor) - no scenario is ever
 * skipped and the suite runs at any time of day; assertions are derived from the window actually realised in the database.
 */
const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

const dbHost = process.env.MAS_DB_HOST ?? '127.0.0.1';
const dbPort = Number(process.env.MAS_DB_PORT ?? ISOLATED_SL2_DB_PORT);
const RUN_HEX = crypto.randomBytes(3).toString('hex').toUpperCase();
const P = `SL8F1-SYN-${RUN_HEX}`;
const LOWER = P.toLowerCase();
const PASS_STU = 'StuSl8F1#2026!';
const KEYS = ['PRE', 'ONT', 'LATE', 'SHORT', 'NE1', 'NE2', 'AFT'] as const;
type Key = (typeof KEYS)[number];
const U = Object.fromEntries(KEYS.map((k) => [k, crypto.randomUUID()])) as Record<Key, string>;
const ID = (k: Key) => `${P}-${k}`;
const PR = `${P}-PR`;
const R_A = `${P}-RA`;
// One session per scenario: the guard trigger on exam_sessions locks date/start/duration while an IN_PROGRESS attempt exists, so a scenario that
// needs its own schedule gets its own session (never a rewrite of a session that already has an active attempt).
const SESSION_KEYS = ['PRE', 'ONT', 'LATE', 'SHORT', 'AFT', 'NE'] as const;
type SKey = (typeof SESSION_KEYS)[number];
const SESI = (sk: SKey) => `${P}-SESI-${sk}`;
const SESI_TOKEN = (sk: SKey) => `F1${SESSION_KEYS.indexOf(sk) + 1}${RUN_HEX}`;
const SESSION_OF: Record<Key, SKey> = { PRE: 'PRE', ONT: 'ONT', LATE: 'LATE', SHORT: 'SHORT', NE1: 'NE', NE2: 'NE', AFT: 'AFT' };
const PKG = `${P}-MTK`;

interface Res {
  statusCode: number;
  body: string;
  json: () => Record<string, unknown>;
}
type App = ReturnType<typeof buildApp>;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const answer = (idSoal: string, value: string, revision: number) => ({ id_soal: idSoal, answer_json: { type: 'PG', value }, legacy_answer: value, is_doubt: false, revision, source: 'CLIENT_AUTOSAVE' });

describe('SL8 F1 PostgreSQL 16 native suite — deadline_at = LEAST(started_at + duration, official session end)', () => {
  let createdDb: Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>> | undefined;
  let migrator: PgClient | undefined;
  let pool: PgPool | undefined;
  let env: ReturnType<typeof validateEnv> | undefined;
  let periodId = '';
  const appFor = (): App => buildApp({ config: env!, pool: pool!, logger: false, mediaStore: null, realtime: { notifications: false } });
  const tokens = new Map<Key, string>();
  const attempts: Partial<Record<Key, string>> = {};

  async function tok(key: Key): Promise<string> {
    const cached = tokens.get(key);
    if (cached) return cached;
    const app = appFor();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: ID(key), password: PASS_STU, role_hint: 'SISWA', device_id: `sl8f1-${key.toLowerCase()}-${RUN_HEX.toLowerCase()}` } });
      expect(res.statusCode, `login ${key}`).toBe(200);
      const t = res.json().accessToken as string;
      tokens.set(key, t);
      return t;
    } finally {
      await app.close();
    }
  }
  const rpc = async (key: Key, name: string, payload: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Res> => {
    const app = appFor();
    try {
      return (await app.inject({ method: 'POST', url: `/api/database/rpc/${name}`, headers: { authorization: `Bearer ${await tok(key)}`, ...headers }, payload })) as unknown as Res;
    } finally {
      await app.close();
    }
  };
  const nonce = (k: string) => `nonce-sl8f1-${k}-${RUN_HEX.toLowerCase()}-${crypto.randomBytes(8).toString('hex')}`;
  const start = (key: Key, headers: Record<string, string> = {}, continuity = nonce(key)) =>
    rpc(key, 'rpc_start_official_exam', { p_sesi_id: SESI(SESSION_OF[key]), p_paket_id: PKG,
      p_session_token: SESI_TOKEN(SESSION_OF[key]), p_continuity_nonce: continuity, p_identity_confirmed: true }, headers);
  const resolve = (key: Key, headers: Record<string, string> = {}) => rpc(key, 'rpc_resolve_student_session_token', { p_session_token: SESI_TOKEN(SESSION_OF[key]) }, headers);
  const attemptId = (res: Res): string => {
    const j = res.json();
    return String((j.attempt as { id?: string } | undefined)?.id ?? j.attempt_id);
  };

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
  /** WIB second-of-day of the DATABASE clock (the RPCs use the server's now(); the client clock is never consulted for timing). */
  const WIB_SOD = (clock: string) => `extract(epoch FROM ((${clock} AT TIME ZONE 'Asia/Jakarta') - date_trunc('day', ${clock} AT TIME ZONE 'Asia/Jakarta')))::float8`;
  /** Bounded one-shot wait - needed only next to WIB midnight - until `spec` fits ONE WIB date on the database clock; returns the waited ms. */
  async function settle(spec: WindowSpec): Promise<number> {
    let waited = 0;
    for (let i = 0; i < 3; i += 1) {
      const sod = (await migrator!.query<{ sod: number }>(`SELECT ${WIB_SOD('clock_timestamp()')} AS sod;`)).rows[0]!.sod;
      const w = requiredWaitSec(spec, sod);
      if (w === 0) return waited;
      await sleep(w * 1000 + 250);
      waited += w * 1000 + 250;
    }
    throw new Error('the WIB date boundary could not be settled within three bounded waits');
  }
  interface Scheduled {
    officialStart: Date;
    officialEnd: Date;
    /** the database now() of the scheduling transaction (every offset of the plan is relative to it) */
    scheduledAt: Date;
    plan: WindowPlan;
  }
  /** Plans (database clock) and writes a same-date explicit-end window; proves that the realised window is the planned one. */
  async function schedule(sk: SKey, spec: WindowSpec): Promise<Scheduled> {
    for (let i = 0; i < 3; i += 1) {
      await settle(spec);
      let got: { clock: { now: Date; sod: number }; plan: WindowPlan; rowCount: number; row: { official_start: Date; official_end: Date; explicit_end: boolean } } | null = null;
      await migrator!.query('BEGIN');
      try {
        await migrator!.query(`SELECT set_config('lock_timeout', '5000ms', true), set_config('statement_timeout', '20000ms', true);`);
        const clock = (await migrator!.query<{ now: Date; sod: number }>(`SELECT now() AS now, ${WIB_SOD('now()')} AS sod;`)).rows[0]!;
        const plan = planWindow(spec, clock.sod);
        if (plan) {
          const upd = await migrator!.query(
            `UPDATE public.exam_sessions SET
               tanggal = ((now() + make_interval(secs => $1::int)) AT TIME ZONE 'Asia/Jakarta')::date,
               jam_mulai = ((now() + make_interval(secs => $1::int)) AT TIME ZONE 'Asia/Jakarta')::time(0),
               jam_selesai = ((now() + make_interval(secs => $2::int)) AT TIME ZONE 'Asia/Jakarta')::time(0),
               durasi_menit = $3, status = 'AKTIF', archived_at = NULL
             WHERE sesi_id = $4;`,
            [plan.startOffsetSec, plan.endOffsetSec, plan.durasiMenit, SESI(sk)]
          );
          const row = (await migrator!.query<{ official_start: Date; official_end: Date; explicit_end: boolean }>(
            `SELECT ((tanggal + jam_mulai) AT TIME ZONE 'Asia/Jakarta') AS official_start, ((tanggal + jam_selesai) AT TIME ZONE 'Asia/Jakarta') AS official_end, (jam_selesai > jam_mulai) AS explicit_end
             FROM public.exam_sessions WHERE sesi_id = $1;`,
            [SESI(sk)]
          )).rows[0]!;
          got = { clock, plan, rowCount: upd.rowCount ?? 0, row };
        }
        await migrator!.query(plan ? 'COMMIT' : 'ROLLBACK');
      } catch (err) {
        await migrator!.query('ROLLBACK').catch(() => undefined);
        throw new Error(`fixture schedule ${sk} failed: ${(err as Error).message.slice(0, 200)}`, { cause: err });
      }
      if (!got) continue; // the WIB date boundary moved between the settle and the transaction: settle again (bounded)
      expect(got.rowCount).toBe(1);
      expect(got.row.explicit_end, 'a same-date explicit-end window (product branch jam_selesai > jam_mulai)').toBe(true);
      expect(Math.abs(got.row.official_start.getTime() - got.clock.now.getTime() - got.plan.startOffsetSec * 1000), 'realised official start = planned start').toBeLessThanOrEqual(1000);
      expect(Math.abs(got.row.official_end.getTime() - got.clock.now.getTime() - got.plan.endOffsetSec * 1000), 'realised official end = planned end').toBeLessThanOrEqual(1000);
      return { officialStart: got.row.official_start, officialEnd: got.row.official_end, scheduledAt: got.clock.now, plan: got.plan };
    }
    throw new Error(`fixture schedule ${sk}: no same-date window after bounded settling`);
  }
  /** Milliseconds until (deadline_at + extraMs) of an attempt, measured on the DATABASE clock (never negative). */
  const msUntilDeadline = async (id: string, extraMs: number) =>
    (await migrator!.query<{ ms: number }>(`SELECT GREATEST(0, extract(epoch FROM (deadline_at - clock_timestamp())) * 1000 + $2::float8)::float8 AS ms FROM public.exam_attempts WHERE id = $1::uuid;`, [id, extraMs])).rows[0]!.ms;
  const attemptRow = async (id: string) =>
    (await migrator!.query<{ status: string; started_at: Date; deadline_at: Date }>(`SELECT status, started_at, deadline_at FROM public.exam_attempts WHERE id = $1::uuid;`, [id])).rows[0]!;
  const attemptCount = async (key: Key) =>
    (await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_attempts WHERE mode = 'OFFICIAL' AND id_siswa = $1 AND sesi_id = $2;`, [ID(key), SESI(SESSION_OF[key])])).rows[0]!.n;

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
      MAS_SERVER_PORT: '3108',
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
    const ledger = await migrator.query<{ n: number; last: string }>(`SELECT count(*)::int AS n, max(migration_name) FILTER (WHERE seq_no = 33) AS last FROM mas_meta.schema_migrations;`);
    expect(ledger.rows[0]!.n).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(ledger.rows[0]!.last).toBe('0013_sl8_f1_cap_official_deadline_at_session_end.sql');

    const stuHash = await hashPasswordArgon2id(PASS_STU);
    await migrator.query('BEGIN');
    try {
      const pRes = await migrator.query<{ period_id: string }>(`SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`);
      periodId = pRes.rows[0]!.period_id;
      for (const k of KEYS) {
        await migrator.query(
          `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env)
           VALUES ($1, $2, TRUE, jsonb_build_object('name', $3::text, 'username', $4::text), $5, 'argon2id', 1, 'OFFICIAL');`,
          [U[k], `sl8f1.${k.toLowerCase()}.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `Sintetis ${k}`, `${LOWER}_${k.toLowerCase()}`, stuHash]
        );
        await migrator.query(`INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, 'SISWA', $2, TRUE, FALSE);`, [U[k], ID(k)]);
      }
      const roomNo = 600000 + (Number.parseInt(RUN_HEX, 16) % 300000);
      await migrator.query(
        `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, kapasitas_status, status)
         VALUES ($1, $2, $3, $1, 'Ruang Fisik SL8F1', 36, 'ADMIN_VERIFIED', 'AKTIF');`,
        [PR, periodId, roomNo]
      );
      await migrator.query(
        `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
         VALUES ($1, $1, 'Ruang SL8F1-A', 18, $2, $3, 'A', 'AKTIF');`,
        [R_A, PR, periodId]
      );
      await migrator.query(`UPDATE public.physical_rooms SET group_a_ruang_id = $1 WHERE physical_room_id = $2;`, [R_A, PR]);
      for (const k of KEYS) {
        await migrator.query(
          `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
           VALUES ($1, $2, $3, $4, 'X-SL8F1', $5, 'AKTIF', 'ACTIVE', $6, $7);`,
          [U[k], ID(k), `${P}-NIS-${k}`, `Siswa ${k}`, `${LOWER}_${k.toLowerCase()}`, R_A, PR]
        );
      }
      for (const sk of SESSION_KEYS) {
        await migrator.query(
          `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
           VALUES ($1, $1, 'Sesi SL8F1',
            ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
            ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
            ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
            90, $2, FALSE, 'AKTIF', $3);`,
          [SESI(sk), SESI_TOKEN(sk), periodId]
        );
      }
      await migrator.query(
        `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade)
         VALUES ($1, 'MTK SL8F1', 'MTK', 'SL8F1', 90, 'OFFICIAL', FALSE, 'AKTIF', NULL, $2, 'X');`,
        [PKG, periodId]
      );
      const pk = await migrator.query<{ id: string }>(`SELECT id FROM public.question_packages WHERE paket_id = $1;`, [PKG]);
      await migrator.query(
        `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
         ($1, $2, 'SOAL-1', 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF'),
         ($1, $2, 'SOAL-2', 2, 'PG', '<p>3 + 3 = ?</p>', '5', '6', '7', '8', 'B', 10, 'AKTIF');`,
        [pk.rows[0]!.id, PKG]
      );
      for (const k of KEYS) {
        await migrator.query(
          `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id)
           VALUES ($1, $2, $3, $4, 'MTK', $5, 'AKTIF', 'AKTIF', $6);`,
          [`${P}-PST-${k}`, SESI(SESSION_OF[k]), ID(k), PKG, R_A, periodId]
        );
      }
      await migrator.query('COMMIT');
    } catch (err) {
      await migrator.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
    for (const k of KEYS) await tok(k); // every account logs in exactly once (single active session)
  }, 180_000);

  afterAll(async () => {
    const failures: string[] = [];
    if (pool && env) {
      const app = appFor();
      for (const [key, t] of tokens) {
        try {
          const r = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${t}` } });
          if (r.statusCode !== 200 && r.statusCode !== 401) failures.push(`logout ${key} ${r.statusCode}`);
        } catch (err) {
          failures.push(`logout ${key} ${(err as Error).message}`);
        }
      }
      await app.close();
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
    if (failures.length > 0) throw new Error(`SL8 F1 PG suite cleanup failed: ${failures.join(' | ')}`);
  }, 60_000);

  it('SL8F1-PG-01: before the 15-minute check-in and inside it — no attempt, no question access; a forged client clock changes nothing', async () => {
    const forged = { date: new Date(Date.now() + 3 * 3600_000).toUTCString(), 'x-client-time': new Date(Date.now() + 3 * 3600_000).toISOString() };
    // 40 minutes before the official start (a future window never waits: next to WIB midnight it moves to the next date): not even check-in
    const pre = await schedule('PRE', SL8_F1_WINDOW_SPECS.PRE_BEFORE_CHECKIN);
    expect(pre.officialStart.getTime() - 15 * 60_000 - pre.scheduledAt.getTime(), 'check-in has not opened yet').toBeGreaterThanOrEqual(60_000);
    for (const h of [{}, forged]) {
      const rs = await resolve('PRE', h);
      expect(rs.statusCode, 'resolve before check-in').toBeGreaterThanOrEqual(400);
      expect(rs.statusCode).toBeLessThan(500);
      const st = await start('PRE', h);
      expect(st.statusCode, 'start before check-in').toBeGreaterThanOrEqual(400);
      expect(st.statusCode).toBeLessThan(500);
    }
    expect(await attemptCount('PRE')).toBe(0);
    // 8 minutes before the official start: check-in is open (phase CHECKIN_WAIT) but the exam cannot start
    const sch = await schedule('PRE', SL8_F1_WINDOW_SPECS.PRE_IN_CHECKIN);
    expect(sch.officialStart.getTime() - sch.scheduledAt.getTime(), 'the official start is still ahead').toBeGreaterThanOrEqual(60_000);
    expect(sch.officialStart.getTime() - 15 * 60_000 - sch.scheduledAt.getTime(), 'check-in is open').toBeLessThanOrEqual(-60_000);
    const rs = await resolve('PRE', forged);
    expect(rs.statusCode).toBe(200);
    const j = rs.json();
    expect(j.timing_phase).toBe('CHECKIN_WAIT');
    expect(j.can_start_now).toBe(false);
    expect(new Date(String(j.checkin_opens_at)).getTime()).toBe(sch.officialStart.getTime() - 15 * 60_000);
    const st = await start('PRE', forged);
    expect(st.statusCode).toBeGreaterThanOrEqual(400);
    expect(st.statusCode).toBeLessThan(500);
    const q = await rpc('PRE', 'rpc_get_attempt_questions', { p_attempt_id: crypto.randomUUID() }, forged);
    expect(q.statusCode, 'no question access without an attempt').toBeGreaterThanOrEqual(400);
    expect(await attemptCount('PRE')).toBe(0);
  }, 120_000);

  it('SL8F1-PG-02: on-time entry — deadline is the official end (the authorized duration is the window), never beyond it', async () => {
    // window 90 min, entry 60 s after the official start; the ONLY bounded settle of the suite happens here (next to WIB midnight it covers PG-02..PG-07)
    const sch = await schedule('ONT', SL8_F1_WINDOW_SPECS.ONT);
    const D = sch.plan.durasiMenit * 60_000; // 90 min whenever the original window fits one WIB date
    expect(sch.officialEnd.getTime() - sch.officialStart.getTime(), 'the authorized duration IS the window').toBe(D);
    expect(sch.officialStart.getTime(), 'entry after the official start').toBeLessThan(sch.scheduledAt.getTime());
    const res = await start('ONT');
    expect(res.statusCode, 'on-time start').toBe(200);
    attempts.ONT = attemptId(res);
    const a = await attemptRow(attempts.ONT);
    expect(a.status).toBe('IN_PROGRESS');
    expect(a.deadline_at.getTime()).toBe(sch.officialEnd.getTime());
    expect(a.deadline_at.getTime() - a.started_at.getTime()).toBeLessThanOrEqual(D);
    expect(a.deadline_at.getTime()).toBeLessThan(a.started_at.getTime() + D); // strictly capped (entered after the official start)
    const q = await rpc('ONT', 'rpc_get_attempt_questions', { p_attempt_id: attempts.ONT });
    expect(q.statusCode).toBe(200);
  }, 60_000 + SL8_F1_MAX_SETTLE_WAIT_SEC * 1000);

  it('SL8F1-PG-03: late entry (40 minutes after the start) — still allowed, deadline = official end, never extra time', async () => {
    const sch = await schedule('LATE', SL8_F1_WINDOW_SPECS.LATE); // 40 min after the start, 50 min left, authorized 90 min (whenever it fits one WIB date)
    const remainingMin = (sch.officialEnd.getTime() - sch.scheduledAt.getTime()) / 60_000;
    expect(sch.officialStart.getTime(), 'entry after the official start').toBeLessThan(sch.scheduledAt.getTime());
    const rs = await resolve('LATE');
    expect(rs.statusCode).toBe(200);
    expect(rs.json().timing_phase).toBe('OPEN');
    const res = await start('LATE');
    expect(res.statusCode, 'late start').toBe(200);
    attempts.LATE = attemptId(res);
    const a = await attemptRow(attempts.LATE);
    expect(a.deadline_at.getTime()).toBe(sch.officialEnd.getTime());
    const workingMin = (a.deadline_at.getTime() - a.started_at.getTime()) / 60_000;
    expect(workingMin).toBeLessThan(remainingMin + 1); // 51 for the original 50-minute remainder
    expect(workingMin).toBeGreaterThan(remainingMin - 2); // 48 for the original 50-minute remainder
    expect(a.deadline_at.getTime(), 'never the full authorized duration').toBeLessThan(a.started_at.getTime() + sch.plan.durasiMenit * 60_000);
  }, 60_000 + SL8_F1_MAX_SETTLE_WAIT_SEC * 1000);

  it('SL8F1-PG-04: the original authorized duration still binds when it is shorter than the remaining window', async () => {
    const sch = await schedule('SHORT', SL8_F1_WINDOW_SPECS.SHORT); // window 90 min, authorized duration 30 min (whenever it fits one WIB date)
    const D = sch.plan.durasiMenit;
    expect(sch.officialEnd.getTime() - sch.scheduledAt.getTime(), 'the remaining window is longer than the authorized duration').toBeGreaterThan(D * 60_000);
    const res = await start('SHORT');
    expect(res.statusCode, 'short-duration start').toBe(200);
    const a = await attemptRow(attemptId(res));
    const workingMin = (a.deadline_at.getTime() - a.started_at.getTime()) / 60_000;
    expect(workingMin).toBeGreaterThan(D - 0.1);
    expect(workingMin).toBeLessThanOrEqual(D + 0.01);
    expect(a.deadline_at.getTime(), 'the authorized duration (not the session end) binds').toBeLessThan(sch.officialEnd.getTime());
  }, 60_000 + SL8_F1_MAX_SETTLE_WAIT_SEC * 1000);

  it('SL8F1-PG-05: no new attempt at or after the official session end', async () => {
    const sch = await schedule('AFT', SL8_F1_WINDOW_SPECS.AFT); // ended 10 min ago (a past window never waits: next to WIB midnight it moves to the previous date)
    expect(sch.officialEnd.getTime(), 'the official end is in the past').toBeLessThan(sch.scheduledAt.getTime() - 59_000);
    const rs = await resolve('AFT');
    expect(rs.statusCode).toBeGreaterThanOrEqual(400);
    expect(rs.statusCode).toBeLessThan(500);
    const st = await start('AFT');
    expect(st.statusCode).toBeGreaterThanOrEqual(400);
    expect(st.statusCode).toBeLessThan(500);
    expect(await attemptCount('AFT')).toBe(0);
  }, 60_000);

  it('SL8F1-PG-06: reconnect / repeated start never changes the deadline, and a historical (pre-correction) deadline is never rewritten', async () => {
    // the ONT session keeps the schedule of SL8F1-PG-02 (locked while the attempt is IN_PROGRESS); a missing attempt is a FAILURE, never a skip
    expect(attempts.ONT, 'SL8F1-PG-02 created the on-time attempt').toBeTruthy();
    const before = await attemptRow(attempts.ONT!);
    expect(before.status, 'the reconnect targets a running attempt').toBe('IN_PROGRESS');
    expect(await msUntilDeadline(attempts.ONT!, 0), 'the reconnect happens before the deadline (database clock)').toBeGreaterThan(0);
    const again = await start('ONT'); // reconnect with a NEW continuity nonce
    expect(again.statusCode, 'repeated start is never a server error').toBeLessThan(500);
    expect((await attemptRow(attempts.ONT!)).deadline_at.getTime()).toBe(before.deadline_at.getTime());
    // simulate an attempt started before the correction with an uncapped deadline: the start function must leave it untouched
    const legacy = new Date(before.deadline_at.getTime() + 30 * 60_000);
    await fixture('legacy deadline', `UPDATE public.exam_attempts SET deadline_at = $2::timestamptz WHERE id = $1::uuid;`, [attempts.ONT, legacy.toISOString()]);
    const third = await start('ONT');
    expect(third.statusCode, 'repeated start is never a server error').toBeLessThan(500);
    expect((await attemptRow(attempts.ONT!)).deadline_at.getTime()).toBe(legacy.getTime());
  }, 60_000);

  it('SL8F1-PG-07: save and submit at the deadline — inside the 15 s grace works, beyond it is refused / timed out; submission is idempotent', async () => {
    const sch = await schedule('NE', SL8_F1_WINDOW_SPECS.NE); // official end 40 s from now (>= 20 s next to WIB midnight); authorized 90 min: the session end binds
    expect(sch.officialEnd.getTime(), 'the session end binds').toBeLessThan(sch.scheduledAt.getTime() + sch.plan.durasiMenit * 60_000);
    const continuity = { NE1: nonce('NE1'), NE2: nonce('NE2') };
    const r1 = await start('NE1', {}, continuity.NE1);
    const r2 = await start('NE2', {}, continuity.NE2);
    expect(r1.statusCode, 'NE1 start').toBe(200);
    expect(r2.statusCode, 'NE2 start').toBe(200);
    attempts.NE1 = attemptId(r1);
    attempts.NE2 = attemptId(r2);
    const a1 = await attemptRow(attempts.NE1);
    const a2 = await attemptRow(attempts.NE2);
    expect(a1.deadline_at.getTime()).toBe(sch.officialEnd.getTime());
    expect(a2.deadline_at.getTime()).toBe(sch.officialEnd.getTime());
    async function claim(key: 'NE1' | 'NE2') {
      const device = ['sl8f1', key.toLowerCase(), RUN_HEX.toLowerCase()].join('-');
      const reply = await rpc(key, 'rpc_claim_exam_writer_lease', {
        p_attempt_id: attempts[key], p_tab_id: 'sl8f1-fixture', p_device_id: device,
        p_expected_reset_count: 0, p_continuity_nonce: continuity[key],
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.json().claimed).toBe(true);
      return { p_expected_reset_count: 0, p_continuity_nonce: continuity[key], p_writer_lease_epoch: reply.json().writer_lease_epoch };
    }
    const owned1 = await claim('NE1');
    const owned2 = await claim('NE2');
    const submission = { p_attempt_id: attempts.NE1, p_final_answers: [], p_status: 'SELESAI', ...owned1, p_operation_id: crypto.randomUUID() };
    // before the deadline both can read and save
    const early = await rpc('NE1', 'rpc_save_answer_batch', { p_attempt_id: attempts.NE1, ...owned1, p_operation_id: crypto.randomUUID(), p_answers: [answer('SOAL-1', 'B', 1)] });
    expect(early.statusCode).toBe(200);
    expect(early.json().saved).toBe(true);
    expect((await rpc('NE2', 'rpc_get_attempt_questions', { p_attempt_id: attempts.NE2 })).statusCode).toBe(200);
    // exactly after the deadline, inside the grace window: still accepted (existing contract), then a normal submission (waits on the DATABASE clock)
    await sleep(await msUntilDeadline(attempts.NE1, 3000));
    const grace = await rpc('NE1', 'rpc_save_answer_batch', { p_attempt_id: attempts.NE1, ...owned1, p_operation_id: crypto.randomUUID(), p_answers: [answer('SOAL-2', 'B', 1)] });
    expect(grace.statusCode).toBe(200);
    expect(grace.json().saved, 'save inside the +15 s grace').toBe(true);
    const sub1 = await rpc('NE1', 'rpc_submit_exam_attempt', submission);
    expect(sub1.statusCode).toBe(200);
    expect((await attemptRow(attempts.NE1)).status).toBe('SUBMITTED');
    const sub2 = await rpc('NE1', 'rpc_submit_exam_attempt', submission);
    expect(sub2.statusCode, 'idempotent re-submit').toBe(200);
    const results = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_results WHERE attempt_id = $1::uuid;`, [attempts.NE1]);
    expect(results.rows[0]!.n).toBe(1);
    // beyond deadline + 15 s: no questions, no saved answers, the submission is recorded as TIMED_OUT
    await sleep(await msUntilDeadline(attempts.NE2, 16_500));
    const late = await rpc('NE2', 'rpc_get_attempt_questions', { p_attempt_id: attempts.NE2 });
    expect(late.statusCode, 'questions after the grace window').toBeGreaterThanOrEqual(400);
    const lateSave = await rpc('NE2', 'rpc_save_answer_batch', { p_attempt_id: attempts.NE2, ...owned2, p_operation_id: crypto.randomUUID(), p_answers: [answer('SOAL-1', 'A', 1)] });
    expect(lateSave.statusCode).toBe(200);
    expect(lateSave.json().saved).toBe(false);
    expect(lateSave.json().reason).toBe('DEADLINE_EXPIRED');
    const lateSubmit = await rpc('NE2', 'rpc_submit_exam_attempt', { p_attempt_id: attempts.NE2, p_final_answers: [], p_status: 'SELESAI', ...owned2, p_operation_id: crypto.randomUUID() });
    expect(lateSubmit.statusCode).toBe(200);
    expect((await attemptRow(attempts.NE2)).status).toBe('TIMED_OUT');
  }, 150_000 + SL8_F1_MAX_SETTLE_WAIT_SEC * 1000);

  it('SL8F1-PG-08: the exam RPC signatures carry no client-supplied time parameter (server-authoritative time)', async () => {
    const r = await migrator!.query<{ proname: string; args: string }>(
      `SELECT proname, pg_get_function_arguments(oid) AS args FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname IN ('rpc_start_official_exam', 'rpc_resolve_student_session_token', 'rpc_get_attempt_questions', 'rpc_save_answer_batch', 'rpc_submit_exam_attempt', 'rpc_get_attempt_state');`
    );
    expect(r.rows.length).toBeGreaterThanOrEqual(6);
    for (const row of r.rows) expect(/(client|local|device).*(time|now|ts|clock)|p_(now|time|timestamp)/i.test(row.args), `${row.proname}(${row.args})`).toBe(false);
  });
});
