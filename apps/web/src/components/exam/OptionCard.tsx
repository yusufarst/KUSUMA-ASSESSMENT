import React, { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { containsTexDelimiters, renderPlainTextWithLazyTex } from '@/lib/texRenderer';
import { cn } from '@/lib/utils';
import type { MediaScopeContext } from '@/lib/examMedia';
import type { ExamFontSize, ExamScript } from '@/types/domain';
import { RichExamFragment } from './RichExamFragment';

export interface OptionCardProps {
  inputId: string;
  groupName: string;
  type: 'PG' | 'PGK';
  letter: 'A' | 'B' | 'C' | 'D' | 'E';
  canonicalOptionId?: string;
  labelText: string;
  checked: boolean;
  onToggle: () => void;
  fontSize: ExamFontSize;
  script: ExamScript;
  lang: string;
  accessToken?: string;
  scope?: MediaScopeContext;
}

const OPTION_TEXT_SIZE: Record<ExamFontSize, string> = {
  standard: 'text-base leading-relaxed',
  medium: 'text-[17px] sm:text-[18px] leading-relaxed',
  large: 'text-lg sm:text-xl leading-relaxed',
};

export const OptionCard: React.FC<OptionCardProps> = ({
  inputId,
  groupName,
  type,
  letter,
  canonicalOptionId,
  labelText,
  checked,
  onToggle,
  fontSize,
  script,
  lang,
  accessToken,
  scope,
}) => {
  const hasProtectedMediaOrMathMl =
    /data-mas-(?:media-key|import-media-id)=["']|<math\b|<sub\b|<sup\b|<em\b|<i\b|<strong\b|<b\b|<u\b|<s\b|<code\b|<table\b|<br\b|<p\b|<span\b[^>]+(?:dir|lang|class|style)=/i.test(
      labelText
    );
  const hasTex = useMemo(() => containsTexDelimiters(labelText), [labelText]);
  const [renderedTexHtml, setRenderedTexHtml] = useState<string | null>(null);

  useEffect(() => {
    if (!hasTex) {
      setRenderedTexHtml(null);
      return;
    }
    let active = true;
    void renderPlainTextWithLazyTex(labelText)
      .then((html) => {
        if (active) setRenderedTexHtml(html);
      })
      .catch(() => {
        if (active) setRenderedTexHtml(null);
      });
    return () => {
      active = false;
    };
  }, [hasTex, labelText]);

  return (
    <label
      htmlFor={inputId}
      data-canonical-option={canonicalOptionId ?? letter}
      className={cn(
        'flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-colors focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-2 focus-within:outline-[var(--ring-focus)] sm:min-h-[46px] sm:gap-3 sm:rounded-xl sm:px-3.5 sm:py-2.5',
        checked
          ? 'border-[var(--brand-tint-border)] bg-[var(--brand-tint)] ring-1 ring-[var(--brand-tint-border)]'
          : 'border-[var(--border-control)] bg-[var(--bg-surface)] hover:bg-[var(--bg-canvas)]'
      )}
    >
      <input
        id={inputId}
        name={groupName}
        type={type === 'PG' ? 'radio' : 'checkbox'}
        checked={checked}
        onChange={onToggle}
        aria-label={hasTex ? `Pilihan ${letter}: ${labelText}` : undefined}
        className="visually-hidden"
      />
      <span
        aria-hidden="true"
        className={cn(
          'flex h-6 w-6 shrink-0 items-center justify-center rounded border text-xs font-bold sm:h-7 sm:w-7 sm:rounded-md',
          checked
            ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)] text-[var(--brand-primary-fg)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--fg-secondary)]'
        )}
      >
        {checked && type === 'PGK' ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : letter}
      </span>
      {hasProtectedMediaOrMathMl ? (
        <span
          lang={lang}
          dir="auto"
          data-script={script}
          className={cn(
            'mixed-script-isolated min-w-0 flex-1 text-[var(--fg-primary)]',
            OPTION_TEXT_SIZE[fontSize]
          )}
        >
          <RichExamFragment
            htmlOrText={hasTex && renderedTexHtml ? renderedTexHtml : labelText}
            accessToken={accessToken}
            scope={scope}
            variant="mobile"
            priority="HIGH"
            compact
            allowZoom
          />
        </span>
      ) : hasTex && renderedTexHtml ? (
        <span
          lang={lang}
          dir="auto"
          data-script={script}
          className={cn(
            'mixed-script-isolated min-w-0 flex-1 text-[var(--fg-primary)]',
            OPTION_TEXT_SIZE[fontSize]
          )}
          dangerouslySetInnerHTML={{ __html: renderedTexHtml }}
        />
      ) : (
        <span
          lang={lang}
          dir="auto"
          data-script={script}
          className={cn(
            'mixed-script-isolated min-w-0 flex-1 text-[var(--fg-primary)]',
            OPTION_TEXT_SIZE[fontSize]
          )}
        >
          {labelText}
        </span>
      )}
    </label>
  );
};
