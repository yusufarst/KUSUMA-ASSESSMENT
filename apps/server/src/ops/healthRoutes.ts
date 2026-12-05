import fs from 'node:fs';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { checkExamContinuityStateInTx } from '../gateway/acxGuard.js';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { LocalMediaStore } from '../media/localStore.js';
import { summarizeMediaJournal } from '../media/reconcile.js';
import type { RealtimeHub } from '../realtime/hub.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
} from '../simulation/routes.js';
import { mapSl5Error, sendSl5Json } from '../sl5/http.js';

export const ADMIN_SERVER_HEALTH_PATH = '/api/admin/server-health';

const SNAPSHOT_MAX_BYTES = 65_536;
const SNAPSHOT_STALE_AFTER_MS = 15 * 60_000;
const HEALTH_CACHE_TTL_MS = 10_000;
const REFRESH_THROTTLE_MS = 2_000;

interface CpuTickSnapshot {
  idle: number;
  total: number;
}

function readCpuTickSnapshot(): CpuTickSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

async function readLinuxSwapInfo(): Promise<{
  status: 'AVAILABLE' | 'UNAVAILABLE';
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
}> {
  if (process.platform !== 'linux') {
    return { status: 'UNAVAILABLE', swapTotalBytes: null, swapFreeBytes: null };
  }
  try {
    const text = await fs.promises.readFile('/proc/meminfo', 'utf8');
    let totalKb: number | null = null;
    let freeKb: number | null = null;
    for (const line of text.split('\n')) {
      if (line.startsWith('SwapTotal:')) {
        const val = Number.parseInt(line.replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(val)) totalKb = val;
      } else if (line.startsWith('SwapFree:')) {
        const val = Number.parseInt(line.replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(val)) freeKb = val;
      }
    }
    if (totalKb === null || freeKb === null) {
      return { status: 'UNAVAILABLE', swapTotalBytes: null, swapFreeBytes: null };
    }
    return {
      status: 'AVAILABLE',
      swapTotalBytes: totalKb * 1024,
      swapFreeBytes: freeKb * 1024,
    };
  } catch {
    return { status: 'UNAVAILABLE', swapTotalBytes: null, swapFreeBytes: null };
  }
}

async function readDiskUsage(targetPath: string): Promise<Record<string, unknown>> {
  try {
    const stats = await fs.promises.statfs(targetPath);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(2)) : null;
    return {
      status: 'AVAILABLE',
      totalBytes,
      freeBytes,
      usedBytes,
      usedPct,
      freeInodes: stats.files > 0 ? Number(stats.ffree) : null,
    };
  } catch {
    return {
      status: 'UNAVAILABLE',
      pathChecked: targetPath,
      totalBytes: null,
      freeBytes: null,
      usedBytes: null,
      usedPct: null,
    };
  }
}

