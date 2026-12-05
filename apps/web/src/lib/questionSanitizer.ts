import DOMPurify from 'dompurify';
import type { QuestionType } from '@/types/domain';

export interface DetectedUnsupportedMedia {
  id: string;
  sourceType: 'DATA_URI' | 'DOCX_MEDIA' | 'EXTERNAL_IMAGE' | 'INLINE_SVG' | 'DOCX_DRAWING';
  label: string;
  reason: string;
}

export interface SanitizedQuestionHtmlResult {
  html: string;
  plainText: string;
  detectedMedia: DetectedUnsupportedMedia[];
  hasMath: boolean;
  hasArabicRtl: boolean;
  hasJavanese: boolean;
}

export interface QuestionValidationInput {
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
}

export interface QuestionValidationIssue {
  field:
    | 'id_soal'
    | 'jenis_soal'
    | 'pertanyaan_html'
    | 'options'
    | 'kunci_jawaban'
    | 'poin'
    | 'media';
  message: string;
}

const ALLOWED_HTML_AND_MATHML_TAGS = [
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'sub',
  'sup',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'span',
  'div',
  'img',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  // MathML subset for Word OMML -> MathML and author-entered formulas
  'math',
  'mrow',
  'mi',
  'mn',
  'mo',
  'ms',
  'mtext',
  'mspace',
  'msup',
  'msub',
  'msubsup',
  'mfrac',
  'msqrt',
  'mroot',
  'mfenced',
  'mtable',
  'mtr',
  'mtd',
  'mstyle',
  'mover',
  'munder',
  'munderover',
  'menclose',
  'mpadded',
  'semantics',
  'annotation',
];

const ALLOWED_ATTR = [
  'dir',
  'lang',
  'display',
  'class',
  'alt',
  'data-mas-media-key',
  'data-mas-media-thumb',
  'data-mas-media-mobile',
  'data-mas-media-full',
  'data-mas-media-w',
  'data-mas-media-h',
  'data-mas-media-role',
  'data-mas-import-media-id',
  'colspan',
  'rowspan',
  'scope',
  'xmlns',
  'mathvariant',
  'mathsize',
  'linethickness',
  'fence',
  'separator',
  'stretchy',
  'lspace',
  'rspace',
  'open',
  'close',
  'separators',
  'notation',
  'accent',
  'accentunder',
];

const FORBIDDEN_TAGS = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'link',
  'meta',
  'base',
  'noscript',
  'picture',
  'source',
  'svg',
  'video',
  'audio',
  'canvas',
];

const SAFE_MEDIA_KEY_RE =
  /^packages\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/;
const SAFE_IMPORT_MEDIA_ID_RE = /^[A-Za-z0-9_-]{2,80}$/;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const JAVANESE_CHAR_RE = /[\uA980-\uA9DF]/;
const DATA_URI_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/gi;

export interface SanitizeHtmlOptions {
  allowPendingImportMedia?: boolean;
}

function escapeHtmlAttr(val: string): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isAllowedSafeImgElement(
  el: Element,
  allowPendingImportMedia: boolean
): {
  kind: 'SAVED_MEDIA' | 'PENDING_IMPORT' | 'UNSAFE';
  key?: string;
  importId?: string;
} {
  const mediaKey = el.getAttribute('data-mas-media-key')?.trim() || '';
  if (mediaKey && SAFE_MEDIA_KEY_RE.test(mediaKey)) {
    return { kind: 'SAVED_MEDIA', key: mediaKey };
  }
  const importId = el.getAttribute('data-mas-import-media-id')?.trim() || '';
  if (allowPendingImportMedia && importId && SAFE_IMPORT_MEDIA_ID_RE.test(importId)) {
    return { kind: 'PENDING_IMPORT', importId };
  }
  return { kind: 'UNSAFE' };
}

