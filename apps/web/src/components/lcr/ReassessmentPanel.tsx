import React, { useMemo, useState } from 'react';
import { Award, Calculator, CheckCircle2, ShieldQuestion } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/primitives';
import { AccessibleTabs } from '@/components/ui/tabs';
import {
  SCORING_MAX_BONUS_QUESTIONS,
  commitBonus,
  describeLcrScoringError,
  executeReassessment,
  fetchReassessmentPreview,
  fetchReassessmentRun,
  fetchScoringAuthorizationGaps,
  previewBonus,
  resumeReassessmentRun,
  type BonusAction,
  type BonusPreview,
  type BonusPreviewRequest,
  type LcrScoringErrorInfo,
  type ReassessmentPreview,
  type ScoringAuthorizationGaps,
  type ScoringPreviewBase,
  type ScoringPreviewRow,
  type ScoringRunSummary,
} from '@/lib/sl5/lcrScoringApi';
import { RUN_KIND_LABEL, type LcrDataSource, type StaffScoringRole } from './lcrModel';
import { ConfirmHost, LcrErrorNotice, ReasonField, ScopePicker, type ConfirmSpec } from './LcrShared';
import { ResultVersionsView, RunProgressCard, ScoringHistoryView } from './ScoringHistory';
import { ScoringPreviewView } from './ScoringPreviewView';
import {
  createDefaultLcrDataSource,
  useLatestToken,
  usePackageQuestions,
  useScopedSelection,
  useSingleFlight,
} from './useLcrScope';

export interface ReassessmentPanelProps {
  accessToken: string;
  role: StaffScoringRole;
  assignedMapel: readonly string[];
  dataSource?: LcrDataSource;
}

type Mode = 'ulang' | 'bonus' | 'riwayat';

function previewConsequences(p: ScoringPreviewBase): string[] {
  const s = p.summary;
  const excluded = s.ambiguous + s.excluded_published_score_policy_required + s.excluded_no_item_evidence + s.excluded_baseline_mismatch;
  return [
    `${s.executable_changes} hasil ujian final diperbarui persis seperti simulasi (naik ${s.increased}, turun ${s.decreased}${s.changed_counts_only ? `, hanya jumlah benar/salah ${s.changed_counts_only}` : ''}).`,
    `${excluded} hasil yang dikecualikan atau perlu tinjauan (termasuk nilai yang sudah ditampilkan ke siswa) TIDAK diubah.`,
    'Jawaban asli siswa dan setiap versi nilai sebelumnya tetap tersimpan sebagai riwayat; nilai baru dicatat sebagai versi baru.',
    'Diproses bertahap (maks. 200 hasil per batch). Bila belum selesai, status menunjukkan sisa dan tombol Lanjutkan Proses.',
    'Bila data nilai berubah sejak simulasi, server menolak dan Anda perlu menjalankan simulasi ulang. Server dapat meminta kata sandi Anda.',
  ];
}

/**
 * "Penilaian Ulang & Soal Bonus": reviewed reassessment and versioned bonus credit. Every execution is bound to the
 * exact reviewed simulation (`expected_preview_sha256`) and confirmed through ACX; stale simulations are never retried
 * automatically.
 */
