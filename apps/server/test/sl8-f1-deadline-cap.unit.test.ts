import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL6_F39_BASELINE_COUNT,
  SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl6F39BaselinePinned,
  assertSl6FinalBaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';

/**
 * SL8 F1 (owner Option B, 2026-12-01) — database-free contract checks for append-only migration step 33 (0013):
 *   deadline_at = LEAST(started_at + authorized_duration, official_session_end)
 * The PostgreSQL behaviour (early check-in, on-time, late entry, session-end boundary, reconnect, save/submit at the deadline,
 * idempotency, historical attempts untouched) is exercised in sl8-f1-deadline-cap-postgres-integration.test.ts on the host.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const MIG13 = '0013_sl8_f1_cap_official_deadline_at_session_end.sql';
const sql13 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG13), 'utf8');
const sql21 = fs.readFileSync(path.join(repoRoot, 'migrations/20261127010000_gate-a0-p0-optimizations.sql'), 'utf8');

const OLD_EXPR = 'v_now + make_interval(mins => v_sesi.durasi_menit)';
const NEW_EXPR = 'LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)';
function functionRegion(sql: string): string {
  const a = sql.indexOf('CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(');
  const b = sql.indexOf('\nREVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;');
  expect(a).toBeGreaterThanOrEqual(0);
  expect(b).toBeGreaterThan(a);
  return sql.slice(a, b);
}

/** Reference model of the approved contract (WIB wall-clock minutes; the database performs the same arithmetic on timestamptz). */
function modelDeadline(startMin: number, durationMin: number, officialEndMin: number): number {
  return Math.min(startMin + durationMin, officialEndMin);
}
const hm = (h: number, m: number) => h * 60 + m;

describe('SL8 F1 — approved exam timing contract (Option B) as a reference model', () => {
  it('official 07:30-09:00, duration 90: every start inside the window ends exactly at 09:00', () => {
    const end = hm(9, 0);
    for (const start of [hm(7, 30), hm(7, 40), hm(8, 0), hm(8, 45)]) expect(modelDeadline(start, 90, end)).toBe(end);
  });
  it('the authorized duration is preserved when it is shorter than the remaining window', () => {
    expect(modelDeadline(hm(7, 40), 30, hm(9, 0))).toBe(hm(8, 10));
    expect(modelDeadline(hm(8, 45), 10, hm(9, 0))).toBe(hm(8, 55));
  });
  it('the deadline never exceeds the official end nor the authorized duration, for every start minute in the window', () => {
    const start0 = hm(7, 30);
    const end = hm(9, 0);
    for (let s = start0; s < end; s += 1) {
      const d = modelDeadline(s, 90, end);
      expect(d).toBeLessThanOrEqual(end);
      expect(d - s).toBeLessThanOrEqual(90);
      expect(d).toBeGreaterThan(s);
    }
  });
});

