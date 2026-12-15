import { useRef, useState, type DragEvent } from 'react';
import { api, formatDateTime, formatSize, timeAgo, upload, useApi, type Attachment, type Me } from '../../lib';
import { pickFromDrive } from '../../picker';
import { Empty, ErrorBox, Loading, useAction, useToast } from '../../ui';

/** Etiqueta corta del tipo de archivo, con color por familia. */
function kindOf(a: Attachment): { label: string; tone: string } {
  if (a.page) return { label: 'WEB', tone: 'web' };
  const m = a.mime;
  if (m === 'application/vnd.google-apps.document') return { label: 'DOC', tone: 'doc' };
  if (m === 'application/vnd.google-apps.spreadsheet') return { label: 'HOJA', tone: 'sheet' };
  if (m === 'application/vnd.google-apps.presentation') return { label: 'PPT', tone: 'slide' };
  const ext = (a.name.split('.').pop() ?? '').toLowerCase();
  if (/^image\//.test(m)) return { label: ext.toUpperCase().slice(0, 4) || 'IMG', tone: 'image' };
  if (m === 'application/pdf') return { label: 'PDF', tone: 'pdf' };
  if (/(sheet|excel|csv)/.test(m) || ['xls', 'xlsx', 'csv'].includes(ext)) return { label: ext.toUpperCase() || 'XLS', tone: 'sheet' };
  if (/(word|document)/.test(m) || ['doc', 'docx'].includes(ext)) return { label: ext.toUpperCase() || 'DOC', tone: 'doc' };
  if (/(presentation|powerpoint)/.test(m) || ['ppt', 'pptx'].includes(ext)) return { label: ext.toUpperCase(), tone: 'slide' };
  if (/(zip|compressed|rar)/.test(m)) return { label: 'ZIP', tone: 'zip' };
  if (/^video\//.test(m)) return { label: 'VID', tone: 'video' };
  return { label: (ext || 'ARCH').toUpperCase().slice(0, 4), tone: 'other' };
}

const Icon = {
  eye: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ),
  download: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </svg>
  ),
  trash: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6" />
      <path d="M6 7l1 13h10l1-13" />
      <path d="M9 7V4h6v3" />
    </svg>
  ),
  web: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M9.5 13.5 7.5 15l2 1.5M14.5 13.5l2 1.5-2 1.5" />
    </svg>
  ),
  globe: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3Z" />
    </svg>
  ),
  unlink: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 15 15 9" />
      <path d="M11 6.5 12.6 5a4 4 0 0 1 5.7 5.7L16.8 12.2M7.2 11.8 5.7 13.3A4 4 0 0 0 11.4 19l1.6-1.5" />
      <path d="M4 4l16 16" />
    </svg>
  ),
  drive: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 3h7l6 10.5-3.5 6h-12L2.5 13.5Z" />
      <path d="M8.5 3 15 13.5H2.5M15.5 3 9 13.5l3 6" />
    </svg>
  ),
};

