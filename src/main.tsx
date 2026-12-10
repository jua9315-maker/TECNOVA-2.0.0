import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

const MobileCompanionScanner = lazy(() =>
  import('./components/MobileCompanionScanner').then((module) => ({
    default: module.MobileCompanionScanner,
  }))
);

const isElectronRuntime =
  typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);

const searchParams =
  typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search)
    : new URLSearchParams();
const isMobileCompanionMode = searchParams.get('mobile-scanner') === '1';
const isMobilePreview =
  isMobileCompanionMode && searchParams.get('preview') === '1';
const isMobilePhoneBrowser =
  typeof navigator !== 'undefined' &&
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');

if (
  typeof document !== 'undefined' &&
  (isMobileCompanionMode || (!isElectronRuntime && isMobilePhoneBrowser)) &&
  !isMobilePreview
) {
  let manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!manifestLink) {
    manifestLink = document.createElement('link');
    manifestLink.rel = 'manifest';
    document.head.appendChild(manifestLink);
  }
  manifestLink.href = '/manifest-scanner.webmanifest';

  if (isMobileCompanionMode) {
    document.title = 'TECNOVA Escáner POS';
    const appleTitleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]'
    );
    if (appleTitleMeta) {
      appleTitleMeta.content = 'Escáner POS';
    }
  }
}

if (!isElectronRuntime && !isMobilePreview) {
  registerSW({ immediate: true });
}

createRoot(document.getElementById('root')!).render(
  isMobileCompanionMode ? (
    <Suspense fallback={<div className="min-h-screen bg-slate-950" />}>
      <MobileCompanionScanner preview={isMobilePreview} />
    </Suspense>
  ) : (
    <App />
  )
);
