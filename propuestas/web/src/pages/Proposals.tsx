import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { api, ApiError, formatDateTime, formatSize, navigate, timeAgo, useApi, useLocation } from '../lib';
import { Empty, ErrorBox, Link, Loading, PageHead, useAction, useToast } from '../ui';
import { SendProposalsDialog, type ReplyTo } from './ProposalSend';
import { ProposalTemplates } from './ProposalTemplates';
import { QuoteRequests, type QuoteRequest, type RequestDraft } from './QuoteRequests';
import { ClientsTabs } from './Home';

export interface ProposalRow {
  id: number;
  slug: string;
  title: string;
  url: string;
  active: boolean;
  views: number;
  lastViewedAt: string | null;
  version: number;
  filename: string;
  size: number;
  updatedAt: string;
  projects: { id: number; name: string; clientId: number; approvedOption: string }[];
  /** El cliente aprobó desde el enlace y aún no se crea el proyecto. */
  approvals: ClientApproval[];
  /** Último envío por correo desde aquí. */
  lastSent: { to: string; at: string; count: number } | null;
  /** Cliente que ya existe al que va: al aprobar no se le piden sus datos. Null = cliente nuevo. */
  client: { id: number; name: string } | null;
}

interface ClientOption {
  id: number;
  name: string;
}

export interface ClientApproval {
  id: number;
  status: 'generando' | 'listo' | 'error';
  version: number;
  name: string;
  email: string;
  company: string;
  phone: string;
  notes: string;
  optionName: string;
  error: string | null;
  createdAt: string;
}

interface Version {
  version: number;
  filename: string;
  size: number;
  note: string;
  createdAt: string;
  createdBy: string;
  current: boolean;
  viewUrl: string;
}