function stripUnsafeAttrsFromSafeImg(el: Element, info: ReturnType<typeof isAllowedSafeImgElement>): void {
  const preserved: Record<string, string> = {};
  const alt = el.getAttribute('alt')?.trim() || 'Ilustrasi soal ujian';
  preserved.alt = alt;

  if (info.kind === 'SAVED_MEDIA' && info.key) {
    preserved['data-mas-media-key'] = info.key;
    for (const variantAttr of ['data-mas-media-thumb', 'data-mas-media-mobile', 'data-mas-media-full']) {
      const v = el.getAttribute(variantAttr)?.trim() || '';
      if (v && SAFE_MEDIA_KEY_RE.test(v)) {
        preserved[variantAttr] = v;
      }
    }
  } else if (info.kind === 'PENDING_IMPORT' && info.importId) {
    preserved['data-mas-import-media-id'] = info.importId;
  }

  for (const dimAttr of ['data-mas-media-w', 'data-mas-media-h']) {
    const dimVal = el.getAttribute(dimAttr)?.trim() || '';
    if (/^\d{1,5}$/.test(dimVal)) preserved[dimAttr] = dimVal;
  }
  const roleVal = el.getAttribute('data-mas-media-role')?.trim() || '';
  if (/^[A-Z0-9_]{2,20}$/.test(roleVal)) {
    preserved['data-mas-media-role'] = roleVal;
  }

  for (const attr of Array.from(el.attributes)) {
    el.removeAttribute(attr.name);
  }
  for (const [k, v] of Object.entries(preserved)) {
    el.setAttribute(k, v);
  }
}

