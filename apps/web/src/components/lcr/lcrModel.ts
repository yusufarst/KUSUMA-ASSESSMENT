import {
  LCR_OPTION_FIELD,
  LCR_OPTION_LETTERS,
  type LcrChangeKind,
  type LcrChanges,
  type LcrOptionChange,
  type LcrOptionLetter,
  type LcrOptionSemantic,
  type LcrOptionSemantics,
  type LcrQuestionContent,
  type LcrReassessmentStatus,
  type ScoringClassification,
  type ScoringRunKind,
  type ScoringRunStatusCode,
} from '@/lib/sl5/lcrScoringApi';
import {
  normalizeAnswerKeyClient,
  normalizeQuestionTypeClient,
  sanitizeOptionText,
  sanitizeQuestionHtml,
} from '@/lib/questionSanitizer';
import type { QuestionType } from '@/types/domain';

/** Pure helpers for the SL6 LCR / reassessment UI (no React, no network). */

export type StaffScoringRole = 'ADMIN' | 'GURU';

export interface LcrPackageOption {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  status: string;
  show_score_after_submit: boolean;
  active_attempt_count: number;
  total_question_count: number;
}

export interface LcrQuestionOption {
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  status: string;
  snippet: string;
}

export interface LcrDataSource {
  listPackages: () => Promise<LcrPackageOption[]>;
  listQuestions: (paketId: string) => Promise<LcrQuestionOption[]>;
}

export interface SubjectOption {
  key: string;
  label: string;
}

export function subjectKey(raw: string | null | undefined): string {
  return String(raw ?? '').trim().toUpperCase();
}

/**
 * Subjects the caller may work on. ADMIN: every subject present in the package catalog. GURU: only subjects that
 * exactly match an officially assigned subject; the wildcard `'*'` and empty values never grant mutation rights.
 * The server re-checks every request (authoritative), this only keeps the UI honest.
 */
export function resolveAllowedSubjects(
  role: StaffScoringRole,
  assignedMapel: readonly string[],
  packages: readonly LcrPackageOption[]
): SubjectOption[] {
  const assigned = new Set(
    assignedMapel.map((m) => subjectKey(m)).filter((m) => m !== '' && m !== '*')
  );
  const seen = new Map<string, string>();
  for (const pkg of packages) {
    const key = subjectKey(pkg.mapel);
    if (!key || key === '*') continue;
    if (role === 'GURU' && !assigned.has(key)) continue;
    if (!seen.has(key)) seen.set(key, String(pkg.mapel).trim());
  }
  return Array.from(seen.entries())
    .map(([key, label]) => ({ key, label }))
    .sort((a, b) => a.label.localeCompare(b.label, 'id'));
}

export function officialAssignedSubjects(assignedMapel: readonly string[]): string[] {
  return assignedMapel.map((m) => String(m).trim()).filter((m) => m !== '' && m !== '*');
}

