import { useState } from 'react';
import { api, formatDateTime, useApi } from '../lib';
import { Empty, ErrorBox, Loading, Markdown, useAction } from '../ui';

interface ClientNote {
  id: number;
  body: string;
  pinned: boolean;
  authorName: string;
  createdAt: string;
  updatedAt: string;
}

/** Las notas largas se muestran recortadas hasta que se abren. */
const LONG = 420;

/** Recorta en un salto de línea, sin partir una tabla (se muestra completa o no se muestra). */
function preview(body: string): string | null {
  if (body.length <= LONG) return null;
  const lines = body.split('\n');
  const isRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    if (isRow(lines[i])) {
      let j = i;
      while (j < lines.length && isRow(lines[j])) j++;
      const block = lines.slice(i, j).join('\n');
      // Una tabla que no cabe: si ya hay algo antes, se corta ahí; si es lo primero, se muestra entera.
      if (out && out.length + block.length > LONG * 2) break;
      out += (out ? '\n' : '') + block;
      i = j - 1;
    } else {
      if (out && out.length + lines[i].length > LONG) break;
      out += (out ? '\n' : '') + (out ? lines[i] : lines[i].slice(0, LONG));
    }
    if (out.length >= LONG) break;
  }
  return out.length < body.trim().length ? out.trimEnd() : null;
}

/**
 * Notas internas del cliente (ficha del cliente, solo el administrador): lo importante que hay que tener presente con
 * este cliente. Se pueden fijar arriba, editar y borrar. El cliente no las ve; la IA del cliente sí las lee.
 */
export function ClientNotes({ clientId }: { clientId: number }) {
  const notes = useApi<ClientNote[]>(`clients/${clientId}/notes`);
  const { busy, run } = useAction();
  const [draft, setDraft] = useState('');
  const [pin, setPin] = useState(false);
  const [editing, setEditing] = useState<{ id: number; body: string } | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [showAll, setShowAll] = useState(false);

  const add = () =>
    run(async () => {
      await api('POST', `clients/${clientId}/notes`, { body: draft, pinned: pin });
      setDraft('');
      setPin(false);
      await notes.reload();
    });
  const save = (id: number, patch: { body?: string; pinned?: boolean }) =>
    run(async () => {
      await api('PATCH', `client-notes/${id}`, patch);
      if (patch.body !== undefined) setEditing(null);
      await notes.reload();
    });
  const remove = (n: ClientNote) => {
    if (!confirm('¿Borrar esta nota? No se puede deshacer.')) return;
    run(async () => {
      await api('DELETE', `client-notes/${n.id}`);
      await notes.reload();
    });
  };

  const list = notes.data ?? [];
  const pinned = list.filter((n) => n.pinned).length;
  // Las fijadas siempre; de las demás, las 5 más recientes hasta que se pidan todas.
  const shown = showAll ? list : list.slice(0, Math.max(pinned + 5, 5));

  return (
    <section className="section client-notes">
      <div className="section__head">
        <h2>Notas del cliente</h2>
        <span className="mono">{list.length}</span>
      </div>
      <p className="hint">Información importante para tener presente: quién decide, cómo prefiere que lo contacten, acuerdos comerciales, cuidados… Son internas: el cliente no las ve. La IA de arriba sí las tiene en cuenta.</p>
      <form
        className="client-notes__new card"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) add();
        }}
      >
        <textarea
          rows={3}
          value={draft}
          maxLength={10000}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && draft.trim()) add();
          }}
          placeholder="Ej.: Las aprobaciones de diseño las da Mariana; prefiere WhatsApp antes que correo."
          aria-label="Nueva nota"
        />
        <div className="client-notes__actions">
          <label className="check">
            <input type="checkbox" checked={pin} onChange={(e) => setPin(e.target.checked)} /> Fijar arriba
          </label>
          <button className="btn btn--primary btn--sm" disabled={busy || !draft.trim()}>
            Agregar nota
          </button>
        </div>
      </form>
      {notes.loading && !notes.data ? (
        <Loading />
      ) : notes.error ? (
        <ErrorBox message={notes.error} onRetry={notes.reload} />
      ) : !list.length ? (
        <Empty>Todavía no hay notas sobre este cliente.</Empty>
      ) : (
        <div className="client-notes__list">
          {shown.map((n) => {
            const isEditing = editing?.id === n.id;
            const cut = preview(n.body);
            const long = !!cut && !open.has(n.id);
            return (
              <article key={n.id} className={`client-note card${n.pinned ? ' is-pinned' : ''}`}>
                <header className="client-note__head">
                  <span className="mono">
                    {n.pinned && <strong className="client-note__pin">📌 Fijada · </strong>}
                    {n.authorName} · {formatDateTime(n.createdAt)}
                    {n.updatedAt !== n.createdAt && ` · editada ${formatDateTime(n.updatedAt)}`}
                  </span>
                  {!isEditing && (
                    <span className="client-note__tools">
                      <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => save(n.id, { pinned: !n.pinned })}>
                        {n.pinned ? 'Soltar' : 'Fijar'}
                      </button>
                      <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setEditing({ id: n.id, body: n.body })}>
                        Editar
                      </button>
                      <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => remove(n)}>
                        Borrar
                      </button>
                    </span>
                  )}
                </header>
                {isEditing ? (
                  <div className="client-note__edit">
                    <textarea rows={4} value={editing.body} maxLength={10000} onChange={(e) => setEditing({ id: n.id, body: e.target.value })} aria-label="Editar nota" autoFocus />
                    <div className="client-notes__actions">
                      <button className="btn btn--outline btn--sm" onClick={() => setEditing(null)}>
                        Cancelar
                      </button>
                      <button className="btn btn--primary btn--sm" disabled={busy || !editing.body.trim()} onClick={() => save(n.id, { body: editing.body })}>
                        Guardar
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="client-note__body">
                    <Markdown text={long ? `${cut}\n\n…` : n.body} />
                    {!!cut && (
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() =>
                          setOpen((s) => {
                            const next = new Set(s);
                            if (next.has(n.id)) next.delete(n.id);
                            else next.add(n.id);
                            return next;
                          })
                        }
                      >
                        {long ? 'Ver completa' : 'Ver menos'}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
          {shown.length < list.length && (
            <button className="btn btn--outline btn--sm" onClick={() => setShowAll(true)}>
              Ver las {list.length - shown.length} notas anteriores
            </button>
          )}
        </div>
      )}
    </section>
  );
}
