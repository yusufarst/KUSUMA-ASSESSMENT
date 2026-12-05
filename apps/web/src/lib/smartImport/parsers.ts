import {
  normalizeQuestionContentHtml,
  normalizeQuestionTypeClient,
  type DetectedUnsupportedMedia,
} from '@/lib/questionSanitizer';
import { recomputeSmartImportRows } from '@/lib/smartImport/diagnostics';
import {
  extractAndReplaceDocxOmml,
  restoreMathMlPlaceholders,
} from '@/lib/smartImport/ommlToMathMl';
import {
  UNREADABLE_IMAGE_MARKER_PREFIX,
  assertSafeOfficeArchive,
  countExternalRelationships,
  describeMalformedXml,
  markUnsupportedWordObjects,
} from '@/lib/smartImport/docxSafety';
import {
  isSchoolTemplateHeader,
  parseSchoolTemplateRows,
  toQuestionColumns,
  type SchoolTemplateIssue,
  type SchoolTemplateRowInput,
} from '@/lib/smartImport/schoolTemplate';

async function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('Gagal membaca isi berkas biner.'));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Response(blob).arrayBuffer();
}

async function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('Gagal membaca isi berkas teks.'));
      reader.readAsText(blob);
    });
  }
  return new Response(blob).text();
}
import type {
  SmartImportCandidateRow,
  SmartImportFormat,
  SmartImportParseResult,
  SmartImportProgress,
} from '@/lib/smartImport/types';
import type { QuestionType } from '@/types/domain';

export interface ParseSmartImportOptions {
  file: File;
  formatOverride?: SmartImportFormat;
  existingQuestionIds?: string[];
  startingOrder?: number;
  signal?: AbortSignal;
  onProgress?: (progress: SmartImportProgress) => void;
}

async function yieldToMainThread(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Proses impor dibatalkan oleh pengguna.', 'AbortError');
  }
  const nav = globalThis as unknown as {
    scheduler?: { yield?: () => Promise<void> };
  };
  if (typeof nav.scheduler?.yield === 'function') {
    await nav.scheduler.yield();
  } else {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  if (signal?.aborted) {
    throw new DOMException('Proses impor dibatalkan oleh pengguna.', 'AbortError');
  }
}

export function detectImportFormatFromFileName(fileName: string): SmartImportFormat | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith('.docx')) return 'DOCX';
  if (lower.endsWith('.xlsx')) return 'XLSX';
  if (lower.endsWith('.csv')) return 'CSV';
  if (lower.endsWith('.txt')) return 'TXT';
  return null;
}

