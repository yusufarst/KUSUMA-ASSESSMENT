import React from 'react';

export interface PrototypeLimitDiagramFallbackProps {
  enlarged?: boolean;
}

export const PrototypeLimitDiagramFallback: React.FC<PrototypeLimitDiagramFallbackProps> = ({
  enlarged = false,
}) => (
  <svg
    role="img"
    aria-label={
      enlarged
        ? 'Grafik diperbesar fungsi limit f(x) menuju 6 saat x mendekati 3'
        : 'Grafik garis fungsi limit f(x) menuju 6 saat x mendekati 3'
    }
    viewBox="0 0 320 140"
    className={
      enlarged
        ? 'h-auto w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]'
        : 'mx-auto block h-auto w-full max-w-[320px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]'
    }
  >
    <line x1="30" y1="120" x2="300" y2="120" stroke="currentColor" strokeWidth="1.5" />
    <line x1="40" y1="130" x2="40" y2="15" stroke="currentColor" strokeWidth="1.5" />
    <line x1="40" y1="110" x2="260" y2="30" stroke="var(--brand-primary)" strokeWidth="2.5" />
    <circle cx="150" cy="70" r="6" fill="var(--bg-surface)" stroke="var(--status-danger)" strokeWidth="2.5" />
    <text x="158" y="84" fontSize="11" fill="currentColor">
      (3, 6)
    </text>
    {!enlarged && (
      <>
        <text x="275" y="135" fontSize="11" fill="currentColor">
          x
        </text>
        <text x="24" y="22" fontSize="11" fill="currentColor">
          y
        </text>
      </>
    )}
  </svg>
);
