import React, { useId, useMemo, useState } from 'react';
import { History } from 'lucide-react';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label, Select } from '@/components/ui/input';
import type { ScoringPreviewBase, ScoringPreviewRow } from '@/lib/sl5/lcrScoringApi';
import { changeKindLabel, classificationLabel, classificationTone, formatDelta, formatScore, shortHash } from './lcrModel';
import { StatTile } from './LcrShared';

type RowFilter = 'changed' | 'all' | 'excluded';
const PAGE = 50;

/**
 * Read-only "Simulasi Nilai" result: Nilai Sebelum / Nilai Sesudah / Selisih Nilai per finalized result, plus the
 * server's policy context (published scores, live attempts, ambiguous cases). Nothing here mutates.
 */
export const ScoringPreviewView: React.FC<{
  preview: ScoringPreviewBase;
  stale: boolean;
  onShowVersions: (row: ScoringPreviewRow) => void;
}> = ({ preview, stale, onShowVersions }) => {
  const filterId = useId();
  const s = preview.summary;
  const [filter, setFilter] = useState<RowFilter>(s.executable_changes > 0 ? 'changed' : 'all');
  const [limit, setLimit] = useState(PAGE);

  const rows = useMemo(() => {
    if (filter === 'changed') return preview.rows.filter((r) => r.classification === 'CHANGED');
    if (filter === 'excluded') return preview.rows.filter((r) => r.classification !== 'CHANGED' && r.classification !== 'UNCHANGED');
    return preview.rows;
  }, [filter, preview.rows]);

  const published = Boolean(preview.package?.show_score_after_submit) || s.excluded_published_score_policy_required > 0;

  return (
    <section aria-label="Hasil simulasi nilai" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
        <Badge variant={stale ? 'warning' : 'info'}>{stale ? 'Simulasi kedaluwarsa' : 'Simulasi (belum mengubah nilai)'}</Badge>
        <span>
          Paket {preview.package?.paket_id ?? preview.paket_id}
          {preview.package?.nama_paket ? ` — ${preview.package.nama_paket}` : ''}
          {preview.package?.mapel ? ` · ${preview.package.mapel}` : ''}
        </span>
        <span aria-label="Penanda simulasi">· Penanda: {shortHash(preview.preview_sha256)}</span>
      </div>

      {published && (
        <div role="note" className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3 text-sm">
          Sebagian atau seluruh nilai paket ini sudah ditampilkan kepada siswa. Sesuai kebijakan, nilai yang sudah
          dipublikasikan <strong>tidak dinilai ulang</strong> sampai ada keputusan pimpinan sekolah; sistem tidak akan
          mengubahnya ({s.excluded_published_score_policy_required} hasil dikecualikan).
        </div>
      )}
      {s.ambiguous > 0 && (
        <div role="note" className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3 text-sm">
          {s.ambiguous} hasil perlu tinjauan (misalnya makna opsi berubah setelah siswa menjawab) dan tidak diubah
          otomatis. Kebijakan untuk kasus ini menunggu keputusan pimpinan sekolah; alternatif yang tersedia adalah
          menjadikan soal tersebut soal bonus.
        </div>
      )}
      {preview.in_progress_attempts > 0 && (
        <p className="text-xs text-[var(--fg-secondary)]">
          {preview.in_progress_attempts} peserta masih mengerjakan. {preview.grading_note ?? ''}
        </p>
      )}

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
        <StatTile label="Hasil final" value={s.finalized_results} />
        <StatTile label="Akan diperbarui" value={s.executable_changes} tone={s.executable_changes > 0 ? 'success' : 'neutral'} />
        <StatTile label="Nilai naik" value={s.increased} />
        <StatTile label="Nilai turun" value={s.decreased} tone={s.decreased > 0 ? 'warning' : 'neutral'} />
        <StatTile label="Tidak berubah" value={s.unchanged} />
        <StatTile
          label="Dikecualikan / perlu tinjauan"
          value={s.ambiguous + s.excluded_published_score_policy_required + s.excluded_no_item_evidence + s.excluded_baseline_mismatch}
          tone="warning"
        />
      </dl>
      {s.changed_counts_only > 0 && (
        <p className="text-xs text-[var(--fg-secondary)]">
          {s.changed_counts_only} hasil hanya berubah pada jumlah benar/salah/kosong tanpa perubahan nilai.
        </p>
      )}

      {preview.latest_revisions.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer font-semibold text-[var(--fg-primary)]">
            Revisi soal terakhir pada paket ini ({preview.latest_revisions.length})
          </summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[var(--fg-secondary)]">
            {preview.latest_revisions.map((r) => (
              <li key={r.revision_id}>
                Soal {r.id_soal} — revisi ke-{r.revision_no}: {changeKindLabel(r.change_kind)}
              </li>
            ))}
          </ul>
        </details>
      )}
      {preview.active_bonus.length > 0 && (
        <p className="text-xs text-[var(--fg-secondary)]">
          Soal bonus aktif saat ini: {preview.active_bonus.map((b) => b.id_soal).join(', ')}
        </p>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={filterId}>Tampilkan</Label>
          <Select
            id={filterId}
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value as RowFilter);
              setLimit(PAGE);
            }}
            className="w-auto"
          >
            <option value="changed">Hanya yang akan diperbarui ({s.executable_changes})</option>
            <option value="excluded">Dikecualikan / perlu tinjauan</option>
            <option value="all">Semua peserta ({preview.rows.length})</option>
          </Select>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-[var(--fg-secondary)]">Tidak ada peserta pada tampilan ini.</p>
      ) : (
        <ResponsiveDataTable
          caption="Simulasi nilai per peserta (khusus staf)"
          rows={rows.slice(0, limit)}
          getRowKey={(r) => r.result_id}
          columns={[
            {
              key: 'peserta',
              header: 'Peserta',
              isRowHeader: true,
              render: (r) => (
                <span>
                  {r.nama ?? '—'}
                  <span className="block text-[11px] text-[var(--fg-muted)]">{r.id_siswa ?? ''}</span>
                </span>
              ),
            },
            { key: 'kelas', header: 'Kelas', render: (r) => r.kelas ?? '—' },
            {
              key: 'sebelum',
              header: 'Nilai Sebelum',
              cellClassName: 'tabular-nums',
              render: (r) => formatScore(r.previous.nilai),
            },
            {
              key: 'sesudah',
              header: 'Nilai Sesudah',
              cellClassName: 'tabular-nums',
              render: (r) => (r.proposed ? formatScore(r.proposed.nilai) : '—'),
            },
            {
              key: 'selisih',
              header: 'Selisih Nilai',
              cellClassName: 'tabular-nums font-semibold',
              render: (r) => formatDelta(r.nilai_delta),
            },
            {
              key: 'ket',
              header: 'Keterangan',
              render: (r) => (
                <span className="space-y-0.5">
                  <Badge variant={classificationTone(r.classification)}>{classificationLabel(r.classification)}</Badge>
                  {r.items_changed_vs_original.length > 0 && (
                    <span className="block text-[11px] text-[var(--fg-muted)]">
                      Butir berubah: {r.items_changed_vs_original.map((i) => i.id_soal).join(', ')}
                    </span>
                  )}
                </span>
              ),
            },
            {
              key: 'aksi',
              header: 'Riwayat',
              render: (r) => (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={`Riwayat nilai ${r.nama ?? r.id_siswa ?? ''}`}
                  onClick={() => onShowVersions(r)}
                >
                  <History className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Riwayat Nilai</span>
                </Button>
              ),
            },
          ]}
        />
      )}
      {rows.length > limit && (
        <Button type="button" size="xs" variant="outline" onClick={() => setLimit((n) => n + PAGE)}>
          Tampilkan {Math.min(PAGE, rows.length - limit)} peserta lagi
        </Button>
      )}
    </section>
  );
};
