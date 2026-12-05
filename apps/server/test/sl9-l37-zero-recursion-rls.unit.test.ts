import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  extractSanitizedMigrationFailureDetails,
} from '../src/scripts/migrate.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L35_BASELINE_COUNT,
  HISTORICAL_SL9_L36_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L35BaselinePinned,
  assertSl9L36BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
const MIG17 = '0017_sl9_zero_recursion_rls_helpers_for_questions_and_exam_state.sql';
const sql17Path = path.join(serverRoot, 'db/standalone-migrations', MIG17);
const sql17Buf = fs.readFileSync(sql17Path);
const sql17 = sql17Buf.toString('utf8');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const HELPERS = [
  'current_teacher_allowed_package_ids',
  'current_student_active_question_package_ids',
  'current_proctor_official_session_room_keys',
  'current_proctor_practice_attempt_ids',
  'current_student_attempt_ids',
  'current_proctor_visible_attempt_ids',
] as const;

const POLICIES = [
  'questions_select_policy',
  'questions_teacher_select_policy',
  'question_packages_teacher_select_policy',
  'exam_attempts_select_policy',
  'violation_states_select_policy',
] as const;

const ROLE_GUARDS: Readonly<Record<(typeof HELPERS)[number], string>> = {
  current_teacher_allowed_package_ids: 'IF NOT public.is_teacher() THEN',
  current_student_active_question_package_ids: 'IF NOT public.is_student() THEN',
  current_proctor_official_session_room_keys: 'IF NOT public.is_proctor() THEN',
  current_proctor_practice_attempt_ids: 'IF NOT public.is_proctor() THEN',
  current_student_attempt_ids: 'IF NOT public.is_student() THEN',
  current_proctor_visible_attempt_ids: 'IF NOT public.is_proctor() THEN',
};

type SqlTok = { kind: 'word' | 'str' | 'sym'; value: string };

