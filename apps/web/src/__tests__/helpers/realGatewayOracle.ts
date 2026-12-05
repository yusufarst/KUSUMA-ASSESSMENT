/**
 * TEST ORACLE: judges client requests with the REAL accepted gateway contract code (apps/server/src/gateway/*), not a mock of it.
 *
 *  - REST table reads: `REST_TABLE_REGISTRY` (table disposition, per-role methods) + `parseRestQueryParams` (per-role readable
 *    columns, filterable/sortable columns, operators, limits) — exactly the order used by the real `/api/database/records/:table`.
 *  - RPC calls: `RPC_REGISTRY` (explicit allow-list, per-role permission) + the zod `paramsSchema` of each RPC.
 *
 * It does NOT model row-level security or data (that lives in PostgreSQL); it models the part of the contract that rejected the
 * Guru / Pengawas / Siswa requests in the real-backend browser run (F45 / F46): 403 FORBIDDEN_FILTER_OR_SORT_COLUMN for `archived_at`.
 * An offline result from this oracle is a CONTRACT-LEVEL result; it never proves real-backend acceptance.
 */
import { GatewayError } from '../../../../server/src/gateway/errors';
import { parseRestQueryParams } from '../../../../server/src/gateway/queryParser';
import { RPC_REGISTRY } from '../../../../server/src/gateway/rpcRegistry';
import { REST_TABLE_REGISTRY } from '../../../../server/src/gateway/tableRegistry';

export type OracleRole = 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA';
export type OracleMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface OracleVerdict {
  ok: boolean;
  status: number;
  body: { error: string; code: string; message: string; requestId: string } | null;
}

const ACCEPTED: OracleVerdict = { ok: true, status: 200, body: null };

function rejected(code: string, status: number, message: string): OracleVerdict {
  return { ok: false, status, body: { error: code, code, message, requestId: 'oracle' } };
}

function verdictFromError(err: unknown): OracleVerdict {
  if (err instanceof GatewayError) return rejected(err.code, err.statusCode, err.message);
  throw err;
}

/** Fastify-like query object: repeated keys become arrays. */
export function queryObjectFrom(search: string | URLSearchParams): Record<string, unknown> {
  const params = typeof search === 'string' ? new URLSearchParams(search.startsWith('?') ? search.slice(1) : search) : search;
  const out: Record<string, unknown> = {};
  for (const [key, value] of params) {
    if (key in out) out[key] = [...(Array.isArray(out[key]) ? (out[key] as string[]) : [String(out[key])]), value];
    else out[key] = value;
  }
  return out;
}

export function judgeRestRequest(
  role: OracleRole,
  method: OracleMethod,
  rawTable: string,
  search: string | URLSearchParams = '',
  preferHeader?: string | null
): OracleVerdict {
  const table = rawTable.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(REST_TABLE_REGISTRY, table)) {
    return rejected('FORBIDDEN_TABLE', 403, `Tabel "${table}" tidak terdaftar dalam gateway statis SL4.`);
  }
  const spec = REST_TABLE_REGISTRY[table]!;
  if (spec.disposition === 'DENIED_INTERNAL_ONLY') {
    return rejected('FORBIDDEN_TABLE', 403, spec.denyReason ?? `Akses langsung ke tabel ${spec.tableName} ditolak.`);
  }
  const allowedMethods = spec.allowedMethodsByRole[role] ?? [];
  if (allowedMethods.length === 0) {
    return rejected('FORBIDDEN_TABLE', 403, `Peran ${role} tidak memiliki izin akses pada tabel ${spec.tableName}.`);
  }
  if (!allowedMethods.includes(method)) {
    return rejected('FORBIDDEN_METHOD', 403, `Metode ${method} pada tabel ${spec.tableName} ditolak untuk peran ${role}.`);
  }
  try {
    parseRestQueryParams(spec, role, queryObjectFrom(search), preferHeader ?? undefined);
    return ACCEPTED;
  } catch (err) {
    return verdictFromError(err);
  }
}

export function judgeRpcRequest(role: OracleRole, rawName: string, body: unknown): OracleVerdict {
  const name = rawName.trim();
  if (!Object.prototype.hasOwnProperty.call(RPC_REGISTRY, name)) {
    return rejected('FORBIDDEN_RPC', 403, `RPC "${name}" tidak terdaftar pada daftar izin eksplisit SL4 (fail-closed).`);
  }
  const spec = RPC_REGISTRY[name]!;
  if (!spec.allowedRoles.includes(role)) {
    return rejected('FORBIDDEN_ROLE', 403, `Peran ${role} tidak diizinkan memanggil RPC ${spec.rpcName}.`);
  }
  const raw = body === undefined || body === null ? {} : body;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return rejected('INPUT_INVALID', 400, 'Body permintaan RPC wajib berupa objek JSON.');
  }
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete copy._confirm;
  delete copy._reauth_password;
  delete copy._idempotency_key;
  const parsed = spec.paramsSchema.safeParse(copy);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return rejected('INPUT_INVALID', 400, `Parameter RPC ${spec.rpcName} tidak valid: ${first?.path.join('.') || '(root)'} — ${first?.message ?? 'tidak valid'}`);
  }
  return ACCEPTED;
}
