import { useEffect, useRef, useState } from 'react';
import { api, formatDate, today, useApi, type ProjectDetail } from '../../lib';
import { useAction, useToast } from '../../ui';
import { PlanAdjustDialog } from './PlanAdjust';

/**
 * Proyecto en espera (stand-by): el aviso arriba del proyecto y el diálogo para retomarlo. Al retomarlo, lo pendiente
 * se corre los días hábiles que duró la espera y, si quieres, la IA ajusta el plan con las condiciones del nuevo arranque.
 */

interface ResumePlan {
  pausedSince: string;
  resumeDate: string;
  workdays: number;
  tasks: number;
  endDate: string | null;
  newEndDate: string | null;
}

export function OnHoldBanner({ project, staff, onResume }: { project: ProjectDetail; staff: boolean; onResume: () => void }) {
  if (project.status !== 'pausado') return null;
  return (
    <div className="onhold-banner">
      <span>
        <strong>Proyecto en espera{project.pausedAt ? ` desde el ${formatDate(project.pausedAt)}` : ''}.</strong>{' '}
        {staff
          ? 'El cronograma no corre (nada sale atrasado) y no hay reuniones agendadas. Al retomarlo, lo pendiente se corre lo que duró la espera.'
          : 'El cronograma está congelado: cuando lo retomemos te avisamos las nuevas fechas.'}
      </span>
      {staff && (
        <button className="btn btn--primary btn--sm" onClick={onResume}>
          Retomar el proyecto
        </button>
      )}
    </div>
  );
}

export function ResumeDialog({
  project,
  onClose,
  onResumed,
  onPlanChanged,
}: {
  project: ProjectDetail;
  onClose: () => void;
  onResumed: (p: ProjectDetail) => void;
  onPlanChanged: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const [since, setSince] = useState(project.pausedAt ?? today());
  const [on, setOn] = useState(today());
  const [shift, setShift] = useState(true);
  const [withAi, setWithAi] = useState(false);
  const [terms, setTerms] = useState('');
  const [aiPrompt, setAiPrompt] = useState<string | null>(null);
  const valid = !!since && !!on && on >= since;
  const plan = useApi<ResumePlan>(valid ? `projects/${project.id}/resume-plan?since=${since}&on=${on}` : null);
  const { busy, run } = useAction();
  const toast = useToast();
  const r = plan.data;

  const submit = () =>
    run(async () => {
      const p = await api<ProjectDetail & { resumed?: ResumePlan & { shifted: boolean } }>('PATCH', `projects/${project.id}`, {
        status: 'activo',
        pausedSince: since,
        resumeDate: on,
        shift,
      });
      const moved = p.resumed?.shifted && p.resumed.workdays > 0 && p.resumed.tasks > 0;
      toast(moved ? `Proyecto retomado: lo pendiente se corrió ${p.resumed!.workdays} días hábiles.` : 'Proyecto retomado.');
      onResumed(p);
      if (withAi) {
        const parts = [
          `El proyecto estuvo en espera y se retoma el ${formatDate(on)}.`,
          moved ? `Ya corrí lo pendiente ${p.resumed!.workdays} días hábiles.` : 'Las fechas de lo pendiente quedaron como estaban antes de la espera.',
          terms.trim() ? `Condiciones del nuevo arranque: ${terms.trim()}` : '',
          'Ajusta el plan desde esa fecha: acomoda lo pendiente (resume o acota tareas si las condiciones lo piden) y ubica las reuniones con el cliente que faltan.',
        ];
        setAiPrompt(parts.filter(Boolean).join(' '));
      } else {
        ref.current?.close();
      }
    });

  if (aiPrompt !== null) {
    return <PlanAdjustDialog projectId={project.id} initial={aiPrompt} onClose={onClose} onApplied={onPlanChanged} />;
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="resume-title" onClose={onClose} onClick={(e) => e.target === e.currentTarget && !busy && ref.current?.close()}>
      <div className="modal__in">
        <header className="modal__head">
          <h2 id="resume-title">Retomar el proyecto</h2>
          <button type="button" className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar" disabled={busy}>
            ✕
          </button>
        </header>
        <div className="form-grid">
          <label className="field">
            <span className="field__label">En espera desde</span>
            <span className="input">
              <input type="date" value={since} max={on} disabled={!!project.pausedAt} onChange={(e) => setSince(e.target.value)} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Arranca de nuevo el</span>
            <span className="input">
              <input type="date" value={on} min={since} onChange={(e) => setOn(e.target.value)} />
            </span>
          </label>
        </div>
        {!valid && <p className="hint hint--error">La fecha de arranque no puede ser antes de la espera.</p>}

        <div className="resume-choice">
          <label className={`closing-to__item${shift ? ' is-on' : ''}`}>
            <input type="radio" name="shift" checked={shift} onChange={() => setShift(true)} />
            <span>
              <strong>Correr el cronograma</strong>
              <small>
                {!r
                  ? 'Calculando…'
                  : r.workdays === 0
                    ? 'La espera no alcanzó a durar un día hábil: las fechas quedan igual.'
                    : `La espera duró ${r.workdays} ${r.workdays === 1 ? 'día hábil' : 'días hábiles'}: ${r.tasks === 1 ? 'la tarea pendiente se corre' : `las ${r.tasks} tareas pendientes se corren`} lo mismo${
                        r.endDate && r.newEndDate ? ` y la entrega estimada pasa del ${formatDate(r.endDate)} al ${formatDate(r.newEndDate)}` : ''
                      }.`}
              </small>
            </span>
          </label>
          <label className={`closing-to__item${!shift ? ' is-on' : ''}`}>
            <input type="radio" name="shift" checked={!shift} onChange={() => setShift(false)} />
            <span>
              <strong>Dejar las fechas como están</strong>
              <small>Para acomodarlas tú (o con la IA) según lo que pacten.</small>
            </span>
          </label>
        </div>

        <label className="scope-check">
          <input type="checkbox" checked={withAi} onChange={(e) => setWithAi(e.target.checked)} />
          <span>
            Después ajustar el plan con IA <small>· por ejemplo, si el nuevo arranque trae condiciones y hay que resumir o acotar tareas</small>
          </span>
        </label>
        {withAi && (
          <label className="field field--wide">
            <span className="field__label">Condiciones del nuevo arranque (opcional)</span>
            <span className="input">
              <textarea
                rows={4}
                value={terms}
                onChange={(e) => setTerms(e.target.value)}
                placeholder="Ej.: se quita la fase de integraciones, la entrega final es el 30 de marzo y las reuniones pasan a ser quincenales los martes."
              />
            </span>
          </label>
        )}
        <p className="hint">Las reuniones que se quitaron al ponerlo en espera siguen en el cronograma como tareas: agéndalas desde cada una o con la IA.</p>
        <div className="actions actions--tight">
          <button className="btn btn--primary btn--sm" disabled={busy || !valid} onClick={submit}>
            {busy ? 'Retomando…' : withAi ? 'Retomar y ajustar con IA' : 'Retomar el proyecto'}
          </button>
          <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => ref.current?.close()}>
            Cancelar
          </button>
        </div>
      </div>
    </dialog>
  );
}
