import { sendWithAcx } from '@/lib/acx/acxClient';
import {
  INSFORGE_PUBLIC_CONFIG,
  InsforgeApiError,
  callInsforgeRpc,
  fetchWithSingleFlightAuthRetry,
  throwApiErrorFromResponse,
} from '@/lib/insforge';
import type { QuestionType } from '@/types/domain';

function decodeJsonSafe(res: Response): Promise<Record<string, unknown>> {
  return res
    .json()
    .then((d) => (d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {}))
    .catch(() => ({}));
}

export interface ServerHealthSnapshotReport {
  status: 'FRESH' | 'STALE' | 'UNAVAILABLE' | string;
  reason?: string | null;
  collectedAt?: string | null;
  ageSeconds?: number | null;
  services?: {
    postgresql?: string;
    nginx?: string;
    masServer?: string;
  } | null;
  backup?: {
    latestAt?: string | null;
    ageHours?: number | null;
    status?: string;
  } | null;
  tls?: {
    daysRemaining?: number | null;
    expiresAt?: string | null;
    status?: string;
  } | null;
  mounts?: Array<{
    mount: string;
    usedPct: number | null;
    availGb: number | null;
  }> | null;
}

export interface AdminServerHealthPayload {
  ok: boolean;
  serverNow: string;
  cached?: boolean;
  cacheAgeMs?: number;
  runtime: {
    operationalAuthorization: string;
    maintenanceMode: boolean;
    nodeVersion: string;
    platform: string;
    processUptimeSeconds: number;
    processRssBytes: number;
    processHeapUsedBytes: number;
  };
  host: {
    cpuStatus: 'MEASURED' | 'CALIBRATING' | string;
    cpuUsagePercent: number | null;
    cpuCores: number;
    loadAvg1m: number;
    loadAvg5m: number;
    loadAvg15m: number;
    memTotalBytes: number;
    memFreeBytes: number;
    memUsedBytes: number;
    memUsedPct: number | null;
    swap: {
      status: 'AVAILABLE' | 'UNSUPPORTED' | 'FAILED' | 'UNAVAILABLE';
      swapTotalBytes: number | null;
      swapFreeBytes: number | null;
    };
    uptimeSeconds: number;
  };
  disk: {
    status: 'AVAILABLE' | 'UNAVAILABLE' | string;
    freeInodes?: number | null;
    totalBytes: number | null;
    freeBytes: number | null;
    usedBytes: number | null;
    usedPct: number | null;
  };
  database: {
    status: 'OK' | 'DEGRADED' | string;
    pingLatencyMs: number;
    poolTotal: number | null;
    poolIdle: number | null;
    poolWaiting: number | null;
  };
  media: {
    configured: boolean;
    status: string;
    delivery: string | null;
    store: { rootDir?: string; objectCount?: number } | Record<string, unknown> | null;
    freeBytes?: number;
    minFreeBytes?: number;
    journalPending: Record<string, number>;
    journalCorrupt: number;
  };
  realtime: {
    activeStreams?: number;
    channels?: number;
    droppedEvents?: number;
  } & Record<string, unknown>;
  examState?: 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
  hostSnapshot: ServerHealthSnapshotReport;
}

export async function fetchAdminServerHealth(
  accessToken: string,
  refresh = false
): Promise<AdminServerHealthPayload> {
  const qs = refresh ? '?refresh=1' : '';
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/admin/server-health${qs}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(15_000),
    })
  );
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, refreshOutcome);
  }
  return body as unknown as AdminServerHealthPayload;
}

export interface AdminObservabilityOperation {
  operation: string;
  count: number;
  errorCount: number;
  lastStatusCode: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  lastSeenAt: string;
}

export interface AdminObservabilityRumBucket {
  route: string;
  deviceClass: 'MOBILE' | 'TABLET' | 'DESKTOP';
  samples: number;
  lcpP75Ms: number | null;
  clsP75: number | null;
  inpP75Ms: number | null;
  ttfbP75Ms: number | null;
  apiP95P75Ms: number | null;
  lastSeenAt: string;
}

