import { useCallback, useEffect, useRef, useState } from 'react';
import { callInsforgeRpc } from '@/lib/insforge';

/**
 * SL6 F19 — persistent LCR revision history from the server (survives new tabs, browsers and devices). Scope is
 * decided by the server (Admin/Guru: managed subjects; Pengawas: revisions with notices in supervised rooms); the
 * list never contains answer keys, snapshots or reasons.
 */
export interface ServerRevisionItem {
  revision_id: string;
  paket_id: string;
  id_soal: string;
  revision_no: number;
  created_at: string;
  scope: 'SUBJECT_OR_ADMIN' | 'PROCTOR_ASSIGNED_ROOMS';
  change_kind?: string;
}

interface RevisionPage {
  items: ServerRevisionItem[];
  has_more: boolean;
  next_before: string | null;
  next_before_id?: string | null;
}

export async function fetchRevisionHistoryPage(
  accessToken: string,
  args: { paketId?: string | null; limit?: number; before?: string | null; beforeId?: string | null }
): Promise<RevisionPage> {
  const res = await callInsforgeRpc<RevisionPage>('rpc_sl6_lcr_list_revisions', accessToken, {
    p_paket_id: args.paketId || null,
    p_limit: args.limit ?? 20,
    p_before: args.before ?? null,
    p_before_id: args.beforeId ?? null,
  });
  if (!res || !Array.isArray(res.items)) throw new Error('Respons riwayat revisi tidak valid.');
  return res;
}

export function useServerRevisionHistory(accessToken: string, paketId: string | null | undefined, refreshKey: number) {
  const [items, setItems] = useState<ServerRevisionItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [available, setAvailable] = useState(true);
  const [loading, setLoading] = useState(false);
  const nextRef = useRef<{ before: string; beforeId: string | null } | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const my = ++seq.current;
    setLoading(true);
    fetchRevisionHistoryPage(accessToken, { paketId })
      .then((p) => {
        if (my !== seq.current) return;
        setItems(p.items);
        setHasMore(p.has_more);
        nextRef.current = p.next_before ? { before: p.next_before, beforeId: p.next_before_id ?? null } : null;
        setAvailable(true);
      })
      .catch(() => {
        // Older backend or no permission: keep the locally known revisions only.
        if (my === seq.current) setAvailable(false);
      })
      .finally(() => {
        if (my === seq.current) setLoading(false);
      });
  }, [accessToken, paketId, refreshKey]);

  const loadMore = useCallback(async () => {
    if (!nextRef.current) return;
    const my = seq.current;
    setLoading(true);
    try {
      const p = await fetchRevisionHistoryPage(accessToken, { paketId, before: nextRef.current.before, beforeId: nextRef.current.beforeId });
      if (my !== seq.current) return;
      setItems((cur) => [...cur, ...p.items.filter((x) => !cur.some((c) => c.revision_id === x.revision_id))]);
      setHasMore(p.has_more);
      nextRef.current = p.next_before ? { before: p.next_before, beforeId: p.next_before_id ?? null } : null;
    } catch {
      /* keep what we have */
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [accessToken, paketId]);

  return { items, hasMore, available, loading, loadMore };
}
