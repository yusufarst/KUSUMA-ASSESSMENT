export interface OmmlExtractionResult {
  patchedDocumentXml: string;
  mathMlByPlaceholder: Map<string, string>;
  equationsConverted: number;
  unsupportedConstructs: string[];
  drawingMediaCount: number;
  drawingMediaLabels: string[];
}

const MATH_CHAR_OPERATOR_RE = /^[=+\-*/<>≤≥≠≈≡±×÷·∙⋅∑∏∫∂∇√∞∩∪⊂⊃⊆⊇∈∉∧∨¬⇒⇔∀∃°′″()[\]{},.;:!|]+$/;

function localName(node: Element): string {
  return node.localName || node.tagName.replace(/^[^:]+:/, '');
}

function childElements(parent: Element, matchLocal?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const child = parent.childNodes[i];
    if (child && child.nodeType === 1) {
      const el = child as Element;
      if (!matchLocal || localName(el) === matchLocal) {
        out.push(el);
      }
    }
  }
  return out;
}

function firstChild(parent: Element, matchLocal: string): Element | null {
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const child = parent.childNodes[i];
    if (child && child.nodeType === 1) {
      const el = child as Element;
      if (localName(el) === matchLocal) return el;
    }
  }
  return null;
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getPropertyVal(node: Element | null, childProp: string): string | null {
  if (!node) return null;
  const target = firstChild(node, childProp);
  if (!target) return null;
  return (
    target.getAttribute('m:val') ??
    target.getAttribute('val') ??
    target.getAttribute('w:val') ??
    null
  );
}

function tokenizeMathTextToMathMl(raw: string): string {
  if (!raw) return '';
  const tokens = raw.match(
    /\d+(?:[.,]\d+)?|sin|cos|tan|cot|sec|csc|log|ln|lim|max|min|det|gcd|mod|[A-Za-z\u0391-\u03C9]+|[^\s]/g
  );
  if (!tokens) return `<mtext>${escapeXmlText(raw)}</mtext>`;

  return tokens
    .map((tok) => {
      if (/^\d+(?:[.,]\d+)?$/.test(tok)) {
        return `<mn>${escapeXmlText(tok)}</mn>`;
      }
      if (/^(?:sin|cos|tan|cot|sec|csc|log|ln|lim|max|min|det|gcd|mod)$/.test(tok)) {
        return `<mi mathvariant="normal">${tok}</mi>`;
      }
      if (MATH_CHAR_OPERATOR_RE.test(tok)) {
        return `<mo>${escapeXmlText(tok)}</mo>`;
      }
      if (/^[A-Za-z\u0391-\u03C9]+$/.test(tok)) {
        if (tok.length === 1) return `<mi>${escapeXmlText(tok)}</mi>`;
        // Multi-letter identifier chunk split into individual variable <mi> unless explicitly text
        return tok
          .split('')
          .map((ch) => `<mi>${escapeXmlText(ch)}</mi>`)
          .join('');
      }
      return `<mtext>${escapeXmlText(tok)}</mtext>`;
    })
    .join('');
}

function collectRunText(node: Element): string {
  let out = '';
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes[i];
    if (!child) continue;
    if (child.nodeType === 3) {
      out += child.nodeValue ?? '';
    } else if (child.nodeType === 1) {
      const el = child as Element;
      const name = localName(el);
      if (name === 't') {
        out += el.textContent ?? '';
      } else if (name === 'rPr' || name === 'ctrlPr') {
        // skip formatting properties
      } else {
        out += collectRunText(el);
      }
    }
  }
  return out;
}

function convertNodeChildrenToMathMl(parent: Element, unsupported: Set<string>): string {
  const parts: string[] = [];
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const child = parent.childNodes[i];
    if (child && child.nodeType === 1) {
      const converted = convertOmmlElement(child as Element, unsupported);
      if (converted) parts.push(converted);
    }
  }
  if (parts.length === 0) return '<mrow></mrow>';
  if (parts.length === 1) return parts[0];
  return `<mrow>${parts.join('')}</mrow>`;
}