function tokenizeSql(src: string): SqlTok[] {
  const toks: SqlTok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '-' && src[i + 1] === '-') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth += 1; i += 2; }
        else if (src[i] === '*' && src[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === "'" && src[j + 1] === "'") { j += 2; continue; }
        if (src[j] === "'") { j += 1; break; }
        j += 1;
      }
      toks.push({ kind: 'str', value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += 1;
      toks.push({ kind: 'word', value: src.slice(i + 1, j).toLowerCase() });
      i = j + 1;
      continue;
    }
    if (c === ':' && src[i + 1] === ':') {
      toks.push({ kind: 'sym', value: '::' });
      i += 2;
      continue;
    }
    if (c === '<' && src[i + 1] === '>') {
      toks.push({ kind: 'sym', value: '<>' });
      i += 2;
      continue;
    }
    if (c === '|' && src[i + 1] === '|') {
      toks.push({ kind: 'sym', value: '||' });
      i += 2;
      continue;
    }
    if (/[a-zA-Z0-9_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_$]/.test(src[j]!)) j += 1;
      toks.push({ kind: 'word', value: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    toks.push({ kind: 'sym', value: c });
    i += 1;
  }
  return toks;
}

function readBalancedParen(toks: readonly SqlTok[], openIdx: number): { inner: SqlTok[]; closeIdx: number } {
  let depth = 0;
  for (let i = openIdx; i < toks.length; i += 1) {
    if (toks[i]!.value === '(') depth += 1;
    else if (toks[i]!.value === ')') {
      depth -= 1;
      if (depth === 0) return { inner: toks.slice(openIdx + 1, i), closeIdx: i };
    }
  }
  throw new Error(`Unbalanced parentheses at token ${openIdx}`);
}

function unwrapOuterParens(toks: readonly SqlTok[]): SqlTok[] {
  let cur = [...toks];
  while (cur.length >= 2 && cur[0]!.value === '(' && cur[cur.length - 1]!.value === ')') {
    const { closeIdx } = readBalancedParen(cur, 0);
    if (closeIdx === cur.length - 1) cur = cur.slice(1, -1);
    else break;
  }
  return cur;
}

function parseArrayTypeTokens(toks: readonly SqlTok[], startIdx: number): string | null {
  const base = toks[startIdx]?.value;
  if (!base) return null;
  if (toks[startIdx + 1]?.value === '[' && toks[startIdx + 2]?.value === ']') {
    return `${base}[]`;
  }
  return null;
}

function inferScalarExprType(lhsToks: readonly SqlTok[]): 'text' | 'uuid' | 'unknown' {
  if (lhsToks.some((t) => t.value === '||')) return 'text';
  const flat = lhsToks.map((t) => t.value).join('');
  if (flat.endsWith('.id') || flat.endsWith('.attempt_id')) return 'uuid';
  if (flat.endsWith('.paket_id') || flat.endsWith('.mapel') || flat.endsWith('.ruang_id') || flat.endsWith('.sesi_id')) {
    return 'text';
  }
  return 'unknown';
}

function validatePg16AnyArraySemantics(
  sqlText: string,
  declaredFns: ReadonlyMap<string, string>,
  knownVars: ReadonlyMap<string, string> = new Map()
): Array<{ issue: string; code: 'PG16_ANY_SUBLINK_ARRAY_TYPE_MISMATCH' | 'PG16_SCALAR_ARRAY_TYPE_MISMATCH' }> {
  const issues: Array<{ issue: string; code: 'PG16_ANY_SUBLINK_ARRAY_TYPE_MISMATCH' | 'PG16_SCALAR_ARRAY_TYPE_MISMATCH' }> = [];
  const toks = tokenizeSql(sqlText);
  const fnMap = new Map(declaredFns);
  for (let i = 0; i < toks.length - 4; i += 1) {
    if (toks[i]!.value === 'function') {
      let fnName = toks[i + 1]?.value ?? '';
      let pIdx = i + 2;
      if (toks[i + 2]?.value === '.' && toks[i + 3]) {
        fnName = `${fnName}.${toks[i + 3]!.value}`;
        pIdx = i + 4;
      }
      if (toks[pIdx]?.value === '(') {
        const { closeIdx } = readBalancedParen(toks, pIdx);
        if (toks[closeIdx + 1]?.value === 'returns' && toks[closeIdx + 2]) {
          const arrType = parseArrayTypeTokens(toks, closeIdx + 2);
          const retType = arrType ?? toks[closeIdx + 2]!.value;
          fnMap.set(fnName, retType);
          fnMap.set(fnName.replace(/^public\./, ''), retType);
        }
      }
    }
  }

  for (let i = 1; i < toks.length - 1; i += 1) {
    const word = toks[i]!.value;
    if ((word !== 'any' && word !== 'all') || toks[i + 1]!.value !== '(') continue;
    const prevOp = toks[i - 1]!.value;
    if (prevOp !== '=' && prevOp !== '<>') continue;

    let lhsStart = i - 2;
    let pDepth = 0;
    while (lhsStart >= 0) {
      const w = toks[lhsStart]!.value;
      if (w === ')') pDepth += 1;
      else if (w === '(') {
        if (pDepth === 0) break;
        pDepth -= 1;
      } else if (pDepth === 0 && (w === 'and' || w === 'or' || w === 'where' || w === 'on' || w === 'using' || w === ';')) {
        break;
      }
      lhsStart -= 1;
    }
    const lhsToks = toks.slice(lhsStart + 1, i - 1);
    const lhsScalarType = inferScalarExprType(lhsToks);

    const { inner } = readBalancedParen(toks, i + 1);
    const unwrapped = unwrapOuterParens(inner);
    const head = unwrapped[0]?.value;

    if (head === 'select' || head === 'with' || head === 'values' || head === 'table') {
      const fromIdx = unwrapped.findIndex((t) => t.value === 'from' || t.value === ';');
      const proj = fromIdx > 0 ? unwrapped.slice(1, fromIdx) : unwrapped.slice(1);
      let projArrayType: string | null = null;
      for (let k = 0; k < proj.length; k += 1) {
        const cur = proj[k]!.value;
        const qualified = proj[k + 1]?.value === '.' && proj[k + 2] ? `${cur}.${proj[k + 2]!.value}` : cur;
        const ret = fnMap.get(qualified) ?? fnMap.get(cur);
        if (ret && ret.endsWith('[]')) {
          projArrayType = ret;
          break;
        }
        if (cur === '::') {
          const castArr = parseArrayTypeTokens(proj, k + 1);
          if (castArr) { projArrayType = castArr; break; }
        }
        if (cur === 'array_agg' || cur === 'array') {
          projArrayType = 'unknown[]';
          break;
        }
      }
      if (projArrayType) {
        issues.push({
          code: 'PG16_ANY_SUBLINK_ARRAY_TYPE_MISMATCH',
          issue: `operator does not exist: ${lhsScalarType} ${prevOp} ${projArrayType} via ANY(${head} ...)`,
        });
      }
      continue;
    }

    if (head === 'coalesce' && unwrapped[1]?.value === '(') {
      const { inner: coalInner } = readBalancedParen(unwrapped, 1);
      const commaIdx = (() => {
        let d = 0;
        for (let k = 0; k < coalInner.length; k += 1) {
          if (coalInner[k]!.value === '(') d += 1;
          else if (coalInner[k]!.value === ')') d -= 1;
          else if (d === 0 && coalInner[k]!.value === ',') return k;
        }
        return -1;
      })();
      if (commaIdx <= 0) {
        issues.push({ code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH', issue: 'COALESCE requires 2 typed arguments' });
        continue;
      }
      const arg0 = unwrapOuterParens(coalInner.slice(0, commaIdx));
      const arg1 = coalInner.slice(commaIdx + 1);
      let arg0Type: string | null = null;
      for (let k = 0; k < arg0.length; k += 1) {
        const cur = arg0[k]!.value;
        const q = arg0[k + 1]?.value === '.' && arg0[k + 2] ? `${cur}.${arg0[k + 2]!.value}` : cur;
        const ret = fnMap.get(q) ?? fnMap.get(cur);
        if (ret) { arg0Type = ret; break; }
      }
      let fallbackType: string | null = null;
      for (let k = 0; k < arg1.length - 3; k += 1) {
        if (arg1[k]!.value === '::') {
          fallbackType = parseArrayTypeTokens(arg1, k + 1);
          if (fallbackType) break;
        }
      }
      if (!arg0Type || !arg0Type.endsWith('[]') || arg0Type !== fallbackType) {
        issues.push({
          code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH',
          issue: `COALESCE array mismatch: fn=${arg0Type ?? 'unknown'} fallback=${fallbackType ?? 'unknown'}`,
        });
      } else if (lhsScalarType !== 'unknown' && `${lhsScalarType}[]` !== arg0Type) {
        issues.push({
          code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH',
          issue: `LHS ${lhsScalarType} incompatible with ANY(${arg0Type})`,
        });
      }
      continue;
    }

    if (unwrapped.length === 1) {
      const varType = knownVars.get(unwrapped[0]!.value);
      if (varType && lhsScalarType !== 'unknown' && `${lhsScalarType}[]` !== varType) {
        issues.push({
          code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH',
          issue: `LHS ${lhsScalarType} incompatible with variable ANY(${varType})`,
        });
      }
    }
  }
  return issues;
}

describe('SL9 ledger 37 - zero-recursion SECURITY DEFINER InitPlan RLS helpers', () => {
  it('appends step 37 cleanly without modifying steps 1..36 (L35P + L36P immutable prefixes)', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(37);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(37);
    expect(HISTORICAL_SL9_L35_BASELINE_COUNT).toBe(35);
    expect(HISTORICAL_SL9_L36_BASELINE_COUNT).toBe(36);

    assertSl9L35BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L36BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);

    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 36, 'SQL_STRING_AGG')).toBe(
      SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 36, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step37 = APPROVED_MIGRATION_MANIFEST[36]!;
    expect(step37).toMatchObject({
      seqNo: 37,
      migrationName: MIG17,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql17Buf.includes(0x0d)).toBe(false);
    expect(Array.from(sql17Buf).every((b) => b === 0x09 || b === 0x0a || (b >= 0x20 && b <= 0x7e))).toBe(true);
    expect(sql17Buf.length).toBe(step37.byteSize);
    expect(sha(sql17Buf)).toBe(step37.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[36]).toBe(step37);
    expect(fs.existsSync(path.join(repoRoot, step37.relativePath))).toBe(true);
  });

  it('rejects tampering or truncation of the pinned 36-step prefix', () => {
    for (const idx of [0, 22, 34, 35]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) =>
        i === idx ? { ...m, sha256: '0'.repeat(64) } : m
      );
      expect(() => assertSl9L36BaselinePinned(tampered), `step ${idx + 1}`).toThrow(
        expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' })
      );
    }
    expect(() =>
      assertSl9L36BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 35))
    ).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
  });

  it('defines all 6 SECURITY DEFINER InitPlan helpers with strict search_path, grants, and non-destructive SQL', () => {
    const code = sql17.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);
    expect(code).not.toMatch(/GRANT\s+SELECT\s+ON\s+TABLE\s+public\.(?:questions|violation_states)\b/i);

    for (const fn of HELPERS) {
      const fnStart = code.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
      expect(fnStart, fn).toBeGreaterThan(-1);
      const nextRevoke = code.indexOf(`REVOKE ALL ON FUNCTION public.${fn}()`, fnStart);
      expect(nextRevoke, `${fn} revoke`).toBeGreaterThan(fnStart);
      const body = code.slice(fnStart, nextRevoke);
      expect(body).toContain('STABLE');
      expect(body).toContain('SECURITY DEFINER');
      expect(body).toContain('SET search_path = pg_catalog, public, pg_temp');
      expect(body, `${fn} role guard`).toContain(ROLE_GUARDS[fn]);

      const grantTail = code.slice(nextRevoke, nextRevoke + 260);
      expect(grantTail).toContain(`REVOKE ALL ON FUNCTION public.${fn}()`);
      expect(grantTail).toContain('FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;');
      expect(grantTail).toContain(`GRANT EXECUTE ON FUNCTION public.${fn}() TO authenticated;`);
    }
  });

  it('eliminates ALL nested table/RLS FROM/JOIN references inside the 5 SELECT policies while preserving security guards', () => {
    const code = sql17.replace(/^--.*$/gm, '');

    for (const pol of POLICIES) {
      const m = code.match(new RegExp(`CREATE\\s+POLICY\\s+${pol}\\s+ON\\s+public\\.[a-z_]+([\\s\\S]*?);`, 'i'));
      expect(m, `policy ${pol}`).toBeTruthy();
      const stmt = m![0];
      expect(stmt, `${pol} must contain zero nested table FROM/JOIN`).not.toMatch(/\b(?:FROM|JOIN)\s+public\./i);
    }

    // Verify all existing authorization predicates remain intact inside the SECURITY DEFINER helpers & policies
    expect(sql17).toContain('COALESCE(vs.is_blocked, FALSE) = FALSE');
    expect(sql17).toContain('COALESCE(vs.is_stopped, FALSE) = FALSE');
    expect(sql17).toContain("interval '15 seconds'");
    expect(sql17).toContain("interval '3 seconds'");
    expect(sql17).toContain('qp.owner_staff_id = v_teacher_id');
    expect(sql17).toContain("'*' = ANY(p.assigned_mapel)");
    expect(sql17).toContain('r_psa.physical_room_id = r_att.physical_room_id');
    expect(sql17).toContain("COALESCE(r_psa.period_id, '') = COALESCE(r_att.period_id, '')");
    expect(sql17).toContain("ea.mode = 'PRACTICE'");
    expect(sql17).toContain("upper(btrim(ppa.kelas)) = 'SEMUA'");
    expect(sql17).toContain('archived_at IS NULL');
  });

  it('uses valid PG16 ScalarArrayOpExpr typing across all 7 policy ANY() predicates and local helper expressions', () => {
    const helperTypes = new Map<string, string>([
      ['public.current_teacher_allowed_package_ids', 'text[]'],
      ['public.current_student_active_question_package_ids', 'text[]'],
      ['public.current_proctor_official_session_room_keys', 'text[]'],
      ['public.current_proctor_practice_attempt_ids', 'uuid[]'],
      ['public.current_student_attempt_ids', 'uuid[]'],
      ['public.current_proctor_visible_attempt_ids', 'uuid[]'],
    ]);
    const localVars = new Map<string, string>([
      ['v_norm_mapel', 'text[]'],
      ['v_room_keys', 'text[]'],
      ['v_practice_ids', 'uuid[]'],
    ]);

    const policyBlock = sql17.slice(sql17.indexOf('DROP POLICY IF EXISTS questions_select_policy'));
    const issues = validatePg16AnyArraySemantics(policyBlock, helperTypes, localVars);
    expect(issues).toEqual([]);

    const wholeFileIssues = validatePg16AnyArraySemantics(sql17, helperTypes, localVars);
    expect(wholeFileIssues).toEqual([]);

    // Explicit negative controls for PG16 ANY_SUBLINK (text = text[] / uuid = uuid[]) and mismatched types
    const failedL37Expr =
      'CREATE POLICY questions_select_policy ON public.questions FOR SELECT TO authenticated USING (questions.paket_id = ANY((SELECT public.current_student_active_question_package_ids())));';
    expect(validatePg16AnyArraySemantics(failedL37Expr, helperTypes)).toEqual([
      expect.objectContaining({ code: 'PG16_ANY_SUBLINK_ARRAY_TYPE_MISMATCH' }),
    ]);

    const failedUuidSublink =
      'CREATE POLICY exam_attempts_select_policy ON public.exam_attempts FOR SELECT TO authenticated USING (exam_attempts.id = ANY((SELECT public.current_proctor_practice_attempt_ids())));';
    expect(validatePg16AnyArraySemantics(failedUuidSublink, helperTypes)).toEqual([
      expect.objectContaining({ code: 'PG16_ANY_SUBLINK_ARRAY_TYPE_MISMATCH' }),
    ]);

    const mismatchTextVsUuid =
      "CREATE POLICY p ON public.questions FOR SELECT TO authenticated USING (questions.paket_id = ANY(COALESCE((SELECT public.current_student_attempt_ids()), '{}'::uuid[])));";
    expect(validatePg16AnyArraySemantics(mismatchTextVsUuid, helperTypes)).toEqual([
      expect.objectContaining({ code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH' }),
    ]);

    const mismatchUuidVsText =
      "CREATE POLICY p ON public.violation_states FOR SELECT TO authenticated USING (violation_states.attempt_id = ANY(COALESCE((SELECT public.current_teacher_allowed_package_ids()), '{}'::text[])));";
    expect(validatePg16AnyArraySemantics(mismatchUuidVsText, helperTypes)).toEqual([
      expect.objectContaining({ code: 'PG16_SCALAR_ARRAY_TYPE_MISMATCH' }),
    ]);
  });

  it('extracts sanitized SQLSTATE, DDL statement header, position, and line while redacting DSNs/literals', () => {
    const sampleBuggySql = [
      'SELECT 1;',
      'CREATE POLICY questions_select_policy ON public.questions FOR SELECT TO authenticated',
      '  USING (questions.paket_id = ANY((SELECT public.current_student_active_question_package_ids())));',
    ].join('\n');
    const pos = sampleBuggySql.indexOf('ANY((') + 1;
    const details = extractSanitizedMigrationFailureDetails(
      {
        code: '42883',
        position: String(pos),
        message:
          "operator does not exist: text = text[] via postgresql://migrator:secret@127.0.0.1:5432/mas_v4_prod with 'extremely_sensitive_secret_literal_value_over_40_chars'",
      },
      sampleBuggySql
    );
    expect(details.pgCode).toBe('42883');
    expect(details.position).toBe(pos);
    expect(details.line).toBe(3);
    expect(details.statementId).toBe('CREATE POLICY questions_select_policy ON public.questions');
    expect(details.sanitizedMessage).toContain('operator does not exist: text = text[]');
    expect(details.sanitizedMessage).not.toContain('secret@');
    expect(details.sanitizedMessage).not.toContain('extremely_sensitive_secret_literal_value_over_40_chars');
    expect(details.metaSuffix).toBe(
      ` [sqlstate=42883 stmt=CREATE POLICY questions_select_policy ON public.questions pos=${pos} line=3]`
    );
  });
});
