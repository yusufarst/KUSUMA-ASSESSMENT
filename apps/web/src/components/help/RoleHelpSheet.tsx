import React, { useMemo, useState } from 'react';
import { BookOpen, HelpCircle, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { NativeSheet } from '@/components/ui/sheet';
import { ROLE_HELP_CONTENT } from '@/content/roleHelpContent';
import type { UserRole } from '@/types/domain';

export interface RoleHelpSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: UserRole | undefined;
}

function resolveHelpRole(role: UserRole | undefined): 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA' {
  if (role === 'ADMIN' || role === 'GURU' || role === 'PENGAWAS') return role;
  return 'SISWA';
}

/**
 * FD-UNI-04: Lazy-loaded Indonesian help drawer (loaded ONLY when opened).
 * Scoped strictly to user role; NEVER imported or mounted inside `/siswa/ujian`.
 */
export const RoleHelpSheet: React.FC<RoleHelpSheetProps> = ({ open, onOpenChange, role }) => {
  const bundle = ROLE_HELP_CONTENT[resolveHelpRole(role)];
  const [search, setSearch] = useState('');

  const filteredTopics = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bundle.topics;
    return bundle.topics.filter(
      (topic) =>
        topic.title.toLowerCase().includes(q) ||
        topic.category.toLowerCase().includes(q) ||
        topic.summary.toLowerCase().includes(q) ||
        topic.steps.some((step) => step.toLowerCase().includes(q))
    );
  }, [bundle.topics, search]);

  return (
    <NativeSheet
      open={open}
      onOpenChange={onOpenChange}
      side="bottom"
      title={`Pusat Bantuan — ${bundle.roleLabel}`}
    >
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
          <div className="flex items-center gap-2 text-[var(--fg-secondary)]">
            <BookOpen className="h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Referensi: <strong className="text-[var(--fg-primary)]">{bundle.manualRef}</strong></span>
          </div>
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--fg-muted)]"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari panduan atau topik..."
              aria-label="Cari topik bantuan"
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>

        {filteredTopics.length === 0 ? (
          <p className="rounded-lg border border-[var(--border-subtle)] px-4 py-6 text-center text-xs text-[var(--fg-secondary)]">
            Tidak ada topik bantuan yang sesuai dengan pencarian Anda.
          </p>
        ) : (
          <div className="space-y-3">
            {filteredTopics.map((topic) => (
              <article
                key={topic.id}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-xs"
              >
                <div className="flex items-start gap-2">
                  <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-[var(--brand-tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--brand-primary)]">
                        {topic.category}
                      </span>
                      <h3 className="text-sm font-semibold text-[var(--fg-primary)]">{topic.title}</h3>
                    </div>
                    <p className="text-xs text-[var(--fg-secondary)]">{topic.summary}</p>
                    <ol className="list-decimal space-y-1 pl-4 text-xs text-[var(--fg-primary)]">
                      {topic.steps.map((step, i) => (
                        <li key={i}>{step}</li>
                      ))}
                    </ol>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </NativeSheet>
  );
};

export default RoleHelpSheet;
