import React, { useEffect, useMemo, useState } from 'react';
import { Lock, ZoomIn } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { sanitizeQuestionHtml } from '@/lib/questionSanitizer';
import { containsTexDelimiters, renderHtmlWithLazyTex } from '@/lib/texRenderer';
import type { MediaScopeContext } from '@/lib/examMedia';
import type { ExamFontSize, ExamScript, RenderableQuestion } from '@/types/domain';
import { PrototypeLimitDiagramFallback } from './PrototypeLimitDiagramFallback';
import { RichExamFragment } from './RichExamFragment';

const FONT_SIZE_PRESETS: Record<ExamFontSize, { size: string; lineHeight: string }> = {
  standard: { size: 'clamp(1rem, 0.96rem + 0.25vw, 1.0625rem)', lineHeight: '1.68' },
  medium: { size: 'clamp(1.0625rem, 1.02rem + 0.35vw, 1.1875rem)', lineHeight: '1.7' },
  large: { size: 'clamp(1.1875rem, 1.12rem + 0.45vw, 1.3125rem)', lineHeight: '1.72' },
};

export interface SpecialContentRendererProps {
  question: RenderableQuestion;
  fontSize: ExamFontSize;
  script: ExamScript;
  accessToken?: string;
  scope?: MediaScopeContext;
}

export const SpecialContentRenderer: React.FC<SpecialContentRendererProps> = ({
  question,
  fontSize,
  script,
  accessToken,
  scope,
}) => {
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const sanitizedResult = useMemo(
    () => sanitizeQuestionHtml(question.pertanyaan_html),
    [question.pertanyaan_html]
  );
  const sanitizedHtml = sanitizedResult.html;

  const hasTexExpressions = useMemo(() => containsTexDelimiters(sanitizedHtml), [sanitizedHtml]);
  const [texEnhancedHtml, setTexEnhancedHtml] = useState<string | null>(null);

  useEffect(() => {
    if (!hasTexExpressions) {
      setTexEnhancedHtml(null);
      return;
    }
    let active = true;
    void renderHtmlWithLazyTex(sanitizedHtml)
      .then((rendered) => {
        if (active) setTexEnhancedHtml(rendered);
      })
      .catch(() => {
        if (active) setTexEnhancedHtml(null);
      });
    return () => {
      active = false;
    };
  }, [hasTexExpressions, sanitizedHtml]);

  const displayedHtml = hasTexExpressions && texEnhancedHtml ? texEnhancedHtml : sanitizedHtml;

  const hasJavaneseText =
    Boolean(question.requiresJavaneseFontHint) || /[\uA980-\uA9DF]/.test(question.pertanyaan_html);
  const hasArabicText =
    Boolean(question.hasRtlSegment) || /[\u0600-\u06FF]/.test(question.pertanyaan_html);
  const effectiveLang =
    question.lang ?? (hasArabicText && !hasJavaneseText ? 'ar' : hasJavaneseText ? 'jv' : 'id');
  const hasLockedMediaKeys = Array.isArray(question.media_keys) && question.media_keys.length > 0;
  const hasEmbeddedStemMediaTags =
    /data-mas-(?:media-key|import-media-id)=["']|<table\b|<img\b|<math\b/i.test(displayedHtml);
  const canRenderProtectedMedia = Boolean(accessToken && scope?.userId);

  const preset = FONT_SIZE_PRESETS[fontSize];
  const readingStyle = {
    '--exam-font-size': preset.size,
    '--exam-line-height': preset.lineHeight,
  } as React.CSSProperties;

  return (
    <div className="space-y-2.5">
      {hasEmbeddedStemMediaTags ? (
        <div
          lang={effectiveLang}
          dir="auto"
          data-script={script}
          style={readingStyle}
          className="exam-reading-surface mixed-script-isolated w-full text-[var(--fg-primary)] sm:rounded-lg sm:border sm:border-[var(--border-subtle)] sm:bg-[var(--bg-subtle)] sm:px-3.5 sm:py-3"
        >
          <RichExamFragment
            htmlOrText={displayedHtml}
            accessToken={accessToken}
            scope={scope}
            variant="mobile"
            priority="HIGH"
            allowZoom
          />
        </div>
      ) : (
        <div
          lang={effectiveLang}
          dir="auto"
          data-script={script}
          style={readingStyle}
          className="exam-reading-surface mixed-script-isolated w-full text-[var(--fg-primary)] sm:rounded-lg sm:border sm:border-[var(--border-subtle)] sm:bg-[var(--bg-subtle)] sm:px-3.5 sm:py-3"
          dangerouslySetInnerHTML={{ __html: displayedHtml }}
        />
      )}

      {hasJavaneseText && (script === 'jawa-text' || script === 'jawa-ngayogyan') && (
        <p className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--fg-secondary)]">
          Catatan font aksara: Jika font sistem perangkat belum memasang{' '}
          <em>Javanese Text</em> atau <em>Nyk Ngayogyan</em>, tampilan otomatis memakai cadangan{' '}
          <em>Noto Sans Javanese</em> agar tetap terbaca utuh.
        </p>
      )}

      {hasLockedMediaKeys && !canRenderProtectedMedia && (
        <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs">
          <div className="flex items-start gap-2 font-medium text-[var(--status-warning)]">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              Lampiran gambar soal belum dapat ditampilkan saat ini. Silakan baca teks soal atau hubungi Pengawas Ruang bila diperlukan.
            </span>
          </div>
        </div>
      )}

      {question.hasDiagramMedia && !hasLockedMediaKeys && (
        <figure className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 sm:p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--fg-secondary)]">Ilustrasi Grafik Fungsi</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setLightboxOpen(true)}
              className="min-h-[44px] px-3 py-1.5 text-xs"
            >
              <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Perbesar Diagram</span>
            </Button>
          </div>
          <div className="overflow-x-auto">
            <PrototypeLimitDiagramFallback />
          </div>
          {question.diagramCaption && (
            <figcaption className="mt-1.5 text-[11px] leading-snug text-[var(--fg-secondary)]">
              {question.diagramCaption}
            </figcaption>
          )}
        </figure>
      )}

      <NativeDialog
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        title="Tampilan Perbesar Diagram Soal"
        description="Tutup jendela ini dengan tombol Tutup atau tekan Esc untuk kembali ke soal."
        closedBy="any"
      >
        <div className="space-y-3">
          <PrototypeLimitDiagramFallback enlarged />
          <div className="flex justify-end">
            <Button onClick={() => setLightboxOpen(false)}>Tutup Diagram</Button>
          </div>
        </div>
      </NativeDialog>
    </div>
  );
};
