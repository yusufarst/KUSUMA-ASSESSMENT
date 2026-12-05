/**
 * SL6 Smart Import — Universal School Word/Excel template (owner-approved):
 *
 *   | No | Jenis     | Isi                         | Jawaban |
 *   |    | SOAL PG   | <question body, images, ...> |         |
 *   |    | JAWABAN   | <option A>                  | 1       |
 *   |    | JAWABAN   | <option B>                  | 0       |
 *   |    | SOAL BS   | <question body>             |         |
 *   |    | PERNYATAAN| <statement 1>               | 1       |   (1 = Benar, 0 = Salah)
 *
 * Rules (binding): explicit types SOAL PG / SOAL PGK / SOAL BS; JAWABAN rows for PG/PGK, PERNYATAAN rows for BS;
 * markers are exactly 1 or 0; a MISSING marker never becomes 0 (it is a blocking repair item). Legacy rows typed
 * only "SOAL" (the school's existing documents) are classified deterministically from the markers and always
 * reported for review. Scoring semantics are NOT invented here: PG = exactly one key, PGK = two or more keys
 * (a single-key PGK follows the approved PGK->PG conversion policy), BS = one B/S key per statement.
 *
 * This module is pure (no DOM, no I/O) so it is shared by the DOCX and XLSX readers and by tests.
 */

const NBSP_G = new RegExp(String.fromCharCode(160), 'g');

export type SchoolQuestionType = 'PG' | 'PGK' | 'BS';
export type SchoolMarker = '1' | '0' | 'MISSING' | 'INVALID';
export type SchoolIssueSeverity = 'BLOCKING' | 'WARNING';
export type SchoolIssueField =
  | 'JENIS'
  | 'STEM'
  | 'KUNCI'
  | 'STRUKTUR'
  | 'OPSI_A'
  | 'OPSI_B'
  | 'OPSI_C'
  | 'OPSI_D'
  | 'OPSI_E';

export interface SchoolTemplateIssue {
  code: string;
  field: SchoolIssueField;
  severity: SchoolIssueSeverity;
  message: string;
}

export interface SchoolTemplateRowInput {
  /** 1-based row number in the source table (header = 1). */
  rowNumber: number;
  no: string;
  jenis: string;
  /** Sanitizable HTML (DOCX) or escaped text (XLSX) of the Isi cell. */
  isiHtml: string;
  jawaban: string;
}

export interface SchoolTemplateOption {
  html: string;
  marker: SchoolMarker;
  rawMarker: string;
  rowNumber: number;
}

export interface SchoolTemplateQuestion {
  sourceRowNumber: number;
  displayNumber: number;
  declaredType: SchoolQuestionType | null;
  resolvedType: SchoolQuestionType;
  typeInferredFromLegacy: boolean;
  normalizedFromSingleKeyPgk: boolean;
  stemHtml: string;
  options: SchoolTemplateOption[];
  kunci: string;
  poin: number;
  issues: SchoolTemplateIssue[];
}

export interface SchoolTemplateParseResult {
  questions: SchoolTemplateQuestion[];
  notes: string[];
}

export const SCHOOL_TEMPLATE_HEADERS = ['No', 'Jenis', 'Isi', 'Jawaban'] as const;
export const SCHOOL_TEMPLATE_MAX_OPTIONS = 5;
export const SCHOOL_TEMPLATE_MAX_QUESTIONS = 500;
const LETTERS = ['A', 'B', 'C', 'D', 'E'] as const;

