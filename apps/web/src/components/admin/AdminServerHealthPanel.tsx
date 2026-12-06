import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Activity, AlertTriangle, Database, HardDrive, KeyRound, Radio, RefreshCw, Server, ShieldCheck } from 'lucide-react';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { AdminFeedbackBanner } from '@/components/admin/AdminSharedHelpers';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import {
  extractAdminErrorInfo,
  fetchAdminServerHealth,
  fetchMediaMaintenanceFenceStatus,
  recoverMediaMaintenanceFence,
  triggerAdminMediaReconcile,
  type AdminServerHealthPayload,
  type MediaMaintenanceFenceStatus,
} from '@/lib/adminApi';
import {
  type AdminObservabilityPayload,
  fetchAdminObservability,
} from '@/lib/l41Api';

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
  const [fence, setFence] = useState<MediaMaintenanceFenceStatus | null>(null);
  const [fenceUnavailable, setFenceUnavailable] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [recoverReason, setRecoverReason] = useState('');
  const [recoverTakeover, setRecoverTakeover] = useState(false);
  const [recoverPassword, setRecoverPassword] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [recoverDialogError, setRecoverDialogError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const [obsData, setObsData] = useState<AdminObservabilityPayload | null>(null);
  const [obsLoading, setObsLoading] = useState(false);
  const [obsError, setObsError] = useState<string | null>(null);
  const obsInflightRef = useRef(false);
  const fenceFormId = useId();

  const tokenRef = useRef(accessToken);
  tokenRef.current = accessToken;

  const loadObservability = useCallback(async () => {
    if (obsInflightRef.current) return;
    obsInflightRef.current = true;
    setObsLoading(true);
    setObsError(null);
    try {
      const next = await fetchAdminObservability(tokenRef.current);
      setObsData(next);
    } catch (err) {
      const info = extractAdminErrorInfo(err);
      setObsError(info.title);
    } finally {
      obsInflightRef.current = false;
      setObsLoading(false);
    }
  }, []);
  const loadHealth = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setFeedbackError(null);
      try {
        const [healthRes, fenceRes] = await Promise.allSettled([
          fetchAdminServerHealth(tokenRef.current, refresh),
          fetchMediaMaintenanceFenceStatus(tokenRef.current),
        ]);
        if (healthRes.status === 'fulfilled') {
          setData(healthRes.value);
        } else {
          setFeedbackError(extractAdminErrorInfo(healthRes.reason));
        }
        if (fenceRes.status === 'fulfilled') {
          setFence(fenceRes.value);
          setFenceUnavailable(false);
        } else {
          setFence(null);
          setFenceUnavailable(true);
        }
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

  const openRecoverDialog = () => {
    setRecoverReason('');
    setRecoverTakeover(false);
    setRecoverPassword('');
    setRecoverDialogError(null);
    setRecoverOpen(true);
  };

  const handleRecoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fence?.fence_id || recovering) return;
    const trimmedReason = recoverReason.trim();
    if (trimmedReason.length < 10 || trimmedReason.length > 300) {
      setRecoverDialogError('Alasan pemulihan wajib diisi 10–300 karakter.');
      return;
    }
    if (!recoverPassword) {
      setRecoverDialogError('Masukkan ulang kata sandi Admin untuk tindakan sensitif ini.');
      return;
    }
    if (!fence.owned_by_caller_session && (fence.actor_session_active || !recoverTakeover)) {
      setRecoverDialogError('Pengambilalihan memerlukan sesi pemilik tidak aktif dan persetujuan eksplisit.');
      return;
    }
    setRecovering(true);
    setRecoverDialogError(null);
    setFeedbackSuccess(null);
    try {
      const result = await recoverMediaMaintenanceFence(
        accessToken,
        {
          expected_fence_id: fence.fence_id,
          reason: trimmedReason,
          takeover_revoked_session: !fence.owned_by_caller_session && recoverTakeover,
        },
        { reauthPassword: recoverPassword }
      );
      setRecoverOpen(false);
      setFeedbackSuccess(
        result.alreadyClear
          ? 'Penanda pemeliharaan sudah bersih sebelumnya; tidak ada perubahan lanjutan.'
          : `Penanda pemeliharaan media berhasil dipulihkan (${Number(result.examined ?? 0)} entri jurnal diperiksa).`
      );
      await loadHealth(true);
    } catch (err) {
      const info = extractAdminErrorInfo(err);
      setRecoverDialogError(`${info.title} ${info.hint}`.trim());
    } finally {
      setRecoverPassword('');
      setRecovering(false);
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
                  <p className="text-[11px] text-[var(--fg-secondary)]">
                    Penanda pemeliharaan:{' '}
                    {fenceUnavailable
                      ? 'TIDAK TERSEDIA'
                      : fence?.active
                        ? `Aktif (${fence.fence_id}) · ${
                            fence.owned_by_caller_session
                              ? 'Dimiliki sesi Anda'
                              : fence.actor_session_active
                                ? 'Sesi pemilik masih aktif'
                                : 'Sesi pemilik sudah dicabut/berakhir'
                          }`
                        : 'Bersih (tidak ada pengunci tertinggal)'}
                  </p>
                  <div className="flex flex-wrap gap-2">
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
                    {fence?.active && (
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        disabled={loading || reconciling || data.examState === 'ACTIVE'}
                        onClick={openRecoverDialog}
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Pulihkan Penanda Media</span>
                      </Button>
                    )}
                  </div>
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

            <details
              className="rounded-lg border border-[var(--border-subtle)] p-3.5 text-xs space-y-2.5"
              onToggle={(e) => {
                if ((e.currentTarget as HTMLDetailsElement).open && !obsData && !obsInflightRef.current) {
                  void loadObservability();
                }
              }}
            >
              <summary
                className="cursor-pointer font-semibold"
                onClick={(e) => {
                  const parentDetails = (e.currentTarget as HTMLElement).parentElement as HTMLDetailsElement | null;
                  if (parentDetails && !parentDetails.open && !obsData && !obsInflightRef.current) {
                    void loadObservability();
                  }
                }}
              >
                Observabilitas &amp; RUM Lokal
              </summary>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Ringkasan agregat pelacakan W3C <code className="font-mono">traceparent</code> dan telemetri RUM lokal bebas PII (retensi 24 jam).
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={obsLoading}
                  onClick={() => void loadObservability()}
                >
                  {obsLoading ? 'Memuat...' : 'Muat Ulang Observabilitas'}
                </Button>
              </div>
              {obsError ? (
                <Alert variant="danger" title="Gagal memuat observabilitas lokal">
                  {obsError}
                </Alert>
              ) : obsLoading && !obsData ? (
                <p className="text-[var(--fg-muted)]">Mengambil ringkasan pelacakan &amp; RUM lokal...</p>
              ) : obsData ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                      <p className="font-semibold text-[var(--fg-primary)]">Pelacakan Operasi</p>
                      <p className="mt-0.5 tabular-nums text-[11px] text-[var(--fg-secondary)]">
                        {obsData.tracing.totalRecordedCount} permintaan tercatat · {obsData.tracing.operations.length} rute
                      </p>
                    </div>
                    <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                      <p className="font-semibold text-[var(--fg-primary)]">Sampel RUM Lokal</p>
                      <p className="mt-0.5 tabular-nums text-[11px] text-[var(--fg-secondary)]">
                        {obsData.rum.totalAcceptedSamples} sampel ({obsData.rum.activeBuckets} kelompok rute) · retensi {obsData.rum.retentionHours} jam
                      </p>
                    </div>
                    <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2">
                      <p className="font-semibold text-[var(--fg-primary)]">Ringkasan Vitals p75</p>
                      <p className="mt-0.5 tabular-nums text-[11px] text-[var(--fg-secondary)]">
                        LCP {obsData.rum.overall.lcpP75Ms ?? '-'} ms · CLS {obsData.rum.overall.clsP75 ?? '-'} · INP {obsData.rum.overall.inpP75Ms ?? '-'} ms
                      </p>
                    </div>
                  </div>
                  {obsData.tracing.operations.length > 0 && (
                    <div className="space-y-1">
                      <p className="font-semibold text-[var(--fg-primary)]">Operasi Teratas (p50 / p95)</p>
                      <ul className="divide-y divide-[var(--border-subtle)] rounded border border-[var(--border-subtle)]">
                        {obsData.tracing.operations.slice(0, 6).map((op) => (
                          <li key={op.operation} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 tabular-nums">
                            <span className="font-mono text-[11px] text-[var(--fg-primary)]">{op.operation}</span>
                            <span className="text-[11px] text-[var(--fg-secondary)]">
                              {op.count}× · p50 {op.p50Ms} ms · p95 {op.p95Ms} ms · galat {op.errorCount}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {obsData.rum.buckets.length === 0 ? (
                    <p className="text-[11px] text-[var(--fg-muted)]">Belum ada sampel RUM lokal terkumpul pada jendela retensi aktif.</p>
                  ) : (
                    <div className="space-y-1">
                      <p className="font-semibold text-[var(--fg-primary)]">Rincian RUM per Rute</p>
                      <ul className="divide-y divide-[var(--border-subtle)] rounded border border-[var(--border-subtle)]">
                        {obsData.rum.buckets.slice(0, 6).map((bucket) => (
                          <li key={`${bucket.route}-${bucket.deviceClass}`} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 tabular-nums">
                            <span className="font-mono text-[11px] text-[var(--fg-primary)]">
                              {bucket.route} ({bucket.deviceClass})
                            </span>
                            <span className="text-[11px] text-[var(--fg-secondary)]">
                              {bucket.samples} sampel · LCP {bucket.lcpP75Ms ?? '-'} ms · CLS {bucket.clsP75 ?? '-'} · TTFB {bucket.ttfbP75Ms ?? '-'} ms
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : null}
            </details>
          </div>
        ) : null}
      </Card>

      <NativeDialog
        open={recoverOpen}
        onOpenChange={(open) => {
          if (!open && !recovering) {
            setRecoverPassword('');
            setRecoverOpen(false);
          }
        }}
        title="Pulihkan Penanda Pemeliharaan Media"
        description="Gunakan hanya jika proses rekonsiliasi media sebelumnya terhenti dan tidak ada ujian yang aktif."
        closedBy="any"
      >
        <form onSubmit={(e) => void handleRecoverSubmit(e)} className="space-y-3 text-xs">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-2.5 space-y-1">
            <p className="text-[var(--fg-muted)]">ID Penanda Aktif (Expected Fence ID)</p>
            <p className="font-mono font-semibold text-[var(--fg-primary)] break-all">
              {fence?.fence_id ?? '—'}
            </p>
            <p className="text-[11px] text-[var(--fg-secondary)]">
              Status pemilik:{' '}
              {fence?.owned_by_caller_session
                ? 'Sesi Admin Anda saat ini'
                : fence?.actor_session_active
                  ? 'Sesi Admin lain masih aktif (wajib dicabut dulu di Manajemen Sesi)'
                  : 'Sesi pemilik sudah dicabut atau kedaluwarsa'}
            </p>
          </div>

          {fence && !fence.owned_by_caller_session && fence.actor_session_active && (
            <Alert variant="warning" title="Sesi Pemilik Penanda Masih Aktif">
              <span className="inline-flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Pengambilalihan diblokir server selama sesi Admin pemilik penanda masih aktif. Cabut sesi pemilik lewat menu Akun &amp; Sesi Aktif terlebih dahulu.
                </span>
              </span>
            </Alert>
          )}

          {fence && !fence.owned_by_caller_session && !fence.actor_session_active && (
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/40 p-2.5">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--brand-primary)]"
                checked={recoverTakeover}
                onChange={(e) => setRecoverTakeover(e.target.checked)}
              />
              <span className="text-[var(--fg-primary)]">
                Saya mengonfirmasi pengambilalihan penanda pemeliharaan dari sesi Admin yang telah dicabut/berakhir.
              </span>
            </label>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${fenceFormId}-reason`} requiredMark>
              Alasan Pemulihan (10–300 karakter)
            </Label>
            <Input
              id={`${fenceFormId}-reason`}
              value={recoverReason}
              onChange={(e) => setRecoverReason(e.target.value)}
              placeholder="Contoh: Worker media terhenti mendadak pascapemeliharaan offline"
              maxLength={300}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${fenceFormId}-pass`} requiredMark>
              Konfirmasi Kata Sandi Admin (Re-autentikasi)
            </Label>
            <Input
              id={`${fenceFormId}-pass`}
              type="password"
              autoComplete="current-password"
              value={recoverPassword}
              onChange={(e) => setRecoverPassword(e.target.value)}
              placeholder="Masukkan kata sandi akun Admin Anda"
            />
          </div>

          {recoverDialogError && (
            <p role="alert" className="font-medium text-[var(--status-danger)]">
              {recoverDialogError}
            </p>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              disabled={recovering}
              onClick={() => {
                setRecoverPassword('');
                setRecoverOpen(false);
              }}
            >
              Batal
            </Button>
            <Button
              type="submit"
              variant="destructive"
              loading={recovering}
              disabled={
                !fence?.fence_id ||
                recoverReason.trim().length < 10 ||
                !recoverPassword ||
                Boolean(!fence.owned_by_caller_session && (fence.actor_session_active || !recoverTakeover))
              }
            >
              Ya, Pulihkan &amp; Selaraskan Media
            </Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};

export default AdminServerHealthPanel;