describe('SL8 F1 — migration step 33 (0013) is a minimal, append-only correction of rpc_start_official_exam', () => {
  it('is forward-only and non-destructive: no transaction control, no DDL on tables, no data rewrite outside the function', () => {
    expect(sql13.includes('\r')).toBe(false);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql13)).toBe(false);
    expect(/\bDROP\s+(TABLE|COLUMN|SCHEMA|FUNCTION|INDEX)\b|\bTRUNCATE\b|\bALTER\s+TABLE\b|\bCREATE\s+TABLE\b|\bDELETE\s+FROM\b/i.test(sql13)).toBe(false);
    const outside = sql13.replace(functionRegion(sql13), '');
    // Outside the function only comments, the REVOKE and the GRANT remain; no statement touches rows.
    const statements = outside.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('--'));
    expect(statements).toEqual([
      'REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;',
      'GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) TO authenticated;',
    ]);
  });

  it('is byte-for-byte the effective step-21 definition except the three deadline expressions', () => {
    const effective = functionRegion(sql21);
    const corrected = functionRegion(sql13);
    expect(effective.split(OLD_EXPR).length - 1).toBe(3);
    expect(effective.split(OLD_EXPR).join(NEW_EXPR)).toBe(corrected);
    expect(corrected.split(NEW_EXPR).length - 1).toBe(3);
    // every deadline computation from the duration is now capped; no uncapped use remains
    expect(corrected.split(NEW_EXPR).join('').includes(OLD_EXPR)).toBe(false);
    // the cap uses the very value that already gates "no new attempt at/after the session end"
    expect(corrected).toMatch(/IF v_now >= v_official_end THEN/);
    expect(corrected.indexOf('v_official_end :=')).toBeLessThan(corrected.indexOf(NEW_EXPR));
    // unchanged properties: signature, SECURITY DEFINER, search_path, guard on the student identity, check-in/start refusal text
    expect(corrected).toMatch(/LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog, public, pg_temp/);
    expect(corrected).toMatch(/v_id_siswa IS NULL/);
    expect(corrected).toMatch(/IF v_now < v_official_start THEN/);
    expect(corrected).toMatch(/COALESCE\(deadline_at, LEAST\(/); // an existing deadline is never overwritten (reconnect / transfer / historical attempts)
    expect(sql13).toMatch(/REVOKE ALL ON FUNCTION public\.rpc_start_official_exam\(TEXT, TEXT, TEXT, TEXT\) FROM PUBLIC, anon;/);
  });

  it('does not touch any other deadline writer: no later step and no other function assigns deadline_at from the duration', () => {
    const defs = APPROVED_MIGRATION_MANIFEST.filter((m) => /rpc_start_official_exam\(/.test(fs.readFileSync(path.join(repoRoot, m.relativePath), 'utf8')) && /CREATE OR REPLACE FUNCTION public\.rpc_start_official_exam\(/.test(fs.readFileSync(path.join(repoRoot, m.relativePath), 'utf8')));
    const defsThroughL44 = defs.filter((d) => d.seqNo <= 44);
    expect(defsThroughL44.at(-1)?.migrationName).toBe(MIG13);
    expect(defsThroughL44.map((d) => d.seqNo).slice(-2)).toEqual([21, 33]);
    expect(defs.filter((d) => d.seqNo > 44).map((d) => d.seqNo)).toEqual([46]);
    const sql46 = fs.readFileSync(path.join(repoRoot, defs.at(-1)!.relativePath), 'utf8');
    const fnStart46 = sql46.indexOf('CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(');
    const fnEnd46 = sql46.indexOf('\nREVOKE ALL ON FUNCTION public.rpc_start_official_exam(', fnStart46);
    expect(fnStart46).toBeGreaterThanOrEqual(0);
    expect(fnEnd46).toBeGreaterThan(fnStart46);
    const fn46 = sql46.slice(fnStart46, fnEnd46);
    expect(fn46.split(NEW_EXPR).length - 1).toBe(3);
    expect(fn46.split(NEW_EXPR).join('').includes(OLD_EXPR)).toBe(false);
    expect(fn46).toMatch(/IF v_now >= v_official_end THEN/);
    expect(fn46).toMatch(/COALESCE\(deadline_at, LEAST\(/);
    for (const m of APPROVED_MIGRATION_MANIFEST.filter((x) => x.seqNo > 21 && x.seqNo !== 33 && x.seqNo !== 46)) {
      const text = fs.readFileSync(path.join(repoRoot, m.relativePath), 'utf8');
      expect(/deadline_at\s*(=|:=)\s*[^=]/.test(text) && /durasi_menit/.test(text), `${m.migrationName} must not compute an official deadline`).toBe(false);
    }
  });

  it('the manifest appends step 33 with matching bytes; steps 1..32 stay pinned to the host-accepted ledger', () => {
    expect(HISTORICAL_SL6_F39_BASELINE_COUNT).toBe(32);
    assertSl6FinalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl6F39BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 32, 'SQL_STRING_AGG')).toBe(SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 32, 'PSQL_TERMINAL_NEWLINE')).toBe(SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    expect(SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL).toBe('81b666ba69e4b4e8d1ebe0eae3ce9c4687b44c57f3166abffe739d5ed3da2229');
    const step33 = APPROVED_MIGRATION_MANIFEST[32]!;
    expect(step33).toMatchObject({ seqNo: 33, migrationName: MIG13, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator', approvalClassification: 'APPROVED_STANDALONE' });
    const buf = fs.readFileSync(path.join(repoRoot, step33.relativePath));
    expect(buf.length).toBe(step33.byteSize);
    expect(sha(buf)).toBe(step33.sha256);
    // append-only successors (step 34+, SL8 F2) are allowed; step 33 itself stays pinned by name, bytes and digest
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(33);
  });

  it('any edit of an already applied step (1..32) or a truncated ledger fails closed', () => {
    for (const idx of [0, 20, 30, 31]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === idx ? { ...m, sha256: '0'.repeat(64) } : m));
      expect(() => assertSl6F39BaselinePinned(tampered), `step ${idx + 1}`).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    }
    expect(() => assertSl6F39BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 31))).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
    const appended = [...APPROVED_MIGRATION_MANIFEST, { ...APPROVED_MIGRATION_MANIFEST[32]!, seqNo: 34, migrationName: '0014_future.sql' }];
    expect(() => assertSl6F39BaselinePinned(appended)).not.toThrow();
  });

  it('introduces no client-supplied time parameter and no arbitrary late-entry cutoff', () => {
    const fn = functionRegion(sql13);
    const signature = fn.slice(0, fn.indexOf(')\nRETURNS'));
    expect(signature).toMatch(/p_sesi_id TEXT,\s+p_paket_id TEXT,\s+p_session_token TEXT,\s+p_continuity_nonce TEXT DEFAULT NULL/);
    expect(/p_(now|time|timestamp|clock|client)/i.test(signature)).toBe(false);
    expect(/late[_ ]?entry|cutoff|grace_minutes|extra[_ ]?time|extend/i.test(fn)).toBe(false);
  });
});
