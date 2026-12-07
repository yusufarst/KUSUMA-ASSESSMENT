import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply } from 'fastify';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { AuthenticatedContext } from '../src/auth/service.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import {
  ADMIN_CATALOG_QUESTIONS_PATH,
} from '../src/catalog/routes.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { mapPgErrorToGatewayReply, resolveExamRejectionHttpStatus } from '../src/gateway/errors.js';
import { DENIED_RPCS, RPC_REGISTRY, sanitizeRpcAuditSummary } from '../src/gateway/rpcRegistry.js';
import { RealtimeHub, type SseSink } from '../src/realtime/hub.js';

const REPO_ROOT = path.resolve(process.cwd(), '../..');
const PATH_0026 = path.join(
  REPO_ROOT,
  'apps/server/db/standalone-migrations/0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql'
);

const UUID_ADM_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADM_2 = '11111111-1111-4111-8111-222222222222';
const UUID_GURU = '22222222-2222-4222-8222-222222222222';
const UUID_ATT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeCfg(): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_wave3',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_TRUST_PROXY_HOPS: '1',
  });
}

function signTok(cfg: ServerConfig, role: ApprovedAppRole, userId: string): string {
  return signAccessToken(
    {
      userId,
      sessionId: userId,
      sessionVersion: 1,
      authVersion: 1,
      appRole: role,
      accountEnv: 'OFFICIAL',
    },
    cfg.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

function makeAuthCtx(sessionId: string, role: ApprovedAppRole): AuthenticatedContext {
  return {
    session: {
      userId: `uid-${sessionId}`,
      sessionId,
      role,
      linkedEntityId: sessionId,
      displayName: `User ${sessionId}`,
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      isTeacher: role === 'GURU',
      isProctor: role === 'PENGAWAS',
      assignedMapel: [],
      accountEnv: 'OFFICIAL',
      authVersion: 1,
      sessionVersion: 1,
      lastReauthAt: null,
      deviceId: 'dev-w3',
      clientType: 'WEB_BROWSER',
    },
    claimContext: {
      userId: `uid-${sessionId}`,
      sessionId,
      authVersion: 1,
      sessionVersion: 1,
      accountEnv: 'OFFICIAL',
    },
  };
}

function makeFakeSink(): { sink: SseSink; chunks: string[] } {
  const chunks: string[] = [];
  let closed = false;
  return {
    chunks,
    sink: {
      write(chunk: string) {
        if (closed) return false;
        chunks.push(chunk);
        return true;
      },
      end() {
        closed = true;
      },
      isClosed: () => closed,
      onDrain() {
        // noop
      },
    },
  };
}

function makeFakeReply() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string> = {};
  const reply = {
    code(code: number) {
      statusCode = code;
      return reply;
    },
    header(k: string, v: string) {
      headers[k.toLowerCase()] = v;
      return reply;
    },
    send(payload: unknown) {
      body = payload;
      return reply;
    },
  } as unknown as FastifyReply;
  return {
    reply,
    getResult: () => ({ statusCode, body: body as Record<string, unknown>, headers }),
  };
}

function makeWave3CatalogPool(): {
  pool: AuthDbPool;
  capturedQueries: Array<{ sql: string; values: unknown[] }>;
} {
  const capturedQueries: Array<{ sql: string; values: unknown[] }> = [];
  const pool: AuthDbPool = {
    totalCount: 0,
    idleCount: 0,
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
          if (
            t === 'BEGIN' ||
            t === 'COMMIT' ||
            t === 'ROLLBACK' ||
            t === 'SAVEPOINT sl10_qbank_audit' ||
            t === 'RELEASE SAVEPOINT sl10_qbank_audit' ||
            t === 'ROLLBACK TO SAVEPOINT sl10_qbank_audit'
          ) {
            return { command: t, rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (
            t === 'DISCARD ALL' ||
            t === 'RESET ROLE' ||
            t.startsWith('RESET ALL') ||
            t.startsWith('SET LOCAL') ||
            sql.includes('set_config(')
          ) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const parsed = JSON.parse(String(values[0] ?? '{}')) as { session_id?: string };
            const sid = parsed.session_id ?? '';
            currentRole = sid === UUID_GURU ? 'GURU' : 'ADMIN';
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
                    role: currentRole,
                    linked_entity_id: currentRole,
                    display_name: currentRole,
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: currentRole === 'GURU',
                    is_proctor: false,
                    assigned_mapel: currentRole === 'GURU' ? ['MATEMATIKA'] : [],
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

          if (sql.includes('rpc_admin_list_questions')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  total_in_package: 2,
                  active_question_count: 2,
                  inactive_question_count: 0,
                  max_urutan: 2,
                  filtered_total: 2,
                  rows_json: [
                    {
                      id: 'q1',
                      paket_id: 'PKT-MTK-1',
                      id_soal: 'SOAL-01',
                      urutan: 1,
                      jenis_soal: 'PG',
                      pertanyaan_html: '<p>2 + 2 = ?</p>',
                      kunci_jawaban: 'A',
                      poin: 1,
                      status: 'AKTIF',
                      media_keys: [],
                    },
                  ],
                } as unknown as R,
              ],
            };
          }

          if (sql.includes('FROM public.question_packages qp') && sql.includes('AS authorized')) {
            const paket = String(values[0] ?? '');
            const mapel = paket === 'PKT-BIO-1' ? 'BIOLOGI' : 'MATEMATIKA';
            const authorized = currentRole === 'ADMIN' || mapel === 'MATEMATIKA';
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  paket_id: paket,
                  mapel,
                  authorized,
                  server_now: '2026-12-07T08:00:00.000Z',
                } as unknown as R,
              ],
            };
          }

          if (sql.includes('FROM public.question_packages qp')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  id: 'pkg-1',
                  paket_id: String(values[0] ?? 'PKT-MTK-1'),
                  nama_paket: 'Matematika XII',
                  mapel: 'MATEMATIKA',
                  deskripsi: '',
                  durasi_menit: 90,
                  mode_default: 'OFFICIAL',
                  show_score_after_submit: false,
                  allow_practice_review: false,
                  status: 'AKTIF',
                } as unknown as R,
              ],
            };
          }

          if (sql.includes('rpc_package_attempt_summary')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ paket_id: 'PKT-MTK-1', active_attempt_count: 1, total_attempt_count: 10 } as unknown as R],
            };
          }

          return { command: 'SELECT', rowCount: 0, oid: 0, fields: [], rows: [] };
        },
      };
    },
  };
  return { pool, capturedQueries };
}