export function packagesForSubject(packages: readonly LcrPackageOption[], subject: string): LcrPackageOption[] {
  const key = subjectKey(subject);
  return packages
    .filter((p) => subjectKey(p.mapel) === key)
    .sort((a, b) => a.paket_id.localeCompare(b.paket_id, 'id'));
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------------
export function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Indonesian 2-decimal score, e.g. `80,00`; `—` when unknown. */
export function formatScore(value: number | string | null | undefined): string {
  const n = toNumber(value);
  if (n === null) return '—';
  return n.toFixed(2).replace('.', ',');
}

/** Signed difference, e.g. `+5,00`, `-2,50`, `0,00`. */
export function formatDelta(value: number | string | null | undefined): string {
  const n = toNumber(value);
  if (n === null) return '—';
  const abs = Math.abs(n).toFixed(2).replace('.', ',');
  if (n > 0) return `+${abs}`;
  if (n < 0) return `-${abs}`;
  return abs;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shortHash(value: string | null | undefined): string {
  return value ? value.slice(0, 8) : '—';
}

// ---------------------------------------------------------------------------------------------------------------
// Labels (plain Indonesian)
// ---------------------------------------------------------------------------------------------------------------
export const CHANGE_KIND_LABEL: Readonly<Record<LcrChangeKind, string>> = Object.freeze({
  VISIBLE_CONTENT: 'Perbaikan tampilan soal (teks/opsi/gambar)',
  ANSWER_KEY_ONLY: 'Perbaikan kunci jawaban saja',
  VISIBLE_AND_ANSWER_KEY: 'Perbaikan tampilan soal dan kunci jawaban',
  NO_CHANGE: 'Tidak ada perubahan',
});

export function changeKindLabel(kind: string | null | undefined): string {
  return (kind && CHANGE_KIND_LABEL[kind as LcrChangeKind]) || 'Tidak diketahui';
}

const VISIBLE_PART_LABEL: Readonly<Record<string, string>> = Object.freeze({
  TEKS_SOAL: 'Teks soal',
  PILIHAN_JAWABAN: 'Pilihan jawaban',
  GAMBAR: 'Gambar',
});

export function visiblePartLabel(part: string): string {
  return VISIBLE_PART_LABEL[part] ?? part;
}

const OPTION_CHANGE_LABEL: Readonly<Record<LcrOptionChange, string>> = Object.freeze({
  UNCHANGED: 'Tidak berubah',
  ADDED: 'Opsi baru ditambahkan',
  REMOVED: 'Opsi dihapus',
  TEXT_CORRECTED_SAME_MEANING: 'Perbaikan penulisan (makna tetap)',
  MEANING_CHANGED: 'Makna berubah',
});

export function optionChangeLabel(change: LcrOptionChange): string {
  return OPTION_CHANGE_LABEL[change] ?? change;
}

export const REASSESSMENT_STATUS_LABEL: Readonly<Record<LcrReassessmentStatus, string>> = Object.freeze({
  NOT_REQUIRED: 'Tidak memengaruhi nilai peserta yang sudah selesai.',
  REVIEWED_REASSESSMENT_AVAILABLE:
    'Kunci jawaban berubah untuk peserta yang sudah selesai. Nilai TIDAK berubah otomatis; gunakan Penilaian Ulang (Simulasi Nilai lalu konfirmasi) bila sekolah memutuskan menilai ulang.',
  OWNER_POLICY_DECISION_REQUIRED:
    'Perubahan makna/penghapusan opsi menyentuh jawaban peserta yang sudah selesai. Penilaian ulang otomatis untuk kasus ini menunggu keputusan pimpinan sekolah; nilai tidak diubah. Alternatif yang tersedia: jadikan soal bonus.',
});

export const CLASSIFICATION_LABEL: Readonly<Record<ScoringClassification, string>> = Object.freeze({
  CHANGED: 'Akan diperbarui',
  UNCHANGED: 'Tidak berubah',
  EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED: 'Dikecualikan: nilai sudah ditampilkan ke siswa',
  EXCLUDED_NO_ITEM_EVIDENCE: 'Dikecualikan: tidak ada bukti penilaian per butir',
  EXCLUDED_BASELINE_MISMATCH: 'Dikecualikan: nilai tersimpan tidak cocok dengan versi terakhir',
  AMBIGUOUS_OPTION_SEMANTICS_CHANGED: 'Perlu tinjauan: makna opsi berubah',
  AMBIGUOUS_QUESTION_TYPE_CHANGED: 'Perlu tinjauan: jenis soal berubah',
  AMBIGUOUS_QUESTION_MISSING: 'Perlu tinjauan: soal tidak ditemukan',
});

export function classificationLabel(c: string): string {
  return CLASSIFICATION_LABEL[c as ScoringClassification] ?? c;
}

export function classificationTone(c: string): 'success' | 'neutral' | 'warning' | 'danger' {
  if (c === 'CHANGED') return 'success';
  if (c === 'UNCHANGED') return 'neutral';
  if (c.startsWith('AMBIGUOUS')) return 'warning';
  return 'danger';
}

export const RUN_STATUS_LABEL: Readonly<Record<ScoringRunStatusCode, string>> = Object.freeze({
  PARTIAL: 'Sebagian selesai',
  COMPLETED: 'Selesai',
  STALE_ABORTED: 'Dihentikan: data berubah',
});

export const RUN_KIND_LABEL: Readonly<Record<ScoringRunKind, string>> = Object.freeze({
  RESCORE_CURRENT_STATE: 'Penilaian ulang',
  BONUS_GRANT: 'Jadikan soal bonus',
  BONUS_REVOKE: 'Batalkan soal bonus',
});

const SCORE_SOURCE_LABEL: Readonly<Record<string, string>> = Object.freeze({
  ORIGINAL_GRADING: 'Penilaian awal',
  REASSESSMENT: 'Penilaian ulang / bonus',
});

export function scoreSourceLabel(source: string): string {
  return SCORE_SOURCE_LABEL[source] ?? source;
}

// ---------------------------------------------------------------------------------------------------------------
// LCR draft model
// ---------------------------------------------------------------------------------------------------------------
export interface LcrDraft {
  pertanyaan_html: string;
  options: Record<LcrOptionLetter, string>;
  /** Normalized answer key (canonical letters / B,S tokens). */
  kunci: string;
  mediaKeys: string[];
}

export function questionTypeOf(content: Pick<LcrQuestionContent, 'jenis_soal'>): QuestionType {
  return normalizeQuestionTypeClient(content.jenis_soal);
}

export function draftFromContent(content: LcrQuestionContent): LcrDraft {
  const jenis = questionTypeOf(content);
  return {
    pertanyaan_html: content.pertanyaan_html ?? '',
    options: {
      A: content.opsi_a ?? '',
      B: content.opsi_b ?? '',
      C: content.opsi_c ?? '',
      D: content.opsi_d ?? '',
      E: content.opsi_e ?? '',
    },
    kunci: normalizeAnswerKeyClient(jenis, content.kunci_jawaban ?? ''),
    mediaKeys: Array.isArray(content.media_keys) ? [...content.media_keys] : [],
  };
}

export interface LcrDraftAnalysis {
  changes: LcrChanges;
  hasChanges: boolean;
  /** Option letters whose existing text changed: an explicit meaning declaration is required. */
  lettersNeedingSemantics: LcrOptionLetter[];
  addedLetters: LcrOptionLetter[];
  removedLetters: LcrOptionLetter[];
  keyChanged: boolean;
  /** Content the sanitizer removed from changed fields (never sent). */
  quarantined: string[];
}

function sameArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Compares the draft with the authoritative server content and builds the minimal `changes` object. Changed text is
 * sent sanitized (exactly what the local preview shows); option letters are never reordered (identity preserved).
 */
export function analyzeDraft(content: LcrQuestionContent, draft: LcrDraft): LcrDraftAnalysis {
  const jenis = questionTypeOf(content);
  const changes: LcrChanges = {};
  const quarantined: string[] = [];
  const lettersNeedingSemantics: LcrOptionLetter[] = [];
  const addedLetters: LcrOptionLetter[] = [];
  const removedLetters: LcrOptionLetter[] = [];

  const originalHtml = content.pertanyaan_html ?? '';
  if (draft.pertanyaan_html !== originalHtml) {
    const clean = sanitizeQuestionHtml(draft.pertanyaan_html);
    for (const m of clean.detectedMedia) quarantined.push(`Teks soal: ${m.label}`);
    if (clean.html !== originalHtml) changes.pertanyaan_html = clean.html;
  }

  for (const letter of LCR_OPTION_LETTERS) {
    const field = LCR_OPTION_FIELD[letter];
    const original = content[field] ?? '';
    const raw = draft.options[letter];
    if (raw === original) continue;
    const clean = sanitizeOptionText(raw);
    for (const m of clean.detectedMedia) quarantined.push(`Opsi ${letter}: ${m.label}`);
    const next = clean.text;
    if (next === original || (next.trim() === '' && original.trim() === '')) continue;
    changes[field] = next;
    if (original.trim() === '') addedLetters.push(letter);
    else if (next.trim() === '') removedLetters.push(letter);
    else lettersNeedingSemantics.push(letter);
  }

  const originalKey = normalizeAnswerKeyClient(jenis, content.kunci_jawaban ?? '');
  const keyChanged = draft.kunci !== originalKey;
  if (keyChanged) changes.kunci_jawaban = draft.kunci;

  const originalMedia = Array.isArray(content.media_keys) ? content.media_keys : [];
  if (!sameArray(originalMedia, draft.mediaKeys)) changes.media_keys = [...draft.mediaKeys];

  return {
    changes,
    hasChanges: Object.keys(changes).length > 0,
    lettersNeedingSemantics,
    addedLetters,
    removedLetters,
    keyChanged,
    quarantined,
  };
}

export function pickSemantics(
  analysis: LcrDraftAnalysis,
  semantics: LcrOptionSemantics
): { semantics: LcrOptionSemantics; missing: LcrOptionLetter[] } {
  const out: LcrOptionSemantics = {};
  const missing: LcrOptionLetter[] = [];
  for (const letter of analysis.lettersNeedingSemantics) {
    const v: LcrOptionSemantic | undefined = semantics[letter];
    if (v) out[letter] = v;
    else missing.push(letter);
  }
  return { semantics: out, missing };
}

/** Text of the option after the draft (sanitized), used to validate the key against non-empty options. */
export function draftOptionFilled(draft: LcrDraft, letter: LcrOptionLetter): boolean {
  return sanitizeOptionText(draft.options[letter]).text.trim() !== '';
}

export function validateDraftKey(jenis: QuestionType, draft: LcrDraft): string | null {
  const key = draft.kunci;
  if (!key) return 'Kunci jawaban wajib diisi.';
  if (jenis === 'PG') {
    if (!/^[A-E]$/.test(key)) return 'Soal PG wajib memiliki tepat satu kunci jawaban.';
    if (!draftOptionFilled(draft, key as LcrOptionLetter)) return `Kunci ${key} menunjuk opsi yang kosong.`;
    return null;
  }
  if (jenis === 'PGK') {
    const tokens = key.split(',');
    if (tokens.length < 1 || tokens.some((t) => !/^[A-E]$/.test(t))) return 'Pilih minimal satu kunci jawaban.';
    const empty = tokens.find((t) => !draftOptionFilled(draft, t as LcrOptionLetter));
    if (empty) return `Kunci ${empty} menunjuk opsi yang kosong.`;
    return null;
  }
  const tokens = key.split(',');
  if (tokens.length < 1 || tokens.length > 5 || tokens.some((t) => t !== 'B' && t !== 'S')) {
    return 'Isi Benar (B) atau Salah (S) untuk setiap pernyataan.';
  }
  return null;
}

/** Keys that an `<img>` placeholder references (primary + variants). */
export interface DraftImageRef {
  primaryKey: string;
  keys: string[];
  alt: string;
}

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const MEDIA_ATTR_RE = /data-mas-media-(key|thumb|mobile|full)=["']([^"']+)["']/gi;

export function listDraftImages(html: string): DraftImageRef[] {
  const out: DraftImageRef[] = [];
  for (const tag of html.match(IMG_TAG_RE) ?? []) {
    let primary = '';
    const keys: string[] = [];
    MEDIA_ATTR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEDIA_ATTR_RE.exec(tag)) !== null) {
      const value = m[2]!.trim();
      if (m[1] === 'key') primary = value;
      if (!keys.includes(value)) keys.push(value);
    }
    if (!primary) continue;
    const altMatch = /alt=["']([^"']*)["']/i.exec(tag);
    out.push({ primaryKey: primary, keys, alt: altMatch?.[1] ?? 'Gambar soal' });
  }
  return out;
}

