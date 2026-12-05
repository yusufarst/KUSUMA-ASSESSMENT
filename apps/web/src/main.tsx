import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import App from '@/App';
import '@/styles/globals.css';
import { installCsrfTransport } from '@/lib/csrfTransport';

// F44: mutating same-origin backend requests always carry the custom CSRF header (see lib/csrfTransport.ts).
installCsrfTransport();

if (import.meta.env.PROD && typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
