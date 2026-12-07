import { useEffect, useRef, useState } from 'react';
import { api, formatDateTime, formatSize, upload, useApi, type ProjectSummary } from '../lib';
import { Empty, ErrorBox, Link, Loading, useAction, useToast } from '../ui';
import { pickFromDrive } from '../picker';

/**
 * Documentación del cliente: contratos, RUT, documentos legales, presentaciones… Todo lo que es del cliente, en su
 * carpeta de Drive. Cada documento lleva una categoría y, si es de un proyecto, ese proyecto. Se pueden enviar por
 * correo como adjuntos.
 *
 * `client`: la misma sección en el espacio del cliente. Sube lo que se le pida y ve lo compartido (lo suyo y lo que
 * DeerSystems marque como visible); no envía correos ni enlaza desde Drive.
 */

/** Se abre en el navegador: páginas HTML, PDF, imágenes y los archivos de Google (en PDF). */
const viewable = (d: { mime: string; name: string }) =>
  /^(application\/pdf|text\/html|image\/(png|jpe?g|gif|webp)|application\/vnd\.google-apps\.(document|spreadsheet|presentation))/i.test(d.mime) || /\.(html?|pdf)$/i.test(d.name);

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
  visibility: 'internal' | 'shared';
  byClient: boolean;
  canEdit: boolean;
  /** Enlace público (sin iniciar sesión); solo lo ve el administrador. */
  publicUrl: string | null;
}

/** Un archivo que está dentro de un proyecto del cliente. */
interface ProjectFile {
  id: number;
  projectId: number;
  projectName: string;
  name: string;
  mime: string;
  size: number;
  visibility: 'shared' | 'internal';
  authorName: string;
  createdAt: string;
  viewUrl: string | null;
  downloadUrl: string;
  page: boolean;
}