function norm(value: string): string {
  return String(value ?? '')
    .replace(NBSP_G, ' ')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

/** Header tolerance: "No"/"Nomor", "Jenis"/"Tipe", "Isi"/"Isi Soal", "Jawaban"/"Kunci". */
export function isSchoolTemplateHeader(cells: readonly string[]): boolean {
  if (cells.length < 4) return false;
  const [a, b, c, d] = cells.slice(0, 4).map(norm);
  return (
    /^(NO|NOMOR|NOSOAL)$/.test(a ?? '') &&
    /^(JENIS|TIPE|JENISBARIS)$/.test(b ?? '') &&
    /^(ISI|ISISOAL|KONTEN|ISIBARIS)$/.test(c ?? '') &&
    /^(JAWABAN|KUNCI|KUNCIJAWABAN|PENANDA)$/.test(d ?? '')
  );
}

type RowKind =
  | { kind: 'QUESTION'; declared: SchoolQuestionType | null }
  | { kind: 'OPTION' }
  | { kind: 'STATEMENT' }
  | { kind: 'HEADER' }
  | { kind: 'EMPTY_TYPE' }
  | { kind: 'UNKNOWN'; raw: string };

export function classifySchoolRowType(jenis: string): RowKind {
  const n = norm(jenis);
  if (!n) return { kind: 'EMPTY_TYPE' };
  if (n === 'JENIS' || n === 'TIPE') return { kind: 'HEADER' };
  if (n === 'SOALPG' || n === 'SOALPILIHANGANDA') return { kind: 'QUESTION', declared: 'PG' };
  if (n === 'SOALPGK' || n === 'SOALPGKOMPLEKS' || n === 'SOALPILIHANGANDAKOMPLEKS') return { kind: 'QUESTION', declared: 'PGK' };
  if (n === 'SOALBS' || n === 'SOALBENARSALAH') return { kind: 'QUESTION', declared: 'BS' };
  if (n === 'SOAL') return { kind: 'QUESTION', declared: null };
  if (n === 'JAWABAN' || n === 'OPSI' || n === 'PILIHAN' || n === 'PILIHANJAWABAN') return { kind: 'OPTION' };
  if (n === 'PERNYATAAN') return { kind: 'STATEMENT' };
  return { kind: 'UNKNOWN', raw: String(jenis).trim().slice(0, 40) };
}

export function parseSchoolMarker(raw: string): SchoolMarker {
  const t = String(raw ?? '').replace(NBSP_G, ' ').trim();
  if (t === '') return 'MISSING';
  if (t === '1') return '1';
  if (t === '0') return '0';
  return 'INVALID';
}

/** True when an HTML fragment carries visible content (text, image, formula or table). */
export function htmlHasContent(html: string): boolean {
  if (/<(img|math|table|svg)\b/i.test(html)) return true;
  return (
    html
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, '').replace(NBSP_G, '')
      .trim() !== ''
  );
}

interface Accumulator {
  rowNumber: number;
  displayNumber: number;
  declared: SchoolQuestionType | null;
  stemParts: string[];
  options: SchoolTemplateOption[];
  sawStatementRows: boolean;
  sawOptionRows: boolean;
  rawPoin: string;
  structuralIssues: SchoolTemplateIssue[];
}

function optionField(index: number): SchoolIssueField {
  return (['OPSI_A', 'OPSI_B', 'OPSI_C', 'OPSI_D', 'OPSI_E'] as const)[Math.min(index, 4)]!;
}

function optionLabel(type: SchoolQuestionType, index: number): string {
  return type === 'BS' ? `pernyataan ${index + 1}` : `opsi ${LETTERS[index] ?? String(index + 1)}`;
}

