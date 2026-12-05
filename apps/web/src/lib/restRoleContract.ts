import type { UserRole } from '@/types/domain';

/**
 * F45 / F46 — role-aware shaping of REST table reads for the school-local gateway contract.
 *
 * The accepted backend gateway (apps/server/src/gateway/tableRegistry.ts) lets ONLY the ADMIN role read or filter the
 * `archived_at` column. Every other role (GURU, PENGAWAS, SISWA) gets row-level security that already hides archived rows
 * (`archived_at IS NULL` is part of every non-admin SELECT policy). A client-side `archived_at=is.null` predicate is therefore
 * redundant for those roles, and the gateway rejects it with 403 FORBIDDEN_FILTER_OR_SORT_COLUMN
 * ("Kolom "archived_at" pada <tabel> tidak diizinkan untuk filter oleh peran <peran>"). Against the real backend that single
 * predicate emptied the Guru "Bank Soal" catalogue, the Pengawas room list and the Siswa dashboard reads.
 *
 * This helper removes exactly that redundant predicate for non-admin roles. It never widens access: authorization stays with the
 * server (role check, column allow-list, RLS). ADMIN requests, unknown roles (no live session) and every other query parameter,
 * including any other use of `archived_at` (`select`, `not.is.null`, ...), are left untouched so that a genuine attempt to read
 * archived data as a non-admin is still refused by the server.
 */
export const ARCHIVED_ACTIVE_ONLY_PREDICATE = 'archived_at=is.null';

export function shapeRecordsQueryForRole(tableAndQuery: string, role: UserRole | null | undefined): string {
  if (!role || role === 'ADMIN') return tableAndQuery;
  const queryStart = tableAndQuery.indexOf('?');
  if (queryStart < 0) return tableAndQuery;
  const table = tableAndQuery.slice(0, queryStart);
  const parts = tableAndQuery.slice(queryStart + 1).split('&');
  if (!parts.includes(ARCHIVED_ACTIVE_ONLY_PREDICATE)) return tableAndQuery;
  const kept = parts.filter((part) => part !== ARCHIVED_ACTIVE_ONLY_PREDICATE);
  return kept.some((part) => part.length > 0) ? `${table}?${kept.join('&')}` : table;
}
