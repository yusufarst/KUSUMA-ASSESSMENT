import React, { useEffect, useId, useState } from 'react';
import { Download, Eye, FileSearch, ShieldAlert } from 'lucide-react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Label, Select } from '@/components/ui/input';
import { NativeDialog } from '@/components/ui/dialog';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { triggerBlobDownload } from '@/lib/excelSecurity';
import {
  buildSanitizedForensicReportText,
  formatArrivalContext,
  formatReviewPriorityBand,
  formatSpeedIndicator,
  rankReviewQueueDeterministically,
  type AttemptForensicReportResponse,
  type PostExamParticipantReviewRow,
  type PostExamReviewAnalyticsResponse,
} from '@/lib/postExamAnalytics';
import {
  staffGetAttemptForensicReportRpc,
  staffGetPostExamReviewAnalyticsRpc,
} from '@/lib/sl10GovernanceApi';

export interface AdminPostExamReviewPanelProps {
  accessToken: string;
  packages: ReadonlyArray<{ paket_id: string; nama_paket: string; mapel: string }>;
  selectedPaketId?: string;
  selectedSesiId?: string;
  selectedRuangId?: string;
  selectedPeriodId?: string | null;
}

export const AdminPostExamReviewPanel: React.FC<AdminPostExamReviewPanelProps> = ({
  accessToken,
  packages,
  selectedPaketId,
  selectedSesiId,
  selectedRuangId,
  selectedPeriodId,
}) => {
  const initialPaket =
    selectedPaketId && selectedPaketId !== 'ALL'
      ? selectedPaketId
      : packages[0]?.paket_id ?? '';
  const [paketId, setPaketId] = useState<string>(initialPaket);
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);
  const [analytics, setAnalytics] = useState<PostExamReviewAnalyticsResponse | null>(null);

  const [forensicOpen, setForensicOpen] = useState(false);
  const [forensicLoading, setForensicLoading] = useState(false);
  const [forensicError, setForensicError] = useState<{ title: string; hint: string } | null>(null);
  const [forensicReport, setForensicReport] = useState<AttemptForensicReportResponse | null>(null);

  const pkgSelectId = useId();

  useEffect(() => {
    if (selectedPaketId && selectedPaketId !== 'ALL') {
      setPaketId(selectedPaketId);
    } else if (!paketId && packages[0]?.paket_id) {
      setPaketId(packages[0].paket_id);
    }
  }, [packages, paketId, selectedPaketId]);

  const handleLoadAnalytics = async () => {
    const cleanPaket = paketId.trim();
    if (!cleanPaket) {
      setErrorInfo({
        title: 'Pilih paket soal terlebih dahulu.',
        hint: 'Gunakan pemilih paket untuk memuat indikator tinjauan pasca-ujian secara on-demand.',
      });
      return;
    }
    setLoading(true);
    setErrorInfo(null);
    try {
      const res = await staffGetPostExamReviewAnalyticsRpc(accessToken, {
        paketId: cleanPaket,
        sesiId: selectedSesiId && selectedSesiId !== 'ALL' ? selectedSesiId : null,
        ruangId: selectedRuangId && selectedRuangId !== 'ALL' ? selectedRuangId : null,
        periodId: selectedPeriodId ?? null,
        limit: 200,
      });
      setAnalytics(res);
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  };

  const handleOpenForensic = async (attemptId: string) => {
    setForensicOpen(true);
    setForensicLoading(true);
    setForensicError(null);
    setForensicReport(null);
    try {
      const report = await staffGetAttemptForensicReportRpc(accessToken, attemptId);
      setForensicReport(report);
    } catch (err) {
      setForensicError(extractAdminErrorInfo(err));
    } finally {
      setForensicLoading(false);
    }
  };

  const handleDownloadForensicTxt = () => {
    if (!forensicReport) return;
    const text = buildSanitizedForensicReportText(forensicReport);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const safeSiswa = forensicReport.attempt.id_siswa.replace(/[^A-Za-z0-9_-]/g, '_');
    triggerBlobDownload(blob, `Forensik_${safeSiswa}_${forensicReport.attempt.attempt_id.slice(0, 8)}.txt`);
  };

  const rankedRows = analytics ? rankReviewQueueDeterministically(analytics.participants) : [];

  return (
    <Card className="overflow-hidden border-t-[3px] border-t-[var(--brand-primary)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
        <div className="flex items-start gap-2.5">
          <FileSearch className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-[var(--fg-primary)]">
              Indikator Tinjauan Pasca-Ujian &amp; Forensik Peserta (On-Demand)
            </h3>
            <p className="text-xs text-[var(--fg-secondary)]">
              Alat bantu prioritas tinjauan manusia saja. Nilai dan kelulusan tidak pernah diubah otomatis oleh heuristik.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[12rem] space-y-1">
            <Label htmlFor={pkgSelectId} className="text-[11px]">
              Paket Soal
            </Label>
            <Select
              id={pkgSelectId}
              value={paketId}
              onChange={(e) => setPaketId(e.target.value)}
              className="h-9 text-xs"
            >
              {packages.length === 0 ? (
                <option value="">-- Belum ada paket --</option>
              ) : (
                packages.map((p) => (
                  <option key={p.paket_id} value={p.paket_id}>
                    {p.nama_paket} ({p.mapel})
                  </option>
                ))
              )}
            </Select>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={loading}
            disabled={!paketId}
            onClick={() => void handleLoadAnalytics()}
          >
            Muat Indikator Tinjauan
          </Button>
        </div>
      </div>

      <div className="space-y-4 p-4 sm:p-5">
        <Alert variant="info" title="Prinsip Tinjauan Manusia (Non-Vonis)">
          <p className="text-xs leading-relaxed">
            Indikator kecepatan, gelombang kiriman offline/beacon, jeda dwell, perpindahan fokus, dan kecocokan jawaban kanonik
            ditampilkan dengan penyebut empiris serta catatan ketidakpastian. Tidak ada pengurangan nilai atau tuduhan otomatis.
          </p>
        </Alert>

        {errorInfo && (
          <HumanReadableErrorAlert whatHappened={errorInfo.title} whatToDoNext={errorInfo.hint} />
        )}

        {analytics && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="brand">
                Sampel Final: {analytics.sample_size} peserta
              </Badge>
              {analytics.in_progress_count > 0 && (
                <Badge variant="neutral">Masih berjalan: {analytics.in_progress_count}</Badge>
              )}
              {analytics.similarity_suppressed && (
                <Badge variant="warning">
                  Perbandingan kemiripan disembunyikan (kohort &lt; {analytics.small_cell_threshold})
                </Badge>
              )}
              {analytics.cohort_truncated && (
                <Badge variant="neutral">
                  Evaluasi berpasangan dibatasi {analytics.evaluated_cohort_size} peserta terurut
                </Badge>
              )}
            </div>

            {rankedRows.length === 0 ? (
              <p className="text-xs text-[var(--fg-muted)]">
                Belum ada peserta selesai pada filter paket/sesi/ruang yang dipilih.
              </p>
            ) : (
              <ResponsiveDataTable<PostExamParticipantReviewRow>
                caption="Antrean prioritas tinjauan pasca-ujian berdasarkan bukti tersedia"
                rows={rankedRows.slice(0, 50)}
                getRowKey={(r) => r.attempt_id}
                columns={[
                  {
                    key: 'peserta',
                    header: 'Peserta',
                    isRowHeader: true,
                    render: (r) => (
                      <div>
                        <p className="font-semibold text-[var(--fg-primary)]">{r.nama}</p>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          {r.kelas} · {r.ruang_id || '-'} · Terjawab {r.answered_count}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'priority',
                    header: 'Prioritas Tinjauan',
                    render: (r) => {
                      const band = formatReviewPriorityBand(r.review_priority_band);
                      return (
                        <div className="space-y-1 text-xs">
                          <Badge variant={band.variant}>
                            {band.label} ({r.review_priority_score})
                          </Badge>
                          <p className="text-[11px] text-[var(--fg-muted)]">
                            {r.telemetry_coverage === 'NO_TELEMETRY_OBSERVED_NOT_ZERO_GUARANTEE'
                              ? 'Tidak ada sinyal klien tercatat (bukan jaminan nol)'
                              : `Insiden: ${r.confirmed_incidents_count} · Episode fokus: ${r.unique_focus_interruption_episodes}`}
                          </p>
                        </div>
                      );
                    },
                  },
                  {
                    key: 'pace',
                    header: 'Tempo & Alur Kiriman',
                    render: (r) => (
                      <div className="space-y-0.5 text-xs">
                        <p className="text-[var(--fg-primary)]">{formatSpeedIndicator(r.speed_indicator)}</p>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          {formatArrivalContext(r.arrival_context)}
                        </p>
                        <p className="text-[11px] text-[var(--fg-muted)] tabular-nums-strict">
                          Ubah sah: {r.total_answer_changes} ({r.items_with_multiple_changes} butir ≥2x) · Reconnect: {r.reconnect_count}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'dwell',
                    header: 'Dwell & SAS',
                    render: (r) => (
                      <div className="space-y-0.5 text-xs">
                        <p className="text-[var(--fg-primary)] tabular-nums-strict">
                          {r.dwell_coverage === 'UNAVAILABLE'
                            ? 'Dwell klien tidak tersedia'
                            : `Median ${Math.round((r.dwell_median_ms ?? 0) / 1000)}d · Jeda offline ${r.offline_gap_count}`}
                        </p>
                        <p className="text-[11px] text-[var(--fg-muted)] tabular-nums-strict">
                          Perangkat SAS: {r.sas_distinct_devices} · Transfer terawasi: {r.supervised_transfers}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'aksi',
                    header: 'Forensik',
                    render: (r) => (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void handleOpenForensic(r.attempt_id)}
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Laporan</span>
                      </Button>
                    ),
                  },
                ]}
              />
            )}

            {!analytics.similarity_suppressed && (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
                  <p className="font-semibold text-[var(--fg-primary)]">
                    Kecocokan Jawaban Kanonik ({analytics.canonical_similarity_pairs.length})
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--fg-muted)]">
                    Dihitung dari jawaban kanonik (tahan acak opsi), bukan kedekatan kursi fisik.
                  </p>
                  {analytics.canonical_similarity_pairs.length === 0 ? (
                    <p className="mt-2 text-[var(--fg-secondary)]">Tidak ada pasangan di atas ambang tinjauan (&ge;80%).</p>
                  ) : (
                    <ul className="mt-2 space-y-1.5">
                      {analytics.canonical_similarity_pairs.slice(0, 10).map((p) => (
                        <li key={`${p.attempt_id_a}-${p.attempt_id_b}`} className="rounded bg-[var(--bg-subtle)] p-2">
                          <span className="font-semibold text-[var(--fg-primary)]">
                            {p.nama_a} ({p.kelas_a}) ↔ {p.nama_b} ({p.kelas_b})
                          </span>
                          <span className="block text-[11px] text-[var(--fg-secondary)] tabular-nums-strict">
                            Cocok {p.canonical_match_count}/{p.shared_answered_items} ({Math.round(p.canonical_match_rate * 100)}%) · N empiris={p.empirical_denominator}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
                  <p className="font-semibold text-[var(--fg-primary)]">
                    Kesamaan Distraktor Salah Jarang ({analytics.rare_wrong_overlap_pairs.length})
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--fg-muted)]">
                    Distraktor salah dipilih &lt;=25% kohort (min. 2 peserta). Hanya indikator tinjauan manusia.
                  </p>
                  {analytics.rare_wrong_overlap_pairs.length === 0 ? (
                    <p className="mt-2 text-[var(--fg-secondary)]">Tidak ada tumpang-tindih distraktor jarang yang menonjol.</p>
                  ) : (
                    <ul className="mt-2 space-y-1.5">
                      {analytics.rare_wrong_overlap_pairs.slice(0, 10).map((p) => (
                        <li key={`${p.attempt_id_a}-${p.attempt_id_b}-rw`} className="rounded bg-[var(--bg-subtle)] p-2">
                          <span className="font-semibold text-[var(--fg-primary)]">
                            {p.nama_a} ↔ {p.nama_b}
                          </span>
                          <span className="block text-[11px] text-[var(--fg-secondary)] tabular-nums-strict">
                            {p.shared_rare_wrong_count} distraktor jarang sama · N empiris={p.empirical_denominator}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <NativeDialog
        open={forensicOpen}
        onOpenChange={setForensicOpen}
        className="mas-dialog-wide"
        title="Laporan Forensik Pengerjaan (Terbatas)"
        description="Jejak bukti berlabel sumber (provenance) & catatan ketidakpastian tanpa mengekspor kunci jawaban."
        closedBy="any"
      >
        <div className="space-y-3 text-xs">
          {forensicLoading && <p className="text-[var(--fg-secondary)]">Memuat berkas forensik...</p>}
          {forensicError && (
            <HumanReadableErrorAlert whatHappened={forensicError.title} whatToDoNext={forensicError.hint} />
          )}
          {forensicReport && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                <div>
                  <p className="font-semibold text-[var(--fg-primary)]">
                    {forensicReport.attempt.nama} ({forensicReport.attempt.kelas})
                  </p>
                  <p className="text-[11px] text-[var(--fg-muted)]">
                    Attempt {forensicReport.attempt.attempt_id} · Tanda Terima:{' '}
                    {forensicReport.attempt.receipt_verification_code || '-'}
                  </p>
                </div>
                <Button type="button" size="sm" variant="primary" onClick={handleDownloadForensicTxt}>
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Unduh Laporan (.txt)</span>
                </Button>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded border border-[var(--border-subtle)] p-2">
                  <p className="text-[10px] text-[var(--fg-muted)]">Insiden</p>
                  <p className="font-semibold tabular-nums-strict">{forensicReport.incidents.length}</p>
                </div>
                <div className="rounded border border-[var(--border-subtle)] p-2">
                  <p className="text-[10px] text-[var(--fg-muted)]">Tinjauan Staf</p>
                  <p className="font-semibold tabular-nums-strict">{forensicReport.flag_reviews.length}</p>
                </div>
                <div className="rounded border border-[var(--border-subtle)] p-2">
                  <p className="text-[10px] text-[var(--fg-muted)]">Transisi Jawaban</p>
                  <p className="font-semibold tabular-nums-strict">
                    {forensicReport.answer_transition_summary.total_answer_changes ?? 0}
                  </p>
                </div>
                <div className="rounded border border-[var(--border-subtle)] p-2">
                  <p className="text-[10px] text-[var(--fg-muted)]">Perpindahan Perangkat</p>
                  <p className="font-semibold tabular-nums-strict">{forensicReport.supervised_transfers.length}</p>
                </div>
              </div>

              <div className="space-y-1 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3">
                <p className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                  <ShieldAlert className="h-3.5 w-3.5 text-[var(--status-warning)]" aria-hidden="true" />
                  <span>Ketidakpastian &amp; Kolom Dikecualikan</span>
                </p>
                <ul className="list-disc space-y-1 pl-4 text-[11px] text-[var(--fg-secondary)]">
                  {forensicReport.uncertainty_notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>
      </NativeDialog>
    </Card>
  );
};