describe('SL10 RC8 Wave 3 — Proctoring Governance, Realtime Drain/Reserve & Question Bank Guard', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  it('registers migration 0026 cleanly at seqNo 46 and satisfies SQL hygiene & F12/F13/F14/#057/#097 invariants', () => {
    const buf = fs.readFileSync(PATH_0026);
    const txt = buf.toString('utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();

    const entry46 = APPROVED_MIGRATION_MANIFEST.find((m) => m.seqNo === 46);
    expect(entry46).toBeDefined();
    expect(entry46?.migrationName).toBe('0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql');
    expect(entry46?.byteSize).toBe(buf.length);
    expect(entry46?.sha256).toBe(sha256);

    expect(/[^\x00-\x7F]/.test(txt)).toBe(false);
    expect(txt.includes('\r')).toBe(false);
    expect(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i.test(txt)).toBe(false);
    expect(/(?:^|\n)\s*(?:BEGIN|COMMIT)\s*;/i.test(txt)).toBe(false);

    // Overloaded arities dropped before replacement
    expect(txt).toContain('DROP FUNCTION IF EXISTS public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT);');
    expect(txt).toContain('DROP FUNCTION IF EXISTS public.rpc_issue_proctor_token(UUID, TEXT, INT);');
    expect(txt).toContain('DROP FUNCTION IF EXISTS public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT);');

    // F13: question_seed excluded from rpc_start_official_exam definition
    const startBlock = txt.slice(
      txt.indexOf('CREATE OR REPLACE FUNCTION public.rpc_start_official_exam('),
      txt.indexOf('GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(')
    );
    expect(startBlock).not.toContain("'question_seed'");
    expect(startBlock).toContain('ATTENDANCE_REQUIRED_FOR_ADMISSION');
    expect(startBlock).toContain('SESSION_TOKEN_EXPIRED');

    // F12: masked score counts & receipt code
    expect(txt).toContain("'jumlah_benar', CASE WHEN v_show_score");
    expect(txt).toContain("'receipt_verification_code'");
    expect(txt).toContain('OFFICIAL_EXAM_REUSE_BLOCKED');

    // #057, #058, #097 & qbank helper
    expect(txt).toContain('APPEND_ONLY_EVIDENCE_PROTECTED');
    expect(txt).toContain('UNLOCK_REASON_REQUIRED');
    expect(txt).toContain('MINUTES_FINALIZED_LOCKED');
    expect(txt).toContain('CREATE OR REPLACE FUNCTION public._sl10_record_qbank_access_audit(');
  });

  it('RealtimeHub drains >5 consecutive batches via hasMore without fallback timer stall and reserves staff slots', async () => {
    let fetchCount = 0;
    const hub = new RealtimeHub({
      maxStreams: 20,
      reservedStaffStreams: 3,
      maxStreamsPerSession: 2,
      maxBatchesPerWake: 5,
      fallbackFetchMs: 120_000,
      fetcher: async ({ cursor }) => {
        fetchCount += 1;
        const seq = cursor === 'HEAD' || cursor === '0:0' ? 1 : Number(cursor.split(':')[0]) + 1;
        const hasMore = seq <= 6;
        return {
          events: [
            {
              id: `e-${seq}`,
              cursor: `${seq}:0`,
              channel: 'exam_session:S1:R1',
              event_name: 'HEARTBEAT',
              payload: { seq },
              created_at: '2026-12-07T08:00:00Z',
            },
          ],
          nextCursor: `${seq}:0`,
          hasMore,
          resyncRequired: false,
        };
      },
    });
    closers.push(() => hub.close());

    const sink1 = makeFakeSink();
    const id1 = hub.attach({
      authCtx: makeAuthCtx('stu-0', 'SISWA'),
      channel: 'exam_session:S1:R1',
      cursor: '0:0',
      sink: sink1.sink,
    });
    hub.wakeStream(id1);

    await new Promise((r) => setTimeout(r, 80));
    expect(fetchCount).toBe(7);
    expect(sink1.chunks.filter((c) => c.includes('event: HEARTBEAT')).length).toBe(7);

    // Fill slots 2..17 with SISWA (total 17 = 20 - 3 reserved staff slots)
    for (let i = 1; i < 17; i += 1) {
      hub.attach({
        authCtx: makeAuthCtx(`stu-${i}`, 'SISWA'),
        channel: 'exam_session:S1:R1',
        cursor: '10:0',
        sink: makeFakeSink().sink,
      });
    }

    // 18th SISWA blocked at student cap
    expect(() =>
      hub.attach({
        authCtx: makeAuthCtx('stu-overflow', 'SISWA'),
        channel: 'exam_session:S1:R1',
        cursor: '10:0',
        sink: makeFakeSink().sink,
      })
    ).toThrow(expect.objectContaining({ code: 'REALTIME_CAPACITY_REACHED', statusCode: 503 }));

    // PENGAWAS & ADMIN still admitted in the 3 reserved staff slots
    for (const [idx, role] of (
      [
        [1, 'PENGAWAS'],
        [2, 'ADMIN'],
        [3, 'PENGAWAS'],
      ] as const
    )) {
      expect(() =>
        hub.attach({
          authCtx: makeAuthCtx(`staff-${idx}`, role),
          channel: 'exam_session:S1:R1',
          cursor: '10:0',
          sink: makeFakeSink().sink,
        })
      ).not.toThrow();
    }

    // 21st stream (even ADMIN) hits hard cap maxStreams=20
    expect(() =>
      hub.attach({
        authCtx: makeAuthCtx('admin-overflow', 'ADMIN'),
        channel: 'exam_session:S1:R1',
        cursor: '10:0',
        sink: makeFakeSink().sink,
      })
    ).toThrow(expect.objectContaining({ code: 'REALTIME_CAPACITY_REACHED', statusCode: 503 }));
  });

  it('registers all 16 0026 RPCs, hardens confirmation/reauth policies, preserves unlock Zod compatibility, and strips secrets', () => {
    const newRpcs = [
      'rpc_append_room_minutes_addendum',
      'rpc_send_directed_warning',
      'rpc_student_request_help',
      'rpc_staff_acknowledge_help_request',
      'rpc_staff_set_inspection_hold',
      'rpc_staff_record_flag_review',
      'rpc_staff_manage_accommodation',
      'rpc_staff_verify_submission_receipt',
      'rpc_admin_create_audit_checkpoint',
      'rpc_admin_verify_audit_checkpoints',
      'rpc_staff_issue_attendance_qr',
      'rpc_staff_verify_attendance_qr',
      'rpc_admin_rotate_session_token_v2',
      'rpc_staff_list_attempt_timeline',
      'rpc_get_room_bap_draft',
      'rpc_admin_get_flagged_escalations',
    ] as const;
    for (const name of newRpcs) {
      expect(RPC_REGISTRY[name], name).toBeDefined();
    }

    // ACX confirmations hardened on room operations
    for (const name of [
      'rpc_admin_assign_physical_room_proctor',
      'rpc_upsert_room_attendance',
      'rpc_upsert_room_incident',
    ] as const) {
      expect(
        RPC_REGISTRY[name]?.resolveAcxPolicy({ p_sesi_id: 'S1', p_ruang_id: 'R1' }).requiresConfirmationForStaff,
        name
      ).toBe(true);
    }

    // Dynamic requiresReauth on flag review & accommodations & token rotation
    const flagReview = RPC_REGISTRY.rpc_staff_record_flag_review!;
    expect(flagReview.resolveAcxPolicy({ p_decision_type: 'INSPECTION_NOTE' }).requiresReauth).toBe(false);
    expect(flagReview.resolveAcxPolicy({ p_decision_type: 'FLAG_REVERSED_FALSE_POSITIVE' }).requiresReauth).toBe(true);
    expect(flagReview.resolveAcxPolicy({ p_decision_type: 'EMERGENCY_EXCEPTION' }).requiresReauth).toBe(true);

    const accom = RPC_REGISTRY.rpc_staff_manage_accommodation!;
    expect(accom.resolveAcxPolicy({ p_fullscreen_exempt: false }).requiresReauth).toBe(false);
    expect(accom.resolveAcxPolicy({ p_fullscreen_exempt: true }).requiresReauth).toBe(true);

    expect(
      RPC_REGISTRY.rpc_admin_rotate_session_token_v2!.resolveAcxPolicy({}).requiresReauth
    ).toBe(true);

    // Backwards compatibility on SL6/token unlock schemas (optional p_reason_code/note in Zod)
    expect(
      RPC_REGISTRY.rpc_sl6_issue_exam_unlock!.paramsSchema.safeParse({
        p_attempt_id: UUID_ATT,
        p_purpose: 'reentry',
      }).success
    ).toBe(true);
    expect(
      RPC_REGISTRY.rpc_sl6_issue_exam_unlock!.paramsSchema.safeParse({
        p_attempt_id: UUID_ATT,
        p_purpose: 'VIOLATION',
        p_reason_code: 'GLITCH',
        p_reason_note: 'Browser freeze verified',
      }).success
    ).toBe(true);
    expect(
      RPC_REGISTRY.rpc_issue_proctor_token!.paramsSchema.safeParse({
        p_attempt_id: UUID_ATT,
        p_purpose: 'REENTRY',
      }).success
    ).toBe(true);

    // Secret redaction in audit summary
    const rotSummary = sanitizeRpcAuditSummary(
      RPC_REGISTRY.rpc_admin_rotate_session_token_v2!,
      { p_sesi_id: 'S1', p_new_token: 'SECRET99' },
      { ok: true, sesi_id: 'S1', token_ttl_seconds: 600 }
    );
    expect(JSON.stringify(rotSummary)).not.toContain('SECRET99');

    const qrSummary = sanitizeRpcAuditSummary(
      RPC_REGISTRY.rpc_staff_issue_attendance_qr!,
      { p_sesi_id: 'S1', p_peserta_id: 'P1' },
      { qr_payload: 'RAW-QR-SECRET', active_qr_hash: 'h', sesi_id: 'S1', peserta_id: 'P1' }
    );
    expect(JSON.stringify(qrSummary)).not.toContain('RAW-QR-SECRET');

    expect(DENIED_RPCS._sl10_validate_unlock_reason?.category).toBe('INTERNAL_ONLY');
    expect(DENIED_RPCS._sl10_record_qbank_access_audit?.category).toBe('INTERNAL_ONLY');
  });

  it('maps 0026 PostgreSQL prefixes and rejection codes to exact HTTP statuses', () => {
    const cases: Array<[string, string, number, string]> = [
      ['42501', 'MINUTES_FINALIZED_LOCKED: Terkunci.', 409, 'MINUTES_FINALIZED_LOCKED'],
      ['42501', 'ATTENDANCE_REQUIRED_FOR_ADMISSION: Belum hadir.', 403, 'ATTENDANCE_REQUIRED_FOR_ADMISSION'],
      ['42501', 'SESSION_TOKEN_EXPIRED: Token kedaluwarsa.', 403, 'SESSION_TOKEN_EXPIRED'],
      ['42501', 'APPEND_ONLY_EVIDENCE_PROTECTED: Kekal.', 403, 'APPEND_ONLY_EVIDENCE_PROTECTED'],
      ['42501', 'OFFICIAL_EXAM_REUSE_BLOCKED: Dipakai jadwal resmi.', 403, 'OFFICIAL_EXAM_REUSE_BLOCKED'],
      ['22023', 'UNLOCK_REASON_REQUIRED: Pilih alasan.', 400, 'UNLOCK_REASON_REQUIRED'],
    ];
    for (const [pgCode, pgMsg, expectedStatus, expectedError] of cases) {
      const fake = makeFakeReply();
      mapPgErrorToGatewayReply(Object.assign(new Error(pgMsg), { code: pgCode }), fake.reply, 'req-1');
      const out = fake.getResult();
      expect(out.statusCode, pgMsg).toBe(expectedStatus);
      expect(out.body.error, pgMsg).toBe(expectedError);
    }

    expect(resolveExamRejectionHttpStatus('HELP_REQUEST_COOLDOWN')).toBe(429);
    expect(resolveExamRejectionHttpStatus('EXPORT_QUOTA_EXCEEDED')).toBe(429);
    expect(resolveExamRejectionHttpStatus('INSPECTION_HOLD_ACTIVE')).toBe(409);
    expect(resolveExamRejectionHttpStatus('MINUTES_FINALIZED_LOCKED')).toBe(409);
  });

  it('executes rpc_admin_list_questions only once per catalog GET, logs SENSITIVE_READ, and enforces export-intent scope & 20/15m quota', async () => {
    const cfg = makeCfg();
    const { pool, capturedQueries } = makeWave3CatalogPool();
    const app = await buildApp({ config: cfg, pool, realtime: { notifications: false } });
    closers.push(() => app.close());

    const adm1Tok = signTok(cfg, 'ADMIN', UUID_ADM_1);
    const adm2Tok = signTok(cfg, 'ADMIN', UUID_ADM_2);
    const guruTok = signTok(cfg, 'GURU', UUID_GURU);

    const listRes = await app.inject({
      method: 'GET',
      url: `${ADMIN_CATALOG_QUESTIONS_PATH}?paketId=PKT-MTK-1&page=1&pageSize=25`,
      headers: { authorization: `Bearer ${adm1Tok}` },
    });
    expect(listRes.statusCode).toBe(200);
    const qListCalls = capturedQueries.filter((q) => q.sql.includes('rpc_admin_list_questions'));
    expect(qListCalls).toHaveLength(1);
    const readAuditCalls = capturedQueries.filter(
      (q) => q.sql.includes('_sl10_record_qbank_access_audit') && q.values[2] === 'SENSITIVE_READ'
    );
    expect(readAuditCalls).toHaveLength(1);

    // GURU denied out-of-scope export-intent (403) without consuming quota
    const guruDeny = await app.inject({
      method: 'POST',
      url: '/api/admin/catalog/packages/PKT-BIO-1/export-intent',
      headers: { authorization: `Bearer ${guruTok}` },
      payload: { format: 'CSV', itemCount: 10 },
    });
    expect(guruDeny.statusCode).toBe(403);

    // ADMIN 1 completes 20 exports, 21st returns 429 EXPORT_QUOTA_EXCEEDED + Retry-After
    for (let i = 1; i <= 20; i += 1) {
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/admin/catalog/packages/PKT-MTK-1/export-intent',
        headers: { authorization: `Bearer ${adm1Tok}` },
        payload: { format: 'CSV', itemCount: 40, reason: `Batch ${i}` },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().remainingQuota).toBe(20 - i);
    }

    const throttled = await app.inject({
      method: 'POST',
      url: '/api/admin/catalog/packages/PKT-MTK-1/export-intent',
      headers: { authorization: `Bearer ${adm1Tok}` },
      payload: { format: 'CSV', itemCount: 40 },
    });
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json().error).toBe('EXPORT_QUOTA_EXCEEDED');
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // ADMIN 2 still has fresh independent quota
    const adm2Ok = await app.inject({
      method: 'POST',
      url: '/api/admin/catalog/packages/PKT-MTK-1/export-intent',
      headers: { authorization: `Bearer ${adm2Tok}` },
      payload: { format: 'PDF', itemCount: 40 },
    });
    expect(adm2Ok.statusCode).toBe(200);
    expect(adm2Ok.json().remainingQuota).toBe(19);
  });
});
