import { callInsforgeRpc } from '@/lib/insforge';
import { createAdminQuestion, saveAdminPackageMetadata, type AdminQuestionPackageRecord, type AdminQuestionRecord } from '@/lib/adminApi';

/** SL6 F09 / F11 / F14 — package completeness (server check), safe package duplication and duplicate detection. */
export type PublicationIssueCode =
  | 'STEM_EMPTY'
  | 'TYPE_INVALID'
  | 'POINTS_INVALID'
  | 'OPTIONS_INCOMPLETE'
  | 'KEY_INVALID'
  | 'KEY_OPTION_EMPTY'
  | 'STATEMENT_KEY_MISMATCH'
  | 'NO_ACTIVE_QUESTIONS';

export interface PublicationCheck {
  paket_id: string;
  publishable: boolean;
  active_questions: number;
  issue_count: number;
  issues: Array<{ id_soal: string | null; code: PublicationIssueCode }>;
}

export const PUBLICATION_ISSUE_LABELS: Record<PublicationIssueCode, string> = {
  STEM_EMPTY: 'Teks/gambar pertanyaan kosong',
  TYPE_INVALID: 'Jenis soal tidak dikenal',
  POINTS_INVALID: 'Bobot poin harus lebih dari 0',
  OPTIONS_INCOMPLETE: 'Pilihan jawaban kurang dari 2',
  KEY_INVALID: 'Format kunci jawaban tidak valid',
  KEY_OPTION_EMPTY: 'Kunci menunjuk pilihan yang kosong',
  STATEMENT_KEY_MISMATCH: 'Jumlah kunci B/S tidak sama dengan jumlah pernyataan',
  NO_ACTIVE_QUESTIONS: 'Paket belum memiliki soal aktif',
};

export async function fetchPackagePublicationCheck(accessToken: string, paketId: string): Promise<PublicationCheck> {
  return callInsforgeRpc<PublicationCheck>('rpc_sl6_package_publication_check', accessToken, { p_paket_id: paketId });
}

// ---------------------------------------------------------------------------------------------------------------
// F11 — duplicate package (DRAFT copy with provenance). Media keys are package-scoped on the server
// (`packages/<paket_id>/…`), so questions with images cannot reference the source files and are NOT copied; they are
// reported so staff can re-import them. Nothing is activated and the source package is never modified.
// ---------------------------------------------------------------------------------------------------------------
const MEDIA_IN_HTML = /data-mas-media-key=|data-mas-import-media-id=|<img\b/i;

export function questionHasMedia(q: Pick<AdminQuestionRecord, 'media_keys' | 'pertanyaan_html' | 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e'>): boolean {
  if (Array.isArray(q.media_keys) && q.media_keys.length > 0) return true;
  return [q.pertanyaan_html, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e].some((h) => MEDIA_IN_HTML.test(String(h ?? '')));
}

export interface PackageDuplicatePlan {
  copy: AdminQuestionRecord[];
  skippedWithMedia: AdminQuestionRecord[];
  skippedInactive: number;
}

export function planPackageDuplicate(questions: readonly AdminQuestionRecord[]): PackageDuplicatePlan {
  const copy: AdminQuestionRecord[] = [];
  const skippedWithMedia: AdminQuestionRecord[] = [];
  let skippedInactive = 0;
  for (const q of questions) {
    if (q.status !== 'AKTIF') {
      skippedInactive += 1;
      continue;
    }
    (questionHasMedia(q) ? skippedWithMedia : copy).push(q);
  }
  return { copy, skippedWithMedia, skippedInactive };
}

export function suggestDuplicatePackageId(sourceId: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((x) => x.toUpperCase()));
  const base = sourceId.replace(/-SALIN(?:-\d+)?$/i, '').slice(0, 50);
  let candidate = `${base}-SALIN`;
  for (let n = 2; taken.has(candidate.toUpperCase()); n += 1) candidate = `${base}-SALIN-${n}`;
  return candidate;
}

