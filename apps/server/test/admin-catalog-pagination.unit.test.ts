import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import {
  ADMIN_CATALOG_PACKAGES_PATH,
  ADMIN_CATALOG_QUESTIONS_PATH,
  escapeIlikePattern,
} from '../src/catalog/routes.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';

const UUID_ADM = '11111111-1111-4111-8111-111111111111';
const UUID_GRU = '22222222-2222-4222-8222-222222222222';
const UUID_PRW = '33333333-3333-4333-8333-333333333333';
const UUID_SIS = '44444444-4444-4444-8444-444444444444';
const UUID_MUST_CHANGE = '55555555-5555-4555-8555-555555555555';

function makeCfg(): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_unit',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_TRUST_PROXY_HOPS: '1',
  });
}

function signTok(
  cfg: ServerConfig,
  role: ApprovedAppRole,
  id: string,
  accountEnv: 'OFFICIAL' | 'SIMULATION' = 'OFFICIAL'
): string {
  return signAccessToken(
    {
      userId: id,
      sessionId: id,
      sessionVersion: 1,
      authVersion: 1,
      appRole: role,
      accountEnv,
    },
    cfg.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

interface SyntheticPackageRow {
  id: string;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  deskripsi: string;
  durasi_menit: number;
  mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
  show_score_after_submit: boolean;
  allow_practice_review: boolean;
  status: 'AKTIF' | 'DRAFT' | 'NONAKTIF';
  period_id: string | null;
  grade: 'X' | 'XI' | 'XII' | 'UMUM';
  academic_year: string;
  semester: 'GANJIL' | 'GENAP';
  exam_type: string;
  package_variant: string;
}

interface SyntheticQuestionRow {
  id: string;
  package_id: string;
  paket_id: string;
  id_soal: string;
  urutan: number;
  jenis_soal: 'PG' | 'PGK' | 'BS';
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  media_keys: string[];
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  pembahasan: string | null;
  created_at: string;
  updated_at: string;
}

function makeCatalogPool(opts: { denyTeacherQuestionRpc?: boolean } = {}): {
  pool: AuthDbPool;
  rpcCountCalls: number[];
  capturedQueries: Array<{ sql: string; values: unknown[] }>;
} {
  // 1050 active-period packages + 100 legacy-period packages = 1150 total rows
  const packages: SyntheticPackageRow[] = Array.from({ length: 1150 }, (_, i) => {
    const num = String(i + 1).padStart(4, '0');
    const isLegacy = i >= 1050;
    return {
      id: `00000000-0000-4000-8000-${num.padStart(12, '0')}`,
      paket_id: `PKT-${num}`,
      nama_paket: i === 500 ? 'Paket Khusus 50%_Underscore' : `Paket Simulasi ${num}`,
      mapel: i % 2 === 0 ? 'INFORMATIKA' : 'MATEMATIKA',
      deskripsi: 'Uji server pagination',
      durasi_menit: 90,
      mode_default: 'BOTH',
      show_score_after_submit: true,
      allow_practice_review: false,
      status: i % 5 === 0 ? 'DRAFT' : 'AKTIF',
      period_id: isLegacy ? 'PERIODE-LAMA' : 'PERIODE-AKTIF',
      grade: (['X', 'XI', 'XII'] as const)[i % 3]!,
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
      package_variant: 'UTAMA',
    };
  });

  const questions: SyntheticQuestionRow[] = Array.from({ length: 1060 }, (_, i) => {
    const num = String(i + 1).padStart(4, '0');
    return {
      id: `10000000-0000-4000-8000-${num.padStart(12, '0')}`,
      package_id: packages[0]!.id,
      paket_id: 'PKT-0001',
      id_soal: `Q-${num}`,
      urutan: i + 1,
      jenis_soal: i % 10 === 0 ? 'PGK' : 'PG',
      pertanyaan_html: `<p>Butir soal <strong>server</strong> nomor ${num}</p>`,
      opsi_a: 'A',
      opsi_b: 'B',
      opsi_c: 'C',
      opsi_d: 'D',
      opsi_e: 'E',
      kunci_jawaban: 'A',
      media_keys: [],
      poin: 1,
      status: i >= 1000 ? 'NONAKTIF' : 'AKTIF',
      pembahasan: null,
      created_at: '2026-12-06T00:00:00Z',
      updated_at: '2026-12-06T00:00:00Z',
    };
  });

  const rpcCountCalls: number[] = [];
  const capturedQueries: Array<{ sql: string; values: unknown[] }> = [];

  const pool: AuthDbPool = {
    totalCount: 4,
    idleCount: 3,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      let currentRole: ApprovedAppRole = 'ADMIN';
      return {
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values: unknown[] = []
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          const t = sql.trim();
          if (t === 'BEGIN' || t === 'COMMIT' || t === 'ROLLBACK') {
            return { command: t, rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (t === 'DISCARD ALL' || t === 'RESET ROLE' || t.startsWith('RESET ALL') || t.startsWith('SET LOCAL') || sql.includes('set_config(')) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const p = JSON.parse(String(values?.[0] ?? '{}')) as { session_id?: string };
            const sid = p.session_id ?? '';
            const role: ApprovedAppRole =
              sid === UUID_GRU
                ? 'GURU'
                : sid === UUID_PRW
                  ? 'PENGAWAS'
                  : sid === UUID_SIS
                    ? 'SISWA'
                    : 'ADMIN';
            currentRole = role;
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: sid,
                    session_id: sid,
                    role,
                    linked_entity_id: role,
                    display_name: role,
                    must_change_password: sid === UUID_MUST_CHANGE,
                    credential_state: 'ACTIVE',
                    is_teacher: role === 'GURU',
                    is_proctor: role === 'PENGAWAS',
                    assigned_mapel: role === 'GURU' ? ['INFORMATIKA'] : [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: null,
                    device_id: 'd1',
                    client_type: 'WEB_BROWSER',
                  },
                } as unknown as R,
              ],
            };
          }

          capturedQueries.push({ sql, values });

          if (sql.includes('FROM public.exam_periods')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ period_id: 'PERIODE-AKTIF' } as unknown as R],
            };
          }

          // Helper filtering for simulated question_packages queries
          const getScopedPackages = (vals: unknown[], queryText: string): SyntheticPackageRow[] => {
            let list = packages;
            if (currentRole === 'GURU') {
              list = list.filter((p) => p.mapel === 'INFORMATIKA');
            }
            if (queryText.includes('qp.period_id = $1')) {
              list = list.filter((p) => p.period_id === String(vals[0]));
            }
            for (const v of vals) {
              if (typeof v === 'string' && v.startsWith('%') && v.endsWith('%')) {
                const rawNeedle = v.slice(1, -1).replace(/\\([%_\\])/g, '$1').toLowerCase();
                list = list.filter(
                  (p) =>
                    p.paket_id.toLowerCase().includes(rawNeedle) ||
                    p.nama_paket.toLowerCase().includes(rawNeedle) ||
                    p.mapel.toLowerCase().includes(rawNeedle)
                );
              }
            }
            if (queryText.includes('qp.mapel =')) {
              const idx = queryText.match(/qp\.mapel = \$(\d+)/)?.[1];
              if (idx) {
                const targetMapel = String(vals[Number(idx) - 1]);
                list = list.filter((p) => p.mapel === targetMapel);
              }
            }
            if (queryText.includes('qp.grade =')) {
              const idx = queryText.match(/qp\.grade = \$(\d+)/)?.[1];
              if (idx) {
                const targetGrade = String(vals[Number(idx) - 1]);
                list = list.filter((p) => p.grade === targetGrade);
              }
            }
            if (queryText.includes('qp.status =')) {
              const idx = queryText.match(/qp\.status = \$(\d+)/)?.[1];
              if (idx) {
                const targetStatus = String(vals[Number(idx) - 1]);
                list = list.filter((p) => p.status === targetStatus);
              }
            }
            return list;
          };

          if (sql.includes('SELECT DISTINCT qp.mapel')) {
            const scoped = getScopedPackages(values, sql);
            const uniq = [...new Set(scoped.map((p) => p.mapel))].sort();
            return {
              command: 'SELECT',
              rowCount: uniq.length,
              oid: 0,
              fields: [],
              rows: uniq.map((m) => ({ mapel: m }) as unknown as R),
            };
          }

          if (sql.includes('AS grade_bucket')) {
            const scoped = getScopedPackages(values, sql);
            const buckets = new Map<string, number>();
            for (const p of scoped) buckets.set(p.grade, (buckets.get(p.grade) ?? 0) + 1);
            const rows = [...buckets.entries()].map(([grade_bucket, cnt]) => ({ grade_bucket, cnt }));
            return { command: 'SELECT', rowCount: rows.length, oid: 0, fields: [], rows: rows as unknown as R[] };
          }

          if (sql.includes('SELECT qp.status, count(*)::int')) {
            const scoped = getScopedPackages(values, sql);
            const buckets = new Map<string, number>();
            for (const p of scoped) buckets.set(p.status, (buckets.get(p.status) ?? 0) + 1);
            const rows = [...buckets.entries()].map(([status, cnt]) => ({ status, cnt }));
            return { command: 'SELECT', rowCount: rows.length, oid: 0, fields: [], rows: rows as unknown as R[] };
          }

          if (sql.includes('qp.paket_id = $1::text') && sql.includes('FROM public.question_packages qp')) {
            const target = packages.find((p) => p.paket_id === String(values[0]));
            return {
              command: 'SELECT',
              rowCount: target ? 1 : 0,
              oid: 0,
              fields: [],
              rows: target ? [target as unknown as R] : [],
            };
          }

          if (sql.includes('FROM public.question_packages qp') && sql.includes('LIMIT $')) {
            const limit = Number(values[values.length - 2] ?? 25);
            const offset = Number(values[values.length - 1] ?? 0);
            const filtered = getScopedPackages(values.slice(0, -2), sql);
            const sliced = filtered.slice(offset, offset + limit);
            return {
              command: 'SELECT',
              rowCount: sliced.length,
              oid: 0,
              fields: [],
              rows: sliced as unknown as R[],
            };
          }

          if (sql.includes('rpc_list_package_question_counts')) {
            const ids = (values[0] as string[]) ?? [];
            rpcCountCalls.push(ids.length);
            return {
              command: 'SELECT',
              rowCount: ids.length,
              oid: 0,
              fields: [],
              rows: ids.map((id) => ({
                paket_id: id,
                active_question_count: 40,
                total_question_count: 42,
              })) as unknown as R[],
            };
          }

          if (sql.includes('rpc_package_attempt_summary')) {
            const ids = (values[0] as string[]) ?? [];
            return {
              command: 'SELECT',
              rowCount: ids.length,
              oid: 0,
              fields: [],
              rows: ids.map((id) => ({
                paket_id: id,
                active_attempt_count: 0,
                total_attempt_count: 0,
              })) as unknown as R[],
            };
          }

          if (sql.includes('rpc_admin_list_questions')) {
            if (currentRole === 'GURU' && opts.denyTeacherQuestionRpc) {
              const err = new Error('Akses ditolak: paket soal tidak termasuk penugasan mata pelajaran Anda.') as Error & {
                code: string;
              };
              err.code = '42501';
              throw err;
            }
            let filteredQ = [...questions];
            const filterVals = sql.includes('LIMIT $') ? values.slice(1, -2) : values.slice(1);
            if (sql.includes('q.jenis_soal =')) {
              const idx = sql.match(/q\.jenis_soal = \$(\d+)/)?.[1];
              if (idx) filteredQ = filteredQ.filter((q) => q.jenis_soal === String(values[Number(idx) - 1]));
            }
            if (sql.includes('q.status =')) {
              const idx = sql.match(/q\.status = \$(\d+)/)?.[1];
              if (idx) filteredQ = filteredQ.filter((q) => q.status === String(values[Number(idx) - 1]));
            }
            for (const v of filterVals) {
              if (typeof v === 'string' && v.startsWith('%') && v.endsWith('%')) {
                const needle = v.slice(1, -1).replace(/\\([%_\\])/g, '$1').toLowerCase();
                filteredQ = filteredQ.filter(
                  (q) =>
                    q.id_soal.toLowerCase().includes(needle) ||
                    q.kunci_jawaban.toLowerCase().includes(needle) ||
                    q.pertanyaan_html.replace(/<[^>]+>/g, ' ').toLowerCase().includes(needle)
                );
              }
            }
            if (sql.includes('total_in_package')) {
              const limit = sql.includes('LIMIT $') ? Number(values[values.length - 2] ?? 25) : 25;
              const offset = sql.includes('LIMIT $') ? Number(values[values.length - 1] ?? 0) : 0;
              const sliced = filteredQ.slice(offset, offset + limit);
              return {
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
                rows: [
                  {
                    total_in_package: questions.length,
                    active_question_count: questions.filter((q) => q.status === 'AKTIF').length,
                    inactive_question_count: questions.filter((q) => q.status !== 'AKTIF').length,
                    max_urutan: questions.length,
                    filtered_total: filteredQ.length,
                    ...(sql.includes('rows_json') ? { rows_json: sliced } : {}),
                  } as unknown as R,
                ],
              };
            }
            const limit = Number(values[values.length - 2] ?? 25);
            const offset = Number(values[values.length - 1] ?? 0);
            const sliced = filteredQ.slice(offset, offset + limit);
            return { command: 'SELECT', rowCount: sliced.length, oid: 0, fields: [], rows: sliced as unknown as R[] };
          }

          return { command: 'SELECT', rowCount: 0, oid: 0, fields: [], rows: [] };
        },
      };
    },
  };

  return { pool, rpcCountCalls, capturedQueries };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
});