function escapeHtmlBasic(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function normalizeHeaderToken(cell: unknown): string {
  return String(cell ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function toSafeNumber(val: unknown, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const parsed = Number.parseFloat(String(val ?? '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : fallback;
}

interface RawParsedQuestion {
  sourceRowNumber: number;
  id_soal: string;
  jenis_soal: string;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  extraMedia?: DetectedUnsupportedMedia[];
  rawWarnings?: string[];
  /** SL6 universal school template facts (No | Jenis | Isi | Jawaban). */
  schoolTemplate?: {
    displayNumber: number;
    issues: SchoolTemplateIssue[];
    optionCount: number;
    normalizedFromSingleKeyPgk: boolean;
  };
}

const QUARANTINED_IMG_RE = /<img\b[^>]*src=["']mas-quarantined-docx:\/\/image-(\d+)[^"']*["'][^>]*>/gi;

/** Keeps an unreadable embedded image visible as a repair marker at its exact position (never dropped silently). */
function markUnreadableImages(html: string): string {
  return html.replace(QUARANTINED_IMG_RE, (_m, n: string) => ` ${UNREADABLE_IMAGE_MARKER_PREFIX}: gambar #${n}] `);
}

function schoolQuestionsToRawRows(
  questions: ReturnType<typeof parseSchoolTemplateRows>['questions']
): RawParsedQuestion[] {
  return questions.map((q) => ({
    sourceRowNumber: q.sourceRowNumber,
    id_soal: `Q${String(q.displayNumber).padStart(2, '0')}`,
    jenis_soal: q.resolvedType,
    pertanyaan_html: q.stemHtml,
    ...toQuestionColumns(q),
    kunci_jawaban: q.kunci,
    poin: q.poin,
    status: 'AKTIF' as const,
    schoolTemplate: {
      displayNumber: q.displayNumber,
      issues: q.issues,
      optionCount: q.options.length,
      normalizedFromSingleKeyPgk: q.normalizedFromSingleKeyPgk,
    },
  }));
}

function escapeCellText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br>');
}

const HEADER_ALIASES: Record<string, string[]> = {
  id_soal: ['id_soal', 'id', 'kode_soal', 'kode', 'no_soal', 'nomor', 'no'],
  jenis_soal: ['jenis_soal', 'jenis', 'tipe_soal', 'tipe', 'type', 'bentuk'],
  pertanyaan_html: ['pertanyaan_html', 'pertanyaan', 'soal', 'isi_soal', 'teks_soal', 'question', 'stem'],
  opsi_a: ['opsi_a', 'a', 'pilihan_a', 'pernyataan_1', 'p1', 'option_a'],
  opsi_b: ['opsi_b', 'b', 'pilihan_b', 'pernyataan_2', 'p2', 'option_b'],
  opsi_c: ['opsi_c', 'c', 'pilihan_c', 'pernyataan_3', 'p3', 'option_c'],
  opsi_d: ['opsi_d', 'd', 'pilihan_d', 'pernyataan_4', 'p4', 'option_d'],
  opsi_e: ['opsi_e', 'e', 'pilihan_e', 'pernyataan_5', 'p5', 'option_e'],
  kunci_jawaban: ['kunci_jawaban', 'kunci', 'jawaban', 'answer_key', 'answer', 'key'],
  poin: ['poin', 'bobot', 'skor', 'nilai', 'weight', 'points'],
  status: ['status', 'aktif'],
};

function findHeaderColumnMap(headerRow: unknown[]): Map<string, number> | null {
  const normCells = headerRow.map(normalizeHeaderToken);
  const map = new Map<string, number>();

  for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = normCells.findIndex((tok) => aliases.includes(tok));
    if (idx >= 0) {
      map.set(canonical, idx);
    }
  }

  // Must match at least question text + key or id to qualify as explicit header
  if (
    map.has('pertanyaan_html') &&
    (map.has('kunci_jawaban') || map.has('id_soal') || map.has('opsi_a'))
  ) {
    return map;
  }
  return null;
}

function mapTabularRowsToRawQuestions(matrix: unknown[][]): {
  rawRows: RawParsedQuestion[];
  headerUsed: boolean;
} {
  if (matrix.length === 0) return { rawRows: [], headerUsed: false };

  let headerIdx = -1;
  let colMap: Map<string, number> | null = null;
  for (let r = 0; r < Math.min(3, matrix.length); r += 1) {
    const found = findHeaderColumnMap(matrix[r] ?? []);
    if (found) {
      headerIdx = r;
      colMap = found;
      break;
    }
  }

  const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
  const rawRows: RawParsedQuestion[] = [];

  for (let r = startRow; r < matrix.length; r += 1) {
    const row = matrix[r] ?? [];
    const hasAnyNonEmpty = row.some((cell) => String(cell ?? '').trim() !== '');
    if (!hasAnyNonEmpty) continue;

    const getCell = (field: string, fallbackIdx: number): string => {
      const idx = colMap ? (colMap.get(field) ?? -1) : fallbackIdx;
      if (idx < 0 || idx >= row.length) return '';
      const val = row[idx];
      return val === null || val === undefined ? '' : String(val).trim();
    };

    const rawId = getCell('id_soal', 0) || `Q${String(rawRows.length + 1).padStart(2, '0')}`;
    const rawJenis = getCell('jenis_soal', 1) || 'PG';
    const rawStem = getCell('pertanyaan_html', 2);
    const rawA = getCell('opsi_a', 3);
    const rawB = getCell('opsi_b', 4);
    const rawC = getCell('opsi_c', 5);
    const rawD = getCell('opsi_d', 6);
    const rawE = getCell('opsi_e', 7);
    const rawKey = getCell('kunci_jawaban', 8);
    const rawPoin = toSafeNumber(getCell('poin', 9), 1);
    const rawStatus = getCell('status', 10).toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';

    // Preserve plain newlines inside paragraph tags if rawStem lacks block HTML
    const stemHtml = /<[a-z]/i.test(rawStem)
      ? rawStem
      : rawStem
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .map((l) => `<p>${escapeHtmlBasic(l.trim())}</p>`)
          .join('');

    rawRows.push({
      sourceRowNumber: r + 1,
      id_soal: rawId,
      jenis_soal: rawJenis,
      pertanyaan_html: stemHtml || `<p>${escapeHtmlBasic(rawStem)}</p>`,
      opsi_a: rawA,
      opsi_b: rawB,
      opsi_c: rawC,
      opsi_d: rawD,
      opsi_e: rawE,
      kunci_jawaban: rawKey,
      poin: rawPoin > 0 ? rawPoin : 1,
      status: rawStatus,
    });
  }

  return { rawRows, headerUsed: Boolean(colMap) };
}

/**
 * RFC-4180 state-machine CSV parser supporting `,`, `;`, and `\t` delimiters,
 * UTF-8 BOM, double-quote escaping `""`, and multiline cells.
 */
export function parseCsvToMatrix(csvText: string): string[][] {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return [];

  // Auto-detect delimiter from first non-empty line outside quotes
  let delimiter: ',' | ';' | '\t' = ',';
  const firstLine = cleaned.split(/\r?\n/)[0] ?? '';
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;
  if (tabCount > commaCount && tabCount > semiCount) delimiter = '\t';
  else if (semiCount > commaCount) delimiter = ';';

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * Parses structured or classic numbered TXT question formats.
 */
export function parseTxtToRawQuestions(txtText: string): RawParsedQuestion[] {
  const cleaned = txtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  // Check if explicit separator `---` or `===` is used
  const hasExplicitDivider = /^---+$|^===$/m.test(cleaned);
  let blocks: string[];
  if (hasExplicitDivider) {
    blocks = cleaned
      .split(/\n\s*(?:---+|===+)\s*\n/)
      .map((b) => b.trim())
      .filter(Boolean);
  } else {
    // Split on `ID:` or numbered `1. ` lines when preceded by blank line or start of text
    blocks = cleaned
      .split(/\n(?=(?:ID\s*:|\d+[.)]\s+))/i)
      .map((b) => b.trim())
      .filter(Boolean);
  }

  const out: RawParsedQuestion[] = [];
  blocks.forEach((block, idx) => {
    const lines = block.split('\n').map((l) => l.trimEnd());
    let idSoal = `Q${String(idx + 1).padStart(2, '0')}`;
    let jenis = 'PG';
    let kunci = '';
    let poin = 1;
    let status: 'AKTIF' | 'NONAKTIF' = 'AKTIF';
    const stemLines: string[] = [];
    const options: Record<'A' | 'B' | 'C' | 'D' | 'E', string> = {
      A: '',
      B: '',
      C: '',
      D: '',
      E: '',
    };
    let activeOpt: 'A' | 'B' | 'C' | 'D' | 'E' | null = null;
    let inStemField = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      const idMatch = line.match(/^(?:ID(?:_SOAL)?|KODE)\s*[:=]\s*(.+)$/i);
      if (idMatch) {
        idSoal = idMatch[1]!.trim();
        activeOpt = null;
        inStemField = false;
        continue;
      }
      const jenisMatch = line.match(/^(?:JENIS(?:_SOAL)?|TIPE)\s*[:=]\s*(.+)$/i);
      if (jenisMatch) {
        jenis = jenisMatch[1]!.trim();
        activeOpt = null;
        inStemField = false;
        continue;
      }
      const keyMatch = line.match(/^(?:KUNCI(?:_JAWABAN)?|JAWABAN|KEY)\s*[:=]\s*(.+)$/i);
      if (keyMatch) {
        kunci = keyMatch[1]!.trim();
        activeOpt = null;
        inStemField = false;
        continue;
      }
      const poinMatch = line.match(/^(?:POIN|BOBOT|SKOR)\s*[:=]\s*(.+)$/i);
      if (poinMatch) {
        poin = toSafeNumber(poinMatch[1], 1);
        activeOpt = null;
        inStemField = false;
        continue;
      }
      const statusMatch = line.match(/^STATUS\s*[:=]\s*(AKTIF|NONAKTIF)$/i);
      if (statusMatch) {
        status = statusMatch[1]!.toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';
        activeOpt = null;
        continue;
      }
      const soalMatch = line.match(/^(?:SOAL|PERTANYAAN)\s*[:=]\s*(.*)$/i);
      if (soalMatch) {
        if (soalMatch[1]?.trim()) stemLines.push(soalMatch[1].trim());
        inStemField = true;
        activeOpt = null;
        continue;
      }

      const optMatch = line.match(/^([A-E])[.)\]:-]\s+(.+)$/i);
      if (optMatch) {
        const letter = optMatch[1]!.toUpperCase() as 'A' | 'B' | 'C' | 'D' | 'E';
        options[letter] = optMatch[2]!.trim();
        activeOpt = letter;
        inStemField = false;
        continue;
      }

      // First numbered stem e.g. "1. Berapakah hasil [PG] ..."
      if (stemLines.length === 0 && !inStemField) {
        const numbered = line.match(/^(\d+)[.)]\s*(.+)$/);
        if (numbered) {
          let text = numbered[2]!.trim();
          const tagType = text.match(/\[(PGK?|BS)\]/i);
          if (tagType) {
            jenis = tagType[1]!.toUpperCase();
            text = text.replace(/\[(PGK?|BS)\]/i, '').trim();
          }
          stemLines.push(text);
          continue;
        }
      }

      if (activeOpt) {
        options[activeOpt] = `${options[activeOpt]} ${line}`.trim();
      } else {
        stemLines.push(line);
      }
    }

    const stemHtml = stemLines
      .map((l) => (/<[a-z]/i.test(l) ? l : `<p>${escapeHtmlBasic(l)}</p>`))
      .join('');

    if (stemHtml || options.A || kunci) {
      out.push({
        sourceRowNumber: idx + 1,
        id_soal: idSoal,
        jenis_soal: jenis,
        pertanyaan_html: stemHtml,
        opsi_a: options.A,
        opsi_b: options.B,
        opsi_c: options.C,
        opsi_d: options.D,
        opsi_e: options.E,
        kunci_jawaban: kunci,
        poin: poin > 0 ? poin : 1,
        status,
      });
    }
  });

  return out;
}

