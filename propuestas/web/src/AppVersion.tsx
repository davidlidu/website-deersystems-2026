import { useEffect, useState } from 'react';

/**
 * Pie de página con la versión de Partners. Cada cierto tiempo (y al volver a la pestaña) pregunta al servidor qué
 * versión está desplegada; si es otra, avisa con «Hay una versión nueva · Actualizar» abajo y en el pie.
 */

const CHECK_EVERY = 5 * 60_000;

const builtLabel = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('es-CO', { timeZone: 'America/Bogota', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};

export function useNewVersion(): string | null {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    let last = 0;
    const check = async () => {
      if (Date.now() - last < 30_000) return;
      last = Date.now();
      try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!res.ok) return;
        const { version } = (await res.json()) as { version: string | null };
        if (version && version !== __APP_VERSION__) setLatest(version);
      } catch {
        // Sin conexión: se vuelve a intentar en la próxima revisión.
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), CHECK_EVERY);
    const onVisible = () => document.visibilityState === 'visible' && void check();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);
  return latest;
}

export function AppFooter() {
  const latest = useNewVersion();
  const [hidden, setHidden] = useState(false);
  const reload = () => window.location.reload();
  return (
    <>
      <footer className="app-footer">
        <div className="app-footer__in">
          <span>DeerSystems Partners</span>
          <span className="mono" title={`Compilada el ${builtLabel(__APP_BUILT_AT__)}`}>
            Versión {__APP_VERSION__}
          </span>
          {latest ? (
            <button type="button" className="app-footer__update" onClick={reload}>
              ● Hay una versión nueva ({latest}) · Actualizar
            </button>
          ) : (
            <span className="app-footer__ok">Al día</span>
          )}
        </div>
      </footer>
      {latest && !hidden && (
        <div className="update-toast" role="status">
          <span>
            <strong>Hay una versión nueva de Partners.</strong> Actualiza para ver los últimos cambios.
          </span>
          <button type="button" className="btn btn--sm" onClick={reload}>
            Actualizar
          </button>
          <button type="button" className="update-toast__close" aria-label="Más tarde" title="Más tarde" onClick={() => setHidden(true)}>
            ×
          </button>
        </div>
      )}
    </>
  );
}