/** Los archivos de los proyectos del cliente, en solo lectura: se suben y se manejan desde cada proyecto. */
function ProjectFiles({ files, client }: { files: ProjectFile[]; client: boolean }) {
  if (!files.length) return null;
  return (
    <>
      <div className="section__head cdocs-projhead">
        <h3 className="subhead">En los proyectos</h3>
        <span className="mono">{files.length}</span>
      </div>
      <p className="hint">Los archivos que están en la pestaña «Documentación» de cada proyecto{client ? '' : ' (compartidos e internos)'}. Se manejan desde el proyecto.</p>
      <div className="table card cdocs">
        {files.map((f) => (
          <div key={f.id} className="table__row cdoc cdoc--project">
            <span className="cdoc__main">
              {f.viewUrl ? (
                <a href={f.viewUrl} target="_blank" rel="noopener">
                  <strong>{f.name}</strong>
                </a>
              ) : (
                <strong>{f.name}</strong>
              )}
              <small>
                {formatDateTime(f.createdAt)} · {f.authorName}
                {f.size ? ` · ${formatSize(f.size)}` : ''}
              </small>
            </span>
            <span className="cdoc__proj">
              <Link to={`/proyectos/${f.projectId}?tab=documentacion`}>{f.projectName}</Link>
              {!client && f.visibility === 'internal' && <span className="tag tag--internal">Interno</span>}
            </span>
            <span className="actions actions--tight">
              {f.viewUrl && (
                <a className="btn btn--outline btn--xs" href={f.viewUrl} target="_blank" rel="noopener">
                  Ver
                </a>
              )}
              <a className="btn btn--outline btn--xs" href={f.downloadUrl}>
                Descargar
              </a>
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

type Category = 'contrato' | 'rut' | 'legal' | 'presentacion' | 'propuesta' | 'informe' | 'factura' | 'tecnico' | 'otro';

const CATEGORY: Record<Category, string> = {
  contrato: 'Contratos',
  rut: 'RUT y cámara de comercio',
  legal: 'Legales',
  presentacion: 'Presentaciones',
  propuesta: 'Propuestas',
  informe: 'Informes',
  factura: 'Facturación',
  tecnico: 'Técnicos y accesos',
  otro: 'Otros',
};
const CATS = Object.keys(CATEGORY) as Category[];

export function ClientDocs({
  clientId,
  clientName,
  clientEmail,
  projects,
  client = false,
}: {
  clientId: number;
  clientName: string;
  clientEmail: string | null;
  projects: Pick<ProjectSummary, 'id' | 'name'>[];
  /** Vista del cliente, en su espacio. */
  client?: boolean;
}) {
  const { data, error, loading, reload, setData } = useApi<Doc[]>(`clients/${clientId}/documents`);
  // Los archivos que ya están dentro de los proyectos del cliente (pestaña Documentación de cada proyecto).
  const projectFiles = useApi<ProjectFile[]>(`clients/${clientId}/project-files`);
  const [cat, setCat] = useState<Category | 'todas'>('todas');
  const [proj, setProj] = useState<string>('todos');
  const [newCat, setNewCat] = useState<Category>('contrato');
  const [newProj, setNewProj] = useState('');
  // Lo que subes tú: por defecto solo para ti; marca para que el cliente también lo vea.
  const [newShared, setNewShared] = useState(false);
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
  const params = () => ({ category: newCat, ...(newProj ? { projectId: newProj } : {}), ...(!client && newShared ? { visibility: 'shared' } : {}) });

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
      toast(
        client
          ? added.length === 1
            ? 'Documento enviado a DeerSystems.'
            : `${added.length} documentos enviados a DeerSystems.`
          : added.length === 1
            ? 'Documento guardado en su carpeta de Drive.'
            : `${added.length} documentos guardados en su carpeta de Drive.`,
      );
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

  const copy = (link: string) => navigator.clipboard.writeText(link).then(() => toast('Enlace público copiado: se abre sin iniciar sesión.'), () => toast('No se pudo copiar.', true));

  const share = (d: Doc) => {
    if (d.publicUrl) return void copy(d.publicUrl);
    if (!confirm(`¿Crear un enlace público para «${d.name}»? Cualquiera que lo tenga podrá verlo y descargarlo sin iniciar sesión.`)) return;
    run(async () => {
      const next = await api<Doc>('POST', `client-documents/${d.id}/share`);
      replace(next);
      if (next.publicUrl) await copy(next.publicUrl);
    });
  };

  const unshare = (d: Doc) => {
    if (!confirm(`¿Quitar el enlace público de «${d.name}»? Quien lo tenga ya no podrá abrirlo.`)) return;
    run(async () => replace(await api<Doc>('DELETE', `client-documents/${d.id}/share`)));
  };

  const patch = (d: Doc, body: Record<string, unknown>) => run(async () => replace(await api<Doc>('PATCH', `client-documents/${d.id}`, body)));

  const remove = (d: Doc) => {
    const msg = client
      ? `¿Quitar «${d.name}»?`
      : d.linked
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
    <section className="section" data-tour={client ? 'my-docs' : undefined}>
      <div className="section__head">
        <h2>Documentación</h2>
        <span className="mono">{docs.length}</span>
      </div>
      {client ? (
        <p className="hint">
          Sube aquí los documentos que te pidamos (RUT, cámara de comercio, contratos firmados, accesos, logos…). Aquí también encuentras los que DeerSystems
          comparte contigo.
        </p>
      ) : (
        <p className="hint">
          Contratos, RUT, documentos legales, presentaciones y todo lo que es del cliente. Se guardan en su carpeta de Drive (DeerSystems Partners /{' '}
          {clientName} / Documentación). El cliente también entra aquí desde su espacio: ve lo que él sube y lo que marques como visible para él.
        </p>
      )}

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
          {!client && (
            <button className="btn btn--outline btn--sm" disabled={busy} onClick={fromDrive}>
              📁 Desde mi Drive
            </button>
          )}
        </span>
        {!client && (
          <label className="check cdocs-add__share">
            <input type="checkbox" checked={newShared} onChange={(e) => setNewShared(e.target.checked)} /> Visible para el cliente
          </label>
        )}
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
        {!client && picked.length > 0 && (
          <button className="btn btn--primary btn--sm" onClick={() => setSending(true)}>
            ✉ Enviar por correo ({picked.length})
          </button>
        )}
      </div>

      {rows.length ? (
        <div className="table card cdocs">
          {rows.map((d) => (
            <div key={d.id} className={`table__row cdoc${client ? ' cdoc--client' : ''}`}>
              {!client && (
                <label className="check cdoc__pick" title="Elegir para enviar por correo">
                  <input type="checkbox" checked={picked.includes(d.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} />
                </label>
              )}
              <span className="cdoc__main">
                <a href={d.url} target="_blank" rel="noopener">
                  <strong>{d.name}</strong>
                </a>
                <small>
                  {formatDateTime(d.createdAt)} · {client ? (d.byClient ? `subido por ${d.authorName}` : 'compartido por DeerSystems') : d.authorName}
                  {d.size ? ` · ${formatSize(d.size)}` : ''}
                  {!client && d.linked ? ' · enlazado de tu Drive' : ''}
                </small>
                {!client && (
                  <span className="cdoc__tags">
                    {d.byClient ? (
                      <span className="tag tag--warn">Subido por el cliente</span>
                    ) : (
                      <label className="check" title="Si está marcado, el cliente lo ve en su espacio">
                        <input type="checkbox" checked={d.visibility === 'shared'} onChange={(e) => patch(d, { visibility: e.target.checked ? 'shared' : 'internal' })} /> El cliente lo ve
                      </label>
                    )}
                  </span>
                )}
              </span>
              <span className="input input--chip">
                <select value={d.category} aria-label="Categoría" disabled={!d.canEdit} onChange={(e) => patch(d, { category: e.target.value })}>
                  {CATS.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY[c]}
                    </option>
                  ))}
                </select>
              </span>
              <span className="input input--chip">
                <select value={d.projectId ?? ''} aria-label="Proyecto" disabled={!d.canEdit} onChange={(e) => patch(d, { projectId: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">General del cliente</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </span>
              <span className="actions actions--tight">
                {viewable(d) && (
                  <a className="btn btn--outline btn--xs" href={`/api/client-documents/${d.id}/view`} target="_blank" rel="noopener">
                    Ver
                  </a>
                )}
                <a className="btn btn--outline btn--xs" href={`/api/client-documents/${d.id}/download`}>
                  Descargar
                </a>
                {!client && (
                  <button className="btn btn--outline btn--xs" disabled={busy} onClick={() => share(d)} title={d.publicUrl ? 'Copiar el enlace público' : 'Crear un enlace que se abre sin iniciar sesión'}>
                    {d.publicUrl ? '🔗 Copiar enlace' : '🔗 Enlace público'}
                  </button>
                )}
                {!client && d.publicUrl && (
                  <button className="btn btn--outline btn--xs" disabled={busy} onClick={() => unshare(d)} title="Quitar el enlace público">
                    ✕
                  </button>
                )}
                {!client && (
                  <button className="btn btn--outline btn--xs" onClick={() => (setPicked([d.id]), setSending(true))}>
                    Enviar
                  </button>
                )}
                {d.canEdit && (
                  <button className="btn btn--outline btn--xs btn--danger" disabled={busy} onClick={() => remove(d)}>
                    Quitar
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <Empty>
          {docs.length
            ? 'No hay documentos con este filtro.'
            : client
              ? 'Aún no hay documentos. Cuando te pidamos uno, súbelo aquí.'
              : 'Aún no hay documentos de este cliente. Súbelos o enlázalos desde tu Drive.'}
        </Empty>
      )}

      <ProjectFiles files={(projectFiles.data ?? []).filter((f) => proj === 'todos' || String(f.projectId) === proj)} client={client} />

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
