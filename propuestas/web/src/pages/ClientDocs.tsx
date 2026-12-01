import { useEffect, useRef, useState } from 'react';
import { api, formatDateTime, formatSize, upload, useApi, type ProjectSummary } from '../lib';
import { Empty, ErrorBox, Loading, useAction, useToast } from '../ui';
import { pickFromDrive } from '../picker';

/**
 * Documentación del cliente: contratos, RUT, documentos legales, presentaciones… Todo lo que es del cliente, en su
 * carpeta de Drive. Cada documento lleva una categoría y, si es de un proyecto, ese proyecto. Se pueden enviar por
 * correo como adjuntos. Solo el administrador la ve.
 */

interface Doc {
  id: number;
  projectId: number | null;
  projectName: string | null;
  category: Category;
  name: string;
  note: string;
  mime: string;
  size: number;
  linked: boolean;
  url: string;
  authorName: string;
  createdAt: string;
}

type Category = 'contrato' | 'rut' | 'legal' | 'presentacion' | 'propuesta' | 'factura' | 'tecnico' | 'otro';

const CATEGORY: Record<Category, string> = {
  contrato: 'Contratos',
  rut: 'RUT y cámara de comercio',
  legal: 'Legales',
  presentacion: 'Presentaciones',
  propuesta: 'Propuestas',
  factura: 'Facturación',
  tecnico: 'Técnicos y accesos',
  otro: 'Otros',
};
const CATS = Object.keys(CATEGORY) as Category[];