export async function duplicateQuestionPackage(
  accessToken: string,
  source: AdminQuestionPackageRecord,
  plan: PackageDuplicatePlan,
  newPaketId: string,
  options: { teacherMode?: boolean; ownerStaffId?: string; onProgress?: (done: number, total: number) => void } = {}
): Promise<{ paketId: string; copied: number }> {
  await saveAdminPackageMetadata(
    accessToken,
    'create',
    {
      paket_id: newPaketId,
      nama_paket: `${source.nama_paket} (Salinan)`.slice(0, 160),
      mapel: source.mapel,
      deskripsi: `${source.deskripsi ? `${source.deskripsi} — ` : ''}Disalin dari ${source.paket_id}`.slice(0, 500),
      durasi_menit: source.durasi_menit,
      mode_default: source.mode_default,
      show_score_after_submit: source.show_score_after_submit,
      status: 'DRAFT',
      grade: source.grade ?? null,
      academic_year: source.academic_year ?? null,
      semester: source.semester ?? null,
      exam_type: source.exam_type ?? null,
    },
    { teacherMode: options.teacherMode, ownerStaffId: options.ownerStaffId }
  );
  let copied = 0;
  for (const q of plan.copy) {
    await createAdminQuestion(
      accessToken,
      newPaketId,
      {
        id_soal: q.id_soal,
        urutan: q.urutan,
        jenis_soal: q.jenis_soal,
        pertanyaan_html: q.pertanyaan_html,
        opsi_a: q.opsi_a,
        opsi_b: q.opsi_b,
        opsi_c: q.opsi_c,
        opsi_d: q.opsi_d,
        opsi_e: q.opsi_e,
        kunci_jawaban: q.kunci_jawaban,
        media_keys: [],
        poin: q.poin,
        status: 'AKTIF',
      },
      { teacherMode: options.teacherMode }
    );
    copied += 1;
    options.onProgress?.(copied, plan.copy.length);
  }
  return { paketId: newPaketId, copied };
}

// ---------------------------------------------------------------------------------------------------------------
// F14 — duplicate question detection (deterministic text normalization; no AI, no embeddings, no network).
// ---------------------------------------------------------------------------------------------------------------
export function normalizeQuestionText(html: string): string {
  return String(html ?? '')
    .replace(/<img\b[^>]*data-mas-media-key=["']([^"']+)["'][^>]*>/gi, ' [img:$1] ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}[\]:/._+\-*=<>%]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shingles(text: string): Set<string> {
  const words = text.split(' ').filter(Boolean);
  const out = new Set<string>();
  if (words.length < 3) {
    for (const w of words) out.add(w);
    return out;
  }
  for (let i = 0; i + 3 <= words.length; i += 1) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export interface DuplicateFinding {
  kind: 'EXACT' | 'POTENTIAL';
  a: string;
  b: string;
  similarity: number;
}

type DupInput = Pick<AdminQuestionRecord, 'id_soal' | 'pertanyaan_html' | 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e' | 'status'>;

/**
 * EXACT: same normalized stem AND same normalized options. POTENTIAL: same stem with different options, or stems
 * whose word-trigram Jaccard similarity is >= threshold. Bounded to 1,500 questions (quadratic pass).
 */
export function findDuplicateQuestions(questions: readonly DupInput[], threshold = 0.85): DuplicateFinding[] {
  const active = questions.filter((q) => q.status !== 'NONAKTIF').slice(0, 1500);
  const prepared = active.map((q) => {
    const stem = normalizeQuestionText(q.pertanyaan_html);
    const opts = [q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e].map((o) => normalizeQuestionText(o ?? '')).join('|');
    return { id: q.id_soal, stem, opts, sh: shingles(stem) };
  });
  const findings: DuplicateFinding[] = [];
  for (let i = 0; i < prepared.length; i += 1) {
    const x = prepared[i]!;
    if (!x.stem) continue;
    for (let j = i + 1; j < prepared.length; j += 1) {
      const y = prepared[j]!;
      if (!y.stem) continue;
      if (x.stem === y.stem) {
        findings.push({ kind: x.opts === y.opts ? 'EXACT' : 'POTENTIAL', a: x.id, b: y.id, similarity: 1 });
        continue;
      }
      // Cheap length filter before the set comparison.
      const lenRatio = Math.min(x.stem.length, y.stem.length) / Math.max(x.stem.length, y.stem.length);
      if (lenRatio < threshold * 0.8) continue;
      const sim = jaccard(x.sh, y.sh);
      if (sim >= threshold) findings.push({ kind: 'POTENTIAL', a: x.id, b: y.id, similarity: Math.round(sim * 100) / 100 });
    }
  }
  return findings.sort((p, q) => (p.kind === q.kind ? q.similarity - p.similarity : p.kind === 'EXACT' ? -1 : 1));
}