function convertOmmlElement(el: Element, unsupported: Set<string>): string {
  const name = localName(el);

  switch (name) {
    case 'oMath':
    case 'oMathPara':
    case 'e':
    case 'num':
    case 'den':
    case 'sub':
    case 'sup':
    case 'deg':
    case 'lim':
    case 'fName':
    case 'box':
    case 'arg':
      return convertNodeChildrenToMathMl(el, unsupported);

    case 'r': {
      const pr = firstChild(el, 'rPr');
      const nor = pr ? firstChild(pr, 'nor') : null;
      const txt = collectRunText(el);
      if (!txt) return '';
      if (nor) {
        return `<mtext>${escapeXmlText(txt)}</mtext>`;
      }
      return tokenizeMathTextToMathMl(txt);
    }

    case 't': {
      const txt = el.textContent ?? '';
      return txt ? tokenizeMathTextToMathMl(txt) : '';
    }

    case 'f': {
      const pr = firstChild(el, 'fPr');
      const fType = getPropertyVal(pr, 'type');
      const numEl = firstChild(el, 'num');
      const denEl = firstChild(el, 'den');
      const numMl = numEl ? convertNodeChildrenToMathMl(numEl, unsupported) : '<mrow></mrow>';
      const denMl = denEl ? convertNodeChildrenToMathMl(denEl, unsupported) : '<mrow></mrow>';
      if (fType === 'noBar') {
        return `<mfrac linethickness="0">${numMl}${denMl}</mfrac>`;
      }
      if (fType === 'skw' || fType === 'lin') {
        return `<mrow>${numMl}<mo>/</mo>${denMl}</mrow>`;
      }
      return `<mfrac>${numMl}${denMl}</mfrac>`;
    }

    case 'sSup': {
      const baseEl = firstChild(el, 'e');
      const supEl = firstChild(el, 'sup');
      return `<msup>${baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'}${
        supEl ? convertOmmlElement(supEl, unsupported) : '<mrow></mrow>'
      }</msup>`;
    }

    case 'sSub': {
      const baseEl = firstChild(el, 'e');
      const subEl = firstChild(el, 'sub');
      return `<msub>${baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'}${
        subEl ? convertOmmlElement(subEl, unsupported) : '<mrow></mrow>'
      }</msub>`;
    }

    case 'sSubSup': {
      const baseEl = firstChild(el, 'e');
      const subEl = firstChild(el, 'sub');
      const supEl = firstChild(el, 'sup');
      return `<msubsup>${baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'}${
        subEl ? convertOmmlElement(subEl, unsupported) : '<mrow></mrow>'
      }${supEl ? convertOmmlElement(supEl, unsupported) : '<mrow></mrow>'}</msubsup>`;
    }

    case 'rad': {
      const radEl = firstChild(el, 'e');
      const degEl = firstChild(el, 'deg');
      const bodyMl = radEl ? convertOmmlElement(radEl, unsupported) : '<mrow></mrow>';
      const degMl = degEl ? convertOmmlElement(degEl, unsupported) : '';
      const hasDegreeText = degEl && collectRunText(degEl).trim().length > 0;
      if (hasDegreeText && degMl) {
        return `<mroot>${bodyMl}${degMl}</mroot>`;
      }
      return `<msqrt>${bodyMl}</msqrt>`;
    }

    case 'nary': {
      const pr = firstChild(el, 'naryPr');
      const opChr = getPropertyVal(pr, 'chr') ?? '∫';
      const subEl = firstChild(el, 'sub');
      const supEl = firstChild(el, 'sup');
      const eEl = firstChild(el, 'e');
      const subMl = subEl && collectRunText(subEl).trim() ? convertOmmlElement(subEl, unsupported) : '';
      const supMl = supEl && collectRunText(supEl).trim() ? convertOmmlElement(supEl, unsupported) : '';
      const bodyMl = eEl ? convertOmmlElement(eEl, unsupported) : '<mrow></mrow>';
      const opTag = `<mo>${escapeXmlText(opChr)}</mo>`;
      let prefix = opTag;
      if (subMl && supMl) {
        prefix = `<msubsup>${opTag}${subMl}${supMl}</msubsup>`;
      } else if (subMl) {
        prefix = `<msub>${opTag}${subMl}</msub>`;
      } else if (supMl) {
        prefix = `<msup>${opTag}${supMl}</msup>`;
      }
      return `<mrow>${prefix}${bodyMl}</mrow>`;
    }

    case 'd': {
      const pr = firstChild(el, 'dPr');
      const beg = getPropertyVal(pr, 'begChr') ?? '(';
      const end = getPropertyVal(pr, 'endChr') ?? ')';
      const sep = getPropertyVal(pr, 'sepChr') ?? '|';
      const items = childElements(el, 'e').map((item) => convertOmmlElement(item, unsupported));
      const inner = items.join(`<mo>${escapeXmlText(sep)}</mo>`);
      return `<mrow>${beg ? `<mo>${escapeXmlText(beg)}</mo>` : ''}${inner}${
        end ? `<mo>${escapeXmlText(end)}</mo>` : ''
      }</mrow>`;
    }

    case 'm': {
      const rows = childElements(el, 'mr')
        .map((mr) => {
          const cells = childElements(mr, 'e')
            .map((cell) => `<mtd>${convertOmmlElement(cell, unsupported)}</mtd>`)
            .join('');
          return `<mtr>${cells}</mtr>`;
        })
        .join('');
      return `<mtable>${rows}</mtable>`;
    }

    case 'eqArr': {
      const rows = childElements(el, 'e')
        .map((row) => `<mtr><mtd>${convertOmmlElement(row, unsupported)}</mtd></mtr>`)
        .join('');
      return `<mtable>${rows}</mtable>`;
    }

    case 'limLow': {
      const baseEl = firstChild(el, 'e');
      const limEl = firstChild(el, 'lim');
      return `<munder>${baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'}${
        limEl ? convertOmmlElement(limEl, unsupported) : '<mrow></mrow>'
      }</munder>`;
    }

    case 'limUpp': {
      const baseEl = firstChild(el, 'e');
      const limEl = firstChild(el, 'lim');
      return `<mover>${baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'}${
        limEl ? convertOmmlElement(limEl, unsupported) : '<mrow></mrow>'
      }</mover>`;
    }

    case 'bar': {
      const baseEl = firstChild(el, 'e');
      const pr = firstChild(el, 'barPr');
      const pos = getPropertyVal(pr, 'pos') ?? 'top';
      const baseMl = baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>';
      return pos === 'bot'
        ? `<munder>${baseMl}<mo>_</mo></munder>`
        : `<mover>${baseMl}<mo>¯</mo></mover>`;
    }

    case 'acc': {
      const baseEl = firstChild(el, 'e');
      const pr = firstChild(el, 'accPr');
      const chr = getPropertyVal(pr, 'chr') ?? '^';
      const baseMl = baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>';
      return `<mover accent="true">${baseMl}<mo>${escapeXmlText(chr)}</mo></mover>`;
    }

    case 'func': {
      const fnEl = firstChild(el, 'fName');
      const eEl = firstChild(el, 'e');
      return `<mrow>${fnEl ? convertOmmlElement(fnEl, unsupported) : ''}${
        eEl ? convertOmmlElement(eEl, unsupported) : ''
      }</mrow>`;
    }

    case 'groupChr': {
      const baseEl = firstChild(el, 'e');
      const pr = firstChild(el, 'groupChrPr');
      const chr = getPropertyVal(pr, 'chr') ?? '⏟';
      const pos = getPropertyVal(pr, 'pos') ?? 'bot';
      const baseMl = baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>';
      return pos === 'top'
        ? `<mover>${baseMl}<mo>${escapeXmlText(chr)}</mo></mover>`
        : `<munder>${baseMl}<mo>${escapeXmlText(chr)}</mo></munder>`;
    }

    case 'borderBox': {
      const baseEl = firstChild(el, 'e');
      return `<menclose notation="box">${
        baseEl ? convertOmmlElement(baseEl, unsupported) : '<mrow></mrow>'
      }</menclose>`;
    }

    case 'oMathParaPr':
    case 'rPr':
    case 'fPr':
    case 'radPr':
    case 'naryPr':
    case 'dPr':
    case 'mPr':
    case 'sSupPr':
    case 'sSubPr':
    case 'sSubSupPr':
    case 'barPr':
    case 'accPr':
    case 'funcPr':
    case 'groupChrPr':
    case 'boxPr':
    case 'borderBoxPr':
    case 'limLowPr':
    case 'limUppPr':
    case 'eqArrPr':
    case 'ctrlPr':
      return '';

    default: {
      unsupported.add(`m:${name}`);
      const fallback = collectRunText(el).trim();
      return fallback ? `<mtext>${escapeXmlText(fallback)}</mtext>` : '';
    }
  }
}

