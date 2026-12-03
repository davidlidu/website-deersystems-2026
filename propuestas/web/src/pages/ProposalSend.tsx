import { useEffect, useRef, useState } from 'react';
import { api, useApi } from '../lib';
import { pickFromDrive } from '../picker';
import { Loading, useAction, useToast } from '../ui';
import type { ProposalRow } from './Proposals';

interface ClientLite {
  id: number;
  name: string;
  contact_name: string;
  email: string | null;
}

/**
 * Documento de soporte: del computador (base64), de Drive (Partners lo descarga al enviar) o un enlace pegado.
 * Los archivos van adjuntos o, con `link`, publicados en una página y enviados como enlace (p. ej. un reporte en HTML).
 */
interface Support {
  name: string;
  size?: number;
  mime?: string;
  data?: string;
  driveId?: string;
  /** De la documentación del cliente (pestaña «Documentación»). */
  clientDocId?: number;
  url?: string;
  link?: boolean;
}

interface ClientPeople {
  name: string;
  email: string | null;
  contact_name: string | null;
  extraEmails?: { email: string; label: string }[];
  accounts?: { name: string; email: string }[];
}

interface ClientDoc {
  id: number;
  name: string;
  mime: string;
  size: number;
  category: string;
  projectName: string | null;
}

/** Un HTML adjunto no se ve bien en el correo: por defecto va como enlace. */
const isHtml = (name: string) => /\.html?$/i.test(name);

const MAX_SUPPORT = 18 * 1024 * 1024;
const toBase64 = (f: Blob) =>
  new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] ?? '');
    r.onerror = () => fail(new Error('No se pudo leer el archivo.'));
    r.readAsDataURL(f);
  });
const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

interface Item {
  id: number;
  title: string;
  note: string;
  active: boolean;
}

const defaultMessage = (many: boolean, reply = false) =>
  [
    `${reply ? 'Gracias por escribirnos y por contarnos lo que necesitas. Con base en tu solicitud, preparamos' : 'Gracias por tu tiempo y por contarnos lo que necesitas. Con base en lo que hablamos, preparamos'} ${
      many ? 'estas propuestas para tu empresa: cada una es una opción para que elijas la que mejor se ajuste a tu momento y presupuesto' : 'esta propuesta para tu empresa'
    }.`,
    `En ${many ? 'cada una' : 'ella'} encuentras el alcance, los tiempos y la inversión. Si te sirve, la revisamos juntos en una llamada corta.`,
  ].join('\n\n');

/**
 * Enviar una o varias propuestas por correo en un solo mensaje comercial. Cada propuesta lleva su nombre
 * (lo que verá el cliente) y una nota opcional; la vista previa muestra el correo tal cual le llegará.
 */
/** Responder una solicitud de cotización que llegó al correo: sale en el mismo hilo de Gmail. */
export interface ReplyTo {
  requestId: number;
  to: string;
  name: string;
  subject: string;
  /** Los demás del hilo (Para y CC del correo): van con copia, marcados por defecto. */
  participants?: { email: string; name: string }[];
}