function sanitizeOptionalHostSnapshot(filePath: string | undefined): Promise<Record<string, unknown>> {
  if (!filePath) {
    return Promise.resolve({
      status: 'UNAVAILABLE',
      reason: 'NOT_CONFIGURED',
      collectedAt: null,
      ageSeconds: null,
      services: null,
      backup: null,
      tls: null,
      mounts: null,
    });
  }
  return (async () => {
    try {
      const file = await fs.promises.open(filePath, 'r');
      let parsed: unknown;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size <= 0 || stat.size > SNAPSHOT_MAX_BYTES) throw new Error('Snapshot di luar batas');
        const contents = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1);
        let length = 0;
        while (length < contents.length) {
          const { bytesRead } = await file.read(contents, length, contents.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > SNAPSHOT_MAX_BYTES) throw new Error('Snapshot di luar batas');
        parsed = JSON.parse(contents.toString('utf8', 0, length));
      } finally {
        await file.close();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          status: 'UNAVAILABLE',
          reason: 'INVALID_SNAPSHOT_JSON',
          collectedAt: null,
          ageSeconds: null,
          services: null,
          backup: null,
          tls: null,
          mounts: null,
        };
      }
      const obj = parsed as Record<string, unknown>;
      const collectedAtRaw = typeof obj.collected_at === 'string' ? obj.collected_at : null;
      const collectedMs = collectedAtRaw ? Date.parse(collectedAtRaw) : Number.NaN;
      const ageMs = Date.now() - collectedMs;
      const isTimestampValid = Number.isFinite(ageMs) && ageMs >= 0;
      const ageSeconds = isTimestampValid
        ? Math.round(ageMs / 1000)
        : null;
      const isFresh = isTimestampValid && ageMs <= SNAPSHOT_STALE_AFTER_MS;

      const servicesRaw =
        obj.services && typeof obj.services === 'object' && !Array.isArray(obj.services)
          ? (obj.services as Record<string, unknown>)
          : null;
      const services = servicesRaw
        ? {
            postgresql: typeof servicesRaw.postgresql === 'string' ? servicesRaw.postgresql.slice(0, 32) : 'UNKNOWN',
            nginx: typeof servicesRaw.nginx === 'string' ? servicesRaw.nginx.slice(0, 32) : 'UNKNOWN',
            masServer: typeof servicesRaw.mas_server === 'string' ? servicesRaw.mas_server.slice(0, 32) : 'UNKNOWN',
          }
        : null;

      const backupRaw =
        obj.backup && typeof obj.backup === 'object' && !Array.isArray(obj.backup)
          ? (obj.backup as Record<string, unknown>)
          : null;
      const backup = backupRaw
        ? {
            latestAt: typeof backupRaw.latest_at === 'string' ? backupRaw.latest_at.slice(0, 64) : null,
            ageHours:
              typeof backupRaw.age_hours === 'number' && Number.isFinite(backupRaw.age_hours)
                ? Number(backupRaw.age_hours.toFixed(2))
                : null,
            status: 'UNVERIFIED',
          }
        : null;

      const tlsRaw =
        obj.tls && typeof obj.tls === 'object' && !Array.isArray(obj.tls)
          ? (obj.tls as Record<string, unknown>)
          : null;
      const tls = tlsRaw
        ? {
            daysRemaining:
              typeof tlsRaw.days_remaining === 'number' && Number.isFinite(tlsRaw.days_remaining)
                ? Math.trunc(tlsRaw.days_remaining)
                : null,
            expiresAt: typeof tlsRaw.expires_at === 'string' ? tlsRaw.expires_at.slice(0, 64) : null,
            status: typeof tlsRaw.status === 'string' ? tlsRaw.status.slice(0, 32) : 'UNKNOWN',
          }
        : null;

      const mounts = Array.isArray(obj.mounts)
        ? obj.mounts
            .slice(0, 8)
            .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object' && !Array.isArray(m))
            .map((m) => ({
              mount: typeof m.mount === 'string' ? m.mount.slice(0, 64) : '/',
              usedPct: typeof m.used_pct === 'number' && Number.isFinite(m.used_pct) ? Number(m.used_pct.toFixed(1)) : null,
              availGb: typeof m.avail_gb === 'number' && Number.isFinite(m.avail_gb) ? Number(m.avail_gb.toFixed(2)) : null,
            }))
        : null;

      return {
        status: !isTimestampValid ? 'UNVERIFIED' : isFresh ? 'FRESH' : 'STALE',
        reason: !isTimestampValid ? 'INVALID_SNAPSHOT_TIMESTAMP' : isFresh ? null : 'SNAPSHOT_OLDER_THAN_15M',
        collectedAt: collectedAtRaw,
        ageSeconds,
        services,
        backup,
        tls,
        mounts,
      };
    } catch {
      return {
        status: 'UNAVAILABLE',
        reason: 'SNAPSHOT_READ_OR_PARSE_FAILED',
        collectedAt: null,
        ageSeconds: null,
        services: null,
        backup: null,
        tls: null,
        mounts: null,
      };
    }
  })();
}

export interface OpsHealthRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
  readonly mediaStore: LocalMediaStore | null;
  readonly realtimeHub: RealtimeHub;
}

