import assert from 'node:assert/strict';
import { execFile, fork, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { applicationTestEnv } from './uji-sl11-rc11-fixtures.mjs';
import {
  APPROVED_MIGRATION_MANIFEST,
  verifyFilesystemMigrationsAgainstManifest,
  verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/src/db/migrationManifest.ts';

const root = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const hosted = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
const { Client } = createRequire(path.join(root, 'apps/server/package.json'))('pg');

function localPath(relative) {
  const absolute = path.resolve(root, relative);
  assert.ok(absolute.toLowerCase().startsWith(root.toLowerCase() + path.sep), 'Jalur berada di luar workspace');
  assert.equal(fs.realpathSync.native(absolute).toLowerCase(), absolute.toLowerCase(), 'Jalur reparse ditolak');
  return absolute;
}

const command = (file, args) => execute(file, args, { cwd: root, env, windowsHide: true, timeout: 30_000 });
const prefix = APPROVED_MIGRATION_MANIFEST.slice(0, 49);
const manifest = APPROVED_MIGRATION_MANIFEST;
const emptyPort = net.createServer();
const apiModules = process.argv.includes('--api') ? await Promise.all([
  import('../../apps/server/dist/config/env.js'), import('../../apps/server/dist/app.js'), import('../../apps/server/dist/auth/jwt.js'),
]) : null;
const requestedDbPort = apiModules?.[0].ISOLATED_SL2_DB_PORT ?? 0;
await new Promise((resolve, reject) => emptyPort.once('error', reject).listen(requestedDbPort, '127.0.0.1', resolve));
const port = emptyPort.address().port;
await new Promise((resolve, reject) => emptyPort.close((err) => err ? reject(err) : resolve()));

const dbName = 'mas_v4_sl2_test_ci_execution';
const clusterName = 'kusuma-ci-execution';
const password = randomBytes(24).toString('base64url');
const migratorPassword = randomBytes(24).toString('base64url');
const runtimePassword = randomBytes(24).toString('base64url');
const binDir = hosted ? '/usr/lib/postgresql/16/bin' : localPath(process.argv[2]);
const binary = (name) => path.join(binDir, name + (process.platform === 'win32' ? '.exe' : ''));
const postgres = binary('postgres');
const basePath = hosted ? root : localPath('data/private');
assert.match((await command(postgres, ['--version'])).stdout, /\b16\.\d+\b/);
const runDir = fs.mkdtempSync(path.join(basePath, '.uji-pg16-execution-'));
const cluster = path.join(runDir, 'cluster');
const passwordFile = path.join(runDir, 'password.tmp');
const clients = new Set();
let processHandle;
let exitObserved;

async function connect(database, user = 'postgres', userPassword = password) {
  const client = new Client({ host: '127.0.0.1', port, database, user, password: userPassword, connectionTimeoutMillis: 800 });
  await client.connect();
  clients.add(client);
  return client;
}

async function apply(client, item, { interruptBeforeCommit = false } = {}) {
  await client.query('BEGIN');
  try {
    await client.query(fs.readFileSync(path.join(root, item.relativePath), 'utf8'));
    await client.query(`INSERT INTO mas_meta.schema_migrations (seq_no,migration_name,source_category,sha256_hex,byte_size)
      VALUES ($1,$2,$3,$4,$5)`, [item.seqNo, item.migrationName, item.sourceCategory, item.sha256, item.byteSize]);
    if (interruptBeforeCommit) throw new Error('SIMULATED_FAILURE_BEFORE_COMMIT');
    assert.equal((await client.query('COMMIT')).command, 'COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw new Error(`Migrasi ${item.seqNo} gagal · SQLSTATE ${error.code ?? 'unknown'} · ${error.message}`, { cause: error });
  }
}

const first = async (client, sql, input) => (await client.query(sql, input)).rows[0];
const result = async (client, sql, input) => (await first(client, sql, input)).result;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const status = (phase) => console.log(`PG16_NATIVE|${phase}|PASS`);

async function action(runtime, name, payload) {
  return result(runtime, 'SELECT auth.rpc_internal_session_lifecycle($1, $2::jsonb) AS result', [name, JSON.stringify(payload)]);
}

async function withClaims(client, claims, run) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await client.query('SET LOCAL ROLE authenticated');
    const value = await run(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function seedFixture(bootstrap) {
  const student = randomUUID();
  const otherStudent = randomUUID();
  const admin = randomUUID();
  const proctor = randomUUID();
  for (const [id, role, entity] of [[student, 'SISWA', 'UJI-S1'], [otherStudent, 'SISWA', 'UJI-S2'], [admin, 'ADMIN', 'UJI-ADM'], [proctor, 'PENGAWAS', 'UJI-PROC']]) {
    await bootstrap.query('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
    await bootstrap.query('INSERT INTO public.user_roles (user_id,role,linked_entity_id,active) VALUES ($1,$2,$3,true)', [id, role, entity]);
  }
  await bootstrap.query(`INSERT INTO public.students (auth_user_id,id_siswa,nama,kelas,username,credential_state)
    VALUES ($1,'UJI-S1','Siswa Uji Satu','X/A','uji-s1','ACTIVE'), ($2,'UJI-S2','Siswa Uji Dua','X/A','uji-s2','ACTIVE')`, [student, otherStudent]);
  await bootstrap.query(`INSERT INTO public.proctors (auth_user_id,id_pengawas,nama,username,status,credential_state,is_teacher,is_proctor,assigned_mapel)
    VALUES ($1,'UJI-PROC','Staf Uji','uji-proc','AKTIF','ACTIVE',TRUE,TRUE,ARRAY['MTK'])`, [proctor]);
  const roleSessions = {};
  for (const [label, user, role] of [['admin', admin, 'ADMIN'], ['proctor', proctor, 'PENGAWAS']]) {
    roleSessions[label] = (await first(bootstrap, `INSERT INTO auth.sessions
      (user_id,app_role,client_type,device_id,last_reauth_at,expires_at)
      VALUES ($1,$2,'WEB_BROWSER',$3,now(),now() + interval '1 hour') RETURNING id`, [user, role, label])).id;
  }
  const token = randomBytes(5).toString('hex').toUpperCase();
  await bootstrap.query(`UPDATE public.exam_periods SET is_current = FALSE WHERE is_current;
    INSERT INTO public.exam_periods (period_id,nama_periode,academic_year,semester,exam_type,is_current,status)
    VALUES ('UJI-PEMILIK-A','Ujian Sintetis A','2026/2027','GANJIL','SINTETIS',TRUE,'AKTIF'),
           ('UJI-PEMILIK-B','Ujian Sintetis B','2026/2027','GENAP','SINTETIS',FALSE,'DRAFT');
    INSERT INTO public.rooms (ruang_id,nama_ruang,period_id) VALUES ('UJI-R-A','Ruang A','UJI-PEMILIK-A');
    INSERT INTO public.question_packages (paket_id,nama_paket,mapel,mode_default,period_id)
    VALUES ('UJI-PAK-A','Paket A','MTK','OFFICIAL','UJI-PEMILIK-A'), ('UJI-PAK-B','Paket B','KIM','OFFICIAL','UJI-PEMILIK-B');
    INSERT INTO public.questions (paket_id,id_soal,urutan,jenis_soal,pertanyaan_html,opsi_a,opsi_b,kunci_jawaban,poin,status)
    VALUES ('UJI-PAK-A','UJI-Q-A',1,'PG','<p>Soal sintetis</p>','Opsi A','Opsi B','A',10,'AKTIF');`);
  await bootstrap.query(`INSERT INTO public.exam_sessions (sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
    SELECT 'UJI-SESI-A','Jadwal A',started::date,started::time,(started + interval '90 minutes')::time,90,$1,'AKTIF','UJI-PEMILIK-A'
    FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS started) s`, [token]);
  await bootstrap.query(`INSERT INTO public.exam_participants (peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
    VALUES ('UJI-EP-A','UJI-SESI-A','UJI-S1','UJI-PAK-A','MTK','UJI-R-A','UJI-PEMILIK-A')`);
  const mediaKey = `packages/UJI-PAK-A/UJI-Q-A/${randomUUID()}-sintetis.png`;
  await bootstrap.query(`INSERT INTO public.school_settings(key,value) VALUES ('exam_media_storage_enabled','true')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await bootstrap.query(`INSERT INTO public.exam_media_assets(object_key,paket_id,id_soal,mime_type,size_bytes,sha256_hex)
    VALUES ($1,'UJI-PAK-A','UJI-Q-A','image/png',16,$2)`, [mediaKey, digest('media-sintetis')]);
  const historic = (await first(bootstrap, `INSERT INTO public.exam_attempts (attempt_code,mode,paket_id,id_siswa,status)
    VALUES ('HISTORIS-UJI','PRACTICE','UJI-PAK-B','UJI-S2','SUBMITTED') RETURNING to_jsonb(exam_attempts) as row`)).row;
  return { student, otherStudent, admin, proctor, roleSessions, token, historic, mediaKey };
}

async function verifyOwnership(bootstrap, fixture) {
  const connectRuntime = () => connect(dbName, 'mas_app_runtime', runtimePassword);
  let a = await connectRuntime();
  const b = await connectRuntime();
  const ops = await connectRuntime();
  const pidB = (await first(b, 'SELECT pg_backend_pid() AS id')).id;
  const pidOps = (await first(ops, 'SELECT pg_backend_pid() AS id')).id;
  const jwt = (user, sid, role = 'SISWA') => ({ sub: user, sid, app_role: role, role: 'authenticated', env: 'OFFICIAL' });
  const version = async (id) => Number((await first(bootstrap, 'SELECT auth_version FROM auth.users WHERE id=$1', [id])).auth_version);
  const refreshHashes = new Map();
  const acquire = async (runtime, user, device, expectedVersion) => {
    const hash = digest(randomUUID());
    const out = await action(runtime, 'ACQUIRE', { user_id: user, app_role: 'SISWA', device_id: device,
      expected_auth_version: expectedVersion ?? await version(user), client_type: 'WEB_BROWSER', refresh_token_hash: hash });
    assert.equal(out.acquired, true, out.code);
    refreshHashes.set(out.session_id, hash);
    return jwt(user, out.session_id);
  };
  const originalAuthVersion = await version(fixture.student);
  const [one, two] = await Promise.all([acquire(a, fixture.student, 'browser-A', originalAuthVersion), acquire(b, fixture.student, 'browser-B', originalAuthVersion)]);
  const third = await acquire(ops, fixture.student, 'browser-C');
  const foreign = await acquire(ops, fixture.otherStudent, 'browser-lain');
  assert.notEqual(one.sid, two.sid);
  const admin = jwt(fixture.admin, fixture.roleSessions.admin, 'ADMIN');
  const adminVersion = await version(fixture.admin);
  await withClaims(b, two, (tx) => tx.query('SELECT public.rpc_get_student_official_schedule()'));
  const before = await result(bootstrap, 'SELECT count(*)::int AS result FROM public.exam_attempts WHERE id_siswa=$1 AND status=$2', ['UJI-S1', 'IN_PROGRESS']);
  assert.equal(before, 0);
  assert.deepEqual((await first(bootstrap, 'SELECT count(*)::int AS owners FROM auth.exam_execution_owners')).owners, 0);
  status('ORDINARY_AUTH_TWO_SESSIONS_SCHEDULE_NO_LOCK');

  const start = "SELECT public.rpc_start_official_exam('UJI-SESI-A','UJI-PAK-A',$1,$2,true) AS result";
  const resume = "SELECT public.rpc_resume_official_exam('UJI-SESI-A','UJI-PAK-A',$1) AS result";
  const nonce = randomBytes(32).toString('base64url');
  const questions = 'SELECT public.rpc_get_attempt_questions($1) AS result';
  const getOwner = (attempt) => first(bootstrap, 'SELECT session_id,generation,released_at FROM auth.exam_execution_owners WHERE attempt_id=$1', [attempt]);
  const waitForLock = async (pid) => {
    for (let n = 0; n < 50; n += 1) {
      const row = await first(bootstrap, 'SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid]);
      if (row?.wait_event_type === 'Lock') return;
      await delay(20);
    }
    assert.fail('Operasi pesaing tidak teramati menunggu lock');
  };
  let rival;
  const started = await withClaims(a, one, async (tx) => {
    const admission = await result(tx, start, [fixture.token, nonce]);
    assert.equal(admission.allowed, true, JSON.stringify(admission));
    rival = withClaims(b, two, (other) => result(other, start, [fixture.token, nonce]));
    rival.catch(() => {});
    await waitForLock(pidB);
    return admission;
  });
  await assert.rejects(rival, { message: 'EXAM_EXECUTION_OWNED_ELSEWHERE' });
  const attemptId = started.attempt_id;
  const media = 'SELECT public.rpc_sl5_authorize_exam_media_object($1) AS result';
  assert.equal((await getOwner(attemptId)).session_id, one.sid);
  await assert.rejects(withClaims(b, two, (tx) => result(tx, resume, [nonce])), { message: 'EXAM_EXECUTION_OWNED_ELSEWHERE' });
  await assert.rejects(withClaims(b, two, (tx) => result(tx, questions, [attemptId])), { message: 'EXAM_EXECUTION_OWNED_ELSEWHERE' });
  await withClaims(a, one, (tx) => result(tx, questions, [attemptId]));
  assert.equal((await withClaims(a, one, (tx) => result(tx, media, [fixture.mediaKey]))).allowed, true);
  assert.equal((await withClaims(b, two, (tx) => result(tx, media, [fixture.mediaKey]))).allowed, false);
  clients.delete(a);
  await a.end();
  assert.equal((await getOwner(attemptId)).session_id, one.sid);
  a = await connectRuntime();
  const rotated = await result(a, 'SELECT auth.rpc_internal_refresh_rotate($1,$2,$3,$4) AS result',
    [refreshHashes.get(one.sid), digest(randomUUID()), 'browser-A', digest(randomUUID())]);
  assert.equal(rotated.ok, true, rotated.code);
  assert.equal(rotated.session_id, one.sid);
  assert.equal((await getOwner(attemptId)).session_id, one.sid);
  const late = await acquire(ops, fixture.student, 'browser-D');
  assert.equal((await getOwner(attemptId)).session_id, one.sid);
  assert.equal(await version(fixture.student), originalAuthVersion);
  status('CONCURRENT_ADMISSION_QUESTIONS_MEDIA_AND_REFRESH_GUARD');

  const oldRevoke = await action(ops, 'REVOKE_SESSION', {
    caller_user_id: admin.sub, caller_session_id: admin.sid, expected_auth_version: adminVersion,
    target_user_id: fixture.student, target_session_id: third.sid, reason: 'Sesi sintetis usang',
  });
  assert.equal(oldRevoke.revoked_count, 1, JSON.stringify(oldRevoke));
  assert.equal(await version(fixture.student), originalAuthVersion);
  assert.equal((await getOwner(attemptId)).session_id, one.sid);
  const ownerRevoke = await action(ops, 'REVOKE_SESSION', {
    caller_user_id: admin.sub, caller_session_id: admin.sid, expected_auth_version: adminVersion,
    target_user_id: fixture.student, target_session_id: one.sid, reason: 'Harus ditolak',
  });
  assert.equal(ownerRevoke.code, 'EXAM_EXECUTION_OR_TRANSFER_ACTIVE');
  status('REVOKE_EXACT_ORDINARY_PRESERVES_OWNER_AND_AUTH_VERSION');

  const context = await withClaims(ops, admin, (tx) => result(tx, 'SELECT public.rpc_admin_exam_device_context($1) AS result', [fixture.student]));
  assert.equal(context.attempt.owner_session_id, one.sid);
  assert.ok(context.sessions.some((session) => session.session_id === two.sid && session.eligible_target));
  const makeTransfer = (target, overrides = {}) => ({
    caller_user_id: admin.sub, caller_session_id: admin.sid, expected_auth_version: adminVersion,
    attempt_id: attemptId, target_session_id: target.sid, expected_owner_session_id: one.sid,
    expected_generation: 1, reason: 'Pemindahan perangkat sintetis', confirm_action: true,
    idempotency_key_hash: digest(randomUUID()), request_fingerprint_hash: digest(randomUUID()), ...overrides,
  });
  const transfer = (input) => action(ops, 'TRANSFER_EXAM_EXECUTION', input);
  assert.equal((await transfer(makeTransfer(foreign))).code, 'EXAM_TRANSFER_TARGET_UNAVAILABLE');
  assert.equal((await transfer(makeTransfer(two, { caller_user_id: fixture.proctor, caller_session_id: fixture.roleSessions.proctor }))).code, 'FORBIDDEN');
  assert.equal((await transfer(makeTransfer(two, { expected_generation: 2 }))).code, 'EXAM_TRANSFER_OWNER_CHANGED');
  assert.equal((await getOwner(attemptId)).session_id, one.sid);

  const save = 'SELECT public.rpc_save_answer_batch($1,$2::jsonb,true,0,NULL,$3,$4,$5) AS result';
  const lease = 'SELECT public.rpc_claim_exam_writer_lease($1,$2,$3,0,NULL,false,$4) AS result';
  const answers = JSON.stringify([{ id_soal: 'UJI-Q-A', answer: 'A', answer_json: 'A' }]);
  const transferInput = makeTransfer(two);
  let switching;
  await withClaims(a, one, async (tx) => {
    const writer = await result(tx, lease, [attemptId, 'tab-A', nonce, 'browser-A']);
    assert.equal(writer.claimed, true, JSON.stringify(writer));
    const saved = await result(tx, save, [attemptId, answers, nonce, randomUUID(), writer.writer_lease_epoch]);
    assert.equal(saved.saved, true, JSON.stringify(saved));
    switching = transfer(transferInput);
    switching.catch(() => {});
    await waitForLock(pidOps);
    assert.equal((await getOwner(attemptId)).session_id, one.sid);
  });
  const moved = await switching;
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.response_body.generation, 2);
  assert.equal((await getOwner(attemptId)).session_id, two.sid);
  assert.equal((await transfer(transferInput)).idempotent_replay, true);
  await assert.rejects(withClaims(a, one, (tx) => result(tx, save, [attemptId, answers, nonce, randomUUID(), 1])), { message: 'EXAM_EXECUTION_OWNED_ELSEWHERE' });
  assert.equal((await first(bootstrap, 'SELECT status FROM auth.sessions WHERE id=$1', [one.sid])).status, 'ACTIVE');
  assert.equal((await withClaims(a, one, (tx) => result(tx, media, [fixture.mediaKey]))).allowed, false);
  assert.equal((await withClaims(b, two, (tx) => result(tx, media, [fixture.mediaKey]))).allowed, true);
  assert.equal((await first(bootstrap, 'SELECT count(*)::int AS n FROM public.exam_answers WHERE attempt_id=$1', [attemptId])).n, 1);
  const resumed = await withClaims(b, two, (tx) => result(tx, resume, [randomBytes(32).toString('base64url')]));
  assert.equal(resumed.attempt_id, attemptId);
  assert.equal(resumed.deadline_at, started.deadline_at);
  assert.notEqual(resumed.continuity_nonce, nonce);
  await withClaims(a, one, (tx) => tx.query('SELECT public.rpc_get_student_official_schedule()'));
  assert.equal((await action(ops, 'LOGOUT', { session_id: one.sid, user_id: one.sub })).logged_out, true);
  assert.equal(await version(fixture.student), originalAuthVersion);
  assert.equal((await getOwner(attemptId)).session_id, two.sid);
  status('ATOMIC_TRANSFER_ASYNC_AUTOSAVE_RACE_IDEMPOTENT_REPLAY_AND_RECOVERY');

  const submit = 'SELECT public.rpc_submit_exam_attempt($1,$2::jsonb,\'SELESAI\',0,NULL,$3,$4,$5) AS result';
  let moreTransfer;
  await withClaims(b, two, async (tx) => {
    const writer = await result(tx, lease, [attemptId, 'tab-B', resumed.continuity_nonce, 'browser-B']);
    assert.equal(writer.claimed, true, JSON.stringify(writer));
    const submitted = await result(tx, submit, [attemptId, '[]', resumed.continuity_nonce, randomUUID(), writer.writer_lease_epoch]);
    assert.equal(submitted.submitted, true, JSON.stringify(submitted));
    moreTransfer = transfer(makeTransfer(late, { expected_owner_session_id: two.sid, expected_generation: 2 }));
    moreTransfer.catch(() => {});
    await waitForLock(pidOps);
  });
  assert.equal((await moreTransfer).code, 'EXAM_TRANSFER_ATTEMPT_INACTIVE');
  assert.ok((await getOwner(attemptId)).released_at);
  status('SUBMIT_RACE_RELEASE_CONFIRMED_OWNER');
  return { admin, runtime: ops };
}

async function verifyPeriodsAndAudit(bootstrap, fixture, { admin, runtime }) {
  const adminQuery = (sql, params) => withClaims(runtime, admin, (tx) => tx.query(sql, params));
  const adminResult = (sql, params) => withClaims(runtime, admin, (tx) => result(tx, sql, params));
  await adminQuery(`INSERT INTO public.exam_sessions(sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
    VALUES ('UJI-SESI-B','Jadwal Draf B',current_date+7,'07:00','08:30',90,$1,'DRAFT','UJI-PEMILIK-B')`, [randomBytes(5).toString('hex').toUpperCase()]);
  await adminQuery(`INSERT INTO public.rooms(ruang_id,nama_ruang,period_id) VALUES ('UJI-R-B','Kelompok Ruang B','UJI-PEMILIK-B')`);
  await adminQuery(`INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
    VALUES ('UJI-EP-B','UJI-SESI-B','UJI-S2','UJI-PAK-B','KIM','UJI-R-B','UJI-PEMILIK-B')`);
  await assert.rejects(adminQuery(`INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
    VALUES ('UJI-CROSS','UJI-SESI-B','UJI-S1','UJI-PAK-A','MTK','UJI-R-B','UJI-PEMILIK-B')`), { code: '23514' });
  await assert.rejects(adminQuery("UPDATE public.exam_sessions SET period_id='UJI-PEMILIK-B' WHERE sesi_id='UJI-SESI-A'"), { code: '23514' });
  const summary = 'SELECT public.rpc_admin_list_exam_session_summaries($1) AS result';
  await assert.rejects(adminResult(summary, ['UJI-TIDAK-ADA']), { code: '22023' });
  for (const label of ['A', 'B']) {
    const rows = await adminResult(summary, ['UJI-PEMILIK-' + label]);
    assert.deepEqual(rows.map((row) => row.sesi_id), ['UJI-SESI-' + label]);
    assert.equal(rows[0].participant_count, 1);
  }
  const finish = "UPDATE public.exam_periods SET is_current=TRUE,status='AKTIF' WHERE period_id='UJI-PEMILIK-B'";
  await assert.rejects(adminQuery(finish), { code: '55P03' });
  await bootstrap.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id='UJI-SESI-A'");
  await assert.rejects(withClaims(runtime, admin, async (tx) => {
    await tx.query("UPDATE public.exam_periods SET is_current=FALSE WHERE period_id='UJI-PEMILIK-A'");
    await tx.query(finish);
  }), { message: 'EXAM_PERIOD_NOT_READY' });
  assert.equal((await first(bootstrap, 'SELECT public.current_exam_period_id() AS id')).id, 'UJI-PEMILIK-A');
  status('DRAFT_SCHEDULE_PARTICIPANT_ISOLATION_AND_PUBLICATION_GUARD');

  const staff = { sub: fixture.proctor, sid: fixture.roleSessions.proctor, app_role: 'PENGAWAS', role: 'authenticated', env: 'OFFICIAL' };
  const workspace = 'SELECT public.rpc_teacher_exam_workspace($1) AS result';
  await assert.rejects(withClaims(runtime, staff, (tx) => result(tx, workspace, [null])), { code: '42501' });
  const switched = await action(runtime, 'SYNC_STAFF_ROLE', { user_id: staff.sub, session_id: staff.sid, target_role: 'GURU' });
  assert.equal(switched.switched, true, JSON.stringify(switched));
  const guru = { ...staff, app_role: 'GURU' };
  const list = (period) => withClaims(runtime, guru, (tx) => result(tx, workspace, [period]));
  assert.deepEqual((await list(null)).rows.map((row) => row.period_id), ['UJI-PEMILIK-A']);
  assert.deepEqual((await list('UJI-PEMILIK-A')).rows.map((row) => row.paket_id), ['UJI-PAK-A']);
  assert.deepEqual((await list('UJI-PEMILIK-B')).rows, []);
  assert.equal((await action(runtime, 'SYNC_STAFF_ROLE', { user_id: staff.sub, session_id: staff.sid, target_role: 'PENGAWAS' })).switched, true);
  status('DUAL_STAFF_ROLE_AND_TEACHER_EXAM_SCOPE');

  const sim = randomUUID();
  const simSession = randomUUID();
  await bootstrap.query("INSERT INTO auth.users(id,email,account_env) VALUES ($1,$2,'SIMULATION')", [sim, sim + '@example.invalid']);
  await bootstrap.query(`INSERT INTO auth.sessions(id,user_id,app_role,account_env,client_type,device_id,expires_at)
    VALUES ($1,$2,'SISWA','SIMULATION','WEB_BROWSER','sintetis', now()+interval '1 hour')`, [simSession, sim]);
  const simEvent = (await first(bootstrap, `INSERT INTO auth.session_audit_logs(event_type,user_id,session_id,reason)
    VALUES ('LOGIN_SUCCESS',$1,$2,'Uji sintetis') RETURNING to_jsonb(session_audit_logs) AS row`, [sim, simSession])).row;
  const actualEvent = (await first(bootstrap, "SELECT id FROM auth.session_audit_logs WHERE user_id=$1 AND event_type='LOGIN_SUCCESS' LIMIT 1", [fixture.student])).id;
  const preview = 'SELECT public.rpc_admin_preview_audit_diagnostic($1) AS result';
  const classify = 'SELECT public.rpc_admin_classify_audit_diagnostic($1,$2) AS result';
  assert.equal((await adminResult(preview, [actualEvent])).eligible, false);
  await assert.rejects(adminResult(classify, [actualEvent, 'Tidak bisa terverifikasi']), { code: '42501' });
  assert.equal((await adminResult(preview, [simEvent.id])).eligible, true);
  assert.equal((await adminResult(classify, [simEvent.id, 'Sesi simulasi terverifikasi'])).affected_records, 1);
  assert.equal((await adminResult(classify, [simEvent.id, 'Ulangi tanpa mengganti bukti'])).affected_records, 0);
  assert.deepEqual((await first(bootstrap, 'SELECT to_jsonb(e) AS row FROM auth.session_audit_logs e WHERE id=$1', [simEvent.id])).row, simEvent);
  const search = "SELECT public.rpc_admin_list_audit_logs_by_view('session',p_audit_view=>$1) AS result";
  const operational = (await adminResult(search, ['operational'])).items;
  assert.ok(operational.find((row) => row.id === actualEvent));
  assert.ok(!operational.find((row) => row.id === simEvent.id));
  assert.deepEqual((await adminResult(search, ['diagnostic'])).items.map((row) => row.id), [simEvent.id]);
  assert.ok((await adminResult(search, ['all'])).items.some((row) => row.id === simEvent.id));
  status('AUDIT_APPEND_ONLY_EXACT_PREVIEW_AND_FILTER');
  return admin;
}

async function seedLoadProfile(bootstrap, { scope, cohort, examinees, roomCount, assignStaff }) {
  const token = randomBytes(5).toString('hex').toUpperCase();
  const records = (await bootstrap.query(`WITH identities AS MATERIALIZED (
    SELECT gen_random_uuid() AS id,$2||'-'||lpad(i::text,3,'0') AS entity FROM generate_series(1,$1::int) i
  ), new_users AS (
    INSERT INTO auth.users(id,email) SELECT id,entity||'@example.invalid' FROM identities RETURNING id,auth_version
  ), roles AS (
    INSERT INTO public.user_roles(user_id,role,linked_entity_id,active) SELECT id,'SISWA',entity,TRUE FROM identities
  ), student_rows AS (
    INSERT INTO public.students(auth_user_id,id_siswa,nama,kelas,username,credential_state)
    SELECT id,entity,'Peserta Sintetis','X/A',lower(entity),'ACTIVE' FROM identities
  ) SELECT n.id,n.auth_version,i.entity FROM new_users n JOIN identities i ON i.id=n.id ORDER BY i.entity`, [cohort, scope])).rows;
  assert.equal(records.length, cohort);
  await bootstrap.query(`INSERT INTO public.exam_sessions(sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
    SELECT $1,'Sesi beban sintetis',t::date,t::time,(t + interval '90 minutes')::time,90,$2,'AKTIF','UJI-PEMILIK-A'
    FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS t) s`, [scope, token]);
  const roomIds = assignStaff ? Array.from({ length: roomCount }, (_, index) => scope + '-R-' + (index + 1)) : ['UJI-R-A'];
  const staff = [];
  if (assignStaff) {
    for (const roomId of roomIds) {
      const person = randomUUID();
      await bootstrap.query("INSERT INTO public.rooms(ruang_id,nama_ruang,kapasitas,period_id) VALUES ($1,$1,36,'UJI-PEMILIK-A')", [roomId]);
      await bootstrap.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [person, person + '@example.invalid']);
      await bootstrap.query("INSERT INTO public.user_roles(user_id,role,linked_entity_id,active) VALUES ($1,'PENGAWAS',$2,true)", [person, roomId]);
      await bootstrap.query(`INSERT INTO public.proctors(auth_user_id,id_pengawas,nama,username,credential_state,is_proctor)
        VALUES ($1,$2,'Pengawas sintetis',lower($2),'ACTIVE',true)`, [person, roomId]);
      const session = await first(bootstrap, `INSERT INTO auth.sessions(user_id,app_role,client_type,device_id,expires_at)
        VALUES ($1,'PENGAWAS','WEB_BROWSER',$2,now()+interval '1 hour') RETURNING id`, [person, roomId]);
      await bootstrap.query(`INSERT INTO public.proctor_session_assignments(id_penugasan,sesi_id,id_pengawas,ruang_id,status,period_id)
        VALUES ($1,$2,$1,$1,'AKTIF','UJI-PEMILIK-A')`, [roomId, scope]);
      staff.push({ roomId, claims: { sub: person, sid: session.id, role: 'authenticated', app_role: 'PENGAWAS', env: 'OFFICIAL' } });
    }
  }
  await bootstrap.query(`INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
    SELECT 'EP-'||s.entity,$1,s.entity,'UJI-PAK-A','MTK',($3::text[])[((s.ordinal-1) % $4::int + 1)::int],'UJI-PEMILIK-A'
    FROM unnest($2::text[]) WITH ORDINALITY s(entity,ordinal)`,
  [scope, records.slice(0, examinees).map((record) => record.entity), roomIds, roomCount]);
  return { records, staff, token };
}

async function verifyTargetedLoad(bootstrap, admin) {
  const schoolProfile = process.argv.includes('--school-load');
  const cohort = 427;
  const examinees = schoolProfile ? cohort : 48;
  const roomCount = schoolProfile ? 12 : 1;
  const workerCount = schoolProfile ? 6 : 4;
  const scope = 'UJI-LOAD-A';
  const workers = await Promise.all(Array.from({ length: workerCount }, () => connect(dbName, 'mas_app_runtime', runtimePassword)));
  const monitor = await connect(dbName, 'mas_app_runtime', runtimePassword);
  const { records, staff, token } = await seedLoadProfile(bootstrap, { scope, cohort, examinees, roomCount, assignStaff: schoolProfile });
  const loadStarted = performance.now();
  const samples = {};
  async function measured(phase, run) {
    const since = performance.now();
    const value = await run();
    (samples[phase] ??= []).push(performance.now() - since);
    return value;
  }
  async function batches(input, run) {
    let index = 0;
    await Promise.all(workers.map(async (connection) => {
      while (index < input.length) {
        const record = input[index++];
        await run(connection, record);
      }
    }));
  }
  await batches(records, async (worker, item) => {
    const refreshHash = digest(randomUUID());
    const session = await measured('acquire_session_sql', () => action(worker, 'ACQUIRE', {
      user_id: item.id, app_role: 'SISWA', expected_auth_version: Number(item.auth_version),
      client_type: 'WEB_BROWSER', device_id: item.entity, refresh_token_hash: refreshHash,
    }));
    assert.equal(session.acquired, true, session.code);
    item.jwt = { sub: item.id, sid: session.session_id, role: 'authenticated', app_role: 'SISWA', env: 'OFFICIAL' };
    if (schoolProfile && item === records[0]) item.refreshHash = refreshHash;
  });
  const selected = records.slice(0, examinees);
  const started = 'SELECT public.rpc_start_official_exam($1,$2,$3,$4,true) AS result';
  const save = 'SELECT public.rpc_save_answer_batch($1,$2::jsonb,true,0,NULL,$3,$4,NULL) AS result';
  const submit = "SELECT public.rpc_submit_exam_attempt($1,'[]'::jsonb,'SELESAI',0,NULL,$2,$3,$4) AS result";
  await batches(selected, async (worker, item) => {
    item.nonce = randomBytes(32).toString('base64url');
    const receipt = await measured('start_exam_sql', () => withClaims(worker, item.jwt, (tx) => result(tx, started, [scope, 'UJI-PAK-A', token, item.nonce])));
    assert.equal(receipt.allowed, true, receipt.reason);
    item.attempt = receipt.attempt_id;
  });
  assert.equal((await first(bootstrap, 'SELECT count(*)::int AS n FROM public.exam_attempts WHERE sesi_id=$1 AND status=$2', [scope, 'IN_PROGRESS'])).n, examinees);
  await Promise.all([
    batches(selected, async (worker, item) => {
      if (schoolProfile) {
        const questions = await measured('question_delivery_sql', () => withClaims(worker, item.jwt, (tx) => result(tx,
          'SELECT public.rpc_get_attempt_questions($1) AS result', [item.attempt])));
        assert.ok(Array.isArray(questions) ? questions.length === 1 : Array.isArray(questions.questions) && questions.questions.length === 1);
      }
      const saved = await measured('autosave_sql', () => withClaims(worker, item.jwt, (tx) => result(tx, save,
        [item.attempt, JSON.stringify([{ id_soal: 'UJI-Q-A', answer: 'A', answer_json: 'A' }]), item.nonce, randomUUID()])));
      assert.equal(saved.saved, true, saved.reason);
    }),
    (async () => {
      for (let i = 0; i < (schoolProfile ? staff.length : 8); i += 1) {
        const snapshot = await measured('admin_monitoring_sql', () => withClaims(monitor, admin, (tx) => result(tx,
          'SELECT public.rpc_get_admin_monitoring_snapshot($1) AS result', [scope])));
        assert.equal(snapshot.total_matching, examinees);
        if (schoolProfile) {
          const { roomId, claims } = staff[i];
          const own = await measured('proctor_monitoring_sql', () => withClaims(monitor, claims, (tx) => result(tx,
            'SELECT public.rpc_get_proctor_room_snapshot($1,$2) AS result', [scope, roomId])));
          assert.ok(own.participants.length >= 35 && own.participants.length <= 36);
          assert.ok(own.participants.every((row) => row.ruang_id === roomId));
        }
      }
    })(),
  ]);
  const summary = await withClaims(monitor, admin, (tx) => result(tx, "SELECT public.rpc_admin_list_exam_session_summaries('UJI-PEMILIK-A') AS result"));
  assert.equal(summary.find((entry) => entry.sesi_id === scope)?.participant_count, examinees);
  if (schoolProfile) {
    const item = selected[0];
    const old = item.jwt;
    const previous = await first(bootstrap, 'SELECT deadline_at FROM public.exam_attempts WHERE id=$1', [item.attempt]);
    const refreshed = await measured('refresh_sql', () => result(monitor,
      'SELECT auth.rpc_internal_refresh_rotate($1,$2,$3,$4) AS result', [item.refreshHash, digest(randomUUID()), item.entity, digest(randomUUID())]));
    assert.equal(refreshed.ok, true, refreshed.code);
    const target = await action(monitor, 'ACQUIRE', { user_id: item.id, app_role: 'SISWA', expected_auth_version: Number(item.auth_version),
      device_id: item.entity + '-perangkat-baru', client_type: 'WEB_BROWSER', refresh_token_hash: digest(randomUUID()) });
    assert.equal(target.acquired, true, target.code);
    const adminVersion = (await first(bootstrap, 'SELECT auth_version FROM auth.users WHERE id=$1', [admin.sub])).auth_version;
    const moved = await measured('transfer_sql', () => action(monitor, 'TRANSFER_EXAM_EXECUTION', {
      caller_user_id: admin.sub, caller_session_id: admin.sid, expected_auth_version: Number(adminVersion), attempt_id: item.attempt,
      target_session_id: target.session_id, expected_owner_session_id: old.sid, expected_generation: 1,
      reason: 'Pemulihan perangkat siswa sintetis pada uji beban', confirm_action: true,
      idempotency_key_hash: digest(randomUUID()), request_fingerprint_hash: digest(randomUUID()),
    }));
    assert.equal(moved.ok, true, moved.code);
    await assert.rejects(withClaims(monitor, old, (tx) => result(tx, 'SELECT public.rpc_get_attempt_questions($1) AS result', [item.attempt])),
      { message: 'EXAM_EXECUTION_OWNED_ELSEWHERE' });
    item.jwt = { ...old, sid: target.session_id };
    const resumed = await measured('reconnect_sql', () => withClaims(monitor, item.jwt, (tx) => result(tx,
      "SELECT public.rpc_resume_official_exam($1,'UJI-PAK-A',$2) AS result", [scope, randomUUID()])));
    assert.equal(resumed.attempt_id, item.attempt);
    assert.equal(new Date(resumed.deadline_at).toISOString(), previous.deadline_at.toISOString());
    item.nonce = resumed.continuity_nonce;
    const lease = await withClaims(monitor, item.jwt, (tx) => result(tx,
      "SELECT public.rpc_claim_exam_writer_lease($1,'tab-beban-baru',$2,0,NULL,false,$3) AS result",
      [item.attempt, item.nonce, item.entity + '-perangkat-baru']));
    assert.equal(lease.claimed, true, lease.reason);
    item.writerEpoch = lease.writer_lease_epoch;
  }
  await batches(selected, async (worker, item) => {
    const receipt = await measured('submit_sql', () => withClaims(worker, item.jwt, (tx) => result(tx, submit,
      [item.attempt, item.nonce, randomUUID(), item.writerEpoch ?? null])));
    assert.equal(receipt.submitted, true, receipt.reason);
  });
  assert.equal((await first(bootstrap, 'SELECT count(*)::int AS n FROM public.exam_attempts WHERE sesi_id=$1 AND status=$2', [scope, 'SUBMITTED'])).n, examinees);
  const integrity = await first(bootstrap, `SELECT count(DISTINCT a.id)::int AS attempts,
    count(ans.attempt_id)::int AS answers, count(r.attempt_id)::int AS results
    FROM public.exam_attempts a LEFT JOIN public.exam_answers ans ON ans.attempt_id=a.id
    LEFT JOIN public.exam_results r ON r.attempt_id=a.id WHERE a.sesi_id=$1`, [scope]);
  assert.deepEqual(integrity, { attempts: examinees, answers: examinees, results: examinees });
  const timings = Object.fromEntries(Object.entries(samples).map(([name, values]) => {
    const ordered = values.sort((a, b) => a - b);
    const percentile = (p) => Number(ordered[Math.ceil(ordered.length * p) - 1].toFixed(2));
    return [name, { n: ordered.length, p50_ms: percentile(0.50), p95_ms: percentile(0.95), p99_ms: percentile(0.99) }];
  }));
  console.log('PG16_NATIVE|LOAD_PROFILE|PASS|' + JSON.stringify({ cohort, peakActiveAttempts: examinees, roomCount,
    studentConnections: workerCount, monitoringConnections: 1, durationMs: Math.round(performance.now() - loadStarted), integrity }));
  console.log('PG16_NATIVE|TARGETED_LOAD_SQL|PASS|' + JSON.stringify(timings));

  const queries = {
    full: "SELECT public.rpc_admin_exam_readiness('UJI-PEMILIK-A') AS report",
    summary: "SELECT public.rpc_admin_exam_readiness_summary('UJI-PEMILIK-A') AS report",
  };
  const readiness = { full: { db_ms: [] }, summary: { db_ms: [] } };
  for (const [label, selection] of Object.entries(queries)) {
    readiness[label].json_bytes = (await withClaims(monitor, admin, (tx) => first(tx,
      `SELECT octet_length(report::text) AS size FROM (${selection}) t`))).size;
  }
  for (let i = 0; i < 6; i += 1) {
    for (const label of i % 2 === 0 ? ['full', 'summary'] : ['summary', 'full']) {
      const row = await withClaims(monitor, admin, (tx) => first(tx, 'EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + queries[label]));
      readiness[label].db_ms.push(row['QUERY PLAN'][0]['Execution Time']);
    }
  }
  assert.ok(readiness.summary.json_bytes < readiness.full.json_bytes);
  await bootstrap.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id=$1", [scope]);
  console.log('PG16_NATIVE|READINESS_PROJECTION_MEASURED|PASS|' + JSON.stringify(readiness));
}

async function launchBackendProcess(environment, simulatedRegression) {
  const child = fork(fileURLToPath(new URL('./pekerja-backend-penerus.mjs', import.meta.url)), [], {
    cwd: runDir, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const started = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error: error.code ?? error.name }));
    child.on('message', (message) => {
      if (message.waiting) child.send({ environment, simulatedRegression });
      else resolve(message);
    });
  });
  const stop = async (force = false) => {
    if (child.exitCode === null && child.signalCode === null) {
      if (force || !child.connected) child.kill('SIGKILL');
      else child.send({ close: true });
    }
    return exited;
  };
  try {
    const ready = await Promise.race([
      started,
      exited.then(() => ({ error: 'CHILD_EXITED' })),
      delay(9_000, { error: 'CHILD_START_TIMEOUT' }, { ref: false }),
    ]);
    assert.ok(ready.origin, ready.error);
    assert.equal(new URL(ready.origin).hostname, '127.0.0.1');
    return { origin: ready.origin, stop };
  } catch (error) {
    if (child.pid) await stop(true);
    throw error;
  }
}

async function verifySchoolHttp(bootstrap, admin) {
  const school = process.argv.includes('--school-http');
  const sample = process.argv.includes('--school-http-sample');
  assert.ok(!school || hosted, 'Beban HTTP penuh hanya untuk Linux CI terisolasi.');
  const [{ validateEnv }, { buildApp }, { signAccessToken }] = apiModules;
  const { createRuntimePool } = await import('../../apps/server/dist/db/pool.js');
  const { hashPasswordArgon2id } = await import('../../apps/server/dist/auth/password.js');
  const students = school ? 427 : sample ? 48 : 8;
  const rooms = school ? 12 : sample ? 4 : 2;
  const concurrency = school ? 32 : sample ? 16 : 8;
  const activeMs = school ? 75_000 : sample ? 15_000 : 3_000;
  const intervalMs = school ? 2_500 : sample ? 750 : 350;
  const scope = 'UJI-BEBAN-HTTP';
  const { records, staff, token } = await seedLoadProfile(bootstrap, {
    scope, cohort: students, examinees: students, roomCount: rooms, assignStaff: true,
  });
  const password = randomBytes(24).toString('base64url');
  await bootstrap.query("UPDATE auth.users SET password_hash=$1,password_algo='argon2id' WHERE id=ANY($2::uuid[])",
    [await hashPasswordArgon2id(password), records.map(({ id }) => id)]);
  const mediaRoot = path.join(runDir, 'media-beban');
  fs.mkdirSync(mediaRoot, { mode: 0o700 });
  const config = validateEnv({ ...applicationTestEnv({ port, password: runtimePassword, mediaRoot }),
    MAS_DB_NAME: dbName, MAS_DB_POOL_MAX: '6', MAS_JWT_SECRET: randomBytes(32).toString('base64url') });
  const pool = createRuntimePool(config.db);
  const app = buildApp({ config, pool, logger: false, mediaStore: null, realtime: { notifications: false } });
  const samples = new Map();
  const cache = new Map();
  let peakConnections = 0;
  let peakWaiting = 0;
  const sampler = setInterval(() => {
    peakConnections = Math.max(peakConnections, pool.totalCount - pool.idleCount);
    peakWaiting = Math.max(peakWaiting, pool.waitingCount);
  }, 20);

  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    assert.equal((await fetch(origin + '/readyz')).status, 200);
    async function call(phase, route, body, bearer, headers = {}, expectedStatus = 200) {
      const startedAt = performance.now();
      let response;
      let data;
      try {
        response = await fetch(origin + route, { method: 'POST', body: JSON.stringify(body), headers: {
          'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}), ...headers,
        }, signal: AbortSignal.timeout(10_000) });
        data = await response.json();
      } catch (error) {
        const category = error.name === 'TimeoutError' ? 'TIMEOUT' : 'TRANSPORT';
        throw new Error(phase + ' · ' + category);
      }
      const label = phase + ' ' + response.status;
      if (!samples.has(label)) samples.set(label, []);
      const elapsed = performance.now() - startedAt;
      samples.get(label).push(elapsed);
      if (phase.endsWith('_monitoring')) {
        const outcome = response.headers.get('x-mas-monitoring-cache') ?? 'MISSING';
        cache.set(outcome, (cache.get(outcome) ?? 0) + 1);
        const breakdown = label + ' ' + outcome;
        if (!samples.has(breakdown)) samples.set(breakdown, []);
        samples.get(breakdown).push(elapsed);
      }
      const code = data.code ?? data.error;
      const safeCode = typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'NO_CODE';
      assert.equal(response.status, expectedStatus, phase + ' · ' + safeCode);
      return data;
    }
    const rpc = (phase, fn, bearer, body, expectedStatus) =>
      call(phase, '/api/database/rpc/' + fn, body, bearer, {}, expectedStatus);
    const login = (item, device = item.entity) => call('authentication', '/api/auth/login', {
      identifier: item.entity.toLowerCase(), password, role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: device,
    });
    const staffToken = async (claims) => {
      const row = await first(bootstrap, `SELECT s.session_version,u.auth_version FROM auth.sessions s
        JOIN auth.users u ON u.id=s.user_id WHERE s.id=$1 AND u.id=$2`, [claims.sid, claims.sub]);
      return signAccessToken({ userId: claims.sub, sessionId: claims.sid, sessionVersion: row.session_version,
        authVersion: Number(row.auth_version), appRole: claims.app_role, accountEnv: 'OFFICIAL' }, config.auth.jwtSecret, 300);
    };
    async function batch(items, run) {
      let next = 0;
      let failure;
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (!failure && next < items.length) {
          try { await run(items[next++]); }
          catch (error) { failure ??= error; }
        }
      }));
      if (failure) throw failure;
    }
    const adminToken = await staffToken(admin);
    for (const proctor of staff) proctor.token = await staffToken(proctor.claims);
    const claimWriter = async (item) => {
      const lease = await rpc('claim_writer', 'rpc_claim_exam_writer_lease', item.auth.accessToken, {
        p_attempt_id: item.attempt, p_tab_id: item.device, p_continuity_nonce: item.nonce,
        p_expected_reset_count: 0, p_device_id: item.device,
      });
      assert.equal(lease.claimed, true);
      item.epoch = Number(lease.writer_lease_epoch);
    };
    const startedAt = performance.now();
    await batch(records, async (item) => {
      item.device = item.entity;
      item.auth = await login(item);
      assert.equal(item.auth.authenticated, true);
    });
    await batch(records, async (item) => {
      item.nonce = randomBytes(24).toString('base64url');
      const started = await rpc('start', 'rpc_start_official_exam', item.auth.accessToken, {
        p_sesi_id: scope, p_paket_id: 'UJI-PAK-A', p_session_token: token, p_continuity_nonce: item.nonce, p_identity_confirmed: true,
      });
      assert.equal(started.allowed, true);
      item.attempt = started.attempt_id;
      item.deadline = started.deadline_at;
      const result = await rpc('question_delivery', 'rpc_get_attempt_questions', item.auth.accessToken, { p_attempt_id: item.attempt });
      assert.equal((result.questions ?? result).length, 1);
      await claimWriter(item);
    });
    const countAttempts = () => first(bootstrap,
      "SELECT count(*)::int AS n FROM public.exam_attempts WHERE sesi_id=$1 AND status='IN_PROGRESS'", [scope]);
    assert.equal((await countAttempts()).n, students);

    async function monitoring() {
      const adminArgs = { p_sesi_id: scope, p_period_id: 'UJI-PEMILIK-A' };
      // Two simultaneous reads exercise coalescing within the deployed per-actor budget.
      const admins = [0, 1].map(async () => {
        const projected = await rpc('admin_monitoring', 'rpc_get_admin_monitoring_snapshot', adminToken, adminArgs);
        assert.equal(projected.total_matching, students);
      });
      const proctors = staff.map(async ({ roomId, token }) => {
        const projected = await rpc('proctor_monitoring', 'rpc_get_proctor_room_snapshot', token, { p_sesi_id: scope, p_ruang_id: roomId });
        assert.ok(projected.participants.length > 0);
        assert.ok(projected.participants.every((row) => row.ruang_id === roomId));
      });
      const settled = await Promise.allSettled([...admins, ...proctors]);
      const failure = settled.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    async function refreshAndTransfer() {
      for (const item of records.slice(0, school ? 6 : 1)) {
        const current = item.auth;
        const refreshed = await call('refresh', '/api/auth/refresh', {
          refresh_token: current.refreshToken, device_id: item.device, refresh_request_id: randomUUID(),
        });
        assert.equal(refreshed.authenticated, true);
        assert.equal(refreshed.session.sessionId, current.session.sessionId);
        const nextDevice = item.device + '-baru';
        const next = await login(item, nextDevice);
        const device = await rpc('admin_device_context', 'rpc_admin_exam_device_context', adminToken, { p_target_user_id: item.id });
        const moved = await call('transfer', '/api/auth/sessions/exam-transfer', {
          attempt_id: item.attempt, target_session_id: next.session.sessionId, expected_owner_session_id: refreshed.session.sessionId,
          expected_generation: device.attempt.generation, confirm_action: true,
          reason: 'Perpindahan perangkat sintetis saat pengujian beban',
        }, adminToken, { 'Idempotency-Key': randomUUID(), Origin: origin, 'X-CSRF-Token': 'sintetis-csrf', Cookie: 'test=synthetic' });
        assert.equal(moved.owner_session_id, next.session.sessionId);
        await rpc('old_owner_rejected', 'rpc_get_attempt_questions', refreshed.accessToken, { p_attempt_id: item.attempt }, 409);
        const resumed = await rpc('reconnect', 'rpc_resume_official_exam', next.accessToken, {
          p_sesi_id: scope, p_paket_id: 'UJI-PAK-A', p_continuity_nonce: randomUUID(),
        });
        assert.equal(resumed.attempt_id, item.attempt);
        assert.equal(resumed.deadline_at, item.deadline);
        item.device = nextDevice;
        item.auth = next;
        item.nonce = resumed.continuity_nonce;
        await claimWriter(item);
      }
    }
    const activeStart = performance.now();
    for (let wave = 0; wave < 3; wave++) {
      const parallel = await Promise.allSettled([
        (async () => {
          await batch(records, async (item) => {
            const receipt = await rpc('autosave', 'rpc_save_answer_batch', item.auth.accessToken, {
              p_attempt_id: item.attempt, p_answers: [{ id_soal: 'UJI-Q-A', legacy_answer: 'A', answer_json: { type: 'PG', value: 'A' } }],
              p_expected_reset_count: 0, p_continuity_nonce: item.nonce, p_operation_id: randomUUID(), p_writer_lease_epoch: item.epoch,
            });
            assert.equal(receipt.saved, true);
          });
          if (wave === 0) await refreshAndTransfer();
        })(),
        (async () => {
          const until = activeStart + activeMs * (wave + 1) / 3;
          do {
            await monitoring();
            await delay(Math.max(0, Math.min(until - performance.now(), intervalMs)));
          } while (performance.now() < until);
        })(),
      ]);
      const failure = parallel.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    assert.equal((await countAttempts()).n, students);
    await batch(records, async (item) => {
      const closed = await rpc('submit', 'rpc_submit_exam_attempt', item.auth.accessToken, {
        p_attempt_id: item.attempt, p_final_answers: [], p_status: 'SELESAI', p_expected_reset_count: 0,
        p_continuity_nonce: item.nonce, p_operation_id: randomUUID(), p_writer_lease_epoch: item.epoch,
      });
      assert.equal(closed.submitted, true);
    });
    const integrity = await first(bootstrap, `SELECT count(DISTINCT a.id)::int AS attempts,
      count(DISTINCT a.id) FILTER (WHERE a.status='SUBMITTED')::int AS submitted,
      count(ans.attempt_id) FILTER (WHERE ans.id_soal='UJI-Q-A' AND ans.answer_json->>'value'='A')::int AS answers,
      count(r.attempt_id)::int AS results FROM public.exam_attempts a
      LEFT JOIN public.exam_answers ans ON ans.attempt_id=a.id LEFT JOIN public.exam_results r ON r.attempt_id=a.id
      WHERE a.sesi_id=$1`, [scope]);
    assert.deepEqual(integrity, { attempts: students, submitted: students, answers: students, results: students });
    const closedFixture = await bootstrap.query("UPDATE public.exam_sessions SET status='SELESAI' WHERE sesi_id=$1 AND status='AKTIF'", [scope]);
    assert.equal(closedFixture.rowCount, 1);
    const continuity = await first(bootstrap, "SELECT public.exam_maintenance_read_activity(NULL, interval '2 minutes') AS state");
    assert.equal(continuity.state.continuity_state, 'INACTIVE');
    status('HTTP_LOAD_FIXTURE_CLOSED_BEFORE_RELEASE_PUBLICATION');
    console.log('PG16_NATIVE|HTTP_PROFILE|PASS|' + JSON.stringify({ school, sample, students, rooms, concurrency, activeMs,
      durationMs: Math.round(performance.now() - startedAt), peakConnections, peakWaiting, cache: Object.fromEntries(cache), integrity }));
  } finally {
    clearInterval(sampler);
    console.log('PG16_NATIVE|HTTP_LATENCY|' + JSON.stringify(Object.fromEntries([...samples].map(([label, values]) => {
      const ordered = values.sort((a, b) => a - b);
      const percentile = (p) => Number(ordered[Math.ceil(ordered.length * p) - 1].toFixed(2));
      return [label, { n: ordered.length, p50_ms: percentile(.50), p95_ms: percentile(.95), p99_ms: percentile(.99) }];
    }))));
    await app.close();
    await pool.end();
  }
}

async function verifyNativeHttp(bootstrap, fixture, admin) {
  const [{ validateEnv }, { buildApp }, { signAccessToken }] = apiModules;
  const mediaRoot = path.join(runDir, 'media');
  fs.mkdirSync(mediaRoot, { mode: 0o700 });
  const browserMedia = process.argv.includes('--browser-scenarios');
  if (browserMedia) {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=', 'base64');
    assert.match(fixture.mediaKey, /^packages\/UJI-PAK-A\/UJI-Q-A\/[0-9a-f-]+-sintetis\.png$/);
    const objectFile = path.join(mediaRoot, 'objects', 'exam-media', ...fixture.mediaKey.split('/'));
    fs.mkdirSync(path.dirname(objectFile), { recursive: true, mode: 0o700 });
    assert.equal(fs.realpathSync.native(path.dirname(objectFile)), path.dirname(objectFile));
    fs.writeFileSync(objectFile, image, { mode: 0o600, flag: 'wx' });
    await bootstrap.query('UPDATE public.exam_media_assets SET size_bytes=$1,sha256_hex=$2 WHERE object_key=$3',
      [image.length, digest(image), fixture.mediaKey]);
    await bootstrap.query("UPDATE public.questions SET pertanyaan_html=$1, media_keys=jsonb_build_array($2::text) WHERE paket_id='UJI-PAK-A' AND id_soal='UJI-Q-A'",
      [`<p>Soal sintetis</p><img data-mas-media-key="${fixture.mediaKey}" alt="Media soal sintetis" />`, fixture.mediaKey]);
  }
  const environment = { ...applicationTestEnv({ port, password: runtimePassword, mediaRoot }),
    MAS_DB_NAME: dbName, MAS_DB_POOL_MAX: '2', MAS_JWT_SECRET: randomBytes(32).toString('base64url') };
  const config = validateEnv(environment);
  const releaseGate = process.argv.includes('--release-gate');
  let backend;
  async function listen(simulatedRegression = false) {
    if (releaseGate) {
      backend = await launchBackendProcess(environment, simulatedRegression);
    } else {
      const app = buildApp({ config, logger: false, ...(!browserMedia ? { mediaStore: null } : {}), realtime: { notifications: false } });
      backend = { origin: await app.listen({ host: '127.0.0.1', port: 0 }), stop: () => app.close() };
    }
    return backend.origin;
  }
  const actorToken = async (sid) => {
    const row = await first(bootstrap, `SELECT s.id,s.user_id,s.session_version,s.app_role,s.account_env,u.auth_version
      FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id WHERE s.id=$1`, [sid]);
    return signAccessToken({ userId: row.user_id, sessionId: row.id, sessionVersion: row.session_version,
      authVersion: Number(row.auth_version), appRole: row.app_role, accountEnv: row.account_env }, config.auth.jwtSecret, 120);
  };

  try {
    let origin = await listen();
    if (releaseGate) {
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      assert.equal((await backend.stop(true)).signal, 'SIGKILL');
      origin = await listen();
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      status('SAME_LEDGER_PROCESS_RECOVERY_BEFORE_ACCEPTING_HTTP_EXAM_WRITES');
    }
    if (browserMedia) {
      await verifyRealBrowserRoles(bootstrap, fixture, origin);
      return;
    }
    const http = async (bearer, route, payload, additionalHeaders = {}) => {
      const res = await fetch(origin + route, { method: payload === undefined ? 'GET' : 'POST', headers: {
        Authorization: 'Bearer ' + bearer, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...additionalHeaders,
      }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(8_000) });
      return { status: res.status, data: await res.json() };
    };
    const rpc = (bearer, fn, input, headers) => http(bearer, '/api/database/rpc/' + fn, input, headers);
    const studentSessions = await bootstrap.query("SELECT id,device_id FROM auth.sessions WHERE user_id=$1 AND device_id IN ('browser-B','browser-D') AND status='ACTIVE'", [fixture.student]);
    const oldSession = studentSessions.rows.find((row) => row.device_id === 'browser-B');
    const newSession = studentSessions.rows.find((row) => row.device_id === 'browser-D');
    assert.ok(oldSession && newSession);
    const oldToken = await actorToken(oldSession.id);
    const newToken = await actorToken(newSession.id);
    const adminToken = await actorToken(admin.sid);
    const proctorToken = await actorToken(fixture.roleSessions.proctor);
    for (const bearer of [adminToken, proctorToken, oldToken, newToken]) assert.equal((await http(bearer, '/api/auth/me')).status, 200);
    const transferRoute = '/api/auth/sessions/exam-transfer';
    assert.equal((await http(proctorToken, transferRoute, {})).status, 403);
    const blockedCookie = await http(adminToken, transferRoute, {}, { Cookie: 'test=synthetic' });
    assert.equal(blockedCookie.data.code ?? blockedCookie.data.error, 'CSRF_ORIGIN_MISMATCH');
    const mediaRead = await rpc(oldToken, 'rpc_admin_exam_device_context', { p_target_user_id: fixture.student });
    assert.equal(mediaRead.status, 403);

    const scope = 'UJI-HTTP-A';
    const accessCode = randomBytes(5).toString('hex').toUpperCase();
    await bootstrap.query(`INSERT INTO public.exam_sessions(sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
      SELECT $1,'Sesi transport sintetis',t::date,t::time,(t + interval '90 minutes')::time,90,$2,'AKTIF','UJI-PEMILIK-A'
      FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS t) s`, [scope, accessCode]);
    await bootstrap.query(`INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
      VALUES ('UJI-EP-HTTP',$1,'UJI-S1','UJI-PAK-A','MTK','UJI-R-A','UJI-PEMILIK-A')`, [scope]);
    const nonce = randomBytes(32).toString('base64url');
    const launched = await rpc(oldToken, 'rpc_start_official_exam', { p_sesi_id: scope, p_paket_id: 'UJI-PAK-A',
      p_session_token: accessCode, p_continuity_nonce: nonce, p_identity_confirmed: true });
    assert.equal(launched.status, 200, launched.data.error);
    assert.equal(launched.data.allowed, true);
    const attempt = launched.data.attempt_id;
    const context = await rpc(adminToken, 'rpc_admin_exam_device_context', { p_target_user_id: fixture.student });
    assert.equal(context.status, 200, context.data.error);
    assert.equal(context.data.attempt.owner_session_id, oldSession.id);
    assert.equal((await rpc(newToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 409);

    const move = (target, owner, generation, key = randomUUID()) => http(adminToken, transferRoute, {
      attempt_id: attempt, target_session_id: target, expected_owner_session_id: owner, expected_generation: generation,
      reason: 'Verifikasi transport sintetis', confirm_action: true,
    }, { 'Idempotency-Key': key, Origin: origin, 'X-CSRF-Token': 'sintetis-csrf', Cookie: 'test=synthetic' });
    if (releaseGate) {
      const other = await first(bootstrap, "SELECT id FROM auth.sessions WHERE user_id=$1 AND device_id='browser-lain'", [fixture.otherStudent]);
      const invalid = await move(other.id, oldSession.id, context.data.attempt.generation);
      assert.equal(invalid.data.code ?? invalid.data.error, 'EXAM_TRANSFER_TARGET_UNAVAILABLE');
      const created = await first(bootstrap, "UPDATE auth.sessions SET created_at=created_at - interval '11 minutes' WHERE id=$1 RETURNING id", [newSession.id]);
      try {
        const expired = await move(created.id, oldSession.id, context.data.attempt.generation);
        assert.equal(expired.data.code ?? expired.data.error, 'EXAM_TRANSFER_TARGET_UNAVAILABLE');
        assert.equal((await rpc(oldToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 200);
        assert.equal((await rpc(adminToken, 'rpc_admin_exam_device_context', { p_target_user_id: fixture.student })).data.attempt.owner_session_id, oldSession.id);
      } finally {
        await bootstrap.query("UPDATE auth.sessions SET created_at=created_at + interval '11 minutes' WHERE id=$1", [newSession.id]);
      }
      status('HTTP_EXPIRED_AND_FOREIGN_TRANSFER_TARGET_PRESERVE_ACTIVE_OWNER');
    }
    const moved = await move(newSession.id, oldSession.id, context.data.attempt.generation);
    assert.equal(moved.status, 200, moved.data.error);
    assert.equal(moved.data.owner_session_id, newSession.id);
    assert.equal((await rpc(oldToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 409);
    let ownerToken = newToken;
    if (releaseGate) {
      const used = await move(oldSession.id, newSession.id, moved.data.generation);
      assert.equal(used.data.code ?? used.data.error, 'EXAM_TRANSFER_TARGET_ALREADY_USED');
      const lifecycle = await connect(dbName, 'mas_app_runtime', runtimePassword);
      const authVersion = Number((await first(bootstrap, 'SELECT auth_version FROM auth.users WHERE id=$1', [fixture.student])).auth_version);
      const fresh = await action(lifecycle, 'ACQUIRE', { user_id: fixture.student, app_role: 'SISWA', device_id: oldSession.device_id,
        expected_auth_version: authVersion, client_type: 'WEB_BROWSER', refresh_token_hash: digest(randomUUID()) });
      assert.equal(fresh.acquired, true, fresh.code);
      assert.notEqual(fresh.session_id, oldSession.id);
      const key = randomUUID();
      const returned = await move(fresh.session_id, newSession.id, moved.data.generation, key);
      assert.equal(returned.status, 200, returned.data.error);
      assert.equal(returned.data.owner_session_id, fresh.session_id);
      const replay = await move(fresh.session_id, newSession.id, moved.data.generation, key);
      assert.equal(replay.data.generation, returned.data.generation);
      const stale = await move(oldSession.id, newSession.id, moved.data.generation);
      assert.equal(stale.data.code ?? stale.data.error, 'EXAM_TRANSFER_OWNER_CHANGED', JSON.stringify(stale.data));
      ownerToken = await actorToken(fresh.session_id);
      assert.equal((await rpc(newToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 409);
      status('HTTP_FRESH_AUTH_SAME_DEVICE_AND_TRANSFER_REPLAY_FENCED');
    }
    const resumed = await rpc(ownerToken, 'rpc_resume_official_exam', { p_sesi_id: scope, p_paket_id: 'UJI-PAK-A', p_continuity_nonce: randomUUID() });
    assert.equal(resumed.status, 200, resumed.data.error);
    assert.equal(resumed.data.attempt_id, attempt);
    assert.equal(resumed.data.deadline_at, launched.data.deadline_at);
    let writerEpoch = 1;
    if (releaseGate) {
      const writer = await rpc(ownerToken, 'rpc_claim_exam_writer_lease', {
        p_attempt_id: attempt, p_tab_id: 'sintetis-resume', p_continuity_nonce: resumed.data.continuity_nonce,
        p_expected_reset_count: 0, p_device_id: oldSession.device_id,
      });
      assert.equal(writer.data.claimed, true, JSON.stringify(writer.data));
      writerEpoch = Number(writer.data.writer_lease_epoch);
      const saved = await rpc(ownerToken, 'rpc_save_answer_batch', { p_attempt_id: attempt,
        p_answers: [{ id_soal: 'UJI-Q-A', legacy_answer: 'A', answer_json: { type: 'PG', value: 'A' } }],
        p_expected_reset_count: 0, p_continuity_nonce: resumed.data.continuity_nonce, p_operation_id: randomUUID(), p_writer_lease_epoch: writerEpoch });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      assert.equal(saved.data.saved, true, JSON.stringify(saved.data));
      const snapshot = () => first(bootstrap, `SELECT a.deadline_at,a.active_writer_lease_epoch, a.period_id,
        (SELECT jsonb_agg(to_jsonb(ans) ORDER BY ans.id_soal) FROM public.exam_answers ans WHERE ans.attempt_id=a.id) AS answers,
        (SELECT to_jsonb(o) FROM auth.exam_execution_owners o WHERE o.attempt_id=a.id) AS ownership
        FROM public.exam_attempts a WHERE a.id=$1`, [attempt]);
      const expected = await snapshot();
      assert.equal(expected.answers.length, 1);
      assert.ok(expected.ownership);
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      assert.equal((await backend.stop(true)).signal, 'SIGKILL');
      origin = await listen();
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest })).appliedCount, manifest.length);
      assert.deepEqual(await snapshot(), expected);
      assert.equal((await rpc(ownerToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 200);
      assert.equal((await rpc(newToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 409);
      status('SAME_LEDGER_PROCESS_RECOVERY_AFTER_ACKNOWLEDGED_WRITE');

      assert.equal((await backend.stop()).code, 0);
      origin = await listen(true);
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      const broken = await rpc(ownerToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt });
      assert.equal(broken.status, 503);
      assert.equal(broken.data.error, 'SYNTHETIC_QUESTION_DELIVERY_REGRESSION');
      assert.deepEqual(await snapshot(), expected);
      assert.equal((await backend.stop()).code, 0);
      origin = await listen();
      assert.equal((await fetch(origin + '/readyz')).status, 200);
      assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest })).appliedCount, manifest.length);
      assert.deepEqual(await snapshot(), expected);
      assert.equal((await rpc(ownerToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 200);
      assert.equal((await rpc(newToken, 'rpc_get_attempt_questions', { p_attempt_id: attempt })).status, 409);
    }
    const closed = await rpc(ownerToken, 'rpc_submit_exam_attempt', { p_attempt_id: attempt, p_final_answers: [], p_status: 'SELESAI',
      p_expected_reset_count: 0, p_continuity_nonce: resumed.data.continuity_nonce, p_operation_id: randomUUID(), p_writer_lease_epoch: writerEpoch });
    assert.equal(closed.status, 200, closed.data.error);
    assert.equal(closed.data.submitted, true, closed.data.reason);
    if (releaseGate) status('SAME_LEDGER_FORWARD_REPAIR_AFTER_SIMULATED_REGRESSION_AND_CONFIRMED_WRITE');

    const back = await rpc(adminToken, 'rpc_admin_list_audit_logs', { p_category: 'session', p_audit_view: 'diagnostic' });
    assert.equal(back.status, 200, back.data.error);
    assert.equal(back.data.items.length, 1);
    status('FASTIFY_LISTEN_NATIVE_HTTP_AUTH_RBAC_CSRF_TRANSFER_AND_AUDIT');
    if (releaseGate) await verifyPublicationAndExports({ bootstrap, fixture, origin, adminToken, proctorToken, actorToken, rpc, http });
  } finally { await backend?.stop(); }
}

async function verifyRealBrowserRoles(bootstrap, fixture, origin) {
  const staffScenarios = true;
  const targeted = false;
  const buildDir = localPath('apps/web/dist');
  const harness = await import('./uji-browser-l54.mjs');
  const { hashPasswordArgon2id } = await import('../../apps/server/dist/auth/password.js');
  const credentials = randomBytes(24).toString('base64url');
  const hashed = await hashPasswordArgon2id(credentials);
  const teacher = randomUUID();
  await bootstrap.query("INSERT INTO auth.users(id,email) VALUES ($1,$2)", [teacher, teacher + '@example.invalid']);
  await bootstrap.query("INSERT INTO public.user_roles(user_id,role,linked_entity_id,active) VALUES ($1,'GURU','UJI-GURU',true)", [teacher]);
  await bootstrap.query(`INSERT INTO public.proctors(auth_user_id,id_pengawas,nama,username,credential_state,is_teacher,is_proctor,assigned_mapel)
    VALUES ($1,'UJI-GURU','Guru browser sintetis','uji-guru','ACTIVE',true,false,ARRAY['MTK'])`, [teacher]);
  await bootstrap.query("UPDATE auth.users SET password_hash=$1,password_algo='argon2id' WHERE id=ANY($2::uuid[])",
    [hashed, [teacher, fixture.student, fixture.otherStudent, fixture.admin, fixture.proctor]]);
  let studentExamCode;
  if (targeted || staffScenarios) {
    studentExamCode = randomBytes(3).toString('hex').toUpperCase();
    await bootstrap.query(`INSERT INTO public.exam_sessions(sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
      SELECT 'UJI-CHROME-A','Sesi Chrome sintetis',t::date,t::time,(t + interval '90 minutes')::time,90,$1,'AKTIF','UJI-PEMILIK-A'
      FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS t) s`, [studentExamCode]);
    await bootstrap.query(`INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
      SELECT 'EP-CHROME-'||id_siswa,'UJI-CHROME-A',id_siswa,'UJI-PAK-A','MTK','UJI-R-A','UJI-PEMILIK-A'
      FROM public.students WHERE id_siswa IN ('UJI-S1','UJI-S2')`);
  }
  if (staffScenarios) {
    await bootstrap.query(`INSERT INTO public.proctor_session_assignments(id_penugasan,sesi_id,id_pengawas,ruang_id,status,period_id)
      VALUES ('UJI-CHROME-PROC','UJI-CHROME-A','UJI-PROC','UJI-R-A','AKTIF','UJI-PEMILIK-A');
      INSERT INTO public.question_packages(paket_id,nama_paket,mapel,mode_default,owner_staff_id,period_id)
      VALUES ('UJI-PAK-EDIT','Paket Browser Guru','MTK','OFFICIAL','UJI-GURU','UJI-PEMILIK-A');
      INSERT INTO public.questions(paket_id,id_soal,urutan,jenis_soal,pertanyaan_html,opsi_a,opsi_b,kunci_jawaban,poin,status)
      VALUES ('UJI-PAK-EDIT','UJI-Q-EDIT',1,'PG','<p>Butir untuk suntingan sintetis</p>','Opsi A','Opsi B','A',10,'AKTIF'),
        ('UJI-PAK-EDIT','UJI-Q-EDIT-MOBIL',2,'PG','<p>Butir untuk suntingan seluler sintetis</p>','Opsi A','Opsi B','A',10,'AKTIF'),
        ('UJI-PAK-A','UJI-Q-NAV',2,'PG','<p>Butir navigasi sintetis</p>','Ya','Tidak','A',10,'AKTIF');
      INSERT INTO public.rooms(ruang_id,nama_ruang,period_id) VALUES ('UJI-CHR-RB','Ruang Chrome B','UJI-PEMILIK-B');
      INSERT INTO public.exam_sessions(sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,status,period_id)
      VALUES ('UJI-CHR-B','Jadwal Chrome B',CURRENT_DATE,'06:00','06:45',45,'CHROMEBFIXTURE','DRAFT','UJI-PEMILIK-B');
      INSERT INTO public.exam_participants(peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,period_id)
      VALUES ('UJI-CHR-EP-B','UJI-CHR-B','UJI-S2','UJI-PAK-B','KIM','UJI-CHR-RB','UJI-PEMILIK-B');`);
  }
  const users = targeted ? { SISWA: { desktop: 'uji-s1', mobile: 'uji-s2' } }
    : { ADMIN: 'UJI-ADM', GURU: 'uji-guru', PENGAWAS: 'uji-proc', SISWA: { desktop: 'uji-s1', mobile: 'uji-s2' } };
  await harness.measureRealLocalRoles({ backendOrigin: origin, buildDir, outputFile: path.join(runDir, 'chrome-l54.json'),
    appRoutesFile: path.join(root, 'apps/web/src/App.tsx'), credentials, users, studentExamCode, staffScenarios });
  const teacherMedia = (await bootstrap.query("SELECT id_soal,object_key,size_bytes,sha256_hex FROM public.exam_media_assets WHERE paket_id='UJI-PAK-EDIT' AND id_soal IN ('UJI-Q-EDIT','UJI-Q-EDIT-MOBIL')")).rows;
  assert.deepEqual([...new Set(teacherMedia.map((asset) => asset.id_soal))].sort(), ['UJI-Q-EDIT', 'UJI-Q-EDIT-MOBIL']);
  for (const asset of teacherMedia) {
    assert.match(asset.object_key, /^packages\/UJI-PAK-EDIT\/UJI-Q-EDIT(?:-MOBIL)?\/[A-Za-z0-9_.-]+$/);
    const object = path.join(runDir, 'media', 'objects', 'exam-media', ...asset.object_key.split('/'));
    assert.equal(fs.realpathSync.native(object), object);
    const bytes = fs.readFileSync(object);
    assert.equal(bytes.length, Number(asset.size_bytes));
    assert.equal(digest(bytes), asset.sha256_hex);
  }
  status('BROWSER_L54_ROLES_AND_DURABLE_TEACHER_MEDIA');
}

async function verifyPublicationAndExports({ bootstrap, fixture, origin, adminToken, proctorToken, actorToken, rpc, http }) {
  const periodA = 'UJI-PEMILIK-A';
  const periodB = 'UJI-PEMILIK-B';
  const sesiB = 'UJI-SESI-B';
  const paketB = 'UJI-PAK-B';
  const confirmed = () => ({ 'X-Action-Confirmed': 'true', 'Idempotency-Key': randomUUID() });
  const adminWrite = (name, body) => rpc(adminToken, name, body, confirmed());
  const verifyOk = (response) => {
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const updateB = async (status, current) => {
    const [row] = verifyOk(await http(adminToken, '/api/database/records/exam_periods?select=updated_at&period_id=eq.' + periodB));
    assert.equal(row.updated_at, (await first(bootstrap, 'SELECT to_jsonb(updated_at) AS revision FROM public.exam_periods WHERE period_id=$1', [periodB])).revision);
    return adminWrite('rpc_admin_update_exam_period', { p_period_id: periodB, p_nama_periode: 'Ujian Sintetis B',
      p_academic_year: '2026/2027', p_semester: 'GENAP', p_exam_type: 'SINTETIS',
      p_status: status, p_set_current: current, p_expected_updated_at: row.updated_at });
  };
  const current = async () => (await first(bootstrap, 'SELECT public.current_exam_period_id() AS id')).id;
  const check = () => rpc(adminToken, 'rpc_admin_exam_publication_issues', { p_period_id: periodB });
  const setSessionStatus = async (sessionId, status) => {
    const [session] = verifyOk(await http(adminToken, '/api/database/records/exam_sessions?select=updated_at&sesi_id=eq.' + sessionId));
    return adminWrite('rpc_admin_set_session_status', { p_sesi_id: sessionId, p_status: status, p_expected_updated_at: session.updated_at });
  };
  assert.equal((await rpc(proctorToken, 'rpc_admin_exam_publication_issues', { p_period_id: periodB })).status, 403);
  assert.equal(verifyOk(await check()).valid, false);
  assert.equal(verifyOk(await setSessionStatus('UJI-HTTP-A', 'SELESAI')).status, 'SELESAI');
  assert.ok((await updateB('AKTIF', true)).status >= 400);
  assert.equal(await current(), periodA);
  const room = verifyOk(await adminWrite('rpc_admin_create_physical_room', {
    p_physical_room_id: 'UJI-FISIK-B', p_kode_ruang_fisik: 'UJI-FISIK-B', p_nama_ruang_fisik: 'Ruang fisik B',
    p_room_number: 8, p_kapasitas_fisik: 36, p_group_count: 1, p_period_id: periodB,
  }));
  const roomB = (await first(bootstrap, 'SELECT group_a_ruang_id AS id FROM public.physical_rooms WHERE physical_room_id=$1', [room.physical_room_id])).id;
  await bootstrap.query("UPDATE public.students SET kelas='XI-B' WHERE id_siswa='UJI-S2'");
  const requirement = { p_period_id: periodB, p_sesi_id: sesiB, p_paket_id: paketB, p_grade: 'XI', p_rombel: 'XI-B' };
  assert.ok((await adminWrite('rpc_admin_add_exam_requirement', { ...requirement, p_paket_id: 'UJI-PAK-A' })).status >= 400);
  assert.equal(verifyOk(await adminWrite('rpc_admin_add_exam_requirement', requirement)).expected_student_count, 1);
  assert.equal(verifyOk(await adminWrite('rpc_admin_add_exam_requirement', requirement)).inserted, false);
  const staffB = randomUUID();
  await bootstrap.query('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [staffB, staffB + '@example.invalid']);
  await bootstrap.query("INSERT INTO public.user_roles (user_id,role,linked_entity_id,active) VALUES ($1,'PENGAWAS','UJI-PROC-B',true)", [staffB]);
  await bootstrap.query(`INSERT INTO public.proctors (auth_user_id,id_pengawas,nama,username,status,credential_state,is_teacher,is_proctor,assigned_mapel)
    VALUES ($1,'UJI-PROC-B','Staf sintetis B','uji-proc-b','AKTIF','ACTIVE',TRUE,TRUE,ARRAY['KIM'])`, [staffB]);
  await bootstrap.query(`INSERT INTO public.proctor_session_assignments(id_penugasan,sesi_id,id_pengawas,ruang_id,status,period_id)
    VALUES ('UJI-TGS-B',$1,'UJI-PROC-B',$2,'AKTIF',$3)`, [sesiB, roomB, periodB]);
  await bootstrap.query("UPDATE public.exam_participants SET ruang_id=$1 WHERE peserta_id='UJI-EP-B'", [roomB]);
  await bootstrap.query(`INSERT INTO public.questions (paket_id,id_soal,urutan,jenis_soal,pertanyaan_html,opsi_a,opsi_b,kunci_jawaban,poin,status)
    VALUES ($1,'UJI-Q-B',1,'PG','<p>Soal khusus B</p>','Satu','Dua','B',10,'AKTIF')`, [paketB]);
  await bootstrap.query("UPDATE public.question_packages SET status='AKTIF' WHERE paket_id=$1", [paketB]);
  const selected = { p_period_id: periodB };
  assert.equal((await rpc(proctorToken, 'rpc_get_admin_monitoring_snapshot', selected)).status, 403);
  assert.equal((await rpc(proctorToken, 'rpc_admin_list_participants', selected)).status, 403);
  assert.equal((await rpc(adminToken, 'rpc_get_admin_monitoring_snapshot', { p_period_id: 'UJI-TIDAK-ADA' })).status, 400);
  for (let i = 0; i < 3; i++) {
    const snapshotB = verifyOk(await rpc(adminToken, 'rpc_get_admin_monitoring_snapshot', selected));
    assert.equal(snapshotB.period_id, periodB);
    assert.deepEqual(snapshotB.participants.map((entry) => entry.sesi_id), [sesiB]);
    assert.deepEqual(snapshotB.sessions.map((entry) => entry.sesi_id), [sesiB]);
    assert.ok(snapshotB.rooms.every((entry) => entry.period_id === periodB));
    const snapshotA = verifyOk(await rpc(adminToken, 'rpc_get_admin_monitoring_snapshot', { p_period_id: periodA }));
    assert.equal(snapshotA.period_id, periodA);
    assert.ok(snapshotA.participants.every((entry) => entry.sesi_id !== sesiB));
  }
  const participants = verifyOk(await rpc(adminToken, 'rpc_admin_list_participants', selected));
  assert.deepEqual(participants.rows.map((entry) => [entry.sesi_id, entry.id_siswa, entry.ruang_id]), [[sesiB, 'UJI-S2', roomB]]);
  const allocation = { ...selected, p_sesi_id: sesiB, p_allocated_seats: null, p_mode: 'AUTO', p_notes: null };
  assert.equal((await adminWrite('rpc_admin_set_room_session_allocation', { ...allocation, p_ruang_id: 'UJI-R-A' })).status, 400);
  verifyOk(await adminWrite('rpc_admin_set_room_session_allocation', { ...allocation, p_ruang_id: roomB }));
  assert.equal((await adminWrite('rpc_admin_set_physical_room_session_allocation', {
    ...allocation, p_period_id: periodA, p_physical_room_id: room.physical_room_id,
  })).status, 400);
  verifyOk(await adminWrite('rpc_admin_set_physical_room_session_allocation', { ...allocation, p_physical_room_id: room.physical_room_id }));
  const masterBefore = await first(bootstrap, "SELECT stable_ruang_id,stable_physical_room_id FROM public.students WHERE id_siswa='UJI-S2'");
  verifyOk(await adminWrite('rpc_admin_move_student_stable_placement', {
    ...selected, p_student_ids: ['UJI-S2'], p_target_ruang_id: roomB, p_only_future_sessions: true, p_allow_overcapacity: false,
  }));
  assert.deepEqual(await first(bootstrap, "SELECT stable_ruang_id,stable_physical_room_id FROM public.students WHERE id_siswa='UJI-S2'"), masterBefore);
  assert.equal(await current(), periodA);
  status('SELECTED_ADMIN_MONITOR_PARTICIPANTS_ALLOCATION_AND_SCOPED_BULK_MOVE');
  assert.equal(verifyOk(await setSessionStatus(sesiB, 'AKTIF')).status, 'AKTIF');
  assert.equal(await current(), periodA);
  await bootstrap.query('UPDATE public.user_roles SET active=false WHERE user_id=$1', [staffB]);
  const revoked = verifyOk(await check()).issues.map((issue) => issue.code);
  assert.deepEqual(revoked, ['TEACHER_SUBJECT_UNCOVERED', 'OCCUPIED_ROOM_WITHOUT_PROCTOR']);
  await bootstrap.query('UPDATE public.user_roles SET active=true WHERE user_id=$1', [staffB]);
  assert.deepEqual(verifyOk(await check()).issues, []);
  const readiness = verifyOk(await rpc(adminToken, 'rpc_admin_exam_readiness', { p_period_id: periodB }));
  assert.equal(readiness.overall.is_fully_ready, true, JSON.stringify(readiness.issues));
  assert.equal(verifyOk(await updateB('AKTIF', true)).is_current, true);
  assert.equal(await current(), periodB);
  assert.ok((await updateB('ARSIP', false)).status >= 400);
  status('B_PREPARED_DURING_A_READY_PUBLISHED_AND_UNFINISHED_ARCHIVE_REJECTED');

  const code = randomBytes(5).toString('hex').toUpperCase();
  await bootstrap.query(`UPDATE public.exam_sessions SET tanggal=t::date,jam_mulai=t::time,jam_selesai=(t + interval '80 minutes')::time, token=$1
    FROM (SELECT (clock_timestamp() - interval '1 minute') AT TIME ZONE 'Asia/Jakarta' AS t) s WHERE sesi_id=$2`, [code, sesiB]);
  const sessionB = await first(bootstrap, "SELECT id FROM auth.sessions WHERE user_id=$1 AND device_id='browser-lain'", [fixture.otherStudent]);
  const userB = await actorToken(sessionB.id);
  const nonce = randomBytes(32).toString('base64url');
  const started = verifyOk(await rpc(userB, 'rpc_start_official_exam', { p_sesi_id: sesiB, p_paket_id: paketB,
    p_session_token: code, p_continuity_nonce: nonce, p_identity_confirmed: true }));
  assert.equal(started.allowed, true, JSON.stringify(started));
  const earlyClose = await setSessionStatus(sesiB, 'SELESAI');
  assert.equal(earlyClose.status, 409, JSON.stringify(earlyClose.data));
  assert.equal((await first(bootstrap, 'SELECT status FROM public.exam_sessions WHERE sesi_id=$1', [sesiB])).status, 'AKTIF');
  const writer = verifyOk(await rpc(userB, 'rpc_claim_exam_writer_lease', { p_attempt_id: started.attempt_id,
    p_tab_id: 'sintetis-b', p_continuity_nonce: nonce, p_expected_reset_count: 0, p_device_id: 'browser-lain' }));
  assert.equal(writer.claimed, true, JSON.stringify(writer));
  const submitted = verifyOk(await rpc(userB, 'rpc_submit_exam_attempt', { p_attempt_id: started.attempt_id,
    p_final_answers: [{ id_soal: 'UJI-Q-B', legacy_answer: 'B', answer_json: { type: 'PG', value: 'B' } }], p_status: 'SELESAI', p_expected_reset_count: 0,
    p_continuity_nonce: nonce, p_operation_id: randomUUID(), p_writer_lease_epoch: writer.writer_lease_epoch }));
  assert.equal(submitted.submitted, true, JSON.stringify(submitted));
  assert.equal(verifyOk(await setSessionStatus(sesiB, 'SELESAI')).status, 'SELESAI');
  assert.equal(verifyOk(await updateB('ARSIP', false)).status, 'ARSIP');
  const attemptA = (await first(bootstrap, "SELECT id FROM public.exam_attempts WHERE sesi_id='UJI-HTTP-A'")).id;
  for (const [id, attemptId, session, pkg, student, roomId, periodId, note] of [
    ['UJI-PEL-A', attemptA, 'UJI-HTTP-A', 'UJI-PAK-A', 'UJI-S1', 'UJI-R-A', periodA, 'BUKTI-PEL-A'],
    ['UJI-PEL-B', started.attempt_id, sesiB, paketB, 'UJI-S2', roomB, periodB, 'BUKTI-PEL-B'],
    ['UJI-PEL-AMBIGU', null, 'UJI-HTTP-A', 'UJI-PAK-A', 'UJI-S2', 'UJI-R-A', periodA, 'BUKTI-AMBIGU'],
  ]) {
    await bootstrap.query(`INSERT INTO public.violation_logs(id_pelanggaran,attempt_id,sesi_id,paket_id,id_siswa,nama,kelas,ruang_id,period_id,jenis,tingkat,keterangan)
      VALUES ($1,$2,$3,$4,$5,'Nama Sintetis','Rombel Sintetis',$6,$7,'SINTETIS','RINGAN',$8)`, [id, attemptId, session, pkg, student, roomId, periodId, note]);
  }
  const outputArg = process.argv.find((arg) => arg.startsWith('--workbooks-dir='));
  const outputDir = outputArg ? localPath(outputArg.slice('--workbooks-dir='.length)) : undefined;
  if (outputDir) assert.ok(outputDir.startsWith(path.join(root, 'data', 'private') + path.sep));
  const { verifySelectedExamWorkbooks } = await import('./uji-ekspor-ujian-terpilih.mjs');
  await verifySelectedExamWorkbooks({ root, runDir, outputDir, origin, accessToken: adminToken, roomB,
    log: (message) => console.log('PG16_NATIVE|WORKBOOK|PASS|' + message) });
  status('B_EXECUTION_SUBMISSION_ARCHIVAL_AND_A_B_HISTORICAL_EXPORT');
}

try {
  fs.writeFileSync(passwordFile, password + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await command(binary('initdb'), ['-D', cluster, '-U', 'postgres', '-A', 'scram-sha-256', '--pwfile=' + passwordFile, '--locale=C', '--encoding=UTF8']);
  } finally { fs.unlinkSync(passwordFile); }
  const log = fs.openSync(path.join(runDir, 'postgres.log'), 'wx');
  try {
    processHandle = spawn(postgres, ['-D', cluster, '-h', '127.0.0.1', '-p', String(port), '-c', 'unix_socket_directories=',
      '-c', `cluster_name=${clusterName}`, '-c', 'max_connections=12', '-c', 'shared_buffers=16MB', '-c', 'max_worker_processes=0',
      '-c', 'autovacuum=off', '-c', 'statement_timeout=8000', '-c', 'lock_timeout=3000'],
    { cwd: runDir, env, windowsHide: true, stdio: ['ignore', log, log] });
    exitObserved = new Promise((resolve, reject) => processHandle.once('error', reject).once('exit', resolve));
    exitObserved.catch(() => {});
  } finally { fs.closeSync(log); }

  let controller;
  for (let retry = 0; retry < 50; retry += 1) {
    if (processHandle.exitCode !== null) throw Error('Proses PostgreSQL keluar sebelum siap');
    try { controller = await connect('postgres'); break; } catch (error) {
      if (!['ECONNREFUSED', '57P03'].includes(error.code)) throw error;
      await delay(150);
    }
  }
  assert.ok(controller, 'Klaster lokal tidak siap');
  const { rows: [identity] } = await controller.query(`SELECT pg_backend_pid() AS pid,
    current_setting('data_directory') AS data, current_setting('server_version_num') AS version,
    current_setting('cluster_name') AS cluster, inet_server_addr()::text AS address, inet_server_port() AS port`);
  assert.equal(fs.realpathSync.native(identity.data).toLowerCase(), fs.realpathSync.native(cluster).toLowerCase());
  assert.match(identity.version, /^16\d{4}$/);
  assert.equal(identity.cluster, clusterName);
  assert.equal(identity.address, '127.0.0.1/32');
  assert.equal(identity.port, port);

  verifyFilesystemMigrationsAgainstManifest({ migrationsDir: path.join(root, 'migrations'),
    standaloneMigrationsDir: path.join(root, 'apps/server/db/standalone-migrations'), manifest });
  await controller.query('CREATE DATABASE ' + dbName);
  const bootstrap = await connect(dbName);
  await apply(bootstrap, manifest[0]);
  await bootstrap.query('ALTER ROLE mas_migrator PASSWORD ' + bootstrap.escapeLiteral(migratorPassword));
  await bootstrap.query('ALTER ROLE mas_app_runtime PASSWORD ' + bootstrap.escapeLiteral(runtimePassword));
  const migrator = await connect(dbName, 'mas_migrator', migratorPassword);
  for (const item of prefix.slice(1)) await apply(migrator, item);
  assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest: prefix })).appliedCount, 49);
  console.log(`PG16_NATIVE|${identity.version}|L49_PREFIX|PASS`);
  const fixture = await seedFixture(bootstrap);

  for (const item of manifest.slice(prefix.length)) {
    if (item.seqNo === 51) {
      const rehearsal = (await first(bootstrap, `INSERT INTO public.exam_attempts(attempt_code,mode,paket_id,id_siswa,status)
        VALUES ('UJI-ROLLBACK-AKTIF','PRACTICE','UJI-PAK-B','UJI-S2','IN_PROGRESS') RETURNING id`)).id;
      await assert.rejects(apply(migrator, item), /EXAM_EXECUTION_UPGRADE_REQUIRES_IDLE/);
      assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest: manifest.slice(0, 50) })).appliedCount, 50);
      assert.equal((await first(bootstrap, 'SELECT status FROM public.exam_attempts WHERE id=$1', [rehearsal])).status, 'IN_PROGRESS');
      await bootstrap.query("UPDATE public.exam_attempts SET status='STOPPED' WHERE id=$1", [rehearsal]);
      status('MIGRATION_REJECTS_ACTIVE_ATTEMPT_WITH_LEDGER_ROLLBACK');
    }
    if (item.seqNo === 53 && process.argv.includes('--release-gate')) {
      await assert.rejects(apply(migrator, item, { interruptBeforeCommit: true }), /SIMULATED_FAILURE_BEFORE_COMMIT/);
      assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest: manifest.slice(0, 52) })).appliedCount, 52);
      assert.equal((await first(bootstrap, "SELECT to_regprocedure('public.rpc_admin_exam_publication_issues(text)') AS fn")).fn, null);
      status('L53_FAILURE_BEFORE_COMMIT_PRESERVES_L52');
    }
    await apply(migrator, item);
  }
  assert.equal((await verifyDatabaseLedgerAgainstManifest(bootstrap, { requireComplete: true, manifest })).appliedCount, manifest.length);
  console.log('PG16_NATIVE|L49_TO_L' + manifest.length + '|PASS');
  if (hosted && process.argv.includes('--catalog-audit')) {
    const publicFunctions = (await bootstrap.query(`SELECT p.proname AS name,
      pg_get_function_identity_arguments(p.oid) AS args, p.proconfig AS settings
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prokind='f' AND p.prosecdef
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid=p.oid AND d.deptype='e')
      AND (NOT COALESCE(array_to_string(p.proconfig, ','), '') LIKE '%search_path=pg_catalog, public, pg_temp%'
           OR (p.proname LIKE 'rpc_%' AND has_function_privilege('authenticated',p.oid,'EXECUTE')
               AND pg_get_functiondef(p.oid) !~* '(current_app_role|current_student_id|can_subscribe_realtime_channel|is_admin|is_student|is_teacher|is_proctor|auth[.]uid|rpc_verify_admin_caller|rpc_get_my_auth_context|rpc_get_server_time)'))
      ORDER BY p.proname,p.oid`)).rows;
    const authFunctions = (await bootstrap.query(`SELECT p.proname AS name, p.proconfig AS settings,
      has_function_privilege('mas_app_runtime',p.oid,'EXECUTE') AS runtime
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='auth' AND p.prokind='f' AND p.prosecdef ORDER BY p.proname,p.oid`)).rows;
    console.log('PG16_NATIVE|LEGACY_CATALOG_DIAGNOSTIC|' + JSON.stringify({ publicFunctions, authFunctions }));
  }
  assert.deepEqual((await first(bootstrap, 'SELECT to_jsonb(a) AS row FROM public.exam_attempts a WHERE a.id=$1', [fixture.historic.id])).row, fixture.historic);
  status('PROTECTED_HISTORICAL_ATTEMPT_UNCHANGED');
  const admin = await verifyPeriodsAndAudit(bootstrap, fixture, await verifyOwnership(bootstrap, fixture));
  if (process.argv.includes('--load') || process.argv.includes('--school-load')) {
    for (const client of [...clients]) {
      if (client !== bootstrap) {
        await client.end();
        clients.delete(client);
      }
    }
    await verifyTargetedLoad(bootstrap, admin);
  }
  if (apiModules) {
    for (const client of [...clients]) {
      if (![controller, bootstrap, migrator].includes(client)) {
        await client.end();
        clients.delete(client);
      }
    }
    const localHttpProfile = process.argv.includes('--school-http-smoke') || process.argv.includes('--school-http-sample');
    if (process.argv.includes('--school-http') || localHttpProfile) {
      await verifySchoolHttp(bootstrap, admin);
    }
    if (!localHttpProfile) await verifyNativeHttp(bootstrap, fixture, admin);
  }
} finally {
  await Promise.allSettled([...clients].map((client) => client.end()));
  if (processHandle && processHandle.exitCode === null) {
    await command(binary('pg_ctl'), ['stop', '-D', cluster, '-m', 'fast', '-w', '-t', '10']);
  }
  if (exitObserved) await exitObserved;
  assert.equal(fs.realpathSync.native(runDir).toLowerCase(), runDir.toLowerCase());
  assert.equal(path.dirname(runDir).toLowerCase(), basePath.toLowerCase());
  fs.rmSync(runDir, { recursive: true });
}
