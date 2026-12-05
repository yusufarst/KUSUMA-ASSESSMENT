import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, CameraOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { detectQrScanSupport, getBarcodeDetectorCtor, type QrScanSupport } from '@/lib/sl6/qrScanSupport';
import { normalizeUnlockQrPayload } from '@/lib/sl6/unlockApi';

/**
 * Student-side QR scanning for the SL6 unlock authorization.
 * - Uses the browser's on-device BarcodeDetector (no image, audio or video ever leaves the device; no external
 *   service, CDN or library). Where the browser has no QR detector, only the manual 6-digit code is offered.
 * - The camera starts ONLY after the student taps the button and is stopped immediately after a read, on close, on
 *   unmount and after 60 seconds of inactivity.
 */
const SCAN_INTERVAL_MS = 250;
const CAMERA_IDLE_TIMEOUT_MS = 60_000;

interface UnlockQrScannerProps {
  disabled?: boolean;
  /** Called once with a normalized `MGU1.…` payload; the camera is already stopped. */
  onPayload: (payload: string) => void;
  /** Validates/normalizes a raw QR text; defaults to the SL6 unlock payload. */
  parsePayload?: (raw: string) => string | null;
  buttonLabel?: string;
  wrongCodeMessage?: string;
}

export function UnlockQrScanner({
  disabled,
  onPayload,
  parsePayload = normalizeUnlockQrPayload,
  buttonLabel = 'Pindai QR Code Pengawas',
  wrongCodeMessage = 'QR Code terbaca, tetapi bukan QR buka kunci KUSUMA ASSESSMENT.',
}: UnlockQrScannerProps) {
  const [support, setSupport] = useState<QrScanSupport>('CHECKING');
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const idleRef = useRef<number | null>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    let alive = true;
    void detectQrScanSupport().then((s) => alive && setSupport(s));
    return () => {
      alive = false;
    };
  }, []);

  const stopCamera = useCallback(() => {
    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    if (idleRef.current !== null) window.clearTimeout(idleRef.current);
    timerRef.current = null;
    idleRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setActive(false);
  }, []);

  useEffect(() => stopCamera, [stopCamera]);

  const startCamera = async () => {
    const ctor = getBarcodeDetectorCtor();
    if (!ctor || !navigator.mediaDevices?.getUserMedia) return;
    setMessage(null);
    doneRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      setActive(true);
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        await video.play().catch(() => undefined);
      }
      const detector = new ctor({ formats: ['qr_code'] });
      idleRef.current = window.setTimeout(() => {
        stopCamera();
        setMessage('Kamera ditutup otomatis setelah 60 detik. Ketuk "Pindai QR" lagi bila perlu.');
      }, CAMERA_IDLE_TIMEOUT_MS);
      timerRef.current = window.setInterval(() => {
        const v = videoRef.current;
        if (!v || doneRef.current || v.readyState < 2) return;
        void detector
          .detect(v)
          .then((codes) => {
            if (doneRef.current) return;
            for (const c of codes) {
              const payload = parsePayload(c.rawValue ?? '');
              if (payload) {
                doneRef.current = true;
                stopCamera();
                onPayload(payload);
                return;
              }
            }
            if (codes.length > 0) setMessage(wrongCodeMessage);
          })
          .catch(() => undefined);
      }, SCAN_INTERVAL_MS);
    } catch (err) {
      stopCamera();
      const name = err instanceof DOMException ? err.name : '';
      setMessage(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Izin kamera ditolak. Ketik kode 6 angka dari Pengawas Ruang.'
          : 'Kamera tidak dapat dibuka. Ketik kode 6 angka dari Pengawas Ruang.'
      );
    }
  };

  if (support === 'CHECKING') return null;
  if (support !== 'SUPPORTED') {
    return (
      <p className="text-xs text-[var(--fg-secondary)]" data-testid="unlock-qr-unsupported">
        Pemindai QR tidak tersedia di browser ini. Gunakan kode 6 angka dari Pengawas Ruang.
      </p>
    );
  }

  return (
    <div className="space-y-2" data-testid="unlock-qr-scanner">
      <div
        className={active ? 'relative mx-auto aspect-square w-full max-w-[280px] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black' : 'hidden'}
      >
        <video ref={videoRef} className="h-full w-full object-cover" muted playsInline aria-label="Pratinjau kamera untuk memindai QR Code" />
        <div className="pointer-events-none absolute inset-[18%] rounded-lg border-2 border-white/80" aria-hidden="true" />
      </div>
      {active ? (
        <Button type="button" variant="outline" onClick={stopCamera}>
          <CameraOff className="h-4 w-4" aria-hidden="true" />
          <span>Tutup Kamera</span>
        </Button>
      ) : (
        <Button type="button" variant="outline" onClick={() => void startCamera()} disabled={disabled}>
          <Camera className="h-4 w-4" aria-hidden="true" />
          <span>{buttonLabel}</span>
        </Button>
      )}
      {message ? (
        <p className="text-xs text-[var(--fg-secondary)]" role="status">
          {message}
        </p>
      ) : null}
    </div>
  );
}
