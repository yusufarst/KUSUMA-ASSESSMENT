import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  APPROVED_MIGRATION_MANIFEST,
  computeLedgerPrefixDigest,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/src/db/migrationManifest.ts';

const sha = data => createHash('sha256').update(data).digest('hex');
const prefix42 = 'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795';
const step43Sha = '7325538da66a6939fd6e358f7baba81dfc32823d64702ca426184a38377263f0';
const step44Sha = '21f2392a31aaf452af5ffb75c78e1b1e68431631b5f61513f7acb2f4ef72f89e';
const step49Sha = '890c28e47197fd2dc181c32709f7f150cabbbcf73db9a980ffcedc4f58109556';
const expectedStagingDigest49 = '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86';
const freshDb = 'mas_v4_sl2_test_ci_fresh';
const upgradeDb = 'mas_v4_sl2_test_ci_upgrade';
const roles = ['mas_migrator', 'mas_app_runtime'];
const lock = 'SELECT public.rpc_lock_exam_maintenance() AS state';
const startPractice = "SELECT public.rpc_start_practice_exam('PAKET-SINTETIS') AS admission";
const attemptId = randomUUID();

function verifiedEntries(root) {
  const manifest = APPROVED_MIGRATION_MANIFEST;
  assert.equal(manifest.length, 49);
  const prefix = manifest.slice(0, 42).map(item => [
    item.seqNo, item.migrationName, item.sourceCategory, item.sha256, item.byteSize,
  ].join('|')).join('\n') + '\n';
  assert.equal(sha(prefix), prefix42);
  assert.equal(manifest[42].sha256, step43Sha);
  assert.equal(manifest[43].sha256, step44Sha);
  assert.equal(manifest[48].sha256, step49Sha);
  assert.equal(computeLedgerPrefixDigest(manifest), expectedStagingDigest49);
  return manifest.map((entry, index) => {
    assert.equal(entry.seqNo, index + 1);
    assert.equal(entry.executionRole, index ? 'mas_migrator' : 'postgres');
    const file = path.join(root, entry.relativePath);
    assert.equal(fs.realpathSync.native(file).toLowerCase(), file.toLowerCase());
    assert.ok(file.toLowerCase().startsWith(root.toLowerCase() + path.sep));
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, entry.byteSize);
    assert.equal(sha(bytes), entry.sha256);
    return { entry, sql: bytes.toString('utf8') };
  });
}

