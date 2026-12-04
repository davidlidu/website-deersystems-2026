import { useEffect, useState } from 'react';

/**
 * «Instalar como app»: Partners en una ventana propia (computador) o en la pantalla de inicio (celular).
 * Chrome, Edge y Android avisan con `beforeinstallprompt` que la app se puede instalar; se guarda el evento para
 * abrir su diálogo desde un botón. Safari no lo tiene: ahí se explica cómo agregarla a mano.
 */

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

/** Se llama al arrancar la app: el evento llega una sola vez, muchas veces antes de que se pinte el botón. */
export function listenForInstall(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // sin la barrita automática: lo ofrece el botón
    deferred = e as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    notify();
  });
}

const standalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMacSafari = () => /Macintosh/.test(navigator.userAgent) && /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox/.test(navigator.userAgent) && !isIos();

/** Estado compartido: si se puede ofrecer el diálogo del navegador y si ya se usa como app. */
function useInstall() {
  const [, force] = useState(0);
  const [installed, setInstalled] = useState(standalone);
  useEffect(() => {
    const fn = () => {
      force((n) => n + 1);
      setInstalled(standalone());
    };
    listeners.add(fn);
    const mq = window.matchMedia('(display-mode: standalone)');
    mq.addEventListener('change', fn);
    return () => {
      listeners.delete(fn);
      mq.removeEventListener('change', fn);
    };
  }, []);

  const install = async () => {
    const ev = deferred;
    if (!ev) return;
    await ev.prompt();
    const { outcome } = await ev.userChoice;
    deferred = null; // el evento sirve una sola vez
    if (outcome === 'accepted') setInstalled(true);
    force((n) => n + 1);
  };
  return { installed, canPrompt: !!deferred, install };
}

/** Botón de la barra superior: solo aparece cuando el navegador permite instalar con un clic. */
export function InstallButton() {
  const { installed, canPrompt, install } = useInstall();
  if (installed || !canPrompt) return null;
  return (
    <button className="help-btn" onClick={install} title="Instalar Partners como app" aria-label="Instalar Partners como app">
      <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4" width="18" height="13" rx="2" />
        <path d="M8 21h8M12 8v5M9.5 10.5 12 13l2.5-2.5" />
      </svg>
    </button>
  );
}

/** Tarjeta en «Mi cuenta» y en Configuración: botón, o los pasos en Safari. */
export function InstallApp() {
  const { installed, canPrompt, install } = useInstall();
  if (installed) return null; // ya se está usando como app

  const hint = canPrompt
    ? 'Ábrela en una ventana propia, con su ícono en el escritorio o en la pantalla de inicio, sin pestañas del navegador.'
    : isIos()
      ? 'En Safari: botón Compartir → «Agregar a inicio». Luego ábrela desde el ícono.'
      : isMacSafari()
        ? 'En Safari: menú Archivo → «Agregar al Dock».'
        : 'En Chrome o Edge: el ícono de instalar al final de la barra de direcciones, o menú ⋮ → «Instalar Partners».';

  return (
    <div className="push-card">
      <div>
        <strong>Instalar como app</strong>
        <p className="hint">{hint}</p>
      </div>
      {canPrompt && (
        <button className="btn btn--primary btn--sm" onClick={install}>
          Instalar como app
        </button>
      )}
    </div>
  );
}
