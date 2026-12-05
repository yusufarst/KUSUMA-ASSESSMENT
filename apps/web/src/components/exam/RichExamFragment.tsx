import React, { useEffect, useMemo, useState } from 'react';
import {
  ExamMediaFetchPriority,
  ExamMediaVariant,
  MediaScopeContext,
  ParsedExamMediaImgDescriptor,
} from '@/lib/examMedia';
import { sanitizeQuestionHtml } from '@/lib/questionSanitizer';
import type { SmartImportMediaAsset } from '@/lib/smartImport/types';
import { ExamMediaImage } from './ExamMediaImage';

export interface RichExamFragmentProps {
  htmlOrText: string;
  accessToken?: string;
  scope?: MediaScopeContext;
  variant?: ExamMediaVariant;
  priority?: ExamMediaFetchPriority;
  compact?: boolean;
  allowZoom?: boolean;
  className?: string;
  localImportAssets?: SmartImportMediaAsset[];
  renderMathHtml?: (sanitizedHtml: string) => string;
}

type FragmentSegment =
  | { kind: 'html'; html: string }
  | { kind: 'media'; descriptor: ParsedExamMediaImgDescriptor }
  | { kind: 'localMedia'; asset: SmartImportMediaAsset };

const SAFE_IMG_TAG_RE = /<img\b([^>]*)>/gi;

function parseAttr(attrs: string, name: string): string {
  const doubleRe = new RegExp(`${name}=["']([^"']*)["']`, 'i');
  const m = doubleRe.exec(attrs);
  if (!m) return '';
  return m[1]
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function splitSafeHtmlMediaSegments(sanitizedHtml: string): FragmentSegment[] {
  if (!sanitizedHtml) return [];
  const segments: FragmentSegment[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  SAFE_IMG_TAG_RE.lastIndex = 0;

  while ((match = SAFE_IMG_TAG_RE.exec(sanitizedHtml)) !== null) {
    if (match.index > lastIdx) {
      const htmlSlice = sanitizedHtml.slice(lastIdx, match.index);
      if (htmlSlice.trim()) {
        segments.push({ kind: 'html', html: htmlSlice });
      }
    }
    const attrs = match[1] || '';
    const primaryKey = parseAttr(attrs, 'data-mas-media-key');
    const importId = parseAttr(attrs, 'data-mas-import-media-id');
    if (primaryKey) {
      const wRaw = Number.parseInt(parseAttr(attrs, 'data-mas-media-w'), 10);
      const hRaw = Number.parseInt(parseAttr(attrs, 'data-mas-media-h'), 10);
      segments.push({
        kind: 'media',
        descriptor: {
          primaryKey,
          thumbKey: parseAttr(attrs, 'data-mas-media-thumb') || primaryKey,
          mobileKey: parseAttr(attrs, 'data-mas-media-mobile') || primaryKey,
          fullKey: parseAttr(attrs, 'data-mas-media-full') || primaryKey,
          alt: parseAttr(attrs, 'alt') || 'Ilustrasi soal ujian',
          width: Number.isFinite(wRaw) && wRaw > 0 ? wRaw : undefined,
          height: Number.isFinite(hRaw) && hRaw > 0 ? hRaw : undefined,
          role: parseAttr(attrs, 'data-mas-media-role') || undefined,
        },
      });
    } else if (importId) {
      segments.push({
        kind: 'media',
        descriptor: {
          primaryKey: `import://${importId}`,
          thumbKey: `import://${importId}`,
          mobileKey: `import://${importId}`,
          fullKey: `import://${importId}`,
          alt: parseAttr(attrs, 'alt') || 'Pratinjau gambar impor',
        },
      });
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < sanitizedHtml.length) {
    const tail = sanitizedHtml.slice(lastIdx);
    if (tail.trim()) {
      segments.push({ kind: 'html', html: tail });
    }
  }

  return segments;
}

const LocalImportAssetPreview: React.FC<{
  asset: SmartImportMediaAsset;
  compact?: boolean;
}> = ({ asset, compact }) => {
  const [url, setUrl] = useState<string>('');
  useEffect(() => {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const copy = new Uint8Array(asset.bytes.byteLength);
    copy.set(asset.bytes);
    const created = URL.createObjectURL(new Blob([copy], { type: asset.mimeType }));
    setUrl(created);
    return () => {
      URL.revokeObjectURL(created);
    };
  }, [asset.bytes, asset.mimeType]);

  if (!url) return null;
  return (
    <img
      src={url}
      alt={asset.altText}
      className={`block max-w-full h-auto rounded-lg border border-[var(--border-subtle)] bg-white object-contain ${
        compact ? 'max-h-[160px]' : 'max-h-[280px]'
      }`}
    />
  );
};

export const RichExamFragment: React.FC<RichExamFragmentProps> = ({
  htmlOrText,
  accessToken,
  scope,
  variant = 'mobile',
  priority = 'HIGH',
  compact = false,
  allowZoom = true,
  className,
  localImportAssets,
  renderMathHtml,
}) => {
  const localById = useMemo(
    () => new Map((localImportAssets ?? []).map((a) => [a.id, a])),
    [localImportAssets]
  );

  const segments = useMemo(() => {
    const allowPending = Boolean(localImportAssets && localImportAssets.length > 0);
    const clean = sanitizeQuestionHtml(htmlOrText, { allowPendingImportMedia: allowPending });
    const rawSegs = splitSafeHtmlMediaSegments(clean.html);
    return rawSegs.map((seg): FragmentSegment => {
      if (seg.kind === 'html') {
        return {
          kind: 'html',
          html: renderMathHtml ? renderMathHtml(seg.html) : seg.html,
        };
      }
      if (seg.kind === 'media' && seg.descriptor.primaryKey.startsWith('import://')) {
        const importId = seg.descriptor.primaryKey.slice('import://'.length);
        const found = localById.get(importId);
        if (found) {
          return { kind: 'localMedia', asset: found };
        }
      }
      return seg;
    });
  }, [htmlOrText, localById, localImportAssets, renderMathHtml]);

  if (segments.length === 0) return null;

  return (
    <div className={className || 'space-y-1.5'}>
      {segments.map((seg, idx) =>
        seg.kind === 'localMedia' ? (
          <LocalImportAssetPreview key={`${seg.asset.id}-${idx}`} asset={seg.asset} compact={compact} />
        ) : seg.kind === 'media' ? (
          <ExamMediaImage
            key={`${seg.descriptor.primaryKey}-${idx}`}
            descriptor={seg.descriptor}
            variant={variant}
            priority={priority}
            accessToken={accessToken}
            scope={scope}
            compact={compact}
            allowZoom={allowZoom}
          />
        ) : (
          <div
            key={`html-${idx}`}
            className="prose-exam max-w-full break-words [&_table]:my-0 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-[var(--border-subtle)] [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:align-top [&_th]:border [&_th]:border-[var(--border-subtle)] [&_th]:bg-[var(--bg-subtle)] [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:align-top"
            dangerouslySetInnerHTML={{
              __html: /<table\b/i.test(seg.html)
                ? seg.html.replace(
                    /<table\b[\s\S]*?<\/table>/gi,
                    (tableMarkup) =>
                      `<div class="mas-exam-table-scroll my-3 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">${tableMarkup}</div>`
                  )
                : seg.html,
            }}
          />
        )
      )}
    </div>
  );
};
