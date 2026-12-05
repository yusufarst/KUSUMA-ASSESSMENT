import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import type { AdminQuestionRecord } from '@/lib/adminApi';
import { findDuplicateQuestions } from '@/lib/sl6/packageTools';

/** F14 — read-only duplicate report for one package (deterministic, on-device; nothing is changed automatically). */
export function DuplicateQuestionsDialog({
  open,
  questions,
  onClose,
  onOpenQuestion,
}: {
  open: boolean;
  questions: readonly AdminQuestionRecord[];
  onClose: () => void;
  onOpenQuestion?: (idSoal: string) => void;
}) {
  const findings = useMemo(() => (open ? findDuplicateQuestions(questions) : []), [open, questions]);
  const exact = findings.filter((f) => f.kind === 'EXACT').length;
  return (
    <NativeDialog open={open} onOpenChange={(o) => !o && onClose()} title="Periksa Soal Duplikat" description="Perbandingan teks pertanyaan dan pilihan di paket ini." closedBy="any">
      <div className="space-y-3 text-sm" data-testid="duplicate-questions">
        <p className="text-xs text-[var(--fg-secondary)]" role="status">
          {findings.length === 0
            ? 'Tidak ditemukan soal yang sama atau sangat mirip.'
            : `${exact} pasangan sama persis, ${findings.length - exact} pasangan mirip. Periksa lalu putuskan sendiri; tidak ada soal yang diubah otomatis.`}
        </p>
        {findings.length > 0 ? (
          <ul className="max-h-80 space-y-1.5 overflow-auto rounded-lg border border-[var(--border-subtle)] p-2 text-xs">
            {findings.slice(0, 200).map((f) => (
              <li key={`${f.a}|${f.b}`} className="flex flex-wrap items-center gap-2">
                <Badge variant={f.kind === 'EXACT' ? 'danger' : 'warning'}>{f.kind === 'EXACT' ? 'Sama persis' : `Mirip ${Math.round(f.similarity * 100)}%`}</Badge>
                {[f.a, f.b].map((id) =>
                  onOpenQuestion ? (
                    <Button key={id} size="xs" variant="outline" onClick={() => onOpenQuestion(id)}>
                      {id}
                    </Button>
                  ) : (
                    <code key={id}>{id}</code>
                  )
                )}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex justify-end">
          <Button onClick={onClose}>Tutup</Button>
        </div>
      </div>
    </NativeDialog>
  );
}
