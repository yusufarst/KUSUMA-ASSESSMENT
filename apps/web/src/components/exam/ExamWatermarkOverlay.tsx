import { useId } from 'react';

export interface ExamWatermarkOverlayProps {
  /** Strictly pseudonymous code generated server-side (e.g., MK-A1B2C3D4). Never pass raw NIK/NISN. */
  watermarkCode: string | null | undefined;
  /** Render only for protected OFFICIAL exam attempts. */
  enabled: boolean;
  /** Optional supplementary session tag (kept brief and pseudonymous). */
  sessionTag?: string | null;
}

const TILE_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

/**
 * Subtle repeating pseudonymous watermark overlay for OFFICIAL exams (#135, #137, #158).
 * Preserves Nordic Navy - Pure White contrast, WCAG readability, and reduced-motion stability.
 */
export function ExamWatermarkOverlay({
  watermarkCode,
  enabled,
  sessionTag,
}: ExamWatermarkOverlayProps) {
  const cleanCode = (watermarkCode ?? '').trim();
  const baseId = useId();
  if (!enabled || !cleanCode) {
    return null;
  }

  const label = sessionTag ? `${cleanCode} · ${sessionTag}` : cleanCode;

  return (
    <div
      data-testid="exam-watermark-overlay"
      aria-hidden="true"
      className="exam-watermark-layer pointer-events-none select-none fixed inset-0 z-10 overflow-hidden"
    >
      <div className="grid h-full w-full grid-cols-2 gap-12 p-8 sm:grid-cols-3 md:grid-cols-4">
        {TILE_INDICES.map((idx) => (
          <div
            key={`${baseId}-${idx}`}
            className="flex items-center justify-center"
          >
            <span
              className="font-mono text-xs font-semibold tracking-widest uppercase -rotate-12 whitespace-nowrap"
              style={{ color: 'rgba(52, 77, 103, 0.045)' }}
            >
              {label}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
