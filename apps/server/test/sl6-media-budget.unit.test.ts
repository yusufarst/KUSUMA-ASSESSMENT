import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createAuthService, type AuthService, type AuthenticatedContext } from '../src/auth/service.js';
import type { AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv } from '../src/config/env.js';
import { LocalMediaStore } from '../src/media/localStore.js';
import {
  EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES,
  EXAM_MEDIA_STANDARD_MAX_BYTES,
  MAX_EXAM_MEDIA_BYTES,
  decodeStrictBase64,
  normalizeExceptionalReason,
  resolveExamMediaBudget,
  validateExamMediaContent,
} from '../src/media/objectKey.js';
import { MEDIA_UPLOAD_BODY_LIMIT_BYTES, SL5_MEDIA_CLIENT_CONTRACT } from '../src/media/routes.js';

/**
 * SL6 — owner-approved media performance budget for NEW uploads, enforced server-side
 * (1 KiB = 1,024 bytes; ordinary <= 300 KiB = 307,200 bytes; exceptional <= 500 KiB = 512,000 bytes).
 * Database-free: the PostgreSQL side (DB CHECK <= 2,097,152 for historical objects, subject preflight) is unchanged.
 */
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const REASON = 'Peta detail wilayah harus tetap terbaca oleh siswa';

/** Valid PNG header (800x600) padded with zero bytes to an exact total size. */
function pngOfSize(total: number): Uint8Array {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(800, 16);
  b.writeUInt32BE(600, 20);
  Buffer.from([8, 6, 0, 0, 0]).copy(b, 24);
  return new Uint8Array(Buffer.concat([b, Buffer.alloc(Math.max(0, total - 33))]));
}

