import { useEffect, useRef, useState } from 'react';
import { api, formatDateTime, useApi } from '../../lib';
import { Link, useAction, useToast } from '../../ui';

/**
 * Cierre del proyecto (solo tú): al llegar al 100 % aparece el aviso para enviar el correo de cierre con una encuesta
 * de satisfacción. Las preguntas dependen de la modalidad del proyecto (sitio web, software, IA, marketing, migración,
 * soporte, proyecto compartido), que se detecta sola y puedes ajustar.
 */

type Modality = 'web' | 'software' | 'ia' | 'marketing' | 'migracion' | 'soporte' | 'compartido';

interface ClosingData {
  eligible: boolean;
  progress: { total: number; done: number; percent: number };
  status: string;
  sent: { at: string; to: string[]; modalities: Modality[]; survey: { status: string; submittedAt: string | null; url: string } } | null;
  modalities: { key: Modality; label: string; hint: string }[];
  detected: Modality[];
  questions: Record<Modality, string[]>;
  core: string[];
  to: string[];
  subject: string;
  message: string;
}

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
  const [to, setTo] = useState(data.to.join(', '));
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(data.subject);
  const [message, setMessage] = useState(data.message);
  const [finalize, setFinalize] = useState(data.status !== 'finalizado');
  const { busy, run } = useAction();
  const toast = useToast();
  useEffect(() => ref.current?.showModal(), []);
  const toggle = (m: Modality) => setMods(mods.includes(m) ? mods.filter((x) => x !== m) : [...mods, m]);
  const count = data.core.length + mods.reduce((n, m) => n + (data.questions[m]?.length ?? 0), 0) + 5;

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
        <p className="hint">La encuesta queda con {count} preguntas (unos 3 minutos). Las respuestas llegan a Formularios del cliente.</p>

        <h3 className="subhead">2. El correo de cierre</h3>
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
        <label className="check">
          <input type="checkbox" checked={finalize} onChange={(e) => setFinalize(e.target.checked)} /> Marcar el proyecto como finalizado
        </label>
        <div className="actions actions--tight">
          <button
            className="btn btn--primary btn--sm"
            disabled={busy || !mods.length || !to.trim()}
            onClick={() =>
              run(async () => {
                await api('POST', `projects/${projectId}/closing`, { modalities: mods, to, cc, subject, message, finalize });
                toast('Correo de cierre y encuesta enviados.');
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
