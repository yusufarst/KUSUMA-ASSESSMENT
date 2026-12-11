import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL6_BASELINE_COUNT,
  SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl4BaselinePinned,
  assertSl6BaselinePinned,
  assertSl6FinalBaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import {
  DENIED_RPCS,
  RPC_REGISTRY,
  buildRpcParamValues,
  buildRpcSql,
  sanitizeRpcAuditSummary,
} from '../src/gateway/rpcRegistry.js';

/**
 * SL6 final enhancement — database-free contract checks for append-only migration step 31 (0011) and its gateway
 * registry entries. The PostgreSQL behaviour (single-use QR/token, binding, concurrency, publication gate, period
 * duplication, revision history) is exercised in sl6-final-enhancement-postgres-integration.test.ts.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const MIG11 = '0011_sl6_unlock_qr_revision_history_publication_and_period.sql';
const sql11 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG11), 'utf8');
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

/** Returns the body of `CREATE OR REPLACE FUNCTION public.<name>(` up to its closing `$$;`. */
function fnBody(name: string): string {
  const start = sql11.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const open = sql11.indexOf('AS $$', start);
  const close = sql11.indexOf('$$;', open + 5);
  return sql11.slice(open, close);
}

const SL6_PUBLIC_RPCS = [
  'rpc_sl6_issue_exam_unlock',
  'rpc_sl6_cancel_exam_unlock',
  'rpc_sl6_exam_unlock_status',
  'rpc_sl6_redeem_exam_unlock_qr',
  'rpc_sl6_attempt_recovery_context',
  'rpc_sl6_package_publication_check',
  'rpc_sl6_admin_duplicate_exam_period',
  'rpc_sl6_admin_preview_exam_period_duplicate',
  'rpc_sl6_lcr_list_revisions',
] as const;

describe('SL6 final — migration step 31 is append-only and the accepted 30-step prefix is pinned', () => {
  it('pins the host-accepted 30-step ledger digests externally and appends 0011 as step 31', () => {
    expect(HISTORICAL_SL6_BASELINE_COUNT).toBe(30);
    expect(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL).toBe('615b41c47f93961f3456c9e044961eeea48c0b9dd229e75aad1a20d42fcfa729');
    expect(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL).toBe('b2b8c7695996c3c631dde86676879dbb468e1c235938d3ce0744405292f54f7a');
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'SQL_STRING_AGG')).toBe(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 30, 'PSQL_TERMINAL_NEWLINE')).toBe(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl6BaselinePinned(APPROVED_MIGRATION_MANIFEST);

    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(31);
    const step31 = APPROVED_MIGRATION_MANIFEST[30]!;
    expect(step31).toMatchObject({
      seqNo: 31,
      migrationName: MIG11,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    const buf = fs.readFileSync(path.join(repoRoot, step31.relativePath));
    expect(buf.length).toBe(step31.byteSize);
    expect(sha(buf)).toBe(step31.sha256);
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
  });

  it('fails closed when any of the first 30 steps is altered (step 30 bytes or metadata)', () => {
    const tamperedSha = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === 29 ? { ...m, sha256: 'f'.repeat(64) } : m));
    expect(() => assertSl6BaselinePinned(tamperedSha)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    const tamperedSize = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === 29 ? { ...m, byteSize: m.byteSize + 1 } : m));
    expect(() => assertSl6BaselinePinned(tamperedSize)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    expect(() => assertSl6BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 29))).toThrow(
      expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' })
    );
    // Appending later steps never disturbs the pinned prefix.
    const appended = [...APPROVED_MIGRATION_MANIFEST, { ...APPROVED_MIGRATION_MANIFEST[30]!, seqNo: 99, migrationName: 'x.sql' }];
    expect(() => assertSl6BaselinePinned(appended)).not.toThrow();
  });
});