export interface AdminObservabilityPayload {
  ok: boolean;
  serverNow: string;
  tracing: {
    enabled: boolean;
    maxSpans: number;
    retainedSpans: number;
    maxOperations: number;
    totalRecordedCount: number;
    operations: AdminObservabilityOperation[];
    recentSpans: Array<{
      traceId: string;
      spanId: string;
      parentSpanId: string | null;
      operation: string;
      method: string;
      statusCode: number;
      durationMs: number;
      recordedAt: string;
    }>;
  };
  rum: {
    enabled: boolean;
    retentionHours: number;
    maxBuckets: number;
    maxSamplesPerBucket: number;
    activeBuckets: number;
    totalAcceptedSamples: number;
    droppedByRateLimit: number;
    overall: {
      samples: number;
      lcpP75Ms: number | null;
      clsP75: number | null;
      inpP75Ms: number | null;
      ttfbP75Ms: number | null;
    };
    buckets: AdminObservabilityRumBucket[];
  };
}

export async function fetchAdminObservability(
  accessToken: string
): Promise<AdminObservabilityPayload> {
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/admin/observability`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(15_000),
    })
  );
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, refreshOutcome);
  }
  return body as unknown as AdminObservabilityPayload;
}

export async function triggerAdminMediaReconcile(
  accessToken: string
): Promise<Record<string, unknown>> {
  const path = '/api/media/reconcile';
  const payloadObj = { _confirm: true };
  const bodyStr = JSON.stringify(payloadObj);
  const { status, readBody } = await sendWithAcx(
    { kind: 'MEDIA', method: 'POST', target: path, rowCount: 1 },
    bodyStr,
    async (acxHeaders) => {
      const response = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          ...acxHeaders,
        },
        body: JSON.stringify({
          _confirm: acxHeaders['X-Action-Confirmed'] === 'true',
          _idempotency_key: acxHeaders['Idempotency-Key'],
          ...(acxHeaders['X-Reauth-Password'] ? { _reauth_password: acxHeaders['X-Reauth-Password'] } : {}),
        }),
      });
      const parsed = await decodeJsonSafe(response);
      return {
        status: response.status,
        ok: response.ok,
        response,
        parsed,
        readBody: async () => parsed,
      };
    }
  );
  const parsed = (await readBody()) as Record<string, unknown>;
  if (status < 200 || status >= 300) {
    throwApiErrorFromResponse({ status } as Response, parsed, null);
  }
  return parsed;
}

export interface MediaMaintenanceFenceStatus {
  ok?: boolean;
  active: boolean;
  fence_id: string | null;
  actor_user_id?: string | null;
  actor_session_id?: string | null;
  started_at?: string | null;
  actor_session_active?: boolean;
  owned_by_caller_session?: boolean;
  owned_by_caller_user?: boolean;
  server_now?: string;
}

export async function fetchMediaMaintenanceFenceStatus(
  accessToken: string
): Promise<MediaMaintenanceFenceStatus> {
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/media/reconcile/fence`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(10_000),
    })
  );
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, refreshOutcome);
  }
  return body as unknown as MediaMaintenanceFenceStatus;
}

export async function recoverMediaMaintenanceFence(
  accessToken: string,
  payload: {
    expected_fence_id: string;
    reason: string;
    takeover_revoked_session: boolean;
  },
  options: {
    reauthPassword: string;
    idempotencyKey?: string;
  }
): Promise<Record<string, unknown>> {
  const endpoint = '/api/media/reconcile/recover';
  const idempotencyKey =
    options.idempotencyKey?.trim() ||
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `media-recover-${crypto.randomUUID()}`
      : `media-recover-${Date.now()}`);
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
        'X-Action-Confirmed': 'true',
        'Idempotency-Key': idempotencyKey,
        'X-Reauth-Password': options.reauthPassword,
      },
      body: JSON.stringify({
        expected_fence_id: payload.expected_fence_id,
        reason: payload.reason,
        takeover_revoked_session: payload.takeover_revoked_session,
        _confirm: true,
        _idempotency_key: idempotencyKey,
        _reauth_password: options.reauthPassword,
      }),
      signal: AbortSignal.timeout(20_000),
    })
  );
  const parsed = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, parsed, refreshOutcome);
  }
  return parsed as Record<string, unknown>;
}

