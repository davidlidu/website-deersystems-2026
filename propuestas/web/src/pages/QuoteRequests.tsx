import { useEffect, useRef, useState } from 'react';
import { api, formatDateTime, timeAgo, useApi, useLocation } from '../lib';
import { Empty, ErrorBox, Loading, useAction, useToast } from '../ui';
import type { ProposalRow } from './Proposals';
import { EstimateBox, type Estimate, type TemplateData } from './ProposalTemplates';
import { pickFromDrive } from '../picker';
import { appendDictation, Dictate } from '../Dictate';
import { SendProposalsDialog, type ReplyTo } from './ProposalSend';

/**
 * Solicitudes de cotización que llegan a tu correo: Partners revisa la bandeja de Gmail cada 10 minutos y la IA marca
 * las que piden una propuesta. Desde aquí respondes con la propuesta en el mismo hilo del correo.
 */

export interface QuoteRequest {
  id: number;
  fromEmail: string;
  fromName: string;
  subject: string;
  receivedAt: string;
  snippet: string;
  company: string;
  contact: string;
  service: string;
  summary: string;
  requirements: string[];
  status: 'nueva' | 'en_proceso' | 'respondida' | 'descartada';
  proposalIds: number[];
  repliedAt: string | null;
  gmailUrl: string;
  knownClient: string | null;
  attachments: { name: string; mimeType: string; size: number }[];
  /** Los demás del hilo (Para y CC): al responder van con copia. */
  participants: { email: string; name: string }[];
  /** Archivos de tu Drive adjuntados a la solicitud (la IA los lee con el correo). */
  driveFiles: { id: string; name: string; mimeType: string; size: number }[];
  body?: string;
}

type Request = QuoteRequest;

/** Borrador que arma la IA a partir del correo (y qué adjuntos pudo leer). */
export interface RequestDraft {
  name: string;
  data: TemplateData;
  attachments?: { read: string[]; skipped: { name: string; reason: string }[] };
  /** Lo que costó generarla. */
  ai?: { model: string; costUsd: number; inputTokens: number; outputTokens: number };
}

interface Data {
  items: Request[];
  inbox: { enabled: boolean; canRead: boolean; connected: boolean; email: string | null; lastScanAt: string | null; lastError: string | null };
}

const STATUS: Record<Request['status'], string> = { nueva: 'Nueva', en_proceso: 'En proceso', respondida: 'Respondida', descartada: 'Descartada' };