describe('Admin Server-Side Catalog Pagination (PERF-05, PERF-06, PERF-20)', () => {
  it('escapes ILIKE wildcards properly and validates query params strictly', async () => {
    expect(escapeIlikePattern('50%_test\\1')).toBe('50\\%\\_test\\\\1');
    const cfg = makeCfg();
    const { pool } = makeCatalogPool();
    const app = await buildApp({ config: cfg, pool, realtime: { notifications: false } });
    closers.push(() => app.close());

    const admTok = signTok(cfg, 'ADMIN', UUID_ADM);
    const badPkg = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_PACKAGES_PATH}?page=0&extra=1`,
      headers: { authorization: `Bearer ${admTok}` },
    });
    expect(badPkg.statusCode).toBe(400);

    const missingPaket = await app.inject({
      method: 'GET',
      url: ADMIN_CATALOG_QUESTIONS_PATH,
      headers: { authorization: `Bearer ${admTok}` },
    });
    expect(missingPaket.statusCode).toBe(400);
  });

  it('rejects SISWA, PENGAWAS, mustChangePassword, simulation tokens, and unauthorized GURU packages (403)', async () => {
    const cfg = makeCfg();
    const { pool } = makeCatalogPool({ denyTeacherQuestionRpc: true });
    const app = await buildApp({ config: cfg, pool, realtime: { notifications: false } });
    closers.push(() => app.close());

    for (const [role, id] of [
      ['SISWA', UUID_SIS],
      ['PENGAWAS', UUID_PRW],
    ] as const) {
      const tok = signTok(cfg, role, id);
      const resPkg = await app.inject({
        method: 'GET',
        url: ADMIN_CATALOG_PACKAGES_PATH,
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(resPkg.statusCode).toBe(403);
      const resQ = await app.inject({
        method: 'GET',
        url: `${ADMIN_CATALOG_QUESTIONS_PATH}?paketId=PKT-0001`,
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(resQ.statusCode).toBe(403);
    }

    const mustChangeTok = signTok(cfg, 'ADMIN', UUID_MUST_CHANGE);
    const resMc = await app.inject({
      method: 'GET',
      url: ADMIN_CATALOG_PACKAGES_PATH,
      headers: { authorization: `Bearer ${mustChangeTok}` },
    });
    expect(resMc.statusCode).toBe(403);

    const simTok = signTok(cfg, 'ADMIN', UUID_ADM, 'SIMULATION');
    const resSim = await app.inject({
      method: 'GET',
      url: ADMIN_CATALOG_PACKAGES_PATH,
      headers: { authorization: `Bearer ${simTok}` },
    });
    expect(resSim.statusCode).toBe(403);

    const guruTok = signTok(cfg, 'GURU', UUID_GRU);
    const deniedQ = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_QUESTIONS_PATH}?paketId=PKT-0002`,
      headers: { authorization: `Bearer ${guruTok}` },
    });
    expect(deniedQ.statusCode).toBe(403);
    expect(deniedQ.json().code).toBe('42501');
  });

  it('paginates >1000 packages on the server, applies period_id before LIMIT/OFFSET, and calls count RPCs only for active page rows', async () => {
    const cfg = makeCfg();
    const { pool, rpcCountCalls } = makeCatalogPool();
    const app = await buildApp({ config: cfg, pool, realtime: { notifications: false } });
    closers.push(() => app.close());

    const admTok = signTok(cfg, 'ADMIN', UUID_ADM);
    const tp = '00-abcdef1234567890abcdef1234567890-1234567890abcdef-01';

    // Page 42 of 1050 active packages (excluding 100 legacy-period rows BEFORE pagination!)
    const page42Res = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_PACKAGES_PATH}?page=42&pageSize=25`,
      headers: { authorization: `Bearer ${admTok}`, traceparent: tp },
    });
    expect(page42Res.statusCode).toBe(200);
    expect(page42Res.headers.traceparent).toMatch(/^00-abcdef1234567890abcdef1234567890-/);
    const p42Body = page42Res.json();
    expect(p42Body.totalCount).toBe(1050);
    expect(p42Body.totalPages).toBe(42);
    expect(p42Body.rows).toHaveLength(25);
    expect(p42Body.rows[0].paket_id).toBe('PKT-1026');
    expect(p42Body.rows[24].paket_id).toBe('PKT-1050');
    expect(p42Body.facets.totalForGradeTabs).toBe(1050);
    expect(p42Body.facets.distinctMapel).toEqual(['INFORMATIKA', 'MATEMATIKA']);
    // Only the 25 active-page IDs were sent to the count RPC (never >500)
    expect(rpcCountCalls).toEqual([25]);

    // Wildcard literal search '50%_' matches only row 501 ('Paket Khusus 50%_Underscore'), not all rows
    const escRes = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_PACKAGES_PATH}?search=${encodeURIComponent('50%_')}`,
      headers: { authorization: `Bearer ${admTok}` },
    });
    expect(escRes.statusCode).toBe(200);
    expect(escRes.json().totalCount).toBe(1);
    expect(escRes.json().rows[0].paket_id).toBe('PKT-0501');

    // GURU scope only sees 525 INFORMATIKA active packages (half of 1050), before LIMIT/OFFSET
    const guruTok = signTok(cfg, 'GURU', UUID_GRU);
    const guruRes = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_PACKAGES_PATH}?page=21&pageSize=25`,
      headers: { authorization: `Bearer ${guruTok}` },
    });
    expect(guruRes.statusCode).toBe(200);
    expect(guruRes.json().totalCount).toBe(525);
    expect(guruRes.json().rows).toHaveLength(25);
    expect(guruRes.json().rows.every((r: { mapel: string }) => r.mapel === 'INFORMATIKA')).toBe(true);
  });

  it('paginates >1000 questions via rpc_admin_list_questions with exact summary counts beyond 1000', async () => {
    const cfg = makeCfg();
    const { pool } = makeCatalogPool();
    const app = await buildApp({ config: cfg, pool, realtime: { notifications: false } });
    closers.push(() => app.close());

    const admTok = signTok(cfg, 'ADMIN', UUID_ADM);
    const res = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_QUESTIONS_PATH}?paketId=PKT-0001&page=43&pageSize=25`,
      headers: { authorization: `Bearer ${admTok}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({
      totalInPackage: 1060,
      activeQuestionCount: 1000,
      inactiveQuestionCount: 60,
      maxUrutan: 1060,
    });
    expect(body.totalCount).toBe(1060);
    expect(body.totalPages).toBe(43);
    expect(body.rows).toHaveLength(10);
    expect(body.rows[0].id_soal).toBe('Q-1051');
    expect(body.rows[9].id_soal).toBe('Q-1060');
  });
});
