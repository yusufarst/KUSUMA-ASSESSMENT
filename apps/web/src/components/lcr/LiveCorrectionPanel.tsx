import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CheckCircle2, Eye, PencilLine, RotateCcw, Trash2 } from 'lucide-react';
import { RichExamFragment } from '@/components/exam/RichExamFragment';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ExceptionalMediaReasonField } from '@/components/media/ExceptionalMediaReasonField';
import { exceptionalReasonValid } from '@/components/media/exceptionalReason';
import { ImageDropInput, type PickedImage } from '@/components/media/ImageDropInput';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { Label, Select } from '@/components/ui/input';
import {
  ExamMediaError,
  MEDIA_STANDARD_MAX_BYTES,
  prepareExamMediaVariants,
  uploadQuestionMediaVariants,
  type PreparedExamMediaVariants,
} from '@/lib/examMedia';
import { buildSafeAuthorizedMediaImgTag } from '@/lib/questionSanitizer';
import {
  getKnownStaffRevisions,
  rememberCommittedStaffRevision,
  subscribeKnownStaffRevisions,
} from '@/lib/sl5/revisionNoticeDelivery';
import {
  LCR_OPTION_LETTERS,
  commitLcrRevision,
  describeLcrScoringError,
  fetchLcrQuestionState,
  previewLcrRevision,
  type LcrOptionLetter,
  type LcrOptionSemantic,
  type LcrOptionSemantics,
  type LcrPreview,
  type LcrQuestionState,
  type LcrReviseRequest,
  type LcrRevisionResult,
  type LcrScoringErrorInfo,
} from '@/lib/sl5/lcrScoringApi';
import {
  REASSESSMENT_STATUS_LABEL,
  analyzeDraft,
  appendDraftImage,
  changeKindLabel,
  draftFromContent,
  draftOptionFilled,
  listDraftImages,
  optionChangeLabel,
  optionLabel,
  pickSemantics,
  questionTypeOf,
  removeDraftImage,
  validateDraftKey,
  visiblePartLabel,
  type LcrDataSource,
  type LcrDraft,
  type StaffScoringRole,
} from './lcrModel';
import { ConfirmHost, LcrErrorNotice, ReasonField, ScopePicker, StatTile, TEXTAREA_CLASS, type ConfirmSpec } from './LcrShared';
import { RevisionDeliveryMonitor } from './RevisionDeliveryMonitor';
import { useServerRevisionHistory } from '@/lib/sl6/revisionHistoryApi';
import {
  createDefaultLcrDataSource,
  useLatestToken,
  usePackageQuestions,
  useScopedSelection,
  useSingleFlight,
} from './useLcrScope';

export interface LiveCorrectionPanelProps {
  accessToken: string;
  role: StaffScoringRole;
  assignedMapel: readonly string[];
  userId?: string;
  /** Injected catalog loader (tests); defaults to the staff Bank Soal listing. */
  dataSource?: LcrDataSource;
}

interface FrozenPreview {
  /** Exactly what was previewed (incl. reason): the commit sends this body, never a re-read of the editor. */
  request: LcrReviseRequest;
  response: LcrPreview;
}

const SEMANTIC_CHOICES: ReadonlyArray<{ value: LcrOptionSemantic; label: string }> = [
  { value: 'TEXT_CORRECTED_SAME_MEANING', label: 'Hanya perbaikan penulisan (makna tetap)' },
  { value: 'MEANING_CHANGED', label: 'Makna berubah (jawaban yang memilih opsi ini ditandai untuk ditinjau)' },
];

/**
 * "Koreksi Langsung" (LCR): staff correction of question text, options, answer key, tables/formulas and images —
 * including while an exam is running — through a read-only impact preview and an explicit ACX confirmation bound to
 * the previewed content version (`expected_content_sha256`). Staff-only: never rendered for students.
 */