export type AnnouncementSeverity = 'INFO' | 'IMPORTANT' | 'URGENT';
export type AnnouncementStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type AnnouncementTargetRole = 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA';

export interface ActiveSchoolAnnouncementItem {
  id: string;
  title: string;
  body_text: string;
  severity: AnnouncementSeverity;
  target_roles: AnnouncementTargetRole[];
  period_id: string | null;
  starts_at: string | null;
  expires_at: string | null;
  updated_at: string;
}

export interface ActiveAnnouncementsResponse {
  enabled: boolean;
  period_id?: string | null;
  items: ActiveSchoolAnnouncementItem[];
  server_now: string;
  cached?: boolean;
}

let activeAnnouncementCache: { token: string; until: number; value: ActiveAnnouncementsResponse } | undefined;
const inFlightAnnouncements = new Map<string, Promise<ActiveAnnouncementsResponse>>();

export function clearActiveAnnouncementsCache(): void {
  activeAnnouncementCache = undefined;
  inFlightAnnouncements.clear();
}

export function fetchActiveAnnouncements(accessToken: string): Promise<ActiveAnnouncementsResponse> {
  const now = Date.now();
  if (activeAnnouncementCache?.token === accessToken && activeAnnouncementCache.until > now) {
    return Promise.resolve(activeAnnouncementCache.value);
  }
  const pending = inFlightAnnouncements.get(accessToken);
  if (pending) return pending;
  const request = loadActiveAnnouncements(accessToken).then((value) => {
    if (inFlightAnnouncements.get(accessToken) === request) {
      const expiries = value.items.flatMap((item) => item.expires_at ? [Date.parse(item.expires_at)] : []).filter(Number.isFinite);
      activeAnnouncementCache = { token: accessToken, until: Math.min(Date.now() + 15_000, ...expiries), value };
    }
    return value;
  }).finally(() => {
    if (inFlightAnnouncements.get(accessToken) === request) inFlightAnnouncements.delete(accessToken);
  });
  inFlightAnnouncements.set(accessToken, request);
  return request;
}

