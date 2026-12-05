import type { QuestionType } from '@/types/domain';

export interface QuestionQualityCheckInput {
  id_soal: string;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  media_keys?: string[];
  status?: 'AKTIF' | 'NONAKTIF';
}

export interface QuestionQualityFinding {
  id_soal: string;
  severity: 'error' | 'warning';
  code:
    | 'EMPTY_STEM'
    | 'MISSING_OPTIONS'
    | 'DUPLICATE_OPTIONS'
    | 'INVALID_KEY'
    | 'UNBALANCED_TEX'
    | 'INVALID_MEDIA';
  message: string;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks `$` / `$$` / `\(...\)` / `\[...\]` balance while ignoring common monetary notations
 * (`Rp 50.000`, `Rp5000`, `$100`, `$ 25.50`, `US$10`).
 */
export function hasUnbalancedTexDelimiters(raw: string): boolean {
  if (!raw) return false;
  // Strip currency literals like "$100", "$ 25.00", "US$50" before counting math `$`.
  const scrubbed = raw
    .replace(/\\[$()[\]]/g, '')
    .replace(/\bUS\$\s*\d[\d.,]*/gi, '')
    .replace(/(^|[\s(])\$(?=\s*\d[\d.,]*(?:$|[\s).,;?!<]))/g, '$1CURRENCY');

  const dblCount = (scrubbed.match(/\$\$/g) ?? []).length;
  if (dblCount % 2 !== 0) return true;

  const singleDollarSrc = scrubbed.replace(/\$\$/g, '');
  const singleCount = (singleDollarSrc.match(/\$/g) ?? []).length;
  if (singleCount % 2 !== 0) return true;

  const openParen = (raw.match(/\\\(/g) ?? []).length;
  const closeParen = (raw.match(/\\\)/g) ?? []).length;
  if (openParen !== closeParen) return true;

  const openBracket = (raw.match(/\\\[/g) ?? []).length;
  const closeBracket = (raw.match(/\\\]/g) ?? []).length;
  return openBracket !== closeBracket;
}

/**
 * FD-GRU-06: Deterministic non-AI structural & formatting quality checks for Bank Soal.
 */
export function evaluateQuestionQuality(q: QuestionQualityCheckInput): QuestionQualityFinding[] {
  const findings: QuestionQualityFinding[] = [];
  const hasMediaTag = /data-mas-media-(?:key|thumb|mobile|full)=/i.test(q.pertanyaan_html) || (q.media_keys?.length ?? 0) > 0;
  const stemText = stripTags(q.pertanyaan_html);
  if (!stemText && !hasMediaTag) {
    findings.push({
      id_soal: q.id_soal,
      severity: 'error',
      code: 'EMPTY_STEM',
      message: `${q.id_soal}: Teks pertanyaan masih kosong tanpa ilustrasi gambar.`,
    });
  }

  const optMap: Record<'A' | 'B' | 'C' | 'D' | 'E', string> = {
    A: stripTags(q.opsi_a),
    B: stripTags(q.opsi_b),
    C: stripTags(q.opsi_c),
    D: stripTags(q.opsi_d),
    E: stripTags(q.opsi_e),
  };

  if (q.jenis_soal === 'PG' || q.jenis_soal === 'PGK') {
    const emptyCore = (['A', 'B', 'C', 'D'] as const).filter(
      (letter) => !optMap[letter] && !/data-mas-media-key=/i.test(q[`opsi_${letter.toLowerCase()}` as keyof QuestionQualityCheckInput] as string)
    );
    if (emptyCore.length > 0) {
      findings.push({
        id_soal: q.id_soal,
        severity: 'warning',
        code: 'MISSING_OPTIONS',
        message: `${q.id_soal}: Opsi ${emptyCore.join(', ')} tampak kosong.`,
      });
    }

    const seenTexts = new Map<string, string>();
    for (const letter of ['A', 'B', 'C', 'D', 'E'] as const) {
      const norm = optMap[letter].toLowerCase();
      if (!norm) continue;
      const first = seenTexts.get(norm);
      if (first) {
        findings.push({
          id_soal: q.id_soal,
          severity: 'warning',
          code: 'DUPLICATE_OPTIONS',
          message: `${q.id_soal}: Opsi ${first} dan ${letter} memiliki teks identik.`,
        });
        break;
      }
      seenTexts.set(norm, letter);
    }

    const cleanKey = q.kunci_jawaban.trim().toUpperCase();
    if (q.jenis_soal === 'PG') {
      if (!/^[A-E]$/.test(cleanKey)) {
        findings.push({
          id_soal: q.id_soal,
          severity: 'error',
          code: 'INVALID_KEY',
          message: `${q.id_soal}: Kunci jawaban PG harus tepat 1 huruf (A–E).`,
        });
      } else if (
        !optMap[cleanKey as 'A' | 'B' | 'C' | 'D' | 'E'] &&
        !/data-mas-media-key=/i.test(String(q[`opsi_${cleanKey.toLowerCase()}` as keyof QuestionQualityCheckInput] ?? ''))
      ) {
        findings.push({
          id_soal: q.id_soal,
          severity: 'error',
          code: 'INVALID_KEY',
          message: `${q.id_soal}: Kunci jawaban "${cleanKey}" menunjuk ke opsi kosong.`,
        });
      }
    } else {
      const parts = cleanKey
        .split(/[^A-E]+/)
        .map((x) => x.trim())
        .filter((x) => /^[A-E]$/.test(x));
      if (parts.length < 2) {
        findings.push({
          id_soal: q.id_soal,
          severity: 'warning',
          code: 'INVALID_KEY',
          message: `${q.id_soal}: Soal PGK idealnya memiliki minimal 2 pilihan benar (atau ubah ke PG bila 1 kunci).`,
        });
      }
    }
  } else if (q.jenis_soal === 'BS') {
    const cleanBs = q.kunci_jawaban
      .trim()
      .toUpperCase()
      .split(/[;|,\s]+/)
      .filter((x) => x === 'B' || x === 'S' || x === 'BENAR' || x === 'SALAH');
    if (cleanBs.length === 0) {
      findings.push({
        id_soal: q.id_soal,
        severity: 'error',
        code: 'INVALID_KEY',
        message: `${q.id_soal}: Kunci Benar/Salah belum valid (gunakan format seperti B;S;B).`,
      });
    }
  }

  for (const field of [q.pertanyaan_html, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e]) {
    if (hasUnbalancedTexDelimiters(field)) {
      findings.push({
        id_soal: q.id_soal,
        severity: 'warning',
        code: 'UNBALANCED_TEX',
        message: `${q.id_soal}: Pembatas rumus TeX ($ atau $$ atau \\(...\\)) tidak berpasangan.`,
      });
      break;
    }
  }

  for (const rawField of [q.pertanyaan_html, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e]) {
    if (/src=["']\s*data:image\//i.test(rawField)) {
      findings.push({
        id_soal: q.id_soal,
        severity: 'error',
        code: 'INVALID_MEDIA',
        message: `${q.id_soal}: Mengandung gambar inline base64; unggah gambar lewat penyimpanan media privat.`,
      });
      break;
    }
  }

  if ((q.media_keys ?? []).some((k) => !k.startsWith('packages/'))) {
    findings.push({
      id_soal: q.id_soal,
      severity: 'error',
      code: 'INVALID_MEDIA',
      message: `${q.id_soal}: Terdapat kunci media tidak valid (harus berawalan packages/).`,
    });
  }

  return findings;
}

export function evaluatePackageQuality(questions: readonly QuestionQualityCheckInput[]): QuestionQualityFinding[] {
  const out: QuestionQualityFinding[] = [];
  for (const q of questions) {
    if (q.status === 'NONAKTIF') continue;
    out.push(...evaluateQuestionQuality(q));
  }
  return out;
}