describe('SL6 final — 0011 is runner-safe, least-privilege and non-destructive', () => {
  it('follows the transactional-runner conventions', () => {
    expect(sql11.includes('\r')).toBe(false);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql11)).toBe(false);
    expect(/FORCE ROW LEVEL SECURITY/i.test(sql11)).toBe(false);
    expect(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(sql11)).toBe(false);
    expect((sql11.match(/\$\$/g) ?? []).length % 2).toBe(0);
    // Never deletes or rewrites official/historical rows and never drops data objects.
    expect(/\bDELETE\s+FROM\b/i.test(sql11)).toBe(false);
    expect(/\bTRUNCATE\b/i.test(sql11)).toBe(false);
    expect(/\bDROP\s+(TABLE|COLUMN|SCHEMA|INDEX|FUNCTION)\b/i.test(sql11)).toBe(false);
    expect(/\bALTER\s+TABLE\s+[^;]*\bDROP\b/i.test(sql11)).toBe(false);
    // The only UPDATE targets are violation_states (unlock credentials) — never answers, results or questions.
    const updates = [...sql11.matchAll(/\bUPDATE\s+public\.([a-z_]+)/gi)].map((m) => m[1]);
    expect(new Set(updates)).toEqual(new Set(['violation_states']));
    // Only the three expected INSERT targets (audit row, new DRAFT period, new DRAFT sessions).
    const inserts = [...sql11.matchAll(/\bINSERT\s+INTO\s+public\.([a-z_]+)/gi)].map((m) => m[1]);
    expect(new Set(inserts)).toEqual(new Set(['activity_logs', 'exam_periods', 'exam_sessions']));
  });

  it('every new public RPC is SECURITY DEFINER, search_path-pinned, revoked from PUBLIC/anon/runtime and granted to authenticated', () => {
    const rpcs = [...new Set([...sql11.matchAll(/CREATE OR REPLACE FUNCTION public\.(rpc_[a-z0-9_]+)\(/g)].map((m) => m[1]!))];
    expect(rpcs.sort()).toEqual(
      [...SL6_PUBLIC_RPCS, 'rpc_issue_proctor_token', 'rpc_redeem_proctor_token'].sort()
    );
    for (const name of rpcs) {
      const head = sql11.slice(sql11.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`));
      const header = head.slice(0, head.indexOf('AS $$'));
      expect(header, name).toMatch(/SECURITY DEFINER/);
      expect(header, name).toMatch(/SET search_path = pg_catalog, public, pg_temp/);
      expect(sql11).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`));
      expect(sql11).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\)\\s+TO authenticated;`));
    }
  });

  it('internal helpers and the renamed SL4 cores are executable by nobody but their owner', () => {
    const helpers = [...new Set([...sql11.matchAll(/CREATE OR REPLACE FUNCTION public\.(_sl6_[a-z0-9_]+)\(/g)].map((m) => m[1]!))];
    expect(helpers.sort()).toEqual([
      '_sl6_package_publication_issues',
      '_sl6_trg_package_publication_gate',
      '_sl6_unlock_binding_violation',
      '_sl6_unlock_incident_key',
      '_sl6_unlock_invalidate',
      '_sl6_unlock_issuer_authorized',
      '_sl6_unlock_settle_cleared',
    ]);
    for (const name of [...helpers, '_sl4_issue_proctor_token_core', '_sl4_redeem_proctor_token_core']) {
      expect(sql11).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;`)
      );
      expect(sql11).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\(`));
    }
    // The accepted SL4 bodies are renamed (never edited) and only when the core does not exist yet (idempotent).
    expect(sql11).toMatch(/to_regprocedure\('public\._sl4_issue_proctor_token_core\(uuid, text, integer\)'\) IS NULL/);
    expect(sql11).toMatch(/ALTER FUNCTION public\.rpc_issue_proctor_token\(UUID, TEXT, INT\) RENAME TO _sl4_issue_proctor_token_core;/);
    expect(sql11).toMatch(/ALTER FUNCTION public\.rpc_redeem_proctor_token\(UUID, TEXT, TEXT\) RENAME TO _sl4_redeem_proctor_token_core;/);
  });

  it('both redeem paths verify environment and attempt ownership before any lock or write; issuance checks authority first', () => {
    for (const name of ['rpc_redeem_proctor_token', 'rpc_sl6_redeem_exam_unlock_qr']) {
      const body = fnBody(name);
      const own = body.search(/ea\.id_siswa = public\.current_student_id\(\)/);
      const env = body.indexOf('assert_official_jwt_env()');
      const firstLock = body.search(/FOR UPDATE/);
      const firstWrite = body.search(/_sl6_unlock_invalidate|_sl6_unlock_settle_cleared|UPDATE public\./);
      expect(env, name).toBeGreaterThan(0);
      expect(own, name).toBeGreaterThan(env);
      expect(firstLock, name).toBeGreaterThan(own);
      expect(firstWrite, name).toBeGreaterThan(own);
    }
    const issue = fnBody('rpc_sl6_issue_exam_unlock');
    expect(issue.search(/is_proctor_for_attempt\(p_attempt_id\)/)).toBeLessThan(issue.search(/FOR UPDATE/));
    // A dead authorization is never reported as ISSUED.
    expect(fnBody('_sl6_unlock_settle_cleared')).toMatch(/WHEN unlock_last_state = 'ISSUED' THEN 'INVALIDATED'/);
  });

  it('locks exam_attempts before violation_states in every unlock path (same order as the accepted core)', () => {
    for (const name of ['rpc_redeem_proctor_token', 'rpc_sl6_issue_exam_unlock', 'rpc_sl6_cancel_exam_unlock', 'rpc_sl6_redeem_exam_unlock_qr']) {
      const body = fnBody(name);
      const ea = body.search(/FROM public\.exam_attempts WHERE id = p_attempt_id FOR UPDATE/);
      const vs = body.search(/FROM public\.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE/);
      expect(ea, name).toBeGreaterThan(0);
      expect(vs, name).toBeGreaterThan(ea);
    }
  });

  it('QR credential: strict PII-free format, hashed at rest, bounded TTL, shared attempt budget', () => {
    const issue = fnBody('rpc_sl6_issue_exam_unlock');
    expect(issue).toMatch(/LEAST\(300, GREATEST\(30, COALESCE\(p_ttl_seconds, 90\)\)\)/);
    expect(issue).toMatch(/active_qr_hash\s+= encode\(pg_catalog\.sha256\(convert_to\(v_secret, 'UTF8'\)\), 'hex'\)/);
    expect(issue).toMatch(/'qr_payload', 'MGU1\.' \|\| \(v_core ->> 'token_code'\) \|\| '\.' \|\| v_secret/);
    // The raw secret never reaches the audit row.
    const audit = issue.slice(issue.indexOf('INSERT INTO public.activity_logs'), issue.indexOf('RETURN (v_core'));
    expect(audit).not.toMatch(/v_secret|token_code/);
    const redeem = fnBody('rpc_sl6_redeem_exam_unlock_qr');
    expect(redeem).toContain(`'^MGU1\\.([0-9]{6})\\.([0-9A-F]{32})$'`);
    expect(redeem).toMatch(/'QR_FORMAT_INVALID'/);
    expect(redeem).toMatch(/'QR_NOT_ISSUED'/);
    expect(redeem).toMatch(/_sl4_redeem_proctor_token_core\(p_attempt_id, 'QR-MISMATCH'/);
    expect(redeem).toMatch(/_sl6_unlock_binding_violation\(p_attempt_id\)/);
    expect(redeem).toMatch(/unlock_last_state = 'CONSUMED_QR'/);
    const manual = fnBody('rpc_redeem_proctor_token');
    expect(manual).toMatch(/_sl6_unlock_binding_violation\(p_attempt_id\)/);
    expect(manual).toMatch(/active_qr_hash\s+= NULL/);
    // Columns readable only through SECURITY DEFINER functions (never via the generic table gateway).
    expect(sql11).not.toMatch(/GRANT\s+SELECT[^;]*violation_states/i);
  });

  it('issuer authority and incident binding are re-evaluated from durable records at redemption', () => {
    const auth = sql11.slice(sql11.indexOf('FUNCTION public._sl6_unlock_issuer_authorized('));
    expect(auth).toMatch(/ur\.role = 'ADMIN' AND ur\.active = TRUE/);
    expect(auth).toMatch(/are_rooms_in_same_physical_room\(psa\.ruang_id, ea\.ruang_id\)/);
    expect(auth).toMatch(/pr\.status = 'AKTIF'/);
    const binding = fnBody('_sl6_unlock_binding_violation');
    expect(binding).toMatch(/'UNLOCK_INCIDENT_CHANGED'/);
    expect(binding).toMatch(/'UNLOCK_ISSUER_NOT_AUTHORIZED'/);
  });

  it('period duplication defaults to a preview, creates DRAFT only and never copies people or history', () => {
    const dup = sql11.slice(sql11.indexOf('CREATE OR REPLACE FUNCTION public.rpc_sl6_admin_duplicate_exam_period('));
    expect(dup).toMatch(/p_dry_run BOOLEAN DEFAULT TRUE/);
    const body = fnBody('rpc_sl6_admin_duplicate_exam_period');
    expect(body).toMatch(/v_role IS DISTINCT FROM 'ADMIN'/);
    expect(body).toMatch(/FALSE, 'DRAFT',/); // is_current FALSE, status DRAFT
    expect(body).toMatch(/'DRAFT',\s+v_new_id,/); // copied sessions are DRAFT
    expect(body).toMatch(/upper\(substr\(replace\(gen_random_uuid\(\)::text, '-', ''\), 1, 6\)\)/); // fresh tokens
    expect(body).not.toMatch(/s\.token\b/); // never copies the old entrance token
    expect(body).toMatch(/upper\(substr\(md5\(v_new_id\), 1, 4\)\)/); // collision-resistant session suffix
    expect(body).not.toMatch(/INSERT INTO public\.(exam_participants|proctor_session_assignments|exam_attempts|exam_answers|exam_results|question_packages|violation_)/);
    expect(body).toMatch(/'activated', FALSE/);
  });

  it('publication gate uses the scoring normalizer and only fires on a transition to AKTIF', () => {
    const issues = fnBody('_sl6_package_publication_issues');
    expect(issues).toMatch(/public\.normalize_answer_key\(q\.jenis_soal, q\.kunci_jawaban\)/);
    for (const code of ['STEM_EMPTY', 'TYPE_INVALID', 'POINTS_INVALID', 'OPTIONS_INCOMPLETE', 'KEY_INVALID', 'KEY_OPTION_EMPTY', 'STATEMENT_KEY_MISMATCH', 'NO_ACTIVE_QUESTIONS']) {
      expect(issues).toContain(`'${code}'`);
    }
    expect(issues).toMatch(/LIMIT 1000/);
    expect(issues).toMatch(/LIMIT 100\)/);
    const trg = fnBody('_sl6_trg_package_publication_gate');
    expect(trg).toMatch(/NEW\.status = 'AKTIF' AND OLD\.status IS DISTINCT FROM 'AKTIF'/);
    expect(trg).toMatch(/ERRCODE = '23514'/);
    expect(sql11).toMatch(/BEFORE UPDATE OF status ON public\.question_packages/);
  });

  it('revision history is bounded, keyset-paginated and never returns keys, snapshots or reasons', () => {
    const body = fnBody('rpc_sl6_lcr_list_revisions');
    expect(body).toMatch(/LEAST\(50, GREATEST\(1, COALESCE\(p_limit, 20\)\)\)/);
    expect(body).toMatch(/LIMIT v_limit \+ 1/);
    // Keyset cursor (created_at, id): rows sharing a timestamp are never skipped between pages.
    expect(body).toMatch(/qr\.created_at = p_before AND p_before_id IS NOT NULL AND qr\.id < p_before_id/);
    expect(body).toMatch(/ORDER BY qr\.created_at DESC, qr\.id DESC/);
    expect(body).toMatch(/'next_before_id'/);
    expect(body).not.toMatch(/previous_snapshot|new_snapshot|reason|kunci/);
    expect(body).toMatch(/is_proctor_for_attempt\(n\.attempt_id\)/);
    expect(body).toMatch(/can_manage_exam_content_for_package\(qr\.paket_id\)/);
  });
});

describe('SL6 final — gateway registry contracts for the step-31 RPCs', () => {
  it('registers every new RPC with least-privilege roles and never denies them', () => {
    const roles: Record<(typeof SL6_PUBLIC_RPCS)[number], string[]> = {
      rpc_sl6_issue_exam_unlock: ['ADMIN', 'PENGAWAS'],
      rpc_sl6_cancel_exam_unlock: ['ADMIN', 'PENGAWAS'],
      rpc_sl6_exam_unlock_status: ['ADMIN', 'PENGAWAS'],
      rpc_sl6_redeem_exam_unlock_qr: ['SISWA'],
      rpc_sl6_attempt_recovery_context: ['ADMIN', 'PENGAWAS'],
      rpc_sl6_package_publication_check: ['ADMIN', 'GURU'],
      rpc_sl6_admin_duplicate_exam_period: ['ADMIN'],
      rpc_sl6_admin_preview_exam_period_duplicate: ['ADMIN'],
      rpc_sl6_lcr_list_revisions: ['ADMIN', 'PENGAWAS', 'GURU'],
    };
    for (const name of SL6_PUBLIC_RPCS) {
      const spec = RPC_REGISTRY[name];
      expect(spec, name).toBeDefined();
      expect([...spec!.allowedRoles].sort()).toEqual([...roles[name]].sort());
      expect(spec!.allowMustChangePassword).toBe(false);
      expect(DENIED_RPCS[name]).toBeUndefined();
    }
    expect(RPC_REGISTRY.rpc_sl6_issue_exam_unlock!.isMutation).toBe(true);
    expect(RPC_REGISTRY.rpc_sl6_cancel_exam_unlock!.isMutation).toBe(true);
    expect(RPC_REGISTRY.rpc_sl6_redeem_exam_unlock_qr!.isMutation).toBe(true);
    expect(RPC_REGISTRY.rpc_sl6_exam_unlock_status!.isMutation).toBe(false);
    expect(RPC_REGISTRY.rpc_sl6_lcr_list_revisions!.isMutation).toBe(false);
    // The preview is a separate read-only entry point: no ACX confirmation and no idempotency key are required.
    expect(RPC_REGISTRY.rpc_sl6_admin_preview_exam_period_duplicate!.isMutation).toBe(false);
    expect(RPC_REGISTRY.rpc_sl6_admin_preview_exam_period_duplicate!.paramsOrder.some((p) => p.name === 'p_dry_run')).toBe(false);
  });

  it('staff unlock issuance/cancellation and real period duplication require explicit ACX confirmation; preview does not', () => {
    const issue = RPC_REGISTRY.rpc_sl6_issue_exam_unlock!;
    expect(issue.resolveAcxPolicy({})).toMatchObject({ actionName: 'ISSUE_EXAM_UNLOCK_AUTHORIZATION', requiresConfirmationForStaff: true });
    expect(RPC_REGISTRY.rpc_sl6_cancel_exam_unlock!.resolveAcxPolicy({})).toMatchObject({ requiresConfirmationForStaff: true });
    const dup = RPC_REGISTRY.rpc_sl6_admin_duplicate_exam_period!;
    expect(dup.resolveAcxPolicy({ p_dry_run: false })).toMatchObject({ actionName: 'DUPLICATE_EXAM_PERIOD', requiresConfirmationForStaff: true });
    expect(dup.resolveAcxPolicy({ p_dry_run: true })).toMatchObject({ requiresConfirmationForStaff: false });
    expect(dup.resolveAcxPolicy({})).toMatchObject({ requiresConfirmationForStaff: false });
  });

  it('validates inputs strictly (purpose, TTL bounds, QR length, ISO dates, unknown keys)', () => {
    const issue = RPC_REGISTRY.rpc_sl6_issue_exam_unlock!.paramsSchema;
    const id = '11111111-1111-4111-8111-111111111111';
    expect(issue.safeParse({ p_attempt_id: id, p_purpose: 'reentry' }).success).toBe(true);
    expect(issue.safeParse({ p_attempt_id: id, p_purpose: 'MASTER' }).success).toBe(false);
    expect(issue.safeParse({ p_attempt_id: id, p_purpose: 'VIOLATION', p_ttl_seconds: 29 }).success).toBe(false);
    expect(issue.safeParse({ p_attempt_id: id, p_purpose: 'VIOLATION', p_ttl_seconds: 301 }).success).toBe(false);
    expect(issue.safeParse({ p_attempt_id: id, p_purpose: 'VIOLATION', extra: 1 }).success).toBe(false);
    const qr = RPC_REGISTRY.rpc_sl6_redeem_exam_unlock_qr!.paramsSchema;
    expect(qr.safeParse({ p_attempt_id: id, p_qr_payload: `MGU1.123456.${'A'.repeat(32)}` }).success).toBe(true);
    expect(qr.safeParse({ p_attempt_id: id, p_qr_payload: 'X'.repeat(65) }).success).toBe(false);
    const dup = RPC_REGISTRY.rpc_sl6_admin_duplicate_exam_period!.paramsSchema;
    const base = { p_source_period_id: 'P1', p_new_period_id: 'P2', p_nama_periode: 'n', p_academic_year: '2026/2027', p_semester: 'GENAP', p_exam_type: 'ASAT' };
    expect(dup.safeParse({ ...base, p_start_date: '2027-03-01' }).success).toBe(true);
    expect(dup.safeParse({ ...base, p_start_date: '01-03-2027' }).success).toBe(false);
    expect(dup.safeParse({ ...base, p_semester: 'SEMESTER3' }).success).toBe(false);
    const list = RPC_REGISTRY.rpc_sl6_lcr_list_revisions!.paramsSchema;
    expect(list.safeParse({ p_limit: 51 }).success).toBe(false);
    expect(list.safeParse({ p_before: 'yesterday' }).success).toBe(false);
    expect(list.safeParse({ p_before: '2026-11-30T10:00:00.000Z', p_limit: 20 }).success).toBe(true);
  });

  it('binds DATE parameters with an explicit ::date cast and fills documented defaults', () => {
    const dup = RPC_REGISTRY.rpc_sl6_admin_duplicate_exam_period!;
    expect(buildRpcSql(dup)).toBe(
      'SELECT public.rpc_sl6_admin_duplicate_exam_period($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::date, $8::date, $9::int, $10::boolean, $11::boolean) AS result;'
    );
    const parsed = dup.paramsSchema.parse({ p_source_period_id: 'P1', p_new_period_id: 'P2', p_nama_periode: 'n', p_academic_year: 'y', p_semester: 'GANJIL', p_exam_type: 't' });
    // Omitted p_dry_run binds the documented default TRUE (preview), never an accidental real write.
    expect(buildRpcParamValues(dup, parsed).slice(6)).toEqual([null, null, 0, true, true]);
  });

  it('the shipped SL6 contract file agrees with the live registry and the migration manifest', () => {
    const contract = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl6-final-enhancement-contract.json'), 'utf8')) as {
      migration: { seqNo: number; migrationName: string; acceptedPrefixDigestSql: string; acceptedPrefixDigestPsql: string };
      unlockAuthorization: { qrPayloadPattern: string; ttlSecondsMin: number; ttlSecondsMax: number; masterUnlockCode: boolean };
      rpcs: Array<{ name: string; roles: string[]; mutation: boolean; acxAction?: string }>;
    };
    expect(contract.migration).toMatchObject({ seqNo: 31, migrationName: MIG11 });
    expect(contract.migration.acceptedPrefixDigestSql).toBe(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(contract.migration.acceptedPrefixDigestPsql).toBe(SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    expect(sql11).toContain(`'${contract.unlockAuthorization.qrPayloadPattern}'`);
    expect(contract.unlockAuthorization).toMatchObject({ ttlSecondsMin: 30, ttlSecondsMax: 300, masterUnlockCode: false });
    expect(contract.rpcs.map((r) => r.name).sort()).toEqual([...SL6_PUBLIC_RPCS].sort());
    for (const r of contract.rpcs) {
      const spec = RPC_REGISTRY[r.name]!;
      expect([...spec.allowedRoles].sort(), r.name).toEqual([...r.roles].sort());
      expect(spec.isMutation, r.name).toBe(r.mutation);
      if (r.acxAction) expect(spec.resolveAcxPolicy({ p_dry_run: false }).actionName, r.name).toBe(r.acxAction);
    }
  });

  it('never writes the manual token or the QR payload into audit summaries', () => {
    const issue = RPC_REGISTRY.rpc_sl6_issue_exam_unlock!;
    const raw = {
      attempt_id: 'a',
      purpose: 'REENTRY',
      token_code: '123456',
      qr_payload: `MGU1.123456.${'B'.repeat(32)}`,
      expires_at: 'x',
      ttl_seconds: 90,
      replaced_previous: false,
    };
    const summary = sanitizeRpcAuditSummary(issue, { p_attempt_id: 'a', p_purpose: 'REENTRY' }, raw);
    expect(JSON.stringify(summary)).not.toMatch(/123456|MGU1|BBBB/);
    const redeem = RPC_REGISTRY.rpc_sl6_redeem_exam_unlock_qr!;
    const s2 = sanitizeRpcAuditSummary(redeem, { p_qr_payload: `MGU1.123456.${'C'.repeat(32)}` }, { redeemed: true, continuity_nonce: 'n' });
    expect(JSON.stringify(s2)).not.toMatch(/MGU1|CCCC/);
    // Generic fallback also strips the sensitive keys at any depth.
    const fallback = sanitizeRpcAuditSummary(
      { ...RPC_REGISTRY.rpc_sl6_exam_unlock_status!, sanitizeForAudit: undefined } as never,
      {},
      { nested: { qr_payload: 'MGU1.x', active_qr_hash: 'h', token_code: '1' } }
    );
    expect(JSON.stringify(fallback)).not.toMatch(/MGU1|"h"|token_code/);
  });
});

describe('SL6 F39 — migration step 32 adds explicit role guards to the two delegating SECURITY DEFINER wrappers', () => {
  const MIG12 = '0012_sl6_f39_explicit_rpc_role_guards.sql';
  const sql12 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations', MIG12), 'utf8');
  const body12 = (name: string): string => {
    const start = sql12.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    expect(start, name).toBeGreaterThanOrEqual(0);
    const open = sql12.indexOf('AS $$', start);
    return sql12.slice(open, sql12.indexOf('$$;', open + 5));
  };
  // Same predicate as the host SL2-R05 audit (db-security-and-context.test.ts), applied to the new bodies.
  const SL2_R05_GUARD = /(current_app_role|current_student_id|can_subscribe_realtime_channel|is_admin|is_student|is_teacher|is_proctor|auth\.uid|rpc_verify_admin_caller|rpc_get_my_auth_context|rpc_get_server_time)/i;

  it('both wrappers verify environment + identity + role BEFORE delegation or any write; signatures and privileges unchanged', () => {
    expect(sql12.includes('\r')).toBe(false);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql12)).toBe(false);
    expect(/\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\s+(TABLE|COLUMN|SCHEMA|FUNCTION|INDEX)\b/i.test(sql12)).toBe(false);
    const issue = body12('rpc_issue_proctor_token');
    const preview = body12('rpc_sl6_admin_preview_exam_period_duplicate');
    for (const [name, body, delegate] of [
      ['rpc_issue_proctor_token', issue, '_sl4_issue_proctor_token_core('],
      ['rpc_sl6_admin_preview_exam_period_duplicate', preview, 'rpc_sl6_admin_duplicate_exam_period('],
    ] as const) {
      expect(SL2_R05_GUARD.test(body), `${name} satisfies the unchanged SL2-R05 predicate`).toBe(true);
      const env = body.indexOf('assert_official_jwt_env()');
      const raise = body.indexOf("ERRCODE = '42501'");
      const call = body.indexOf(delegate);
      expect(env, name).toBeGreaterThan(0);
      expect(raise, name).toBeGreaterThan(env);
      expect(call, `${name}: guard precedes delegation`).toBeGreaterThan(raise);
      const head = sql12.slice(sql12.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`));
      expect(head.slice(0, head.indexOf('AS $$'))).toMatch(/LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog, public, pg_temp/);
      expect(sql12).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`));
      expect(sql12).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\)\\s+TO authenticated;`));
    }
    // Issuance keeps the accepted SL4 rule: Admin, or proctor authority for this exact attempt; the write follows the core.
    expect(issue).toMatch(/NOT \(v_role = 'ADMIN' OR public\.is_proctor_for_attempt\(p_attempt_id\)\)/);
    expect(issue.indexOf('UPDATE public.violation_states')).toBeGreaterThan(issue.indexOf('_sl4_issue_proctor_token_core('));
    // Preview: Admin only and always a dry run (the 11th argument is TRUE); same parameters and defaults as step 31.
    expect(preview).toMatch(/v_role IS DISTINCT FROM 'ADMIN'/);
    expect(preview).toMatch(/p_start_date, p_end_date, p_day_offset, p_copy_sessions, TRUE\s*\)/);
    const sql11Head = sql11.slice(sql11.indexOf('CREATE OR REPLACE FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate('));
    const sig = (h: string) => h.slice(0, h.indexOf(')\nRETURNS')).replace(/\s+/g, ' ');
    expect(sig(sql12.slice(sql12.indexOf('CREATE OR REPLACE FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(')))).toBe(sig(sql11Head));
    expect(RPC_REGISTRY.rpc_sl6_admin_preview_exam_period_duplicate!.isMutation).toBe(false);
  });

  it('steps 1..31 are pinned to the host-applied ledger and step 32 is appended with matching bytes', () => {
    assertSl6FinalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'SQL_STRING_AGG')).toBe('5eceab876a97d434b96d76f26f0a273ba2e2dc93f38ee613d5b8f5e387cb23d9');
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 31, 'PSQL_TERMINAL_NEWLINE')).toBe('27bf100c5a869b52f780937c9fefc56f0d521237d4cd0fa79e68a73ba56acf98');
    expect(APPROVED_MIGRATION_MANIFEST[30]).toMatchObject({ seqNo: 31, byteSize: 46682, sha256: '87d6cf7ec2cbb05a42d335d25451c5107c23706457a5e77b7841b9738ebacdde' });
    const step32 = APPROVED_MIGRATION_MANIFEST[31]!;
    expect(step32).toMatchObject({ seqNo: 32, migrationName: MIG12, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator' });
    const buf = fs.readFileSync(path.join(repoRoot, step32.relativePath));
    expect(buf.length).toBe(step32.byteSize);
    expect(sha(buf)).toBe(step32.sha256);
    const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === 30 ? { ...m, sha256: '0'.repeat(64) } : m));
    expect(() => assertSl6FinalBaselinePinned(tampered)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
  });
});