/** Removes the `<img>` placeholder(s) of one image from the draft HTML and its keys from `media_keys`. */
export function removeDraftImage(draft: LcrDraft, primaryKey: string): LcrDraft {
  const target = listDraftImages(draft.pertanyaan_html).find((img) => img.primaryKey === primaryKey);
  if (!target) return draft;
  const html = draft.pertanyaan_html.replace(IMG_TAG_RE, (tag) =>
    tag.includes(`data-mas-media-key="${primaryKey}"`) || tag.includes(`data-mas-media-key='${primaryKey}'`) ? '' : tag
  );
  const stillReferenced = new Set(listDraftImages(html).flatMap((img) => img.keys));
  return {
    ...draft,
    pertanyaan_html: html,
    mediaKeys: draft.mediaKeys.filter((k) => !target.keys.includes(k) || stillReferenced.has(k)),
  };
}

export function appendDraftImage(draft: LcrDraft, imgTag: string, keys: readonly string[]): LcrDraft {
  const merged = [...draft.mediaKeys];
  for (const k of keys) if (!merged.includes(k)) merged.push(k);
  return { ...draft, pertanyaan_html: `${draft.pertanyaan_html}<p>${imgTag}</p>`, mediaKeys: merged };
}

export function optionLabel(jenis: QuestionType, letter: LcrOptionLetter): string {
  return jenis === 'BS' ? `Pernyataan ${letter}` : `Opsi ${letter}`;
}
