import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useOptionalAuth } from '@/features/auth/AuthContext';
import {
  deleteQuestionDraft,
  loadQuestionDraft,
  questionDraftKey,
  samePayload,
  saveQuestionDraft,
  type QuestionDraftPayload,
  type StoredQuestionDraft,
} from '@/lib/sl6/questionDraftStore';
import {
  Bold,
  Code2,
  Eye,
  ImagePlus,
  Italic,
  Languages,
  List,
  ListOrdered,
  Sigma,
  Table as TableIcon,
  Trash2,
  Underline,
} from 'lucide-react';
import { OptionCard } from '@/components/exam/OptionCard';
import { RichExamFragment } from '@/components/exam/RichExamFragment';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { StatementMatrix } from '@/components/exam/StatementMatrix';
import { ImageDropInput, type PickedImage } from '@/components/media/ImageDropInput';
import { EquationBuilderDialog, HtmlTableBuilderDialog } from '@/components/admin/TableAndEquationBuilderDialogs';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import type { AdminQuestionRecord, AdminQuestionUpsertInput } from '@/lib/adminApi';
import {
  blobToUint8Array,
  computeSha256Hex,
  stripImageBinaryMetadata,
  validateBinaryImage,
} from '@/lib/examMedia';
import {
  detectAndNormalizeSingleKeyPgk,
  normalizeAnswerKeyClient,
  sanitizeQuestionHtml,
  type DetectedUnsupportedMedia,
  validateQuestionDraft,
} from '@/lib/questionSanitizer';
import type { SmartImportMediaAsset } from '@/lib/smartImport/types';
import type { ExamScript, LiveExamQuestion, QuestionType } from '@/types/domain';

export interface AdminQuestionEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paketId: string;
  mode: 'create' | 'edit';
  initialQuestion?: AdminQuestionRecord | null;
  defaultNextUrutan: number;
  isLockedByActiveExam: boolean;
  accessToken?: string;
  userId?: string;
  onSubmit: (input: AdminQuestionUpsertInput) => Promise<void>;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E'] as const;

