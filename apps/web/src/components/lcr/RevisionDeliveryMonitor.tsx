import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, GitCompareArrows, RefreshCw } from 'lucide-react';
import { RevisionDiffDialog } from '@/components/lcr/RevisionDiffDialog';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  describeLcrScoringError,
  fetchLcrRevisionDelivery,
  fetchLcrRevisionReassessmentSummary,
  type LcrDeliveryRow,
  type LcrDeliveryStatus,
  type LcrRevisionReassessmentSummary,
  type LcrScoringErrorInfo,
} from '@/lib/sl5/lcrScoringApi';
import { REASSESSMENT_STATUS_LABEL, changeKindLabel, formatDateTime } from './lcrModel';
import { LcrErrorNotice, StatTile } from './LcrShared';

const NOTICE_STATE_LABEL: Readonly<Record<LcrDeliveryRow['state'], string>> = Object.freeze({
  CREATED: 'Dibuat, belum diterima perangkat',
  RETRIEVED: 'Diterima perangkat, belum ditanggapi',
  ACKNOWLEDGED: 'Dikonfirmasi siswa',
  DISMISSED: 'Ditutup siswa (X)',
});

/**
 * Staff-only delivery monitor for one committed revision: how many neutral "Pembaruan soal" notices were created,
 * retrieved by the student's device, acknowledged ("Baik, saya mengerti") or dismissed. Read-only.
 */
export const RevisionDeliveryMonitor: React.FC<{
  accessToken: string;
  revisionId: string;
  label?: string;
}> = ({ accessToken, revisionId, label }) => {
  const [status, setStatus] = useState<LcrDeliveryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LcrScoringErrorInfo | null>(null);
  const [showRows, setShowRows] = useState(false);
  const [impact, setImpact] = useState<LcrRevisionReassessmentSummary | null>(null);
  const [impactError, setImpactError] = useState<LcrScoringErrorInfo | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await fetchLcrRevisionDelivery(accessToken, revisionId));
    } catch (err) {
      setError(describeLcrScoringError(err, 'Status pemberitahuan gagal dimuat.'));
    } finally {
      setLoading(false);
    }
  }, [accessToken, revisionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadImpact = async () => {
    setImpactLoading(true);
    setImpactError(null);
    try {
      setImpact(await fetchLcrRevisionReassessmentSummary(accessToken, revisionId));
    } catch (err) {
      setImpactError(describeLcrScoringError(err, 'Ringkasan dampak nilai gagal dimuat.'));
    } finally {
      setImpactLoading(false);
    }
  };

  const totals = status?.totals;

  return (
    <section
      aria-label={`Pemantauan pemberitahuan ${label ?? revisionId}`}
      className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <BellRing className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-[var(--fg-primary)]">
            Pemantauan Pemberitahuan {status ? `— Soal ${status.id_soal} (revisi ke-${status.revision_no})` : label ? `— ${label}` : ''}
          </h3>
          {status?.change_kind && <Badge variant="neutral">{changeKindLabel(status.change_kind)}</Badge>}
        </div>
        <Button type="button" size="xs" variant="outline" onClick={() => void load()} loading={loading} disabled={loading}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Perbarui</span>
        </Button>
      </div>

      {error && <LcrErrorNotice error={error} />}

      {totals && (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          <StatTile label="Pemberitahuan dibuat" value={totals.notices} />
          <StatTile label="Diterima perangkat siswa" value={totals.retrieved_by_client} />
          <StatTile label="Dikonfirmasi siswa" value={totals.acknowledged_by_student} tone="success" />
          <StatTile label="Ditutup siswa (X)" value={totals.dismissed_by_student} />
          <StatTile label="Belum ditanggapi" value={totals.unresolved} tone={totals.unresolved > 0 ? 'warning' : 'neutral'} />
        </dl>
      )}
      {totals && (
        <p className="text-[11px] text-[var(--fg-muted)]">
          "Diterima perangkat" berarti pemberitahuan sudah sampai ke perangkat siswa; "Dikonfirmasi" berarti siswa menekan
          "Baik, saya mengerti". Menutup (X) bukan bukti siswa sudah membaca.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" size="xs" variant="outline" onClick={() => setDiffOpen(true)}>
          <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Lihat Diff Revisi</span>
        </Button>
        {status && status.rows.length > 0 && (
          <Button type="button" size="xs" variant="ghost" aria-expanded={showRows} onClick={() => setShowRows((v) => !v)}>
            {showRows ? 'Sembunyikan rincian per peserta' : `Lihat rincian per peserta (${status.rows.length})`}
          </Button>
        )}
        <Button type="button" size="xs" variant="ghost" onClick={() => void loadImpact()} loading={impactLoading} disabled={impactLoading}>
          Lihat dampak ke nilai
        </Button>
      </div>

      <RevisionDiffDialog
        open={diffOpen}
        onOpenChange={setDiffOpen}
        accessToken={accessToken}
        revisionId={revisionId}
      />

      {showRows && status && (
        <ResponsiveDataTable
          caption="Status pemberitahuan per peserta (khusus staf)"
          rows={status.rows}
          getRowKey={(r) => r.attempt_id}
          columns={[
            { key: 'siswa', header: 'ID Siswa', render: (r) => r.id_siswa ?? '—' },
            { key: 'ruang', header: 'Ruang', render: (r) => r.ruang_id ?? '—' },
            { key: 'nomor', header: 'Nomor soal di layar siswa', render: (r) => r.display_number ?? '—' },
            { key: 'status', header: 'Status', render: (r) => NOTICE_STATE_LABEL[r.state] ?? r.state },
            { key: 'waktu', header: 'Diterima', render: (r) => formatDateTime(r.first_retrieved_at) },
          ]}
        />
      )}

      {impactError && <LcrErrorNotice error={impactError} />}
      {impact && (
        <div className="space-y-1 rounded-lg bg-[var(--bg-subtle)] p-3 text-sm">
          <p className="font-semibold text-[var(--fg-primary)]">{REASSESSMENT_STATUS_LABEL[impact.reassessment_status] ?? impact.reassessment_status}</p>
          {impact.exact_match_summary && (
            <p className="text-[var(--fg-secondary)]">
              Jawaban final: {impact.exact_match_summary.finalized_answers} · cocok kunci lama:{' '}
              {impact.exact_match_summary.exact_match_previous_key} · cocok kunci baru:{' '}
              {impact.exact_match_summary.exact_match_new_key} · status benar/salah berubah:{' '}
              {impact.exact_match_summary.exact_match_changed}
            </p>
          )}
          <p className="text-[11px] text-[var(--fg-muted)]">
            Ringkasan baca-saja. Nilai tidak berubah otomatis; gunakan tab Penilaian Ulang untuk Simulasi Nilai dan konfirmasi.
          </p>
        </div>
      )}
    </section>
  );
};