export function ClientDocs({ clientId, clientName, clientEmail, projects }: { clientId: number; clientName: string; clientEmail: string | null; projects: ProjectSummary[] }) {
  const { data, error, loading, reload, setData } = useApi<Doc[]>(`clients/${clientId}/documents`);
  const [cat, setCat] = useState<Category | 'todas'>('todas');
  const [proj, setProj] = useState<string>('todos');
  const [newCat, setNewCat] = useState<Category>('contrato');
  const [newProj, setNewProj] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();
  const toast = useToast();

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const docs = data!;
  const rows = docs.filter(
    (d) => (cat === 'todas' || d.category === cat) && (proj === 'todos' || (proj === 'general' ? !d.projectId : String(d.projectId) === proj)),
  );
  const replace = (d: Doc) => setData(docs.map((x) => (x.id === d.id ? d : x)));
  const params = () => ({ category: newCat, ...(newProj ? { projectId: newProj } : {}) });

  const uploadFiles = (files: FileList | null) => {
    if (!files?.length) return;
    run(async () => {
      const added: Doc[] = [];
      try {
        for (const f of Array.from(files)) {
          setUploading(`Subiendo «${f.name}»…`);
          added.push(await upload<Doc>(`clients/${clientId}/documents`, f, params()));
        }
      } finally {
        setUploading(null);
        if (added.length) setData([...added.reverse(), ...docs]);
      }
      toast(added.length === 1 ? 'Documento guardado en su carpeta de Drive.' : `${added.length} documentos guardados en su carpeta de Drive.`);
    });
  };

  const fromDrive = () =>
    run(async () => {
      const files = await pickFromDrive();
      if (!files.length) return;
      const added = await api<Doc[]>('POST', `clients/${clientId}/documents/drive`, { fileIds: files.map((f) => f.id), ...params() });
      setData([...added, ...docs]);
      toast(`${added.length} documento(s) enlazado(s) desde tu Drive.`);
    });

  const patch = (d: Doc, body: Record<string, unknown>) => run(async () => replace(await api<Doc>('PATCH', `client-documents/${d.id}`, body)));

  const remove = (d: Doc) => {
    const msg = d.linked
      ? `¿Quitar «${d.name}» de la documentación? Sigue en tu Drive.`
      : `¿Quitar «${d.name}»? Va a la papelera de Drive (se puede recuperar por 30 días).`;
    if (!confirm(msg)) return;
    run(async () => {
      await api('DELETE', `client-documents/${d.id}`);
      setData(docs.filter((x) => x.id !== d.id));
      setPicked(picked.filter((x) => x !== d.id));
    });
  };

  const count = (c: Category) => docs.filter((d) => d.category === c).length;

  return (
    <section className="section">
      <div className="section__head">
        <h2>Documentación</h2>
        <span className="mono">{docs.length}</span>
      </div>
      <p className="hint">
        Contratos, RUT, documentos legales, presentaciones y todo lo que es del cliente. Se guardan en su carpeta de Drive (DeerSystems Partners /{' '}
        {clientName} / Documentación) y solo tú los ves aquí.
      </p>

      <div className="card cdocs-add">
        <label className="field">
          <span className="field__label">Categoría</span>
          <span className="input">
            <select value={newCat} onChange={(e) => setNewCat(e.target.value as Category)}>
              {CATS.map((c) => (
                <option key={c} value={c}>
                  {CATEGORY[c]}
                </option>
              ))}
            </select>
          </span>
        </label>
        <label className="field">
          <span className="field__label">¿De un proyecto?</span>
          <span className="input">
            <select value={newProj} onChange={(e) => setNewProj(e.target.value)}>
              <option value="">General del cliente</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </span>
        </label>
        <span className="actions actions--tight">
          <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => input.current?.click()}>
            {uploading ?? '⬆ Subir archivos'}
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={fromDrive}>
            📁 Desde mi Drive
          </button>
        </span>
        <input ref={input} type="file" multiple hidden onChange={(e) => (uploadFiles(e.target.files), (e.target.value = ''))} />
      </div>

      <div className="filters">
        <button className={`chip${cat === 'todas' ? ' is-active' : ''}`} onClick={() => setCat('todas')}>
          Todas ({docs.length})
        </button>
        {CATS.filter((c) => count(c)).map((c) => (
          <button key={c} className={`chip${cat === c ? ' is-active' : ''}`} onClick={() => setCat(c)}>
            {CATEGORY[c]} ({count(c)})
          </button>
        ))}
        {projects.length > 0 && (
          <span className="input input--chip">
            <select value={proj} onChange={(e) => setProj(e.target.value)} aria-label="Proyecto">
              <option value="todos">Todos los proyectos</option>
              <option value="general">Generales del cliente</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </span>
        )}
        {picked.length > 0 && (
          <button className="btn btn--primary btn--sm" onClick={() => setSending(true)}>
            ✉ Enviar por correo ({picked.length})
          </button>
        )}
      </div>

      {rows.length ? (
        <div className="table card cdocs">
          {rows.map((d) => (
            <div key={d.id} className="table__row cdoc">
              <label className="check cdoc__pick" title="Elegir para enviar por correo">
                <input type="checkbox" checked={picked.includes(d.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} />
              </label>
              <span className="cdoc__main">
                <a href={d.url} target="_blank" rel="noopener">
                  <strong>{d.name}</strong>
                </a>
                <small>
                  {formatDateTime(d.createdAt)} · {d.authorName}
                  {d.size ? ` · ${formatSize(d.size)}` : ''}
                  {d.linked ? ' · enlazado de tu Drive' : ''}
                </small>
              </span>
              <span className="input input--chip">
                <select value={d.category} aria-label="Categoría" onChange={(e) => patch(d, { category: e.target.value })}>
                  {CATS.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY[c]}
                    </option>
                  ))}
                </select>
              </span>
              <span className="input input--chip">
                <select value={d.projectId ?? ''} aria-label="Proyecto" onChange={(e) => patch(d, { projectId: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">General del cliente</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </span>
              <span className="actions actions--tight">
                <a className="btn btn--outline btn--xs" href={`/api/client-documents/${d.id}/download`}>
                  Descargar
                </a>
                <button className="btn btn--outline btn--xs" onClick={() => (setPicked([d.id]), setSending(true))}>
                  Enviar
                </button>
                <button className="btn btn--outline btn--xs btn--danger" disabled={busy} onClick={() => remove(d)}>
                  Quitar
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <Empty>{docs.length ? 'No hay documentos con este filtro.' : 'Aún no hay documentos de este cliente. Súbelos o enlázalos desde tu Drive.'}</Empty>
      )}

      {sending && (
        <SendDocs
          docs={docs.filter((d) => picked.includes(d.id))}
          defaultTo={clientEmail ?? ''}
          onClose={() => setSending(false)}
          onSent={() => {
            setSending(false);
            setPicked([]);
          }}
        />
      )}
    </section>
  );
}

/** Enviar documentos por correo, como adjuntos (los de Google se convierten a PDF). */
function SendDocs({ docs, defaultTo, onClose, onSent }: { docs: Doc[]; defaultTo: string; onClose: () => void; onSent: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [to, setTo] = useState(defaultTo);
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(docs.length === 1 ? docs[0].name : `${docs.length} documentos de DeerSystems`);
  const [message, setMessage] = useState(
    `Hola,\n\nTe compartimos ${docs.length === 1 ? 'el documento adjunto' : 'los documentos adjuntos'}. Cualquier duda, nos cuentas.`,
  );
  const { busy, run } = useAction();
  const toast = useToast();
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="modal" onClose={onClose} onClick={(e) => e.target === e.currentTarget && !busy && ref.current?.close()}>
      <div className="modal__in">
        <header className="modal__head">
          <h2>Enviar por correo</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar" disabled={busy}>
            ✕
          </button>
        </header>
        <ul className="qreq__reqs">
          {docs.map((d) => (
            <li key={d.id}>📎 {d.name}</li>
          ))}
        </ul>
        <div className="form-grid">
          <label className="field field--wide">
            <span className="field__label">Para</span>
            <span className="input">
              <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="cliente@empresa.com, otro@empresa.com" />
            </span>
          </label>
          <label className="field field--wide">
            <span className="field__label">Con copia (opcional)</span>
            <span className="input">
              <input value={cc} onChange={(e) => setCc(e.target.value)} placeholder="correo@empresa.com" />
            </span>
          </label>
          <label className="field field--wide">
            <span className="field__label">Asunto</span>
            <span className="input">
              <input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
            </span>
          </label>
          <label className="field field--wide">
            <span className="field__label">Mensaje</span>
            <span className="input">
              <textarea rows={5} value={message} onChange={(e) => setMessage(e.target.value)} />
            </span>
          </label>
        </div>
        <p className="hint">Van como adjuntos (máximo 18 MB en total). Los Documentos, Hojas y Presentaciones de Google se envían en PDF.</p>
        <div className="actions actions--tight">
          <button
            className="btn btn--primary btn--sm"
            disabled={busy || !to.trim()}
            onClick={() =>
              run(async () => {
                const r = await api<{ to: string[]; cc: string[]; count: number }>('POST', 'client-documents/send', { ids: docs.map((d) => d.id), to, cc, subject, message });
                toast(`${r.count} documento(s) enviado(s) a ${[...r.to, ...r.cc].join(', ')}.`);
                onSent();
              })
            }
          >
            {busy ? 'Enviando…' : 'Enviar'}
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => ref.current?.close()}>
            Cancelar
          </button>
        </div>
      </div>
    </dialog>
  );
}
