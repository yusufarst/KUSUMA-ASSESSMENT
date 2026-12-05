import { useEffect, useRef, useState } from 'react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { extractAdminErrorInfo, listAdminQuestions, type AdminQuestionPackageRecord } from '@/lib/adminApi';
import { evaluatePackageQuality, type QuestionQualityFinding } from '@/lib/questionQualityCheck';
import {
  PUBLICATION_ISSUE_LABELS,
  duplicateQuestionPackage,
  fetchPackagePublicationCheck,
  planPackageDuplicate,
  suggestDuplicatePackageId,
  type PackageDuplicatePlan,
  type PublicationCheck,
} from '@/lib/sl6/packageTools';

/** F09 — server publication check for one package (read only). */
export function PackageCompletenessDialog({
  accessToken,
  pkg,
  onClose,
}: {
  accessToken: string;
  pkg: AdminQuestionPackageRecord | null;
  onClose: () => void;
}) {
  const [check, setCheck] = useState<PublicationCheck | null>(null);
  const [qualityFindings, setQualityFindings] = useState<QuestionQualityFinding[]>([]);
  const [error, setError] = useState<{ title: string; hint: string } | null>(null);
  useEffect(() => {
    if (!pkg) return;
    let alive = true;
    setCheck(null);
    setQualityFindings([]);
    setError(null);
    Promise.all([
      fetchPackagePublicationCheck(accessToken, pkg.paket_id),
      listAdminQuestions(accessToken, pkg.paket_id).catch(() => null),
    ])
      .then(([c, qPayload]) => {
        if (!alive) return;
        setCheck(c);
        if (qPayload?.questions) {
          setQualityFindings(evaluatePackageQuality(qPayload.questions));
        }
      })
      .catch((err) => alive && setError(extractAdminErrorInfo(err)));
    return () => {
      alive = false;
    };
  }, [accessToken, pkg]);

  return (
    <NativeDialog open={Boolean(pkg)} onOpenChange={(o) => !o && onClose()} title={`Kelengkapan Paket — ${pkg?.paket_id ?? ''}`} description={pkg?.nama_paket} closedBy="any">
      <div className="space-y-3 text-sm" data-testid="package-completeness">
        {!check && !error ? <p className="text-[var(--fg-secondary)]">Memeriksa paket di server…</p> : null}
        {check ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={check.publishable ? 'success' : 'warning'}>{check.publishable ? 'Siap dipublikasikan' : 'Belum lengkap'}</Badge>
              <span className="text-xs text-[var(--fg-secondary)]">{check.active_questions} soal aktif diperiksa</span>
            </div>
            {check.issues.length > 0 ? (
              <ul className="max-h-72 space-y-1 overflow-auto rounded-lg border border-[var(--border-subtle)] p-2 text-xs">
                {check.issues.map((i, idx) => (
                  <li key={`${i.id_soal ?? 'paket'}-${i.code}-${idx}`} className="flex gap-2">
                    <span className="min-w-20 font-mono text-[var(--fg-primary)]">{i.id_soal ?? 'Paket'}</span>
                    <span className="text-[var(--fg-secondary)]">{PUBLICATION_ISSUE_LABELS[i.code] ?? i.code}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-[var(--fg-secondary)]">Tidak ada masalah struktur. Tetap periksa isi soal dan kunci secara manual.</p>
            )}
            {check.issue_count > check.issues.length ? (
              <p className="text-xs text-[var(--fg-secondary)]">Ditampilkan {check.issues.length} dari {check.issue_count} masalah.</p>
            ) : null}
            {qualityFindings.length > 0 && (
              <div className="space-y-1 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/40 p-2.5 text-xs">
                <p className="font-semibold text-[var(--fg-primary)]">
                  Pemeriksaan Mutu &amp; Rumus Lokal ({qualityFindings.length} temuan):
                </p>
                <ul className="max-h-40 space-y-0.5 overflow-auto text-[var(--fg-secondary)]">
                  {qualityFindings.slice(0, 30).map((f, idx) => (
                    <li key={`${f.id_soal}-${f.code}-${idx}`}>
                      <Badge variant={f.severity === 'error' ? 'danger' : 'warning'} className="mr-1.5">
                        {f.severity === 'error' ? 'Wajib Periksa' : 'Saran'}
                      </Badge>
                      <span>{f.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-xs text-[var(--fg-muted)]">
              Server menolak perubahan status ke AKTIF selama masih ada masalah di daftar ini.
            </p>
          </>
        ) : null}
        {error ? <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} /> : null}
        <div className="flex justify-end">
          <Button onClick={onClose}>Tutup</Button>
        </div>
      </div>
    </NativeDialog>
  );
}

/** F11 — duplicate a package as DRAFT (text questions only; image questions are listed, never silently dropped). */
export function PackageDuplicateDialog({
  accessToken,
  pkg,
  existingIds,
  teacherMode,
  onClose,
  onDone,
}: {
  accessToken: string;
  pkg: AdminQuestionPackageRecord | null;
  existingIds: string[];
  teacherMode?: { staffId: string };
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [plan, setPlan] = useState<PackageDuplicatePlan | null>(null);
  const [newId, setNewId] = useState('');
  const [progress, setProgress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; hint: string } | null>(null);
  // Parent re-renders must not restart loading (or reset progress) while a copy is running.
  const existingIdsRef = useRef(existingIds);
  existingIdsRef.current = existingIds;
  const teacherStaffId = teacherMode?.staffId;

  useEffect(() => {
    if (!pkg) return;
    let alive = true;
    setPlan(null);
    setError(null);
    setProgress(null);
    setNewId(suggestDuplicatePackageId(pkg.paket_id, existingIdsRef.current));
    listAdminQuestions(accessToken, pkg.paket_id, { teacherMode: Boolean(teacherStaffId) })
      .then((r) => alive && setPlan(planPackageDuplicate(r.questions)))
      .catch((err) => alive && setError(extractAdminErrorInfo(err)));
    return () => {
      alive = false;
    };
  }, [accessToken, pkg, teacherStaffId]);

  const idValid = /^[A-Za-z0-9_-]{3,60}$/.test(newId) && !existingIds.some((x) => x.toUpperCase() === newId.toUpperCase());

  const run = async () => {
    if (!pkg || !plan || !idValid) return;
    setBusy(true);
    setError(null);
    try {
      const out = await runWithStaffConfirmation(
        {
          kind: 'DUPLICATE',
          action: 'Duplikat paket soal',
          target: `${pkg.paket_id} → ${newId}`,
          consequences: [
            `Paket baru ${newId} dibuat berstatus DRAFT; paket asal tidak diubah.`,
            `${plan.copy.length} soal disalin${plan.skippedWithMedia.length ? `; ${plan.skippedWithMedia.length} soal bergambar tidak disalin` : ''}.`,
          ],
          confirmLabel: 'Duplikat Paket',
        },
        () =>
          duplicateQuestionPackage(accessToken, pkg, plan, newId, {
            teacherMode: Boolean(teacherMode),
            ownerStaffId: teacherMode?.staffId,
            onProgress: (d, t) => setProgress(`Menyalin soal ${d}/${t}…`),
          })
      );
      if (out.ran && out.value) {
        onDone(`Paket ${out.value.paketId} (DRAFT) dibuat dengan ${out.value.copied} soal.${plan.skippedWithMedia.length ? ` ${plan.skippedWithMedia.length} soal bergambar perlu diimpor ulang.` : ''}`);
      }
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeDialog open={Boolean(pkg)} onOpenChange={(o) => !o && !busy && onClose()} title={`Duplikat Paket — ${pkg?.paket_id ?? ''}`} description="Salinan dibuat sebagai DRAFT dan tidak langsung dipakai ujian." closedBy="any">
      <div className="space-y-3 text-sm" data-testid="package-duplicate">
        {!plan && !error ? <p className="text-[var(--fg-secondary)]">Membaca isi paket…</p> : null}
        {plan ? (
          <ul className="space-y-1 text-xs text-[var(--fg-secondary)]">
            <li>
              <strong className="text-[var(--fg-primary)]">{plan.copy.length}</strong> soal aktif akan disalin (kunci, bobot dan urutan sama).
            </li>
            {plan.skippedWithMedia.length > 0 ? (
              <li>
                <strong className="text-[var(--fg-primary)]">{plan.skippedWithMedia.length}</strong> soal bergambar tidak disalin karena berkas gambar terikat
                pada paket asal: {plan.skippedWithMedia.slice(0, 12).map((q) => q.id_soal).join(', ')}
                {plan.skippedWithMedia.length > 12 ? ', …' : ''}.
              </li>
            ) : null}
            {plan.skippedInactive > 0 ? <li>{plan.skippedInactive} soal nonaktif dilewati.</li> : null}
          </ul>
        ) : null}
        <div className="space-y-1">
          <Label htmlFor="sl6-dup-paket-id">Kode paket baru</Label>
          <Input id="sl6-dup-paket-id" value={newId} onChange={(e) => setNewId(e.target.value.trim())} aria-invalid={!idValid} />
          {!idValid ? <p className="text-xs text-[var(--status-danger)]">Gunakan 3–60 huruf/angka/garis, dan belum dipakai paket lain.</p> : null}
        </div>
        {progress ? (
          <p className="text-xs text-[var(--fg-secondary)]" role="status">
            {progress}
          </p>
        ) : null}
        {error ? <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} /> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button onClick={() => void run()} loading={busy} disabled={!plan || !idValid || plan.copy.length === 0}>
            Duplikat Paket
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
}
