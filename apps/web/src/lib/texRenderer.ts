import DOMPurify from 'dompurify';

type KatexModule = typeof import('katex');

let katexLoaderPromise: Promise<KatexModule> | null = null;
let katexHasLoaded = false;

const MATHML_TAG_RE = /<math\b[\s\S]*?<\/math>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

function stripHtmlAndMathMl(input: string): string {
  return input.replace(MATHML_TAG_RE, ' ').replace(HTML_TAG_RE, ' ');
}

function findNextUnescapedDollar(text: string, fromIdx: number): number {
  for (let i = fromIdx; i < text.length; i += 1) {
    if (text[i] === '$' && (i === 0 || text[i - 1] !== '\\')) {
      return i;
    }
  }
  return -1;
}

function extractInlineDollarEnd(text: string, openIdx: number): number {
  // Inline single-$ delimiter rules: must not start with whitespace, must not cross newline,
  // closing $ must not be preceded by whitespace or followed by a digit (avoids "$5 ... $10" currency).
  if (openIdx + 1 >= text.length || /\s/.test(text[openIdx + 1] ?? '')) {
    return -1;
  }
  const closeIdx = findNextUnescapedDollar(text, openIdx + 1);
  if (closeIdx <= openIdx + 1) return -1;
  const inner = text.slice(openIdx + 1, closeIdx);
  if (inner.includes('\n') || /\s$/.test(inner)) return -1;
  const nextChar = text[closeIdx + 1];
  if (nextChar !== undefined && /\d/.test(nextChar)) return -1;
  return closeIdx;
}

interface TextToken {
  kind: 'text' | 'tex';
  value: string;
  displayMode?: boolean;
}

function tokenizePlainTextWithTex(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  let i = 0;
  let plainStart = 0;

  const pushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ kind: 'text', value: text.slice(plainStart, end) });
    }
  };

  while (i < text.length) {
    if (text.startsWith('$$', i) && (i === 0 || text[i - 1] !== '\\')) {
      const close = text.indexOf('$$', i + 2);
      if (close > i + 2) {
        pushPlain(i);
        tokens.push({ kind: 'tex', value: text.slice(i + 2, close), displayMode: true });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (text.startsWith('\\[', i)) {
      const close = text.indexOf('\\]', i + 2);
      if (close > i + 2) {
        pushPlain(i);
        tokens.push({ kind: 'tex', value: text.slice(i + 2, close), displayMode: true });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (text.startsWith('\\(', i)) {
      const close = text.indexOf('\\)', i + 2);
      if (close > i + 2) {
        pushPlain(i);
        tokens.push({ kind: 'tex', value: text.slice(i + 2, close), displayMode: false });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (text[i] === '$' && text[i + 1] !== '$' && (i === 0 || text[i - 1] !== '\\')) {
      const close = extractInlineDollarEnd(text, i);
      if (close > i + 1) {
        pushPlain(i);
        tokens.push({ kind: 'tex', value: text.slice(i + 1, close), displayMode: false });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  pushPlain(text.length);
  return tokens;
}

export function containsTexDelimiters(htmlOrText: string): boolean {
  if (!htmlOrText) return false;
  const plain = stripHtmlAndMathMl(htmlOrText);
  if (
    !plain.includes('$') &&
    !plain.includes('\\(') &&
    !plain.includes('\\[')
  ) {
    return false;
  }
  return tokenizePlainTextWithTex(plain).some((tok) => tok.kind === 'tex');
}

export function isKatexEngineLoaded(): boolean {
  return katexHasLoaded;
}

async function loadKatexLazy(): Promise<KatexModule> {
  if (!katexLoaderPromise) {
    katexLoaderPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([katexMod]) => {
      katexHasLoaded = true;
      return katexMod;
    });
  }
  return katexLoaderPromise;
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderTexSegmentList(
  katexMod: KatexModule,
  rawText: string,
  alreadyEscapedHtml: boolean
): string {
  const tokens = tokenizePlainTextWithTex(rawText);
  if (!tokens.some((t) => t.kind === 'tex')) {
    return alreadyEscapedHtml ? rawText : escapeHtmlText(rawText);
  }

  return tokens
    .map((tok) => {
      if (tok.kind === 'text') {
        return alreadyEscapedHtml ? tok.value : escapeHtmlText(tok.value);
      }
      const unescapedExpr = alreadyEscapedHtml
        ? tok.value
            .replaceAll('&lt;', '<')
            .replaceAll('&gt;', '>')
            .replaceAll('&amp;', '&')
            .replaceAll('&quot;', '"')
        : tok.value;

      return katexMod.default.renderToString(unescapedExpr, {
        displayMode: Boolean(tok.displayMode),
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'htmlAndMathml',
      });
    })
    .join('');
}

function sanitizeRenderedOutput(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true },
    ADD_ATTR: ['dir', 'lang', 'display', 'class', 'aria-hidden', 'style'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
  });
}

/**
 * Lazily loads KaTeX ONLY when TeX delimiters exist outside MathML/HTML tags.
 */
export async function renderHtmlWithLazyTex(sanitizedHtml: string): Promise<string> {
  if (!containsTexDelimiters(sanitizedHtml)) {
    return sanitizedHtml;
  }

  const katexMod = await loadKatexLazy();

  // Split around existing <math>...</math> and HTML tags so tags/MathML are untouched
  const segmentRe = /(<math\b[\s\S]*?<\/math>|<[^>]+>)/gi;
  const parts = sanitizedHtml.split(segmentRe);

  const rebuilt = parts
    .map((part, idx) => {
      // Odd indices are matched <math> blocks or <tag> markers
      if (idx % 2 === 1 || !part) return part;
      return renderTexSegmentList(katexMod, part, true);
    })
    .join('');

  return sanitizeRenderedOutput(rebuilt);
}

export async function renderPlainTextWithLazyTex(plainText: string): Promise<string> {
  const katexMod = await loadKatexLazy();
  const rendered = renderTexSegmentList(katexMod, plainText, false);
  return sanitizeRenderedOutput(rendered);
}
