import type { ApprovedAppRole } from '../auth/types.js';
import { GatewayError } from './errors.js';
import {
  GLOBAL_NEVER_READ_COLUMNS,
  isProtectedSchoolSettingKeyName,
  type SqlColumnType,
  type TableContractSpec,
} from './tableRegistry.js';

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILTER_CLAUSES = 24;
const MAX_OR_TERMS = 12;
const MAX_IN_ELEMENTS = 500;

export interface ParsedPreferHeader {
  countExact: boolean;
  returnMinimal: boolean;
  resolutionMergeDuplicates: boolean;
}

export interface ParsedRestQuery {
  selectColumns: string[];
  whereSql: string;
  whereParams: unknown[];
  hasExplicitFilter: boolean;
  orderBySql: string;
  limit: number;
  offset: number;
  onConflictColumns: string[];
  prefer: ParsedPreferHeader;
}

export function parsePreferHeader(rawPrefer: unknown): ParsedPreferHeader {
  const headerStr = Array.isArray(rawPrefer)
    ? rawPrefer.join(',')
    : typeof rawPrefer === 'string'
      ? rawPrefer
      : '';
  const tokens = headerStr
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  return {
    countExact: tokens.includes('count=exact'),
    returnMinimal: tokens.includes('return=minimal'),
    resolutionMergeDuplicates: tokens.includes('resolution=merge-duplicates'),
  };
}

export function validateTableSelectColumns(
  spec: TableContractSpec,
  role: ApprovedAppRole,
  requestedSelect?: string
): string[] {
  const allowed = spec.readColumnsByRole[role] ?? [];
  if (allowed.length === 0) {
    throw new GatewayError(
      'FORBIDDEN_TABLE',
      403,
      `Peran ${role} tidak diizinkan membaca tabel ${spec.tableName}.`
    );
  }

  if (!requestedSelect || !requestedSelect.trim()) {
    return [...allowed];
  }

  const rawParts = requestedSelect
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (rawParts.length === 0 || rawParts.includes('*')) {
    throw new GatewayError(
      'WILDCARD_SELECT_FORBIDDEN',
      403,
      'Permintaan kolom wildcard (*) tidak diizinkan; gunakan daftar kolom terizin.'
    );
  }

  const allowedSet = new Set(allowed);
  const selected: string[] = [];
  for (const part of rawParts) {
    if (part.includes('(') || part.includes(')') || part.includes(':') || part.includes('.')) {
      throw new GatewayError(
        'EMBED_SELECT_FORBIDDEN',
        400,
        `Ekspresi relasi atau alias pada parameter select (${part}) tidak didukung pada gateway statis.`
      );
    }
    const col = part.toLowerCase();
    if (!IDENT_RE.test(col)) {
      throw new GatewayError('INVALID_COLUMN', 400, `Nama kolom tidak valid: ${part}`);
    }
    if (GLOBAL_NEVER_READ_COLUMNS.has(col) || !allowedSet.has(col)) {
      throw new GatewayError(
        'FORBIDDEN_COLUMN',
        403,
        `Akses baca kolom "${part}" pada ${spec.tableName} ditolak untuk peran ${role}.`
      );
    }
    if (!selected.includes(col)) {
      selected.push(col);
    }
  }
  return selected;
}

function assertSafeColumnForQuery(
  spec: TableContractSpec,
  role: ApprovedAppRole,
  colRaw: string,
  purpose: 'filter' | 'sort'
): string {
  const col = colRaw.trim().toLowerCase();
  if (!IDENT_RE.test(col)) {
    throw new GatewayError('INVALID_COLUMN', 400, `Nama kolom ${purpose} tidak valid: ${colRaw}`);
  }
  if (GLOBAL_NEVER_READ_COLUMNS.has(col)) {
    throw new GatewayError(
      'FORBIDDEN_COLUMN',
      403,
      `Kolom sensitif "${col}" dilarang dalam klausa ${purpose}.`
    );
  }
  const readable = new Set(spec.readColumnsByRole[role] ?? []);
  const allowedList = purpose === 'filter' ? spec.filterableColumns : spec.sortableColumns;
  if (!readable.has(col) || !allowedList.includes(col)) {
    throw new GatewayError(
      'FORBIDDEN_FILTER_OR_SORT_COLUMN',
      403,
      `Kolom "${col}" pada ${spec.tableName} tidak diizinkan untuk ${purpose} oleh peran ${role}.`
    );
  }
  return col;
}