/** Igual que slugify() del servidor: la URL sale del nombre del archivo. */
function slugify(name: string): string {
  return name
    .replace(/\.(html?|zip)$/i, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

/** Sube el archivo crudo (.html o .zip) con parámetros en la URL, igual que el panel de propuestas. */
export async function sendFile<T>(method: 'POST' | 'PUT', path: string, file: File, params: Record<string, string>): Promise<T> {
  const res = await fetch(`/api/${path}?${new URLSearchParams({ filename: file.name, ...params })}`, {
    method,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Error ${res.status}`);
  return data as T;
}

const ACCEPT = '.html,.htm,.zip';
const valid = (f: File) => /\.(html?|zip)$/i.test(f.name);

function Versions({ proposal, onRestored }: { proposal: ProposalRow; onRestored: (p: ProposalRow) => void }) {
  const { data, error, loading, reload } = useApi<Version[]>(`proposals/${proposal.id}/versions`);
  const { busy, run } = useAction();
  const toast = useToast();
  const restore = (v: Version) => {
    if (!confirm(`¿Volver a publicar la v${v.version}? Se guarda como una versión nueva; la URL no cambia y no se pierde nada.`)) return;
    run(async () => {
      onRestored(await api<ProposalRow>('POST', `proposals/${proposal.id}/versions/${v.version}/restore`));
      toast(`v${v.version} publicada de nuevo.`);
      await reload();
    });
  };
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  return (
    <ol className="versions">
      {data!.map((v) => (
        <li key={v.version} className={v.current ? 'is-current' : ''}>
          <span className="versions__num mono">v{v.version}</span>
          <div className="versions__main">
            <span>
              {v.filename} · {formatSize(v.size)}
              {v.current && <span className="tag tag--activo">Publicada</span>}
            </span>
            <small>
              {formatDateTime(v.createdAt)} · {v.createdBy}
              {v.note ? ` · ${v.note}` : ''}
            </small>
          </div>
          <span className="versions__actions">
            <a href={v.viewUrl} target="_blank" rel="noopener">
              Ver
            </a>
            {!v.current && (
              <button disabled={busy} onClick={() => restore(v)}>
                Restaurar
              </button>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** Aprobación del cliente desde el enlace: estado del plan con IA y acceso a revisarlo. */
function ApprovalRow({ p, a, onChange }: { p: ProposalRow; a: ClientApproval; onChange: () => void }) {
  const { busy, run } = useAction();
  const toast = useToast();
  const retry = () =>
    run(async () => {
      await api('POST', `proposals/${p.id}/approvals/${a.id}/retry`);
      onChange();
    });
  const discard = () => {
    if (!confirm(`¿Descartar la aprobación de ${a.name}? No se crea nada y deja de aparecer aquí.`)) return;
    run(async () => {
      await api('POST', `proposals/${p.id}/approvals/${a.id}/discard`);
      toast('Aprobación descartada.');
      onChange();
    });
  };
  return (
    <div className={`client-approval client-approval--${a.status}`}>
      <div>
        <strong>
          {a.name} aprobó {timeAgo(a.createdAt)}
          {a.optionName && ` · ${a.optionName}`}
        </strong>
        <small>
          {a.email}
          {a.version !== p.version && ` · aprobó la versión ${a.version}`}
          {' · '}
          {a.status === 'generando' ? 'Armando el plan con IA…' : a.status === 'listo' ? 'Plan listo para revisar' : `No se pudo armar el plan: ${a.error}`}
        </small>
      </div>
      <div className="actions actions--tight">
        {a.status === 'error' && (
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={retry}>
            Reintentar
          </button>
        )}
        <Link className={`btn btn--sm ${a.status === 'listo' ? 'btn--primary' : 'btn--outline'}`} to={`/propuestas/${p.id}/aprobar?aprobacion=${a.id}`}>
          Revisar plan
        </Link>
        <button className="btn btn--outline btn--sm" disabled={busy} onClick={discard}>
          Descartar
        </button>
      </div>
    </div>
  );
}

function ProposalItem({
  p,
  onChange,
  onRemove,
  onReload,
  selected,
  onSelect,
  onSend,
  clients,
}: {
  p: ProposalRow;
  onChange: (p: ProposalRow) => void;
  onRemove: (id: number) => void;
  onReload: () => void;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onSend: () => void;
  clients: ClientOption[];
}) {
  const [showVersions, setShowVersions] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();
  const toast = useToast();

  const replace = (file: File | undefined) => {
    if (!file) return;
    if (!valid(file)) return toast('Sube un .html o un .zip.', true);
    const note = prompt(
      `Nueva versión de /${p.slug} con «${file.name}».\nLa URL no cambia y la versión actual queda en el historial.\n\nNota del cambio (opcional):`,
      '',
    );
    if (note === null) return;
    run(async () => {
      onChange(await sendFile<ProposalRow>('PUT', `proposals/${p.id}/file`, file, { note }));
      toast(`Publicada la v${p.version + 1}. El enlace sigue siendo el mismo.`);
    });
  };
  const toggle = () =>
    run(async () => {
      onChange(await api<ProposalRow>('PATCH', `proposals/${p.id}`, { active: !p.active }));
      toast(p.active ? 'Enlace pausado: el cliente verá un 404.' : 'Enlace activo de nuevo.');
    });
  const rename = () => {
    const title = prompt('Cliente o nota (solo la ves tú):', p.title);
    if (title === null) return;
    run(async () => onChange(await api<ProposalRow>('PATCH', `proposals/${p.id}`, { title })));
  };
  const remove = () => {
    if (!confirm(`¿Eliminar /${p.slug}? El enlace deja de funcionar y se borran todas sus versiones.`)) return;
    run(async () => {
      await api('DELETE', `proposals/${p.id}`);
      onRemove(p.id);
      toast('Propuesta eliminada.');
    });
  };
  const copy = () => navigator.clipboard.writeText(p.url).then(() => toast('Enlace copiado.'));
  const link = (value: string) =>
    run(async () => {
      const clientId = value ? Number(value) : null;
      onChange(await api<ProposalRow>('PATCH', `proposals/${p.id}`, { clientId }));
      toast(clientId ? 'Vinculada: al aprobarla, el cliente no tendrá que llenar sus datos.' : 'Desvinculada: al aprobarla, el cliente llenará sus datos.');
    });

  return (
    <article className={`item item--proposal card${p.active ? '' : ' is-paused'}${selected ? ' is-selected' : ''}`}>
      <div>
        <div className="item__title">
          <span className="item__name">
            <input
              type="checkbox"
              className="item__pick"
              checked={selected}
              disabled={!p.active}
              title={p.active ? 'Seleccionar para enviar por correo' : 'Está pausada: actívala para poder enviarla'}
              aria-label={`Seleccionar ${p.title || p.slug} para enviar`}
              onChange={(e) => onSelect(e.target.checked)}
            />
            {p.title || p.slug}
          </span>
          {!p.active && <span className="tag tag--pausado">Pausada</span>}
          {p.approvals.length > 0 && <span className="tag tag--finalizado">Aprobada por el cliente</span>}
          {p.projects.length > 0 && (
            <span className="tag tag--activo tag--long">
              Aprobada
              {[...new Set(p.projects.map((pr) => pr.approvedOption).filter(Boolean))].map((o) => ` · ${o}`)}
            </span>
          )}
        </div>
        <a className="item__url" href={p.url} target="_blank" rel="noopener">
          {p.url.replace(/^https?:\/\//, '')}
        </a>
        <div className="item__meta">
          <button className="linklike" onClick={() => setShowVersions(!showVersions)}>
            v{p.version} · {showVersions ? 'ocultar versiones' : 'ver versiones'}
          </button>
          <span>Actualizada {timeAgo(p.updatedAt)}</span>
          <span>{p.views ? `${p.views} ${p.views === 1 ? 'apertura' : 'aperturas'} · última ${timeAgo(p.lastViewedAt!)}` : 'Sin abrir'}</span>
          {p.lastSent && (
            <span className="item__sent" title={`${p.lastSent.count} ${p.lastSent.count === 1 ? 'envío' : 'envíos'} · último el ${formatDateTime(p.lastSent.at)}`}>
              ✉ Enviada a {p.lastSent.to} · {timeAgo(p.lastSent.at)}
            </span>
          )}
        </div>
        <label className="item__client" title="Si ya es tu cliente, al aprobar no tendrá que llenar sus datos y el proyecto se crea para él.">
          <span>Cliente:</span>
          <select value={p.client?.id ?? ''} disabled={busy || p.projects.length > 0} onChange={(e) => link(e.target.value)}>
            <option value="">Nuevo (llena sus datos al aprobar)</option>
            {p.client && !clients.some((c) => c.id === p.client!.id) && <option value={p.client.id}>{p.client.name}</option>}
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {p.projects.map((pr) => (
          <Link key={pr.id} className="item__project" to={`/proyectos/${pr.id}`}>
            → {pr.name}
            {pr.approvedOption && ` (${pr.approvedOption})`}
          </Link>
        ))}
        {showVersions && <Versions proposal={p} onRestored={onChange} />}
      </div>
      <div className="item__actions">
        {/* Lo que se hace con el cliente, a la izquierda; administrar la propuesta, a la derecha y más discreto. */}
        <span className="item__actions-main">
          <Link className={`btn btn--sm ${p.projects.length || p.approvals.length ? 'btn--outline' : 'btn--primary'}`} to={`/propuestas/${p.id}/aprobar`}>
            {p.projects.length ? 'Aprobar de nuevo' : 'Propuesta aprobada'}
          </Link>
          <button className="btn btn--outline btn--sm" disabled={!p.active} onClick={onSend} title={p.active ? 'Enviarla al cliente en un correo' : 'Está pausada: actívala para enviarla'}>
            Enviar por correo
          </button>
          <button className="btn btn--outline btn--sm" onClick={copy}>
            Copiar enlace
          </button>
        </span>
        <span className="item__actions-more">
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => input.current?.click()}>
            Nueva versión
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={toggle}>
            {p.active ? 'Pausar' : 'Activar'}
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={rename}>
            Renombrar
          </button>
          {!p.projects.length && (
            <button className="btn btn--outline btn--sm btn--danger" disabled={busy} onClick={remove}>
              Eliminar
            </button>
          )}
        </span>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            replace(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {p.approvals.length > 0 && (
        <div className="item__approvals">
          {p.approvals.map((a) => (
            <ApprovalRow key={a.id} p={p} a={a} onChange={onReload} />
          ))}
        </div>
      )}
    </article>
  );
}

export function ProposalsPage() {
  const { data, error, loading, reload, setData } = useApi<ProposalRow[]>('proposals');
  const clients = useApi<ClientOption[]>('clients');
  const [filter, setFilter] = useState<'pendientes' | 'todas'>('todas');
  // Filtro por cliente: '' todas, 'sin' las que aún no tienen cliente, o el id del cliente.
  const [byClient, setByClient] = useState('');
  const [pending, setPending] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [sending, setSending] = useState<ProposalRow[] | null>(null);
  // Propuesta que se crea para una solicitud del correo (con el borrador de la IA, o eligiendo plantilla).
  const [forRequest, setForRequest] = useState<{ request: QuoteRequest; draft: RequestDraft | null } | null>(null);
  const [replyTo, setReplyTo] = useState<ReplyTo | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  const { query } = useLocation();
  const tab = query.get('tab') === 'plantillas' ? 'plantillas' : query.get('tab') === 'solicitudes' ? 'solicitudes' : 'publicadas';
  // Mientras la IA arma el plan de alguna aprobación del cliente, la lista se actualiza cada 5 s.
  const generating = !!data?.some((p) => p.approvals.some((a) => a.status === 'generando'));
  useEffect(() => {
    if (!generating) return;
    const t = window.setInterval(reload, 5000);
    return () => window.clearInterval(t);
  }, [generating, reload]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const list = data!;
  // Los clientes de cada propuesta: el que se le asignó (o el del proyecto que salió) y los de sus proyectos.
  const clientsOf = (p: ProposalRow) => [...new Set([...(p.client ? [p.client.id] : []), ...p.projects.map((pr) => pr.clientId)])];
  const clientNames = new Map<number, string>([...(clients.data ?? []).map((c) => [c.id, c.name] as const), ...list.flatMap((p) => (p.client ? [[p.client.id, p.client.name] as const] : []))]);
  const withClient = [...new Set(list.flatMap(clientsOf))]
    .map((id) => ({ id, name: clientNames.get(id) ?? `Cliente ${id}`, count: list.filter((p) => clientsOf(p).includes(id)).length }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const withoutClient = list.filter((p) => !clientsOf(p).length).length;
  const inClient = (p: ProposalRow) => (!byClient ? true : byClient === 'sin' ? !clientsOf(p).length : clientsOf(p).includes(Number(byClient)));
  const rows = list.filter((p) => (filter === 'todas' || !p.projects.length) && inClient(p));
  const host = list[0]?.url.replace(/^https?:\/\//, '').split('/')[0] ?? 'propuestas.deersystems.net';

  const choose = (file: File | undefined) => {
    if (!file) return;
    if (!valid(file)) return toast('Sube un .html o un .zip.', true);
    setPending(file);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    choose(e.dataTransfer.files[0]);
  };
  const publish = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    run(async () => {
      const created = await sendFile<ProposalRow>('POST', 'proposals', pending!, {
        slug: slugify(String(fd.get('slug'))),
        title: String(fd.get('title') ?? ''),
      });
      setData([created, ...list]);
      setPending(null);
      navigator.clipboard.writeText(created.url).then(
        () => toast('Propuesta publicada. Enlace copiado.'),
        () => toast('Propuesta publicada.'),
      );
    });
  };

  return (
    <>
      <ClientsTabs active="propuestas" />
      <PageHead
        eyebrow="Propuestas"
        title={
          <>
            Publica y <span className="grad">aprueba</span> propuestas
          </>
        }
      >
        <p>
          Sube el <span className="mono">.html</span> o un <span className="mono">.zip</span> con imágenes, o créala desde una plantilla. El enlace queda en{' '}
          <span className="mono">{host}</span> y no cambia aunque subas versiones nuevas; las anteriores quedan en el historial.
        </p>
      </PageHead>

      <div className="segmented tpl-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'publicadas'} className={tab === 'publicadas' ? 'is-active' : ''} onClick={() => navigate('/propuestas')}>
          Publicadas ({list.length})
        </button>
        <button role="tab" aria-selected={tab === 'plantillas'} className={tab === 'plantillas' ? 'is-active' : ''} onClick={() => navigate('/propuestas?tab=plantillas')}>
          Plantillas
        </button>
        <button role="tab" aria-selected={tab === 'solicitudes'} className={tab === 'solicitudes' ? 'is-active' : ''} onClick={() => navigate('/propuestas?tab=solicitudes')}>
          Solicitudes del correo
        </button>
      </div>

      {tab === 'solicitudes' ? (
        <QuoteRequests
          proposals={list}
          onReplied={reload}
          onCreate={(request, draft) => {
            setForRequest({ request, draft });
            navigate('/propuestas?tab=plantillas');
          }}
        />
      ) : tab === 'plantillas' ? (
        <ProposalTemplates
          key={forRequest ? `req-${forRequest.request.id}-${forRequest.draft ? 'ia' : 'tpl'}` : 'tpl'}
          request={forRequest?.request ?? null}
          draft={forRequest?.draft ?? null}
          onCancelRequest={() => {
            setForRequest(null);
            navigate('/propuestas?tab=solicitudes');
          }}
          onPublished={async (p, send) => {
            setData([p, ...list.filter((x) => x.id !== p.id)]);
            const r = forRequest?.request;
            if (r) {
              // Creada para una solicitud: se responde en el mismo hilo del correo.
              setForRequest(null);
              navigate('/propuestas?tab=solicitudes');
              if (send) {
                // Con los demás del hilo (Para y CC), leídos de la solicitud completa.
                const full = await api<QuoteRequest>('GET', `quote-requests/${r.id}`).catch(() => r);
                setReplyTo({ requestId: r.id, to: r.fromEmail, name: r.contact || r.fromName, subject: r.subject, participants: full.participants ?? [] });
                setSending([p]);
              }
              return;
            }
            if (send) {
              navigate('/propuestas');
              setSending([p]);
            }
          }}
        />
      ) : (
      <>
      {pending ? (
        <form className="card form-section" onSubmit={publish}>
          <div className="form-section__head">
            <h2>Publicar «{pending.name}»</h2>
            <span className="mono">{formatSize(pending.size)}</span>
          </div>
          <div className="form-grid">
            <label className="field">
              <span className="field__label">URL de la propuesta</span>
              <span className="input">
                <span className="input__prefix">{host}/</span>
                <input name="slug" required minLength={3} maxLength={120} defaultValue={slugify(pending.name)} spellCheck={false} />
              </span>
            </label>
            <label className="field">
              <span className="field__label">Cliente o nota (solo para ti)</span>
              <span className="input">
                <input name="title" maxLength={200} placeholder="Acme S.A.S." />
              </span>
            </label>
          </div>
          <div className="actions actions--tight">
            <button className="btn btn--primary" disabled={busy}>
              {busy ? 'Publicando…' : 'Publicar propuesta'}
            </button>
            <button type="button" className="btn btn--outline" onClick={() => setPending(null)}>
              Cancelar
            </button>
          </div>
        </form>
      ) : (
        <div
          className={`drop${over ? ' is-over' : ''}`}
          role="button"
          tabIndex={0}
          onClick={() => input.current?.click()}
          onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
        >
          <strong>Arrastra la propuesta aquí</strong>
          <span>o haz clic para elegir un .html o un .zip</span>
          <input
            ref={input}
            type="file"
            accept={ACCEPT}
            hidden
            onChange={(e) => {
              choose(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
      )}

      <section className="section">
        <div className="section__head">
          <h2>Publicadas</h2>
          <div className="proposals-filters">
          {withClient.length > 0 && (
            <label className="proposals-client">
              <select value={byClient} onChange={(e) => setByClient(e.target.value)} aria-label="Filtrar por cliente">
                <option value="">Todos los clientes</option>
                {withClient.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.count})
                  </option>
                ))}
                {withoutClient > 0 && <option value="sin">Sin cliente ({withoutClient})</option>}
              </select>
            </label>
          )}
          <div className="segmented segmented--sm">
            <button className={filter === 'todas' ? 'is-active' : ''} onClick={() => setFilter('todas')}>
              Todas ({list.filter(inClient).length})
            </button>
            <button className={filter === 'pendientes' ? 'is-active' : ''} onClick={() => setFilter('pendientes')}>
              Sin aprobar ({list.filter((p) => !p.projects.length && inClient(p)).length})
            </button>
          </div>
          </div>
        </div>
        {rows.length ? (
          <div className="list">
            {rows.map((p) => (
              <ProposalItem
                key={p.id}
                p={p}
                onChange={(updated) => setData(list.map((x) => (x.id === updated.id ? updated : x)))}
                onRemove={(id) => setData(list.filter((x) => x.id !== id))}
                onReload={reload}
                selected={picked.includes(p.id)}
                onSelect={(on) => setPicked(on ? [...picked, p.id] : picked.filter((x) => x !== p.id))}
                onSend={() => setSending([p])}
                clients={clients.data ?? []}
              />
            ))}
          </div>
        ) : (
          <Empty>
            {byClient
              ? `No hay propuestas${filter === 'pendientes' ? ' sin aprobar' : ''} ${byClient === 'sin' ? 'sin cliente' : `de ${clientNames.get(Number(byClient)) ?? 'este cliente'}`}.`
              : filter === 'pendientes'
                ? 'No hay propuestas sin aprobar.'
                : 'Todavía no has publicado propuestas.'}
          </Empty>
        )}
      </section>
      </>
      )}

      {picked.length > 0 && (
        <div className="send-bar" role="region" aria-label="Propuestas seleccionadas">
          <span>
            <strong>{picked.length}</strong> {picked.length === 1 ? 'propuesta seleccionada' : 'propuestas seleccionadas'}
          </span>
          <span className="actions actions--tight">
            <button className="btn btn--outline btn--sm" onClick={() => setPicked([])}>
              Limpiar
            </button>
            <button className="btn btn--primary btn--sm" onClick={() => setSending(picked.map((id) => list.find((x) => x.id === id)).filter((x): x is ProposalRow => !!x))}>
              Enviar por correo
            </button>
          </span>
        </div>
      )}

      {sending && (
        <SendProposalsDialog
          proposals={sending}
          reply={replyTo ?? undefined}
          onSent={() => {
            setPicked([]);
            reload();
          }}
          onClose={() => {
            setSending(null);
            setReplyTo(null);
          }}
        />
      )}
    </>
  );
}