export const LiveCorrectionPanel: React.FC<LiveCorrectionPanelProps> = ({
  accessToken,
  role,
  assignedMapel,
  userId,
  dataSource,
}) => {
  const getToken = useLatestToken(accessToken);
  const source = useMemo(
    () => dataSource ?? createDefaultLcrDataSource(getToken, role),
    [dataSource, getToken, role]
  );
  const scope = useScopedSelection({ role, assignedMapel, dataSource: source });
  const questionList = usePackageQuestions(source, scope.paketId);
  const [idSoal, setIdSoal] = useState('');
  const effectiveIdSoal = questionList.questions.some((q) => q.id_soal === idSoal) ? idSoal : '';

  const [state, setState] = useState<LcrQuestionState | null>(null);
  const [stateLoading, setStateLoading] = useState(false);
  const [draft, setDraft] = useState<LcrDraft | null>(null);
  const [semantics, setSemantics] = useState<LcrOptionSemantics>({});
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<FrozenPreview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'commit' | 'upload' | null>(null);
  const [error, setError] = useState<LcrScoringErrorInfo | null>(null);
  const [conflict, setConflict] = useState<LcrScoringErrorInfo | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  const [discardedDraft, setDiscardedDraft] = useState<LcrDraft | null>(null);
  const [result, setResult] = useState<LcrRevisionResult | null>(null);
  // Revisions known to this browser tab (committed here, or seen through staff realtime events); survives a reload.
  const knownRevisionRefs = useSyncExternalStore(subscribeKnownStaffRevisions, getKnownStaffRevisions, getKnownStaffRevisions);
  // SL6 F19: persistent server history (bounded pages) merged with revisions known to this tab.
  const serverHistory = useServerRevisionHistory(accessToken, scope.paketId, knownRevisionRefs.length);
  const revisions = useMemo(() => {
    const label = (idSoal: string | null, paketId: string | null, no: number | null) =>
      `${idSoal ? `Soal ${idSoal}` : 'Revisi'}${paketId ? ` · ${paketId}` : ''}${no ? ` (revisi ke-${no})` : ''}`;
    const out = serverHistory.items.map((r) => ({ revisionId: r.revision_id, label: label(r.id_soal, r.paket_id, r.revision_no) }));
    for (const r of knownRevisionRefs) {
      if (!out.some((x) => x.revisionId === r.revisionId)) out.push({ revisionId: r.revisionId, label: label(r.idSoal, r.paketId, r.revisionNo) });
    }
    return out;
  }, [knownRevisionRefs, serverHistory.items]);
  const [monitoredRevision, setMonitoredRevision] = useState('');
  const activeRevision = monitoredRevision || revisions[0]?.revisionId || '';
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const singleFlight = useSingleFlight();
  const loadSeq = useRef(0);

  const questionSelectId = useId();
  const stemId = useId();

  const loadState = useCallback(
    async (paket: string, soal: string) => {
      const seq = ++loadSeq.current;
      setStateLoading(true);
      setError(null);
      try {
        const next = await fetchLcrQuestionState(getToken(), paket, soal);
        if (seq !== loadSeq.current) return;
        setState(next);
        setDraft(draftFromContent(next.content));
        setSemantics({});
        setPreview(null);
        setConflict(null);
        setValidation(null);
      } catch (err) {
        if (seq !== loadSeq.current) return;
        setState(null);
        setDraft(null);
        setError(describeLcrScoringError(err, 'Data soal gagal dimuat.'));
      } finally {
        if (seq === loadSeq.current) setStateLoading(false);
      }
    },
    [getToken]
  );

  useEffect(() => {
    if (scope.paketId && effectiveIdSoal) {
      void loadState(scope.paketId, effectiveIdSoal);
    } else {
      loadSeq.current += 1;
      setState(null);
      setDraft(null);
      setPreview(null);
      setConflict(null);
      setError(null);
      setValidation(null);
      setStateLoading(false);
    }
  }, [scope.paketId, effectiveIdSoal, loadState]);

  const jenis = state ? questionTypeOf(state.content) : 'PG';
  const analysis = useMemo(() => (state && draft ? analyzeDraft(state.content, draft) : null), [state, draft]);
  const images = useMemo(() => (draft ? listDraftImages(draft.pertanyaan_html) : []), [draft]);
  const mediaScope = useMemo(() => ({ userId: userId || 'staf-pratinjau', attemptId: null }), [userId]);
  const locked = busy !== null || stateLoading;

  const updateDraft = (updater: (prev: LcrDraft) => LcrDraft) => {
    setDraft((prev) => (prev ? updater(prev) : prev));
    setPreview(null);
    setValidation(null);
    setResult(null);
  };

  const resetDraft = () => {
    if (!state) return;
    setDraft(draftFromContent(state.content));
    setSemantics({});
    setPreview(null);
    setValidation(null);
  };

  const runPreview = () =>
    singleFlight(async () => {
      if (!state || !draft || !analysis) return;
      setValidation(null);
      setError(null);
      setResult(null);
      if (!analysis.hasChanges) {
        setValidation('Belum ada perubahan dibandingkan isi soal di server.');
        return;
      }
      if (!draft.pertanyaan_html.trim()) {
        setValidation('Teks soal tidak boleh kosong.');
        return;
      }
      const picked = pickSemantics(analysis, semantics);
      if (picked.missing.length > 0) {
        setValidation(
          `Tentukan apakah perubahan ${picked.missing.map((l) => optionLabel(jenis, l)).join(', ')} hanya perbaikan penulisan atau mengubah makna.`
        );
        return;
      }
      const keyError = validateDraftKey(jenis, draft);
      if (keyError) {
        setValidation(keyError);
        return;
      }
      if (reason.trim().length < 3) {
        setValidation('Isi Alasan Koreksi (minimal 3 karakter) sebelum membuat pratinjau.');
        return;
      }
      const request: LcrReviseRequest = {
        paket_id: state.paket_id,
        id_soal: state.id_soal,
        expected_content_sha256: state.content_sha256,
        changes: analysis.changes,
        ...(Object.keys(picked.semantics).length > 0 ? { option_semantics: picked.semantics } : {}),
        reason: reason.trim(),
      };
      setBusy('preview');
      try {
        const response = await previewLcrRevision(accessToken, request);
        setPreview({ request, response });
      } catch (err) {
        const info = describeLcrScoringError(err, 'Pratinjau koreksi gagal dibuat.');
        if (info.kind === 'STALE') setConflict(info);
        else setError(info);
      } finally {
        setBusy(null);
      }
    });

  const runCommit = (request: LcrReviseRequest) =>
    singleFlight(async () => {
      setBusy('commit');
      setError(null);
      try {
        const res = await commitLcrRevision(accessToken, request);
        setResult(res);
        setPreview(null);
        setReason('');
        const revisionId = res.revision_id;
        if (revisionId) {
          rememberCommittedStaffRevision({
            revisionId,
            paketId: request.paket_id,
            idSoal: request.id_soal,
            revisionNo: res.revision_no ?? null,
          });
          setMonitoredRevision(revisionId);
        }
        await loadState(request.paket_id, request.id_soal);
      } catch (err) {
        const info = describeLcrScoringError(err, 'Koreksi soal gagal diterapkan.');
        if (info.kind === 'STALE') {
          // Never retried with a new hash: the user must reload and review a fresh preview.
          setPreview(null);
          setConflict(info);
        } else {
          setError(info);
        }
      } finally {
        setBusy(null);
      }
    });

  const openCommitConfirm = () => {
    if (!preview || preview.response.change_kind === 'NO_CHANGE') return;
    const { request, response } = preview;
    setConfirm({
      title: 'Terapkan Koreksi Soal',
      summary: `Soal ${request.id_soal} pada paket ${request.paket_id} (${response.subject_mapel ?? '—'}) akan dikoreksi persis seperti pratinjau.`,
      consequences: [
        `${changeKindLabel(response.change_kind)}.`,
        response.exam_active
          ? `${response.estimated_in_progress_attempts} peserta yang sedang mengerjakan menerima pemberitahuan netral "Pembaruan soal"; jawaban, waktu, dan sesi mereka tidak diubah.`
          : 'Saat ini tidak ada peserta yang sedang mengerjakan paket ini.',
        'Jawaban siswa tetap tersimpan apa adanya; nilai peserta yang sudah selesai TIDAK berubah otomatis.',
        'Koreksi dicatat di riwayat revisi dan log audit atas nama Anda beserta alasannya. Server dapat meminta kata sandi Anda.',
      ],
      confirmLabel: 'Ya, Terapkan Koreksi',
      riskTone: 'primary',
      acxAction: { action: 'Terapkan koreksi soal', target: `Paket ${request.paket_id} — Soal ${request.id_soal}` },
      run: () => runCommit(request),
    });
  };

  const reloadAfterConflict = async () => {
    if (!state) return;
    if (analysis?.hasChanges) setDiscardedDraft(draft);
    await loadState(state.paket_id, state.id_soal);
  };

  // SL6 easy image management (ADMIN/GURU): pick / drag-drop / paste -> optimise locally -> (reason when > 300 KiB) ->
  // confirm -> upload. The previous valid images and the unsaved question text stay untouched on every failure.
  const [pendingImage, setPendingImage] = useState<{ picked: PickedImage; prepared: PreparedExamMediaVariants } | null>(null);
  const [exceptionalReason, setExceptionalReason] = useState('');
  const [stagedPreview, setStagedPreview] = useState<string | null>(null);
  const stagedUrlRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (stagedUrlRef.current && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(stagedUrlRef.current);
    },
    []
  );

  const stageImage = async (picked: PickedImage) => {
    if (!state) return;
    // Pre-flight only: nothing is uploaded. Unreadable or too-large images are rejected here with a clear message.
    const prepared = await prepareExamMediaVariants(picked.bytes, picked.mimeType);
    setExceptionalReason('');
    setPendingImage({ picked, prepared });
  };

  const runUpload = (picked: PickedImage, prepared: PreparedExamMediaVariants, reason: string) =>
    singleFlight(async () => {
      if (!state) return;
      setBusy('upload');
      setError(null);
      try {
        const descriptor = await uploadQuestionMediaVariants({
          accessToken,
          paketId: state.paket_id,
          idSoal: state.id_soal,
          slug: 'lcr',
          rawBytes: picked.bytes,
          declaredMime: picked.mimeType,
          prepared,
          ...(prepared.budget === 'EXCEPTIONAL' ? { exceptionalReason: reason.trim() } : {}),
        });
        const tag = buildSafeAuthorizedMediaImgTag({
          primaryKey: descriptor.primaryKey,
          thumbKey: descriptor.thumbKey,
          mobileKey: descriptor.mobileKey,
          fullKey: descriptor.fullKey,
          width: descriptor.width,
          height: descriptor.height,
          alt: 'Gambar soal',
        });
        updateDraft((prev) => appendDraftImage(prev, tag, descriptor.allKeys));
        if (typeof URL.createObjectURL === 'function') {
          if (stagedUrlRef.current && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(stagedUrlRef.current);
          const url = URL.createObjectURL(new Blob([picked.bytes as unknown as BlobPart], { type: picked.mimeType }));
          stagedUrlRef.current = url;
          setStagedPreview(url);
        }
      } catch (err) {
        if (err instanceof ExamMediaError) {
          setError({
            kind: 'INVALID',
            code: err.code,
            message: err.message,
            hint: 'Gambar sebelumnya dan isi soal yang belum disimpan tidak berubah. Gunakan gambar yang lebih ringan, atau ganti dengan teks, tabel, atau rumus.',
          });
        } else {
          setError(describeLcrScoringError(err, 'Gambar gagal diunggah.'));
        }
      } finally {
        setBusy(null);
      }
    });

  const pendingExceptional = pendingImage?.prepared.budget === 'EXCEPTIONAL';
  const pendingFullBytes = pendingImage?.prepared.variants.full.bytes.byteLength ?? 0;

  const setKeyLetter = (letter: LcrOptionLetter, checked: boolean) => {
    updateDraft((prev) => {
      if (jenis === 'PG') return { ...prev, kunci: checked ? letter : '' };
      const set = new Set(prev.kunci ? prev.kunci.split(',').filter((t) => /^[A-E]$/.test(t)) : []);
      if (checked) set.add(letter);
      else set.delete(letter);
      return { ...prev, kunci: Array.from(set).sort().join(',') };
    });
  };

  const bsLetters = draft ? LCR_OPTION_LETTERS.filter((l) => draftOptionFilled(draft, l)) : [];
  const setBsValue = (index: number, value: string) => {
    updateDraft((prev) => {
      const tokens = prev.kunci ? prev.kunci.split(',') : [];
      const next = bsLetters.map((_, i) => (i === index ? value : tokens[i] && tokens[i] !== '?' ? tokens[i]! : '?'));
      return { ...prev, kunci: next.join(',') };
    });
  };

  const selectedQuestion = questionList.questions.find((q) => q.id_soal === effectiveIdSoal) ?? null;

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--fg-primary)]">
            <PencilLine className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            Koreksi Langsung Soal
          </h2>
          <p className="text-xs text-[var(--fg-secondary)]">
            Perbaiki teks soal, opsi, kunci jawaban, tabel/rumus, atau gambar — juga saat ujian sedang berjalan. Setiap
            koreksi melalui Pratinjau lalu Konfirmasi. Jawaban siswa, waktu ujian, dan nilai tidak diubah otomatis.
          </p>
        </div>
        <ScopePicker role={role} assignedMapel={assignedMapel} scope={scope} disabled={locked} />

        {scope.paketId && (
          <div className="space-y-1">
            <Label htmlFor={questionSelectId}>Soal</Label>
            <Select
              id={questionSelectId}
              value={effectiveIdSoal}
              disabled={locked || questionList.loading || questionList.questions.length === 0}
              onChange={(e) => {
                setIdSoal(e.target.value);
                setResult(null);
                setDiscardedDraft(null);
              }}
            >
              <option value="">{questionList.loading ? 'Memuat daftar soal…' : '— Pilih soal —'}</option>
              {questionList.questions.map((q) => (
                <option key={q.id_soal} value={q.id_soal}>
                  No. {q.urutan} · {q.id_soal} · {q.jenis_soal}
                  {q.status !== 'AKTIF' ? ' · nonaktif' : ''} — {q.snippet}
                </option>
              ))}
            </Select>
            {questionList.error && (
              <p role="alert" className="text-sm text-[var(--status-danger)]">
                {questionList.error}
              </p>
            )}
          </div>
        )}
      </Card>

      {stateLoading && (
        <p role="status" className="text-sm text-[var(--fg-secondary)]">
          Memuat data soal terbaru dari server…
        </p>
      )}
      {error && <LcrErrorNotice error={error} />}

      {conflict && (
        <LcrErrorNotice
          error={conflict}
          actionLabel="Muat Ulang Soal Terbaru"
          actionDisabled={locked}
          onAction={() => void reloadAfterConflict()}
        />
      )}

      {discardedDraft && (
        <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-sm">
          <summary className="cursor-pointer font-semibold text-[var(--fg-primary)]">
            Draf Anda sebelumnya (belum tersimpan) — salin bagian yang masih diperlukan
          </summary>
          <dl className="mt-2 space-y-1 text-xs">
            <div>
              <dt className="font-semibold">Teks soal</dt>
              <dd className="whitespace-pre-wrap break-words font-mono">{discardedDraft.pertanyaan_html}</dd>
            </div>
            {LCR_OPTION_LETTERS.map((l) => (
              <div key={l}>
                <dt className="font-semibold">{optionLabel(jenis, l)}</dt>
                <dd className="whitespace-pre-wrap break-words font-mono">{discardedDraft.options[l] || '—'}</dd>
              </div>
            ))}
            <div>
              <dt className="font-semibold">Kunci</dt>
              <dd className="font-mono">{discardedDraft.kunci || '—'}</dd>
            </div>
          </dl>
          <Button type="button" size="xs" variant="ghost" className="mt-2" onClick={() => setDiscardedDraft(null)}>
            Tutup draf lama
          </Button>
        </details>
      )}

      {result && (
        <Card role="status" className="space-y-2 border-[var(--status-success-border)] p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-[var(--fg-primary)]">
            <CheckCircle2 className="h-4 w-4 text-[var(--status-success)]" aria-hidden="true" />
            {result.no_change
              ? 'Tidak ada perubahan yang disimpan karena isinya sama dengan versi di server.'
              : `Koreksi tersimpan${result.revision_no ? ` sebagai revisi ke-${result.revision_no}` : ''}.`}
          </p>
          {result.idempotentReplay && (
            <p className="text-xs text-[var(--fg-secondary)]">
              Permintaan yang sama sudah pernah diproses server; tidak ada perubahan ganda.
            </p>
          )}
          {!result.no_change && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-[var(--fg-secondary)]">
              {result.change_kind && <li>{changeKindLabel(result.change_kind)}</li>}
              {typeof result.student_notices_created === 'number' && (
                <li>Pemberitahuan netral ke peserta yang sedang mengerjakan: {result.student_notices_created}</li>
              )}
              {typeof result.answers_flagged_for_review === 'number' && (
                <li>Jawaban yang ditandai untuk ditinjau (jawaban asli tetap tersimpan): {result.answers_flagged_for_review}</li>
              )}
              {result.reassessment_status && <li>{REASSESSMENT_STATUS_LABEL[result.reassessment_status]}</li>}
            </ul>
          )}
        </Card>
      )}

      {revisions.length > 0 && (
        <Card className="space-y-2 p-4">
          {revisions.length > 1 && (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Pilih revisi yang dipantau">
              {revisions.map((r) => (
                <Button
                  key={r.revisionId}
                  type="button"
                  size="xs"
                  variant={r.revisionId === activeRevision ? 'secondary' : 'ghost'}
                  aria-pressed={r.revisionId === activeRevision}
                  onClick={() => setMonitoredRevision(r.revisionId)}
                >
                  {r.label}
                </Button>
              ))}
            </div>
          )}
          {serverHistory.hasMore && (
            <Button type="button" size="xs" variant="outline" onClick={() => void serverHistory.loadMore()} loading={serverHistory.loading}>
              Muat revisi sebelumnya
            </Button>
          )}
          {activeRevision && (
            <RevisionDeliveryMonitor
              key={activeRevision}
              accessToken={accessToken}
              revisionId={activeRevision}
              label={revisions.find((r) => r.revisionId === activeRevision)?.label}
            />
          )}
        </Card>
      )}

      {state && draft && analysis && (
        <Card className="space-y-4 p-4">
          <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            <StatTile label="Mata pelajaran" value={state.subject_mapel ?? '—'} />
            <StatTile label="Soal" value={`${state.id_soal}${selectedQuestion ? ` (No. ${selectedQuestion.urutan})` : ''}`} />
            <StatTile label="Jenis · Revisi" value={`${jenis} · ke-${state.revision_no}`} />
            <StatTile
              label="Status ujian"
              tone={state.exam_active ? 'warning' : 'neutral'}
              value={state.exam_active ? `Berlangsung: ${state.in_progress_attempts} peserta` : 'Tidak ada yang mengerjakan'}
            />
          </dl>
          <p className="text-xs text-[var(--fg-secondary)]">
            Peserta yang sudah selesai: {state.finalized_attempts}. Huruf opsi (A–E) tidak pernah diacak ulang, sehingga
            jawaban yang sudah tersimpan tetap menunjuk opsi yang sama.
          </p>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor={stemId}>Teks Soal (HTML terbatas)</Label>
                <textarea
                  id={stemId}
                  rows={6}
                  value={draft.pertanyaan_html}
                  disabled={locked}
                  onChange={(e) => {
                    const value = e.target.value;
                    updateDraft((prev) => ({ ...prev, pertanyaan_html: value }));
                  }}
                  className={`${TEXTAREA_CLASS} font-mono text-xs`}
                />
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Tabel (&lt;table&gt;), rumus MathML atau TeX (\( … \)) didukung. Skrip, iframe, dan atribut on* disaring
                  otomatis dan ditolak server.
                </p>
              </div>

              <fieldset className="space-y-2">
                <legend className="text-xs font-semibold text-[var(--fg-primary)]">Gambar pada teks soal</legend>
                {images.length === 0 && <p className="text-xs text-[var(--fg-secondary)]">Tidak ada gambar.</p>}
                <ul className="space-y-1">
                  {images.map((img, idx) => (
                    <li key={img.primaryKey} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate">
                        Gambar {idx + 1} — {img.alt}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={locked}
                        aria-label={`Lepas gambar ${idx + 1} dari soal`}
                        onClick={() => updateDraft((prev) => removeDraftImage(prev, img.primaryKey))}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Lepas</span>
                      </Button>
                    </li>
                  ))}
                </ul>
                <ImageDropInput
                  label="Tambah gambar ke teks soal"
                  pickLabel="Tambah gambar"
                  onImage={stageImage}
                  previewUrl={stagedPreview}
                  previewAlt="Gambar terakhir yang ditambahkan"
                  disabled={locked}
                  progressText={busy === 'upload' ? 'Mengunggah gambar…' : null}
                />
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Pilih berkas, seret ke kotak, atau tempel (Ctrl+V). Gambar dikecilkan otomatis; bila perlu lebih dari 300 KiB, Anda
                  diminta alasan. Mengganti gambar = lepas gambar lama lalu tambah gambar baru; gambar lama tidak hilang sebelum Anda
                  melepasnya.
                </p>
              </fieldset>

              {LCR_OPTION_LETTERS.map((letter) => {
                const field = `${stemId}-opt-${letter}`;
                const needsSemantics = analysis.lettersNeedingSemantics.includes(letter);
                const removed = analysis.removedLetters.includes(letter);
                const added = analysis.addedLetters.includes(letter);
                return (
                  <div key={letter} className="space-y-1">
                    <Label htmlFor={field}>{optionLabel(jenis, letter)}</Label>
                    <textarea
                      id={field}
                      rows={2}
                      value={draft.options[letter]}
                      disabled={locked}
                      onChange={(e) => {
                        const value = e.target.value;
                        updateDraft((prev) => ({ ...prev, options: { ...prev.options, [letter]: value } }));
                      }}
                      className={TEXTAREA_CLASS}
                    />
                    {removed && (
                      <p className="text-xs text-[var(--status-warning)]">
                        {optionLabel(jenis, letter)} dikosongkan: jawaban siswa yang memilihnya ditandai untuk ditinjau
                        (jawaban asli tetap tersimpan).
                      </p>
                    )}
                    {added && <p className="text-xs text-[var(--fg-secondary)]">{optionLabel(jenis, letter)} baru ditambahkan.</p>}
                    {needsSemantics && (
                      <fieldset className="space-y-1 rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-2">
                        <legend className="px-1 text-xs font-semibold text-[var(--fg-primary)]">
                          {optionLabel(jenis, letter)} diubah — apa maknanya?
                        </legend>
                        {SEMANTIC_CHOICES.map((choice) => (
                          <label key={choice.value} className="flex items-start gap-2 text-xs text-[var(--fg-primary)]">
                            <input
                              type="radio"
                              name={`${field}-semantic`}
                              value={choice.value}
                              checked={semantics[letter] === choice.value}
                              disabled={locked}
                              onChange={() => {
                                setSemantics((prev) => ({ ...prev, [letter]: choice.value }));
                                setPreview(null);
                              }}
                              className="mt-0.5 accent-[var(--brand-primary)]"
                            />
                            <span>{choice.label}</span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                  </div>
                );
              })}

              <fieldset className="space-y-1.5">
                <legend className="text-xs font-semibold text-[var(--fg-primary)]">
                  Kunci Jawaban {analysis.keyChanged && <Badge variant="warning">diubah</Badge>}
                </legend>
                {jenis === 'BS' ? (
                  <div className="space-y-1">
                    {bsLetters.length === 0 && <p className="text-xs text-[var(--fg-secondary)]">Isi pernyataan terlebih dahulu.</p>}
                    {bsLetters.map((letter, index) => {
                      const tokens = draft.kunci ? draft.kunci.split(',') : [];
                      const value = tokens[index] === 'B' || tokens[index] === 'S' ? tokens[index]! : '';
                      const id = `${stemId}-bs-${letter}`;
                      return (
                        <div key={letter} className="flex items-center gap-2">
                          <Label htmlFor={id} className="w-28 shrink-0">
                            Pernyataan {letter}
                          </Label>
                          <Select id={id} value={value} disabled={locked} onChange={(e) => setBsValue(index, e.target.value)} className="w-auto">
                            <option value="">— pilih —</option>
                            <option value="B">Benar (B)</option>
                            <option value="S">Salah (S)</option>
                          </Select>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-3">
                    {LCR_OPTION_LETTERS.map((letter) => {
                      const filled = draftOptionFilled(draft, letter);
                      const selected = draft.kunci.split(',').includes(letter);
                      return (
                        <label key={letter} className="flex items-center gap-1.5 text-sm text-[var(--fg-primary)]">
                          <input
                            type={jenis === 'PG' ? 'radio' : 'checkbox'}
                            name={`${stemId}-key`}
                            checked={selected}
                            disabled={locked || !filled}
                            onChange={(e) => setKeyLetter(letter, e.target.checked)}
                            className="accent-[var(--brand-primary)]"
                          />
                          <span>Kunci {letter}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </fieldset>

              <ReasonField
                label="Alasan Koreksi"
                value={reason}
                disabled={locked}
                placeholder="Contoh: salah ketik pada opsi B"
                onChange={(next) => {
                  setReason(next);
                  setPreview(null);
                }}
              />

              {analysis.quarantined.length > 0 && (
                <div role="status" className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-2 text-xs">
                  Bagian berikut tidak didukung dan tidak akan dikirim: {analysis.quarantined.join('; ')}.
                </div>
              )}
              {validation && (
                <p role="alert" className="text-sm text-[var(--status-danger)]">
                  {validation}
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={() => void runPreview()} loading={busy === 'preview'} disabled={locked}>
                  <Eye className="h-4 w-4" aria-hidden="true" />
                  <span>Pratinjau Dampak</span>
                </Button>
                <Button type="button" variant="outline" onClick={resetDraft} disabled={locked || !analysis.hasChanges}>
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  <span>Kembalikan Isi Server</span>
                </Button>
              </div>
            </div>

            <section aria-label="Tampilan soal setelah koreksi" className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--fg-secondary)]">
                Tampilan setelah koreksi (pratinjau lokal)
              </h3>
              <RichExamFragment htmlOrText={draft.pertanyaan_html} accessToken={accessToken} scope={mediaScope} />
              <ol className="space-y-1.5">
                {LCR_OPTION_LETTERS.filter((l) => draftOptionFilled(draft, l)).map((letter) => (
                  <li key={letter} className="flex items-start gap-2 rounded-md border border-[var(--border-subtle)] p-2 text-sm">
                    <span className="font-semibold">{letter}.</span>
                    <RichExamFragment
                      htmlOrText={draft.options[letter]}
                      accessToken={accessToken}
                      scope={mediaScope}
                      compact
                      className="min-w-0 flex-1"
                    />
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </Card>
      )}

      {preview && (
        <Card aria-label="Pratinjau dampak koreksi" role="region" className="space-y-3 border-[var(--brand-tint-border)] p-4">
          <h3 className="text-sm font-semibold text-[var(--fg-primary)]">Pratinjau Dampak Koreksi</h3>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <StatTile label="Mata pelajaran" value={preview.response.subject_mapel ?? '—'} />
            <StatTile label="Paket" value={preview.response.paket_id} />
            <StatTile label="Soal" value={preview.response.id_soal} />
            <StatTile
              label="Status ujian"
              tone={preview.response.exam_active ? 'warning' : 'neutral'}
              value={preview.response.exam_active ? 'Sedang berlangsung' : 'Tidak aktif'}
            />
            <StatTile label="Sedang mengerjakan" value={preview.response.estimated_in_progress_attempts} />
            <StatTile label="Ruang terdampak" value={preview.response.estimated_rooms} />
            <StatTile label="Sudah selesai" value={preview.response.estimated_finalized_attempts} />
            <StatTile label="Pemberitahuan siswa" value={preview.response.estimated_student_notices} />
          </dl>
          <div className="space-y-1 text-sm">
            <p>
              <strong>Jenis koreksi:</strong> {changeKindLabel(preview.response.change_kind)}
              {preview.response.visible_parts_changed.length > 0 &&
                ` — ${preview.response.visible_parts_changed.map(visiblePartLabel).join(', ')}`}
            </p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-[var(--fg-secondary)]">
              {LCR_OPTION_LETTERS.map((letter) => {
                const change = preview.response.option_changes[letter];
                if (!change || change === 'UNCHANGED') return null;
                const warn = change === 'MEANING_CHANGED' || change === 'REMOVED';
                return (
                  <li key={letter} className={warn ? 'text-[var(--status-warning)]' : undefined}>
                    {optionLabel(jenis, letter)}: {optionChangeLabel(change)}
                    {warn ? ' — jawaban yang memilih opsi ini ditandai untuk ditinjau.' : ''}
                  </li>
                );
              })}
              {preview.response.answer_key_changed && (
                <li className="text-[var(--status-warning)]">
                  Kunci jawaban berubah: {preview.response.estimated_finalized_answers_affected_by_key_change} jawaban
                  peserta yang sudah selesai terkait. Nilai mereka tidak berubah otomatis (gunakan Penilaian Ulang).
                </li>
              )}
              <li>
                Jawaban yang akan ditandai untuk ditinjau — sedang mengerjakan:{' '}
                {preview.response.estimated_in_progress_answers_to_review}, sudah selesai:{' '}
                {preview.response.estimated_finalized_answers_to_review}.
              </li>
              <li>Jawaban siswa tetap tersimpan; waktu dan sesi ujian tidak diubah.</li>
            </ul>
            {preview.response.estimated_student_notices > 0 && (
              <p className="text-xs text-[var(--fg-secondary)]">
                Pesan yang dilihat siswa: <em>"{preview.response.student_notice_title ?? 'Pembaruan soal'}"</em> —{' '}
                {preview.response.student_notice_template ??
                  'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.'}{' '}
                (jenis perubahan tidak pernah ditampilkan ke siswa).
              </p>
            )}
            <p className="text-xs">
              <strong>Alasan:</strong> {preview.request.reason}
            </p>
          </div>
          {preview.response.change_kind === 'NO_CHANGE' && (
            <p role="status" className="text-sm text-[var(--fg-secondary)]">
              Tidak ada perubahan yang perlu diterapkan.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={openCommitConfirm}
              loading={busy === 'commit'}
              disabled={locked || preview.response.change_kind === 'NO_CHANGE'}
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>Terapkan Koreksi</span>
            </Button>
            <Button type="button" variant="outline" onClick={() => setPreview(null)} disabled={locked}>
              Ubah Lagi
            </Button>
          </div>
        </Card>
      )}

      <ConfirmHost spec={confirm} onClose={() => setConfirm(null)} />
      {pendingImage && state && (
        <ConsequenceConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setPendingImage(null);
          }}
          title="Unggah Gambar untuk Koreksi"
          summary={`Gambar "${pendingImage.picked.fileName}" akan diunggah sebagai gambar privat paket ${state.paket_id}, soal ${state.id_soal}.`}
          consequences={[
            'Metadata gambar dibersihkan dan ukurannya dioptimalkan otomatis sebelum diunggah.',
            'Gambar belum terlihat oleh siswa sampai koreksi soal diterapkan melalui pratinjau dan konfirmasi.',
            'Bila koreksi tidak jadi diterapkan, gambar tetap tersimpan privat sebagai arsip (tidak dihapus otomatis).',
          ]}
          confirmLabel="Ya, Unggah Gambar"
          riskTone="primary"
          acxAction={{ action: 'Unggah gambar koreksi soal', target: `Paket ${state.paket_id} — Soal ${state.id_soal}` }}
          confirmDisabled={pendingExceptional && !exceptionalReasonValid(exceptionalReason)}
          extraContent={
            pendingExceptional ? (
              <ExceptionalMediaReasonField fullBytes={pendingFullBytes} value={exceptionalReason} onChange={setExceptionalReason} />
            ) : (
              <p className="text-xs text-[var(--fg-secondary)]">
                Ukuran setelah dioptimalkan: {Math.max(1, Math.ceil(pendingFullBytes / 1024))} KiB (batas biasa{' '}
                {Math.floor(MEDIA_STANDARD_MAX_BYTES / 1024)} KiB).
              </p>
            )
          }
          onConfirm={() => runUpload(pendingImage.picked, pendingImage.prepared, exceptionalReason)}
        />
      )}
    </div>
  );
};