function splitRichCellStemAndOptions(cellElement: Element): {
  stemHtml: string;
  options: Record<'A' | 'B' | 'C' | 'D' | 'E', string>;
} {
  const options: Record<'A' | 'B' | 'C' | 'D' | 'E', string> = {
    A: '',
    B: '',
    C: '',
    D: '',
    E: '',
  };
  const stemParts: string[] = [];
  let currentOpt: 'A' | 'B' | 'C' | 'D' | 'E' | null = null;

  const nodes = Array.from(cellElement.children);
  const blocks = nodes.length > 0 ? nodes : [cellElement];

  for (const el of blocks) {
    const tagName = el.tagName.toLowerCase();
    // Preserve subtables directly as stem HTML unless empty
    if (tagName === 'table') {
      stemParts.push(el.outerHTML);
      currentOpt = null;
      continue;
    }

    if (tagName === 'ol' || tagName === 'ul') {
      const items = Array.from(el.children);
      let matchedAnyOption = false;
      for (const li of items) {
        const text = (li.textContent ?? '').trim();
        const optMatch = text.match(/^([A-E])[.)]\s+(.+)$/i);
        if (optMatch) {
          matchedAnyOption = true;
          const letter = optMatch[1]!.toUpperCase() as 'A' | 'B' | 'C' | 'D' | 'E';
          options[letter] = optMatch[2]!.trim();
        }
      }
      if (!matchedAnyOption) {
        stemParts.push(el.outerHTML);
      }
      continue;
    }

    const text = (el.textContent ?? '').trim();
    const optMatch = text.match(/^([A-E])[.)]\s+(.+)$/i);
    if (optMatch) {
      const letter = optMatch[1]!.toUpperCase() as 'A' | 'B' | 'C' | 'D' | 'E';
      // Extract inner text/HTML after option prefix `A. ` cleanly
      const strippedHtml = el.innerHTML
        .replace(/^\s*(?:<[^>]+>)*\s*[A-Ea-e][.)]\s*(?:<\/[^>]+>)*\s*/, '')
        .trim();
      options[letter] = strippedHtml || optMatch[2]!.trim();
      currentOpt = letter;
      continue;
    }

    if (currentOpt && text) {
      options[currentOpt] = `${options[currentOpt]} ${el.innerHTML}`.trim();
    } else if (el.innerHTML.trim() || text) {
      stemParts.push(tagName === 'td' || tagName === 'th' ? el.innerHTML : el.outerHTML);
    }
  }

  return {
    stemHtml: stemParts.join('\n').trim(),
    options,
  };
}