export function ommlElementToMathMlString(
  ommlNode: Element,
  unsupportedOut: Set<string>,
  displayBlock = false
): string {
  const inner = convertOmmlElement(ommlNode, unsupportedOut);
  const displayAttr = displayBlock ? ' display="block"' : '';
  return `<math xmlns="http://www.w3.org/1998/Math/MathML"${displayAttr}>${inner}</math>`;
}

/**
 * Preprocesses `word/document.xml` from a DOCX archive:
 * 1. Detects Word drawings/images (`w:drawing`, `w:pict`, `v:imagedata`) for quarantine reporting.
 * 2. Replaces every `<m:oMathPara>` / standalone `<m:oMath>` node with a clean `<w:r><w:t>` placeholder token
 *    so Mammoth converts surrounding tables/paragraphs/formatting without losing Word equations.
 */
export function extractAndReplaceDocxOmml(documentXml: string): OmmlExtractionResult {
  const mathMlByPlaceholder = new Map<string, string>();
  const unsupported = new Set<string>();
  const drawingMediaLabels: string[] = [];

  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return {
      patchedDocumentXml: documentXml,
      mathMlByPlaceholder,
      equationsConverted: 0,
      unsupportedConstructs: [],
      drawingMediaCount: 0,
      drawingMediaLabels: [],
    };
  }

  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(documentXml, 'application/xml');
  const parseErrors = xmlDoc.getElementsByTagName('parsererror');
  if (parseErrors.length > 0) {
    const detail = (parseErrors[0]?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return {
      patchedDocumentXml: documentXml,
      mathMlByPlaceholder,
      equationsConverted: 0,
      unsupportedConstructs: [
        `XML document.xml tidak valid untuk ekstraksi rumus OMML${detail ? ` (${detail})` : ''}`,
      ],
      drawingMediaCount: 0,
      drawingMediaLabels: [],
    };
  }

  const wNs = xmlDoc.documentElement.lookupNamespaceURI('w') ?? 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const drawings = Array.from(xmlDoc.getElementsByTagName('*')).filter((el) => {
    const ln = localName(el);
    if (ln === 'drawing') return true;
    if (ln === 'pict') {
      // Skip legacy VML fallback inside <mc:AlternateContent><mc:Fallback> when a <w:drawing> already exists
      let cur: Element | null = el.parentElement;
      while (cur) {
        if (localName(cur) === 'Fallback') {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    }
    return false;
  });

  drawings.forEach((drw, idx) => {
    const docPr = Array.from(drw.getElementsByTagName('*')).find((c) => localName(c) === 'docPr');
    const nameAttr = docPr?.getAttribute('descr') || docPr?.getAttribute('name') || `Gambar Word #${idx + 1}`;
    drawingMediaLabels.push(nameAttr);
  });

  let eqIndex = 0;

  // Replace block <m:oMathPara> first so inner <m:oMath> are converted as display math
  const allElementsSnapshot = Array.from(xmlDoc.getElementsByTagName('*'));
  for (const el of allElementsSnapshot) {
    if (localName(el) !== 'oMathPara' || !el.parentNode) continue;
    const token = `__MASV4_MATHML_${eqIndex}__`;
    eqIndex += 1;

    const innerMath = childElements(el, 'oMath');
    const innerMl =
      innerMath.length > 0
        ? innerMath.map((m) => convertOmmlElement(m, unsupported)).join('')
        : convertNodeChildrenToMathMl(el, unsupported);
    mathMlByPlaceholder.set(
      token,
      `<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">${innerMl}</math>`
    );

    const runEl = xmlDoc.createElementNS(wNs, 'w:r');
    const txtEl = xmlDoc.createElementNS(wNs, 'w:t');
    txtEl.textContent = token;
    runEl.appendChild(txtEl);
    el.parentNode.replaceChild(runEl, el);
  }

  // Replace remaining inline <m:oMath>
  const remainingMath = Array.from(xmlDoc.getElementsByTagName('*')).filter(
    (el) => localName(el) === 'oMath' && Boolean(el.parentNode)
  );
  for (const el of remainingMath) {
    const token = `__MASV4_MATHML_${eqIndex}__`;
    eqIndex += 1;
    const ml = ommlElementToMathMlString(el, unsupported, false);
    mathMlByPlaceholder.set(token, ml);

    const runEl = xmlDoc.createElementNS(wNs, 'w:r');
    const txtEl = xmlDoc.createElementNS(wNs, 'w:t');
    txtEl.textContent = token;
    runEl.appendChild(txtEl);
    el.parentNode!.replaceChild(runEl, el);
  }

  const serializer = new XMLSerializer();
  return {
    patchedDocumentXml: serializer.serializeToString(xmlDoc),
    mathMlByPlaceholder,
    equationsConverted: eqIndex,
    unsupportedConstructs: Array.from(unsupported),
    drawingMediaCount: drawings.length,
    drawingMediaLabels,
  };
}

export function restoreMathMlPlaceholders(
  html: string,
  mathMlByPlaceholder: Map<string, string>
): string {
  if (!html || mathMlByPlaceholder.size === 0) return html;
  let result = html;
  for (const [token, mathMl] of mathMlByPlaceholder.entries()) {
    result = result.replaceAll(token, mathMl);
  }
  return result;
}
