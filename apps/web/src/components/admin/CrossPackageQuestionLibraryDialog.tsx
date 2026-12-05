import React, { useCallback, useEffect, useId, useState } from 'react';
import { CopyPlus, RefreshCw } from 'lucide-react';
import { AdminFeedbackBanner } from '@/components/admin/AdminSharedHelpers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Label, Select } from '@/components/ui/input';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import {
  createAdminQuestion,
  extractAdminErrorInfo,
  listAdminPackages,
  listAdminQuestions,
  type AdminQuestionPackageRecord,
  type AdminQuestionRecord,
} from '@/lib/adminApi';

export interface CrossPackageQuestionLibraryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  targetPaketId: string;
  existingIds: string[];
  nextOrderStart: number;
  teacherMode?: boolean;
  onCopied: (message: string) => void;
}

function makeUniqueQuestionId(baseId: string, takenSet: Set<string>): string {
  const clean = baseId.replace(/-SALIN(?:-\d+)?$/i, '');
  let candidate = `${clean}-IMPOR`;
  let n = 2;
  while (takenSet.has(candidate.toUpperCase())) {
    candidate = `${clean}-IMPOR-${n}`;
    n += 1;
  }
  takenSet.add(candidate.toUpperCase());
  return candidate;
}

/**
 * FD-GRU-05: Copy selected active questions from another authorized package into the target package.
 */
