import React, { useCallback, useEffect, useState } from 'react';
import { History, PlayCircle, RefreshCw, X } from 'lucide-react';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  describeLcrScoringError,
  fetchReassessmentRun,
  fetchResultScoreVersions,
  fetchScoringHistory,
  type LcrScoringErrorInfo,
  type ResultScoreVersions,
  type ScoringHistory,
  type ScoringRunDetail,
  type ScoringRunSummary,
} from '@/lib/sl5/lcrScoringApi';
import {
  RUN_KIND_LABEL,
  RUN_STATUS_LABEL,
  formatDateTime,
  formatScore,
  scoreSourceLabel,
} from './lcrModel';
import { LcrErrorNotice, StatTile } from './LcrShared';

/**
 * Truthful progress of a bounded, resumable reassessment / bonus run (PARTIAL / COMPLETED / STALE_ABORTED).
 */
export const RunProgressCard: React.FC<{
  run: ScoringRunSummary;
  busy: boolean;
  onResume: (run: ScoringRunSummary) => void;
  onRefresh: (run: ScoringRunSummary) => void;
}> = ({ run, busy, onResume, onRefresh }) => {
  const replay = Boolean(run.idempotent_replay || run.idempotentReplay);
  const processed = run.applied_items + run.stale_items;
  return (
    <Card role="status" aria-label="Status proses penilaian" className="space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-[var(--fg-primary)]">
          {RUN_KIND_LABEL[run.run_kind] ?? run.run_kind} — {RUN_STATUS_LABEL[run.status] ?? run.status}
        </h3>
        <Badge variant={run.status === 'COMPLETED' ? 'success' : 'warning'}>
          {run.status === 'PARTIAL' ? `Tersisa ${run.pending_items}` : RUN_STATUS_LABEL[run.status] ?? run.status}
        </Badge>
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatTile label="Diperbarui" value={`${run.applied_items} dari ${run.total_items}`} tone="success" />
        <StatTile label="Tersisa" value={run.pending_items} tone={run.pending_items > 0 ? 'warning' : 'neutral'} />
        <StatTile label="Dilewati (data berubah)" value={run.stale_items} />
        <StatTile label="Sudah diproses" value={processed} />
      </dl>
      {replay && (
        <p className="text-xs text-[var(--fg-secondary)]">
          Permintaan ini sudah pernah diproses server; ditampilkan hasil yang tersimpan (tidak ada perubahan ganda).
        </p>
      )}
      {run.status === 'PARTIAL' && (
        <p className="text-sm text-[var(--fg-primary)]">
          Proses belum selesai: {run.applied_items} dari {run.total_items} hasil sudah diperbarui, {run.pending_items}{' '}
          masih menunggu. Tekan <strong>Lanjutkan Proses</strong> untuk batch berikutnya.
        </p>
      )}
      {run.status === 'STALE_ABORTED' && (
        <p className="text-sm text-[var(--status-warning)]">
          Proses dihentikan dengan aman karena data nilai berubah sejak simulasi. Hasil yang sudah diperbarui tetap
          tersimpan; jalankan Simulasi Nilai baru untuk peserta yang tersisa.
        </p>
      )}
      <p className="text-[11px] text-[var(--fg-muted)]">
        Jawaban asli siswa dan setiap versi nilai sebelumnya tetap tersimpan dan tidak diubah.
      </p>
      <div className="flex flex-wrap gap-2">
        {run.status === 'PARTIAL' && (
          <Button type="button" size="sm" onClick={() => onResume(run)} loading={busy} disabled={busy}>
            <PlayCircle className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Lanjutkan Proses</span>
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => onRefresh(run)} disabled={busy}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Perbarui Status</span>
        </Button>
      </div>
    </Card>
  );
};

/** Immutable score versions of one result (original grading + every reviewed change). Read-only. */
export const ResultVersionsView: React.FC<{
  accessToken: string;
  resultId: string;
  label: string;
  onClose: () => void;
}> = ({ accessToken, resultId, label, onClose }) => {
  const [data, setData] = useState<ResultScoreVersions | null>(null);
  const [error, setError] = useState<LcrScoringErrorInfo | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetchResultScoreVersions(accessToken, resultId)
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err: unknown) => {
        if (active) setError(describeLcrScoringError(err, 'Riwayat nilai gagal dimuat.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [accessToken, resultId]);

  return (
    <Card aria-label={`Riwayat nilai ${label}`} role="region" className="space-y-2 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--fg-primary)]">
          <History className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
          Riwayat Nilai — {label}
        </h3>
        <Button type="button" size="icon-xs" variant="ghost" aria-label="Tutup riwayat nilai" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <p className="text-xs text-[var(--fg-secondary)]">
        Setiap versi adalah catatan permanen. Versi lama tidak pernah diubah dan jawaban asli siswa tetap seperti saat
        dikumpulkan; versi dengan nomor tertinggi adalah nilai yang berlaku.
      </p>
      {loading && <p className="text-sm text-[var(--fg-secondary)]">Memuat riwayat…</p>}
      {error && <LcrErrorNotice error={error} />}
      {data && data.versions.length === 0 && (
        <p className="text-sm text-[var(--fg-secondary)]">
          Belum ada versi nilai tercatat untuk hasil ini (hasil lama/impor tanpa bukti per butir).
        </p>
      )}
      {data && data.versions.length > 0 && (
        <ResponsiveDataTable
          caption="Versi nilai tersimpan"
          showRowNumbers={false}
          rows={data.versions}
          getRowKey={(v) => String(v.version_no)}
          columns={[
            {
              key: 'versi',
              header: 'Versi',
              isRowHeader: true,
              render: (v, i) => (
                <span>
                  Versi {v.version_no}
                  {i === data.versions.length - 1 && (
                    <Badge variant="brand" className="ml-1">
                      berlaku
                    </Badge>
                  )}
                </span>
              ),
            },
            { key: 'sumber', header: 'Sumber', render: (v) => scoreSourceLabel(v.source) },
            { key: 'nilai', header: 'Nilai', cellClassName: 'tabular-nums', render: (v) => formatScore(v.nilai) },
            {
              key: 'bsk',
              header: 'Benar / Salah / Kosong',
              cellClassName: 'tabular-nums',
              render: (v) => `${v.jumlah_benar ?? '—'} / ${v.jumlah_salah ?? '—'} / ${v.tidak_dijawab ?? '—'}`,
            },
            { key: 'alasan', header: 'Alasan', render: (v) => v.reason ?? '—' },
            { key: 'oleh', header: 'Oleh', render: (v) => v.actor_role ?? 'Sistem' },
            { key: 'waktu', header: 'Waktu', render: (v) => formatDateTime(v.created_at) },
          ]}
        />
      )}
    </Card>
  );
};

/** "Riwayat Penilaian": versioned bonus decisions and reassessment/bonus runs of a package. */
export const ScoringHistoryView: React.FC<{
  accessToken: string;
  paketId: string;
  busy: boolean;
  refreshKey: number;
  onResume: (run: ScoringRunSummary) => void;
  onShowVersions: (resultId: string, label: string) => void;
}> = ({ accessToken, paketId, busy, refreshKey, onResume, onShowVersions }) => {
  const [history, setHistory] = useState<ScoringHistory | null>(null);
  const [error, setError] = useState<LcrScoringErrorInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<ScoringRunDetail | null>(null);
  const [detailError, setDetailError] = useState<LcrScoringErrorInfo | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setHistory(await fetchScoringHistory(accessToken, paketId));
    } catch (err) {
      setHistory(null);
      setError(describeLcrScoringError(err, 'Riwayat penilaian gagal dimuat.'));
    } finally {
      setLoading(false);
    }
  }, [accessToken, paketId]);

  useEffect(() => {
    setDetail(null);
    void load();
  }, [load, refreshKey]);

  const openDetail = async (run: ScoringRunSummary) => {
    setDetailError(null);
    try {
      setDetail(await fetchReassessmentRun(accessToken, run.run_id));
    } catch (err) {
      setDetailError(describeLcrScoringError(err, 'Rincian proses gagal dimuat.'));
    }
  };

  return (
    <section aria-label="Riwayat Penilaian" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-[var(--fg-primary)]">Riwayat Penilaian — {paketId}</h3>
        <Button type="button" size="xs" variant="outline" onClick={() => void load()} loading={loading} disabled={loading}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Muat Ulang</span>
        </Button>
      </div>
      {error && <LcrErrorNotice error={error} />}

      {history && (
        <>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-secondary)]">Proses penilaian</h4>
          {history.runs.length === 0 ? (
            <p className="text-sm text-[var(--fg-secondary)]">Belum ada penilaian ulang atau keputusan bonus pada paket ini.</p>
          ) : (
            <ResponsiveDataTable
              caption="Proses penilaian ulang dan bonus"
              rows={history.runs}
              getRowKey={(r) => r.run_id}
              columns={[
                { key: 'jenis', header: 'Jenis', isRowHeader: true, render: (r) => RUN_KIND_LABEL[r.run_kind] ?? r.run_kind },
                { key: 'status', header: 'Status', render: (r) => RUN_STATUS_LABEL[r.status] ?? r.status },
                { key: 'proses', header: 'Diperbarui', cellClassName: 'tabular-nums', render: (r) => `${r.applied_items}/${r.total_items}` },
                { key: 'sisa', header: 'Tersisa', cellClassName: 'tabular-nums', render: (r) => r.pending_items },
                { key: 'alasan', header: 'Alasan', render: (r) => r.reason ?? '—' },
                { key: 'oleh', header: 'Oleh', render: (r) => r.actor_role ?? '—' },
                { key: 'waktu', header: 'Waktu', render: (r) => formatDateTime(r.created_at) },
                {
                  key: 'aksi',
                  header: 'Aksi',
                  render: (r) => (
                    <span className="flex flex-nowrap gap-1">
                      <Button type="button" size="xs" variant="ghost" onClick={() => void openDetail(r)}>
                        Rincian
                      </Button>
                      {r.status === 'PARTIAL' && (
                        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => onResume(r)}>
                          Lanjutkan
                        </Button>
                      )}
                    </span>
                  ),
                },
              ]}
            />
          )}

          <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-secondary)]">Keputusan soal bonus</h4>
          {history.bonus_decisions.length === 0 ? (
            <p className="text-sm text-[var(--fg-secondary)]">Belum ada keputusan soal bonus.</p>
          ) : (
            <ResponsiveDataTable
              caption="Keputusan soal bonus (berversi)"
              rows={history.bonus_decisions}
              getRowKey={(d) => d.decision_id}
              columns={[
                { key: 'soal', header: 'Soal', isRowHeader: true, render: (d) => d.id_soal },
                { key: 'versi', header: 'Versi', cellClassName: 'tabular-nums', render: (d) => d.version_no },
                {
                  key: 'keputusan',
                  header: 'Keputusan',
                  render: (d) => (d.action === 'GRANT' ? 'Dijadikan bonus' : 'Bonus dibatalkan'),
                },
                { key: 'alasan', header: 'Alasan', render: (d) => d.reason ?? '—' },
                { key: 'oleh', header: 'Oleh', render: (d) => d.actor_role ?? '—' },
                { key: 'waktu', header: 'Waktu', render: (d) => formatDateTime(d.created_at) },
              ]}
            />
          )}
        </>
      )}

      {detailError && <LcrErrorNotice error={detailError} />}
      {detail && (
        <Card role="region" aria-label="Rincian proses penilaian" className="space-y-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-[var(--fg-primary)]">
              Rincian: {RUN_KIND_LABEL[detail.run_kind] ?? detail.run_kind} ({RUN_STATUS_LABEL[detail.status] ?? detail.status})
            </h4>
            <Button type="button" size="icon-xs" variant="ghost" aria-label="Tutup rincian proses" onClick={() => setDetail(null)}>
              <X aria-hidden="true" />
            </Button>
          </div>
          {detail.items.length === 0 ? (
            <p className="text-sm text-[var(--fg-secondary)]">Tidak ada hasil yang perlu diperbarui pada proses ini.</p>
          ) : (
            <ResponsiveDataTable
              caption="Hasil dalam proses"
              rows={detail.items}
              getRowKey={(i) => i.result_id}
              columns={[
                {
                  key: 'status',
                  header: 'Status',
                  isRowHeader: true,
                  render: (i) =>
                    i.status === 'APPLIED' ? 'Diperbarui' : i.status === 'PENDING' ? 'Menunggu' : 'Dilewati (data berubah)',
                },
                { key: 'sebelum', header: 'Nilai Sebelum', cellClassName: 'tabular-nums', render: (i) => formatScore(i.previous_nilai) },
                { key: 'sesudah', header: 'Nilai Sesudah', cellClassName: 'tabular-nums', render: (i) => formatScore(i.new_nilai) },
                {
                  key: 'aksi',
                  header: 'Riwayat',
                  render: (i) => (
                    <Button type="button" size="xs" variant="ghost" onClick={() => onShowVersions(i.result_id, `hasil #${i.item_seq}`)}>
                      Riwayat Nilai
                    </Button>
                  ),
                },
              ]}
            />
          )}
        </Card>
      )}
    </section>
  );
};