function FileRow({ a, onChange, onRemove, owner }: { a: Attachment; onChange: (a: Attachment) => void; onRemove: (a: Attachment) => void; owner?: boolean }) {
  const { busy, run } = useAction();
  const toast = useToast();
  const kind = kindOf(a);
  const download = `/api/attachments/${a.id}/download`;

  const toggle = () => {
    const next = a.visibility === 'shared' ? 'internal' : 'shared';
    const msg =
      next === 'shared'
        ? `¿Compartir «${a.name}» con el cliente? Podrá verlo y descargarlo, y recibirá un aviso.`
        : `¿Volver interno «${a.name}»? El cliente deja de verlo y se quita el acceso por enlace en Drive.`;
    if (!confirm(msg)) return;
    run(async () => {
      onChange(await api<Attachment>('PATCH', `attachments/${a.id}`, { visibility: next }));
      toast(next === 'shared' ? 'Archivo compartido con el cliente.' : 'Archivo interno.');
    });
  };

  const copy = (link: string) =>
    navigator.clipboard.writeText(link).then(
      () => toast('Enlace público copiado: se abre sin iniciar sesión.'),
      () => toast('No se pudo copiar el enlace.', true),
    );
  const makePublic = () => {
    if (a.isPublic && a.publicUrl) return void copy(a.publicUrl);
    const msg = `¿Hacer público «${a.name}»? Cualquiera con el enlace podrá ${a.page ? 'abrir la página' : 'verlo y descargarlo'} sin iniciar sesión.${a.visibility === 'internal' ? ' También quedará compartido con el cliente.' : ''}`;
    if (!confirm(msg)) return;
    run(async () => {
      const next = await api<Attachment>('POST', `attachments/${a.id}/public`);
      onChange(next);
      if (next.publicUrl) await copy(next.publicUrl);
    });
  };
  const makePrivate = () => {
    if (!confirm(`¿Quitar el enlace público de «${a.name}»? Quien lo tenga ya no podrá abrirlo; el cliente lo sigue viendo en el portal.`)) return;
    run(async () => {
      onChange(await api<Attachment>('DELETE', `attachments/${a.id}/public`));
      toast('Enlace público quitado.');
    });
  };

  return (
    <li className={`file${a.visibility === 'internal' ? ' is-internal' : ''}${a.isPublic ? ' is-public' : ''}`}>
      <span className={`file__badge file__badge--${kind.tone}`} aria-hidden="true">
        {kind.label}
      </span>
      <div className="file__main">
        {a.page && a.viewUrl ? (
          <a className="file__name" href={a.viewUrl} target="_blank" rel="noopener" title={`Abrir ${a.name}`}>
            {a.name}
          </a>
        ) : (
          <a className="file__name" href={download} download={a.downloadName} title={a.name}>
            {a.name}
          </a>
        )}
        <span className="file__meta">
          {a.page && <span className="file__page-tag">{a.publicPage ? 'Página pública (sin iniciar sesión)' : 'Página para ver en el portal'} · </span>}
          {!a.page && a.isPublic && <span className="file__page-tag">Público (sin iniciar sesión) · </span>}
          {a.size ? `${formatSize(a.size)} · ` : ''}
          {a.authorName} · <time title={formatDateTime(a.createdAt)}>{timeAgo(a.createdAt)}</time>
          {a.linked && <span title="Enlazado desde tu Drive: quitarlo de aquí no lo borra de Drive"> · desde Drive</span>}
        </span>
      </div>
      <span className="file__actions">
        {a.canChangeVisibility ? (
          <button
            className={`vis-chip vis-chip--${a.visibility}`}
            disabled={busy}
            onClick={toggle}
            title={a.visibility === 'shared' ? 'Lo ve el cliente. Clic para volverlo interno.' : 'Solo lo ve tu equipo. Clic para compartirlo con el cliente.'}
          >
            {a.visibility === 'shared' ? 'Compartido' : 'Interno'}
          </button>
        ) : null}
        {owner && (
          <button
            className={`vis-chip vis-chip--public${a.isPublic ? ' is-on' : ''}`}
            disabled={busy}
            onClick={makePublic}
            title={a.isPublic ? 'Tiene enlace público. Clic para copiarlo.' : 'Crear un enlace que se abre sin iniciar sesión'}
          >
            {Icon.globe} {a.isPublic ? 'Copiar enlace' : 'Público'}
          </button>
        )}
        {owner && a.isPublic && (
          <button className="icon-btn" disabled={busy} onClick={makePrivate} title="Quitar el enlace público" aria-label={`Quitar el enlace público de ${a.name}`}>
            {Icon.unlink}
          </button>
        )}
        {a.viewUrl && (
          <a className="icon-btn" href={a.viewUrl} target="_blank" rel="noopener" title={a.page ? 'Abrir la página' : 'Ver'} aria-label={`Ver ${a.name}`}>
            {Icon.eye}
          </a>
        )}
        <a className="icon-btn" href={download} download={a.downloadName} title="Descargar" aria-label={`Descargar ${a.name}`}>
          {Icon.download}
        </a>
        {a.canDelete && (
          <button className="icon-btn icon-btn--danger" disabled={busy} onClick={() => onRemove(a)} title="Quitar" aria-label={`Quitar ${a.name}`}>
            {Icon.trash}
          </button>
        )}
      </span>
    </li>
  );
}

/**
 * Archivos del proyecto (o de una tarea), guardados en Google Drive en la carpeta del cliente.
 * El cliente los ve y descarga desde aquí sin necesitar cuenta de Google.
 */