export function SendProposalsDialog({ proposals, onSent, onClose, reply }: { proposals: ProposalRow[]; onSent: () => void; onClose: () => void; reply?: ReplyTo }) {
  const ref = useRef<HTMLDialogElement>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const clients = useApi<ClientLite[]>('clients');
  const many = proposals.length > 1;
  const [to, setTo] = useState(reply?.to ?? '');
  const [name, setName] = useState(reply?.name ?? '');
  const [cc, setCc] = useState<string[]>(reply?.participants?.map((p) => p.email) ?? []);
  // Más personas con copia, escritas a mano (además de las del hilo).
  const [ccText, setCcText] = useState('');
  const emails = (s: string) => s.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const allCc = [...new Set([...cc, ...emails(ccText)])];
  const [subject, setSubject] = useState(
    reply ? (/^re:/i.test(reply.subject) ? reply.subject : `Re: ${reply.subject}`) : many ? `${proposals.length} propuestas de DeerSystems para tu empresa` : `Tu propuesta: ${proposals[0].title || proposals[0].slug}`,
  );
  const [message, setMessage] = useState(defaultMessage(many, !!reply));
  const [items, setItems] = useState<Item[]>(proposals.map((p) => ({ id: p.id, title: p.title || p.slug, note: '', active: p.active })));
  const [preview, setPreview] = useState<string | null>(null);
  const [support, setSupport] = useState<Support[]>([]);
  // Propuestas ligadas a un cliente: se puede elegir de su documentación.
  const linked = [...new Map(proposals.filter((p) => p.client).map((p) => [p.client!.id, p.client!])).values()];
  const [docsOf, setDocsOf] = useState<{ client: { id: number; name: string }; docs: ClientDoc[] } | null>(null);
  // Las personas de esos clientes (contacto, otros correos y cuentas del portal), para sumarlas con un clic.
  const [people, setPeople] = useState<{ name: string; email: string }[]>([]);
  useEffect(() => {
    if (!linked.length) return;
    void Promise.all(linked.map((c) => api<ClientPeople>('GET', `clients/${c.id}`).catch(() => null))).then((list) => {
      const out = new Map<string, { name: string; email: string }>();
      for (const c of list) {
        if (!c) continue;
        const add = (email: string | null | undefined, name: string) => {
          const e = email?.trim().toLowerCase();
          if (e && !out.has(e)) out.set(e, { name, email: e });
        };
        add(c.email, c.contact_name || c.name);
        for (const a of c.accounts ?? []) add(a.email, a.name || c.name);
        for (const x of c.extraEmails ?? []) add(x.email, x.label || c.name);
      }
      setPeople([...out.values()]);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const inTo = (e: string) => emails(to).includes(e);
  const inCc = (e: string) => allCc.includes(e);
  const toggleTo = (e: string) => pickTo(inTo(e) ? emails(to).filter((x) => x !== e).join(', ') : [...emails(to), e].join(', '));
  const toggleCc = (e: string) => {
    if (cc.includes(e)) setCc(cc.filter((x) => x !== e));
    setCcText(inCc(e) ? emails(ccText).filter((x) => x !== e).join(', ') : [...emails(ccText), e].join(', '));
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();
  const toast = useToast();

  useEffect(() => {
    ref.current?.showModal();
    toInput.current?.focus();
  }, []);

  const payload = () => ({
    to,
    cc: allCc,
    name,
    subject,
    message,
    requestId: reply?.requestId ?? null,
    items: items.map(({ id, title, note }) => ({ id, title, note })),
    support: support.map(({ name, mime, data, driveId, clientDocId, url, link }) => ({ name, mime, data, driveId, clientDocId, url, link })),
  });
  const localSize = support.reduce((n, s) => n + (s.size ?? 0), 0);

  const addFiles = (files: File[]) =>
    run(async () => {
      let next = [...support];
      for (const f of files) {
        if (next.reduce((n, s) => n + (s.size ?? 0), 0) + f.size > MAX_SUPPORT) {
          toast(`«${f.name}» no cabe: los archivos del computador pueden pesar hasta 18 MB en total. Comparte su enlace con «🔗 Pegar enlace».`, true);
          continue;
        }
        next = [...next.filter((s) => s.name !== f.name), { name: f.name, size: f.size, mime: f.type || 'application/octet-stream', data: await toBase64(f), link: isHtml(f.name) }];
      }
      setSupport(next.slice(0, 8));
    });

  const addFromDrive = () =>
    run(async () => {
      const picked = await pickFromDrive();
      setSupport([...support, ...picked.filter((p) => !support.some((s) => s.driveId === p.id)).map((p) => ({ name: p.name, driveId: p.id, link: isHtml(p.name) }))].slice(0, 8));
    });

  const openClientDocs = (client: { id: number; name: string }) =>
    run(async () => setDocsOf({ client, docs: await api<ClientDoc[]>('GET', `clients/${client.id}/documents`) }));

  const addLink = () => {
    const url = prompt('Pega el enlace del documento (https://…)')?.trim();
    if (!url) return;
    if (!/^https?:\/\/\S+$/i.test(url)) return toast('El enlace debe empezar por https://', true);
    const name = prompt('¿Cómo se llama? Es el texto del botón en el correo.', 'Ver la investigación')?.trim();
    setSupport([...support, { name: name || url.replace(/^https?:\/\//, '').slice(0, 80), url }].slice(0, 8));
  };
  const paused = items.filter((i) => !i.active);

  // Al elegir el correo de un cliente conocido, el saludo usa su contacto.
  const pickTo = (value: string) => {
    setTo(value);
    const last = value.split(/[,;\s]+/).filter(Boolean).at(-1)?.toLowerCase();
    const c = clients.data?.find((x) => x.email?.toLowerCase() === last);
    if (c && !name) setName(c.contact_name || c.name);
  };

  const showPreview = () =>
    run(async () => {
      const r = await api<{ html: string }>('POST', 'proposals/send/preview', payload());
      setPreview(r.html);
    });

  const send = () =>
    run(async () => {
      const r = await api<{ to: string[] }>('POST', 'proposals/send', payload());
      toast(`${many ? `${items.length} propuestas enviadas` : 'Propuesta enviada'} a ${r.to.join(', ')}${reply ? ', en el mismo hilo del correo' : ''}${support.length ? `, con ${support.length} ${support.length === 1 ? 'documento' : 'documentos'} de soporte` : ''}.`);
      onSent();
      ref.current?.close();
    });

  const move = (i: number, d: -1 | 1) => {
    const next = [...items];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    setItems(next);
  };

  return (
    <dialog
      ref={ref}
      className="modal modal--send"
      aria-labelledby="send-proposals-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) ref.current?.close();
      }}
    >
      <div className="modal__in">
        <header className="modal__head">
          <h2 id="send-proposals-title">{reply ? 'Responder la solicitud con la propuesta' : many ? `Enviar ${items.length} propuestas por correo` : 'Enviar la propuesta por correo'}</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
            ✕
          </button>
        </header>

        {preview ? (
          <>
            <div className="mail-accordion__meta">
              <span>
                <small>Para</small>
                {to || '—'}
              </span>
              {allCc.length > 0 && (
                <span>
                  <small>CC</small>
                  {allCc.join(', ')}
                </span>
              )}
              <span>
                <small>Asunto</small>
                {subject}
              </span>
            </div>
            {support.some((s) => !s.url && !s.link) && (
              <p className="hint">
                📎 Adjuntos:{' '}
                {support
                  .filter((s) => !s.url && !s.link)
                  .map((s) => s.name)
                  .join(' · ')}
              </p>
            )}
            {support.some((s) => !s.url && s.link) && (
              <p className="hint">
                🔗 Se publican como enlace al enviar:{' '}
                {support
                  .filter((s) => !s.url && s.link)
                  .map((s) => s.name)
                  .join(' · ')}
              </p>
            )}
            {/* sandbox sin permisos: el HTML del correo no puede ejecutar nada en el portal. */}
            <iframe className="mail-preview" sandbox="" srcDoc={preview} title="Vista previa del correo de propuestas" />
            <div className="actions actions--tight">
              <button className="btn btn--primary btn--sm" disabled={busy || !to.trim() || !!paused.length} onClick={send}>
                {busy ? 'Enviando…' : 'Enviar'}
              </button>
              <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => setPreview(null)}>
                ← Editar
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="form-grid">
              <label className="field">
                <span className="field__label">Para</span>
                <span className="input">
                  <input
                    type="text"
                    list="send-proposals-clients"
                    ref={toInput}
                    value={to}
                    placeholder="cliente@empresa.com, otro@empresa.com"
                    onChange={(e) => pickTo(e.target.value)}
                  />
                </span>
                <datalist id="send-proposals-clients">
                  {(clients.data ?? [])
                    .filter((c) => c.email)
                    .map((c) => (
                      <option key={c.id} value={c.email!}>
                        {c.contact_name ? `${c.contact_name} · ${c.name}` : c.name}
                      </option>
                    ))}
                </datalist>
                <small className="hint">Para varias personas, sepáralas con coma.</small>
              </label>
              <label className="field">
                <span className="field__label">Con copia (CC)</span>
                <span className="input">
                  <input type="text" list="send-proposals-clients" value={ccText} placeholder="gerencia@empresa.com, socio@empresa.com" onChange={(e) => setCcText(e.target.value)} />
                </span>
              </label>
              {people.length > 0 && (
                <div className="field field--wide">
                  <span className="field__label">Personas de {linked.map((c) => c.name).join(' y ')}</span>
                  <div className="send-people">
                    {people.map((p) => (
                      <span key={p.email} className={`send-people__chip${inTo(p.email) || inCc(p.email) ? ' is-on' : ''}`} title={p.email}>
                        <span>
                          {p.name} <small>{p.email}</small>
                        </span>
                        <button type="button" className={inTo(p.email) ? 'is-on' : ''} onClick={() => toggleTo(p.email)}>
                          Para
                        </button>
                        <button type="button" className={inCc(p.email) ? 'is-on' : ''} onClick={() => toggleCc(p.email)}>
                          CC
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {!!reply?.participants?.length && (
                <div className="field field--wide">
                  <span className="field__label">
                    Con copia: los demás del correo ({cc.length} de {reply.participants.length})
                    <button
                      type="button"
                      className="linklike"
                      onClick={() => setCc(cc.length === reply.participants!.length ? [] : reply.participants!.map((p) => p.email))}
                    >
                      {cc.length === reply.participants.length ? 'Quitar todos' : 'Responder a todos'}
                    </button>
                  </span>
                  <div className="mail-cc">
                    {reply.participants.map((p) => (
                      <label key={p.email} className="check">
                        <input
                          type="checkbox"
                          checked={cc.includes(p.email)}
                          onChange={(e) => setCc(e.target.checked ? [...cc, p.email] : cc.filter((x) => x !== p.email))}
                        />{' '}
                        {p.name ? `${p.name} <${p.email}>` : p.email}
                      </label>
                    ))}
                  </div>
                </div>
              )}
              <label className="field">
                <span className="field__label">Nombre para el saludo</span>
                <span className="input">
                  <input value={name} maxLength={120} placeholder="Ej.: Alejandro (vacío = «Hola:»)" onChange={(e) => setName(e.target.value)} />
                </span>
              </label>
            </div>
            <label className="field">
              <span className="field__label">Asunto</span>
              <span className="input">
                <input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
              </span>
            </label>
            <label className="field">
              <span className="field__label">Mensaje</span>
              <textarea rows={5} value={message} maxLength={4000} onChange={(e) => setMessage(e.target.value)} />
            </label>

            <div className="send-items">
              <span className="field__label">{many ? 'Propuestas (en este orden)' : 'Propuesta'}</span>
              {items.map((it, i) => (
                <div key={it.id} className={`send-item${it.active ? '' : ' is-paused'}`}>
                  <span className="send-item__num mono">{String(i + 1).padStart(2, '0')}</span>
                  <div className="send-item__fields">
                    <span className="input">
                      <input
                        value={it.title}
                        maxLength={160}
                        aria-label="Nombre que verá el cliente"
                        onChange={(e) => setItems(items.map((x) => (x.id === it.id ? { ...x, title: e.target.value } : x)))}
                      />
                    </span>
                    <span className="input">
                      <input
                        value={it.note}
                        maxLength={600}
                        placeholder="Nota corta opcional: qué incluye o para quién es esta opción"
                        aria-label="Nota de la propuesta"
                        onChange={(e) => setItems(items.map((x) => (x.id === it.id ? { ...x, note: e.target.value } : x)))}
                      />
                    </span>
                    {!it.active && <small className="send-item__warn">Está pausada: actívala antes de enviarla o el cliente verá un 404.</small>}
                  </div>
                  {many && (
                    <span className="send-item__order">
                      <button className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Subir" title="Subir">
                        ↑
                      </button>
                      <button className="icon-btn" disabled={i === items.length - 1} onClick={() => move(i, 1)} aria-label="Bajar" title="Bajar">
                        ↓
                      </button>
                      <button
                        className="icon-btn icon-btn--danger"
                        onClick={() => (items.length > 1 ? setItems(items.filter((x) => x.id !== it.id)) : undefined)}
                        aria-label="Quitar del envío"
                        title="Quitar del envío"
                      >
                        ✕
                      </button>
                    </span>
                  )}
                </div>
              ))}
            </div>

            <div className="send-support">
              <span className="field__label">Documentos de soporte (opcional)</span>
              <p className="hint">
                Una investigación, un caso de éxito, una ficha técnica… lo que respalde la propuesta. Cada archivo va <strong>adjunto</strong> o como{' '}
                <strong>enlace</strong>: se publica en una página propia (ideal para reportes animados en HTML) y el correo lleva el botón. También puedes pegar un
                enlace. Los Documentos, Hojas y Presentaciones de Google van en PDF.
              </p>
              {support.length > 0 && (
                <ul className="send-support__list">
                  {support.map((s) => (
                    <li key={s.url ?? s.driveId ?? (s.clientDocId ? `doc-${s.clientDocId}` : s.name)}>
                      {s.url || (s.link && !s.driveId && !s.clientDocId) ? '🔗' : s.driveId ? '📁' : s.clientDocId ? '📂' : '📎'} {s.name}{' '}
                      <span className="hint">({s.url ? s.url.replace(/^https?:\/\//, '').slice(0, 50) : s.driveId ? 'Drive' : s.clientDocId ? 'Documentación del cliente' : kb(s.size ?? 0)})</span>{' '}
                      {!s.url && (
                        <span className="segmented segmented--xs" role="group" aria-label={`Cómo enviar ${s.name}`}>
                          <button type="button" className={s.link ? '' : 'is-active'} onClick={() => setSupport(support.map((x) => (x === s ? { ...x, link: false } : x)))}>
                            Adjunto
                          </button>
                          <button type="button" className={s.link ? 'is-active' : ''} onClick={() => setSupport(support.map((x) => (x === s ? { ...x, link: true } : x)))}>
                            Enlace
                          </button>
                        </span>
                      )}{' '}
                      <button type="button" className="linklike" disabled={busy} onClick={() => setSupport(support.filter((x) => x !== s))}>
                        quitar
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="actions actions--tight">
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    const files = [...(e.target.files ?? [])];
                    e.target.value = '';
                    addFiles(files);
                  }}
                />
                <button type="button" className="btn btn--outline btn--xs" disabled={busy || support.length >= 8} onClick={() => fileInput.current?.click()}>
                  📎 Adjuntar archivo
                </button>
                <button type="button" className="btn btn--outline btn--xs" disabled={busy || support.length >= 8} onClick={addFromDrive}>
                  📁 Desde Drive
                </button>
                <button type="button" className="btn btn--outline btn--xs" disabled={busy || support.length >= 8} onClick={addLink}>
                  🔗 Pegar enlace
                </button>
                {linked.map((c) => (
                  <button key={c.id} type="button" className="btn btn--outline btn--xs" disabled={busy || support.length >= 8} onClick={() => openClientDocs(c)}>
                    📂 Documentación de {c.name}
                  </button>
                ))}
                {localSize > 0 && <span className="hint">{kb(localSize)} del computador</span>}
              </div>
              {docsOf && (
                <div className="send-support__docs">
                  <span className="field__label">
                    Documentación de {docsOf.client.name}{' '}
                    <button type="button" className="linklike" onClick={() => setDocsOf(null)}>
                      cerrar
                    </button>
                  </span>
                  {docsOf.docs.length ? (
                    docsOf.docs.map((d) => {
                      const on = support.some((s) => s.clientDocId === d.id);
                      return (
                        <label key={d.id} className="check">
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!on && support.length >= 8}
                            onChange={() =>
                              setSupport(on ? support.filter((s) => s.clientDocId !== d.id) : [...support, { name: d.name, clientDocId: d.id, link: isHtml(d.name) }])
                            }
                          />{' '}
                          {d.name}
                          <small className="hint">
                            {' '}
                            · {d.projectName ?? 'General'} · {kb(d.size)}
                          </small>
                        </label>
                      );
                    })
                  ) : (
                    <p className="hint">Este cliente aún no tiene documentos en su pestaña «Documentación».</p>
                  )}
                </div>
              )}
            </div>

            <div className="actions actions--tight">
              <button className="btn btn--primary btn--sm" disabled={busy || !to.trim() || !!paused.length} onClick={showPreview}>
                {busy ? 'Preparando…' : 'Ver el correo y enviar'}
              </button>
              <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => ref.current?.close()}>
                Cancelar
              </button>
              {clients.loading && <Loading />}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