describe('SL6 media budget — exact byte boundaries (pure decision)', () => {
  it('uses binary units and keeps the historical 2 MiB storage ceiling separate', () => {
    expect(EXAM_MEDIA_STANDARD_MAX_BYTES).toBe(307_200);
    expect(EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES).toBe(512_000);
    expect(MAX_EXAM_MEDIA_BYTES).toBe(2_097_152);
    const sql09 = fs.readFileSync(path.join(serverRoot, 'db/standalone-migrations/0009_sl5_media_storage_and_realtime_contracts.sql'), 'utf8');
    expect(sql09).toContain('size_bytes         INT NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152)');
  });

  it('STANDARD accepts 307,200 bytes and rejects 307,201 bytes with a precise 413', () => {
    expect(resolveExamMediaBudget({ requestedBudget: undefined, exceptionalReason: null, sizeBytes: 307_200, role: 'GURU' })).toEqual({
      ok: true,
      budget: 'STANDARD',
      limitBytes: 307_200,
      exceptionalReason: null,
    });
    expect(resolveExamMediaBudget({ requestedBudget: 'STANDARD', exceptionalReason: null, sizeBytes: 307_201, role: 'ADMIN' })).toMatchObject({
      ok: false,
      status: 413,
      code: 'MEDIA_BUDGET_EXCEEDED',
      details: { sizeBytes: 307_201, limitBytes: 307_200, exceptionalAvailable: true },
    });
  });

  it('EXCEPTIONAL accepts exactly 512,000 bytes with a justification and rejects 512,001 bytes for every budget', () => {
    expect(resolveExamMediaBudget({ requestedBudget: 'EXCEPTIONAL', exceptionalReason: REASON, sizeBytes: 512_000, role: 'GURU' })).toEqual({
      ok: true,
      budget: 'EXCEPTIONAL',
      limitBytes: 512_000,
      exceptionalReason: REASON,
    });
    for (const budget of ['STANDARD', 'EXCEPTIONAL']) {
      expect(resolveExamMediaBudget({ requestedBudget: budget, exceptionalReason: REASON, sizeBytes: 512_001, role: 'ADMIN' })).toMatchObject({
        ok: false,
        status: 413,
        code: 'MEDIA_ABSOLUTE_LIMIT_EXCEEDED',
      });
    }
  });

  it('exceptional media is restricted to ADMIN/GURU and requires a bounded, markup-free justification', () => {
    expect(resolveExamMediaBudget({ requestedBudget: 'EXCEPTIONAL', exceptionalReason: REASON, sizeBytes: 400_000, role: 'PENGAWAS' })).toMatchObject({
      ok: false,
      status: 403,
      code: 'EXCEPTIONAL_MEDIA_ROLE_FORBIDDEN',
    });
    expect(resolveExamMediaBudget({ requestedBudget: 'EXCEPTIONAL', exceptionalReason: 'terlalu', sizeBytes: 400_000, role: 'GURU' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'EXCEPTIONAL_MEDIA_REASON_REQUIRED',
    });
    expect(resolveExamMediaBudget({ requestedBudget: 'EXCEPTIONAL', exceptionalReason: 'x'.repeat(301), sizeBytes: 400_000, role: 'GURU' })).toMatchObject({
      ok: false,
      code: 'EXCEPTIONAL_MEDIA_REASON_REQUIRED',
    });
    expect(normalizeExceptionalReason('  <script>grafik\n\tdetail</script>  ')).toBe('script grafik detail /script');
    expect(resolveExamMediaBudget({ requestedBudget: 'HUGE', exceptionalReason: REASON, sizeBytes: 10, role: 'ADMIN' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'INVALID_MEDIA_BUDGET',
    });
    expect(resolveExamMediaBudget({ requestedBudget: 'STANDARD', exceptionalReason: null, sizeBytes: 0, role: 'ADMIN' })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
  });

  it('content validation honours the decided limit and decoding stays bounded', () => {
    expect(validateExamMediaContent({ bytes: pngOfSize(307_200), maxBytes: 307_200 })).toMatchObject({ ok: true, sizeBytes: 307_200 });
    expect(validateExamMediaContent({ bytes: pngOfSize(307_201), maxBytes: 307_200 })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
    expect(validateExamMediaContent({ bytes: pngOfSize(512_000) })).toMatchObject({ ok: true });
    expect(validateExamMediaContent({ bytes: pngOfSize(512_001) })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
    // A caller cannot raise the limit above the historical storage ceiling.
    expect(validateExamMediaContent({ bytes: new Uint8Array(MAX_EXAM_MEDIA_BYTES + 1), maxBytes: 10 * 1024 * 1024 })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
    const b64 = Buffer.from(pngOfSize(1000)).toString('base64');
    expect(decodeStrictBase64(b64, 999)).toBeNull();
    expect(decodeStrictBase64(b64, 1000)?.length).toBe(1000);
  });

  it('client contract, JSON contracts and the Nginx reference agree with the enforced limits', () => {
    expect(SL5_MEDIA_CLIENT_CONTRACT).toMatchObject({ maxImageBytes: 512_000, standardImageBytes: 307_200, budgetField: 'media_budget', exceptionalReasonField: 'exceptional_reason' });
    expect([...SL5_MEDIA_CLIENT_CONTRACT.exceptionalRoles]).toEqual(['ADMIN', 'GURU']);
    const maxEnvelope = Math.ceil(512_000 / 3) * 4 + 4096;
    expect(MEDIA_UPLOAD_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(maxEnvelope);
    expect(MEDIA_UPLOAD_BODY_LIMIT_BYTES).toBeLessThan(1024 * 1024);
    const c5 = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8'));
    const c33 = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-f33-media-storage-proxy-configuration-contract.json'), 'utf8'));
    expect(c5.media).toMatchObject({ maxImageBytes: 512_000, standardImageBytes: 307_200, historicalStoredObjectMaxBytes: 2_097_152, uploadBodyLimitBytes: MEDIA_UPLOAD_BODY_LIMIT_BYTES });
    expect(c33.limits).toMatchObject({ maxImageBytes: 512_000, standardImageBytes: 307_200, uploadBodyLimitBytes: MEDIA_UPLOAD_BODY_LIMIT_BYTES });
    const nginx = fs.readFileSync(path.join(serverRoot, 'deploy/nginx/mas-v4-sl5-media-and-realtime.conf.example'), 'utf8');
    // Nginx is only an outer bound (installed in SL9); the Node body limit is the real gate and must fit inside it.
    expect(nginx).toContain('client_max_body_size 4m;');
    expect(c33.nginx.requiredDirectives).toContain('client_max_body_size 4m;');
    expect(MEDIA_UPLOAD_BODY_LIMIT_BYTES).toBeLessThan(4 * 1024 * 1024);
  });
});

describe('SL6 media budget — enforced by the upload route before authorization side effects', () => {
  const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-sl6-media-'));
  const config = validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'Unit-Test-Runtime-Password-9f3a',
    MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
    MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
    MAS_BOOTSTRAP_SECRET: 'DISABLED',
    MAS_MEDIA_ROOT: mediaRoot,
  });
  const ctxFor = (role: 'GURU' | 'ADMIN' | 'PENGAWAS'): AuthenticatedContext =>
    ({
      session: { userId: `u-${role}`, sessionId: `s-${role}`, role, linkedEntityId: `${role}-1`, displayName: role, mustChangePassword: false, credentialState: 'ACTIVE', isTeacher: role === 'GURU', isProctor: role === 'PENGAWAS', assignedMapel: role === 'GURU' ? ['GEO'] : [], accountEnv: 'OFFICIAL', authVersion: 1, sessionVersion: 1, lastReauthAt: null, deviceId: 'd', clientType: 'WEB_BROWSER' },
      claimContext: { userId: `u-${role}`, sessionId: `s-${role}`, authVersion: 1, sessionVersion: 1, accountEnv: 'OFFICIAL' },
    }) as unknown as AuthenticatedContext;

  const log: string[] = [];
  const pool = {
    async connect(): Promise<AuthPoolClient> {
      return {
        async query(q: unknown, values?: unknown[]) {
          const sqlText = typeof q === 'string' ? q : String((q as { text?: string }).text ?? '');
          const ok = { rows: [], command: 'OK', rowCount: 0, oid: 0, fields: [] };
          const tag = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DISCARD)\b/i.exec(sqlText);
          if (tag) return { ...ok, command: tag[1]!.toUpperCase() } as never;
          if (sqlText.includes('SET LOCAL') || sqlText.includes('set_config(') || sqlText.includes('RESET ROLE')) return { ...ok, command: 'SET' } as never;
          if (sqlText.includes('auth.rpc_internal_verify_session_and_credentials')) {
            const uid = String((JSON.parse(String(values?.[0] ?? '{}')) as { user_id?: string }).user_id ?? '');
            const role = uid === 'u-ADMIN' ? 'ADMIN' : uid === 'u-PENGAWAS' ? 'PENGAWAS' : 'GURU';
            return {
              ...ok,
              rows: [{ result: { valid: true, user_id: uid, session_id: `s-${role}`, role, linked_entity_id: `${role}-1`, display_name: role, must_change_password: false, credential_state: 'ACTIVE', is_teacher: role === 'GURU', is_proctor: role === 'PENGAWAS', assigned_mapel: role === 'GURU' ? ['GEO'] : [], account_env: 'OFFICIAL', auth_version: 1, session_version: 1, last_reauth_at: null, device_id: 'd', client_type: 'WEB_BROWSER' } }],
              rowCount: 1,
            } as never;
          }
          if (sqlText.includes('rpc_claim_operational_action_idempotency')) {
            log.push('CLAIM');
            return { ...ok, rows: [{ res: { claimed: true, replay: false, conflict: false } }], rowCount: 1 } as never;
          }
          if (sqlText.includes('rpc_get_exam_continuity_status')) return { ...ok, rows: [{ status: { continuity_state: 'IDLE' } }], rowCount: 1 } as never;
          if (sqlText.includes('rpc_sl5_media_upload_preflight')) {
            log.push('PREFLIGHT');
            return { ...ok, rows: [{ result: { ok: false, code: 'SUBJECT_FORBIDDEN', message: 'uji' } }], rowCount: 1 } as never;
          }
          return { ...ok, rows: [{ res: {} }], rowCount: 1 } as never;
        },
        release() {},
        on() {},
        off() {},
        removeListener() {},
      } as unknown as AuthPoolClient;
    },
  } as unknown as AuthDbPool;
  const base = createAuthService({ config, pool });
  const authService: AuthService = {
    ...base,
    async authenticateBearer(token: string) {
      return ctxFor(token === 'tok-admin' ? 'ADMIN' : token === 'tok-pengawas' ? 'PENGAWAS' : 'GURU');
    },
    async verifyReauthOrFreshWindow() {
      return true;
    },
  };
  const store = new LocalMediaStore({ rootDir: mediaRoot, minFreeBytes: 0, reconcileGraceMs: 0 });
  const app = buildApp({ config, pool, authService, logger: false, mediaStore: store, realtime: { notifications: false } } as never);
  const upload = (token: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/functions/exam-media-guard',
      headers: { authorization: `Bearer ${token}`, 'x-action-confirmed': 'true', 'idempotency-key': crypto.randomUUID() },
      payload: { paket_id: 'GEO-10', id_soal: 'SOAL-1', file_name: 'peta.png', mime_type: 'image/png', base64: Buffer.from(bytes).toString('base64'), ...extra },
    });

  it('rejects over-budget uploads with the exact code and never reaches the subject preflight or storage', async () => {
    log.length = 0;
    const over = await upload('tok-guru', pngOfSize(307_201));
    expect(over.statusCode, over.body).toBe(413);
    expect(over.json()).toMatchObject({ code: 'MEDIA_BUDGET_EXCEEDED' });
    const noReason = await upload('tok-guru', pngOfSize(400_000), { media_budget: 'EXCEPTIONAL' });
    expect(noReason.statusCode, noReason.body).toBe(400);
    expect(noReason.json()).toMatchObject({ code: 'EXCEPTIONAL_MEDIA_REASON_REQUIRED' });
    const proctor = await upload('tok-pengawas', pngOfSize(400_000), { media_budget: 'EXCEPTIONAL', exceptional_reason: REASON });
    expect(proctor.statusCode, proctor.body).toBe(403);
    expect(proctor.json()).toMatchObject({ code: 'EXCEPTIONAL_MEDIA_ROLE_FORBIDDEN' });
    const absolute = await upload('tok-admin', pngOfSize(512_001), { media_budget: 'EXCEPTIONAL', exceptional_reason: REASON });
    expect(absolute.statusCode, absolute.body).toBe(413);
    expect(absolute.json()).toMatchObject({ code: 'MEDIA_ABSOLUTE_LIMIT_EXCEEDED' });
    expect(log).toEqual([]);
    expect(fs.readdirSync(mediaRoot).filter((n) => n !== 'staging' && n !== 'journal' && n !== 'objects' && n !== 'quarantine' && n !== 'retired')).toEqual([]);
  });

  it('passes exact-boundary uploads to the unchanged subject-scoped authorization (ACX claim + preflight)', async () => {
    log.length = 0;
    const standard = await upload('tok-guru', pngOfSize(307_200));
    expect(log).toEqual(['CLAIM', 'PREFLIGHT']);
    expect(standard.statusCode).not.toBe(413);
    log.length = 0;
    const exceptional = await upload('tok-guru', pngOfSize(512_000), { media_budget: 'EXCEPTIONAL', exceptional_reason: REASON });
    expect(log).toEqual(['CLAIM', 'PREFLIGHT']);
    expect(exceptional.statusCode).not.toBe(413);
  });

  it('refuses an oversized JSON body before decoding (bounded memory)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/functions/exam-media-guard',
      headers: { authorization: 'Bearer tok-guru', 'content-type': 'application/json' },
      payload: JSON.stringify({ base64: 'A'.repeat(MEDIA_UPLOAD_BODY_LIMIT_BYTES + 10) }),
    });
    expect(res.statusCode).toBe(413);
    await app.close();
    fs.rmSync(mediaRoot, { recursive: true, force: true });
  });
});