export function FilesPanel({
  me,
  projectId,
  taskId,
  onChange,
  filter = 'all',
}: {
  me: Me;
  projectId: number;
  taskId?: number;
  onChange?: (delta: number) => void;
  /** Documentación: solo los compartidos con el cliente o solo los internos. */
  filter?: 'all' | 'shared' | 'internal';
}) {
  const { data, error, loading, reload, setData } = useApi<Attachment[]>(
    `projects/${projectId}/attachments${taskId ? `?taskId=${taskId}` : ''}`,
  );
  const [internal, setInternal] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pageInput = useRef<HTMLInputElement>(null);
  const { run } = useAction();
  const toast = useToast();
  const staff = me.role !== 'client';
  const owner = me.role === 'owner';
  const visibility = internal ? 'internal' : 'shared';

  const add = (added: Attachment[]) => {
    setData([...added, ...(data ?? [])]);
    onChange?.(added.length);
  };

  const send = async (files: FileList | File[], asPage = false) => {
    const list = [...files];
    if (!list.length) return;
    const tooBig = list.find((f) => f.size > 50 * 1024 * 1024);
    if (tooBig) return toast(`«${tooBig.name}» supera los 50 MB.`, true);
    await run(async () => {
      const added: Attachment[] = [];
      try {
        for (const [i, f] of list.entries()) {
          setUploading(list.length > 1 ? `Subiendo ${i + 1} de ${list.length}: ${f.name}` : `Subiendo ${f.name}…`);
          added.push(
            await upload<Attachment>(`projects/${projectId}/attachments`, f, { ...(taskId ? { taskId: String(taskId) } : {}), visibility, ...(asPage ? { page: '1' } : {}) }),
          );
        }
        const pages = added.filter((a) => a.page).length;
        toast(
          pages === added.length
            ? `${pages > 1 ? `${pages} páginas publicadas` : 'Página publicada'}: ${visibility === 'shared' ? 'el cliente la abre desde aquí.' : 'solo la ve tu equipo.'}`
            : list.length > 1
              ? `${list.length} archivos subidos.`
              : 'Archivo subido.',
        );
      } finally {
        if (added.length) add(added.reverse());
        setUploading(null);
      }
    });
  };

  const fromDrive = () =>
    run(async () => {
      const picked = await pickFromDrive();
      if (!picked.length) return;
      setUploading(`Agregando ${picked.length === 1 ? `«${picked[0].name}»` : `${picked.length} archivos`} desde Drive…`);
      try {
        const added = await api<Attachment[]>('POST', `projects/${projectId}/attachments/drive`, {
          fileIds: picked.map((p) => p.id),
          taskId,
          visibility,
        });
        add(added);
        toast(added.length === 1 ? 'Archivo agregado desde Drive.' : `${added.length} archivos agregados desde Drive.`);
      } finally {
        setUploading(null);
      }
    });

  const remove = (a: Attachment) => {
    const msg = a.linked
      ? `¿Quitar «${a.name}» del proyecto? El archivo sigue en tu Drive.`
      : `¿Quitar «${a.name}»? Queda en la papelera de Drive por 30 días.`;
    if (!confirm(msg)) return;
    run(async () => {
      await api('DELETE', `attachments/${a.id}`);
      setData((data ?? []).filter((x) => x.id !== a.id));
      onChange?.(-1);
    });
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (e.dataTransfer.files.length) send(e.dataTransfer.files);
  };

  return (
    <div className="files">
      <div
        className={`dropzone${over ? ' is-over' : ''}${uploading ? ' is-busy' : ''}`}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        {uploading ? (
          <span className="loading">
            <span className="loading__dot" /> {uploading}
          </span>
        ) : (
          <>
            <span>
              Arrastra archivos aquí o{' '}
              <button className="linklike" onClick={() => input.current?.click()}>
                elígelos
              </button>{' '}
              · máx. 50 MB
            </span>
            <span className="dropzone__tools">
              {staff && (
                <button
                  className="btn btn--outline btn--sm"
                  onClick={() => pageInput.current?.click()}
                  title="Un .html (o un .zip con su index.html, imágenes y scripts). Se publica en el servidor y el cliente la ve con sus animaciones."
                >
                  {Icon.web} Página HTML
                </button>
              )}
              {owner && (
                <button className="btn btn--outline btn--sm" onClick={fromDrive}>
                  {Icon.drive} Desde mi Drive
                </button>
              )}
              {staff && (
                <span className="segmented segmented--sm">
                  <button className={!internal ? 'is-active' : ''} onClick={() => setInternal(false)}>
                    Compartido con el cliente
                  </button>
                  <button className={internal ? 'is-active' : ''} onClick={() => setInternal(true)}>
                    Interno
                  </button>
                </span>
              )}
            </span>
          </>
        )}
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) send(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={pageInput}
          type="file"
          accept=".html,.htm,.zip,text/html,application/zip"
          hidden
          onChange={(e) => {
            if (e.target.files) send(e.target.files, true);
            e.target.value = '';
          }}
        />
      </div>

      {loading && !data ? (
        <Loading />
      ) : error ? (
        <ErrorBox message={error} onRetry={reload} />
      ) : data!.some((a) => filter === 'all' || a.visibility === filter) ? (
        <ul className="file-list">
          {data!.filter((a) => filter === 'all' || a.visibility === filter).map((a) => (
            <FileRow key={a.id} a={a} onChange={(u) => setData(data!.map((x) => (x.id === u.id ? u : x)))} onRemove={remove} owner={owner} />
          ))}
        </ul>
      ) : (
        <Empty>{taskId ? 'Esta tarea no tiene archivos.' : filter === 'all' ? 'Todavía no hay archivos en el proyecto.' : filter === 'shared' ? 'No hay archivos compartidos con el cliente.' : 'No hay archivos internos.'}</Empty>
      )}
    </div>
  );
}