async function applyStep(client, item, simulateFailure = false) {
  const { entry, sql } = item;
  await client.query('BEGIN');
  try {
    await client.query(sql);
    if (simulateFailure) await client.query('SELECT 1 / 0');
    await client.query(
      `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.seqNo, entry.migrationName, entry.sourceCategory, entry.sha256, entry.byteSize]
    );
    assert.equal((await client.query('COMMIT')).command, 'COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    error.migrationStep = entry.seqNo;
    throw error;
  }
}

async function seedUser(client, appRole, identity = null) {
  const sub = randomUUID();
  const sid = randomUUID();
  await client.query('INSERT INTO auth.users(id, email) VALUES ($1, $2)', [sub, sub + '@example.invalid']);
  await client.query(
    'INSERT INTO public.user_roles (user_id, role, linked_entity_id, active) VALUES ($1, $2, $3, TRUE)',
    [sub, appRole, identity]
  );
  await client.query(
    `INSERT INTO auth.sessions (id, user_id, app_role, client_type, device_id, expires_at)
     VALUES ($1, $2, $3, 'WEB_BROWSER', 'perangkat-sintetis', now() + interval '1 hour')`, [sid, sub, appRole]
  );
  return { sub, sid, role: 'authenticated', app_role: appRole, env: 'OFFICIAL' };
}

async function startClaims(client, claims) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  await client.query('SET LOCAL ROLE authenticated');
}

const record = async (client, query, params) => (await client.query(query, params)).rows[0];
const state = async client => (await record(client, lock)).state.continuity_state;
const verifyLedger = async (client, expected, manifest) => {
  const result = await verifyDatabaseLedgerAgainstManifest(client, { requireComplete: true, manifest });
  assert.equal(result.appliedCount, expected);
};

async function verifyOfficialAdmission({ bootstrap, runtime, studentRuntime, admin, student }) {
  const token = randomBytes(5).toString('hex');
  const nonce = randomBytes(32).toString('base64url');
  await bootstrap.query(`
    UPDATE public.exam_periods SET is_current = FALSE WHERE is_current;
    INSERT INTO public.exam_periods (period_id,nama_periode,academic_year,semester,exam_type,is_current)
    VALUES ('PERIODE-UJI-A','Periode Uji A','2026/2027','GANJIL','SINTETIS',TRUE),
           ('PERIODE-UJI-B','Periode Uji B','2026/2027','GENAP','SINTETIS',FALSE);
    INSERT INTO public.rooms (ruang_id,nama_ruang,period_id)
    VALUES ('RUANG-SINTETIS','Ruang Sintetis','PERIODE-UJI-A');
    INSERT INTO public.question_packages (paket_id,nama_paket,mapel,mode_default,period_id)
    VALUES ('PAKET-RESMI-UJI','Paket Resmi Uji','MTK','OFFICIAL','PERIODE-UJI-A');
  `);
  await bootstrap.query(`
    INSERT INTO public.exam_sessions (sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
    SELECT 'SESI-RESMI-UJI','Sesi Resmi Uji',started::date,started::time,started::time,90,$1,'AKTIF','PERIODE-UJI-A'
    FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS started) AS schedule
  `, [token]);
  await bootstrap.query(`
    INSERT INTO public.exam_participants (peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
    VALUES ('ROSTER-UJI','SESI-RESMI-UJI','PESERTA-SINTETIS','PAKET-RESMI-UJI','MTK','RUANG-SINTETIS','PERIODE-UJI-A')
  `);
  const start = "SELECT public.rpc_start_official_exam('SESI-RESMI-UJI','PAKET-RESMI-UJI',$1,$2) AS admission";
  const resume = "SELECT public.rpc_resume_official_exam('SESI-RESMI-UJI','PAKET-RESMI-UJI',$1) AS admission";
  await startClaims(studentRuntime, student);
  await assert.rejects(studentRuntime.query(start, ['', nonce]), { code: '42501' });
  await studentRuntime.query('ROLLBACK');
  await startClaims(studentRuntime, student);
  const { admission } = await record(studentRuntime, start, [token, nonce]);
  assert.equal(admission.allowed, true);
  assert.equal(admission.mode, 'OFFICIAL');
  await studentRuntime.query('COMMIT');
  await startClaims(studentRuntime, student);
  await assert.rejects(studentRuntime.query(resume, [randomBytes(32).toString('base64url')]), { code: '42501' });
  await studentRuntime.query('ROLLBACK');
  await startClaims(studentRuntime, student);
  assert.equal((await record(studentRuntime, resume, [nonce])).admission.attempt_id, admission.attempt_id);
  await studentRuntime.query('COMMIT');
  await bootstrap.query(`
    UPDATE public.exam_periods SET is_current = FALSE WHERE period_id = 'PERIODE-UJI-A';
    UPDATE public.exam_periods SET is_current = TRUE WHERE period_id = 'PERIODE-UJI-B';
  `);
  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'ACTIVE');
  await assert.rejects(runtime.query('SELECT public.rpc_begin_media_maintenance_fence()'), { code: '55P03' });
  await runtime.query('ROLLBACK');
  await bootstrap.query("UPDATE public.exam_attempts SET status='STOPPED' WHERE id=$1", [admission.attempt_id]);
  await bootstrap.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id='SESI-RESMI-UJI'");
}

export async function runLedgerAcceptance({ root, controller, connect, disconnect, milestones, setPhase }) {
  const migrations = verifiedEntries(root);
  const manifest = migrations.map(({ entry }) => entry);
  milestones.push({
    test: 'hash input dan ledger historis',
    count: 49,
    prefix42,
    stagingDigest49: expectedStagingDigest49,
    migration43: manifest[42].sha256,
    migration44: manifest[43].sha256,
    migration45: manifest[44].sha256,
    migration46: manifest[45].sha256,
    migration47: manifest[46].sha256,
    migration48: manifest[47].sha256,
    migration49: manifest[48].sha256,
  });
  const credentials = Object.fromEntries(roles.map(role => [role, randomBytes(24).toString('base64url')]));

  async function database(name, limit) {
    assert.ok([freshDb, upgradeDb].includes(name));
    await controller.query('CREATE DATABASE ' + name);
    const bootstrap = await connect(name);
    await applyStep(bootstrap, migrations[0]);
    for (const role of roles) {
      await bootstrap.query('ALTER ROLE ' + role + ' PASSWORD ' + bootstrap.escapeLiteral(credentials[role]));
    }
    const migrator = await connect(name, 'mas_migrator', credentials.mas_migrator);
    for (const migration of migrations.slice(1, limit)) await applyStep(migrator, migration);
    await verifyLedger(bootstrap, limit, manifest.slice(0, limit));
    return { bootstrap, migrator };
  }

  const fresh = await database(freshDb, 49);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regclass('public.exam_maintenance_fence') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regprocedure('public.rpc_recover_media_maintenance_fence(uuid,text,boolean)') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regclass('public.exam_violation_incidents') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regclass('public.exam_flag_reviews') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.exam_attempts'::regclass AND attname='presentation_option_orders' AND NOT attisdropped) AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regprocedure('public.rpc_staff_set_question_presentation(uuid,text,text,integer)') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regprocedure('public.rpc_staff_get_post_exam_review_analytics(text,text,text,text,integer)') IS NOT NULL AS available")).available, true);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regprocedure('public.rpc_staff_get_attempt_forensic_report(uuid)') IS NOT NULL AS available")).available, true);
  await disconnect(fresh.migrator);
  await disconnect(fresh.bootstrap);
  milestones.push({ test: 'bootstrap database sintetis kosong', applied: 49 });

  const { bootstrap, migrator } = await database(upgradeDb, 42);
  const admin = await seedUser(bootstrap, 'ADMIN');
  const student = await seedUser(bootstrap, 'SISWA', 'PESERTA-SINTETIS');
  await bootstrap.query(
    `INSERT INTO public.students (auth_user_id,id_siswa,nama,kelas,username,credential_state)
     VALUES ($1,'PESERTA-SINTETIS','Peserta Sintetis','X/A','peserta-sintetis','ACTIVE')`, [student.sub]
  );
  await bootstrap.query(
    `INSERT INTO public.question_packages (paket_id,nama_paket,mapel,mode_default)
     VALUES ('PAKET-SINTETIS','Paket Sintetis','MTK','PRACTICE')`
  );
  await bootstrap.query(
    `INSERT INTO public.practice_package_assignments (id_penugasan,id_siswa,paket_id)
     VALUES ('PENUGASAN-SINTETIS','PESERTA-SINTETIS','PAKET-SINTETIS')`
  );
  await bootstrap.query(
    `INSERT INTO public.exam_attempts (id, attempt_code, mode, paket_id, id_siswa, status)
     VALUES ($1,'PERCOBAAN-SINTETIS','PRACTICE','PAKET-SINTETIS','PESERTA-SINTETIS','IN_PROGRESS')`, [attemptId]
  );
  await bootstrap.query(
    `INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, revision)
     VALUES ($1,'SOAL-SINTETIS','{"selected":"A"}','A',7)`, [attemptId]
  );
  const fixtureRows = async () => ({
    attempt: await record(
      bootstrap,
      `SELECT id, attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, period_id,
              first_login_at, started_at, deadline_at, submitted_at, question_seed,
              continuity_nonce, reset_count, answer_reset_at, status, created_at, updated_at
       FROM public.exam_attempts WHERE id=$1`,
      [attemptId]
    ),
    answer: await record(
      bootstrap,
      `SELECT attempt_id, id_soal, answer_json, legacy_answer, is_doubt, revision,
              source, created_at, updated_at
       FROM public.exam_answers WHERE attempt_id=$1`,
      [attemptId]
    ),
  });
  const before = await fixtureRows();
  assert.equal(before.answer.revision, 7);

  for (let idx = 42; idx < manifest.length; idx += 1) {
    await assert.rejects(applyStep(migrator, migrations[idx], true), { code: '22012' });
    await verifyLedger(bootstrap, idx, manifest.slice(0, idx));
    assert.deepEqual(await fixtureRows(), before);
    await applyStep(migrator, migrations[idx]);
    await verifyLedger(bootstrap, idx + 1, manifest.slice(0, idx + 1));
    assert.deepEqual(await fixtureRows(), before);
  }
  await disconnect(migrator);
  milestones.push({ test: 'upgrade 42→49 dengan rollback pada 43..49 dan preservasi record sintetis', reapplied: manifest.length - 42, historical: 42 });

  const runtime = await connect(upgradeDb, 'mas_app_runtime', credentials.mas_app_runtime);
  await assert.rejects(runtime.query('SELECT id FROM auth.users'), { code: '42501' });
  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'ACTIVE');
  await assert.rejects(runtime.query('SELECT public.rpc_admin_archive_operational_exam_data()'), { code: '55P03' });
  await runtime.query('ROLLBACK');
  assert.deepEqual(await fixtureRows(), before);
  await bootstrap.query("UPDATE public.exam_attempts SET status='STOPPED' WHERE id=$1", [attemptId]);

  const studentRuntime = await connect(upgradeDb, 'mas_app_runtime', credentials.mas_app_runtime);
  setPhase('rpc_ujian_resmi');
  await verifyOfficialAdmission({ bootstrap, runtime, studentRuntime, admin, student });
  milestones.push({ test: 'RPC ujian resmi memeriksa token dan kelanjutan serta memblokir pemeliharaan setelah periode aktif berubah', protected: true });
  setPhase('rpc_latihan');
  await startClaims(studentRuntime, student);
  await studentRuntime.query("SET LOCAL lock_timeout = '400ms'");
  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'INACTIVE');
  await assert.rejects(studentRuntime.query(startPractice), { code: '55P03' });
  await studentRuntime.query('ROLLBACK');
  await runtime.query('ROLLBACK');
  await startClaims(studentRuntime, student);
  const { admission } = await record(studentRuntime, startPractice);
  assert.equal(admission.allowed, true);
  assert.equal(admission.mode, 'PRACTICE');
  assert.notEqual(admission.attempt_id, attemptId);
  await studentRuntime.query('ROLLBACK');

  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'INACTIVE');
  const { fence } = await record(runtime, 'SELECT public.rpc_begin_media_maintenance_fence() AS fence');
  await runtime.query('COMMIT');
  await assert.rejects(bootstrap.query("UPDATE public.exam_attempts SET status='IN_PROGRESS' WHERE id=$1", [attemptId]), { code: '55P03' });
  await startClaims(studentRuntime, student);
  await assert.rejects(studentRuntime.query(startPractice), { code: '55P03' });
  await studentRuntime.query('ROLLBACK');
  assert.equal((await record(bootstrap, "SELECT count(*)::int AS count FROM public.exam_attempts WHERE mode='PRACTICE'")).count, 1);
  milestones.push({ test: 'RPC latihan ditolak saat pengunci dipegang, terbuka setelah rollback, dan ditolak saat penanda persisten aktif', protected: true });
  setPhase('pencabutan_sesi');
  await startClaims(runtime, student);
  await assert.rejects(runtime.query('SELECT public.rpc_finish_media_maintenance_fence($1)', [fence]), { code: '42501' });
  await runtime.query('ROLLBACK');
  await bootstrap.query("UPDATE auth.sessions SET status='REVOKED' WHERE id=$1", [admin.sid]);
  await startClaims(runtime, admin);
  await assert.rejects(runtime.query('SELECT public.rpc_finish_media_maintenance_fence($1)', [fence]), { code: '42501' });
  await runtime.query('ROLLBACK');
  const pending = await record(bootstrap, 'SELECT count(*)::int AS count FROM public.exam_maintenance_fence WHERE fence_id=$1', [fence]);
  assert.equal(pending.count, 1);
  assert.deepEqual((await fixtureRows()).answer, before.answer);
  milestones.push({ test: 'peran runtime, aktivitas ujian, penanda, dan pencabutan otorisasi pada skema nyata', protected: true });

  // A02 PERF-26 / PERF-27 PostgreSQL 16 index & query plan verification
  setPhase('perf_explain');
  const idxCounts = await record(
    bootstrap,
    `SELECT count(*)::int AS total_indexes
     FROM pg_indexes
     WHERE schemaname = 'public'
       AND tablename IN ('exam_attempts', 'exam_answers', 'exam_sessions', 'exam_media_assets', 'questions')`
  );
  assert.ok(idxCounts.total_indexes >= 15);
  await bootstrap.query('BEGIN');
  await bootstrap.query('SET LOCAL enable_seqscan = off');
  const explainAns = (
    await bootstrap.query(
      'EXPLAIN (FORMAT JSON) SELECT attempt_id, id_soal, revision FROM public.exam_answers WHERE attempt_id = $1',
      [attemptId]
    )
  ).rows[0]['QUERY PLAN'][0].Plan;
  const explainAtt = (
    await bootstrap.query(
      "EXPLAIN (FORMAT JSON) SELECT id, status FROM public.exam_attempts WHERE id = $1 AND status = 'IN_PROGRESS'",
      [attemptId]
    )
  ).rows[0]['QUERY PLAN'][0].Plan;
  await bootstrap.query('ROLLBACK');
  const hasIndexNode = plan => /Index/i.test(String(plan?.['Node Type'] ?? '')) || (Array.isArray(plan?.Plans) && plan.Plans.some(hasIndexNode));
  assert.equal(hasIndexNode(explainAns), true);
  assert.equal(hasIndexNode(explainAtt), true);
  milestones.push({
    test: 'rencana kueri indeks PostgreSQL 16 (PERF-26/PERF-27)',
    totalIndexes: idxCounts.total_indexes,
    examAnswersNode: explainAns['Node Type'],
    examAttemptsNode: explainAtt['Node Type'],
  });

  await bootstrap.query('DELETE FROM public.exam_maintenance_fence WHERE fence_id = $1', [fence]);
  await disconnect(studentRuntime);
  await disconnect(runtime);
  await disconnect(bootstrap);

  return {
    upgradeDb,
    runtimePassword: credentials.mas_app_runtime,
    preservedAttemptId: attemptId,
    preservedRevision: before.answer.revision,
  };
}
