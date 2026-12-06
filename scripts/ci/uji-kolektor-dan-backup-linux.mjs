import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

export async function runLinuxCollectorAndBackupAcceptance({
  root,
  pgBinDir,
  port,
  dbName,
  password,
  controller,
  connect,
  disconnect,
  preservedAttemptId,
  preservedRevision,
  milestones,
}) {
  const collectorRel = 'scripts/ops/school-local/sl9/prod/sl9-health-snapshot-collector.sh';
  const collectorAbs = path.join(root, collectorRel);
  const collectorPresent = fs.existsSync(collectorAbs);

  if (collectorPresent) {
    await exec('bash', ['-n', collectorAbs], { cwd: root, timeout: 10_000 });
  }

  if (process.platform !== 'linux') {
    milestones.push({
      test: 'kolektor kesehatan Linux dan pemulihan cadangan PG16',
      syntaxValid: collectorPresent,
      runtimeExecuted: false,
      reason: 'NON_LINUX_HOST',
    });
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusuma-collector-ci-'));
  const restoreDb = 'mas_v4_sl2_test_ci_restore';
  try {
    let collectorEvidence = { collectorKeptPrivateFromPublicMirror: !collectorPresent };
    if (collectorPresent) {
      const backupDir = path.join(tmpRoot, 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, 'synthetic-backup.sql'), '-- synthetic dump\n', 'utf8');

      const certDir = path.join(tmpRoot, 'certs');
      fs.mkdirSync(certDir, { recursive: true });
      const makeCert = async (filename, daysArg) => {
        const key = path.join(certDir, `${filename}.key`);
        const crt = path.join(certDir, `${filename}.pem`);
        await exec(
          'openssl',
          ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', String(daysArg), '-subj', '/CN=kusuma.synthetic.local'],
          { timeout: 15_000 }
        );
        return crt;
      };
      const certOk = await makeCert('ok', 30);
      const certSoon = await makeCert('soon', 5);
      const certMissing = path.join(certDir, 'absent.pem');

      const runCollector = async (outFile, certFile, bDir) => {
        const t0 = performance.now();
        await exec('bash', [collectorAbs, outFile], {
          cwd: root,
          env: { ...process.env, MAS_BACKUP_DIR: bDir, MAS_TLS_CERT_FILE: certFile },
          timeout: 15_000,
        });
        const elapsedMs = Number((performance.now() - t0).toFixed(2));
        const raw = fs.readFileSync(outFile);
        assert.ok(raw.length <= 16_384, 'Collector JSON exceeds 16 KiB bound');
        assert.equal(fs.readdirSync(path.dirname(outFile)).filter(n => n.includes('.tmp.')).length, 0);
        return { elapsedMs, bytes: raw.length, data: JSON.parse(raw.toString('utf8')) };
      };

      const outOk = await runCollector(path.join(tmpRoot, 'out-ok.json'), certOk, backupDir);
      assert.equal(outOk.data.backup.status, 'UNVERIFIED');
      assert.equal(outOk.data.tls.status, 'OK');
      const outSoon = await runCollector(path.join(tmpRoot, 'out-soon.json'), certSoon, backupDir);
      assert.equal(outSoon.data.tls.status, 'EXPIRING_SOON');
      const outMissing = await runCollector(path.join(tmpRoot, 'out-missing.json'), certMissing, path.join(tmpRoot, 'no-backup'));
      assert.equal(outMissing.data.tls.status, 'UNAVAILABLE');
      assert.equal(outMissing.data.backup.status, 'UNAVAILABLE');
      collectorEvidence = {
        collectorSyntaxValid: true,
        collectorRuntimeExecuted: true,
        collectorRuntimeMs: outOk.elapsedMs,
        collectorOutputBytes: outOk.bytes,
      };
    }

    // Real pg_dump + SHA-256 + psql restore into temporary isolated DB on PostgreSQL 16.16
    const pgDump = path.join(pgBinDir, 'pg_dump');
    const psqlBin = path.join(pgBinDir, 'psql');
    const dumpPath = path.join(tmpRoot, 'upgrade-dump.sql');
    const pgEnv = { ...process.env, PGPASSWORD: password };
    await exec(pgDump, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-F', 'p', '-f', dumpPath, dbName], {
      env: pgEnv,
      timeout: 30_000,
    });
    const dumpBuf = fs.readFileSync(dumpPath);
    const dumpSha = sha(dumpBuf);
    assert.ok(dumpBuf.length > 1024);

    await controller.query(`CREATE DATABASE ${restoreDb}`);
    await exec(psqlBin, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-d', restoreDb, '-f', dumpPath], {
      env: pgEnv,
      timeout: 30_000,
    });
    const restoredClient = await connect(restoreDb);
    try {
      const restoredRow = (
        await restoredClient.query('SELECT revision FROM public.exam_answers WHERE attempt_id = $1', [preservedAttemptId])
      ).rows[0];
      assert.equal(restoredRow?.revision, preservedRevision);
    } finally {
      await disconnect(restoredClient);
      await controller.query(`DROP DATABASE IF EXISTS ${restoreDb}`);
    }

    milestones.push({
      test: 'uji pemulihan cadangan pg_dump/psql terisolasi pada PostgreSQL 16.16',
      ...collectorEvidence,
      dumpBytes: dumpBuf.length,
      dumpSha256: dumpSha,
      restoreVerified: true,
    });
  } finally {
    await controller.query(`DROP DATABASE IF EXISTS ${restoreDb}`).catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