async function loadActiveAnnouncements(
  accessToken: string
): Promise<ActiveAnnouncementsResponse> {
  const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/announcements/active`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, null);
  }
  return {
    enabled: body.enabled !== false,
    period_id: typeof body.period_id === 'string' ? body.period_id : null,
    items: Array.isArray(body.items) ? (body.items as ActiveSchoolAnnouncementItem[]) : [],
    server_now: typeof body.server_now === 'string' ? body.server_now : new Date().toISOString(),
    cached: Boolean(body.cached),
  };
}

export interface AdminAnnouncementRecord extends ActiveSchoolAnnouncementItem {
  status: AnnouncementStatus;
  created_by?: string | null;
  updated_by?: string | null;
  created_at: string;
}

export async function listAdminAnnouncementsRpc(
  accessToken: string,
  params: { status?: string; periodId?: string; limit?: number } = {}
): Promise<{ items: AdminAnnouncementRecord[]; server_now: string }> {
  const res = await callInsforgeRpc<{ items?: AdminAnnouncementRecord[]; server_now?: string }>(
    'rpc_admin_list_announcements',
    accessToken,
    {
      p_status: params.status ?? null,
      p_period_id: params.periodId ?? null,
      p_limit: params.limit ?? 100,
    }
  );
  return {
    items: Array.isArray(res?.items) ? res.items : [],
    server_now: typeof res?.server_now === 'string' ? res.server_now : new Date().toISOString(),
  };
}

export async function upsertAdminAnnouncementRpc(
  accessToken: string,
  payload: {
    id?: string | null;
    title: string;
    bodyText: string;
    severity: AnnouncementSeverity;
    targetRoles: AnnouncementTargetRole[];
    periodId?: string | null;
    status: AnnouncementStatus;
    startsAt?: string | null;
    expiresAt?: string | null;
    expectedUpdatedAt?: string | null;
  }
): Promise<AdminAnnouncementRecord> {
  const res = await callInsforgeRpc<{ announcement?: AdminAnnouncementRecord }>(
    'rpc_admin_upsert_announcement',
    accessToken,
    {
      p_id: payload.id ?? null,
      p_title: payload.title,
      p_body_text: payload.bodyText,
      p_severity: payload.severity,
      p_target_roles: payload.targetRoles,
      p_period_id: payload.periodId ?? null,
      p_status: payload.status,
      p_starts_at: payload.startsAt ?? null,
      p_expires_at: payload.expiresAt ?? null,
      p_expected_updated_at: payload.expectedUpdatedAt ?? null,
    }
  );
  if (!res?.announcement) {
    throw new InsforgeApiError({
      status: 500,
      code: 'ANNOUNCEMENT_SAVE_EMPTY',
      userMessage: 'Respons pengumuman dari server tidak lengkap.',
      recoveryHint: 'Muat ulang daftar pengumuman lalu periksa kembali.',
      isAuthExpired: false,
    });
  }
  clearActiveAnnouncementsCache();
  return res.announcement;
}

export async function setAdminAnnouncementStatusRpc(
  accessToken: string,
  payload: { id: string; status: AnnouncementStatus; expectedUpdatedAt?: string | null }
): Promise<{ id: string; status: AnnouncementStatus; updated_at: string }> {
  const result = await callInsforgeRpc<{ id: string; status: AnnouncementStatus; updated_at: string }>(
    'rpc_admin_set_announcement_status',
    accessToken,
    {
      p_id: payload.id,
      p_status: payload.status,
      p_expected_updated_at: payload.expectedUpdatedAt ?? null,
    }
  );
  clearActiveAnnouncementsCache();
  return result;
}

export interface FilteredActiveSessionRecord {
  session_id: string;
  user_id: string;
  app_role: string;
  client_type: string | null;
  device_id: string | null;
  device_label: string | null;
  ip_address: string | null;
  status: string;
  created_at: string;
  last_seen_at: string | null;
  expires_at: string;
  account_env: string;
  display_name: string | null;
  linked_entity_id: string | null;
  kelas: string | null;
  policy_label: string;
}

export interface FilteredActiveSessionsResponse {
  sessions: FilteredActiveSessionRecord[];
  total_matching: number;
  has_more: boolean;
  next_cursor_at: string | null;
  next_cursor_id: string | null;
  server_now?: string;
}

export async function fetchFilteredActiveSessions(
  accessToken: string,
  params: {
    role?: 'ALL' | 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA';
    search?: string;
    limit?: number;
    cursorAt?: string | null;
    cursorId?: string | null;
  } = {}
): Promise<FilteredActiveSessionsResponse> {
  const qs = new URLSearchParams();
  if (params.role && params.role !== 'ALL') qs.set('role', params.role);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.cursorAt) qs.set('cursor_at', params.cursorAt);
  if (params.cursorId) qs.set('cursor_id', params.cursorId);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/sessions/active${query}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, null);
  }
  const sessions = Array.isArray(body.sessions) ? (body.sessions as FilteredActiveSessionRecord[]) : [];
  return {
    sessions,
    total_matching: Number(body.total_matching ?? sessions.length),
    has_more: Boolean(body.has_more),
    next_cursor_at: typeof body.next_cursor_at === 'string' ? body.next_cursor_at : null,
    next_cursor_id: typeof body.next_cursor_id === 'string' ? body.next_cursor_id : null,
    server_now: typeof body.server_now === 'string' ? body.server_now : undefined,
  };
}

export type AuditLogCategory = 'all' | 'activity' | 'violation' | 'session' | 'operational';

export interface UnifiedAuditLogItem {
  id: string;
  category: 'activity' | 'violation' | 'session' | 'operational' | string;
  created_at: string;
  action_name: string;
  actor_role: string;
  actor_label: string;
  actor_user_id: string | null;
  actor_session_id: string | null;
  sesi_id: string | null;
  paket_id: string | null;
  id_siswa: string | null;
  kelas: string | null;
  mapel: string | null;
  ruang_id: string | null;
  summary: string;
  ip_address: string | null;
  shared_admin_notice: boolean;
}

export interface UnifiedAuditLogsResponse {
  items: UnifiedAuditLogItem[];
  has_more: boolean;
  next_cursor_at: string | null;
  next_cursor_id: string | null;
  limit: number;
  shared_admin_attribution_policy: string;
  server_now: string;
}

export async function listAdminAuditLogsRpc(
  accessToken: string,
  params: {
    category?: AuditLogCategory;
    from?: string | null;
    to?: string | null;
    role?: string | null;
    action?: string | null;
    actor?: string | null;
    search?: string | null;
    cursorAt?: string | null;
    cursorId?: string | null;
    limit?: number;
    auditView?: 'operational' | 'diagnostic' | 'all';
  } = {}
): Promise<UnifiedAuditLogsResponse> {
  const res = await callInsforgeRpc<UnifiedAuditLogsResponse>('rpc_admin_list_audit_logs', accessToken, {
    p_category: params.category ?? 'all',
    p_from: params.from || null,
    p_to: params.to || null,
    p_role: params.role && params.role !== 'ALL' ? params.role : null,
    p_action: params.action?.trim() || null,
    p_actor: params.actor?.trim() || null,
    p_search: params.search?.trim() || null,
    p_cursor_at: params.cursorAt || null,
    p_cursor_id: params.cursorId || null,
    p_limit: params.limit ?? 100,
    ...(params.auditView ? { p_audit_view: params.auditView } : {}),
  });
  return {
    items: Array.isArray(res?.items) ? res.items : [],
    has_more: Boolean(res?.has_more),
    next_cursor_at: res?.next_cursor_at ?? null,
    next_cursor_id: res?.next_cursor_id ?? null,
    limit: Number(res?.limit ?? 100),
    shared_admin_attribution_policy:
      res?.shared_admin_attribution_policy ?? 'SHARED_ADMIN_ACCOUNT_RECORDS_ACCOUNT_AND_SESSION_ONLY',
    server_now: res?.server_now ?? new Date().toISOString(),
  };
}

export interface TeacherPackageResultOption {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  period_id: string | null;
  grade: string | null;
  mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH' | string;
  show_score_after_submit: boolean;
  status: string;
}

export interface TeacherResultRow {
  result_id: string;
  id_hasil: string;
  attempt_id: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  period_id: string | null;
  sesi_id: string | null;
  kode_sesi: string | null;
  nama_sesi: string | null;
  paket_id: string;
  nama_paket: string;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string | null;
  waktu_mulai: string | null;
  waktu_selesai: string | null;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  nilai: number;
  status: string;
  published_to_student: boolean;
  score_version_no: number;
  score_version_source: string;
}

export interface TeacherPackageResultsResponse {
  restricted_by_policy: boolean;
  policy_message?: string;
  kkm_threshold: number;
  allowed_mapels?: string[];
  packages: TeacherPackageResultOption[];
  rows: TeacherResultRow[];
  summary: {
    total: number;
    avg_nilai: number | null;
    min_nilai: number | null;
    max_nilai: number | null;
    passed_kkm: number;
    below_kkm: number;
  };
  total_rows: number;
  limit?: number;
  offset?: number;
  server_now: string;
}

export async function fetchTeacherPackageResultsRpc(
  accessToken: string,
  params: {
    periodId?: string | null;
    mapel?: string | null;
    paketId?: string | null;
    kelas?: string | null;
    mode?: 'ALL' | 'OFFICIAL' | 'PRACTICE';
    limit?: number;
    offset?: number;
  } = {}
): Promise<TeacherPackageResultsResponse> {
  return callInsforgeRpc<TeacherPackageResultsResponse>('rpc_teacher_package_results', accessToken, {
    p_period_id: params.periodId && params.periodId !== 'ALL' ? params.periodId : null,
    p_mapel: params.mapel && params.mapel !== 'ALL' ? params.mapel : null,
    p_paket_id: params.paketId && params.paketId !== 'ALL' ? params.paketId : null,
    p_kelas: params.kelas && params.kelas !== 'ALL' ? params.kelas : null,
    p_mode: params.mode ?? 'ALL',
    p_limit: params.limit ?? 250,
    p_offset: params.offset ?? 0,
  });
}

export interface ItemAnalysisQuestionMeta {
  question_id: string;
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  poin: number;
  status: string;
  kunci_jawaban: string;
  bonus_active: boolean;
  revision_count: number;
}

export interface ItemAnalysisParticipantItemEntry {
  ans: string | null;
  st: string;
  ep: number;
  mp: number;
  bon: boolean;
}

export interface ItemAnalysisParticipantRow {
  attempt_id: string;
  kelas: string;
  nilai: number;
  score_version_no: number;
  items: Record<string, ItemAnalysisParticipantItemEntry>;
}

export interface PackageItemAnalysisPayload {
  ok: boolean;
  package: {
    paket_id: string;
    nama_paket: string;
    mapel: string;
    period_id: string | null;
    grade: string | null;
  };
  in_progress_count: number;
  total_finalized: number;
  questions: ItemAnalysisQuestionMeta[];
  participants: ItemAnalysisParticipantRow[];
  server_now: string;
}

export async function fetchPackageItemAnalysisRpc(
  accessToken: string,
  params: {
    paketId: string;
    periodId?: string | null;
    sesiId?: string | null;
    kelas?: string | null;
    mode?: 'OFFICIAL' | 'PRACTICE' | 'ALL';
  }
): Promise<PackageItemAnalysisPayload> {
  return callInsforgeRpc<PackageItemAnalysisPayload>('rpc_package_item_analysis', accessToken, {
    p_paket_id: params.paketId,
    p_period_id: params.periodId && params.periodId !== 'ALL' ? params.periodId : null,
    p_sesi_id: params.sesiId && params.sesiId !== 'ALL' ? params.sesiId : null,
    p_kelas: params.kelas && params.kelas !== 'ALL' ? params.kelas : null,
    p_mode: params.mode ?? 'OFFICIAL',
  });
}

export interface LcrRevisionDetailPayload {
  revision_id: string;
  paket_id: string;
  id_soal: string;
  subject_mapel: string;
  revision_no: number;
  change_kind: string;
  visible_parts_changed: string[];
  option_changes: Record<string, unknown>;
  answer_key_changed: unknown;
  kunci_redacted: boolean;
  reason: string;
  actor_role: string;
  actor_user_id: string | null;
  exam_active_at_commit: boolean;
  reassessment_status: string;
  previous_snapshot: Record<string, unknown> | null;
  new_snapshot: Record<string, unknown> | null;
  created_at: string;
  history_scope_note: string;
  server_now: string;
}

export async function fetchLcrRevisionDetail(
  accessToken: string,
  revisionId: string
): Promise<LcrRevisionDetailPayload> {
  const res = await fetch(
    `${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/lcr/revisions/${encodeURIComponent(revisionId)}/detail`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );
  const body = await decodeJsonSafe(res);
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, null);
  }
  return body as unknown as LcrRevisionDetailPayload;
}

export type ManualAttendanceStatus =
  | 'BELUM_DIKONFIRMASI'
  | 'HADIR'
  | 'ALPA'
  | 'SAKIT'
  | 'IZIN'
  | 'TERLAMBAT'
  | 'SUSULAN';

export interface RoomAttendanceRecord {
  peserta_id: string;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string;
  observed_exam_status: string;
  manual_status: ManualAttendanceStatus;
  note: string;
  correction_count: number;
  updated_at: string | null;
  updated_by_name: string | null;
  updated_by_role: string | null;
  reconciliation_conflict: boolean;
}

export interface RoomMinutesRecord {
  id: string;
  sesi_id: string;
  room_scope_key: string;
  physical_room_id: string | null;
  room_condition: string;
  general_notes: string;
  proctor_names_override: string;
  finalized_at: string | null;
  version: number;
  updated_by_role: string;
  updated_by_name: string;
  updated_at: string;
}

export interface RoomIncidentRecord {
  id: string;
  sesi_id: string;
  room_scope_key: string;
  ruang_id: string | null;
  category: string;
  severity: string;
  occurred_at: string;
  affected_id_siswa: string | null;
  description: string;
  resolution: string;
  version: number;
  created_by_role: string;
  updated_by_role: string;
  updated_at: string;
}

export interface RoomAttendanceHistoryEntry {
  id: string;
  peserta_id: string;
  previous_status: string;
  new_status: string;
  note: string;
  actor_role: string;
  created_at: string;
}

export interface RoomAdminBundlePayload {
  sesi_id: string;
  ruang_id: string;
  room_scope_key: string;
  physical_room_id: string | null;
  target_room_ids: string[];
  attendance: RoomAttendanceRecord[];
  minutes: RoomMinutesRecord | null;
  incidents: RoomIncidentRecord[];
  attendance_history: RoomAttendanceHistoryEntry[];
  server_now: string;
}

export async function fetchRoomAdminBundleRpc(
  accessToken: string,
  sesiId: string,
  ruangId: string
): Promise<RoomAdminBundlePayload> {
  return callInsforgeRpc<RoomAdminBundlePayload>('rpc_get_room_admin_bundle', accessToken, {
    p_sesi_id: sesiId,
    p_ruang_id: ruangId,
  });
}

export async function upsertRoomAttendanceRpc(
  accessToken: string,
  payload: {
    sesiId: string;
    pesertaId: string;
    manualStatus: ManualAttendanceStatus;
    note?: string;
  }
): Promise<{
  ok: boolean;
  peserta_id: string;
  manual_status: ManualAttendanceStatus;
  note: string;
  correction_count: number;
  updated_at: string;
}> {
  return callInsforgeRpc('rpc_upsert_room_attendance', accessToken, {
    p_sesi_id: payload.sesiId,
    p_peserta_id: payload.pesertaId,
    p_manual_status: payload.manualStatus,
    p_note: payload.note ?? '',
  });
}

export async function upsertRoomMinutesRpc(
  accessToken: string,
  payload: {
    sesiId: string;
    ruangId: string;
    roomCondition: string;
    generalNotes: string;
    proctorNamesOverride?: string;
    finalize?: boolean;
    expectedVersion?: number | null;
  }
): Promise<{ ok: boolean; minutes: RoomMinutesRecord }> {
  return callInsforgeRpc('rpc_upsert_room_minutes', accessToken, {
    p_sesi_id: payload.sesiId,
    p_ruang_id: payload.ruangId,
    p_room_condition: payload.roomCondition,
    p_general_notes: payload.generalNotes,
    p_proctor_names_override: payload.proctorNamesOverride ?? '',
    p_finalize: Boolean(payload.finalize),
    p_expected_version: payload.expectedVersion ?? null,
  });
}

export async function upsertRoomIncidentRpc(
  accessToken: string,
  payload: {
    id?: string | null;
    sesiId: string;
    ruangId: string;
    category: string;
    severity: string;
    affectedIdSiswa?: string | null;
    description: string;
    resolution?: string;
    expectedVersion?: number | null;
  }
): Promise<{ ok: boolean; incident: RoomIncidentRecord }> {
  return callInsforgeRpc('rpc_upsert_room_incident', accessToken, {
    p_id: payload.id ?? null,
    p_sesi_id: payload.sesiId,
    p_ruang_id: payload.ruangId,
    p_category: payload.category,
    p_severity: payload.severity,
    p_affected_id_siswa: payload.affectedIdSiswa ?? null,
    p_description: payload.description,
    p_resolution: payload.resolution ?? '',
    p_expected_version: payload.expectedVersion ?? null,
  });
}

export async function archiveRoomIncidentRpc(
  accessToken: string,
  id: string,
  expectedVersion?: number | null
): Promise<{ ok: boolean; id: string; archived: boolean }> {
  return callInsforgeRpc('rpc_archive_room_incident', accessToken, {
    p_id: id,
    p_expected_version: expectedVersion ?? null,
  });
}

export interface StudentPracticeReviewItem {
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  media_keys: string[];
  poin: number;
  student_answer: string | null;
  item_status: string;
  earned_points: number;
  reused_in_official_exam: boolean;
  kunci_jawaban: string | null;
  pembahasan: string | null;
  notice?: string | null;
}

export interface StudentPracticeReviewPayload {
  ok: boolean;
  attempt_id: string;
  mode: 'PRACTICE';
  paket_id: string;
  nama_paket: string;
  mapel: string;
  nilai: number | null;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  submitted_at: string | null;
  items: StudentPracticeReviewItem[];
  server_now: string;
}

export async function fetchStudentPracticeReviewRpc(
  accessToken: string,
  attemptId: string
): Promise<StudentPracticeReviewPayload> {
  return callInsforgeRpc<StudentPracticeReviewPayload>('rpc_get_student_practice_review', accessToken, {
    p_attempt_id: attemptId,
  });
}
