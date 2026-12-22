import { useState } from 'react';
import { api, type Meeting } from './lib';
import { useAction, useToast } from './ui';

/**
 * Grabación y transcripción de una reunión aprobada: el cliente las ve en su portal (salvo que el administrador las
 * oculte en esa reunión). El video se reproduce desde Partners, sin cuenta de Google; la transcripción se pide al abrirla.
 */
export function MeetingMedia({ meeting: m, owner = false, onChange }: { meeting: Meeting; owner?: boolean; onChange?: (m: Meeting) => void }) {
  const [video, setVideo] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const { busy, run } = useAction();
  const toast = useToast();
  if (!m.hasRecording && !m.hasTranscript && !owner) return null;

  const toggleTranscript = () =>
    run(async () => {
      if (!open && text === null) setText((await api<{ text: string }>('GET', `meetings/${m.id}/transcript`)).text ?? '');
      setOpen(!open);
    });
  const lines = (text ?? '').split('\n').filter((l) => l.trim() && (!query.trim() || l.toLowerCase().includes(query.trim().toLowerCase())));

  return (
    <div className="mmedia">
      <div className="mmedia__bar">
        {m.hasRecording && (
          <button type="button" className="btn btn--outline btn--sm" onClick={() => setVideo(!video)}>
            {video ? 'Ocultar grabación' : '▶ Ver grabación'}
          </button>
        )}
        {m.hasTranscript && (
          <button type="button" className="btn btn--outline btn--sm" disabled={busy} onClick={toggleTranscript}>
            {open ? 'Ocultar transcripción' : busy ? 'Cargando…' : 'Ver transcripción'}
          </button>
        )}
        {owner && onChange && (
          <>
            {!m.hasRecording && (
              <button
                type="button"
                className="linklike"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const next = await api<Meeting>('POST', `meetings/${m.id}/find-recording`);
                    onChange(next);
                    toast(next.hasRecording ? 'Grabación encontrada.' : 'Meet no tiene grabación de esta reunión (o aún la está procesando).');
                  })
                }
              >
                Buscar grabación
              </button>
            )}
            {(m.hasRecording || m.hasTranscript) && (
              <label className="mmedia__share">
                <input
                  type="checkbox"
                  checked={!m.clientHidden}
                  disabled={busy}
                  onChange={(e) =>
                    run(async () => {
                      onChange(await api<Meeting>('POST', `meetings/${m.id}/client-media`, { hidden: !e.target.checked }));
                      toast(e.target.checked ? 'El cliente ve la grabación y la transcripción.' : 'Ocultas al cliente.');
                    })
                  }
                />
                El cliente las ve{m.status !== 'aprobada' ? ' (al aprobar el resumen)' : ''}
              </label>
            )}
          </>
        )}
      </div>
      {video && (
        <video className="mmedia__video" src={`/api/meetings/${m.id}/recording`} controls preload="metadata" playsInline>
          Tu navegador no puede reproducir la grabación.
        </video>
      )}
      {open && text !== null && (
        <div className="mmedia__transcript card">
          <span className="input input--sm">
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar en la transcripción" aria-label="Buscar en la transcripción" />
          </span>
          <div className="mmedia__lines">
            {lines.length ? lines.map((l, i) => <p key={i}>{l}</p>) : <p className="hint">Nada coincide con «{query}».</p>}
          </div>
        </div>
      )}
    </div>
  );
}
