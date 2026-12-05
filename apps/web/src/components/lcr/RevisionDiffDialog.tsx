import React, { useEffect, useState } from 'react';
import { History, Lock } from 'lucide-react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import {
  extractAdminErrorInfo,
  fetchLcrRevisionDetail,
  type LcrRevisionDetailPayload,
} from '@/lib/adminApi';

export interface RevisionDiffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  revisionId: string | null;
}

function stringifySnapshotField(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'string') return val.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '—';
  return JSON.stringify(val);
}

/**
 * FD-GRU-07: Read-only Before/After Revision Diff Dialog sourced strictly from server LCR snapshots.
 * Respects server-redacted answer keys for PENGAWAS callers (`kunci_redacted`).
 */
export const RevisionDiffDialog: React.FC<RevisionDiffDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  revisionId,
}) => {
  const [detail, setDetail] = useState<LcrRevisionDetailPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);

  useEffect(() => {
    if (!open || !revisionId) return;
    let cancelled = false;
    setLoading(true);
    setDetail(null);
    setErrorInfo(null);
    fetchLcrRevisionDetail(accessToken, revisionId)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (!cancelled) setErrorInfo(extractAdminErrorInfo(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, open, revisionId]);

  const fields: ReadonlyArray<{ key: string; label: string }> = [
    { key: 'pertanyaan_html', label: 'Pertanyaan / Stem' },
    { key: 'opsi_a', label: 'Opsi A' },
    { key: 'opsi_b', label: 'Opsi B' },
    { key: 'opsi_c', label: 'Opsi C' },
    { key: 'opsi_d', label: 'Opsi D' },
    { key: 'opsi_e', label: 'Opsi E' },
    { key: 'kunci_jawaban', label: 'Kunci Jawaban' },
    { key: 'poin', label: 'Poin' },
  ];

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title={detail ? `Perbandingan Revisi #${detail.revision_no} — ${detail.id_soal}` : 'Perbandingan Revisi Soal'}
      description="Menampilkan selisih langsung dari rekaman snapshot server (read-only)."
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        {loading && <p className="py-4 text-[var(--fg-muted)]">Memuat detail snapshot revisi dari server...</p>}
        {errorInfo && <HumanReadableErrorAlert whatHappened={errorInfo.title} whatToDoNext={errorInfo.hint} />}
        {detail && (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="brand">Paket {detail.paket_id}</Badge>
              <Badge variant="info">{detail.change_kind}</Badge>
              <Badge variant="neutral">{detail.history_scope_note}</Badge>
              {detail.exam_active_at_commit && <Badge variant="warning">Diubah Saat Ujian Aktif</Badge>}
            </div>

            {detail.kunci_redacted && (
              <Alert variant="info" title="Pembatasan Kerahasiaan Kunci">
                <div className="flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Kunci jawaban disembunyikan oleh server sesuai cakupan peran Anda.</span>
                </div>
              </Alert>
            )}

            <p className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 text-[var(--fg-secondary)]">
              <History className="mr-1 inline h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
              <strong>Alasan Revisi:</strong> {detail.reason || '—'} ·{' '}
              <span className="text-[var(--fg-muted)]">
                ({detail.actor_role} · {new Date(detail.created_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB)
              </span>
            </p>

            <div className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2.5">
              {fields.map((f) => {
                if (f.key === 'kunci_jawaban' && detail.kunci_redacted) return null;
                const beforeVal = stringifySnapshotField(detail.previous_snapshot?.[f.key]);
                const afterVal = stringifySnapshotField(detail.new_snapshot?.[f.key]);
                if (beforeVal === '—' && afterVal === '—') return null;
                const changed = beforeVal !== afterVal;
                return (
                  <div
                    key={f.key}
                    className={`rounded border p-2 ${
                      changed
                        ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/40'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]'
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--fg-primary)]">{f.label}</span>
                      <Badge variant={changed ? 'warning' : 'neutral'}>{changed ? 'Berubah' : 'Tetap'}</Badge>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <p className="text-[10px] font-semibold uppercase text-[var(--fg-muted)]">Sebelum</p>
                        <p className="mt-0.5 break-words text-[var(--fg-secondary)]">{beforeVal}</p>
                      </div>
                      <div>
                        <p className="text-[10px] font-semibold uppercase text-[var(--fg-muted)]">Sesudah</p>
                        <p className="mt-0.5 break-words font-medium text-[var(--fg-primary)]">{afterVal}</p>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Tutup
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
