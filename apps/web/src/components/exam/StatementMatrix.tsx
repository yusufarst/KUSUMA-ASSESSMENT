import React, { useId } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { MediaScopeContext } from '@/lib/examMedia';
import type { ExamFontSize } from '@/types/domain';
import { RichExamFragment } from './RichExamFragment';

export interface StatementMatrixProps {
  questionId: string;
  statements: string[];
  values: Array<'B' | 'S' | '-'>;
  onChangeRow: (rowIdx: number, nextValue: 'B' | 'S' | '-') => void;
  clearLabel: string;
  fontSize?: ExamFontSize;
  accessToken?: string;
  scope?: MediaScopeContext;
}

const STMT_TEXT_SIZE: Record<ExamFontSize, string> = {
  standard: 'text-base leading-relaxed',
  medium: 'text-[17px] sm:text-[18px] leading-relaxed',
  large: 'text-lg sm:text-xl leading-relaxed',
};

export const StatementMatrix: React.FC<StatementMatrixProps> = ({
  questionId,
  statements,
  values,
  onChangeRow,
  clearLabel,
  fontSize = 'standard',
  accessToken,
  scope,
}) => {
  const captionId = useId();

  return (
    <div role="group" aria-labelledby={captionId} className="space-y-2">
      <p id={captionId} className="sr-only">
        Daftar pernyataan Benar atau Salah untuk soal ini
      </p>
      {statements.map((stmt, idx) => {
        const val = values[idx] ?? '-';
        const rowName = `${questionId}-bs-row-${idx}`;
        const bId = `${rowName}-b`;
        const sId = `${rowName}-s`;

        return (
          <div
            key={rowName}
            data-testid={`bs-statement-card-${idx}`}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 sm:flex sm:items-center sm:justify-between sm:gap-3 sm:p-3"
          >
            <div className={cn('mb-2 text-[var(--fg-primary)] sm:mb-0 sm:min-w-0 sm:flex-1', STMT_TEXT_SIZE[fontSize])}>
              <span className="mr-1 font-semibold text-[var(--fg-secondary)]">{idx + 1}.</span>
              {/data-mas-(?:media-key|import-media-id)=["']|<math\b|<sub\b|<sup\b|<em\b|<i\b|<strong\b|<b\b|<u\b|<s\b|<code\b|<table\b|<br\b|<p\b|<span\b[^>]+(?:dir|lang|class|style)=/i.test(stmt) ? (
                <RichExamFragment
                  htmlOrText={stmt}
                  accessToken={accessToken}
                  scope={scope}
                  variant="mobile"
                  priority="HIGH"
                  compact
                  allowZoom
                  className="inline-block max-w-full align-top"
                />
              ) : (
                <span dir="auto" className="mixed-script-isolated">
                  {stmt}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 sm:shrink-0">
              <div className="grid flex-1 grid-cols-2 gap-1.5 sm:flex-initial">
                <label
                  htmlFor={bId}
                  className={cn(
                    'inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition-colors focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-2 focus-within:outline-[var(--ring-focus)] sm:min-w-[88px] sm:px-3 sm:text-sm',
                    val === 'B'
                      ? 'border-2 border-[var(--status-success)] bg-[var(--status-success-bg)] text-[var(--status-success)]'
                      : 'border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-primary)] hover:bg-[var(--bg-canvas)]'
                  )}
                >
                  <input
                    id={bId}
                    type="radio"
                    name={rowName}
                    checked={val === 'B'}
                    onChange={() => onChangeRow(idx, 'B')}
                    className="h-4 w-4 shrink-0 accent-[var(--brand-primary)]"
                  />
                  <span>Benar</span>
                </label>

                <label
                  htmlFor={sId}
                  className={cn(
                    'inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition-colors focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-2 focus-within:outline-[var(--ring-focus)] sm:min-w-[88px] sm:px-3 sm:text-sm',
                    val === 'S'
                      ? 'border-2 border-[var(--status-danger)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]'
                      : 'border-[var(--border-control)] bg-[var(--bg-surface)] text-[var(--fg-primary)] hover:bg-[var(--bg-canvas)]'
                  )}
                >
                  <input
                    id={sId}
                    type="radio"
                    name={rowName}
                    checked={val === 'S'}
                    onChange={() => onChangeRow(idx, 'S')}
                    className="h-4 w-4 shrink-0 accent-[var(--brand-primary)]"
                  />
                  <span>Salah</span>
                </label>
              </div>

              <Button
                variant="ghost"
                size="sm"
                disabled={val === '-'}
                onClick={() => onChangeRow(idx, '-')}
                aria-label={`${clearLabel} pernyataan ${idx + 1}`}
                title={`${clearLabel} pernyataan ${idx + 1}`}
                className="min-h-[44px] min-w-[44px] shrink-0 px-2 text-xs text-[var(--fg-secondary)]"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:ml-1">Reset</span>
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
};