export const CrossPackageQuestionLibraryDialog: React.FC<CrossPackageQuestionLibraryDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  targetPaketId,
  existingIds,
  nextOrderStart,
  teacherMode,
  onCopied,
}) => {
  const [packages, setPackages] = useState<AdminQuestionPackageRecord[]>([]);
  const [sourcePaketId, setSourcePaketId] = useState('');
  const [sourceQuestions, setSourceQuestions] = useState<AdminQuestionRecord[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loadingPkgs, setLoadingPkgs] = useState(false);
  const [loadingQuestions, setLoadingQuestions] = useState(false);
  const [copying, setCopying] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);
  const selectId = useId();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingPkgs(true);
    setErrorInfo(null);
    listAdminPackages(accessToken, { teacherMode: Boolean(teacherMode) })
      .then((list) => {
        if (cancelled) return;
        const others = list.filter((p) => p.paket_id !== targetPaketId);
        setPackages(others);
        if (others.length > 0 && !sourcePaketId) {
          setSourcePaketId(others[0]!.paket_id);
        }
      })
      .catch((err) => {
        if (!cancelled) setErrorInfo(extractAdminErrorInfo(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingPkgs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, open, sourcePaketId, targetPaketId, teacherMode]);

  const loadSourceQuestions = useCallback(async () => {
    if (!open || !sourcePaketId) {
      setSourceQuestions([]);
      return;
    }
    setLoadingQuestions(true);
    setErrorInfo(null);
    setSelectedIds(new Set());
    try {
      const payload = await listAdminQuestions(accessToken, sourcePaketId, {
        teacherMode: Boolean(teacherMode),
      });
      setSourceQuestions(payload.questions);
    } catch (err) {
      setErrorInfo(extractAdminErrorInfo(err));
    } finally {
      setLoadingQuestions(false);
    }
  }, [accessToken, open, sourcePaketId, teacherMode]);

  useEffect(() => {
    void loadSourceQuestions();
  }, [loadSourceQuestions]);

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < 50) next.add(id);
      return next;
    });
  };

  const handleCopySelected = async () => {
    if (selectedIds.size === 0 || copying) return;
    const chosen = sourceQuestions.filter((q) => selectedIds.has(q.id));
    if (chosen.length === 0) return;

    await runWithStaffConfirmation(
      {
        kind: 'CREATE',
        action: `Salin ${chosen.length} butir soal dari paket ${sourcePaketId}`,
        target: `Paket tujuan ${targetPaketId}`,
        consequences: [
          `${chosen.length} butir soal akan disalin sebagai entri independen dengan ID soal unik.`,
          'Paket sumber tidak ikut berubah.',
        ],
      },
      async () => {
        setCopying(true);
        setErrorInfo(null);
        try {
          const taken = new Set(existingIds.map((x) => x.trim().toUpperCase()));
          let order = nextOrderStart;
          for (const src of chosen) {
            const nextId = makeUniqueQuestionId(src.id_soal, taken);
            await createAdminQuestion(
              accessToken,
              targetPaketId,
              {
                id_soal: nextId,
                urutan: order,
                jenis_soal: src.jenis_soal,
                pertanyaan_html: src.pertanyaan_html,
                opsi_a: src.opsi_a,
                opsi_b: src.opsi_b,
                opsi_c: src.opsi_c,
                opsi_d: src.opsi_d,
                opsi_e: src.opsi_e,
                kunci_jawaban: src.kunci_jawaban,
                media_keys: src.media_keys,
                poin: src.poin,
                status: 'AKTIF',
                pembahasan: src.pembahasan ?? '',
              },
              { teacherMode: Boolean(teacherMode) }
            );
            order += 1;
          }
          onCopied(`Berhasil menyalin ${chosen.length} butir soal dari "${sourcePaketId}" ke "${targetPaketId}".`);
          onOpenChange(false);
        } catch (err) {
          setErrorInfo(extractAdminErrorInfo(err));
        } finally {
          setCopying(false);
        }
      }
    );
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title={`Ambil Soal dari Paket Lain → ${targetPaketId}`}
      description="Pilih maksimal 50 butir soal dari paket terotorisasi untuk disalin ke paket aktif."
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        <AdminFeedbackBanner successMessage={null} errorInfo={errorInfo} onDismiss={() => setErrorInfo(null)} />

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[240px] flex-1 space-y-1">
            <Label htmlFor={selectId}>Paket Sumber Terotorisasi</Label>
            <Select
              id={selectId}
              disabled={loadingPkgs || copying}
              value={sourcePaketId}
              onChange={(e) => setSourcePaketId(e.target.value)}
            >
              {packages.length === 0 ? (
                <option value="">Tidak ada paket lain tersedia</option>
              ) : (
                packages.map((p) => (
                  <option key={p.paket_id} value={p.paket_id}>
                    {p.paket_id} — {p.nama_paket} ({p.mapel}, {p.active_question_count} aktif)
                  </option>
                ))
              )}
            </Select>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={loadingQuestions}
            onClick={() => void loadSourceQuestions()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Muat Soal</span>
          </Button>
        </div>

        <div className="max-h-72 space-y-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2.5">
          {loadingQuestions ? (
            <p className="py-4 text-center text-[var(--fg-muted)]">Memuat butir soal sumber...</p>
          ) : sourceQuestions.length === 0 ? (
            <p className="py-4 text-center text-[var(--fg-muted)]">Belum ada soal di paket sumber ini.</p>
          ) : (
            sourceQuestions.map((q) => (
              <label
                key={q.id}
                className="flex cursor-pointer items-start gap-2 rounded border border-[var(--border-subtle)] p-2 hover:bg-[var(--bg-subtle)]"
              >
                <input
                  type="checkbox"
                  checked={selectedIds.has(q.id)}
                  disabled={copying}
                  onChange={() => toggleItem(q.id)}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-semibold text-[var(--fg-primary)]">{q.id_soal}</span>
                    <Badge variant="neutral">{q.jenis_soal}</Badge>
                    <Badge variant={q.status === 'AKTIF' ? 'success' : 'neutral'}>{q.status}</Badge>
                  </div>
                  <p className="line-clamp-2 text-[var(--fg-secondary)]">
                    {q.pertanyaan_html.replace(/<[^>]+>/g, ' ').trim()}
                  </p>
                </div>
              </label>
            ))
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-[var(--fg-muted)]">
            Dipilih: <strong>{selectedIds.size}</strong> / 50 butir
          </span>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Tutup
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={copying}
              disabled={selectedIds.size === 0 || copying}
              onClick={() => void handleCopySelected()}
            >
              <CopyPlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Salin Soal Terpilih</span>
            </Button>
          </div>
        </div>
      </div>
    </NativeDialog>
  );
};