function coerceScalarValue(rawVal: string, colType: SqlColumnType, colName: string): unknown {
  if (colType === 'uuid') {
    if (!UUID_RE.test(rawVal)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan format UUID yang valid.`);
    }
    return rawVal.toLowerCase();
  }
  if (colType === 'int' || colType === 'bigint') {
    if (!/^-?\d+$/.test(rawVal)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan bilangan bulat valid.`);
    }
    const n = Number(rawVal);
    if (!Number.isSafeInteger(n)) {
      throw new GatewayError('INPUT_INVALID', 400, `Nilai ${colName} berada di luar batas integer aman.`);
    }
    return n;
  }
  if (colType === 'numeric') {
    if (!/^-?\d+(?:\.\d+)?$/.test(rawVal)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan nilai numerik valid.`);
    }
    return rawVal;
  }
  if (colType === 'boolean') {
    const low = rawVal.toLowerCase();
    if (low === 'true') return true;
    if (low === 'false') return false;
    throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan boolean true/false.`);
  }
  if (colType === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(rawVal)) {
    throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan format tanggal YYYY-MM-DD.`);
  }
  if (colType === 'time' && !/^\d{2}:\d{2}(:\d{2})?$/.test(rawVal)) {
    throw new GatewayError('INPUT_INVALID', 400, `Kolom ${colName} memerlukan format waktu HH:MM.`);
  }
  return rawVal;
}

function pgArrayCast(colType: SqlColumnType): string {
  if (colType === 'uuid') return '::uuid[]';
  if (colType === 'int') return '::int[]';
  if (colType === 'bigint') return '::bigint[]';
  if (colType === 'numeric') return '::numeric[]';
  if (colType === 'boolean') return '::boolean[]';
  if (colType === 'date') return '::date[]';
  return '::text[]';
}

function parseInListItems(rawInside: string): string[] {
  const items: string[] = [];
  let i = 0;
  const len = rawInside.length;
  while (i < len) {
    while (i < len && rawInside[i] === ' ') i += 1;
    if (i >= len) break;
    if (rawInside[i] === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const ch = rawInside[i]!;
        if (ch === '\\' && i + 1 < len) {
          val += rawInside[i + 1]!;
          i += 2;
          continue;
        }
        if (ch === '"') {
          if (rawInside[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += ch;
        i += 1;
      }
      if (!closed) {
        throw new GatewayError('INVALID_FILTER', 400, 'Tanda kutip pada daftar filter in.(...) tidak tertutup.');
      }
      items.push(val);
      while (i < len && rawInside[i] === ' ') i += 1;
      if (i < len) {
        if (rawInside[i] !== ',') {
          throw new GatewayError('INVALID_FILTER', 400, 'Pemisah koma diperlukan di dalam daftar filter in.(...).');
        }
        i += 1;
      }
    } else {
      const commaIdx = rawInside.indexOf(',', i);
      if (commaIdx < 0) {
        items.push(rawInside.slice(i).trim());
        break;
      }
      items.push(rawInside.slice(i, commaIdx).trim());
      i = commaIdx + 1;
    }
    if (items.length > MAX_IN_ELEMENTS) {
      throw new GatewayError(
        'FILTER_TOO_LARGE',
        400,
        `Daftar filter in.(...) melebihi batas maksimal ${MAX_IN_ELEMENTS} item.`
      );
    }
  }
  return items.filter((x) => x.length > 0);
}

function compilePredicate(
  spec: TableContractSpec,
  col: string,
  expr: string,
  params: unknown[]
): string {
  const colType: SqlColumnType = spec.columnTypes[col] ?? 'text';
  const ident = `"${col}"`;

  const dotIdx = expr.indexOf('.');
  if (dotIdx <= 0) {
    throw new GatewayError('INVALID_FILTER', 400, `Operator filter tidak valid pada kolom ${col}.`);
  }

  let negated = false;
  let op = expr.slice(0, dotIdx).toLowerCase();
  let operand = expr.slice(dotIdx + 1);

  if (op === 'not') {
    const dot2 = operand.indexOf('.');
    if (dot2 <= 0) {
      throw new GatewayError('INVALID_FILTER', 400, `Operator not.* tidak valid pada kolom ${col}.`);
    }
    negated = true;
    op = operand.slice(0, dot2).toLowerCase();
    operand = operand.slice(dot2 + 1);
  }

  const wrapNeg = (sql: string) => (negated ? `NOT (${sql})` : sql);

  if (op === 'is') {
    const low = operand.toLowerCase();
    if (low === 'null') return wrapNeg(`${ident} IS NULL`);
    if (colType === 'boolean' && (low === 'true' || low === 'false')) {
      return wrapNeg(`${ident} IS ${low.toUpperCase()}`);
    }
    throw new GatewayError('INVALID_FILTER', 400, `Operand "is.${operand}" tidak valid untuk ${col}.`);
  }

  if (op === 'in') {
    if (!operand.startsWith('(') || !operand.endsWith(')')) {
      throw new GatewayError('INVALID_FILTER', 400, `Format filter in.(...) tidak valid pada kolom ${col}.`);
    }
    const rawItems = parseInListItems(operand.slice(1, -1));
    if (rawItems.length === 0) {
      return negated ? 'TRUE' : 'FALSE';
    }
    const coerced = rawItems.map((item) => coerceScalarValue(item, colType, col));
    params.push(coerced);
    return wrapNeg(`${ident} = ANY($${params.length}${pgArrayCast(colType)})`);
  }

  if (op === 'ilike' || op === 'like') {
    if (colType !== 'text') {
      throw new GatewayError('INVALID_FILTER', 400, `Operator ${op} hanya valid untuk kolom teks (${col}).`);
    }
    // PostgREST uses '*' as wildcard synonym for SQL '%'
    const pattern = operand.replace(/\*/g, '%');
    params.push(pattern);
    const kw = op === 'ilike' ? 'ILIKE' : 'LIKE';
    return wrapNeg(`${ident} ${kw} $${params.length}`);
  }

  const simpleOps: Record<string, string> = {
    eq: '=',
    neq: '<>',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
  };

  const sqlOp = simpleOps[op];
  if (!sqlOp) {
    throw new GatewayError('UNSUPPORTED_FILTER_OPERATOR', 400, `Operator filter "${op}" tidak didukung.`);
  }

  const val = coerceScalarValue(operand, colType, col);
  params.push(val);
  return wrapNeg(`${ident} ${sqlOp} $${params.length}`);
}

function splitTopLevelOrTerms(inner: string): string[] {
  const terms: string[] = [];
  let cur = '';
  let depth = 0;
  let inQuotes = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '"' && inner[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      else if (ch === ',' && depth === 0) {
        if (cur.trim()) terms.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) terms.push(cur.trim());
  return terms;
}

function parseOrderBy(
  spec: TableContractSpec,
  role: ApprovedAppRole,
  rawOrder?: string
): string {
  const parts = rawOrder && rawOrder.trim()
    ? rawOrder
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [...spec.defaultOrderBy];

  const clauses: string[] = [];
  const seenCols = new Set<string>();

  const appendToken = (token: string, enforceRoleCheck: boolean) => {
    const segs = token.split('.').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const colRaw = segs[0] ?? '';
    const col = enforceRoleCheck
      ? assertSafeColumnForQuery(spec, role, colRaw, 'sort')
      : colRaw;
    if (seenCols.has(col)) return;
    let dir = 'ASC';
    let nulls = '';
    for (const flag of segs.slice(1)) {
      if (flag === 'asc') dir = 'ASC';
      else if (flag === 'desc') dir = 'DESC';
      else if (flag === 'nullsfirst') nulls = ' NULLS FIRST';
      else if (flag === 'nullslast') nulls = ' NULLS LAST';
      else {
        throw new GatewayError('INVALID_ORDER', 400, `Arah pengurutan tidak valid: ${flag}`);
      }
    }
    seenCols.add(col);
    clauses.push(`"${col}" ${dir}${nulls}`);
  };

  for (const part of parts) {
    appendToken(part, true);
  }
  for (const defToken of spec.defaultOrderBy) {
    const defCol = (defToken.split('.')[0] ?? '').toLowerCase();
    const readable = new Set(spec.readColumnsByRole[role] ?? []);
    if (readable.has(defCol) && spec.sortableColumns.includes(defCol)) {
      appendToken(defToken, false);
    }
  }

  return clauses.length > 0 ? `ORDER BY ${clauses.join(', ')}` : '';
}

export function parseRestQueryParams(
  spec: TableContractSpec,
  role: ApprovedAppRole,
  queryObj: Record<string, unknown>,
  rawPreferHeader: unknown
): ParsedRestQuery {
  const prefer = parsePreferHeader(rawPreferHeader);
  const rawSelect = typeof queryObj.select === 'string' ? queryObj.select : undefined;
  const selectColumns = validateTableSelectColumns(spec, role, rawSelect);

  const whereParts: string[] = [];
  const whereParams: unknown[] = [];
  let filterCount = 0;

  for (const [rawKey, rawVal] of Object.entries(queryObj)) {
    const key = rawKey.trim();
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) {
      continue;
    }

    const values = Array.isArray(rawVal) ? rawVal.map((v) => String(v ?? '')) : [String(rawVal ?? '')];

    for (const valStr of values) {
      filterCount += 1;
      if (filterCount > MAX_FILTER_CLAUSES) {
        throw new GatewayError(
          'TOO_MANY_FILTERS',
          400,
          `Jumlah klausa filter melebihi batas aman (${MAX_FILTER_CLAUSES}).`
        );
      }

      if (key === 'or') {
        if (!valStr.startsWith('(') || !valStr.endsWith(')')) {
          throw new GatewayError('INVALID_FILTER', 400, 'Format filter or=(...) tidak valid.');
        }
        const terms = splitTopLevelOrTerms(valStr.slice(1, -1));
        if (terms.length === 0 || terms.length > MAX_OR_TERMS) {
          throw new GatewayError(
            'INVALID_FILTER',
            400,
            `Filter or=(...) harus memiliki 1..${MAX_OR_TERMS} kondisi.`
          );
        }
        const compiledTerms: string[] = [];
        for (const term of terms) {
          const dotIdx = term.indexOf('.');
          if (dotIdx <= 0) {
            throw new GatewayError('INVALID_FILTER', 400, `Ekspresi or tidak valid: ${term}`);
          }
          const orCol = assertSafeColumnForQuery(spec, role, term.slice(0, dotIdx), 'filter');
          compiledTerms.push(compilePredicate(spec, orCol, term.slice(dotIdx + 1), whereParams));
        }
        whereParts.push(`(${compiledTerms.join(' OR ')})`);
        continue;
      }

      const col = assertSafeColumnForQuery(spec, role, key, 'filter');
      whereParts.push(compilePredicate(spec, col, valStr, whereParams));
    }
  }

  let limit = spec.defaultLimit;
  if (queryObj.limit !== undefined && String(queryObj.limit).trim() !== '') {
    const parsedLimit = Number(String(queryObj.limit));
    if (!Number.isInteger(parsedLimit) || parsedLimit < 0 || parsedLimit > spec.maxLimit) {
      throw new GatewayError(
        'INVALID_LIMIT',
        400,
        `Parameter limit harus bilangan bulat 0..${spec.maxLimit}.`
      );
    }
    limit = parsedLimit;
  }

  let offset = 0;
  if (queryObj.offset !== undefined && String(queryObj.offset).trim() !== '') {
    const parsedOffset = Number(String(queryObj.offset));
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 100_000) {
      throw new GatewayError(
        'INVALID_OFFSET',
        400,
        'Parameter offset harus bilangan bulat 0..100000.'
      );
    }
    offset = parsedOffset;
  }

  const onConflictColumns: string[] = [];
  if (typeof queryObj.on_conflict === 'string' && queryObj.on_conflict.trim() !== '') {
    const cols = queryObj.on_conflict
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (cols.length === 0 || spec.upsertConflictColumns.length === 0) {
      throw new GatewayError(
        'UNSUPPORTED_UPSERT',
        400,
        `Upsert on_conflict tidak diizinkan untuk tabel ${spec.tableName}.`
      );
    }
    for (const c of cols) {
      if (!spec.upsertConflictColumns.includes(c)) {
        throw new GatewayError(
          'UNSUPPORTED_UPSERT_COLUMN',
          400,
          `Kolom on_conflict "${c}" tidak diizinkan untuk tabel ${spec.tableName}.`
        );
      }
      onConflictColumns.push(c);
    }
  }

  const rawOrder = typeof queryObj.order === 'string' ? queryObj.order : undefined;
  const orderBySql = parseOrderBy(spec, role, rawOrder);

  return {
    selectColumns,
    whereSql: whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '',
    whereParams,
    hasExplicitFilter: whereParts.length > 0,
    orderBySql,
    limit,
    offset,
    onConflictColumns,
    prefer,
  };
}

export function coerceWriteValue(
  spec: TableContractSpec,
  col: string,
  rawValue: unknown
): { paramValue: unknown; sqlCast: string } {
  const colType: SqlColumnType = spec.columnTypes[col] ?? 'text';
  if (rawValue === null || rawValue === undefined) {
    return { paramValue: null, sqlCast: '' };
  }
  if (colType === 'jsonb') {
    return { paramValue: JSON.stringify(rawValue), sqlCast: '::jsonb' };
  }
  if (colType === 'text[]') {
    if (!Array.isArray(rawValue)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa array teks.`);
    }
    return { paramValue: rawValue.map((v) => String(v ?? '')), sqlCast: '::text[]' };
  }
  if (colType === 'uuid') {
    const s = String(rawValue);
    if (!UUID_RE.test(s)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa UUID valid.`);
    }
    return { paramValue: s.toLowerCase(), sqlCast: '::uuid' };
  }
  if (colType === 'boolean') {
    if (typeof rawValue === 'boolean') return { paramValue: rawValue, sqlCast: '::boolean' };
    const low = String(rawValue).toLowerCase();
    if (low === 'true') return { paramValue: true, sqlCast: '::boolean' };
    if (low === 'false') return { paramValue: false, sqlCast: '::boolean' };
    throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa boolean.`);
  }
  if (colType === 'int') {
    const n = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    if (!Number.isInteger(n)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa bilangan bulat.`);
    }
    return { paramValue: n, sqlCast: '::int' };
  }
  if (colType === 'bigint') {
    const n = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    if (!Number.isSafeInteger(n)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa bigint valid.`);
    }
    return { paramValue: n, sqlCast: '::bigint' };
  }
  if (colType === 'numeric') {
    const s = String(rawValue);
    if (!/^-?\d+(?:\.\d+)?$/.test(s)) {
      throw new GatewayError('INPUT_INVALID', 400, `Kolom ${col} wajib berupa angka valid.`);
    }
    return { paramValue: s, sqlCast: '::numeric' };
  }
  if (colType === 'date') {
    return { paramValue: String(rawValue), sqlCast: '::date' };
  }
  if (colType === 'time') {
    return { paramValue: String(rawValue), sqlCast: '::time' };
  }
  if (colType === 'timestamptz') {
    return { paramValue: String(rawValue), sqlCast: '::timestamptz' };
  }
  return { paramValue: String(rawValue), sqlCast: '' };
}