function finalize(acc: Accumulator): SchoolTemplateQuestion {
  const issues: SchoolTemplateIssue[] = [...acc.structuralIssues];
  const stemHtml = acc.stemParts.join('\n').trim();
  const ones = acc.options.filter((o) => o.marker === '1').length;

  let resolvedType: SchoolQuestionType;
  let inferred = false;
  if (acc.declared) {
    resolvedType = acc.declared;
  } else {
    inferred = true;
    resolvedType = acc.sawStatementRows && !acc.sawOptionRows ? 'BS' : ones >= 2 ? 'PGK' : 'PG';
    issues.push({
      code: 'TYPE_INFERRED_FROM_LEGACY',
      field: 'JENIS',
      severity: 'WARNING',
      message: `Jenis tertulis "SOAL" (format lama) dibaca sebagai ${resolvedType}${
        resolvedType === 'BS' ? ' karena memakai baris PERNYATAAN' : ones >= 2 ? ' karena ada lebih dari satu jawaban bertanda 1' : ' karena tepat satu jawaban bertanda 1'
      }. Periksa, lalu tulis "SOAL ${resolvedType}" pada dokumen berikutnya.`,
    });
  }

  if (resolvedType === 'BS' && acc.sawOptionRows) {
    issues.push({
      code: 'BS_USES_JAWABAN_ROWS',
      field: 'STRUKTUR',
      severity: 'WARNING',
      message: 'Soal BS sebaiknya memakai baris PERNYATAAN; baris JAWABAN dibaca sebagai pernyataan.',
    });
  }
  if (resolvedType !== 'BS' && acc.sawStatementRows) {
    issues.push({
      code: 'ROW_KIND_MISMATCH',
      field: 'STRUKTUR',
      severity: 'BLOCKING',
      message: `Baris PERNYATAAN hanya untuk SOAL BS, tetapi soal ini ${resolvedType}. Ganti jenis soal atau ubah baris menjadi JAWABAN.`,
    });
  }

  if (!htmlHasContent(stemHtml)) {
    issues.push({ code: 'STEM_EMPTY', field: 'STEM', severity: 'BLOCKING', message: 'Isi soal kosong.' });
  }

  const minOptions = resolvedType === 'BS' ? 1 : 2;
  if (acc.options.length < minOptions) {
    issues.push({
      code: 'OPTIONS_INCOMPLETE',
      field: 'STRUKTUR',
      severity: 'BLOCKING',
      message:
        resolvedType === 'BS'
          ? 'Pernyataan Benar/Salah belum ada (minimal 1 baris PERNYATAAN).'
          : 'Pilihan jawaban belum lengkap (minimal 2 baris JAWABAN).',
    });
  }
  if (acc.options.length > SCHOOL_TEMPLATE_MAX_OPTIONS) {
    issues.push({
      code: 'TOO_MANY_OPTIONS',
      field: 'STRUKTUR',
      severity: 'BLOCKING',
      message: `Maksimal ${SCHOOL_TEMPLATE_MAX_OPTIONS} ${resolvedType === 'BS' ? 'pernyataan' : 'pilihan (A–E)'}; baris ke-6 dan seterusnya belum disimpan.`,
    });
  }

  const kept = acc.options.slice(0, SCHOOL_TEMPLATE_MAX_OPTIONS);
  kept.forEach((opt, i) => {
    const label = optionLabel(resolvedType, i);
    if (!htmlHasContent(opt.html)) {
      issues.push({ code: 'OPTION_EMPTY', field: optionField(i), severity: 'BLOCKING', message: `Isi ${label} kosong.` });
    }
    if (opt.marker === 'MISSING') {
      issues.push({
        code: 'MARKER_MISSING',
        field: optionField(i),
        severity: 'BLOCKING',
        message: `Penanda jawaban ${label} belum diisi (isi 1 atau 0 pada kolom Jawaban).`,
      });
    } else if (opt.marker === 'INVALID') {
      issues.push({
        code: 'MARKER_INVALID',
        field: optionField(i),
        severity: 'BLOCKING',
        message: `Penanda jawaban ${label} tidak valid ("${opt.rawMarker.slice(0, 12)}"); gunakan 1 atau 0.`,
      });
    }
  });

  let kunci = '';
  let normalizedFromSingleKeyPgk = false;
  const keptOnes = kept.filter((o) => o.marker === '1').length;
  if (resolvedType === 'BS') {
    kunci = kept.map((o) => (o.marker === '1' ? 'B' : o.marker === '0' ? 'S' : '?')).join(', ');
  } else {
    const keyLetters = kept.map((o, i) => (o.marker === '1' ? LETTERS[i]! : null)).filter((x): x is (typeof LETTERS)[number] => Boolean(x));
    if (keptOnes === 0) {
      issues.push({
        code: 'KEY_MISSING',
        field: 'KUNCI',
        severity: 'BLOCKING',
        message: 'Kunci jawaban belum diisi (belum ada pilihan bertanda 1).',
      });
    } else if (resolvedType === 'PG' && keptOnes > 1) {
      issues.push({
        code: 'PG_MULTIPLE_KEYS',
        field: 'KUNCI',
        severity: 'BLOCKING',
        message: 'Soal PG harus tepat satu jawaban benar. Perbaiki penanda, atau ubah jenis menjadi PGK bila memang lebih dari satu.',
      });
    } else if (resolvedType === 'PGK' && keptOnes === 1) {
      resolvedType = 'PG';
      normalizedFromSingleKeyPgk = true;
      issues.push({
        code: 'PGK_SINGLE_KEY_TO_PG',
        field: 'JENIS',
        severity: 'WARNING',
        message: 'Soal PGK hanya memiliki satu jawaban benar; sesuai kebijakan yang disetujui, soal disimpan sebagai PG.',
      });
    }
    kunci = keyLetters.join(', ');
  }

  const poinNum = Number.parseFloat(acc.rawPoin.replace(',', '.'));
  const poin = Number.isFinite(poinNum) && poinNum > 0 && poinNum <= 100 ? poinNum : 1;

  return {
    sourceRowNumber: acc.rowNumber,
    displayNumber: acc.displayNumber,
    declaredType: acc.declared,
    resolvedType,
    typeInferredFromLegacy: inferred,
    normalizedFromSingleKeyPgk,
    stemHtml,
    options: kept,
    kunci,
    poin,
    issues,
  };
}

/**
 * Converts template rows (header excluded) into questions. Never drops content silently: orphan rows, unknown
 * types and rows beyond limits are reported in `notes` and/or as blocking issues.
 */