export const AdminQuestionEditorDialog: React.FC<AdminQuestionEditorDialogProps> = ({
  open,
  onOpenChange,
  paketId,
  mode,
  initialQuestion,
  defaultNextUrutan,
  isLockedByActiveExam,
  accessToken,
  userId,
  onSubmit,
}) => {
  const [idSoal, setIdSoal] = useState('');
  const [urutan, setUrutan] = useState('1');
  const [jenisSoal, setJenisSoal] = useState<QuestionType>('PG');
  const [pertanyaanHtml, setPertanyaanHtml] = useState('<p></p>');
  const [opsiA, setOpsiA] = useState('');
  const [opsiB, setOpsiB] = useState('');
  const [opsiC, setOpsiC] = useState('');
  const [opsiD, setOpsiD] = useState('');
  const [opsiE, setOpsiE] = useState('');
  const [kunciPg, setKunciPg] = useState<'A' | 'B' | 'C' | 'D' | 'E'>('A');
  const [kunciPgk, setKunciPgk] = useState<string[]>(['A']);
  const [kunciBs, setKunciBs] = useState<Array<'B' | 'S'>>(['B', 'S', 'B', 'B', 'B']);
  const [poin, setPoin] = useState('1');
  const [status, setStatus] = useState<'AKTIF' | 'NONAKTIF'>('AKTIF');
  const [pembahasan, setPembahasan] = useState('');
  const [tableBuilderOpen, setTableBuilderOpen] = useState(false);
  const [equationBuilderOpen, setEquationBuilderOpen] = useState(false);
  // SL6 F13: device-only drafts bound to the signed-in account.
  const draftSession = useOptionalAuth()?.session ?? null;
  const draftKey = questionDraftKey(userId || draftSession?.userId, paketId, mode, initialQuestion?.id ?? null);
  const [pendingDraft, setPendingDraft] = useState<StoredQuestionDraft | null>(null);
  // Starts paused: autosave begins only after the stored-draft lookup resolved (form already populated).
  const [draftDecisionPending, setDraftDecisionPending] = useState(true);
  const [confirmDiscardDraft, setConfirmDiscardDraft] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const initialSnapshotRef = useRef<QuestionDraftPayload | null>(null);

  const editorMediaScope = useMemo(
    () => (accessToken ? { userId: userId || 'admin-preview', attemptId: null } : undefined),
    [accessToken, userId]
  );
  const [editorTab, setEditorTab] = useState<'visual' | 'html' | 'preview'>('visual');
  const [previewScript, setPreviewScript] = useState<ExamScript>('latin');
  const [quarantinedAlerts, setQuarantinedAlerts] = useState<DetectedUnsupportedMedia[]>([]);
  const [pendingMediaAssets, setPendingMediaAssets] = useState<SmartImportMediaAsset[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const rteRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const idSoalFieldId = useId();
  const urutanFieldId = useId();
  const jenisFieldId = useId();
  const poinFieldId = useId();
  const statusFieldId = useId();
  const pembahasanFieldId = useId();
  const htmlSourceId = useId();
  const previewScriptId = useId();

  // Populate state when modal opens
  useEffect(() => {
    if (!open) return;
    setEditorTab('visual');
    setFormError(null);
    setQuarantinedAlerts([]);
    setPendingMediaAssets([]);

    if (mode === 'edit' && initialQuestion) {
      setIdSoal(initialQuestion.id_soal);
      setUrutan(String(initialQuestion.urutan));
      setJenisSoal(initialQuestion.jenis_soal);
      setPertanyaanHtml(initialQuestion.pertanyaan_html || '<p></p>');
      setOpsiA(initialQuestion.opsi_a || '');
      setOpsiB(initialQuestion.opsi_b || '');
      setOpsiC(initialQuestion.opsi_c || '');
      setOpsiD(initialQuestion.opsi_d || '');
      setOpsiE(initialQuestion.opsi_e || '');
      setPoin(String(initialQuestion.poin || 1));
      setStatus(initialQuestion.status);
      setPembahasan(initialQuestion.pembahasan ?? '');

      const norm = normalizeAnswerKeyClient(
        initialQuestion.jenis_soal,
        initialQuestion.kunci_jawaban
      );
      if (initialQuestion.jenis_soal === 'PG') {
        const letter = (['A', 'B', 'C', 'D', 'E'].includes(norm) ? norm : 'A') as
          | 'A'
          | 'B'
          | 'C'
          | 'D'
          | 'E';
        setKunciPg(letter);
      } else if (initialQuestion.jenis_soal === 'PGK') {
        setKunciPgk(norm ? norm.split(',') : ['A']);
      } else {
        const tokens = norm.split(',').map((t) => (t === 'S' ? 'S' : 'B'));
        setKunciBs([
          tokens[0] ?? 'B',
          tokens[1] ?? 'S',
          tokens[2] ?? 'B',
          tokens[3] ?? 'B',
          tokens[4] ?? 'B',
        ]);
      }
    } else {
      setIdSoal(`Q${String(defaultNextUrutan).padStart(2, '0')}`);
      setUrutan(String(defaultNextUrutan));
      setJenisSoal('PG');
      setPertanyaanHtml('<p>Tuliskan isi soal di sini...</p>');
      setOpsiA('');
      setOpsiB('');
      setOpsiC('');
      setOpsiD('');
      setOpsiE('');
      setKunciPg('A');
      setKunciPgk(['A']);
      setKunciBs(['B', 'S', 'B', 'B', 'B']);
      setPoin('1');
      setStatus('AKTIF');
      setPembahasan('');
    }
  }, [open, mode, initialQuestion, defaultNextUrutan]);

  const draftSnapshot = useMemo<QuestionDraftPayload>(
    () => ({
      idSoal,
      urutan,
      jenisSoal,
      pertanyaanHtml,
      opsi: [opsiA, opsiB, opsiC, opsiD, opsiE],
      kunciPg,
      kunciPgk,
      kunciBs,
      poin,
      status,
    }),
    [idSoal, urutan, jenisSoal, pertanyaanHtml, opsiA, opsiB, opsiC, opsiD, opsiE, kunciPg, kunciPgk, kunciBs, poin, status]
  );

  useEffect(() => {
    if (!open) {
      initialSnapshotRef.current = null;
      setPendingDraft(null);
      setDraftDecisionPending(true);
      setConfirmDiscardDraft(false);
      setDraftSavedAt(null);
      return;
    }
    if (!draftKey) return;
    let alive = true;
    setDraftDecisionPending(true);
    void loadQuestionDraft(draftKey).then((d) => {
      if (!alive) return;
      setPendingDraft(d);
      setDraftDecisionPending(Boolean(d));
    });
    return () => {
      alive = false;
    };
  }, [open, draftKey]);

  // Debounced autosave of real edits only (never before the user decided about an older draft).
  useEffect(() => {
    if (!open || !draftKey || draftDecisionPending || isLockedByActiveExam) return;
    if (!initialSnapshotRef.current) {
      initialSnapshotRef.current = draftSnapshot;
      return;
    }
    if (samePayload(initialSnapshotRef.current, draftSnapshot)) return;
    const t = window.setTimeout(() => {
      void saveQuestionDraft(draftKey, draftSnapshot).then(() => setDraftSavedAt(Date.now()));
    }, 1000);
    return () => window.clearTimeout(t);
  }, [open, draftKey, draftDecisionPending, isLockedByActiveExam, draftSnapshot]);

  const restoreDraft = () => {
    const d = pendingDraft?.payload;
    if (!d) return;
    setIdSoal(mode === 'edit' && initialQuestion ? initialQuestion.id_soal : d.idSoal);
    setUrutan(d.urutan);
    setJenisSoal(d.jenisSoal as QuestionType);
    setPertanyaanHtml(d.pertanyaanHtml);
    if (rteRef.current) rteRef.current.innerHTML = sanitizeQuestionHtml(d.pertanyaanHtml).html || '<p></p>';
    setOpsiA(d.opsi[0]);
    setOpsiB(d.opsi[1]);
    setOpsiC(d.opsi[2]);
    setOpsiD(d.opsi[3]);
    setOpsiE(d.opsi[4]);
    setKunciPg(d.kunciPg as 'A' | 'B' | 'C' | 'D' | 'E');
    setKunciPgk(d.kunciPgk);
    setKunciBs(d.kunciBs as Array<'B' | 'S'>);
    setPoin(d.poin);
    setStatus(d.status === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF');
    setPendingDraft(null);
    setDraftDecisionPending(false);
  };

  const discardDraft = () => {
    if (draftKey) void deleteQuestionDraft(draftKey);
    setPendingDraft(null);
    setConfirmDiscardDraft(false);
    setDraftDecisionPending(false);
  };

  // Keep contentEditable synchronized safely when entering visual mode or resetting
  useEffect(() => {
    if (!open || editorTab !== 'visual' || !rteRef.current) return;
    const clean = sanitizeQuestionHtml(pertanyaanHtml, { allowPendingImportMedia: true }).html;
    if (rteRef.current.innerHTML !== clean) {
      rteRef.current.innerHTML = clean || '<p></p>';
    }
  }, [open, editorTab, initialQuestion?.id, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  const optionValues = useMemo(
    () => [opsiA, opsiB, opsiC, opsiD, opsiE],
    [opsiA, opsiB, opsiC, opsiD, opsiE]
  );

  const nonEmptyStatementCount = useMemo(
    () => optionValues.filter((o) => o.trim().length > 0).length,
    [optionValues]
  );

  const computedKunci = useMemo(() => {
    if (jenisSoal === 'PG') return kunciPg;
    if (jenisSoal === 'PGK') return [...new Set(kunciPgk)].sort().join(',');
    const activeCount = Math.max(1, nonEmptyStatementCount);
    return kunciBs.slice(0, activeCount).join(',');
  }, [jenisSoal, kunciPg, kunciPgk, kunciBs, nonEmptyStatementCount]);

  const sanitizedPreview = useMemo(
    () =>
      sanitizeQuestionHtml(pertanyaanHtml, {
        allowPendingImportMedia: pendingMediaAssets.length > 0,
      }),
    [pertanyaanHtml, pendingMediaAssets.length]
  );

  const syncFromCanvas = () => {
    if (!rteRef.current) return;
    const raw = rteRef.current.innerHTML;
    // insertHTML can emit input before React commits the new binary asset. Submission still resolves only registered draft image assets.
    const res = sanitizeQuestionHtml(raw, { allowPendingImportMedia: true });
    setPertanyaanHtml(res.html);
    if (res.detectedMedia.length > 0) {
      setQuarantinedAlerts(res.detectedMedia);
      rteRef.current.innerHTML = res.html || '<p></p>';
    }
  };

  const attachImageBytes = async (
    rawBytes: Uint8Array,
    declaredMime: string,
    fileName: string
  ) => {
    setFormError(null);
    const check = validateBinaryImage(rawBytes, declaredMime);
    if (!check.valid || !check.mimeType) {
      setFormError(check.reason || 'Format gambar harus PNG, JPEG, atau WebP sesuai batas ukuran.');
      return;
    }
    const cleanBytes = stripImageBinaryMetadata(rawBytes, check.mimeType);
    const sha256Hex = await computeSha256Hex(cleanBytes);
    const importId = `edimg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const asset: SmartImportMediaAsset = {
      id: importId,
      placement: 'STEM',
      fileName: fileName || `gambar.${check.mimeType.split('/')[1]}`,
      mimeType: check.mimeType,
      bytes: cleanBytes,
      width: check.width,
      height: check.height,
      sizeBytes: cleanBytes.byteLength,
      sha256Hex,
      altText: (fileName || 'Ilustrasi soal').replace(/\.[^.]+$/, ''),
    };
    setPendingMediaAssets((prev) => [...prev, asset]);
    insertHtmlSnippet(
      `<p><img data-mas-import-media-id="${importId}" data-mas-media-w="${asset.width}" data-mas-media-h="${asset.height}" alt="${asset.altText.replace(/"/g, '&quot;')}" /></p>`
    );
  };

  const handleAttachEditorImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const rawBytes = await blobToUint8Array(file);
      await attachImageBytes(rawBytes, file.type, file.name);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Gagal membaca berkas gambar.');
    }
  };

  const handleDropZoneImage = async (picked: PickedImage) => {
    await attachImageBytes(picked.bytes, picked.mimeType, picked.fileName);
  };

  const applyRichCommand = (command: string, value?: string) => {
    if (editorTab !== 'visual') return;
    rteRef.current?.focus();
    try {
      document.execCommand(command, false, value);
    } catch {
      // ignore unsupported browser command
    }
    syncFromCanvas();
  };

  const insertHtmlSnippet = (snippet: string) => {
    if (editorTab === 'visual' && rteRef.current) {
      rteRef.current.focus();
      let inserted = false;
      try {
        inserted = document.execCommand('insertHTML', false, snippet);
      } catch {
        inserted = false;
      }
      if (!inserted) {
        rteRef.current.innerHTML = `${rteRef.current.innerHTML}${snippet}`;
      }
      syncFromCanvas();
    } else {
      setPertanyaanHtml((prev) => `${prev}\n${snippet}`);
    }
  };

  const handlePasteInEditor = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));
    const htmlData = e.clipboardData?.getData('text/html') ?? '';

    if (imageFiles.length > 0) {
      e.preventDefault();
      void (async () => {
        for (const imgFile of imageFiles.slice(0, 3)) {
          try {
            const rawBytes = await blobToUint8Array(imgFile);
            await attachImageBytes(rawBytes, imgFile.type, imgFile.name || 'tempel-gambar.png');
          } catch (err) {
            setFormError(err instanceof Error ? err.message : 'Gagal menempel gambar dari clipboard.');
          }
        }
      })();
      return;
    }

    if (/<img\b|data:image\//i.test(htmlData)) {
      e.preventDefault();
      const plain = e.clipboardData?.getData('text/plain') ?? '';
      const clean = htmlData ? sanitizeQuestionHtml(htmlData) : null;
      if (clean && clean.detectedMedia.length > 0) {
        setQuarantinedAlerts(clean.detectedMedia);
      }
      const safeToInsert = clean?.html || (plain ? `<p>${plain}</p>` : '');
      if (safeToInsert) {
        insertHtmlSnippet(safeToInsert);
      }
      return;
    }

    if (htmlData) {
      e.preventDefault();
      const clean = sanitizeQuestionHtml(htmlData);
      if (clean.detectedMedia.length > 0) setQuarantinedAlerts(clean.detectedMedia);
      insertHtmlSnippet(clean.html);
    }
  };

  const previewQuestion: LiveExamQuestion = useMemo(
    () => ({
      id: 'preview-question',
      id_soal: idSoal.trim() || 'Q01',
      urutan: Number(urutan) || 1,
      jenis_soal: jenisSoal,
      pertanyaan_html: sanitizedPreview.html,
      opsi_a: opsiA,
      opsi_b: opsiB,
      opsi_c: opsiC,
      opsi_d: opsiD,
      opsi_e: opsiE,
      poin: Number(poin) || 1,
      hasRtlSegment: sanitizedPreview.hasArabicRtl,
      requiresJavaneseFontHint: sanitizedPreview.hasJavanese,
    }),
    [idSoal, urutan, jenisSoal, sanitizedPreview, opsiA, opsiB, opsiC, opsiD, opsiE, poin]
  );

  const liveIssues = useMemo(
    () =>
      validateQuestionDraft({
        id_soal: idSoal,
        urutan: Number(urutan) || 1,
        jenis_soal: jenisSoal,
        pertanyaan_html:
          pendingMediaAssets.length > 0
            ? pertanyaanHtml.replace(
              /data-mas-import-media-id=["'][A-Za-z0-9_-]+["']/gi,
              'data-mas-media-key="packages/preview/Q00/00000000-0000-4000-8000-000000000000-preview.png"'
            )
            : pertanyaanHtml,
        opsi_a: opsiA,
        opsi_b: opsiB,
        opsi_c: opsiC,
        opsi_d: opsiD,
        opsi_e: opsiE,
        kunci_jawaban: computedKunci,
        poin: Number(poin),
        status,
      }),
    [
      idSoal,
      urutan,
      jenisSoal,
      pertanyaanHtml,
      pendingMediaAssets.length,
      opsiA,
      opsiB,
      opsiC,
      opsiD,
      opsiE,
      computedKunci,
      poin,
      status,
    ]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || isLockedByActiveExam) return;

    const finalInspect = sanitizeQuestionHtml(pertanyaanHtml, {
      allowPendingImportMedia: pendingMediaAssets.length > 0,
    });
    if (finalInspect.detectedMedia.length > 0) {
      setQuarantinedAlerts(finalInspect.detectedMedia);
      setFormError(
        'Gambar base64/eksternal atau SVG tidak diizinkan. Gunakan tombol Sisipkan Gambar (PNG/JPEG/WebP).'
      );
      return;
    }

    if (liveIssues.length > 0) {
      setFormError(liveIssues[0]!.message);
      return;
    }

    const pgkNorm = detectAndNormalizeSingleKeyPgk({
      jenis_soal: jenisSoal,
      kunci_jawaban: computedKunci,
      pertanyaan_html: finalInspect.html,
    });

    setFormError(null);
    setSubmitting(true);
    try {
      await onSubmit({
        id_soal: idSoal.trim(),
        urutan: Math.max(1, Number.parseInt(urutan, 10) || 1),
        jenis_soal: pgkNorm.jenis_soal,
        pertanyaan_html: finalInspect.html,
        opsi_a: opsiA.trim(),
        opsi_b: opsiB.trim(),
        opsi_c: opsiC.trim(),
        opsi_d: opsiD.trim(),
        opsi_e: opsiE.trim(),
        kunci_jawaban: pgkNorm.kunci_jawaban,
        poin: Number(Number(poin).toFixed(2)) || 1,
        status,
        pembahasan: pembahasan.trim(),
        pendingMediaAssets,
      });
      if (draftKey) void deleteQuestionDraft(draftKey);
      onOpenChange(false);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Gagal menyimpan butir soal ke server.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title={
        mode === 'create'
          ? `Tambah Butir Soal Baru — ${paketId}`
          : `Sunting Butir Soal (${initialQuestion?.id_soal ?? ''}) — ${paketId}`
      }
      description="Mendukung format paragraf, tabel, rumus MathML/TeX, tulisan Arab (RTL), dan aksara Jawa."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {isLockedByActiveExam && (
          <Alert
            variant="danger"
            role="alert"
            title="Paket Terkunci Selama Ujian Berlangsung"
          >
            <p className="text-xs text-[var(--fg-secondary)]">
              Ada peserta yang sedang berstatus IN_PROGRESS pada paket ini. Penyimpanan butir
              soal ditutup sementara agar urutan dan nilai ujian tetap adil.
            </p>
          </Alert>
        )}

        {pendingDraft && (
          <Alert variant="info" role="status" title="Ada draf soal yang belum disimpan">
            <div className="space-y-2 text-xs" data-testid="question-draft-banner">
              <p className="text-[var(--fg-secondary)]">
                Disimpan otomatis di perangkat ini pada {new Date(pendingDraft.savedAt).toLocaleString('id-ID')}. Gambar baru yang belum diunggah tidak ikut tersimpan.
              </p>
              {confirmDiscardDraft ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>Buang draf ini? Isinya tidak dapat dipulihkan.</span>
                  <Button type="button" size="xs" variant="destructive" onClick={discardDraft}>Ya, Buang Draf</Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => setConfirmDiscardDraft(false)}>Batal</Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="xs" onClick={restoreDraft}>Pulihkan Draf</Button>
                  <Button type="button" size="xs" variant="outline" onClick={() => setConfirmDiscardDraft(true)}>Buang Draf</Button>
                </div>
              )}
            </div>
          </Alert>
        )}
        {!pendingDraft && draftSavedAt ? (
          <p className="text-[11px] text-[var(--fg-muted)]" role="status">Draf tersimpan otomatis di perangkat ini.</p>
        ) : null}

        {formError && (
          <Alert variant="danger" role="alert" title={formError} />
        )}

        {quarantinedAlerts.length > 0 && (
          <Alert
            variant="warning"
            role="status"
            title={`Gambar Dikeluarkan Otomatis (${quarantinedAlerts.length} item)`}
          >
            <p className="text-xs text-[var(--fg-secondary)]">
              Penyimpanan lampiran gambar belum diaktifkan sehingga gambar
              inline tidak ikut disimpan:
            </p>
            <ul className="mt-1 list-disc pl-4 text-xs text-[var(--fg-secondary)]">
              {quarantinedAlerts.map((m) => (
                <li key={m.id}>{m.label}</li>
              ))}
            </ul>
          </Alert>
        )}

        {/* Row 1: Metadata */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div className="space-y-1">
            <Label htmlFor={idSoalFieldId} requiredMark>
              ID Soal
            </Label>
            <Input
              id={idSoalFieldId}
              name="id_soal"
              required
              disabled={isLockedByActiveExam}
              placeholder="Contoh: Q01"
              value={idSoal}
              onChange={(e) => setIdSoal(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={urutanFieldId} requiredMark>
              Urutan Tampil
            </Label>
            <Input
              id={urutanFieldId}
              name="urutan"
              type="number"
              min={1}
              max={500}
              required
              disabled={isLockedByActiveExam}
              value={urutan}
              onChange={(e) => setUrutan(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={jenisFieldId} requiredMark>
              Jenis Soal
            </Label>
            <Select
              id={jenisFieldId}
              name="jenis_soal"
              disabled={isLockedByActiveExam}
              value={jenisSoal}
              onChange={(e) => setJenisSoal(e.target.value as QuestionType)}
            >
              <option value="PG">PG (Pilihan Ganda)</option>
              <option value="PGK">PGK (PG Kompleks)</option>
              <option value="BS">BS (Benar / Salah)</option>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={poinFieldId} requiredMark>
              Bobot Poin
            </Label>
            <Input
              id={poinFieldId}
              name="poin"
              type="number"
              step="0.5"
              min="0.5"
              max="1000"
              required
              disabled={isLockedByActiveExam}
              value={poin}
              onChange={(e) => setPoin(e.target.value)}
            />
          </div>
          <div className="space-y-1 col-span-2 sm:col-span-1">
            <Label htmlFor={statusFieldId}>Status Butir</Label>
            <Select
              id={statusFieldId}
              name="status"
              disabled={isLockedByActiveExam}
              value={status}
              onChange={(e) => setStatus(e.target.value as 'AKTIF' | 'NONAKTIF')}
            >
              <option value="AKTIF">AKTIF</option>
              <option value="NONAKTIF">NONAKTIF (Arsip)</option>
            </Select>
          </div>
        </div>

        {/* Row 2: Editor Tabs (Visual Rich-Text / Source HTML / Student Preview) */}
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Mode editor soal">
              <Button
                type="button"
                role="tab"
                aria-selected={editorTab === 'visual'}
                size="sm"
                variant={editorTab === 'visual' ? 'primary' : 'outline'}
                onClick={() => setEditorTab('visual')}
              >
                Editor Visual
              </Button>
              <Button
                type="button"
                role="tab"
                aria-selected={editorTab === 'html'}
                size="sm"
                variant={editorTab === 'html' ? 'primary' : 'outline'}
                onClick={() => setEditorTab('html')}
              >
                <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>HTML / MathML</span>
              </Button>
              <Button
                type="button"
                role="tab"
                aria-selected={editorTab === 'preview'}
                size="sm"
                variant={editorTab === 'preview' ? 'primary' : 'outline'}
                onClick={() => setEditorTab('preview')}
              >
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Tampilan Siswa</span>
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {sanitizedPreview.hasMath && <Badge variant="info">Rumus Math/TeX</Badge>}
              {sanitizedPreview.hasArabicRtl && <Badge variant="brand">Arab RTL</Badge>}
              {sanitizedPreview.hasJavanese && <Badge variant="neutral">Aksara Jawa</Badge>}
              <Badge variant={pendingMediaAssets.length > 0 ? 'info' : 'neutral'}>
                <ImagePlus className="h-3 w-3" aria-hidden="true" />
                <span>
                  {pendingMediaAssets.length > 0
                    ? `${pendingMediaAssets.length} Gambar Siap Unggah`
                    : 'PNG / JPEG / WebP (Maks 2 MB)'}
                </span>
              </Badge>
            </div>
          </div>

          {editorTab === 'visual' && (
            <div className="space-y-2">
              {/* Formatting Toolbar */}
              <div
                role="toolbar"
                aria-label="Pemformatan teks soal"
                className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5"
              >
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Tebal (Bold)"
                  title="Tebal"
                  onClick={() => applyRichCommand('bold')}
                >
                  <Bold className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Miring (Italic)"
                  title="Miring"
                  onClick={() => applyRichCommand('italic')}
                >
                  <Italic className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Garis Bawah"
                  title="Garis Bawah"
                  onClick={() => applyRichCommand('underline')}
                >
                  <Underline className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Daftar Poin"
                  title="Daftar Poin"
                  onClick={() => applyRichCommand('insertUnorderedList')}
                >
                  <List className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Daftar Bernomor"
                  title="Daftar Bernomor"
                  onClick={() => applyRichCommand('insertOrderedList')}
                >
                  <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setTableBuilderOpen(true)}
                >
                  <TableIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="text-xs">Tabel</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setEquationBuilderOpen(true)}
                >
                  <Sigma className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="text-xs">Rumus LaTeX</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    insertHtmlSnippet(
                      ' <math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mi>x</mi><mn>2</mn></mfrac><mo>=</mo><mn>5</mn></math> '
                    )
                  }
                >
                  <span className="text-xs font-semibold">MathML</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    insertHtmlSnippet('<p dir="rtl" lang="ar">اكتب النص العربي هنا</p>')
                  }
                >
                  <Languages className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="text-xs">Arab RTL</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    insertHtmlSnippet('<p lang="jv">ꦧꦱꦗꦮ — Tulis aksara Jawa ing kene</p>')
                  }
                >
                  <span className="text-xs font-medium">Aksara Jawa</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => imageInputRef.current?.click()}
                >
                  <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="text-xs font-medium">Sisipkan Gambar</span>
                </Button>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleAttachEditorImage}
                  className="hidden"
                />
              </div>

              {pendingMediaAssets.length > 0 && (
                <div className="flex flex-wrap gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-xs">
                  {pendingMediaAssets.map((asset) => (
                    <span
                      key={asset.id}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1"
                    >
                      <span className="font-medium text-[var(--fg-primary)]">
                        {asset.fileName} ({asset.width}x{asset.height})
                      </span>
                      <button
                        type="button"
                        aria-label={`Hapus lampiran ${asset.fileName}`}
                        onClick={() => {
                          setPendingMediaAssets((prev) => prev.filter((a) => a.id !== asset.id));
                          setPertanyaanHtml((prev) =>
                            prev.replace(
                              new RegExp(`<img\\b[^>]*data-mas-import-media-id=["']${asset.id}["'][^>]*>`, 'gi'),
                              ''
                            )
                          );
                        }}
                        className="text-[var(--status-danger)] hover:opacity-80"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div
                ref={rteRef}
                role="textbox"
                aria-multiline="true"
                aria-label="Isi Pertanyaan Visual"
                contentEditable={!isLockedByActiveExam}
                suppressContentEditableWarning
                onInput={syncFromCanvas}
                onPaste={handlePasteInEditor}
                className="mas-rte-canvas min-h-[150px] max-h-[260px] overflow-y-auto rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-sm leading-relaxed text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-[var(--ring-focus)]"
              />
              <p className="text-[11px] text-[var(--fg-muted)]">
                Tip: Anda dapat menempel gambar (Ctrl+V), menarik gambar ke area di bawah, memakai pembuat Tabel/Rumus LaTeX di atas, atau menyunting HTML/MathML secara langsung.
              </p>
              <ImageDropInput
                label="Seret, Tempel, atau Pilih Gambar Soal (PNG/JPEG/WebP)"
                disabled={isLockedByActiveExam || submitting}
                onImage={handleDropZoneImage}
              />
            </div>
          )}

          {editorTab === 'html' && (
            <div className="space-y-1.5">
              <Label htmlFor={htmlSourceId}>Kode Sumber HTML / MathML Terbatas</Label>
              <textarea
                id={htmlSourceId}
                rows={7}
                disabled={isLockedByActiveExam}
                value={pertanyaanHtml}
                onChange={(e) => setPertanyaanHtml(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-[var(--ring-focus)]"
              />
              <p className="text-[11px] text-[var(--fg-muted)]">
                Tag berbahaya (<code>&lt;script&gt;</code>, <code>&lt;iframe&gt;</code>,{' '}
                <code>on*</code>, dan <code>&lt;img src="data:..."&gt;</code>) otomatis disaring sebelum disimpan.
              </p>
            </div>
          )}

          {editorTab === 'preview' && (
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                <span className="text-xs font-semibold text-[var(--fg-secondary)]">
                  Tampilan Layar Siswa ({jenisSoal})
                </span>
                <div className="flex items-center gap-2">
                  <Label htmlFor={previewScriptId}>Aksara:</Label>
                  <Select
                    id={previewScriptId}
                    value={previewScript}
                    onChange={(e) => setPreviewScript(e.target.value as ExamScript)}
                    className="min-h-[34px] w-auto py-1 text-xs"
                  >
                    <option value="latin">Latin Baku</option>
                    <option value="arab">Arab (RTL)</option>
                    <option value="jawa-noto">Jawa (Noto Sans)</option>
                    <option value="jawa-text">Jawa Text</option>
                  </Select>
                </div>
              </div>

              {pendingMediaAssets.length > 0 ? (
                <RichExamFragment
                  htmlOrText={sanitizedPreview.html}
                  localImportAssets={pendingMediaAssets}
                  accessToken={accessToken}
                  scope={editorMediaScope}
                />
              ) : (
                <SpecialContentRenderer
                  question={previewQuestion}
                  fontSize="standard"
                  script={previewScript}
                  accessToken={accessToken}
                  scope={editorMediaScope}
                />
              )}

              {jenisSoal === 'BS' ? (
                <StatementMatrix
                  questionId="preview-bs"
                  statements={optionValues.filter((o) => o.trim().length > 0)}
                  values={kunciBs.slice(0, Math.max(1, nonEmptyStatementCount))}
                  onChangeRow={() => { }}
                  clearLabel="Kosongkan"
                />
              ) : (
                <div className="space-y-2">
                  {OPTION_LETTERS.map((letter, idx) => {
                    const text = optionValues[idx] ?? '';
                    if (!text.trim()) return null;
                    const checked =
                      jenisSoal === 'PG'
                        ? kunciPg === letter
                        : kunciPgk.includes(letter);
                    return (
                      <OptionCard
                        key={letter}
                        inputId={`preview-opt-${letter}`}
                        groupName="preview-opt"
                        type={jenisSoal}
                        letter={letter}
                        labelText={text}
                        checked={checked}
                        onToggle={() => { }}
                        fontSize="standard"
                        script={previewScript}
                        lang={previewQuestion.lang ?? 'id'}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Row 3: Adaptive Options & Answer Key */}
        <fieldset className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <legend className="px-1 text-xs font-semibold text-[var(--fg-primary)]">
            {jenisSoal === 'BS'
              ? 'Daftar Pernyataan & Kunci Benar/Salah (Opsi A s.d. E)'
              : 'Pilihan Jawaban & Kunci Jawaban'}
          </legend>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-secondary)]">
            <span>
              {jenisSoal === 'PG' && 'Pilih tepat 1 tombol radio kunci jawaban yang benar.'}
              {jenisSoal === 'PGK' && 'Centang satu atau lebih kotak kunci jawaban yang benar (kunci tunggal otomatis dinormalisasi ke PG saat disimpan).'}
              {jenisSoal === 'BS' &&
                'Isi pernyataan secara berurutan dari baris 1 (A), lalu tentukan Benar/Salah di sampingnya.'}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {jenisSoal === 'PGK' && Array.from(new Set(kunciPgk)).length === 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isLockedByActiveExam}
                  onClick={() => {
                    const onlyKey = (['A', 'B', 'C', 'D', 'E'].includes(kunciPgk[0] ?? '')
                      ? kunciPgk[0]
                      : 'A') as 'A' | 'B' | 'C' | 'D' | 'E';
                    setKunciPg(onlyKey);
                    setJenisSoal('PG');
                  }}
                >
                  Ubah ke PG (Kunci Tunggal)
                </Button>
              )}
              <Badge variant="brand">
                Kunci Tersimpan: <strong className="ml-1 font-mono">{computedKunci || '—'}</strong>
              </Badge>
            </div>
          </div>

          <div className="space-y-2">
            {[
              { letter: 'A' as const, idx: 0, val: opsiA, setVal: setOpsiA, required: true },
              { letter: 'B' as const, idx: 1, val: opsiB, setVal: setOpsiB, required: jenisSoal !== 'BS' },
              { letter: 'C' as const, idx: 2, val: opsiC, setVal: setOpsiC, required: false },
              { letter: 'D' as const, idx: 3, val: opsiD, setVal: setOpsiD, required: false },
              { letter: 'E' as const, idx: 4, val: opsiE, setVal: setOpsiE, required: false },
            ].map((item) => {
              const inputId = `${idSoalFieldId}-opt-${item.letter}`;
              return (
                <div key={item.letter} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Label htmlFor={inputId} className="w-24 shrink-0" requiredMark={item.required}>
                    {jenisSoal === 'BS' ? `Pernyataan ${item.idx + 1}` : `Pilihan ${item.letter}`}
                  </Label>
                  <Input
                    id={inputId}
                    disabled={isLockedByActiveExam}
                    placeholder={
                      jenisSoal === 'BS'
                        ? `Teks pernyataan ${item.idx + 1} (opsional jika tidak dipakai)`
                        : `Isi opsi ${item.letter}... (mendukung $$TeX$$ & Arab)`
                    }
                    value={item.val}
                    onChange={(e) => item.setVal(e.target.value)}
                    className="flex-1"
                  />

                  {jenisSoal === 'PG' && (
                    <label className="inline-flex min-h-[40px] w-28 shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-semibold">
                      <input
                        type="radio"
                        name={`${idSoalFieldId}-kunci-pg`}
                        disabled={isLockedByActiveExam}
                        checked={kunciPg === item.letter}
                        onChange={() => setKunciPg(item.letter)}
                      />
                      <span>Kunci {item.letter}</span>
                    </label>
                  )}

                  {jenisSoal === 'PGK' && (
                    <label className="inline-flex min-h-[40px] w-28 shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-semibold">
                      <input
                        type="checkbox"
                        disabled={isLockedByActiveExam}
                        checked={kunciPgk.includes(item.letter)}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setKunciPgk((prev) => Array.from(new Set([...prev, item.letter])).sort());
                          } else {
                            setKunciPgk((prev) => prev.filter((x) => x !== item.letter));
                          }
                        }}
                      />
                      <span>Benar ({item.letter})</span>
                    </label>
                  )}

                  {jenisSoal === 'BS' && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {(['B', 'S'] as const).map((bsVal) => (
                        <label
                          key={bsVal}
                          className="inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-semibold"
                        >
                          <input
                            type="radio"
                            name={`${idSoalFieldId}-bs-${item.idx}`}
                            disabled={isLockedByActiveExam || !item.val.trim()}
                            checked={kunciBs[item.idx] === bsVal}
                            onChange={() =>
                              setKunciBs((prev) => {
                                const next = [...prev];
                                next[item.idx] = bsVal;
                                return next;
                              })
                            }
                          />
                          <span>{bsVal === 'B' ? 'Benar' : 'Salah'}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>

        <div className="space-y-1">
          <Label htmlFor={pembahasanFieldId}>
            Pembahasan Soal (Opsional — Hanya Ditampilkan pada Mode Latihan Mandiri yang Diaktifkan)
          </Label>
          <textarea
            id={pembahasanFieldId}
            rows={3}
            disabled={isLockedByActiveExam}
            maxLength={8000}
            value={pembahasan}
            onChange={(e) => setPembahasan(e.target.value)}
            placeholder="Jelaskan langkah penyelesaian soal untuk pembelajaran mandiri siswa..."
            className="w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--fg-primary)]"
          />
          <p className="text-[11px] text-[var(--fg-muted)]">
            Pembahasan tidak pernah dikirim atau ditampilkan pada sesi ujian resmi (OFFICIAL).
          </p>
        </div>

        <HtmlTableBuilderDialog
          open={tableBuilderOpen}
          onOpenChange={setTableBuilderOpen}
          onInsertHtml={(html) => insertHtmlSnippet(html)}
        />
        <EquationBuilderDialog
          open={equationBuilderOpen}
          onOpenChange={setEquationBuilderOpen}
          onInsertTex={(tex) => insertHtmlSnippet(` ${tex} `)}
        />

        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Batal
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={isLockedByActiveExam}
            loading={submitting}
          >
            {mode === 'create' ? 'Simpan Butir Soal' : 'Simpan Perubahan'}
          </Button>
        </div>
      </form>
    </NativeDialog>
  );
};