export function stripHtmlToPlainText(html: string): string {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimEdgeBreakTokens(fragment: string): string {
  let s = fragment.replace(/^(?:&nbsp;|[\s\u00a0]|<br\b[^>]*>)+/i, '').trim();
  while (/(?:&nbsp;|\u00a0|<br\b[^>]*>)$/i.test(s)) {
    s = s.replace(/(?:&nbsp;|\u00a0|<br\b[^>]*>)$/i, '').trim();
  }
  return s;
}

export function normalizeQuestionContentHtml(rawHtml: string): string {
  const input = String(rawHtml ?? '').trim();
  if (!input) {
    return '';
  }

  let out = input
    // Collapse redundant spacer paragraphs exported by Word/Office without backtracking
    .replace(/<p(?:\s+[^>]*)?>(?:&nbsp;|[\s\u00a0]|<br\b[^>]*>)*<\/p>/gi, '')
    // Normalize runs of 2+ non-breaking spaces used as visual tabs in Word
    .replace(/(?:&nbsp;|\u00a0){2,}/gi, ' ');

  // Split flat paragraphs containing 2+ consecutive <br> breaks into cleanly spaced <p> blocks
  out = out.replace(/<p(\s+[^>]*)?>([\s\S]*?)<\/p>/gi, (full, attrs = '', inner: string) => {
    if (/<(?:table|div|ul|ol|blockquote)\b/i.test(inner)) {
      return full;
    }
    const splitParts = inner
      .split(/<br\b[^>]*>(?:&nbsp;|[\s\u00a0])*<br\b[^>]*>(?:&nbsp;|[\s\u00a0]|<br\b[^>]*>)*/i)
      .map(trimEdgeBreakTokens)
      .filter(Boolean);
    if (splitParts.length === 0) {
      return '';
    }
    return splitParts.map((part) => `<p${attrs || ''}>${part}</p>`).join('');
  });

  return out.trim();
}

export function sanitizeOptionText(
  rawHtmlOrText: string,
  options?: SanitizeHtmlOptions
): {
  text: string;
  detectedMedia: DetectedUnsupportedMedia[];
} {
  const normalizedInput = normalizeQuestionContentHtml(rawHtmlOrText) || String(rawHtmlOrText ?? '');
  const inspected = sanitizeQuestionHtml(normalizedInput, options);
  const trimmed = inspected.html.trim();
  const singleParagraphMatch = trimmed.match(/^<p(?:\s+[^>]*)?>([\s\S]*)<\/p>$/i);
  const unwrapped =
    singleParagraphMatch && !/<p(?:\s|>)/i.test(singleParagraphMatch[1])
      ? singleParagraphMatch[1].trim()
      : trimmed;

  const plain = stripHtmlToPlainText(unwrapped);
  const hasMediaOrMathOrTable =
    /<img\b[^>]*data-mas-(?:media-key|import-media-id)=|<math\b|<table\b/i.test(unwrapped);
  if (!plain && !hasMediaOrMathOrTable) {
    return {
      text: '',
      detectedMedia: inspected.detectedMedia,
    };
  }

  const hasRichOptionMarkup =
    /<img\b[^>]*data-mas-(?:media-key|import-media-id)=|<math\b|<sub\b|<sup\b|<em\b|<i\b|<strong\b|<b\b|<u\b|<s\b|<code\b|<table\b|<[ou]l\b|<blockquote\b|<br\s*\/?>|<p\b|<span\b[^>]+(?:dir|lang|class|style)=/i.test(
      unwrapped
    );

  if (hasRichOptionMarkup) {
    return {
      text: unwrapped,
      detectedMedia: inspected.detectedMedia,
    };
  }

  // Pure plain text options stay compact plain text + lazy TeX for OptionCard / StatementMatrix
  return {
    text: plain,
    detectedMedia: inspected.detectedMedia,
  };
}

/**
 * Sanitizes untrusted authoring/imported HTML (Modern Web Guidance `sanitize-untrusted-html` + `security`),
 * preserves safe semantic HTML, RTL attributes, MathML, and authorized MAS private-media placeholders,
 * while quarantining inline base64/external URLs/SVGs cleanly.
 */
export function sanitizeQuestionHtml(
  rawInput: string,
  options?: SanitizeHtmlOptions
): SanitizedQuestionHtmlResult {
  const input = String(rawInput ?? '');
  const allowPendingImportMedia = Boolean(options?.allowPendingImportMedia);
  const detectedMedia: DetectedUnsupportedMedia[] = [];
  let mediaSeq = 0;

  let working = input;

  if (typeof DOMParser !== 'undefined') {
    const parsed = new DOMParser().parseFromString(`<body>${input}</body>`, 'text/html');
    const images = Array.from(parsed.body.querySelectorAll('img, picture, svg'));
    for (const el of images) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'img') {
        const info = isAllowedSafeImgElement(el, allowPendingImportMedia);
        if (info.kind !== 'UNSAFE') {
          stripUnsafeAttrsFromSafeImg(el, info);
          continue;
        }
        mediaSeq += 1;
        const src = el.getAttribute('src') ?? '';
        const alt = el.getAttribute('alt')?.trim() || '';
        const isDataUri = /^data:image\//i.test(src);
        const label =
          alt ||
          (isDataUri
            ? `Gambar tersemat #${mediaSeq} (base64 inline)`
            : src.slice(0, 64) || `Gambar eksternal #${mediaSeq}`);
        detectedMedia.push({
          id: `media-${mediaSeq}`,
          sourceType: isDataUri ? 'DATA_URI' : 'EXTERNAL_IMAGE',
          label,
          reason:
            'Gambar base64/eksternal atau media belum diunggah tidak dapat disimpan langsung; gunakan upload lampiran gambar privat atau template DOCX resmi.',
        });
      } else if (tag === 'svg') {
        mediaSeq += 1;
        detectedMedia.push({
          id: `media-${mediaSeq}`,
          sourceType: 'INLINE_SVG',
          label: el.getAttribute('aria-label')?.trim() || `Diagram/grafik SVG tersemat #${mediaSeq}`,
          reason:
            'SVG inline tidak diizinkan pada konten bank soal; konversikan ke PNG/JPEG/WebP terlebih dahulu.',
        });
      }
      el.remove();
    }
    working = parsed.body.innerHTML;
  } else {
    working = working.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
      const hasSaved = /data-mas-media-key=["'](packages\/[^"']+)["']/i.test(attrs);
      const hasImport = allowPendingImportMedia && /data-mas-import-media-id=["'][A-Za-z0-9_-]+["']/i.test(attrs);
      if (hasSaved || hasImport) {
        return full
          .replace(/\s+src=["'][^"']*["']/gi, '')
          .replace(/\s+on[a-z]+=["'][^"']*["']/gi, '');
      }
      mediaSeq += 1;
      detectedMedia.push({
        id: `media-${mediaSeq}`,
        sourceType: 'DATA_URI',
        label: `Gambar tersemat #${mediaSeq}`,
        reason: 'Gambar eksternal/inline tidak diizinkan langsung.',
      });
      return '';
    });
  }

  // Strip raw data:image URI text pasted directly into paragraphs
  working = working.replace(DATA_URI_IMAGE_RE, () => {
    mediaSeq += 1;
    detectedMedia.push({
      id: `media-raw-${mediaSeq}`,
      sourceType: 'DATA_URI',
      label: `Data URI gambar mentah #${mediaSeq}`,
      reason: 'String data:image/base64 ditolak agar database soal tetap ringan dan aman.',
    });
    return '';
  });

  // Also strip Windows/local file paths in pasted markup if any
  const sanitized = DOMPurify.sanitize(working, {
    ALLOWED_TAGS: ALLOWED_HTML_AND_MATHML_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS: FORBIDDEN_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    KEEP_CONTENT: true,
    // Ensure script/style/iframe contents are wiped (defense in depth)
    FORBID_CONTENTS: ['script', 'style', 'iframe', 'object', 'embed'],
  }).trim();

  const plainText = stripHtmlToPlainText(sanitized);
  const hasMath = /<math\b/i.test(sanitized) || /\$\$|\\\[|\\\(|\\frac|\\sqrt/.test(sanitized);
  const hasArabicRtl = ARABIC_CHAR_RE.test(plainText) || /dir=["']rtl["']/i.test(sanitized);
  const hasJavanese = JAVANESE_CHAR_RE.test(plainText);

  return {
    html: sanitized,
    plainText,
    detectedMedia,
    hasMath,
    hasArabicRtl,
    hasJavanese,
  };
}

export function buildSafeAuthorizedMediaImgTag(params: {
  primaryKey: string;
  thumbKey?: string;
  mobileKey?: string;
  fullKey?: string;
  width?: number;
  height?: number;
  role?: string;
  alt?: string;
}): string {
  const attrs: string[] = [
    `data-mas-media-key="${escapeHtmlAttr(params.primaryKey)}"`,
    params.thumbKey ? `data-mas-media-thumb="${escapeHtmlAttr(params.thumbKey)}"` : '',
    params.mobileKey ? `data-mas-media-mobile="${escapeHtmlAttr(params.mobileKey)}"` : '',
    params.fullKey ? `data-mas-media-full="${escapeHtmlAttr(params.fullKey)}"` : '',
    params.width && params.width > 0 ? `data-mas-media-w="${Math.round(params.width)}"` : '',
    params.height && params.height > 0 ? `data-mas-media-h="${Math.round(params.height)}"` : '',
    params.role ? `data-mas-media-role="${escapeHtmlAttr(params.role)}"` : '',
    `alt="${escapeHtmlAttr(params.alt || 'Ilustrasi soal ujian')}"`,
  ].filter(Boolean);
  return `<img ${attrs.join(' ')} />`;
}

/**
 * Normalizes PG, PGK, BS, and common Indonesian/English aliases into canonical MAS V4 types.
 */
export function normalizeQuestionTypeClient(raw: string): QuestionType {
  const upper = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (upper.includes('KOMPLEKS') || upper === 'PGK' || upper.includes('CHECK') || upper === 'MCMA') {
    return 'PGK';
  }
  if (upper.includes('BENAR') || upper === 'BS' || upper === 'B/S' || upper === 'TF') {
    return 'BS';
  }
  return 'PG';
}

export function normalizeAnswerKeyClient(jenis: QuestionType, rawKey: string): string {
  const input = String(rawKey ?? '').trim();
  if (!input) return '';

  if (jenis === 'PG') {
    const clean = input
      .toUpperCase()
      .replace(/[^A-E]/g, '')
      .slice(0, 1);
    return clean;
  }

  if (jenis === 'PGK') {
    const tokens = input
      .toUpperCase()
      .split(/[,;\s/|]+/)
      .map((t) => t.trim())
      .filter((t) => /^[A-E]$/.test(t));
    return Array.from(new Set(tokens)).sort().join(',');
  }

  // BS: ordered list of B / S tokens separated by comma (or compact string e.g. "BSB")
  const rawParts =
    /[,;\s/|]/.test(input)
      ? input.split(/[,;\s/|]+/)
      : input.split('');
  const normalized = rawParts
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean)
    .map((tok) => {
      if (tok === 'B' || tok === 'BENAR' || tok === 'T' || tok === 'TRUE' || tok === '1') return 'B';
      if (tok === 'S' || tok === 'SALAH' || tok === 'F' || tok === 'FALSE' || tok === '0') return 'S';
      return '?';
    });
  return normalized.join(',');
}

export interface SingleKeyPgkNormalizationResult {
  jenis_soal: QuestionType;
  kunci_jawaban: string;
  normalizedFromSingleKeyPgk: boolean;
  notice: string | null;
}

/**
 * Automatically normalizes single-key PGK items (only 1 distinct option A-E) into PG
 * while preserving multi-key PGK items (>= 2 distinct options).
 */
export function detectAndNormalizeSingleKeyPgk(input: {
  jenis_soal: QuestionType;
  kunci_jawaban: string;
  pertanyaan_html?: string;
}): SingleKeyPgkNormalizationResult {
  const normalizedKey = normalizeAnswerKeyClient(input.jenis_soal, input.kunci_jawaban);
  if (input.jenis_soal !== 'PGK') {
    return {
      jenis_soal: input.jenis_soal,
      kunci_jawaban: normalizedKey,
      normalizedFromSingleKeyPgk: false,
      notice: null,
    };
  }
  const tokens = normalizedKey
    .split(',')
    .map((t) => t.trim())
    .filter((t) => /^[A-E]$/.test(t));
  if (tokens.length === 1) {
    const singleKey = tokens[0]!;
    return {
      jenis_soal: 'PG',
      kunci_jawaban: singleKey,
      normalizedFromSingleKeyPgk: true,
      notice: `Dikonversi otomatis PGK → PG (kunci tunggal "${singleKey}").`,
    };
  }
  return {
    jenis_soal: 'PGK',
    kunci_jawaban: normalizedKey,
    normalizedFromSingleKeyPgk: false,
    notice: null,
  };
}

export function getOptionArray(q: Pick<QuestionValidationInput, 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e'>): string[] {
  return [q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e].map((v) => String(v ?? '').trim());
}

export function countNonEmptyStatements(
  q: Pick<QuestionValidationInput, 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e'>
): number {
  return getOptionArray(q).filter((v) => v.length > 0).length;
}

export function validateQuestionDraft(q: QuestionValidationInput): QuestionValidationIssue[] {
  const issues: QuestionValidationIssue[] = [];
  const idClean = String(q.id_soal ?? '').trim();
  if (!idClean) {
    issues.push({ field: 'id_soal', message: 'Kode/ID Soal wajib diisi (contoh: Q01).' });
  }

  const sanitized = sanitizeQuestionHtml(q.pertanyaan_html, { allowPendingImportMedia: false });
  const hasMathOnly = /<math\b/i.test(sanitized.html);
  const hasAuthorizedImage = /<img\b[^>]*data-mas-media-key=/i.test(sanitized.html);
  if (!sanitized.plainText && !hasMathOnly && !hasAuthorizedImage) {
    issues.push({
      field: 'pertanyaan_html',
      message: 'Teks, rumus, atau gambar pertanyaan wajib diisi.',
    });
  }

  if (sanitized.detectedMedia.length > 0) {
    issues.push({
      field: 'media',
      message: `${sanitized.detectedMedia.length} gambar/media belum terunggah atau format tidak diizinkan (SVG/base64 inline ditolak).`,
    });
  }

  const opts = getOptionArray(q);
  const nonEmptyCount = opts.filter((o) => o.length > 0).length;
  const optionLetters = ['A', 'B', 'C', 'D', 'E'] as const;

  if (!Number.isFinite(Number(q.poin)) || Number(q.poin) <= 0 || Number(q.poin) > 1000) {
    issues.push({
      field: 'poin',
      message: 'Bobot poin soal harus lebih dari 0 dan maksimal 1000.',
    });
  }

  const normKey = normalizeAnswerKeyClient(q.jenis_soal, q.kunci_jawaban);

  if (q.jenis_soal === 'PG') {
    if (nonEmptyCount < 2) {
      issues.push({
        field: 'options',
        message: 'Soal Pilihan Ganda (PG) membutuhkan minimal 2 pilihan jawaban (A dan B).',
      });
    }
    if (!/^[A-E]$/.test(normKey)) {
      issues.push({
        field: 'kunci_jawaban',
        message: 'Kunci jawaban PG harus tepat 1 huruf (A–E).',
      });
    } else {
      const idx = optionLetters.indexOf(normKey as (typeof optionLetters)[number]);
      if (idx >= 0 && !opts[idx]) {
        issues.push({
          field: 'kunci_jawaban',
          message: `Kunci jawaban "${normKey}" menunjuk ke opsi ${normKey} yang masih kosong.`,
        });
      }
    }
  } else if (q.jenis_soal === 'PGK') {
    if (nonEmptyCount < 2) {
      issues.push({
        field: 'options',
        message: 'Soal Pilihan Ganda Kompleks (PGK) membutuhkan minimal 2 pilihan jawaban.',
      });
    }
    if (!/^[A-E](,[A-E])*$/.test(normKey)) {
      issues.push({
        field: 'kunci_jawaban',
        message: 'Kunci jawaban PGK harus berisi minimal 1 huruf valid A–E (contoh: A,C).',
      });
    } else {
      const missingOpt = normKey
        .split(',')
        .find((letter) => !opts[optionLetters.indexOf(letter as (typeof optionLetters)[number])]);
      if (missingOpt) {
        issues.push({
          field: 'kunci_jawaban',
          message: `Kunci PGK "${normKey}" menunjuk opsi ${missingOpt} yang masih kosong.`,
        });
      }
    }
  } else if (q.jenis_soal === 'BS') {
    // Check contiguous statements from A..E so matrix index aligns reliably
    let seenEmpty = false;
    let hasGap = false;
    for (const val of opts) {
      if (!val) seenEmpty = true;
      else if (seenEmpty) {
        hasGap = true;
        break;
      }
    }
    if (nonEmptyCount < 1) {
      issues.push({
        field: 'options',
        message: 'Soal Benar/Salah (BS) membutuhkan minimal 1 pernyataan pada baris Opsi A.',
      });
    } else if (hasGap) {
      issues.push({
        field: 'options',
        message: 'Pernyataan Benar/Salah harus berurutan tanpa baris kosong di tengah (Opsi A..E).',
      });
    }

    if (!/^[BS](,[BS])*$/.test(normKey)) {
      issues.push({
        field: 'kunci_jawaban',
        message: 'Kunci jawaban BS harus berisi huruf B atau S untuk tiap pernyataan (contoh: B,S,B).',
      });
    } else {
      const keyTokens = normKey.split(',');
      if (nonEmptyCount > 0 && keyTokens.length !== nonEmptyCount) {
        issues.push({
          field: 'kunci_jawaban',
          message: `Jumlah kunci BS (${keyTokens.length}) harus sama dengan jumlah pernyataan aktif (${nonEmptyCount}).`,
        });
      }
    }
  }

  return issues;
}
