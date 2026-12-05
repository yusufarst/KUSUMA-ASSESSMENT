import { useMemo } from 'react';
import { QR_CREST_EDGE_RATIO, encodeQr, qrSvgPath, type QrEcLevel } from '@/lib/qr/qrEncoder';

interface QrCodeSvgProps {
  /** Text to encode. Never put personal data in it (the unlock payload carries none). */
  value: string;
  /** Rendered edge length in CSS pixels. */
  size?: number;
  ecLevel?: QrEcLevel;
  /** Accessible description; must not repeat the secret payload. */
  label: string;
  /** Optional crest drawn in a white tile at the centre (kept within the level-H recovery budget, original colours). */
  crestSrc?: string;
  className?: string;
}

const QUIET_ZONE = 4;

/**
 * Locally rendered QR Code (bundled encoder, no network, no canvas). Black modules on white with the mandatory
 * 4-module quiet zone so phone cameras lock on quickly; the optional crest covers ~3% of the symbol area.
 */
export function QrCodeSvg({ value, size = 232, ecLevel = 'H', label, crestSrc, className }: QrCodeSvgProps) {
  const qr = useMemo(() => encodeQr(value, ecLevel), [value, ecLevel]);
  const path = useMemo(() => qrSvgPath(qr, QUIET_ZONE), [qr]);
  const dim = qr.size + QUIET_ZONE * 2;
  // Crest tile only with level H; its size is bounded by a per-block error-correction test.
  const tile = ecLevel === 'H' && crestSrc ? Math.round(qr.size * QR_CREST_EDGE_RATIO) : 0;
  const tileOrigin = QUIET_ZONE + (qr.size - tile) / 2;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${dim} ${dim}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={className}
      data-qr-version={qr.version}
      data-qr-ec={qr.ecLevel}
    >
      <rect width={dim} height={dim} fill="#FFFFFF" />
      <path d={path} fill="#000000" />
      {tile > 0 ? (
        <g>
          <rect x={tileOrigin - 0.5} y={tileOrigin - 0.5} width={tile + 1} height={tile + 1} rx={1} fill="#FFFFFF" />
          <image href={crestSrc} x={tileOrigin} y={tileOrigin} width={tile} height={tile} preserveAspectRatio="xMidYMid meet" />
        </g>
      ) : null}
    </svg>
  );
}
