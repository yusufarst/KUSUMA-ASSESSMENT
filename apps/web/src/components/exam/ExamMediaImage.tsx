import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ZoomIn, X } from 'lucide-react';
import {
  ExamMediaError,
  chooseMediaVariantKey,
  fetchAuthorizedExamMediaBlob,
  rememberMediaObjectUrl,
  type ExamMediaFetchPriority,
  type ExamMediaVariant,
  type MediaScopeContext,
  type ParsedExamMediaImgDescriptor,
} from '@/lib/examMedia';
import { Button } from '@/components/ui/button';

export interface ExamMediaImageProps {
  descriptor: ParsedExamMediaImgDescriptor;
  variant?: ExamMediaVariant;
  priority?: ExamMediaFetchPriority;
  accessToken?: string;
  scope?: MediaScopeContext;
  className?: string;
  compact?: boolean;
  allowZoom?: boolean;
}

export const ExamMediaImage: React.FC<ExamMediaImageProps> = ({
  descriptor,
  variant = 'mobile',
  priority = 'HIGH',
  accessToken,
  scope,
  className,
  compact = false,
  allowZoom = true,
}) => {
  const objectKey = useMemo(
    () => chooseMediaVariantKey(descriptor, variant),
    [descriptor, variant]
  );
  const fullKey = useMemo(
    () => chooseMediaVariantKey(descriptor, 'full'),
    [descriptor]
  );

  const [srcUrl, setSrcUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorRetryable, setErrorRetryable] = useState<boolean>(true);
  const [zoomOpen, setZoomOpen] = useState<boolean>(false);
  const [zoomSrcUrl, setZoomSrcUrl] = useState<string | null>(null);
  const [zoomLoading, setZoomLoading] = useState<boolean>(false);
  const [retryCount, setRetryCount] = useState<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const zoomTriggerRef = useRef<HTMLButtonElement | null>(null);

  const loadImage = useCallback(async () => {
    if (!accessToken || !scope?.userId || !objectKey) {
      setLoading(false);
      setErrorMsg('Sesi akses media belum tersedia.');
      setErrorRetryable(false);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setErrorMsg(null);
    setErrorRetryable(true);

    try {
      const blob = await fetchAuthorizedExamMediaBlob({
        objectKey,
        accessToken,
        scope,
        priority,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const cacheKey = `${scope.userId}::${scope.attemptId || 'preview'}::${objectKey}`;
      const url = rememberMediaObjectUrl(cacheKey, blob);
      setSrcUrl(url);
      setLoading(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      const permanent =
        err instanceof ExamMediaError &&
        (err.code === 'UNAUTHORIZED' || err.code === 'MEDIA_STORAGE_DISABLED');
      const msg = err instanceof Error ? err.message : 'Gagal memuat gambar soal.';
      setErrorMsg(msg);
      setErrorRetryable(!permanent);
      setLoading(false);
    }
  }, [accessToken, objectKey, priority, scope]);

  useEffect(() => {
    void loadImage();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadImage, retryCount]);

  useEffect(() => {
    if (!errorMsg || !errorRetryable || typeof window === 'undefined') return;
    const handleOnline = () => {
      setRetryCount((n) => n + 1);
    };
    window.addEventListener('online', handleOnline, { once: true });
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [errorMsg, errorRetryable]);

  const closeZoomModal = useCallback(() => {
    setZoomOpen(false);
    queueMicrotask(() => {
      zoomTriggerRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!zoomOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeZoomModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [zoomOpen, closeZoomModal]);

  const handleOpenZoom = async () => {
    if (!allowZoom) return;
    setZoomOpen(true);
    if (!accessToken || !scope?.userId || !fullKey) {
      setZoomSrcUrl(srcUrl);
      return;
    }
    if (fullKey === objectKey && srcUrl) {
      setZoomSrcUrl(srcUrl);
      return;
    }
    setZoomLoading(true);
    try {
      const fullBlob = await fetchAuthorizedExamMediaBlob({
        objectKey: fullKey,
        accessToken,
        scope,
        priority: 'HIGH',
      });
      const cacheKey = `${scope.userId}::${scope.attemptId || 'preview'}::${fullKey}`;
      setZoomSrcUrl(rememberMediaObjectUrl(cacheKey, fullBlob));
    } catch {
      setZoomSrcUrl(srcUrl);
    } finally {
      setZoomLoading(false);
    }
  };

  const isProtectedMedia = Boolean(scope?.attemptId && scope.attemptId !== 'preview');
  const aspectRatioStyle: React.CSSProperties | undefined =
    descriptor.width && descriptor.height && descriptor.width > 0 && descriptor.height > 0
      ? { aspectRatio: `${descriptor.width} / ${descriptor.height}` }
      : undefined;

  return (
    <span className={`block max-w-full ${compact ? 'my-1.5' : 'my-3'} ${className || ''}`}>
      {loading && !srcUrl && (
        <span
          className="flex min-h-[120px] w-full max-w-[420px] items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-4 text-xs text-[var(--fg-muted)] animate-pulse"
          style={aspectRatioStyle}
          role="status"
        >
          Memuat ilustrasi soal...
        </span>
      )}

      {errorMsg && !loading && (
        <span className="flex flex-col items-start gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2.5 text-xs text-[var(--fg-primary)]">
          <span>Gambar belum termuat ({errorMsg}).</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setRetryCount((n) => n + 1);
            }}
            className="gap-1.5"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Muat ulang gambar
          </Button>
        </span>
      )}

      {srcUrl && (
        <span className="group relative inline-block max-w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <img
            src={srcUrl}
            alt={descriptor.alt || 'Ilustrasi soal ujian'}
            width={descriptor.width || undefined}
            height={descriptor.height || undefined}
            loading={priority === 'HIGH' ? 'eager' : 'lazy'}
            decoding="async"
            draggable={isProtectedMedia ? false : undefined}
            onDragStart={isProtectedMedia ? (e) => e.preventDefault() : undefined}
            onContextMenu={isProtectedMedia ? (e) => e.preventDefault() : undefined}
            onError={() => {
              setSrcUrl(null);
              setErrorMsg('Berkas gambar gagal didekode. Tekan Muat ulang gambar.');
              setErrorRetryable(true);
            }}
            onClick={(e) => {
              if (allowZoom) {
                e.preventDefault();
                e.stopPropagation();
                void handleOpenZoom();
              }
            }}
            className={`block max-w-full h-auto object-contain ${
              compact ? 'max-h-[180px]' : 'max-h-[380px]'
            } ${allowZoom ? 'cursor-zoom-in' : ''}`}
          />
          {allowZoom && (
            <button
              ref={zoomTriggerRef}
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void handleOpenZoom();
              }}
              aria-label="Perbesar gambar soal"
              className="mt-1 inline-flex min-h-[32px] items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-[var(--brand-primary)] hover:bg-[var(--brand-tint)]"
            >
              <ZoomIn className="h-3.5 w-3.5" />
              Perbesar
            </button>
          )}
        </span>
      )}

      {zoomOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={descriptor.alt || 'Pratinjau gambar diperbesar'}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            closeZoomModal();
          }}
        >
          <div
            className="relative flex max-h-[90vh] max-w-[94vw] flex-col items-end gap-2 rounded-xl bg-[var(--bg-surface)] p-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={closeZoomModal}
              aria-label="Tutup pratinjau gambar"
              className="min-h-[40px] gap-1"
            >
              <X className="h-4 w-4" />
              Tutup
            </Button>
            {zoomLoading ? (
              <div className="px-8 py-12 text-xs text-[var(--fg-muted)]">
                Memuat resolusi penuh...
              </div>
            ) : (
              <div className="flex max-h-[78vh] w-full items-center justify-center overflow-auto overscroll-contain touch-pan-x touch-pan-y">
                <img
                  src={zoomSrcUrl || srcUrl || ''}
                  alt={descriptor.alt || 'Ilustrasi soal diperbesar'}
                  draggable={isProtectedMedia ? false : undefined}
                  onDragStart={isProtectedMedia ? (e) => e.preventDefault() : undefined}
                  onContextMenu={isProtectedMedia ? (e) => e.preventDefault() : undefined}
                  className="max-h-[76vh] max-w-full rounded object-contain"
                />
              </div>
            )}
          </div>
        </div>
      )}
    </span>
  );
};