export function parseSchoolTemplateRows(rows: readonly SchoolTemplateRowInput[]): SchoolTemplateParseResult {
  const questions: SchoolTemplateQuestion[] = [];
  const notes: string[] = [];
  let acc: Accumulator | null = null;
  let lastTarget: 'STEM' | 'OPTION' | null = null;
  let questionCount = 0;

  const flush = () => {
    if (acc) questions.push(finalize(acc));
    acc = null;
    lastTarget = null;
  };

  for (const row of rows) {
    const kind = classifySchoolRowType(row.jenis);
    const hasIsi = htmlHasContent(row.isiHtml);
    const hasMarker = String(row.jawaban ?? '').trim() !== '';
    if (kind.kind === 'HEADER') continue;
    if (kind.kind === 'EMPTY_TYPE' && !hasIsi && !hasMarker) continue;

    if (kind.kind === 'QUESTION') {
      flush();
      questionCount += 1;
      if (questionCount > SCHOOL_TEMPLATE_MAX_QUESTIONS) {
        notes.push(`Dokumen melebihi ${SCHOOL_TEMPLATE_MAX_QUESTIONS} soal; baris ${row.rowNumber} dan seterusnya tidak diproses. Pecah dokumen menjadi beberapa berkas.`);
        break;
      }
      const noDigits = /^\s*(\d{1,4})\s*[.)]?\s*$/.exec(row.no ?? '');
      acc = {
        rowNumber: row.rowNumber,
        displayNumber: noDigits ? Number.parseInt(noDigits[1]!, 10) : questionCount,
        declared: kind.declared,
        stemParts: row.isiHtml.trim() ? [row.isiHtml.trim()] : [],
        options: [],
        sawStatementRows: false,
        sawOptionRows: false,
        rawPoin: '',
        structuralIssues: [],
      };
      lastTarget = 'STEM';
      const marker = String(row.jawaban ?? '').trim();
      if (marker) {
        if (/^\d+([.,]\d+)?$/.test(marker)) {
          acc.rawPoin = marker;
        } else {
          acc.structuralIssues.push({
            code: 'QUESTION_ROW_MARKER_IGNORED',
            field: 'STRUKTUR',
            severity: 'WARNING',
            message: `Kolom Jawaban pada baris SOAL berisi "${marker.slice(0, 12)}" dan diabaikan (kolom ini hanya untuk baris JAWABAN/PERNYATAAN).`,
          });
        }
      }
      continue;
    }

    const current: Accumulator | null = acc;
    if (!current) {
      notes.push(`Baris ${row.rowNumber} (${String(row.jenis).trim() || 'tanpa jenis'}) muncul sebelum baris SOAL mana pun sehingga belum dimasukkan. Tambahkan baris SOAL di atasnya.`);
      continue;
    }

    if (kind.kind === 'OPTION' || kind.kind === 'STATEMENT') {
      if (kind.kind === 'OPTION') current.sawOptionRows = true;
      else current.sawStatementRows = true;
      current.options.push({
        html: row.isiHtml.trim(),
        marker: parseSchoolMarker(row.jawaban),
        rawMarker: String(row.jawaban ?? '').trim(),
        rowNumber: row.rowNumber,
      });
      lastTarget = 'OPTION';
      continue;
    }

    if (kind.kind === 'EMPTY_TYPE') {
      // Continuation of the previous block (e.g. a long stem split across rows) — kept, never discarded.
      if (lastTarget === 'OPTION' && current.options.length > 0) {
        const last = current.options[current.options.length - 1]!;
        last.html = `${last.html}\n${row.isiHtml.trim()}`.trim();
        if (hasMarker && last.marker === 'MISSING') {
          last.marker = parseSchoolMarker(row.jawaban);
          last.rawMarker = String(row.jawaban).trim();
        }
      } else {
        current.stemParts.push(row.isiHtml.trim());
      }
      current.structuralIssues.push({
        code: 'ROW_WITHOUT_TYPE_MERGED',
        field: 'STRUKTUR',
        severity: 'WARNING',
        message: `Baris ${row.rowNumber} tanpa Jenis digabungkan ke ${lastTarget === 'OPTION' ? 'pilihan sebelumnya' : 'isi soal'}. Periksa hasilnya.`,
      });
      continue;
    }

    current.structuralIssues.push({
      code: 'ROW_TYPE_UNKNOWN',
      field: 'STRUKTUR',
      severity: 'BLOCKING',
      message: `Baris ${row.rowNumber}: Jenis "${kind.kind === 'UNKNOWN' ? kind.raw : ''}" tidak dikenal (gunakan SOAL PG, SOAL PGK, SOAL BS, JAWABAN, atau PERNYATAAN). Isinya belum dimasukkan.`,
    });
  }
  flush();
  return { questions, notes };
}

/** Maps a parsed question to the five option/statement columns used by the bank-soal schema. */
export function toQuestionColumns(q: SchoolTemplateQuestion): {
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
} {
  const o = q.options.map((x) => x.html);
  return { opsi_a: o[0] ?? '', opsi_b: o[1] ?? '', opsi_c: o[2] ?? '', opsi_d: o[3] ?? '', opsi_e: o[4] ?? '' };
}
