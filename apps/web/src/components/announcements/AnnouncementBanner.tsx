import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bell, Info, X } from 'lucide-react';
import { useOptionalAuth } from '@/features/auth/AuthContext';
import { fetchActiveAnnouncements, type ActiveSchoolAnnouncementItem } from '@/lib/l41Api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const MAX_BANNERS = 2;

function makeDismissKey(
  userId: string | undefined,
  role: string | undefined,
  item: ActiveSchoolAnnouncementItem
): string {
  return `mas-v4-ann-dismissed:${userId || 'anon'}:${role || 'GUEST'}:${item.id}:${item.updated_at}`;
}

function isDismissed(
  userId: string | undefined,
  role: string | undefined,
  item: ActiveSchoolAnnouncementItem
): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage?.getItem(makeDismissKey(userId, role, item)) === '1';
  } catch {
    return false;
  }
}

/**
 * FD-ADM-04 / FD-SIS-04: Non-intrusive plain-text announcement banner for dashboard pages ONLY.
 * Fetches once on mount (zero polling/SSE) and MUST NEVER be mounted on `/siswa/ujian`.
 */
export const AnnouncementBanner: React.FC<{ className?: string }> = ({ className }) => {
  const auth = useOptionalAuth();
  const session = auth?.session ?? null;
  const scope = session?.accessToken ? `${session.userId}:${session.role}` : '';
  const tokenRef = useRef(session?.accessToken);
  tokenRef.current = session?.accessToken;
  const [feed, setFeed] = useState<{ scope: string; items: ActiveSchoolAnnouncementItem[] }>();
  const items = feed?.scope === scope ? feed.items : [];
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const token = tokenRef.current;
    if (!scope || !token) return;
    void fetchActiveAnnouncements(token)
      .then((res) => {
        if (!cancelled) setFeed({ scope, items: res.enabled ? res.items.slice(0, MAX_BANNERS) : [] });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [scope]);

  const visibleItems = items.filter(
    (item) => !dismissedIds.has(makeDismissKey(session?.userId, session?.role, item)) && !isDismissed(session?.userId, session?.role, item)
  );

  if (visibleItems.length === 0) return null;

  const dismiss = (item: ActiveSchoolAnnouncementItem) => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(makeDismissKey(session?.userId, session?.role, item), '1');
      } catch {
        // ignore storage quota errors
      }
    }
    setDismissedIds((prev) => new Set(prev).add(makeDismissKey(session?.userId, session?.role, item)));
  };

  return (
    <section aria-label="Pengumuman resmi sekolah" className={cn('space-y-2', className)}>
      {visibleItems.map((item) => {
        const tone =
          item.severity === 'URGENT'
            ? 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]'
            : item.severity === 'IMPORTANT'
              ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
              : 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info)]';
        const Icon = item.severity === 'URGENT' ? AlertTriangle : item.severity === 'IMPORTANT' ? Bell : Info;
        return (
          <div
            key={item.id}
            role="region"
            aria-label={item.title}
            className={cn('flex items-start justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs', tone)}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5 text-[var(--fg-primary)]">
                <p className="font-semibold">{item.title}</p>
                <p className="whitespace-pre-wrap leading-relaxed text-[var(--fg-secondary)]">
                  {item.body_text}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Tutup pengumuman ${item.title}`}
              onClick={() => dismiss(item)}
              className="shrink-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        );
      })}
    </section>
  );
};
