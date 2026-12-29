import { useEffect, useRef, useState } from 'react';
import { api, cancelledMeetingsNote, formatDateTime, formatSize, upcomingMeetingsWarning, upload, useApi, type CancelledMeetings, type UpcomingMeeting } from '../../lib';
import { Link, useAction, useToast } from '../../ui';

/**
 * Cierre del proyecto (solo tú): al llegar al 100 % aparece el aviso para enviar el correo de cierre con una encuesta
 * de satisfacción. Las preguntas dependen de la modalidad del proyecto (sitio web, software, IA, marketing, migración,
 * soporte, proyecto compartido), que se detecta sola y puedes ajustar.
 */

type Modality = 'web' | 'software' | 'ia' | 'marketing' | 'migracion' | 'soporte' | 'compartido' | 'general';

interface ClosingData {
  eligible: boolean;
  /** Las que se cancelan si lo marcas como finalizado. */
  upcomingMeetings: UpcomingMeeting[];
  progress: { total: number; done: number; percent: number };
  status: string;
  sent: {
    at: string;
    to: string[];
    modalities: Modality[];
    survey: { status: string; submittedAt: string | null; url: string };
    annexes: { name: string; url: string }[];
  } | null;
  modalities: { key: Modality; label: string; hint: string }[];
  detected: Modality[];
  questions: Record<Modality, string[]>;
  core: string[];
  to: string[];
  /** Las cuentas con acceso al proyecto y el correo del cliente, para elegir a quién va. */
  recipients: { email: string; name: string; hint: string }[];
  subject: string;
  message: string;
  annexes: Annex[];
}

/** Documento del proyecto que puede ir anexo al cierre (con enlace público, sin iniciar sesión). */
interface Annex {
  /** «att-N» (Documentación del proyecto) o «doc-N» (documentos del cliente). */
  key: string;
  id: number;
  where: string;
  page?: boolean;
  name: string;
  mime: string;
  size: number;
  createdAt: string;
  shared: boolean;
  publicUrl: string | null;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const splitEmails = (s: string) => s.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);

const SURVEY: Record<string, string> = { pendiente: 'sin responder', en_progreso: 'la está respondiendo', enviado: 'respondida' };