function parseDocxHtmlTablesAndParagraphs(html: string): {
  rawRows: RawParsedQuestion[];
  notes: string[];
  packageMetadata: import('./types').SmartImportPackageMetadata | null;
} {
  if (typeof DOMParser === 'undefined') {
    return {
      rawRows: [],
      notes: ['DOMParser tidak tersedia untuk mengurai HTML DOCX.'],
      packageMetadata: null,
    };
  }

  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const tables = Array.from(doc.body.children).filter(
    (el) => el.tagName.toLowerCase() === 'table'
  );
  const notes: string[] = [];
  const rawRows: RawParsedQuestion[] = [];
  let packageMetadata: import('./types').SmartImportPackageMetadata | null = null;

  // Process top-level question tables first (legacy V3.12 parity + tabular DOCX support)
  if (tables.length > 0) {
    for (let tIdx = 0; tIdx < tables.length; tIdx += 1) {
      const table = tables[tIdx]!;
      const trs = Array.from(
        table.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tr')
      );
      if (trs.length === 0) continue;

      const firstRowCells = Array.from(trs[0]!.children).map((c) =>
        (c.textContent ?? '').replace(/\s+/g, ' ').trim()
      );

      // SL6 universal school template: No | Jenis | Isi | Jawaban (explicit SOAL PG/PGK/BS, 1/0 markers).
      if (isSchoolTemplateHeader(firstRowCells)) {
        const inputs: SchoolTemplateRowInput[] = [];
        for (let r = 1; r < trs.length; r += 1) {
          const cells = Array.from(trs[r]!.children);
          const cellText = (i: number) => (cells[i]?.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (cells.length !== 4) {
            const anyText = cells.some((c) => (c.textContent ?? '').trim() !== '' || /<img\b/i.test(c.innerHTML));
            if (anyText) {
              notes.push(
                `Tabel #${tIdx + 1} baris ${r + 1} memiliki ${cells.length} kolom (seharusnya 4: No | Jenis | Isi | Jawaban); baris ini belum dimasukkan. Pisahkan sel yang tergabung lalu impor ulang, atau ketik baris tersebut di ruang perbaikan.`
              );
            }
            continue;
          }
          inputs.push({
            rowNumber: r + 1,
            no: cellText(0),
            jenis: cellText(1),
            isiHtml: markUnreadableImages(normalizeQuestionContentHtml(cells[2]!.innerHTML.trim())),
            jawaban: cellText(3),
          });
        }
        const parsedSchool = parseSchoolTemplateRows(inputs);
        rawRows.push(...schoolQuestionsToRawRows(parsedSchool.questions));
        notes.push(
          `Tabel #${tIdx + 1} dikenali sebagai Templat Soal KUSUMA ASSESSMENT (No | Jenis | Isi | Jawaban) dengan ${parsedSchool.questions.length} soal.`,
          ...parsedSchool.notes
        );
        continue;
      }

      if (
        firstRowCells.length === 2 &&
        /^(ATRIBUT_PAKET|METADATA_PAKET|KODE_PAKET)$/i.test(firstRowCells[0] ?? '')
      ) {
        const meta: import('./types').SmartImportPackageMetadata = {};
        for (let r = 0; r < trs.length; r += 1) {
          const cells = Array.from(trs[r]!.children);
          if (cells.length < 2) continue;
          const k = (cells[0]!.textContent ?? '').trim().toUpperCase();
          const v = (cells[1]!.textContent ?? '').trim();
          if (!v || k === 'ATRIBUT_PAKET' || k === 'METADATA_PAKET') continue;
          if (k === 'KODE_PAKET') meta.kode_paket = v;
          else if (k === 'NAMA_PAKET') meta.nama_paket = v;
          else if (k === 'MATA_PELAJARAN') meta.mata_pelajaran = v;
          else if (k === 'DURASI_MENIT') {
            const parsedNum = Number.parseInt(v, 10);
            if (Number.isFinite(parsedNum) && parsedNum > 0) meta.durasi_menit = parsedNum;
          } else if (k === 'MODE_PENGGUNAAN') {
            meta.mode_penggunaan = v.toUpperCase().includes('UJIAN') ? 'UJIAN_RESMI' : 'LATIHAN';
          } else if (k === 'TAMPILKAN_SKOR') {
            meta.tampilkan_skor_latihan = /^(YA|YES|TRUE|1|AKTIF)$/i.test(v);
          }
        }
        if (Object.keys(meta).length > 0) {
          packageMetadata = { ...(packageMetadata ?? {}), ...meta };
          notes.push(`Tabel #${tIdx + 1} dikenali sebagai metadata paket (${meta.kode_paket ?? meta.nama_paket ?? 'opsional'}).`);
        }
        continue;
      }

      // Detect school multi-row 4-column Word layout: [Nomor | Jenis | Pertanyaan | Poin]
      const isFourColMultiRowSchoolTable =
        firstRowCells.length === 4 &&
        /^(nomor|no|no_soal)$/i.test(normalizeHeaderToken(firstRowCells[0])) &&
        /^(jenis|jenis_soal|tipe|tipe_soal|bentuk)$/i.test(normalizeHeaderToken(firstRowCells[1])) &&
        /^(pertanyaan|soal|isi_soal|pertanyaan_html)$/i.test(normalizeHeaderToken(firstRowCells[2])) &&
        /^(poin|skor|nilai|bobot)$/i.test(normalizeHeaderToken(firstRowCells[3]));

      if (isFourColMultiRowSchoolTable) {
        interface MultiRowAcc {
          startRow: number;
          rawId: string;
          jenisRaw: string;
          stemHtml: string;
          stemPoin: string;
          options: Array<{ html: string; poinText: string }>;
        }
        const collected: MultiRowAcc[] = [];
        let currentQ: MultiRowAcc | null = null;

        const flushMultiRowQuestion = (q: MultiRowAcc) => {
          const isBlankOptionHtml = (htmlVal: string): boolean =>
            htmlVal.replace(/<[^>]+>/g, '').replace(/(?:&nbsp;|\u00a0)/gi, '').trim() === '' &&
            !/<img\b|<math\b|<svg\b/i.test(htmlVal);

          const nonEmptyOpts = [...q.options];
          while (
            nonEmptyOpts.length > 0 &&
            isBlankOptionHtml(nonEmptyOpts[nonEmptyOpts.length - 1]!.html)
          ) {
            nonEmptyOpts.pop();
          }

          const rawWarnings: string[] = [];
          let resolvedJenisRaw = q.jenisRaw.trim();
          const normalizedTempJenis = resolvedJenisRaw.toUpperCase().replace(/[^A-Z]/g, '');
          const isPositivePoint = (pt: string): boolean => {
            const up = pt.trim().toUpperCase();
            if (up === 'B' || up === 'BENAR' || up === 'TRUE' || up === 'YA') return true;
            const n = Number.parseFloat(up.replace(',', '.'));
            return Number.isFinite(n) && n > 0;
          };
          const onesCount = nonEmptyOpts.filter((o) => isPositivePoint(o.poinText)).length;

          if (!resolvedJenisRaw) {
            if (nonEmptyOpts.length >= 2 && nonEmptyOpts.length <= 4) {
              resolvedJenisRaw = 'BS';
            } else if (onesCount > 1 && nonEmptyOpts.length >= 5) {
              resolvedJenisRaw = 'PGK';
            } else {
              resolvedJenisRaw = 'PG';
            }
            rawWarnings.push(
              `Kolom Jenis kosong pada soal ${q.rawId}; diprediksi otomatis sebagai ${resolvedJenisRaw}.`
            );
          } else if (normalizedTempJenis === 'BS' || normalizedTempJenis === 'BENARSALAH') {
            resolvedJenisRaw = 'BS';
          }

          const canonicalJenis = normalizeQuestionTypeClient(resolvedJenisRaw);

          const letters = ['A', 'B', 'C', 'D', 'E'] as const;
          let kunci = '';
          if (canonicalJenis === 'PG') {
            const winnerIdx = nonEmptyOpts.findIndex((o) => isPositivePoint(o.poinText));
            if (winnerIdx >= 0 && winnerIdx < letters.length) {
              kunci = letters[winnerIdx]!;
            }
          } else if (canonicalJenis === 'PGK') {
            kunci = nonEmptyOpts
              .slice(0, 5)
              .map((o, i) => (isPositivePoint(o.poinText) ? letters[i]! : null))
              .filter(Boolean)
              .join(', ');
          } else {
            const bsTokens: string[] = [];
            for (const o of nonEmptyOpts.slice(0, 5)) {
              const pt = o.poinText.trim().toUpperCase();
              if (pt === '1' || pt === 'B' || pt === 'BENAR' || pt === 'TRUE' || pt === 'YA') {
                bsTokens.push('B');
              } else if (pt === '0' || pt === 'S' || pt === 'SALAH' || pt === 'FALSE' || pt === 'TIDAK') {
                bsTokens.push('S');
              } else {
                const n = Number.parseFloat(pt.replace(',', '.'));
                if (Number.isFinite(n)) {
                  bsTokens.push(n > 0 ? 'B' : 'S');
                }
              }
            }
            kunci = bsTokens.join(', ');
          }

          const poinVal = toSafeNumber(q.stemPoin, 1);
          rawRows.push({
            sourceRowNumber: q.startRow,
            id_soal: q.rawId,
            jenis_soal: canonicalJenis,
            pertanyaan_html: normalizeQuestionContentHtml(q.stemHtml),
            opsi_a: nonEmptyOpts[0]?.html ?? '',
            opsi_b: nonEmptyOpts[1]?.html ?? '',
            opsi_c: nonEmptyOpts[2]?.html ?? '',
            opsi_d: nonEmptyOpts[3]?.html ?? '',
            opsi_e: nonEmptyOpts[4]?.html ?? '',
            kunci_jawaban: kunci,
            poin: poinVal > 0 ? poinVal : 1,
            status: 'AKTIF',
            rawWarnings: rawWarnings.length > 0 ? rawWarnings : undefined,
          });
        };

        for (let r = 1; r < trs.length; r += 1) {
          const cells = Array.from(trs[r]!.children);
          if (cells.length < 2) continue;

          let colNum = '';
          let colJenis = '';
          let contentCell: Element;
          let poinCell: Element | undefined;

          if (cells.length >= 4) {
            colNum = (cells[0]!.textContent ?? '').replace(/\s+/g, ' ').trim();
            colJenis = (cells[1]!.textContent ?? '').replace(/\s+/g, ' ').trim();
            contentCell = cells[2]!;
            poinCell = cells[3];
          } else if (cells.length === 3) {
            colJenis = (cells[0]!.textContent ?? '').replace(/\s+/g, ' ').trim();
            contentCell = cells[1]!;
            poinCell = cells[2];
          } else {
            contentCell = cells[0]!;
            poinCell = cells[1];
          }

          const contentHtml = normalizeQuestionContentHtml(contentCell.innerHTML.trim());
          const poinText = poinCell ? (poinCell.textContent ?? '').replace(/\s+/g, ' ').trim() : '';

          const isHeaderRepeat =
            /^(nomor|no)$/i.test(colNum) &&
            /^(jenis|tipe)$/i.test(colJenis);
          if (isHeaderRepeat) continue;

          const hasNumberOrType = colNum.length > 0 || colJenis.length > 0;
          if (hasNumberOrType) {
            if (currentQ) {
              collected.push(currentQ);
              flushMultiRowQuestion(currentQ);
            }
            const cleanDigits = colNum.replace(/^\s*(\d+)\s*[.)]?\s*$/, '$1');
            const qSeqNum = cleanDigits || String(collected.length + 1);
            const rawId = /^\d+$/.test(qSeqNum) ? `Q${qSeqNum.padStart(2, '0')}` : qSeqNum;
            currentQ = {
              startRow: r + 1,
              rawId,
              jenisRaw: colJenis,
              stemHtml: contentHtml,
              stemPoin: poinText,
              options: [],
            };
          } else if (currentQ) {
            if (contentHtml || poinText) {
              currentQ.options.push({
                html: contentHtml,
                poinText,
              });
            }
          }
        }
        if (currentQ) {
          collected.push(currentQ);
          flushMultiRowQuestion(currentQ);
        }
        notes.push(
          `Tabel #${tIdx + 1} diparse sebagai format tabel soal bertingkat (Nomor | Jenis | Pertanyaan | Poin) dengan ${collected.length} butir.`
        );
        continue;
      }

      const tabularColMap = findHeaderColumnMap(firstRowCells);

      if (tabularColMap) {
        // Tabular Word table with explicit column headers (like XLSX layout)
        for (let r = 1; r < trs.length; r += 1) {
          const cells = Array.from(trs[r]!.children);
          if (cells.length === 0) continue;
          const getColHtml = (field: string) => {
            const idx = tabularColMap.get(field) ?? -1;
            return idx >= 0 && cells[idx] ? cells[idx]!.innerHTML.trim() : '';
          };
          const getColText = (field: string) => {
            const idx = tabularColMap.get(field) ?? -1;
            return idx >= 0 && cells[idx] ? (cells[idx]!.textContent ?? '').trim() : '';
          };

          const rawId = getColText('id_soal') || `Q${String(rawRows.length + 1).padStart(2, '0')}`;
          const stemHtml = normalizeQuestionContentHtml(getColHtml('pertanyaan_html'));
          if (!stemHtml && !getColText('kunci_jawaban')) continue;

          rawRows.push({
            sourceRowNumber: r + 1,
            id_soal: rawId,
            jenis_soal: getColText('jenis_soal') || 'PG',
            pertanyaan_html: stemHtml,
            opsi_a: getColHtml('opsi_a') || getColText('opsi_a'),
            opsi_b: getColHtml('opsi_b') || getColText('opsi_b'),
            opsi_c: getColHtml('opsi_c') || getColText('opsi_c'),
            opsi_d: getColHtml('opsi_d') || getColText('opsi_d'),
            opsi_e: getColHtml('opsi_e') || getColText('opsi_e'),
            kunci_jawaban: getColText('kunci_jawaban'),
            poin: toSafeNumber(getColText('poin'), 1),
            status: getColText('status').toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF',
          });
        }
        notes.push(`Tabel #${tIdx + 1} diparse sebagai tabel kolom terstruktur.`);
        continue;
      }

      // Legacy 3-4 column Word question table:
      // [No/ID | (Jenis) | Soal + Pilihan | Kunci/(Poin)]
      for (let r = 0; r < trs.length; r += 1) {
        const cells = Array.from(trs[r]!.children);
        if (cells.length < 2) continue;

        const firstCellText = (cells[0]!.textContent ?? '').trim().toLowerCase();
        // Skip header row in compact Word tables
        if (
          r === 0 &&
          /^(no|nomor|id)/.test(firstCellText) &&
          cells.some((c) => /soal|pertanyaan|kunci/i.test(c.textContent ?? ''))
        ) {
          continue;
        }

        let rawId = (cells[0]!.textContent ?? '').trim() || `Q${String(rawRows.length + 1).padStart(2, '0')}`;
        if (/^\d+$/.test(rawId)) {
          rawId = `Q${rawId.padStart(2, '0')}`;
        }

        let jenis = 'PG';
        let contentCell = cells[1]!;
        let keyCellText = cells[2] ? (cells[2]!.textContent ?? '').trim() : '';
        let poin = cells[3] ? toSafeNumber((cells[3]!.textContent ?? '').trim(), 1) : 1;

        if (cells.length >= 4) {
          const c1Text = (cells[1]!.textContent ?? '').trim();
          if (/^(PGK?|BS|BENAR|SALAH|PILIHAN)/i.test(c1Text) && c1Text.length <= 32) {
            jenis = c1Text;
            contentCell = cells[2]!;
            keyCellText = (cells[3]!.textContent ?? '').trim();
            poin = cells[4] ? toSafeNumber((cells[4]!.textContent ?? '').trim(), 1) : 1;
          }
        }

        const { stemHtml, options } = splitRichCellStemAndOptions(contentCell);
        if (!stemHtml && !options.A && !keyCellText) continue;

        rawRows.push({
          sourceRowNumber: r + 1,
          id_soal: rawId,
          jenis_soal: jenis,
          pertanyaan_html: normalizeQuestionContentHtml(stemHtml),
          opsi_a: options.A,
          opsi_b: options.B,
          opsi_c: options.C,
          opsi_d: options.D,
          opsi_e: options.E,
          kunci_jawaban: keyCellText,
          poin: poin > 0 ? poin : 1,
          status: 'AKTIF',
        });
      }
      notes.push(`Tabel #${tIdx + 1} diproses memakai aturan tabel soal Word resmi.`);
    }
  }

  // Fallback or supplement: non-table paragraphs (numbered blocks outside tables)
  const nonTableElements = Array.from(doc.body.children).filter(
    (el) => el.tagName.toLowerCase() !== 'table'
  );
  if (rawRows.length === 0 && nonTableElements.length > 0) {
    const plainLines: string[] = [];
    for (const el of nonTableElements) {
      if (el.tagName.toLowerCase() === 'ol') {
        const items = Array.from(el.children);
        items.forEach((li, i) => {
          plainLines.push(`${i + 1}. ${li.innerHTML.trim()}`);
        });
      } else {
        const txt = el.innerHTML.trim();
        if (txt) plainLines.push(txt);
      }
    }
    const fromTxt = parseTxtToRawQuestions(plainLines.join('\n'));
    if (fromTxt.length > 0) {
      rawRows.push(...fromTxt);
      notes.push('Paragraf bernomor di luar tabel diparse ke butir soal.');
    }
  }

  return { rawRows, notes, packageMetadata };
}

