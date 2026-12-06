import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { GLOBAL_NEVER_READ_COLUMNS, REST_TABLE_REGISTRY } from '../src/gateway/tableRegistry.js';
import { invalidateAnnouncementsCache } from '../src/ops/announcementRoutes.js';

const UUID_ADM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_GRU = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_SIS = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeCfg(overrides?: Partial<Record<string, string>>): ServerConfig {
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
    ...overrides,
  });
}

function makePool() {
  let announcementCalls = 0;
  let rejectAdmin = false;
  const pool: AuthDbPool = {
    totalCount: 5,
    idleCount: 4,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      return {
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values?: unknown[]
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          if (sql.trim() === 'BEGIN') return { command: 'BEGIN', rowCount: 0, oid: 0, fields: [], rows: [] };
          if (sql.trim() === 'COMMIT') return { command: 'COMMIT', rowCount: 0, oid: 0, fields: [], rows: [] };
          if (sql.trim() === 'ROLLBACK' || sql.trim().startsWith('RESET ALL') || sql.trim().startsWith('SET LOCAL')) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const p = JSON.parse(String(values?.[0] ?? '{}')) as { session_id?: string };
            if (rejectAdmin && p.session_id === UUID_ADM) {
              return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [
                { result: { valid: false, code: 'SESSION_FENCED_OR_REVOKED' } } as unknown as R,
              ] };
            }
            const role: ApprovedAppRole =
              p.session_id === UUID_ADM ? 'ADMIN' : p.session_id === UUID_GRU ? 'GURU' : 'SISWA';
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: p.session_id,
                    session_id: p.session_id,
                    role,
                    linked_entity_id: role,
                    display_name: role,
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: role === 'GURU',
                    is_proctor: false,
                    assigned_mapel: [],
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
          if (sql.includes('rpc_list_active_announcements')) {
            announcementCalls += 1;
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    enabled: true,
                    period_id: 'ASAS-2026',
                    items: [{ id: UUID_ADM, title: 'Info Uji', body_text: 'Harap hadir 15 menit lebih awal.', severity: 'INFO' }],
                    server_now: new Date().toISOString(),
                  },
                } as unknown as R,
              ],
            };
          }
          return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result: { ok: true } } as unknown as R] };
        },
      };
    },
  };
  return { pool, revokeAdmin: () => { rejectAdmin = true; }, getAnnouncementCalls: () => announcementCalls };
}

