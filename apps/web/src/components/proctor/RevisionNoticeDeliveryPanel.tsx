import React, { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  fetchRevisionDeliveryTotals,
  getKnownStaffRevisions,
  subscribeKnownStaffRevisions,
  type RevisionDeliveryTotals,
} from '@/lib/sl5/revisionNoticeDelivery';
import { isSl5Unavailable } from '@/lib/sl5/sl5Http';
import { classifyNoticeError, type Sl5RequestFn } from '@/lib/sl5/studentNotices';

export interface RevisionNoticeDeliveryPanelProps {
  accessToken: string | null | undefined;
  enabled?: boolean;
  /** Test seam only. */
  request?: Sl5RequestFn;
}

type RowState =
  | { kind: 'READY'; totals: RevisionDeliveryTotals; at: number }
  | { kind: 'ERROR'; totals: RevisionDeliveryTotals | null; at: number | null }
  | { kind: 'HIDDEN' };

const MAX_ROWS = 5;
const REFRESH_MS = 45_000;

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Read-only "Status pemberitahuan" for staff: per revision, how many student notices were delivered, retrieved by
 * the student's device, acknowledged ("Baik, saya mengerti") or dismissed (X). Counts only — no question content,
 * answer key, revision kind or per-student detail. Renders nothing until a revision is known for this session, or
 * when the backend does not provide the endpoint (legacy InsForge).
 */
export const RevisionNoticeDeliveryPanel: React.FC<RevisionNoticeDeliveryPanelProps> = ({
  accessToken,
  enabled = true,
  request,
}) => {
  const revisions = useSyncExternalStore(subscribeKnownStaffRevisions, getKnownStaffRevisions, getKnownStaffRevisions);
  const shown = revisions.slice(0, MAX_ROWS);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const tokenRef = useRef(accessToken);
  tokenRef.current = accessToken;
  const inFlightRef = useRef(false);
  const titleId = useId();
  const idsKey = shown.map((r) => r.revisionId).join(',');

  const loadAll = useCallback(async () => {
    const token = tokenRef.current;
    if (!enabled || !token || unavailable || inFlightRef.current || !idsKey) return;
    inFlightRef.current = true;
    setRefreshing(true);
    try {
      for (const revisionId of idsKey.split(',')) {
        try {
          const totals = await fetchRevisionDeliveryTotals(token, revisionId, request);
          setRows((prev) => ({
            ...prev,
            [revisionId]: totals ? { kind: 'READY', totals, at: Date.now() } : { kind: 'HIDDEN' },
          }));
        } catch (err) {
          if (isSl5Unavailable(err)) {
            // Backend without the SL5 endpoint (legacy InsForge): show nothing.
            setUnavailable(true);
            return;
          }
          const cls = classifyNoticeError(err);
          if (cls === 'REJECTED' || cls === 'UNAVAILABLE') {
            // Not visible for this account/rooms (e.g. LCR_SUBJECT_FORBIDDEN) or not found: never shown.
            setRows((prev) => ({ ...prev, [revisionId]: { kind: 'HIDDEN' } }));
            continue;
          }
          setRows((prev) => {
            const old = prev[revisionId];
            const lastTotals = old && (old.kind === 'READY' || old.kind === 'ERROR') ? old.totals : null;
            const lastAt = old && old.kind === 'READY' ? old.at : old && old.kind === 'ERROR' ? old.at : null;
            return { ...prev, [revisionId]: { kind: 'ERROR', totals: lastTotals, at: lastAt } };
          });
          if (cls === 'AUTH') return;
        }
      }
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
    }
  }, [enabled, idsKey, request, unavailable]);

  useEffect(() => {
    if (!enabled || !idsKey || unavailable) return;
    void loadAll();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void loadAll();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [enabled, idsKey, loadAll, unavailable]);

  if (!enabled || unavailable || shown.length === 0) return null;
  const visibleRows = shown.filter((r) => rows[r.revisionId]?.kind !== 'HIDDEN');
  if (visibleRows.length === 0) return null;

  return (
    <Card className="p-4" role="region" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
            Status pemberitahuan
          </h2>
          <p className="text-xs text-[var(--fg-secondary)]">
            Pemberitahuan &quot;Pembaruan soal&quot; kepada peserta yang Anda awasi. Hanya jumlah; isi soal dan kunci
            tidak ditampilkan.
          </p>
        </div>
        <Button size="xs" variant="outline" loading={refreshing} onClick={() => void loadAll()}>
          {!refreshing && <RefreshCw aria-hidden="true" />}
          <span>Muat ulang status</span>
        </Button>
      </div>
      <ul className="mt-3 space-y-2">
        {visibleRows.map((rev) => {
          const st = rows[rev.revisionId];
          const totals = st && (st.kind === 'READY' || st.kind === 'ERROR') ? st.totals : null;
          const label = [
            rev.idSoal ? `Soal ${rev.idSoal}` : 'Soal',
            rev.paketId ? `Paket ${rev.paketId}` : null,
            rev.revisionNo ? `Revisi ke-${rev.revisionNo}` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <li
              key={rev.revisionId}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
              aria-label={label}
            >
              <p className="text-xs font-semibold text-[var(--fg-primary)]">{label}</p>
              {totals ? (
                <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-5">
                  <div>
                    <dt className="text-[var(--fg-secondary)]">Terkirim</dt>
                    <dd className="tabular-nums-strict font-semibold">{totals.notices}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--fg-secondary)]">Diterima perangkat</dt>
                    <dd className="tabular-nums-strict font-semibold">{totals.retrieved}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--fg-secondary)]">Dipahami</dt>
                    <dd className="tabular-nums-strict font-semibold">{totals.acknowledged}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--fg-secondary)]">Ditutup (X)</dt>
                    <dd className="tabular-nums-strict font-semibold">{totals.dismissed}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--fg-secondary)]">Belum ditanggapi</dt>
                    <dd className="tabular-nums-strict font-semibold">{totals.unresolved}</dd>
                  </div>
                </dl>
              ) : (
                <p className="mt-1 text-xs text-[var(--fg-secondary)]">
                  {st?.kind === 'ERROR' ? 'Status belum dapat dimuat. Coba muat ulang.' : 'Memuat status...'}
                </p>
              )}
              {st?.kind === 'ERROR' && totals && st.at !== null && (
                <p className="mt-1 text-[11px] text-[var(--fg-secondary)]">
                  Gagal memperbarui; menampilkan status pukul {formatTime(st.at)}.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
};
