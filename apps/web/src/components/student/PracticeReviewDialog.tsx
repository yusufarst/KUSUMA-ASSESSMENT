import React, { useEffect, useState } from 'react';
import { BookOpenCheck, Lock } from 'lucide-react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { extractAdminErrorInfo, fetchStudentPracticeReviewRpc, type StudentPracticeReviewPayload } from '@/lib/adminApi';

export interface PracticeReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accessToken: string;
  attemptId: string | null;
}

/**
 * FD-SIS-05: Strict Practice-Only Post-Submission Review & Pembahasan Dialog.
 * Server denies official attempts and strips keys/pembahasan for any item reused in official exams.
 */
export const PracticeReviewDialog: React.FC<PracticeReviewDialogProps> = ({
  open,
  onOpenChange,
  accessToken,
  attemptId,
}) => {
  const [data, setData] = useState<StudentPracticeReviewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);

  useEffect(() => {
    if (!open || !attemptId) return;
    let cancelled = false;
    setLoading(true);
    setData(null);
    setErrorInfo(null);
    fetchStudentPracticeReviewRpc(accessToken, attemptId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (cancelled) return;
        const info = extractAdminErrorInfo(err);
        const rawCode = String((err as { code?: unknown } | null)?.code ?? '');
        let hint = info.hint;
        if (info.title.includes('OFFICIAL_EXAM_REUSE_BLOCKED') || rawCode === 'OFFICIAL_EXAM_REUSE_BLOCKED') {
          hint = 'Paket latihan ini sedang dijadwalkan untuk ujian resmi sehingga kunci dan pembahasan dikunci.';
        } else if (info.title.includes('PRACTICE_REVIEW_DISABLED') || rawCode === 'PRACTICE_REVIEW_DISABLED') {
          hint = 'Guru pengampu belum mengaktifkan tampilan pembahasan untuk paket latihan ini.';
        } else if (
          info.title.includes('PRACTICE_REVIEW_OFFICIAL_FORBIDDEN') ||
          rawCode === 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN'
        ) {
          hint = 'Pembahasan soal hanya tersedia untuk latihan mandiri, bukan ujian resmi.';
        }
        setErrorInfo({ title: info.title, hint });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, attemptId, open]);

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title={data ? `Ulasan Latihan — ${data.nama_paket}` : 'Ulasan & Pembahasan Latihan Mandiri'}
      description="Fitur ini khusus untuk evaluasi pembelajaran setelah latihan mandiri selesai."
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        {loading && <p className="py-5 text-[var(--fg-muted)]">Memuat ulasan soal latihan dari server...</p>}
        {errorInfo && <HumanReadableErrorAlert whatHappened={errorInfo.title} whatToDoNext={errorInfo.hint} />}
        {data && (
          <>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
              <Badge variant="brand">LATIHAN MANDIRI</Badge>
              <Badge variant="info">{data.mapel}</Badge>
              {data.nilai !== null && <Badge variant="success">Nilai: {Number(data.nilai).toFixed(2)}</Badge>}
              <span className="text-[var(--fg-secondary)]">
                Benar {data.jumlah_benar ?? 0} · Salah {data.jumlah_salah ?? 0} · Kosong {data.tidak_dijawab ?? 0}
              </span>
            </div>

            <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
              {data.items.map((item) => (
                <div
                  key={item.id_soal}
                  className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-semibold text-[var(--fg-primary)]">
                        No. {item.urutan} ({item.id_soal})
                      </span>
                      <Badge variant="neutral">{item.jenis_soal}</Badge>
                    </div>
                    <Badge
                      variant={
                        item.item_status === 'CORRECT'
                          ? 'success'
                          : item.item_status === 'PARTIAL'
                            ? 'warning'
                            : 'neutral'
                      }
                    >
                      {item.item_status} ({item.earned_points}/{item.poin})
                    </Badge>
                  </div>

                  <p className="text-[var(--fg-primary)]">
                    {item.pertanyaan_html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}
                  </p>

                  <p className="text-[11px] text-[var(--fg-secondary)]">
                    Jawaban Anda: <strong>{item.student_answer || 'Kosong'}</strong>
                    {!item.reused_in_official_exam && item.kunci_jawaban && (
                      <>
                        {' '}
                        · Kunci Latihan: <strong>{item.kunci_jawaban}</strong>
                      </>
                    )}
                  </p>

                  {item.reused_in_official_exam ? (
                    <Alert variant="warning">
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          Kunci dan pembahasan butir ini disembunyikan karena digunakan pada paket ujian resmi (SHARED_WITH_OFFICIAL_EXAM).
                        </span>
                      </div>
                    </Alert>
                  ) : item.pembahasan ? (
                    <div className="rounded border border-[var(--status-info-border)] bg-[var(--status-info-bg)]/50 p-2 text-[11px] text-[var(--fg-secondary)]">
                      <p className="flex items-center gap-1 font-semibold text-[var(--fg-primary)]">
                        <BookOpenCheck className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                        <span>Pembahasan:</span>
                      </p>
                      <p className="mt-0.5 whitespace-pre-wrap">{item.pembahasan}</p>
                    </div>
                  ) : (
                    <p className="text-[11px] italic text-[var(--fg-muted)]">Belum ada catatan pembahasan pada soal ini.</p>
                  )}
                </div>
              ))}
            </div>
          </>
        )}

        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Tutup Ulasan
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