export function assertWriteRowsValid(
  spec: TableContractSpec,
  role: ApprovedAppRole,
  rows: Array<Record<string, unknown>>
): string[] {
  const writable = spec.writeColumnsByRole[role];
  if (!writable || writable.length === 0) {
    throw new GatewayError(
      'FORBIDDEN_WRITE',
      403,
      `Peran ${role} tidak diizinkan mengubah tabel ${spec.tableName}.`
    );
  }
  const writableSet = new Set(writable);
  const usedCols = new Set<string>();

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new GatewayError('INPUT_INVALID', 400, 'Setiap baris payload harus berupa objek JSON.');
    }
    for (const [k, v] of Object.entries(row)) {
      const col = k.toLowerCase();
      if (!IDENT_RE.test(col) || !writableSet.has(col)) {
        throw new GatewayError(
          'MASS_ASSIGNMENT_FORBIDDEN',
          403,
          `Kolom tulis "${k}" pada tabel ${spec.tableName} ditolak untuk peran ${role}.`
        );
      }
      if (spec.tableName === 'school_settings' && col === 'key') {
        if (typeof v !== 'string' || isProtectedSchoolSettingKeyName(v)) {
          throw new GatewayError(
            'PROTECTED_SETTING_KEY',
            403,
            `Kunci pengaturan "${String(v ?? '')}" dilindungi sistem dan tidak dapat diubah lewat REST.`
          );
        }
      }
      if (v !== undefined) {
        usedCols.add(col);
      }
    }
  }

  const orderedCols = writable.filter((c) => usedCols.has(c));
  if (orderedCols.length === 0) {
    throw new GatewayError('EMPTY_PAYLOAD', 400, 'Payload mutasi tidak memuat satu pun kolom terizin.');
  }
  return orderedCols;
}