export function registerOpsHealthRoutes(app: FastifyInstance, deps: OpsHealthRoutesDeps): void {
  const { config, pool, authService, mediaStore, realtimeHub } = deps;
  let prevCpuTicks: CpuTickSnapshot | null = null;
  let cachedPayload: { data: Record<string, unknown>; fetchedAtMs: number } | null = null;
  let lastManualRefreshMs = 0;
  let inflightCollect: Promise<Record<string, unknown>> | null = null;

  async function collectSnapshot(callerCtx: Awaited<ReturnType<typeof authenticateGatewayCaller>>): Promise<Record<string, unknown>> {
    const nowMs = Date.now();
    const curCpu = readCpuTickSnapshot();
    let cpuUsagePercent: number | null = null;
    let cpuStatus: 'MEASURED' | 'CALIBRATING' = 'CALIBRATING';
    if (prevCpuTicks) {
      const totalDelta = curCpu.total - prevCpuTicks.total;
      const idleDelta = curCpu.idle - prevCpuTicks.idle;
      if (totalDelta > 0) {
        cpuUsagePercent = Number(Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)).toFixed(2));
        cpuStatus = 'MEASURED';
      }
    }
    prevCpuTicks = curCpu;

    const pingStart = performance.now();
    const databaseHealth = await withVerifiedSessionDbContext(pool, callerCtx.claimContext, async (tx) => {
      await tx.query('SELECT 1;');
      const pingLatencyMs = Number((performance.now() - pingStart).toFixed(2));
      const continuity = await checkExamContinuityStateInTx(tx);
      return { pingLatencyMs, examState: continuity.continuityState };
    }, { requiredRoles: ['ADMIN'], statementTimeoutMs: 4_000 });

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const memUsedPct = totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(2)) : null;
    const swap = await readLinuxSwapInfo();
    const disk = await readDiskUsage(mediaStore?.rootDir ?? process.cwd());
    const memUsage = process.memoryUsage();

    let mediaInfo: Record<string, unknown>;
    if (!mediaStore || !config.media) {
      mediaInfo = {
        configured: false,
        status: 'DISABLED_FAIL_CLOSED',
        delivery: null,
        store: null,
        journalPending: {},
        journalCorrupt: 0,
      };
    } else {
      try {
        await mediaStore.init();
        const journalSummary = await summarizeMediaJournal(mediaStore);
        mediaInfo = {
          configured: true,
          status: journalSummary.corrupt > 0 ? 'ATTENTION_REQUIRED' : 'OK',
          delivery: config.media.delivery,
          store: mediaStore.stats(),
          freeBytes: await mediaStore.freeBytes(),
          minFreeBytes: mediaStore.minFreeBytes,
          journalPending: journalSummary.pending,
          journalCorrupt: journalSummary.corrupt,
        };
      } catch {
        mediaInfo = {
          configured: true,
          status: 'UNAVAILABLE',
          delivery: config.media.delivery,
          store: null,
          journalPending: {},
          journalCorrupt: 0,
        };
      }
    }

    const hostSnapshot = await sanitizeOptionalHostSnapshot(config.ops?.healthSnapshotFile);
    const load = os.loadavg();

    return {
      ok: true,
      serverNow: new Date(nowMs).toISOString(),
      runtime: {
        operationalAuthorization: config.ops?.operationalAuthorization ?? 'UNVERIFIED',
        maintenanceMode: Boolean(config.ops?.maintenanceMode),
        nodeVersion: process.version,
        platform: process.platform,
        processUptimeSeconds: Math.round(process.uptime()),
        processRssBytes: memUsage.rss,
        processHeapUsedBytes: memUsage.heapUsed,
      },
      host: {
        cpuStatus,
        cpuUsagePercent,
        cpuCores: os.cpus().length,
        loadAvg1m: Number((load[0] ?? 0).toFixed(2)),
        loadAvg5m: Number((load[1] ?? 0).toFixed(2)),
        loadAvg15m: Number((load[2] ?? 0).toFixed(2)),
        memTotalBytes: totalMem,
        memFreeBytes: freeMem,
        memUsedBytes: usedMem,
        memUsedPct,
        swap,
        uptimeSeconds: Math.round(os.uptime()),
      },
      disk,
      database: {
        status: 'OK',
        pingLatencyMs: databaseHealth.pingLatencyMs,
        poolTotal: typeof pool.totalCount === 'number' ? pool.totalCount : null,
        poolIdle: typeof pool.idleCount === 'number' ? pool.idleCount : null,
        poolWaiting: typeof pool.waitingCount === 'number' ? pool.waitingCount : null,
      },
      media: mediaInfo,
      realtime: realtimeHub.stats(),
      examState: databaseHealth.examState,
      hostSnapshot,
    };
  }

  app.get(ADMIN_SERVER_HEALTH_PATH, async (request, reply) => {
    try {
      const callerCtx = await authenticateGatewayCaller(request, authService, config, {
        allowMustChangePassword: false,
        requiredRoles: ['ADMIN'],
      });
      assertOfficialEnvironmentRequest(request, callerCtx);

      const q = (request.query ?? {}) as { refresh?: unknown };
      const forceRefresh = q.refresh === '1' || q.refresh === 'true';
      const nowMs = Date.now();
      const cacheFresh = cachedPayload && nowMs - cachedPayload.fetchedAtMs < HEALTH_CACHE_TTL_MS;

      if (cacheFresh && (!forceRefresh || nowMs - lastManualRefreshMs < REFRESH_THROTTLE_MS)) {
        return sendSl5Json(reply, 200, {
          ...cachedPayload!.data,
          cached: true,
          cacheAgeMs: nowMs - cachedPayload!.fetchedAtMs,
        });
      }

      if (forceRefresh) {
        lastManualRefreshMs = nowMs;
      }

      if (!inflightCollect) {
        inflightCollect = collectSnapshot(callerCtx).finally(() => {
          inflightCollect = null;
        });
      }
      const data = await inflightCollect;
      cachedPayload = { data, fetchedAtMs: Date.now() };
      return sendSl5Json(reply, 200, {
        ...data,
        cached: false,
        cacheAgeMs: 0,
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}