export function QuoteRequests({
  proposals,
  onReplied,
  onCreate,
}: {
  proposals: ProposalRow[];
  onReplied: () => void;
  /** Crear la propuesta para la solicitud: con un borrador de la IA o eligiendo una plantilla (draft = null). */
  onCreate: (r: QuoteRequest, draft: RequestDraft | null) => void;
}) {
  const { data, error, loading, reload, setData } = useApi<Data>('quote-requests');
  const { query } = useLocation();
  const [open, setOpen] = useState<number | null>(Number(query.get('solicitud')) || null);
  const [body, setBody] = useState<Record<number, string>>({});
  const [filter, setFilter] = useState<'abiertas' | 'todas'>('abiertas');
  const [choosing, setChoosing] = useState<Request | null>(null);
  const [creating, setCreating] = useState<Request | null>(null);
  const [replying, setReplying] = useState<{ r: Request; proposals: ProposalRow[] } | null>(null);
  const { busy, run } = useAction();
  const toast = useToast();

  useEffect(() => {
    if (!open || body[open] !== undefined) return;
    api<Request>('GET', `quote-requests/${open}`)
      .then((r) => setBody((b) => ({ ...b, [open]: r.body ?? '' })))
      .catch(() => {});
  }, [open, body]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const d = data!;
  const rows = d.items.filter((r) => filter === 'todas' || r.status === 'nueva' || r.status === 'en_proceso');
  const setStatus = (r: Request, status: Request['status']) =>
    run(async () => {
      const u = await api<Request>('PATCH', `quote-requests/${r.id}`, { status });
      setData({ ...d, items: d.items.map((x) => (x.id === r.id ? u : x)) });
    });

  return (
    <>
      <div className="push-card">
        <div>
          <strong>Tu correo{d.inbox.email ? ` (${d.inbox.email})` : ''}</strong>
          <p className="hint">
            {!d.inbox.connected
              ? 'Conecta Google en Configuración para que Partners revise tu correo.'
              : !d.inbox.canRead
                ? 'Falta el permiso para leer Gmail: ve a Configuración → Google y correo, vuelve a conectar Google y acepta todos los permisos.'
                : d.inbox.enabled
                  ? `Se revisa cada 10 minutos (lo nuevo de la bandeja principal, sin promociones ni notificaciones). ${d.inbox.lastScanAt ? `Última revisión: ${timeAgo(d.inbox.lastScanAt)}.` : ''}`
                  : 'La revisión automática está apagada.'}
            {d.inbox.lastError ? ` · Último error: ${d.inbox.lastError}` : ''}
          </p>
        </div>
        {d.inbox.canRead && (
          <span className="actions actions--tight">
            <button
              className="btn btn--outline btn--sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await api<{ checked: number; found: number }>('POST', 'quote-requests/scan');
                  toast(r.found ? `${r.found} solicitud(es) nueva(s).` : r.checked ? `Revisados ${r.checked} correos: ninguna solicitud nueva.` : 'No hay correos nuevos.');
                  reload();
                })
              }
            >
              {busy ? 'Revisando…' : 'Revisar ahora'}
            </button>
            <label className="check">
              <input
                type="checkbox"
                checked={d.inbox.enabled}
                onChange={(e) =>
                  run(async () => {
                    await api('PUT', 'inbox/settings', { enabled: e.target.checked });
                    reload();
                  })
                }
              />{' '}
              Revisar automáticamente
            </label>
          </span>
        )}
      </div>

      <section className="section">
        <div className="section__head">
          <h2>Solicitudes de cotización</h2>
          <div className="segmented segmented--sm">
            <button className={filter === 'abiertas' ? 'is-active' : ''} onClick={() => setFilter('abiertas')}>
              Por atender ({d.items.filter((r) => r.status === 'nueva' || r.status === 'en_proceso').length})
            </button>
            <button className={filter === 'todas' ? 'is-active' : ''} onClick={() => setFilter('todas')}>
              Todas ({d.items.length})
            </button>
          </div>
        </div>
        {rows.length ? (
          <div className="list">
            {rows.map((r) => (
              <article key={r.id} className={`item card qreq${r.status === 'nueva' ? ' is-new' : ''}`}>
                <div className="qreq__main">
                  <div className="item__title">
                    {r.company || r.fromName || r.fromEmail}
                    <span className={`tag${r.status === 'nueva' ? ' tag--warn' : r.status === 'respondida' ? ' tag--activo' : ''}`}>{STATUS[r.status]}</span>
                    {r.knownClient && <span className="tag">Cliente: {r.knownClient}</span>}
                  </div>
                  <div className="tpl__sub">
                    {r.service ? <strong>{r.service}</strong> : null}
                    {r.service ? ' · ' : ''}
                    {r.contact || r.fromName} &lt;{r.fromEmail}&gt;
                  </div>
                  {r.summary && <p className="qreq__summary">{r.summary}</p>}
                  {r.requirements.length > 0 && (
                    <ul className="qreq__reqs">
                      {r.requirements.slice(0, open === r.id ? 12 : 4).map((x, i) => (
                        <li key={i}>{x}</li>
                      ))}
                      {open !== r.id && r.requirements.length > 4 && <li className="hint">+ {r.requirements.length - 4} más</li>}
                    </ul>
                  )}
                  {r.attachments.length > 0 && (
                    <div className="qreq__files">
                      📎 {r.attachments.map((a) => a.name).join(' · ')}
                    </div>
                  )}
                  <div className="item__meta">
                    <span>«{r.subject}»</span>
                    <span>{formatDateTime(r.receivedAt)}</span>
                    {r.repliedAt && <span>Respondida {formatDateTime(r.repliedAt)}</span>}
                  </div>
                  {open === r.id && (
                    <pre className="qreq__body">{body[r.id] === undefined ? 'Cargando el correo…' : body[r.id] || r.snippet}</pre>
                  )}
                </div>
                <div className="item__actions tpl-actions">
                  <button className="btn btn--primary btn--sm" disabled={busy || !proposals.length} title={proposals.length ? '' : 'Primero publica la propuesta'} onClick={() => setChoosing(r)}>
                    Responder con propuesta
                  </button>
                  <button className="btn btn--outline btn--sm" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    {open === r.id ? 'Ocultar correo' : 'Ver correo'}
                  </button>
                  <button className="btn btn--outline btn--sm" onClick={() => setCreating(r)}>
                    ✨ Crear propuesta
                  </button>
                  <a className="btn btn--outline btn--sm" href={r.gmailUrl} target="_blank" rel="noopener">
                    Abrir en Gmail
                  </a>
                  {r.status === 'nueva' && (
                    <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => setStatus(r, 'en_proceso')}>
                      En proceso
                    </button>
                  )}
                  {r.status !== 'descartada' ? (
                    <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => setStatus(r, 'descartada')}>
                      Descartar
                    </button>
                  ) : (
                    <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => setStatus(r, 'nueva')}>
                      Reabrir
                    </button>
                  )}
                  <button
                    className="btn btn--outline btn--sm"
                    disabled={busy}
                    title="La IA se equivocó: no es una solicitud de cotización"
                    onClick={() =>
                      run(async () => {
                        await api('PATCH', `quote-requests/${r.id}`, { notQuote: true });
                        setData({ ...d, items: d.items.filter((x) => x.id !== r.id) });
                      })
                    }
                  >
                    No es cotización
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <Empty>{filter === 'abiertas' ? 'No hay solicitudes por atender.' : 'Todavía no ha llegado ninguna solicitud de cotización.'}</Empty>
        )}
      </section>

      {creating && (
        <CreateProposal
          request={creating}
          onClose={() => setCreating(null)}
          onDone={(draft) => {
            const r = creating;
            setCreating(null);
            onCreate(r, draft);
          }}
        />
      )}
      {choosing && (
        <ChooseProposals
          request={choosing}
          proposals={proposals}
          onClose={() => setChoosing(null)}
          onChosen={(list) => {
            const r = choosing;
            setChoosing(null);
            // Se lee la solicitud completa: trae los participantes del hilo (en solicitudes de antes, los busca en Gmail).
            api<Request>('GET', `quote-requests/${r.id}`)
              .then((full) => setReplying({ r: { ...r, participants: full.participants ?? [] }, proposals: list }))
              .catch(() => setReplying({ r, proposals: list }));
          }}
        />
      )}
      {replying && (
        <SendProposalsDialog
          proposals={replying.proposals}
          reply={{ requestId: replying.r.id, to: replying.r.fromEmail, name: replying.r.contact || replying.r.fromName, subject: replying.r.subject, participants: replying.r.participants } satisfies ReplyTo}
          onSent={() => {
            reload();
            onReplied();
          }}
          onClose={() => setReplying(null)}
        />
      )}
    </>
  );
}

