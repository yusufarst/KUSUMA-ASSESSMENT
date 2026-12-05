/** On-device QR detection support (browser BarcodeDetector + camera API). Nothing here touches the network. */
export interface DetectedBarcodeLike {
  rawValue?: string;
}
export interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcodeLike[]>;
}
export interface BarcodeDetectorCtor {
  new (opts?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

export type QrScanSupport = 'SUPPORTED' | 'NO_DETECTOR' | 'NO_CAMERA_API' | 'CHECKING';

export function getBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

export async function detectQrScanSupport(): Promise<QrScanSupport> {
  const ctor = getBarcodeDetectorCtor();
  if (!ctor) return 'NO_DETECTOR';
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return 'NO_CAMERA_API';
  try {
    const formats = (await ctor.getSupportedFormats?.()) ?? ['qr_code'];
    return formats.includes('qr_code') ? 'SUPPORTED' : 'NO_DETECTOR';
  } catch {
    return 'NO_DETECTOR';
  }
}