export const ReassessmentPanel: React.FC<ReassessmentPanelProps> = ({ accessToken, role, assignedMapel, dataSource }) => {
  const getToken = useLatestToken(accessToken);
  const source = useMemo(
    () => dataSource ?? createDefaultLcrDataSource(getToken, role),
    [dataSource, getToken, role]
  );
  const scope = useScopedSelection({ role, assignedMapel, dataSource: source });
  const paketId = scope.paketId;
  const singleFlight = useSingleFlight();

  const [mode, setMode] = useState<Mode>('ulang');
  // The question list is only needed to pick bonus questions (reassessment is package-wide).
  const questionList = usePackageQuestions(source, mode === 'bonus' ? paketId : '');
  const [busy, setBusy] = useState<'preview' | 'execute' | 'resume' | 'refresh' | null>(null);
  const [error, setError] = useState<LcrScoringErrorInfo | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const [activeRun, setActiveRun] = useState<ScoringRunSummary | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const [versionsFor, setVersionsFor] = useState<{ resultId: string; label: string } | null>(null);

  // Reassessment (package-level, current key + active bonus state)
  const [rescore, setRescore] = useState<{ paketId: string; response: ReassessmentPreview } | null>(null);
  const [rescoreReason, setRescoreReason] = useState('');
  const [rescoreStale, setRescoreStale] = useState<LcrScoringErrorInfo | null>(null);

  // Bonus
  const [selected, setSelected] = useState<string[]>([]);
  const [bonusAction, setBonusAction] = useState<BonusAction>('GRANT');
  const [bonus, setBonus] = useState<{ request: BonusPreviewRequest; response: BonusPreview } | null>(null);
  const [bonusReason, setBonusReason] = useState('');
  const [bonusStale, setBonusStale] = useState<LcrScoringErrorInfo | null>(null);

  // Admin-only authorization gap report
  const [gaps, setGaps] = useState<ScoringAuthorizationGaps | null>(null);
  const [gapsError, setGapsError] = useState<LcrScoringErrorInfo | null>(null);

  const [lastPaket, setLastPaket] = useState(paketId);
  if (lastPaket !== paketId) {
    // Package changed: every simulation is bound to its package, discard them (render-time reset, no effect).
    setLastPaket(paketId);
    setRescore(null);
    setRescoreStale(null);
    setBonus(null);
    setBonusStale(null);
    setSelected([]);
    setActiveRun(null);
    setVersionsFor(null);
    setError(null);
  }

  const locked = busy !== null;

  const showVersions = (row: ScoringPreviewRow) =>
    setVersionsFor({ resultId: row.result_id, label: `${row.nama ?? row.id_siswa ?? 'peserta'}${row.kelas ? ` (${row.kelas})` : ''}` });

  // --- Reassessment -------------------------------------------------------------------------------------------
  const runRescorePreview = () =>
    singleFlight(async () => {
      if (!paketId) return;
      setBusy('preview');
      setError(null);
      setRescoreStale(null);
      try {
        const response = await fetchReassessmentPreview(accessToken, paketId);
        setRescore({ paketId, response });
      } catch (err) {
        setRescore(null);
        setError(describeLcrScoringError(err, 'Simulasi nilai gagal dibuat.'));
      } finally {
        setBusy(null);
      }
    });

  const runExecute = (bound: { paketId: string; previewSha: string; reason: string }) =>
    singleFlight(async () => {
      setBusy('execute');
      setError(null);
      try {
        const res = await executeReassessment(accessToken, {
          paket_id: bound.paketId,
          expected_preview_sha256: bound.previewSha,
          reason: bound.reason,
        });
        setActiveRun(res);
        setRescore(null);
        setRescoreReason('');
        setHistoryKey((n) => n + 1);
      } catch (err) {
        const info = describeLcrScoringError(err, 'Penilaian ulang gagal dijalankan.');
        if (info.kind === 'STALE') setRescoreStale(info);
        else setError(info);
      } finally {
        setBusy(null);
      }
    });

  const openExecuteConfirm = () => {
    if (!rescore || rescoreStale) return;
    const reason = rescoreReason.trim();
    if (reason.length < 3) {
      setError({ kind: 'INVALID', code: 'CLIENT', message: 'Alasan penilaian ulang wajib diisi (minimal 3 karakter).', hint: 'Tuliskan alasan singkat untuk catatan audit.' });
      return;
    }
    const bound = { paketId: rescore.paketId, previewSha: rescore.response.preview_sha256, reason };
    setConfirm({
      title: 'Konfirmasi Penilaian Ulang',
      summary: `Nilai hasil ujian final paket ${bound.paketId} akan dinilai ulang sesuai simulasi yang sudah Anda periksa.`,
      consequences: previewConsequences(rescore.response),
      confirmLabel: 'Ya, Nilai Ulang Sekarang',
      riskTone: 'warning',
      acxAction: { action: 'Penilaian ulang nilai ujian', target: `Paket ${bound.paketId}` },
      extraContent: <p className="text-xs text-[var(--fg-secondary)]">Alasan: {reason}</p>,
      run: () => runExecute(bound),
    });
  };

  // --- Bonus ----------------------------------------------------------------------------------------------------
  const invalidateBonus = () => {
    setBonus(null);
    setBonusStale(null);
  };

  const toggleQuestion = (idSoal: string, checked: boolean) => {
    setSelected((prev) => {
      if (checked) return prev.includes(idSoal) || prev.length >= SCORING_MAX_BONUS_QUESTIONS ? prev : [...prev, idSoal];
      return prev.filter((id) => id !== idSoal);
    });
    invalidateBonus();
  };

  const runBonusPreview = () =>
    singleFlight(async () => {
      if (!paketId || selected.length === 0) return;
      const request: BonusPreviewRequest = { paket_id: paketId, id_soal: [...selected].sort(), action: bonusAction };
      setBusy('preview');
      setError(null);
      setBonusStale(null);
      try {
        const response = await previewBonus(accessToken, request);
        setBonus({ request, response });
      } catch (err) {
        setBonus(null);
        setError(describeLcrScoringError(err, 'Simulasi nilai bonus gagal dibuat.'));
      } finally {
        setBusy(null);
      }
    });

  const runBonusCommit = (bound: { request: BonusPreviewRequest; previewSha: string; reason: string }) =>
    singleFlight(async () => {
      setBusy('execute');
      setError(null);
      try {
        const res = await commitBonus(accessToken, {
          ...bound.request,
          expected_preview_sha256: bound.previewSha,
          reason: bound.reason,
        });
        setActiveRun(res);
        setBonus(null);
        setBonusReason('');
        setSelected([]);
        setHistoryKey((n) => n + 1);
      } catch (err) {
        const info = describeLcrScoringError(err, 'Keputusan soal bonus gagal disimpan.');
        if (info.kind === 'STALE') setBonusStale(info);
        else setError(info);
      } finally {
        setBusy(null);
      }
    });

  const openBonusConfirm = () => {
    if (!bonus || bonusStale) return;
    const reason = bonusReason.trim();
    if (reason.length < 3) {
      setError({ kind: 'INVALID', code: 'CLIENT', message: 'Alasan Pemberian Bonus wajib diisi (minimal 3 karakter).', hint: 'Tuliskan alasan singkat untuk catatan audit.' });
      return;
    }
    const grant = bonus.request.action === 'GRANT';
    const bound = { request: bonus.request, previewSha: bonus.response.preview_sha256, reason };
    setConfirm({
      title: grant ? 'Konfirmasi Jadikan Soal Bonus' : 'Konfirmasi Batalkan Soal Bonus',
      summary: `Soal ${bound.request.id_soal.join(', ')} pada paket ${bound.request.paket_id} akan ${grant ? 'dijadikan soal bonus' : 'dibatalkan status bonusnya'} sesuai simulasi.`,
      consequences: [
        grant
          ? 'Setiap peserta yang mendapat soal ini menerima poin penuh soal tersebut (benar, salah, maupun kosong); total poin (penyebut) tetap dan nilai tidak pernah berkurang.'
          : 'Status bonus dicabut; nilai dihitung kembali tanpa kredit bonus untuk soal ini, sehingga nilai dapat turun.',
        ...previewConsequences(bonus.response),
        'Jumlah benar/salah/kosong tetap mencerminkan jawaban asli. Tidak ada pemberitahuan yang dikirim ke siswa.',
      ],
      confirmLabel: grant ? 'Ya, Jadikan Soal Bonus' : 'Ya, Batalkan Soal Bonus',
      riskTone: 'warning',
      acxAction: {
        action: grant ? 'Jadikan soal bonus' : 'Batalkan soal bonus',
        target: `Paket ${bound.request.paket_id} — Soal ${bound.request.id_soal.join(', ')}`,
      },
      extraContent: <p className="text-xs text-[var(--fg-secondary)]">Alasan: {reason}</p>,
      run: () => runBonusCommit(bound),
    });
  };

  // --- Runs -----------------------------------------------------------------------------------------------------
  const runResume = (run: ScoringRunSummary) =>
    singleFlight(async () => {
      setBusy('resume');
      setError(null);
      try {
        const res = await resumeReassessmentRun(accessToken, run.run_id);
        setActiveRun(res);
        setHistoryKey((n) => n + 1);
      } catch (err) {
        setError(describeLcrScoringError(err, 'Proses penilaian gagal dilanjutkan.'));
      } finally {
        setBusy(null);
      }
    });

  const openResumeConfirm = (run: ScoringRunSummary) => {
    setConfirm({
      title: 'Lanjutkan Proses Penilaian',
      summary: `${RUN_KIND_LABEL[run.run_kind] ?? 'Proses'} paket ${run.paket_id}: ${run.pending_items} hasil masih menunggu.`,
      consequences: [
        'Batch berikutnya (maks. 200 hasil) diperbarui sesuai simulasi yang sudah dikonfirmasi sebelumnya.',
        'Bila data nilai berubah sejak simulasi, proses dihentikan dengan aman dan tidak ada nilai yang diubah secara keliru.',
        'Versi nilai sebelumnya dan jawaban asli siswa tetap tersimpan. Server dapat meminta kata sandi Anda.',
      ],
      confirmLabel: 'Ya, Lanjutkan Proses',
      riskTone: 'warning',
      acxAction: { action: 'Lanjutkan proses penilaian', target: `Paket ${run.paket_id}` },
      run: () => runResume(run),
    });
  };

  const refreshRun = (run: ScoringRunSummary) =>
    singleFlight(async () => {
      setBusy('refresh');
      try {
        setActiveRun(await fetchReassessmentRun(accessToken, run.run_id));
      } catch (err) {
        setError(describeLcrScoringError(err, 'Status proses gagal dimuat.'));
      } finally {
        setBusy(null);
      }
    });

  const loadGaps = async () => {
    setGapsError(null);
    try {
      setGaps(await fetchScoringAuthorizationGaps(accessToken));
    } catch (err) {
      setGapsError(describeLcrScoringError(err, 'Laporan otorisasi gagal dimuat.'));
    }
  };

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--fg-primary)]">
            <Calculator className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            Penilaian Ulang &amp; Soal Bonus
          </h2>
          <p className="text-xs text-[var(--fg-secondary)]">
            Jalankan Simulasi Nilai terlebih dahulu (tidak mengubah apa pun), periksa Nilai Sebelum/Sesudah dan Selisih
            Nilai, isi alasan, lalu konfirmasi. Jawaban asli dan versi nilai lama selalu tersimpan.
          </p>
        </div>
        <ScopePicker role={role} assignedMapel={assignedMapel} scope={scope} disabled={locked} />
        <AccessibleTabs<Mode>
          ariaLabel="Jenis penilaian"
          activeTab={mode}
          onTabChange={(next) => {
            setMode(next);
            setError(null);
          }}
          options={[
            { id: 'ulang', label: 'Penilaian Ulang' },
            { id: 'bonus', label: 'Soal Bonus' },
            { id: 'riwayat', label: 'Riwayat Penilaian' },
          ]}
        />
      </Card>

      {error && <LcrErrorNotice error={error} />}

      {!paketId && <p className="text-sm text-[var(--fg-secondary)]">Pilih mata pelajaran dan paket soal terlebih dahulu.</p>}

      {paketId && mode === 'ulang' && (
        <Card className="space-y-3 p-4">
          <p className="text-sm text-[var(--fg-primary)]">
            Menilai ulang <strong>semua hasil final</strong> paket {paketId} memakai kunci jawaban terbaru dan status soal
            bonus aktif, dengan mesin penilaian resmi (PG/PGK/BS, bobot poin, pembulatan 2 desimal). Nilai bisa naik atau
            turun. Pemilihan soal tertentu hanya tersedia untuk Soal Bonus.
          </p>
          <Button type="button" onClick={() => void runRescorePreview()} loading={busy === 'preview'} disabled={locked}>
            <Calculator className="h-4 w-4" aria-hidden="true" />
            <span>{rescore ? 'Simulasi Nilai Ulang' : 'Simulasi Nilai'}</span>
          </Button>

          {rescoreStale && (
            <LcrErrorNotice
              error={rescoreStale}
              actionLabel="Jalankan Simulasi Ulang"
              actionDisabled={locked}
              onAction={() => void runRescorePreview()}
            />
          )}

          {rescore && (
            <>
              <ScoringPreviewView preview={rescore.response} stale={Boolean(rescoreStale)} onShowVersions={showVersions} />
              {rescore.response.policy && <p className="text-[11px] text-[var(--fg-muted)]">{rescore.response.policy}</p>}
              <ReasonField
                label="Alasan Penilaian Ulang"
                value={rescoreReason}
                onChange={setRescoreReason}
                disabled={locked}
                placeholder="Contoh: kunci jawaban soal 7 dikoreksi dari B menjadi C"
              />
              <Button
                type="button"
                variant="warning"
                onClick={openExecuteConfirm}
                loading={busy === 'execute'}
                disabled={locked || Boolean(rescoreStale) || rescore.response.summary.executable_changes === 0}
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                <span>Konfirmasi Penilaian Ulang</span>
              </Button>
              {rescore.response.summary.executable_changes === 0 && (
                <p role="status" className="text-sm text-[var(--fg-secondary)]">
                  Tidak ada nilai yang perlu diperbarui menurut simulasi ini.
                </p>
              )}
            </>
          )}
        </Card>
      )}

      {paketId && mode === 'bonus' && (
        <Card className="space-y-3 p-4">
          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold text-[var(--fg-primary)]">Pilih Soal ({selected.length} dipilih, maks. {SCORING_MAX_BONUS_QUESTIONS})</legend>
            {questionList.loading && <p className="text-sm text-[var(--fg-secondary)]">Memuat daftar soal…</p>}
            {questionList.error && (
              <p role="alert" className="text-sm text-[var(--status-danger)]">
                {questionList.error}
              </p>
            )}
            <ul className="max-h-72 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2">
              {questionList.questions.map((q) => {
                const checked = selected.includes(q.id_soal);
                const id = `bonus-${paketId}-${q.id_soal}`;
                return (
                  <li key={q.id_soal} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      id={id}
                      checked={checked}
                      disabled={locked || (!checked && selected.length >= SCORING_MAX_BONUS_QUESTIONS)}
                      onChange={(e) => toggleQuestion(q.id_soal, e.target.checked)}
                      className="mt-0.5"
                    />
                    <label htmlFor={id} className="min-w-0 flex-1">
                      <span className="font-medium">
                        No. {q.urutan} · {q.id_soal}
                      </span>{' '}
                      <span className="text-[var(--fg-secondary)]">
                        ({q.jenis_soal}) {q.snippet}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>

          <fieldset className="flex flex-wrap gap-4">
            <legend className="mb-1 text-xs font-semibold text-[var(--fg-primary)]">Keputusan</legend>
            {(
              [
                { value: 'GRANT', label: 'Jadikan Soal Bonus' },
                { value: 'REVOKE', label: 'Batalkan Soal Bonus' },
              ] as const
            ).map((opt) => (
              <label key={opt.value} className="flex items-center gap-1.5 text-sm">
                <input
                  type="radio"
                  name={`bonus-action-${paketId}`}
                  value={opt.value}
                  checked={bonusAction === opt.value}
                  disabled={locked}
                  onChange={() => {
                    setBonusAction(opt.value);
                    invalidateBonus();
                  }}
                  className="accent-[var(--brand-primary)]"
                />
                {opt.label}
              </label>
            ))}
          </fieldset>
          <p className="text-xs text-[var(--fg-secondary)]">
            Soal bonus: semua peserta yang mendapat soal tersebut memperoleh poin penuh soal itu, tanpa poin ganda;
            total poin tetap dan nilai tidak pernah berkurang. Peserta yang masih mengerjakan otomatis memperoleh bonus saat
            selesai.
          </p>

          <Button type="button" onClick={() => void runBonusPreview()} loading={busy === 'preview'} disabled={locked || selected.length === 0}>
            <Calculator className="h-4 w-4" aria-hidden="true" />
            <span>Simulasi Nilai</span>
          </Button>

          {bonusStale && (
            <LcrErrorNotice
              error={bonusStale}
              actionLabel="Jalankan Simulasi Ulang"
              actionDisabled={locked}
              onAction={() => void runBonusPreview()}
            />
          )}

          {bonus && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Award className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                <span>
                  {bonus.request.action === 'GRANT' ? 'Jadikan bonus' : 'Batalkan bonus'}: soal {bonus.request.id_soal.join(', ')}
                </span>
                <Badge variant="neutral">Kebijakan: poin penuh untuk semua peserta</Badge>
              </div>
              {bonus.response.bonus_policy_note && (
                <p className="text-[11px] text-[var(--fg-muted)]">{bonus.response.bonus_policy_note}</p>
              )}
              <ScoringPreviewView preview={bonus.response} stale={Boolean(bonusStale)} onShowVersions={showVersions} />
              <ReasonField
                label="Alasan Pemberian Bonus"
                value={bonusReason}
                onChange={setBonusReason}
                disabled={locked}
                placeholder="Contoh: soal 12 ambigu, disepakati menjadi soal bonus"
              />
              <Button
                type="button"
                variant="warning"
                onClick={openBonusConfirm}
                loading={busy === 'execute'}
                disabled={locked || Boolean(bonusStale)}
              >
                <Award className="h-4 w-4" aria-hidden="true" />
                <span>{bonus.request.action === 'GRANT' ? 'Jadikan Soal Bonus' : 'Batalkan Soal Bonus'}</span>
              </Button>
            </>
          )}
        </Card>
      )}

      {activeRun && (
        <RunProgressCard
          run={activeRun}
          busy={busy === 'resume' || busy === 'refresh'}
          onResume={openResumeConfirm}
          onRefresh={(run) => void refreshRun(run)}
        />
      )}

      {paketId && mode === 'riwayat' && (
        <Card className="p-4">
          <ScoringHistoryView
            accessToken={accessToken}
            paketId={paketId}
            busy={locked}
            refreshKey={historyKey}
            onResume={openResumeConfirm}
            onShowVersions={(resultId, label) => setVersionsFor({ resultId, label })}
          />
        </Card>
      )}

      {versionsFor && (
        <ResultVersionsView
          key={versionsFor.resultId}
          accessToken={accessToken}
          resultId={versionsFor.resultId}
          label={versionsFor.label}
          onClose={() => setVersionsFor(null)}
        />
      )}

      {role === 'ADMIN' && (
        <details className="rounded-lg border border-[var(--border-subtle)] p-3 text-sm">
          <summary className="flex cursor-pointer items-center gap-2 font-semibold text-[var(--fg-primary)]">
            <ShieldQuestion className="h-4 w-4" aria-hidden="true" />
            Laporan celah otorisasi Bank Soal (Admin)
          </summary>
          <div className="mt-2 space-y-2">
            <Button type="button" size="xs" variant="outline" onClick={() => void loadGaps()}>
              Muat laporan
            </Button>
            {gapsError && <LcrErrorNotice error={gapsError} />}
            {gaps && (
              <ul className="list-disc space-y-0.5 pl-5 text-xs text-[var(--fg-secondary)]">
                <li>Paket tanpa mata pelajaran jelas: {gaps.packages_without_resolvable_subject.length}</li>
                <li>Paket tanpa guru mapel yang ditugaskan: {gaps.packages_without_assigned_teacher.length}</li>
                <li>Guru dengan penugasan "*" (tidak memberi hak ubah): {gaps.teachers_with_wildcard_assignment.length}</li>
                <li>Guru tanpa mapel resmi: {gaps.teachers_without_exact_subject.length}</li>
                <li>Paket milik guru di luar mapelnya: {gaps.owned_packages_outside_owner_subject.length}</li>
                <li>Hasil tanpa bukti penilaian per butir (tidak dapat dinilai ulang): {gaps.results_without_item_evidence}</li>
              </ul>
            )}
          </div>
        </details>
      )}

      <ConfirmHost spec={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
};