export function ProjectClosing({ projectId, clientId, percent, onChanged }: { projectId: number; clientId: number; percent: number; onChanged: () => void }) {
  const { data, reload } = useApi<ClosingData>(percent === 100 ? `projects/${projectId}/closing` : null);
  const [open, setOpen] = useState(false);
  if (percent !== 100 || !data?.eligible) return null;
  const s = data.sent;
  return (
    <div className={`closing-banner${s ? ' is-sent' : ''}`}>
      <span>
        {s ? (
          <>
            <strong>Cierre enviado</strong> el {formatDateTime(s.at)} a {s.to.join(', ')}. Encuesta de satisfacción:{' '}
            <strong>{SURVEY[s.survey.status] ?? s.survey.status}</strong>
            {s.survey.status === 'enviado' && (
              <>
                {' '}
                · <Link to={`/clientes/${clientId}`}>ver las respuestas en el cliente</Link>
              </>
            )}
            .
            {s.annexes.length > 0 && (
              <>
                {' '}
                Anexos:{' '}
                {s.annexes.map((x, i) => (
                  <span key={x.url}>
                    {i > 0 && ', '}
                    <a href={x.url} target="_blank" rel="noopener noreferrer">
                      {x.name}
                    </a>
                  </span>
                ))}
                .
              </>
            )}
          </>
        ) : (
          <>
            <strong>🎉 El proyecto llegó al 100 %.</strong> Envía el correo de cierre con una encuesta de satisfacción hecha para este proyecto.
          </>
        )}
      </span>
      <button className={`btn btn--sm ${s ? 'btn--outline' : 'btn--primary'}`} onClick={() => setOpen(true)}>
        {s ? 'Enviar otro cierre' : 'Preparar el cierre'}
      </button>
      {open && (
        <ClosingDialog
          projectId={projectId}
          data={data}
          onClose={() => setOpen(false)}
          onSent={() => {
            setOpen(false);
            reload();
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function ClosingDialog({ projectId, data, onClose, onSent }: { projectId: number; data: ClosingData; onClose: () => void; onSent: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mods, setMods] = useState<Modality[]>(data.sent?.modalities ?? data.detected);
  // Para: los de la lista que marques y, aparte, los que escribas a mano.
  const [picked, setPicked] = useState<string[]>(data.to.filter((e) => data.recipients.some((r) => r.email === e)));
  const [extra, setExtra] = useState(data.to.filter((e) => !data.recipients.some((r) => r.email === e)).join(', '));
  const extras = splitEmails(extra);
  const badExtra = extras.find((e) => !EMAIL.test(e));
  const to = [...new Set([...picked, ...extras])];
  // Informes adicionales: documentos del proyecto (o subidos aquí) que van como enlace público en el correo.
  const [annexes, setAnnexes] = useState<Annex[]>(data.annexes);
  const [annexKeys, setAnnexKeys] = useState<string[]>([]);
  const [uploading, setUploading] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(data.subject);
  const [message, setMessage] = useState(data.message);
  const [finalize, setFinalize] = useState(data.status !== 'finalizado');
  const { busy, run } = useAction();
  const toast = useToast();
  useEffect(() => ref.current?.showModal(), []);
  const toggle = (m: Modality) => setMods(mods.includes(m) ? mods.filter((x) => x !== m) : [...mods, m]);
  const pick = (e: string) => setPicked(picked.includes(e) ? picked.filter((x) => x !== e) : [...picked, e]);
  const pickAnnex = (k: string) => setAnnexKeys(annexKeys.includes(k) ? annexKeys.filter((x) => x !== k) : [...annexKeys, k]);
  const uploadAnnexes = (files: FileList | null) => {
    if (!files?.length) return;
    void run(async () => {
      const added: Annex[] = [];
      try {
        for (const f of Array.from(files)) {
          setUploading(`Subiendo ${f.name}…`);
          // Queda en la Documentación del proyecto; un .html se publica como página del portal.
          const d = await upload<{ id: number; name: string; mime: string; size: number; createdAt: string; page: boolean }>(`projects/${projectId}/attachments`, f, {
            visibility: 'shared',
          });
          added.push({ key: `att-${d.id}`, id: d.id, where: 'Documentación del proyecto', page: d.page, name: d.name, mime: d.mime, size: d.size, createdAt: d.createdAt, shared: true, publicUrl: null });
        }
      } finally {
        setUploading(null);
      }
      setAnnexes([...added, ...annexes]);
      setAnnexKeys([...annexKeys, ...added.map((a) => a.key)]);
      toast(added.length === 1 ? 'Informe subido y anexado.' : `${added.length} informes subidos y anexados.`);
    });
  };
  // Sin ninguna marcada va la encuesta general.
  const used: Modality[] = mods.length ? mods : ['general'];
  const count = data.core.length + used.reduce((n, m) => n + (data.questions[m]?.length ?? 0), 0) + 5;

  return (
    <dialog ref={ref} className="modal modal--send" onClose={onClose} onClick={(e) => e.target === e.currentTarget && !busy && ref.current?.close()}>
      <div className="modal__in">
        <header className="modal__head">
          <h2>Cierre del proyecto y encuesta de satisfacción</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar" disabled={busy}>
            ✕
          </button>
        </header>

        <h3 className="subhead">1. La encuesta según la modalidad del proyecto</h3>
        <p className="hint">
          Detectamos la modalidad por el nombre, el alcance, las tareas y los cobros. Marca las que apliquen: cada una suma sus preguntas. Todas las encuestas
          incluyen la experiencia general (satisfacción, recomendación de 0 a 10, alcance, tiempos, comunicación y calidad) y el cierre (lo que más valoró, qué
          mejorar, próximos pasos y testimonio).
        </p>
        <div className="closing-mods">
          {data.modalities.map((m) => (
            <label key={m.key} className={`closing-mod${mods.includes(m.key) ? ' is-on' : ''}`}>
              <input type="checkbox" checked={mods.includes(m.key)} onChange={() => toggle(m.key)} />
              <span>
                <strong>
                  {m.label}
                  {data.detected.includes(m.key) && <span className="tag">Detectada</span>}
                </strong>
                <small>{m.hint}</small>
                {mods.includes(m.key) && (
                  <ul>
                    {data.questions[m.key].map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                )}
              </span>
            </label>
          ))}
        </div>
        <p className="hint">
          {!mods.length && 'No marcaste ninguna: va la encuesta General. '}La encuesta queda con {count} preguntas (unos 3 minutos). Las respuestas llegan a Formularios
          del cliente.
        </p>

        <h3 className="subhead">2. El correo de cierre</h3>
        <div className="form-grid">
          <div className="field field--wide">
            <span className="field__label">Para</span>
            {data.recipients.length > 0 && (
              <div className="closing-to">
                {data.recipients.map((r) => (
                  <label key={r.email} className={`closing-to__item${picked.includes(r.email) ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={picked.includes(r.email)} onChange={() => pick(r.email)} />
                    <span>
                      <strong>{r.name || r.email}</strong>
                      <small>
                        {r.name ? `${r.email} · ` : ''}
                        {r.hint}
                      </small>
                    </span>
                  </label>
                ))}
              </div>
            )}
            <span className="input">
              <input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Otros correos, separados por coma" />
            </span>
            {badExtra && <small className="hint hint--error">Revisa el correo: {badExtra}</small>}
          </div>
          <label className="field field--wide">
            <span className="field__label">Con copia (opcional)</span>
            <span className="input">
              <input value={cc} onChange={(e) => setCc(e.target.value)} />
            </span>
          </label>
          <label className="field field--wide">
            <span className="field__label">Asunto</span>
            <span className="input">
              <input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
            </span>
          </label>
          <label className="field field--wide">
            <span className="field__label">Mensaje (admite **negritas** y viñetas con «-»)</span>
            <span className="input">
              <textarea rows={11} value={message} onChange={(e) => setMessage(e.target.value)} />
            </span>
          </label>
        </div>
        <p className="hint">Al final del correo va el botón «Responder la encuesta (3 minutos)». Al cliente también le llega el aviso en su espacio.</p>

        <h3 className="subhead">3. Informes adicionales (opcional)</h3>
        <p className="hint">
          Elige archivos de la pestaña Documentación del proyecto o sube uno nuevo (por ejemplo un .html animado, un PDF o una presentación). Quedan
          compartidos con el cliente y en el correo va su enlace público: las páginas .html se abren sin iniciar sesión.
        </p>
        {annexes.length > 0 && (
          <div className="closing-annexes">
            {annexes.map((d) => (
              <label key={d.key} className={`closing-to__item${annexKeys.includes(d.key) ? ' is-on' : ''}`}>
                <input type="checkbox" checked={annexKeys.includes(d.key)} onChange={() => pickAnnex(d.key)} />
                <span>
                  <strong>{d.name}</strong>
                  <small>
                    {d.where}
                    {d.page ? ' · Página HTML' : ''} · {formatSize(d.size)} · {formatDateTime(d.createdAt)}
                    {d.publicUrl ? ' · ya tiene enlace público' : ''}
                  </small>
                </span>
              </label>
            ))}
          </div>
        )}
        <div className="actions actions--tight">
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => fileInput.current?.click()}>
            {uploading ?? '⬆ Subir informe'}
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept=".html,.htm,.pdf,.png,.jpg,.jpeg,.webp,.pptx,.docx,.xlsx"
            onChange={(e) => (uploadAnnexes(e.target.files), (e.target.value = ''))}
          />
        </div>
        <label className="check">
          <input type="checkbox" checked={finalize} onChange={(e) => setFinalize(e.target.checked)} /> Marcar el proyecto como finalizado
          {finalize && data.upcomingMeetings.length > 0 && <small className="hint"> · {upcomingMeetingsWarning(data.upcomingMeetings)}</small>}
        </label>
        <div className="actions actions--tight">
          <button
            className="btn btn--primary btn--sm"
            disabled={busy || !to.length || !!badExtra}
            onClick={() =>
              run(async () => {
                const r = await api<{ meetingsCancelled: CancelledMeetings | null }>('POST', `projects/${projectId}/closing`, {
                  modalities: used,
                  to,
                  cc,
                  subject,
                  message,
                  finalize,
                  annexes: annexKeys,
                });
                const note = cancelledMeetingsNote(r.meetingsCancelled);
                toast(`Correo de cierre y encuesta enviados.${note.text}`, note.error);
                onSent();
              })
            }
          >
            {busy ? 'Enviando…' : 'Enviar el cierre y la encuesta'}
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => ref.current?.close()}>
            Cancelar
          </button>
        </div>
      </div>
    </dialog>
  );
}