function token(cfg: ServerConfig, role: ApprovedAppRole, id: string): string {
  return signAccessToken(
    { userId: id, sessionId: id, sessionVersion: 1, authVersion: 1, appRole: role, accountEnv: 'OFFICIAL' },
    cfg.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

describe('L41P Backend: /api/admin/server-health, /api/announcements/active, RPC/Table registry & FD-PERF-04 hygiene', () => {
  const temps: string[] = [];

  afterEach(() => {
    invalidateAnnouncementsCache();
    while (temps.length > 0) fs.rmSync(temps.pop()!, { recursive: true, force: true });
  });

  it('FD-ADM-02: /api/admin/server-health enforces ADMIN-only access, honest UNAVAILABLE/STALE/FRESH snapshot handling, and zero child_process usage', async () => {
    const serverRoot = path.resolve(import.meta.dirname, '..');
    const healthRouteSrc = fs.readFileSync(path.join(serverRoot, 'src/ops/healthRoutes.ts'), 'utf8');
    expect(healthRouteSrc).not.toMatch(/child_process|execFile|spawn|\bsudo\b/i);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-health-snap-'));
    temps.push(tmpDir);
    const snapFile = path.join(tmpDir, 'health-snapshot.json');

    const cfgNoSnap = makeCfg();
    const { pool } = makePool();
    const appNoSnap = buildApp({ config: cfgNoSnap, pool, mediaStore: null, logger: false, realtime: { notifications: false } });
    try {
      const unauth = await appNoSnap.inject({ method: 'GET', url: '/api/admin/server-health' });
      expect(unauth.statusCode).toBe(401);

      const nonAdmin = await appNoSnap.inject({
        method: 'GET',
        url: '/api/admin/server-health',
        headers: { authorization: `Bearer ${token(cfgNoSnap, 'SISWA', UUID_SIS)}` },
      });
      expect(nonAdmin.statusCode).toBe(403);

      const okRes = await appNoSnap.inject({
        method: 'GET',
        url: '/api/admin/server-health',
        headers: { authorization: `Bearer ${token(cfgNoSnap, 'ADMIN', UUID_ADM)}` },
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json();
      expect(body.ok).toBe(true);
      expect(body.runtime.operationalAuthorization).toBe('UNVERIFIED');
      expect(body.hostSnapshot.status).toBe('UNAVAILABLE');
      expect(body.database).toMatchObject({ status: 'OK', poolTotal: 5, poolIdle: 4, poolWaiting: 0 });
    } finally {
      await appNoSnap.close();
    }

    // Fresh snapshot -> FRESH; old snapshot (>15m) -> STALE
    const backupAt = new Date(Date.now() - 90 * 60_000).toISOString();
    const expiresAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        collected_at: new Date().toISOString(),
        services: { postgresql: 'nilai-di-luar-daftar', nginx: 'active', mas_server: 'failed' },
        backup: { latest_at: backupAt, age_hours: 900, status: 'OK' },
        tls: { expires_at: expiresAt, days_remaining: 45, status: 'OK' },
        mounts: [{ mount: '/', used_pct: 42.1, avail_gb: 60.5 }, { mount: '/internal', used_pct: 110, avail_gb: -1 }],
      })
    );
    const cfgFresh = makeCfg({ MAS_HEALTH_SNAPSHOT_FILE: snapFile, MAS_OPERATIONAL_AUTHORIZATION: 'OWNER_GO_RECORDED' });
    const appFresh = buildApp({ config: cfgFresh, pool, mediaStore: null, logger: false, realtime: { notifications: false } });
    try {
      const rFresh = await appFresh.inject({
        method: 'GET',
        url: '/api/admin/server-health',
        headers: { authorization: `Bearer ${token(cfgFresh, 'ADMIN', UUID_ADM)}` },
      });
      expect(rFresh.statusCode).toBe(200);
      expect(rFresh.json().hostSnapshot.status).toBe('FRESH');
      expect(rFresh.json().hostSnapshot).toMatchObject({
        services: { postgresql: 'UNKNOWN', nginx: 'active', masServer: 'failed' },
        backup: { status: 'UNVERIFIED', latestAt: backupAt, ageHours: 1.5 },
        tls: { status: 'EXPIRED', expiresAt, daysRemaining: -1 },
        mounts: [{ mount: '/', usedPct: 42.1, availGb: 60.5 }, { mount: 'Data', usedPct: null, availGb: null }],
      });
      expect(rFresh.json().runtime.operationalAuthorization).toBe('OWNER_GO_RECORDED');

      // Overwrite with stale snapshot (> 30m old) and wait? Request with ?refresh=1 triggers fresh read immediately
      fs.writeFileSync(
        snapFile,
        JSON.stringify({
          collected_at: new Date(Date.now() - 40 * 60_000).toISOString(),
          services: { postgresql: 'active', nginx: 'active', mas_server: 'active' },
        })
      );
      const rStale = await appFresh.inject({
        method: 'GET',
        url: '/api/admin/server-health?refresh=1',
        headers: { authorization: `Bearer ${token(cfgFresh, 'ADMIN', UUID_ADM)}` },
      });
      expect(rStale.statusCode).toBe(200);
      expect(rStale.json().hostSnapshot.status).toBe('STALE');
    } finally {
      await appFresh.close();
    }
  });

  it('rejects a revoked administrator before reading the shared health cache', async () => {
    const cfg = makeCfg();
    const { pool, revokeAdmin } = makePool();
    const app = buildApp({ config: cfg, pool, mediaStore: null, logger: false, realtime: { notifications: false } });
    try {
      const request = {
        method: 'GET' as const,
        url: '/api/admin/server-health',
        headers: { authorization: `Bearer ${token(cfg, 'ADMIN', UUID_ADM)}` },
      };
      expect((await app.inject(request)).statusCode).toBe(200);
      expect((await app.inject(request)).json().cached).toBe(true);
      revokeAdmin();
      const denied = await app.inject(request);
      expect(denied.statusCode).toBe(401);
      expect(denied.json()).not.toHaveProperty('host');
    } finally {
      await app.close();
    }
  });

  it('FD-ADM-06 / FD-SIS-04: /api/announcements/active caches per role for 30s and clears immediately on invalidation', async () => {
    const cfg = makeCfg();
    const { pool, getAnnouncementCalls } = makePool();
    const app = buildApp({ config: cfg, pool, mediaStore: null, logger: false, realtime: { notifications: false } });
    try {
      const tok = token(cfg, 'SISWA', UUID_SIS);
      const r1 = await app.inject({ method: 'GET', url: '/api/announcements/active', headers: { authorization: `Bearer ${tok}` } });
      expect(r1.statusCode).toBe(200);
      expect(r1.json().cached).toBe(false);
      expect(r1.json().items).toHaveLength(1);
      expect(getAnnouncementCalls()).toBe(1);

      const r2 = await app.inject({ method: 'GET', url: '/api/announcements/active', headers: { authorization: `Bearer ${tok}` } });
      expect(r2.statusCode).toBe(200);
      expect(r2.json().cached).toBe(true);
      expect(getAnnouncementCalls()).toBe(1);

      invalidateAnnouncementsCache();
      const r3 = await app.inject({ method: 'GET', url: '/api/announcements/active', headers: { authorization: `Bearer ${tok}` } });
      expect(r3.statusCode).toBe(200);
      expect(r3.json().cached).toBe(false);
      expect(getAnnouncementCalls()).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('registers all 14 L41P RPCs, never exposes questions.pembahasan via REST, blocks new internal tables from direct REST, and leaves 0 production imports of withDbContext', () => {
    const expectedRpcs = [
      'rpc_list_active_announcements',
      'rpc_admin_list_announcements',
      'rpc_admin_upsert_announcement',
      'rpc_admin_set_announcement_status',
      'rpc_teacher_package_results',
      'rpc_package_item_analysis',
      'rpc_sl6_lcr_get_revision_detail',
      'rpc_get_room_admin_bundle',
      'rpc_upsert_room_attendance',
      'rpc_upsert_room_minutes',
      'rpc_upsert_room_incident',
      'rpc_archive_room_incident',
      'rpc_get_student_practice_review',
      'rpc_admin_list_audit_logs',
    ];
    for (const name of expectedRpcs) {
      expect(RPC_REGISTRY[name], `Missing RPC_REGISTRY entry ${name}`).toBeDefined();
    }
    for (const helper of ['_l41_can_view_subject_analytics', '_l41_is_proctor_assigned_room_session', 'resolve_room_scope_key']) {
      expect(DENIED_RPCS[helper]?.category).toBe('INTERNAL_ONLY');
    }

    expect(GLOBAL_NEVER_READ_COLUMNS.has('pembahasan')).toBe(true);
    for (const [role, cols] of Object.entries(REST_TABLE_REGISTRY.questions!.readColumnsByRole)) {
      expect(cols, `questions.pembahasan leaked to ${role}`).not.toContain('pembahasan');
    }
    expect(REST_TABLE_REGISTRY.question_packages!.readColumnsByRole.SISWA).toContain('allow_practice_review');

    for (const tbl of [
      'school_announcements',
      'exam_room_attendance',
      'exam_room_attendance_history',
      'exam_room_minutes',
      'exam_room_incidents',
    ]) {
      expect(REST_TABLE_REGISTRY[tbl]?.disposition).toBe('DENIED_INTERNAL_ONLY');
    }

    // FD-PERF-04: Verify 0 imports of deprecated withDbContext or enforceAcxPreMutationGuards in apps/server/src/
    const srcRoot = path.resolve(import.meta.dirname, '../src');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
        const full = path.join(dir, ent.name);
        return ent.isDirectory() ? walk(full) : ent.name.endsWith('.ts') ? [full] : [];
      });
    for (const file of walk(srcRoot)) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain('enforceAcxPreMutationGuards');
      if (!file.endsWith(path.join('db', 'context.ts'))) {
        expect(content, `Unexpected withDbContext reference in ${file}`).not.toMatch(/\bwithDbContext\b/);
      }
    }
  });
});
