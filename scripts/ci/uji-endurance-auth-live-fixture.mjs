import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createEnduranceSessionLifecycle, runRealAppScenarioSuite } from './sl10-rc11-r1-adapter.mjs';

export async function verifyEnduranceAuthentication({ root, workerEnv, mig, seed, continuity, topology, window, hashPassword, crypto, dbName, evidence }) {
  const counts = { students: 5, teachers: 2, proctors: 2, admins: 3, total: 12 };
  const { SESI, TOK, PKG_MAIN, tag, runPassword } = await seed(
    mig, { dbName, stageCounts: counts, enduranceSec: 130, syntheticEmailSuffix: '.synthetic.local' },
    {}, crypto, { hashPasswordArgon2id: hashPassword }, topology, window, Date,
  );
  const identities = (await mig.query(`
    SELECT ur.user_id AS uid, ur.linked_entity_id AS id, ur.role, coalesce(s.stable_ruang_id, p.ruang_id) AS room
      FROM public.user_roles ur
      LEFT JOIN public.students s ON ur.role = 'SISWA' AND s.auth_user_id = ur.user_id
      LEFT JOIN public.proctor_session_assignments p ON ur.role = 'PENGAWAS' AND p.id_pengawas = ur.linked_entity_id AND p.sesi_id = $2
      WHERE ur.linked_entity_id LIKE $1 ORDER BY ur.linked_entity_id
  `, [tag + '-%', SESI])).rows;
  assert.equal(identities.length, counts.total, 'synthetic actors');
  const take = (role) => identities.filter((row) => row.role === role).map((row) =>
    ({ id: row.id, uid: row.uid, ruangId: row.room ?? null, password: runPassword }));
  const students = take('SISWA');
  const admins = take('ADMIN');
  const proctors = take('PENGAWAS');
  const teachers = take('GURU');
  const studentCanary = students.pop();
  const staffCanary = admins.pop();

  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  let child = null;
  let closed = null;
  const live = async () => {
    try { return (await fetch(origin + '/readyz', { signal: AbortSignal.timeout(750) })).status === 200; }
    catch { return false; }
  };
  const start = async () => {
    child = spawn(process.execPath, ['apps/server/dist/server.js'], {
      cwd: root, env: { ...workerEnv, MAS_SERVER_PORT: String(port), MAS_PUBLIC_ORIGIN: origin },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    closed = once(child, 'close').catch(() => ['SPAWN_FAILED']);
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null || !child.pid) break;
      if (await live()) return child.pid;
      await delay(200);
    }
    throw new Error('FASTIFY_WORKER_READY_FAILED');
  };
  const stop = async () => {
    if (!child) return;
    const owned = child;
    const finished = closed;
    owned.kill('SIGTERM');
    const done = await Promise.race([finished, delay(3000, null, { ref: false })]);
    if (!done) {
      owned.kill('SIGKILL');
      await Promise.race([finished, delay(3000)]);
      throw new Error('FASTIFY_WORKER_GRACEFUL_CLEANUP_FAILED');
    }
    child = null;
    assert.equal(owned.signalCode, null, 'worker closed without forced signal');
    assert.equal(owned.exitCode, 0, 'worker exit code');
  };
  const request = async (path, { method = 'GET', bearer, body } = {}) => {
    const response = await fetch(origin + path, {
      method, headers: { ...(bearer && { authorization: 'Bearer ' + bearer }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  const loginStaff = async () => {
    const r = await request('/api/auth/login', {
      method: 'POST', body: { identifier: staffCanary.id, password: staffCanary.password, role_hint: 'ADMIN',
        client_type: 'WEB_BROWSER', device_id: 'ci-auth-staff-canary' },
    });
    assert.equal(r.status, 200, 'staff expiry fixture login');
    return r.json;
  };
  const runLabel = {
    origin, pgClient: mig, profile: 'Endurance7200s', smokeOnly: true, enduranceSec: 130,
    sesiId: SESI, paketId: PKG_MAIN, sessionToken: TOK, students, admins, proctors, teachers,
    roomIds: [...new Set(students.map((s) => s.ruangId))], offeredUsers: 10, concurrency: 4,
  };
  const authIdentities = [...students, ...admins, ...teachers, ...proctors].map((actor) => actor.uid);
  const liveSessions = async () => (await mig.query(`
    SELECT id FROM auth.sessions WHERE user_id = ANY($1::uuid[]) AND status = 'ACTIVE' ORDER BY id
  `, [authIdentities])).rows.map((row) => row.id);
  try {
    await start();
    const untouched = await loginStaff();
    let sessionsBeforeRestart;
    const result = await runRealAppScenarioSuite({
      ...runLabel,
      scenariosSubset: [
        'S01_SYNC_LOGIN_1000', 'S02_SYNC_ADMISSION', 'S04_INTENSIVE_NAV', 'S06_SYNC_AUTOSAVE', 'S10_TOKEN_REFRESH',
        'S18_CONTROLLED_WORKER_FAULT', 'S19_INTERRUPTION_RECOVERY', 'S20_ENDURANCE_7200S',
        'S11_SYNC_SUBMIT', 'S12_DUP_SUBMIT_IDEMPOTENCY',
      ],
      // Four students revisit every wave. Pace this short fixture below the
      // application limit of 90 saves/actor/minute without changing the adapter.
      async recheckProdSafety() {
        await delay(1000);
        return continuity;
      },
      async restartWorker() {
        const oldPid = child.pid;
        sessionsBeforeRestart = await liveSessions();
        await stop();
        const downObserved = !await live();
        const newPid = await start();
        assert.notEqual(newPid, oldPid, 'different worker process');
        return { oldPid, newPid, downObserved, recoveredReadyz200: true };
      },
    });
    const completedScenarios = [...result.scenarios, ...Object.values(result.faultEvidence)];
    evidence.scenarios = completedScenarios.map((scenario) => ({
      id: scenario.id, status: scenario.status, operations: scenario.totalOperations,
      successes: scenario.successfulOperations, expectedRejections: scenario.expectedRejections,
      unexpected4xx: scenario.unexpected4xx, unexpected5xx: scenario.unexpected5xx, timeouts: scenario.timeouts,
      durationMs: scenario.durationMs,
      badRequests: scenario.details?.badRequests ?? [],
    }));
    evidence.authentication = result.authentication;
    evidence.integrity = result.integrity;
    evidence.abortReason = result.abortedReason;
    const failed = completedScenarios.filter((s) => s.status !== 'PASS_CI_SMOKE');
    const measurement = result.scenarios.find((s) => s.order === 20);
    evidence.measuredSeconds = measurement?.details.actualElapsedSec ?? null;
    assert.equal(failed.length, 0, 'focused application scenarios');
    assert.equal(result.abortedReason, null, 'short measurement must complete');
    assert.ok(evidence.measuredSeconds >= 130, 'full short measurement duration');
    assert.equal(result.enduranceAccepted, false, 'short fixture is never acceptance');
    assert.equal(result.authentication.refresh.failed, 0, 'no failed rotation');
    assert.ok(result.authentication.health.succeeded >= 4 && result.authentication.health.failed === 0, 'authenticated health across cycles');
    assert.equal(result.authentication.refresh.ttl.minAccessSeconds, 60, 'effective short access TTL');
    assert.equal(sessionsBeforeRestart?.length, 10, 'all workload sessions before worker restart');
    assert.deepEqual(await liveSessions(), sessionsBeforeRestart, 'same sessions after restart and rotations');
    const sessionRotations = (await mig.query(`
      SELECT s.app_role, s.user_id, max(r.generation)::int AS generation
        FROM auth.sessions s JOIN auth.refresh_tokens r ON r.session_id = s.id
        WHERE s.user_id = ANY($1::uuid[]) AND s.status = 'ACTIVE'
        GROUP BY s.app_role, s.user_id
    `, [authIdentities])).rows;
    assert.equal(sessionRotations.length, 10, 'one verified live identity for each actor');
    assert.ok(sessionRotations.every((row) => row.generation >= 3), 'two rotations after login on each actor');
    const answers = (await mig.query(`
      SELECT count(*)::int AS n FROM public.exam_answers a JOIN public.exam_attempts t ON t.id = a.attempt_id
      WHERE t.sesi_id = $1 AND a.id_soal = 'Q1' AND a.legacy_answer = 'B'
    `, [SESI])).rows[0].n;
    assert.equal(answers, students.length, 'measured autosave persisted through submit');
    const s11 = result.scenarios.find((s) => s.order === 11);
    const s12 = result.scenarios.find((s) => s.order === 12);
    assert.equal(s11.details.examResultsCount, students.length, 'S11 complete results');
    assert.equal(s12.details.examResultsCountAfterDup, students.length, 'S12 stable results');
    assert.equal((await request('/api/auth/me', { bearer: untouched.accessToken })).status, 401, 'expired access rejected');
    const expired = await mig.query("UPDATE auth.refresh_tokens SET expires_at = now() - interval '1 second' WHERE session_id = $1 AND status = 'ACTIVE'", [untouched.session.sessionId]);
    assert.equal(expired.rowCount, 1, 'expire exactly one disposable refresh row');
    const refresh = (credentials, device_id) => request('/api/auth/refresh', {
      method: 'POST', body: { refresh_token: credentials.refreshToken, device_id, refresh_request_id: crypto.randomUUID() },
    });
    assert.equal((await refresh(untouched, 'ci-auth-staff-canary')).status, 401, 'expired refresh rejected');
    const canary = { role: 'ADMIN', deviceId: 'ci-auth-staff-canary' };
    const lifecycle = createEnduranceSessionLifecycle({
      shouldStop: () => false, onFailure: () => assert.fail('real single-flight refresh must succeed'),
      refresh: (_, body) => request('/api/auth/refresh', { method: 'POST', body }),
    });
    assert.equal(lifecycle.register(canary, await loginStaff()), true, 'single-flight actor registered');
    const reads = await Promise.all(Array.from({ length: 16 }, async () => {
      const bearer = await lifecycle.current(canary, { force: true });
      return (await request('/api/auth/me', { bearer })).status;
    }));
    assert.ok(reads.every((status) => status === 200), 'parallel requests share rotated credentials');
    assert.equal(lifecycle.summary().started, 1, 'only one real refresh request');
    assert.equal((await refresh(canary, 'ci-auth-other-device')).status, 401, 'wrong device rejected');
    assert.equal((await request('/api/auth/me', { bearer: canary.token })).status, 401, 'fenced device session rejected');

    let revoked = false;
    const stopped = await runRealAppScenarioSuite({
      ...runLabel, students: [studentCanary], admins: [], teachers: [], proctors: [], offeredUsers: 1,
      scenariosSubset: ['S01_SYNC_LOGIN_1000', 'S02_SYNC_ADMISSION', 'S20_ENDURANCE_7200S', 'S11_SYNC_SUBMIT'],
      recheckProdSafety: async () => {
        if (!revoked) {
          const r = await mig.query(`UPDATE auth.sessions SET status = 'REVOKED', revoked_at = now(),
                revoked_reason = 'CI_SYNTHETIC_AUTH_NEGATIVE' WHERE user_id = $1 AND status = 'ACTIVE'`, [studentCanary.uid]);
          assert.equal(r.rowCount, 1, 'only the synthetic fail-fast actor is revoked');
          revoked = true;
        }
        return continuity;
      },
    });
    assert.ok(revoked && stopped.authentication.firstFailure.st === 401, 'real 401 triggers early stop');
    assert.ok(stopped.scenarios.find((s) => s.order === 20).durationMs < 15_000, 'bounded fail-fast');
    assert.ok(!stopped.scenarios.some((s) => s.order === 11) && !stopped.enduranceAccepted, 'no submit after fatal auth stop');
    return {
      status: 'PASS', provenance: 'REAL_FASTIFY_LOOPBACK_DISPOSABLE_PG16_SHORT_FIXTURE',
      actors: sessionRotations.length, accessTtlSec: 60, refreshTtlSec: 300,
      healthSamples: result.authentication.health.succeeded, resultRows: s12.details.examResultsCountAfterDup,
      shortAcceptance: false, fullEnduranceExecuted: false, expiredRevokedAndDeviceRejections: true,
      workerRestartAndFailFast: true, singleFlightRealRequests: 16,
      scenariosPassed: result.scenarios.length + Object.keys(result.faultEvidence).length,
      refresh: result.authentication.refresh,
      failFast: { status: stopped.authentication.firstFailure.st,
        s20ElapsedMs: stopped.scenarios.find((s) => s.order === 20).durationMs },
    };
  } finally {
    await stop();
    evidence.workerCleanup = 'PASS';
  }
}
