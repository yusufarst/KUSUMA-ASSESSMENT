import { useCallback, useEffect, useState } from 'react';
import { isStandaloneDisplayMode } from '@/lib/fullscreen';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const DISMISS_STORAGE_KEY = 'mas-v4-pwa-install-dismissed-v1';

function detectIosSafari(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIos && !/CriOS|FxiOS|EdgiOS/i.test(ua);
}

export type PwaInstallStatus =
  | 'INSTALLED'
  | 'NATIVE_PROMPT_READY'
  | 'IOS_MANUAL_GUIDE'
  | 'UNSUPPORTED_OR_BROWSER_MENU';

export interface PwaInstallState {
  status: PwaInstallStatus;
  isStandalone: boolean;
  isIosSafari: boolean;
  canPromptNative: boolean;
  dismissed: boolean;
  installing: boolean;
  outcomeMessage: string | null;
  triggerInstall: () => Promise<void>;
  dismissBanner: () => void;
}

export function usePwaInstall(): PwaInstallState {
  const [isStandalone, setIsStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);
  const [outcomeMessage, setOutcomeMessage] = useState<string | null>(null);
  const [isIosSafari] = useState<boolean>(() => detectIosSafari());
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage?.getItem(DISMISS_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setDeferredPrompt(ev as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setIsStandalone(true);
      setDeferredPrompt(null);
      setOutcomeMessage('KUSUMA ASSESSMENT berhasil dipasang sebagai aplikasi.');
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const dismissBanner = useCallback(() => {
    setDismissed(true);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(DISMISS_STORAGE_KEY, '1');
      } catch {
        // ignore storage quota errors
      }
    }
  }, []);

  const triggerInstall = useCallback(async () => {
    if (isStandalone) {
      setOutcomeMessage('Aplikasi KUSUMA ASSESSMENT sudah terpasang di perangkat ini.');
      return;
    }
    if (!deferredPrompt) {
      if (isIosSafari) {
        setOutcomeMessage('Di Safari iOS, ketuk ikon Bagikan lalu pilih "Tambah ke Layar Utama".');
      } else {
        setOutcomeMessage(
          'Browser belum menampilkan prompt otomatis. Gunakan menu browser ("Pasang aplikasi" / "Add to Home screen").'
        );
      }
      return;
    }
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setOutcomeMessage('Aplikasi KUSUMA ASSESSMENT berhasil dipasang ke perangkat.');
        setDeferredPrompt(null);
      } else {
        setOutcomeMessage('Pemasangan dibatalkan. Anda dapat memasang kapan saja melalui tombol ini.');
      }
    } catch {
      setOutcomeMessage('Prompt pemasangan tidak tersedia saat ini. Gunakan menu browser untuk memasang.');
    } finally {
      setInstalling(false);
    }
  }, [deferredPrompt, isIosSafari, isStandalone]);

  const status: PwaInstallStatus = isStandalone
    ? 'INSTALLED'
    : deferredPrompt
      ? 'NATIVE_PROMPT_READY'
      : isIosSafari
        ? 'IOS_MANUAL_GUIDE'
        : 'UNSUPPORTED_OR_BROWSER_MENU';

  return {
    status,
    isStandalone,
    isIosSafari,
    canPromptNative: Boolean(deferredPrompt),
    dismissed,
    installing,
    outcomeMessage,
    triggerInstall,
    dismissBanner,
  };
}

