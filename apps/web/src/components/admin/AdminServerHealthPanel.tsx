import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Database, HardDrive, Radio, RefreshCw, Server, ShieldCheck } from 'lucide-react';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { AdminFeedbackBanner } from '@/components/admin/AdminSharedHelpers';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  extractAdminErrorInfo,
  fetchAdminServerHealth,
  triggerAdminMediaReconcile,
  type AdminServerHealthPayload,
} from '@/lib/adminApi';

export interface AdminServerHealthPanelProps {
  accessToken: string;
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'TIDAK TERSEDIA';
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}

function formatUptime(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return 'TIDAK TERSEDIA';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days}h ${hours}j ${mins}m`;
  if (hours > 0) return `${hours}j ${mins}m`;
  return `${mins}m ${Math.floor(sec % 60)}d`;
}

function snapshotStatusBadge(status: string | undefined) {
  if (status === 'FRESH') return <Badge variant="success" dot>SEGAR</Badge>;
  if (status === 'STALE') return <Badge variant="warning" dot>USANG (&gt;15m)</Badge>;
  if (status === 'UNVERIFIED') return <Badge variant="warning" dot>BELUM TERVERIFIKASI</Badge>;
  return <Badge variant="neutral" dot>TIDAK TERSEDIA</Badge>;
}

const serviceStatusLabels: Record<string, string> = {
  active: 'Berjalan', inactive: 'Berhenti', failed: 'Gagal',
  activating: 'Memulai', deactivating: 'Menghentikan', reloading: 'Memuat ulang',
};

const certificateStatusLabels: Record<string, string> = {
  OK: 'Berlaku', EXPIRING_SOON: 'Hampir kedaluwarsa', EXPIRED: 'Kedaluwarsa',
};

/**
 * FD-ADM-02: Administrator Server Health & Operational Telemetry Panel.
 * Manual refresh ONLY (zero automatic interval polling) with honest unavailable/stale reporting.
 */
export const AdminServerHealthPanel: React.FC<AdminServerHealthPanelProps> = ({ accessToken }) => {
  const [data, setData] = useState<AdminServerHealthPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconciling, setReconciling] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const tokenRef = useRef(accessToken);
  tokenRef.current = accessToken;
  const loadHealth = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setFeedbackError(null);
      try {
        const res = await fetchAdminServerHealth(tokenRef.current, refresh);
        setData(res);
      } catch (err) {
        setFeedbackError(extractAdminErrorInfo(err));
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  const handleMediaReconcile = async () => {
    if (reconciling) return;
    setReconciling(true);
    setFeedbackSuccess(null);
    setFeedbackError(null);
    try {
      const report = await triggerAdminMediaReconcile(accessToken);
      const checked = Number(report.examined ?? 0);
      const unresolved = Number(report.corruptJournalEntries ?? 0) + (Array.isArray(report.failures) ? report.failures.length : 0);
      const deferred = Number(report.deferredInFlight ?? 0) + Number(report.deferredWithinGrace ?? 0);
      setFeedbackSuccess(
        `Pemeriksaan selesai. ${checked} entri diperiksa, ${deferred} ditunda, ${unresolved} perlu ditinjau.`
      );
      await loadHealth(true);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setReconciling(false);
    }
  };

  const pendingJournalCount = data?.media.configured
    ? Object.values(data.media.journalPending ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0)
    : '—';

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={feedbackError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setFeedbackError(null);
        }}
      />

      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Ringkasan layanan ujian
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Pilih Muat ulang untuk melihat pembacaan terbaru.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={loading}
              onClick={() => void loadHealth(true)}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Muat ulang</span>
            </Button>
          </div>
        </div>

        {!data && loading ? (
          <p className="py-6 text-xs text-[var(--fg-muted)]">Memuat kondisi layanan…</p>
        ) : !data && feedbackError ? (
          <div className="pt-4">
            <HumanReadableErrorAlert whatHappened={feedbackError.title} whatToDoNext={feedbackError.hint} />
          </div>
        ) : data ? (
          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[var(--fg-primary)]">Kesiapan operasional</span>
                <Badge
                  variant={
                    data.runtime.operationalAuthorization === 'OWNER_GO_RECORDED'
                      ? 'success'
                      : data.runtime.operationalAuthorization === 'UNVERIFIED'
                        ? 'warning'
                        : 'danger'
                  }
                  dot
                >
                  {data.runtime.operationalAuthorization === 'OWNER_GO_RECORDED' ? 'Diotorisasi' : 'Belum terverifikasi'}
                </Badge>
                {data.runtime.maintenanceMode && <Badge variant="warning">MODE PEMELIHARAAN</Badge>}
                {data.cached && (
                  <Badge variant="neutral">Pembacaan sebelumnya</Badge>
                )}
              </div>
              <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                Waktu Server: {new Date(data.serverNow).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                    <Server className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                    Beban server
                  </span>
                  <Badge variant={data.host.cpuStatus === 'MEASURED' ? 'success' : 'neutral'}>
                    {data.host.cpuStatus === 'MEASURED' ? 'TERUKUR' : 'KALIBRASI'}
                  </Badge>
                </div>
                <p className="tabular-nums text-[var(--fg-secondary)]">
                  CPU:{' '}
                  <strong>
                    {typeof data.host.cpuUsagePercent === 'number' ? `${data.host.cpuUsagePercent}%` : 'Belum terukur'}
                  </strong>{' '}
                  ({data.host.cpuCores ?? '—'} inti)
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Beban rata-rata {data.host.loadAvg1m ?? '—'} / {data.host.loadAvg5m ?? '—'} / {data.host.loadAvg15m ?? '—'}
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Layanan berjalan {formatUptime(data.runtime.processUptimeSeconds)} · Memori {formatBytes(data.runtime.processRssBytes)}
                </p>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                    <HardDrive className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                    Memori &amp; Disk Server
                  </span>
                  <Badge variant={data.disk.status === 'AVAILABLE' ? 'success' : 'neutral'}>
                    {data.disk.status === 'AVAILABLE' ? 'TERSEDIA' : 'TIDAK TERSEDIA'}
                  </Badge>
                </div>
                <p className="tabular-nums text-[var(--fg-secondary)]">
                  Memori server <strong>{formatBytes(data.host.memUsedBytes)}</strong> / {formatBytes(data.host.memTotalBytes)} (
                  {data.host.memUsedPct ?? '-'}%)
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Penyimpanan {formatBytes(data.disk.freeBytes)} bebas ({data.disk.usedPct ?? '-'}% terpakai)
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Memori cadangan{' '}
                  {data.host.swap.status === 'AVAILABLE'
                    ? `${formatBytes(data.host.swap.swapFreeBytes)} bebas / ${formatBytes(data.host.swap.swapTotalBytes)}`
                    : data.host.swap.status === 'UNSUPPORTED' ? 'tidak didukung di sistem ini'
                      : data.host.swap.status === 'FAILED' ? 'gagal dibaca' : 'tidak tersedia'}
                </p>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                    <Database className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                    Basis data
                  </span>
                  <Badge variant={data.database.status === 'OK' ? 'success' : 'danger'} dot>
                    {data.database.status === 'OK' ? 'Tersedia' : 'Perlu ditinjau'}
                  </Badge>
                </div>
                <p className="tabular-nums text-[var(--fg-secondary)]">
                  Waktu respons <strong>{data.database.pingLatencyMs} ms</strong>
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Sambungan total {data.database.poolTotal ?? '—'} · tersedia {data.database.poolIdle ?? '—'} · menunggu{' '}
                  {data.database.poolWaiting ?? '—'}
                </p>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                    <Radio className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                    Pembaruan ruang dan media
                  </span>
                  <Badge variant={data.media.status === 'OK' ? 'success' : 'warning'}>
                    {!data.media.configured ? 'Belum disiapkan' : data.media.status === 'OK' ? 'Tersedia' : 'Perlu ditinjau'}
                  </Badge>
                </div>
                <p className="tabular-nums text-[var(--fg-secondary)]">
                  Sambungan aktif <strong>{data.realtime.activeStreams ?? '—'}</strong> · Kanal:{' '}
                  {data.realtime.channels ?? '—'}
                </p>
                <p className="tabular-nums text-[11px] text-[var(--fg-muted)]">
                  Jurnal Media: {pendingJournalCount} tertunda · {data.media.configured ? data.media.journalCorrupt ?? '—' : '—'} bermasalah
                </p>
                <details className="pt-1 space-y-2">
                  <summary className="cursor-pointer font-semibold">Pemeliharaan media</summary>
                  <p>{data.examState === 'ACTIVE' ? 'Ujian sedang berlangsung.' : data.examState === 'INACTIVE' ? 'Tidak ada ujian aktif pada periode berjalan.' : 'Keadaan ujian belum dapat dipastikan.'}</p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!data.media.configured || loading || reconciling || data.examState !== 'INACTIVE'}
                    loading={reconciling}
                    onClick={confirmedStaffHandler(
                      {
                        kind: 'STATUS',
                        action: 'Jalankan rekonsiliasi jurnal media lokal',
                        target: 'Penyimpanan media soal',
                        consequences: [
                          'Memeriksa dan menyelaraskan catatan media yang tertunda.',
                          'Berkas gambar ujian yang sah dan aktif tidak akan dihapus.',
                        ],
                      },
                      handleMediaReconcile
                    )}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Periksa dan selaraskan media</span>
                  </Button>
                </details>
              </div>
            </div>

            <details className="rounded-lg border border-[var(--border-subtle)] p-3.5 text-xs space-y-2">
              <summary className="cursor-pointer font-semibold">Diagnostik layanan dan cadangan</summary>
              <p>Sumber pembacaan server sekolah · {data.hostSnapshot.collectedAt ? new Date(data.hostSnapshot.collectedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB' : 'waktu tidak tersedia'}</p>
              {snapshotStatusBadge(data.hostSnapshot?.status)}
              {(data.hostSnapshot.status === 'UNAVAILABLE' || data.hostSnapshot.status === 'UNVERIFIED') ? (
                <Alert variant="info" title="Pembacaan layanan belum tersedia">
                  {data.hostSnapshot.reason === 'NOT_CONFIGURED' ? 'Sumber diagnostik belum disiapkan.'
                    : data.hostSnapshot.status === 'UNVERIFIED' ? 'Waktu pengambilan diagnostik belum dapat dipastikan.'
                      : 'Pembacaan terbaru gagal. Hubungi pengelola sistem sekolah.'}
                </Alert>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 pt-1">
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                    <p className="font-semibold text-[var(--fg-primary)]">Layanan Sistem</p>
                    <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
                      Basis data {serviceStatusLabels[data.hostSnapshot.services?.postgresql ?? ''] ?? 'tidak diketahui'} · Gerbang web{' '}
                      {serviceStatusLabels[data.hostSnapshot.services?.nginx ?? ''] ?? 'tidak diketahui'} · Aplikasi{' '}
                      {serviceStatusLabels[data.hostSnapshot.services?.masServer ?? ''] ?? 'tidak diketahui'}
                    </p>
                  </div>
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                    <p className="font-semibold text-[var(--fg-primary)]">Cadangan Terakhir</p>
                    <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
                      Integritas belum terverifikasi · Usia:{' '}
                      {data.hostSnapshot.backup?.ageHours !== null && data.hostSnapshot.backup?.ageHours !== undefined
                        ? `${data.hostSnapshot.backup.ageHours} jam`
                        : 'TIDAK TERSEDIA'}
                    </p>
                  </div>
                  <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                    <p className="font-semibold text-[var(--fg-primary)]">Sertifikat keamanan</p>
                    <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
                      {certificateStatusLabels[data.hostSnapshot.tls?.status ?? ''] ?? 'Tidak tersedia'}
                      {typeof data.hostSnapshot.tls?.daysRemaining === 'number' && data.hostSnapshot.tls.daysRemaining > 0
                        ? ` · tersisa ${data.hostSnapshot.tls.daysRemaining} hari` : ''}
                    </p>
                  </div>
                </div>
              )}
            </details>
          </div>
        ) : null}
      </Card>
    </div>
  );
};

export default AdminServerHealthPanel;