/**
 * Lazy-loads format-specific parser dependencies ONLY inside this Admin flow,
 * keeping student exam bundles light and fast.
 */
export async function parseSmartImportFile(
  options: ParseSmartImportOptions
): Promise<SmartImportParseResult> {
  const { file, formatOverride, existingQuestionIds = [], startingOrder = 1, signal, onProgress } = options;
  const format = formatOverride ?? detectImportFormatFromFileName(file.name);

  if (!format) {
    throw new Error(
      `Format berkas "${file.name}" tidak dikenali. Gunakan .docx, .xlsx, .csv, atau .txt.`
    );
  }

  onProgress?.({
    phase: 'LOADING_PARSER',
    processed: 0,
    total: 100,
    message: `Memuat mesin pembaca ${format} secara bertahap...`,
  });
  await yieldToMainThread(signal);

  let rawRows: RawParsedQuestion[] = [];
  let detectedSection: string = format;
  let detectedPackageMetadata: import('./types').SmartImportPackageMetadata | null = null;
  let ommlCount = 0;
  let unsupportedMathWarnings: string[] = [];
  const parseNotes: string[] = [];
  const archiveMediaLabels: string[] = [];
  const extractedAssetsById = new Map<string, import('./types').SmartImportMediaAsset>();

  if (format === 'DOCX') {
    const [{ default: JSZip }, mammothMod, mediaMod] = await Promise.all([
      import('jszip'),
      import('mammoth'),
      import('@/lib/examMedia'),
    ]);
    await yieldToMainThread(signal);

    const arrayBuffer = await readBlobAsArrayBuffer(file);
    // SL6: bounded ZIP inspection (size, entries, expansion ratio, unsafe names) BEFORE any inflation.
    const archive = assertSafeOfficeArchive(new Uint8Array(arrayBuffer));
    if (!archive.names.includes('word/document.xml')) {
      throw new Error('Berkas .docx tidak berisi dokumen Word yang valid (word/document.xml tidak ditemukan).');
    }
    const zip = await JSZip.loadAsync(arrayBuffer);
    const relsFile = zip.file('word/_rels/document.xml.rels');
    if (relsFile) {
      const ext = countExternalRelationships(await relsFile.async('string'));
      if (ext.images > 0) {
        parseNotes.push(
          `${ext.images} gambar tertaut ke berkas/alamat luar tidak diambil demi keamanan; sisipkan gambar langsung ke dokumen atau unggah di ruang perbaikan.`
        );
      }
    }

    // Inspect embedded word/media files before conversion so zero images vanish unnoticed
    const rawMediaLabels: string[] = [];
    zip.forEach((relativePath) => {
      if (/^word\/media\//i.test(relativePath)) {
        rawMediaLabels.push(relativePath.replace(/^word\/media\//i, ''));
      }
    });
    const hasRasterMedia = rawMediaLabels.some((lbl) =>
      /\.(png|jpe?g|webp|gif|bmp|emf|wmf)$/i.test(lbl)
    );
    for (const lbl of rawMediaLabels) {
      // Skip alternate Office .wdp cropped layers when valid raster images are present
      if (hasRasterMedia && /\.wdp$/i.test(lbl)) continue;
      archiveMediaLabels.push(lbl);
    }

    const docXmlFile = zip.file('word/document.xml');
    let docxBufferForMammoth = arrayBuffer;
    const mathMlMap = new Map<string, string>();

    if (docXmlFile) {
      onProgress?.({
        phase: 'CONVERTING_MATH',
        processed: 25,
        total: 100,
        message: 'Mengonversi persamaan Word (OMML) menjadi MathML terstruktur...',
      });
      const rawXml = await docXmlFile.async('string');
      const malformed = describeMalformedXml(rawXml);
      if (malformed) throw new Error(malformed);
      // SL6: OLE/legacy equations, charts, SmartArt, shapes and image-less VML become visible repair markers.
      const objectScan = markUnsupportedWordObjects(rawXml);
      const unsupportedObjectTotal = Object.values(objectScan.counts).reduce((a, b) => a + b, 0);
      if (unsupportedObjectTotal > 0) {
        parseNotes.push(
          `${unsupportedObjectTotal} objek Word belum dapat dikonversi (${Object.entries(objectScan.counts)
            .filter(([, n]) => n > 0)
            .map(([k, n]) => `${k}: ${n}`)
            .join(', ')}); lokasinya ditandai pada soal terkait untuk diperbaiki.`
        );
      }
      if (objectScan.floatingImages > 0) {
        parseNotes.push(
          `${objectScan.floatingImages} gambar mengambang (floating) ditempatkan mengikuti urutan teks; periksa posisinya di pratinjau.`
        );
      }
      const xmlStr = objectScan.xml;
      // SL6 performance: the OMML DOM pass is only needed when the document actually contains equations. On the
      // school's real 1.1 MB, 300-row document (no equations) the full-DOM pass dominated parsing time.
      const hasOmml = /<(?:[A-Za-z][\w.-]*:)?oMath\b/.test(xmlStr);
      const extracted = hasOmml
        ? extractAndReplaceDocxOmml(xmlStr)
        : {
            patchedDocumentXml: xmlStr,
            mathMlByPlaceholder: new Map<string, string>(),
            equationsConverted: 0,
            unsupportedConstructs: [] as string[],
            drawingMediaCount: (xmlStr.match(/<w:drawing\b/g) ?? []).length,
            drawingMediaLabels: Array.from(xmlStr.matchAll(/<wp:docPr\b[^>]*?(?:descr|name)="([^"]{1,80})"/g), (m) => m[1]!),
          };
      ommlCount = extracted.equationsConverted;
      unsupportedMathWarnings = extracted.unsupportedConstructs.map(
        (tag) => `Konstruksi OMML "${tag}" dikonversi dengan teks alternatif; periksa tampilan rumus sebelum menyimpan.`
      );
      for (const [k, v] of extracted.mathMlByPlaceholder.entries()) {
        mathMlMap.set(k, v);
      }
      if (ommlCount > 0 || unsupportedObjectTotal > 0) {
        zip.file('word/document.xml', ommlCount > 0 ? extracted.patchedDocumentXml : xmlStr);
        docxBufferForMammoth = await zip.generateAsync({ type: 'arraybuffer' });
      }
      if (extracted.drawingMediaCount > 0 && archiveMediaLabels.length === 0) {
        archiveMediaLabels.push(...extracted.drawingMediaLabels);
      }
    }

    onProgress?.({
      phase: 'EXTRACTING',
      processed: 55,
      total: 100,
      message: 'Mengekstrak tabel, gambar tersemat, paragraf, dan pemformatan Word...',
    });
    await yieldToMainThread(signal);

    const mammothApi =
      (mammothMod as unknown as { default?: typeof mammothMod }).default ?? mammothMod;
    const nodeGlobals = globalThis as unknown as {
      process?: { versions?: { node?: string } };
      Buffer?: { from: (data: ArrayBuffer) => unknown };
    };
    const isNodeEnv =
      Boolean(nodeGlobals.process?.versions?.node) && typeof nodeGlobals.Buffer?.from === 'function';
    const mammothInput = isNodeEnv
      ? { buffer: nodeGlobals.Buffer!.from(docxBufferForMammoth) }
      : { arrayBuffer: docxBufferForMammoth };

    let docxImageSeq = 0;
    const conv = await mammothApi.convertToHtml(mammothInput as never, {
      styleMap: ['u => u'],
      // SL6: never read linked (external) files; only embedded parts are converted.
      externalFileAccess: false,
      convertImage: mammothApi.images.imgElement(async (image) => {
        docxImageSeq += 1;
        try {
          // Browser-safe: mammoth's legacy read() builds a Node Buffer (undefined in browsers, which silently turned EVERY
          // embedded image into an 'unreadable image'). readAsArrayBuffer() needs no Buffer polyfill.
          const readable = image as unknown as { readAsArrayBuffer?: () => Promise<ArrayBuffer>; read: () => Promise<unknown> };
          const rawData = readable.readAsArrayBuffer ? await readable.readAsArrayBuffer() : await readable.read();
          const rawBytes =
            rawData instanceof Uint8Array
              ? rawData
              : typeof ArrayBuffer !== 'undefined' && rawData instanceof ArrayBuffer
                ? new Uint8Array(rawData)
                : new Uint8Array(rawData as ArrayBufferView['buffer']);
          // SL6: originals up to 12 MiB / 40 MP are accepted here and compressed to the 300 KiB budget at commit.
          const check = mediaMod.validateSourceImage(rawBytes, image.contentType);
          if (check.valid && check.mimeType) {
            const cleanBytes = mediaMod.stripImageBinaryMetadata(rawBytes, check.mimeType);
            const sha256Hex = await mediaMod.computeSha256Hex(cleanBytes);
            const importId = `docximg_${docxImageSeq}`;
            const ext = mediaMod.mimeTypeToExtension(check.mimeType);
            const altText =
              String((image as { altText?: string }).altText ?? '').trim() ||
              `Ilustrasi soal #${docxImageSeq}`;
            extractedAssetsById.set(importId, {
              id: importId,
              placement: 'STEM',
              fileName: `docx-${docxImageSeq}.${ext}`,
              mimeType: check.mimeType,
              bytes: cleanBytes,
              width: check.width,
              height: check.height,
              sizeBytes: cleanBytes.byteLength,
              sha256Hex,
              altText,
            });
            return {
              src: `mas-import-media://${importId}`,
              alt: altText,
            };
          }
        } catch {
          // Fall through to quarantine placeholder for corrupt/unreadable image
        }
        return {
          src: `mas-quarantined-docx://image-${docxImageSeq}?type=${encodeURIComponent(
            image.contentType || 'image/unknown'
          )}`,
        };
      }),
    });

    const withPlaceholders = conv.value.replace(
      /<img\b([^>]*?)src=["']mas-import-media:\/\/([A-Za-z0-9_-]+)["']([^>]*)>/gi,
      (_full, before: string, importId: string, after: string) => {
        const asset = extractedAssetsById.get(importId);
        const dimAttrs = asset
          ? ` data-mas-media-w="${asset.width}" data-mas-media-h="${asset.height}"`
          : '';
        return `<img${before}data-mas-import-media-id="${importId}"${dimAttrs}${after} />`;
      }
    );

    const restoredHtml = restoreMathMlPlaceholders(withPlaceholders, mathMlMap);
    const parsedDocx = parseDocxHtmlTablesAndParagraphs(restoredHtml);
    rawRows = parsedDocx.rawRows;
    detectedPackageMetadata = parsedDocx.packageMetadata;
    parseNotes.push(...parsedDocx.notes);
    detectedSection = `Dokumen Word (${rawRows.length} butir terdeteksi)`;

    if (extractedAssetsById.size > 0) {
      parseNotes.push(
        `Berhasil mengekstrak ${extractedAssetsById.size} gambar valid (PNG/JPEG/WebP, EXIF dibersihkan) dengan posisi per sel soal/opsi.`
      );
    } else if (archiveMediaLabels.length > 0 && rawRows.length > 0) {
      parseNotes.push(
        `Terdeteksi ${archiveMediaLabels.length} berkas media pada arsip Word yang tidak tertaut atau tidak valid (${archiveMediaLabels.slice(0, 4).join(', ')}${archiveMediaLabels.length > 4 ? ', ...' : ''}).`
      );
    }
  } else if (format === 'XLSX') {
    const { default: readXlsxFile } = await import('read-excel-file/universal');
    await yieldToMainThread(signal);

    onProgress?.({
      phase: 'EXTRACTING',
      processed: 40,
      total: 100,
      message: 'Membaca lembar kerja Excel (.xlsx)...',
    });

    const arrayBuffer = await readBlobAsArrayBuffer(file);
    // SL6: bounded ZIP inspection before the workbook is inflated.
    assertSafeOfficeArchive(new Uint8Array(arrayBuffer));
    const sheets = await readXlsxFile(arrayBuffer);
    const chosenSheet =
      sheets.find((s) => /^(soal|bank_soal|questions)$/i.test(s.sheet.trim())) ??
      sheets.find((s) => s.data.length > 1) ??
      sheets[0];

    const schoolSheet =
      sheets.find((s) => isSchoolTemplateHeader((s.data[0] ?? []).map((c) => String(c ?? '')))) ?? null;
    if (schoolSheet) {
      // SL6 universal template in Excel: same four columns and rules as the Word template (text content).
      detectedSection = `Sheet "${schoolSheet.sheet}" (Templat Soal KUSUMA ASSESSMENT)`;
      const inputs: SchoolTemplateRowInput[] = schoolSheet.data.slice(1).map((cells, i) => ({
        rowNumber: i + 2,
        no: String(cells[0] ?? '').trim(),
        jenis: String(cells[1] ?? '').trim(),
        isiHtml: escapeCellText(cells[2]),
        jawaban: String(cells[3] ?? '').trim(),
      }));
      const parsedSchool = parseSchoolTemplateRows(inputs);
      rawRows = schoolQuestionsToRawRows(parsedSchool.questions);
      parseNotes.push(
        `Sheet "${schoolSheet.sheet}" dikenali sebagai Templat Soal KUSUMA ASSESSMENT dengan ${parsedSchool.questions.length} soal.`,
        ...parsedSchool.notes
      );
    } else if (chosenSheet) {
      detectedSection = `Sheet "${chosenSheet.sheet}"`;
      const { rawRows: mapped, headerUsed } = mapTabularRowsToRawQuestions(chosenSheet.data);
      rawRows = mapped;
      parseNotes.push(
        headerUsed
          ? `Kolom dipetakan otomatis dari baris judul pada sheet "${chosenSheet.sheet}".`
          : `Tidak ditemukan baris judul baku; memakai urutan kolom standar soal (ID, Jenis, Soal, A–E, Kunci, Poin).`
      );
    }
  } else if (format === 'CSV') {
    onProgress?.({
      phase: 'EXTRACTING',
      processed: 40,
      total: 100,
      message: 'Mengurai data CSV (RFC-4180)...',
    });
    const text = await readBlobAsText(file);
    const matrix = parseCsvToMatrix(text);
    const { rawRows: mapped, headerUsed } = mapTabularRowsToRawQuestions(matrix);
    rawRows = mapped;
    detectedSection = `CSV (${matrix.length} baris mentah)`;
    parseNotes.push(
      headerUsed
        ? 'Header kolom CSV dikenali otomatis.'
        : 'Kolom CSV dipetakan berdasarkan posisi standar (ID, Jenis, Soal, A–E, Kunci, Poin).'
    );
  } else if (format === 'TXT') {
    onProgress?.({
      phase: 'EXTRACTING',
      processed: 40,
      total: 100,
      message: 'Mengurai blok soal teks terstruktur (.txt)...',
    });
    const text = await readBlobAsText(file);
    rawRows = parseTxtToRawQuestions(text);
    detectedSection = `Teks Terstruktur (${rawRows.length} blok)`;
    parseNotes.push('Blok soal TXT diparse otomatis (mendukung format ID/JENIS/SOAL maupun bernomor).');
  }

  onProgress?.({
    phase: 'VALIDATING',
    processed: 75,
    total: rawRows.length || 100,
    message: `Memvalidasi dan menyaring ${rawRows.length} butir soal...`,
  });

  const preValidated: SmartImportCandidateRow[] = [];
  for (let idx = 0; idx < rawRows.length; idx += 1) {
    if (idx > 0 && idx % 20 === 0) {
      await yieldToMainThread(signal);
      onProgress?.({
        phase: 'VALIDATING',
        processed: idx,
        total: rawRows.length,
        message: `Memeriksa butir ${idx} dari ${rawRows.length}...`,
      });
    }

    const raw = rawRows[idx]!;
    const jenis: QuestionType = normalizeQuestionTypeClient(raw.jenis_soal);
    const rowMediaAssets: import('./types').SmartImportMediaAsset[] = [];
    const seenPlacementKey = new Set<string>();
    const collectFieldMedia = (
      htmlChunk: string,
      placement: import('./types').SmartImportMediaPlacement
    ) => {
      const re = /data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi;
      let match: RegExpExecArray | null;
      while ((match = re.exec(htmlChunk)) !== null) {
        const mediaId = match[1]!;
        const asset = extractedAssetsById.get(mediaId);
        if (!asset) continue;
        const dedupeKey = `${mediaId}:${placement}`;
        if (seenPlacementKey.has(dedupeKey)) continue;
        seenPlacementKey.add(dedupeKey);
        rowMediaAssets.push({ ...asset, placement });
      }
    };
    collectFieldMedia(raw.pertanyaan_html, 'STEM');
    collectFieldMedia(raw.opsi_a, jenis === 'BS' ? 'PERNYATAAN_1' : 'OPSI_A');
    collectFieldMedia(raw.opsi_b, jenis === 'BS' ? 'PERNYATAAN_2' : 'OPSI_B');
    collectFieldMedia(raw.opsi_c, jenis === 'BS' ? 'PERNYATAAN_3' : 'OPSI_C');
    collectFieldMedia(raw.opsi_d, jenis === 'BS' ? 'PERNYATAAN_4' : 'OPSI_D');
    collectFieldMedia(raw.opsi_e, jenis === 'BS' ? 'PERNYATAAN_5' : 'OPSI_E');

    preValidated.push({
      rowKey: `import-${idx + 1}-${raw.sourceRowNumber}`,
      sourceRowNumber: raw.sourceRowNumber,
      id_soal: raw.id_soal,
      urutan: startingOrder + idx,
      jenis_soal: jenis,
      pertanyaan_html: raw.pertanyaan_html,
      opsi_a: raw.opsi_a,
      opsi_b: raw.opsi_b,
      opsi_c: raw.opsi_c,
      opsi_d: raw.opsi_d,
      opsi_e: raw.opsi_e,
      kunci_jawaban: raw.kunci_jawaban,
      poin: raw.poin > 0 ? raw.poin : 1,
      status: raw.status,
      includeInCommit: true,
      detectedMedia: raw.extraMedia ?? [],
      mediaAssets: rowMediaAssets,
      mathCount: 0,
      hasRtl: false,
      hasJavanese: false,
      isDuplicateInFile: false,
      existsInTargetPackage: false,
      validationErrors: [],
      validationWarnings: raw.rawWarnings ?? [],
      rowStatus: 'VALID',
      ...(raw.schoolTemplate
        ? {
            displayNumber: raw.schoolTemplate.displayNumber,
            importIssues: raw.schoolTemplate.issues,
            importOptionCount: raw.schoolTemplate.optionCount,
            normalizedFromSingleKeyPgk: raw.schoolTemplate.normalizedFromSingleKeyPgk,
          }
        : {}),
    });
  }

  const rows = recomputeSmartImportRows(preValidated, existingQuestionIds);

  // If DOCX had orphan/corrupt drawings detected at XML level with ZERO valid extracted assets, surface them cleanly!
  const alreadyQuarantinedCount = rows.reduce((sum, r) => sum + r.detectedMedia.length, 0);
  if (
    format === 'DOCX' &&
    extractedAssetsById.size === 0 &&
    archiveMediaLabels.length > 0 &&
    alreadyQuarantinedCount === 0 &&
    rows[0]
  ) {
    rows[0].detectedMedia.push(
      ...archiveMediaLabels.map((lbl, i) => ({
        id: `docx-archive-${i + 1}`,
        sourceType: 'DOCX_MEDIA' as const,
        label: `word/media/${lbl}`,
        reason:
          'Gambar di arsip Word tidak tertaut atau tidak berformat PNG/JPEG/WebP yang valid.',
      }))
    );
  }

  const finalRows = recomputeSmartImportRows(rows, existingQuestionIds);
  const quarantinedMediaItems = finalRows.flatMap((r) =>
    r.detectedMedia.map((media) => ({ rowKey: r.rowKey, id_soal: r.id_soal, media }))
  );
  const totalExtractedMediaCount = finalRows.reduce((sum, r) => sum + r.mediaAssets.length, 0);

  onProgress?.({
    phase: 'DONE',
    processed: finalRows.length,
    total: finalRows.length,
    message: `Selesai mengurai ${finalRows.length} butir soal.`,
  });

  return {
    format,
    fileName: file.name,
    detectedSheetOrSection: detectedSection,
    detectedPackageMetadata,
    rows: finalRows,
    totalExtractedMediaCount,
    quarantinedMediaCount: quarantinedMediaItems.length,
    quarantinedMediaItems,
    ommlEquationsConverted: ommlCount,
    unsupportedMathWarnings,
    parseNotes,
  };
}