/**
 * Crear la propuesta para una solicitud: la IA la arma con el correo completo y sus adjuntos (PDF, imágenes, Word,
 * Excel, PowerPoint), o eliges una plantilla. En ambos casos la revisas antes de publicarla.
 */
function CreateProposal({ request, onClose, onDone }: { request: Request; onClose: () => void; onDone: (draft: RequestDraft | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [notes, setNotes] = useState('');
  const [estimate, setEstimate] = useState<{ estimate: Estimate; attachments: { read: string[]; skipped: { name: string; reason: string }[] } } | null>(null);
  const { busy, run } = useAction();
  useEffect(() => ref.current?.showModal(), []);
  const [drive, setDrive] = useState(request.driveFiles ?? []);
  const files = request.attachments;
  const toast = useToast();
  const addFromDrive = () =>
    run(async () => {
      const picked = await pickFromDrive();
      if (!picked.length) return;
      const r = await api<Request>('POST', `quote-requests/${request.id}/drive`, { add: picked.map((f) => f.id) });
      setDrive(r.driveFiles);
      setEstimate(null);
      toast(`${picked.length} archivo(s) de Drive adjuntado(s).`);
    });
  const removeDrive = (fid: string) =>
    run(async () => {
      const r = await api<Request>('POST', `quote-requests/${request.id}/drive`, { remove: fid });
      setDrive(r.driveFiles);
      setEstimate(null);
    });
  return (
    <dialog ref={ref} className="modal" onClose={onClose} onClick={(e) => e.target === e.currentTarget && !busy && ref.current?.close()}>
      <div className="modal__in">
        <header className="modal__head">
          <h2>Crear la propuesta para {request.company || request.fromName || request.fromEmail}</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar" disabled={busy}>
            ✕
          </button>
        </header>

        <div className="qcreate">
          <section className="qcreate__opt">
            <strong>✨ Generarla con IA desde el correo</strong>
            <p className="hint">
              La IA lee el correo completo{files.length ? ' y sus adjuntos' : ''} y arma la propuesta como el Cotizador 2026: las actividades con sus horas
              (las del correo, tal cual), las fases del cronograma y el valor (horas × tu tarifa). Antes de generarla ves cuánto cuesta.
            </p>
            {(files.length > 0 || drive.length > 0) && (
              <ul className="qreq__reqs">
                {files.map((a, i) => (
                  <li key={i}>
                    📎 {a.name} <span className="hint">({Math.max(1, Math.round(a.size / 1024))} KB)</span>
                  </li>
                ))}
                {drive.map((f) => (
                  <li key={f.id}>
                    📁 {f.name} <span className="hint">(Drive)</span>{' '}
                    <button type="button" className="linklike" disabled={busy} onClick={() => removeDrive(f.id)}>
                      quitar
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" className="btn btn--outline btn--xs" disabled={busy} onClick={addFromDrive}>
              📁 Adjuntar desde Drive
            </button>
            <p className="hint">
              ¿El cliente compartió un enlace de Drive (un diseño, un brief, una hoja)? Elígelo aquí: la IA no abre enlaces, pero sí lee lo que adjuntes.
            </p>
            <label className="field field--wide">
              <span className="field__label">Indicaciones para la IA (opcional)</span>
              <span className="input">
                <textarea
                  rows={3}
                  value={notes}
                  maxLength={4000}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    setEstimate(null);
                  }}
                  placeholder="Ej.: setup $1.500.000 pago único, soporte $200.000 al mes opcional, entrega en 6 semanas. Cotiza en USD."
                />
              </span>
            </label>
            <Dictate
              disabled={busy}
              onText={(said) => {
                setNotes((t) => appendDictation(t, said));
                setEstimate(null);
              }}
            />
            {estimate ? (
              <>
                {estimate.attachments.skipped.length > 0 && (
                  <p className="hint">No se leerán: {estimate.attachments.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.</p>
                )}
                <EstimateBox
                  estimate={estimate.estimate}
                  busy={busy}
                  onBack={() => setEstimate(null)}
                  onApprove={() => run(async () => onDone(await api<RequestDraft>('POST', `quote-requests/${request.id}/draft`, { notes })))}
                />
              </>
            ) : (
              <button
                className="btn btn--primary btn--sm"
                disabled={busy}
                onClick={() => run(async () => setEstimate(await api('POST', `quote-requests/${request.id}/estimate`, { notes })))}
              >
                {busy ? 'Leyendo el correo y los adjuntos…' : 'Ver costo y generar con IA'}
              </button>
            )}
          </section>

          <section className="qcreate__opt">
            <strong>Usar una plantilla</strong>
            <p className="hint">Elige una de tus plantillas: se publica con sus valores y preparada para esta empresa.</p>
            <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => onDone(null)}>
              Elegir plantilla
            </button>
          </section>
        </div>
      </div>
    </dialog>
  );
}

/** Elegir la(s) propuesta(s) publicadas con las que se responde (las más recientes primero). */
function ChooseProposals({ request, proposals, onClose, onChosen }: { request: Request; proposals: ProposalRow[]; onClose: () => void; onChosen: (p: ProposalRow[]) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [picked, setPicked] = useState<number[]>([]);
  useEffect(() => ref.current?.showModal(), []);
  const list = proposals.filter((p) => p.active);
  return (
    <dialog ref={ref} className="modal" onClose={onClose} onClick={(e) => e.target === e.currentTarget && ref.current?.close()}>
      <div className="modal__in">
        <header className="modal__head">
          <h2>¿Con qué propuesta respondes a {request.company || request.fromName || request.fromEmail}?</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
            ✕
          </button>
        </header>
        <p className="hint">Elige una o varias propuestas publicadas. Si aún no la tienes, créala desde una plantilla o súbela y vuelve aquí.</p>
        <div className="mail-pick">
          {list.map((p) => (
            <label key={p.id} className="check">
              <input type="checkbox" checked={picked.includes(p.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />
              <span>
                <strong>{p.title || p.slug}</strong>
                <small>
                  {p.url.replace(/^https?:\/\//, '')} · actualizada {formatDateTime(p.updatedAt)}
                </small>
              </span>
            </label>
          ))}
        </div>
        <div className="actions actions--tight">
          <button className="btn btn--primary btn--sm" disabled={!picked.length} onClick={() => onChosen(list.filter((p) => picked.includes(p.id)))}>
            Continuar
          </button>
        </div>
      </div>
    </dialog>
  );
}
