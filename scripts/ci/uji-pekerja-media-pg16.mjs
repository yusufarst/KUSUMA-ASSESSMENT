import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signAccessToken } from '../../apps/server/dist/auth/jwt.js';
import { hashPasswordArgon2id } from '../../apps/server/dist/auth/password.js';
import { LocalMediaStore } from '../../apps/server/dist/media/localStore.js';

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const png = tag => Buffer.concat([PNG_HEADER, Buffer.from(tag, 'utf8')]);

function spawnWorker({ root, workerName, port, dbName, runtimePassword, mediaRoot, jwtSecret, cookieSecret, hookMode = 'NONE' }) {
  const childPath = path.join(root, 'scripts/ci/pekerja-media-child.mjs');
  const child = spawn(process.execPath, [childPath], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const stderrChunks = [];
  child.stderr?.on('data', d => stderrChunks.push(d.toString('utf8')));

  const barrierWaiters = new Map();
  let readyUrl = null;

  child.on('message', msg => {
    if (msg?.type === 'barrier' && barrierWaiters.has(msg.name)) {
      const fn = barrierWaiters.get(msg.name);
      barrierWaiters.delete(msg.name);
      fn(msg);
    }
  });

  const readyPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${workerName} ready timeout: ${stderrChunks.join('')}`)), 15_000);
    const onMsg = msg => {
      if (msg?.type === 'ready') {
        clearTimeout(t);
        child.off('message', onMsg);
        readyUrl = msg.url;
        resolve(msg);
      }
    };
    child.on('message', onMsg);
    child.once('exit', code => {
      clearTimeout(t);
      if (!readyUrl) reject(new Error(`${workerName} exited early (${code}): ${stderrChunks.join('')}`));
    });
  });

  child.send({
    type: 'init',
    workerName,
    dbHost: '127.0.0.1',
    dbPort: port,
    dbName,
    runtimePassword,
    mediaRoot,
    jwtSecret,
    cookieSecret,
    hookMode,
  });

  return {
    child,
    ready: readyPromise,
    url: () => readyUrl,
    waitForBarrier(name) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${workerName} barrier timeout: ${name}`)), 15_000);
        barrierWaiters.set(name, msg => {
          clearTimeout(t);
          resolve(msg);
        });
      });
    },
    releaseBarrier(name) {
      child.send({ type: 'release', name });
    },
    setHook(nextHookMode) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${workerName} setHook timeout`)), 5_000);
        const onMsg = msg => {
          if (msg?.type === 'hookUpdated') {
            clearTimeout(t);
            child.off('message', onMsg);
            resolve();
          }
        };
        child.on('message', onMsg);
        child.send({ type: 'setHook', hookMode: nextHookMode });
      });
    },
    async killHard() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise(resolve => {
        child.once('exit', resolve);
        child.kill('SIGKILL');
      });
    },
    async closeGraceful() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise(resolve => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
        child.send({ type: 'close' });
      });
    },
  };
}

async function httpJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

export async function runMultiWorkerMediaAcceptance({
  root,
  port,
  dbName,
  runtimePassword,
  connect,
  disconnect,
  milestones,
  preservedAttemptId,
  preservedRevision,
}) {
  const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-mw-media-'));
  const adminClient = await connect(dbName);
  const studentProbe = await connect(dbName, 'mas_app_runtime', runtimePassword);
  const workers = [];

  try {
    const jwtSecret = crypto.randomBytes(32).toString('hex');
    const cookieSecret = crypto.randomBytes(32).toString('hex');
    const adminPass = 'AdminMultiWorker#2026!';
    const adminHash = await hashPasswordArgon2id(adminPass);

    const ids = {
      adm1: crypto.randomUUID(),
      adm1Sid: crypto.randomUUID(),
      adm2: crypto.randomUUID(),
      adm2Sid: crypto.randomUUID(),
      guru: crypto.randomUUID(),
      guruSid: crypto.randomUUID(),
      proc: crypto.randomUUID(),
      procSid: crypto.randomUUID(),
      stu: crypto.randomUUID(),
      stuSid: crypto.randomUUID(),
    };

    const seedAccounts = [
      [ids.adm1, ids.adm1Sid, 'ADMIN', 'MW-ADM-1', 'Admin Satu MW', null],
      [ids.adm2, ids.adm2Sid, 'ADMIN', 'MW-ADM-2', 'Admin Dua MW', null],
      [ids.guru, ids.guruSid, 'GURU', 'MW-GRU-1', 'Guru MW', null],
      [ids.proc, ids.procSid, 'PENGAWAS', 'MW-PGW-1', 'Pengawas MW', null],
      [ids.stu, ids.stuSid, 'SISWA', 'MW-SIS-1', 'Siswa MW', null],
    ];
    for (const [uid, sid, role, ent, nama] of seedAccounts) {
      await adminClient.query(
        `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env)
         VALUES ($1, $2, TRUE, jsonb_build_object('name', $3::text), $4, 'argon2id', 1, 'OFFICIAL')`,
        [uid, `${ent.toLowerCase()}@mw.synthetic.local`, nama, adminHash]
      );
      await adminClient.query(
        `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
         VALUES ($1, $2, $3, TRUE, FALSE)`,
        [uid, role, ent]
      );
      await adminClient.query(
        `INSERT INTO auth.sessions (id, user_id, app_role, client_type, device_id, last_reauth_at, expires_at)
         VALUES ($1, $2, $3, 'WEB_BROWSER', 'mw-device', NULL, now() + interval '1 hour')`,
        [sid, uid, role]
      );
    }

    await adminClient.query(
      `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
       VALUES ($1, 'MW-GRU-1', 'Guru MW', 'mw_guru', 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK']),
              ($2, 'MW-PGW-1', 'Pengawas MW', 'mw_pgw', 'AKTIF', 'ACTIVE', FALSE, TRUE, ARRAY[]::text[])`,
      [ids.guru, ids.proc]
    );
    await adminClient.query(
      `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state)
       VALUES ($1, 'MW-SIS-1', 'MW-NIS-01', 'Siswa MW', 'X-MW', 'mw_siswa', 'AKTIF', 'ACTIVE')`,
      [ids.stu]
    );
    await adminClient.query(
      `INSERT INTO public.school_settings (key, value, description) VALUES ('exam_media_storage_enabled', 'true', 'MW synthetic')
       ON CONFLICT (key) DO UPDATE SET value = 'true'`
    );
    await adminClient.query(
      `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, mode_default, status)
       VALUES ('MW-PKT-1', 'Paket Multi Worker', 'MTK', 'PRACTICE', 'AKTIF')`
    );
    await adminClient.query(
      `INSERT INTO public.practice_package_assignments (id_penugasan, id_siswa, paket_id)
       VALUES ('MW-PEN-1', 'MW-SIS-1', 'MW-PKT-1')`
    );

    const store = new LocalMediaStore({ rootDir: mediaRoot, reconcileGraceMs: 0 });
    await store.init();

    // 1. Referenced active exam media (must stay untouched!)
    const activeKey = `packages/MW-PKT-1/SOAL-AKTIF/${crypto.randomUUID()}-aktif.png`;
    const activeBytes = png('active-referenced');
    const activeSha = sha(activeBytes);
    fs.mkdirSync(path.dirname(store.livePath(activeKey)), { recursive: true });
    fs.writeFileSync(store.livePath(activeKey), activeBytes);

    const pktRow = (await adminClient.query("SELECT id FROM public.question_packages WHERE paket_id = 'MW-PKT-1'")).rows[0];
    await adminClient.query(
      `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, media_keys, poin, status)
       VALUES ($1, 'MW-PKT-1', 'SOAL-AKTIF', 1, 'PG', '<p>Grafik</p>', '1', '2', '3', '4', 'A', jsonb_build_array($2::text), 10, 'AKTIF')`,
      [pktRow.id, activeKey]
    );
    await adminClient.query(
      `INSERT INTO public.exam_media_assets (object_key, paket_id, id_soal, mime_type, size_bytes, sha256_hex, uploaded_by)
       VALUES ($1, 'MW-PKT-1', 'SOAL-AKTIF', 'image/png', $2, $3, $4)`,
      [activeKey, activeBytes.length, activeSha, ids.adm1]
    );

    // 2. Two committed retirements still in live/ with pending RETIRE journals (deterministic UUID sort order)
    const retKey1 = `packages/MW-PKT-1/SOAL-RET-1/00000000-0000-4000-8000-000000000001-ret1.png`;
    const retKey2 = `packages/MW-PKT-1/SOAL-RET-2/00000000-0000-4000-8000-000000000002-ret2.png`;
    const retBytes1 = png('retire-1');
    const retBytes2 = png('retire-2');
    const retSpecs = [
      [retKey1, retBytes1, 'SOAL-RET-1', '11111111-1111-4111-8111-000000000001'],
      [retKey2, retBytes2, 'SOAL-RET-2', '22222222-2222-4222-8222-000000000002'],
    ];
    for (const [key, bytes, soal, intentId] of retSpecs) {
      fs.mkdirSync(path.dirname(store.livePath(key)), { recursive: true });
      fs.writeFileSync(store.livePath(key), bytes);
      await adminClient.query(
        `INSERT INTO public.exam_media_asset_retirements
         (asset_id, bucket, object_key, paket_id, id_soal, subject_mapel, mime_type, size_bytes, sha256_hex, asset_created_at, retired_by, retired_by_role, reason)
         VALUES ($1, 'exam-media', $2, 'MW-PKT-1', $3, 'MTK', 'image/png', $4, $5, now(), $6, 'ADMIN', 'MW synthetic retire')`,
        [crypto.randomUUID(), key, soal, bytes.length, sha(bytes), ids.adm1]
      );
      await store.writeJournal(
        store.newJournalEntry({
          intentId,
          kind: 'RETIRE',
          state: 'RETIRE_PENDING_COMMIT',
          objectKey: key,
          sha256Hex: sha(bytes),
          sizeBytes: bytes.length,
          mimeType: 'image/png',
          actorUserId: ids.adm1,
        })
      );
    }

    // 3. Uncommitted ambiguous upload in live/ (must be quarantined, never deleted!)
    const unrefKey = `packages/MW-PKT-1/SOAL-UNREF/00000000-0000-4000-8000-000000000003-unref.png`;
    const unrefBytes = png('uncommitted-upload');
    const unrefIntent = '33333333-3333-4333-8333-000000000003';
    fs.mkdirSync(path.dirname(store.livePath(unrefKey)), { recursive: true });
    fs.writeFileSync(store.livePath(unrefKey), unrefBytes);
    await store.writeJournal(
      store.newJournalEntry({
        intentId: unrefIntent,
        kind: 'UPLOAD',
        state: 'UPLOAD_COMMIT_AMBIGUOUS',
        objectKey: unrefKey,
        sha256Hex: sha(unrefBytes),
        sizeBytes: unrefBytes.length,
        mimeType: 'image/png',
        actorUserId: ids.adm1,
      })
    );

    const tok = (uid, sid, role) =>
      signAccessToken({ userId: uid, sessionId: sid, sessionVersion: 1, authVersion: 1, appRole: role, accountEnv: 'OFFICIAL' }, jwtSecret, 600);

    const tokAdm1 = tok(ids.adm1, ids.adm1Sid, 'ADMIN');
    const tokAdm2 = tok(ids.adm2, ids.adm2Sid, 'ADMIN');
    const tokGuru = tok(ids.guru, ids.guruSid, 'GURU');
    const tokProc = tok(ids.proc, ids.procSid, 'PENGAWAS');
    const tokStu = tok(ids.stu, ids.stuSid, 'SISWA');

    const studentClaims = { sub: ids.stu, sid: ids.stuSid, role: 'authenticated', app_role: 'SISWA', env: 'OFFICIAL' };
    const assertStudentBlocked = async () => {
      await studentProbe.query('BEGIN');
      await studentProbe.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(studentClaims)]);
      await studentProbe.query('SET LOCAL ROLE authenticated');
      await assert.rejects(studentProbe.query("SELECT public.rpc_start_practice_exam('MW-PKT-1')"), { code: '55P03' });
      await studentProbe.query('ROLLBACK');
    };

    // --- Scenario A: SIGKILL BEFORE fence commit leaves zero fence & zero filesystem side effect ---
    const wKillPre = spawnWorker({
      root, workerName: 'W-PREKILL', port, dbName, runtimePassword, mediaRoot, jwtSecret, cookieSecret,
      hookMode: 'KILL_BEFORE_FENCE_COMMIT',
    });
    workers.push(wKillPre);
    await wKillPre.ready;
    const preBarrier = wKillPre.waitForBarrier('before_fence_commit');
    const preFetch = fetch(`${wKillPre.url()}/api/media/reconcile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm1}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-prekill-1',
      },
      body: '{}',
    }).catch(() => null);
    await preBarrier;
    await wKillPre.killHard();
    await preFetch;
    assert.equal((await adminClient.query('SELECT count(*)::int AS c FROM public.exam_maintenance_fence')).rows[0].c, 0);
    assert.equal(fs.existsSync(store.livePath(retKey1)), true);
    assert.equal(fs.existsSync(store.livePath(retKey2)), true);

    // --- Scenario B: Spawn Worker 1 + Worker 2; barrier after fence commit & BEFORE first file rename ---
    const w1 = spawnWorker({
      root, workerName: 'W1', port, dbName, runtimePassword, mediaRoot, jwtSecret, cookieSecret,
      hookMode: 'BARRIER_BEFORE_FIRST_RENAME',
    });
    const w2 = spawnWorker({
      root, workerName: 'W2', port, dbName, runtimePassword, mediaRoot, jwtSecret, cookieSecret,
      hookMode: 'NONE',
    });
    workers.push(w1, w2);
    await Promise.all([w1.ready, w2.ready]);

    const b1 = w1.waitForBarrier('before_first_rename');
    const w1ReconcilePromise = httpJson(`${w1.url()}/api/media/reconcile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm1}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-w1-rec-1',
      },
      body: '{}',
    });
    await b1;

    // Proof: fence committed BEFORE any file moved; Worker 2 rejected (409); Student admission blocked (55P03)
    const fenceRow1 = (await adminClient.query('SELECT fence_id::text AS fence_id FROM public.exam_maintenance_fence')).rows[0];
    assert.ok(fenceRow1?.fence_id);
    assert.equal(fs.existsSync(store.livePath(retKey1)), true);
    assert.equal(fs.existsSync(store.retiredPath(retKey1)), false);

    const w2Conflict = await httpJson(`${w2.url()}/api/media/reconcile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-w2-conflict-1',
      },
      body: '{}',
    });
    assert.equal(w2Conflict.status, 409);
    await assertStudentBlocked();

    // Release barrier -> let Worker 1 move ONLY the 1st retired object, then crash Worker 1 (SIGKILL)!
    await w1.setHook('BARRIER_AFTER_FIRST_RETIRE_RENAME');
    const bAfter1 = w1.waitForBarrier('after_first_rename');
    w1.releaseBarrier('before_first_rename');
    await bAfter1;
    await w1.killHard();
    await w1ReconcilePromise.catch(() => null);

    // Proof of partial FS effect + persistent fence surviving crash
    assert.equal(fs.existsSync(store.livePath(retKey1)), false);
    assert.equal(fs.existsSync(store.retiredPath(retKey1)), true);
    assert.equal(fs.existsSync(store.livePath(retKey2)), true);
    assert.equal(fs.existsSync(store.livePath(unrefKey)), true);

    const statusDuringCrash = await httpJson(`${w2.url()}/api/media/reconcile/fence`, {
      method: 'GET',
      headers: { authorization: `Bearer ${tokAdm2}` },
    });
    assert.equal(statusDuringCrash.status, 200);
    assert.equal(statusDuringCrash.json.active, true);
    assert.equal(statusDuringCrash.json.fence_id, fenceRow1.fence_id);
    assert.equal(statusDuringCrash.json.actor_session_active, true);

    // Continuity must report UNKNOWN and block student admission
    const healthDuringCrash = await httpJson(`${w2.url()}/api/admin/server-health`, {
      method: 'GET',
      headers: { authorization: `Bearer ${tokAdm2}` },
    });
    assert.equal(healthDuringCrash.status, 200);
    assert.equal(healthDuringCrash.json.examState, 'UNKNOWN');
    await assertStudentBlocked();

    // Negative authorization checks on fence status & recover
    for (const [roleTok, label] of [[tokStu, 'SISWA'], [tokGuru, 'GURU'], [tokProc, 'PENGAWAS']]) {
      const rGet = await httpJson(`${w2.url()}/api/media/reconcile/fence`, {
        method: 'GET',
        headers: { authorization: `Bearer ${roleTok}` },
      });
      assert.equal(rGet.status, 403, `GET fence denied for ${label}`);
      const rPost = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${roleTok}`,
          'x-action-confirmed': 'true',
          'idempotency-key': `mw-deny-${label}`,
        },
        body: JSON.stringify({ expected_fence_id: fenceRow1.fence_id, reason: 'Percobaan peran tidak sah' }),
      });
      assert.equal(rPost.status, 403, `POST recover denied for ${label}`);
    }

    // Wrong expected_fence_id rejected (409)
    const wrongFence = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-wrong-fence',
      },
      body: JSON.stringify({
        expected_fence_id: '00000000-0000-4000-8000-000000009999',
        reason: 'Uji ID penanda salah harus ditolak',
        takeover_revoked_session: true,
      }),
    });
    assert.equal(wrongFence.status, 409);

    // Admin 2 cannot take over while Admin 1 session is still ACTIVE
    const activeOwnerReject = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-active-owner-reject',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow1.fence_id,
        reason: 'Sesi pemilik masih aktif harus menolak pengambilalihan',
        takeover_revoked_session: true,
      }),
    });
    assert.equal(activeOwnerReject.status, 403);

    // Revoke Admin 1 session -> stale session rejected; takeover_revoked_session=false rejected -> authorized takeover succeeds!
    await adminClient.query("UPDATE auth.sessions SET status = 'REVOKED', revoked_at = now() WHERE id = $1", [ids.adm1Sid]);

    const staleSessionRecover = await httpJson(`${w2.url()}/api/media/reconcile/fence`, {
      method: 'GET',
      headers: { authorization: `Bearer ${tokAdm1}` },
    });
    assert.equal(staleSessionRecover.status, 401);

    const missingTakeoverFlag = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-no-takeover-flag',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow1.fence_id,
        reason: 'Pengambilalihan tanpa flag eksplisit ditolak',
        takeover_revoked_session: false,
      }),
    });
    assert.equal(missingTakeoverFlag.status, 403);

    // --- Scenario C: Simulate DB loss mid-recovery on Worker 2 -> rotated fence MUST survive fail-closed! ---
    await w2.setHook('FAIL_LOOKUP_DB_LOSS');
    const midFailRecover = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-recover-dbfail',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow1.fence_id,
        reason: 'Ambil alih sesi dicabut lalu putus koneksi DB di tengah',
        takeover_revoked_session: true,
      }),
    });
    assert.equal(midFailRecover.status, 503);

    // Verify fence was rotated to fenceRow2 owned by ADMIN 2, and old fenceRow1 cannot be replayed
    const fenceRow2 = (await adminClient.query('SELECT fence_id::text AS fence_id, actor_user_id::text AS actor_user_id FROM public.exam_maintenance_fence')).rows[0];
    assert.ok(fenceRow2?.fence_id);
    assert.notEqual(fenceRow2.fence_id, fenceRow1.fence_id);
    assert.equal(fenceRow2.actor_user_id, ids.adm2);

    const replayStaleFence = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-stale-replay',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow1.fence_id,
        reason: 'Pemutaran ulang penanda lama ditolak',
        takeover_revoked_session: false,
      }),
    });
    assert.equal(replayStaleFence.status, 409);

    // --- Scenario D: SAME_SESSION_RESUME finishes partial retirement + quarantines uncommitted upload + preserves active media ---
    await w2.setHook('NONE');
    const sameSessionRecover = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-recover-resume-ok',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow2.fence_id,
        reason: 'Lanjutkan rekonsiliasi tertunda pada sesi yang sama setelah putus koneksi',
        takeover_revoked_session: false,
      }),
    });
    assert.equal(sameSessionRecover.status, 200);
    assert.equal(sameSessionRecover.json.ok, true);
    assert.equal(sameSessionRecover.json.recovered, true);
    assert.equal(sameSessionRecover.json.mode, 'SAME_SESSION_RESUME');
    assert.equal(sameSessionRecover.json.resolvedRetirementCompleted, 2);
    assert.equal(sameSessionRecover.json.resolvedNotCommittedQuarantined, 1);
    assert.deepEqual(sameSessionRecover.json.failures, []);

    // Verify filesystem & DB outcomes
    assert.equal((await adminClient.query('SELECT count(*)::int AS c FROM public.exam_maintenance_fence')).rows[0].c, 0);
    assert.equal(fs.existsSync(store.retiredPath(retKey1)), true);
    assert.equal(fs.existsSync(store.retiredPath(retKey2)), true);
    assert.equal(fs.existsSync(store.livePath(retKey2)), false);
    assert.equal(fs.existsSync(store.livePath(unrefKey)), false);
    const quarantinedFile = path.join(fs.realpathSync.native(mediaRoot), 'quarantine', unrefIntent, path.basename(unrefKey));
    assert.equal(fs.existsSync(quarantinedFile), true);
    assert.equal(sha(fs.readFileSync(store.livePath(activeKey))), activeSha);
    assert.deepEqual((await store.listJournal()).entries, []);

    // Verify operational audit log recorded recovery
    const auditRows = (
      await adminClient.query(
        "SELECT action_name, confirmed_explicitly, reauth_verified, verification_status FROM public.operational_action_audit WHERE action_name = 'MEDIA_RECONCILE_RECOVER'"
      )
    ).rows;
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].confirmed_explicitly, true);
    assert.equal(auditRows[0].reauth_verified, true);
    assert.equal(auditRows[0].verification_status, 'VERIFIED_COMMITTED');

    // Idempotent replay with same key & fresh key after clear
    const idemReplay = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-recover-resume-ok',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow2.fence_id,
        reason: 'Lanjutkan rekonsiliasi tertunda pada sesi yang sama setelah putus koneksi',
        takeover_revoked_session: false,
      }),
    });
    assert.equal(idemReplay.status, 200);
    assert.equal(idemReplay.json.idempotentReplay, true);

    const alreadyClearCall = await httpJson(`${w2.url()}/api/media/reconcile/recover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokAdm2}`,
        'x-action-confirmed': 'true',
        'x-reauth-password': adminPass,
        'idempotency-key': 'mw-recover-after-clear',
      },
      body: JSON.stringify({
        expected_fence_id: fenceRow2.fence_id,
        reason: 'Uji panggilan idempoten setelah penanda sudah bersih',
        takeover_revoked_session: false,
      }),
    });
    assert.equal(alreadyClearCall.status, 200);
    assert.equal(alreadyClearCall.json.alreadyClear, true);

    // Verify preserved exam data & safe subsequent exam admission!
    const ansCheck = (
      await adminClient.query('SELECT revision FROM public.exam_answers WHERE attempt_id = $1', [preservedAttemptId])
    ).rows[0];
    assert.equal(ansCheck?.revision, preservedRevision);

    await studentProbe.query('BEGIN');
    await studentProbe.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(studentClaims)]);
    await studentProbe.query('SET LOCAL ROLE authenticated');
    const admRes = (await studentProbe.query("SELECT public.rpc_start_practice_exam('MW-PKT-1') AS admission")).rows[0].admission;
    assert.equal(admRes.allowed, true);
    await studentProbe.query('ROLLBACK');

    milestones.push({
      test: 'rekonsiliasi media lintas pekerja nyata, crash SIGKILL, pencabutan sesi, pemulihan operator sah, dan keutuhan media/jawaban',
      workersSpawned: 3,
      retiredMoved: 2,
      uncommittedQuarantined: 1,
      activeMediaPreserved: true,
      auditRecorded: true,
      subsequentAdmissionAllowed: true,
    });
  } finally {
    for (const w of workers) {
      await w.closeGraceful().catch(() => w.killHard());
    }
    await disconnect(studentProbe).catch(() => undefined);
    await disconnect(adminClient).catch(() => undefined);
    fs.rmSync(mediaRoot, { recursive: true, force: true });
  }
}
