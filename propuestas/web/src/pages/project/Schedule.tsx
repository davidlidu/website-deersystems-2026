import { useEffect, useState, type FormEvent } from 'react';
import { api, durationLabel, durationOptions, today, useApi, type Meeting, type ProjectSummary } from '../../lib';
import { ErrorBox, Link, Loading, useAction, useToast } from '../../ui';

interface Contacts {
  client: { name: string; company: string; email: string };
  team: { id: number; name: string; email: string }[];
  phases: { id: number; name: string }[];
  canSchedule: boolean;
}

// ───────── Disponibilidad ─────────

export interface SlotResult {
  slots: { conflict: { title: string; start: string; end: string; span?: string } | null; suggestion: { date: string; time: string } | null }[];
  days: Record<string, { start: string; end: string; title: string }[]>;
}

/** "jue, 23 oct, 11:00 a. m." */
export const slotLabel = (date: string, time: string) =>
  new Date(`${date}T${time}:00-05:00`).toLocaleString('es-CO', { timeZone: 'America/Bogota', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/**
 * Revisa contra tu calendario (y las reuniones de Partners) los horarios dados, cada vez que cambian.
 * `pending` mientras llega la respuesta de los valores actuales.
 */
export function useSlotCheck(slots: { date: string; time: string; durationMinutes: number }[], excludeMeetingId?: number) {
  const key = JSON.stringify([slots, excludeMeetingId ?? null]);
  const [state, setState] = useState<{ key: string; result: SlotResult | null }>({ key: '', result: null });
  useEffect(() => {
    if (!slots.length) return setState({ key, result: { slots: [], days: {} } });
    let live = true;
    const t = setTimeout(() => {
      api<SlotResult>('POST', 'calendar/check', { slots, excludeMeetingId })
        .then((result) => live && setState({ key, result }))
        .catch(() => live && setState({ key, result: null }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { result: state.key === key ? state.result : null, pending: state.key !== key };
}

/** Bajo los campos de fecha y hora: si el horario choca, con qué y cuál es el siguiente libre; si no, lo ocupado ese día. */
export function SlotStatus({
  date,
  time,
  duration,
  excludeMeetingId,
  onPick,
  onConflict,
}: {
  date: string;
  time: string;
  duration: number;
  excludeMeetingId?: number;
  onPick: (date: string, time: string) => void;
  /** Para deshabilitar el botón de agendar mientras el horario esté ocupado (o se esté revisando). */
  onConflict: (blocked: boolean) => void;
}) {
  const { result, pending } = useSlotCheck([{ date, time, durationMinutes: duration }], excludeMeetingId);
  const s = result?.slots[0];
  const blocked = pending || !!s?.conflict;
  useEffect(() => onConflict(blocked), [blocked, onConflict]);
  if (!date || !time) return null;
  if (s?.conflict) {
    return (
      <p className="alert slot-status">
        Ese horario está ocupado: se cruza con «{s.conflict.title}» ({s.conflict.span ?? `${s.conflict.start} – ${s.conflict.end}`}).{' '}
        {s.suggestion ? (
          <button type="button" className="btn btn--outline btn--xs" onClick={() => onPick(s.suggestion!.date, s.suggestion!.time)}>
            Usar el siguiente libre: {slotLabel(s.suggestion.date, s.suggestion.time)}
          </button>
        ) : (
          'Elige otra fecha.'
        )}
      </p>
    );
  }
  const day = result?.days[date] ?? [];
  return (
    <p className="hint slot-status">
      {pending
        ? 'Revisando tu calendario…'
        : day.length
          ? `Horario libre. Ese día ya tienes: ${day.map((b) => `${b.start} – ${b.end} (${b.title})`).join(' · ')}.`
          : 'Horario libre: no tienes nada más ese día.'}
    </p>
  );
}

/** Siguiente media hora, para proponer una hora razonable. */
function nextSlot(): string {
  const d = new Date(Date.now() + 60 * 60_000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Valores iniciales al agendar una reunión que ya está en el plan (tarea tipo reunión). */
export interface SchedulePreset {
  /** La tarea tipo reunión del plan, si viene de ahí. */
  taskId: number | null;
  title: string;
  date: string | null;
  phaseId: number | null;
  agenda: string;
  /** Hora (HH:MM) y duración, si ya se conocen (p. ej. acordadas en otra reunión). */
  time?: string | null;
  duration?: number | null;
}

function Fields({ projectId, projectName, preset, onDone }: { projectId: number; projectName: string; preset?: SchedulePreset; onDone: (m: Meeting) => void }) {
  const { data, error, loading, reload } = useApi<Contacts>(`projects/${projectId}/contacts`);
  const [team, setTeam] = useState<Set<number>>(new Set());
  const [slot, setSlot] = useState({
    date: preset?.date && preset.date >= today() ? preset.date : today(),
    time: preset?.time ?? (preset ? '10:00' : nextSlot()),
    duration: preset?.duration ?? 45,
  });
  const [blocked, setBlocked] = useState(true);
  const { busy, run } = useAction();
  const toast = useToast();

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const c = data!;

  if (!c.canSchedule) {
    return (
      <p className="alert">
        Para agendar desde aquí, Google debe estar conectado con permiso para crear eventos. Ve a{' '}
        <Link to="/configuracion?tab=google">Configuración → Google y correo</Link> y pulsa «Reconectar».
      </p>
    );
  }

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    run(async () => {
      const m = await api<Meeting>('POST', `projects/${projectId}/meetings/schedule`, {
        title: fd.get('title'),
        date: fd.get('date'),
        time: fd.get('time'),
        durationMinutes: Number(fd.get('duration')),
        agenda: fd.get('agenda'),
        includeClient: fd.get('includeClient') === 'on',
        phaseId: Number(fd.get('phase')) || null,
        tentative: fd.get('tentative') === 'on',
        taskId: preset?.taskId ?? null,
        team: [...team],
        guests: String(fd.get('guests') ?? '')
          .split(/[,;\s]+/)
          .filter((x) => x.includes('@')),
      });
      if (m.tentative) {
        toast('Horario reservado en tu Calendar como «Por confirmar». Cuando el cliente confirme, pulsa «Confirmar e invitar».');
        return onDone(m);
      }
      toast(
        m.phaseId
          ? 'Reunión agendada y añadida al cronograma. Google Calendar envió las invitaciones con el enlace de Meet.'
          : 'Reunión agendada. Google Calendar envió las invitaciones con el enlace de Meet.',
      );
      onDone(m);
    });
  };

  return (
    <form className="stack" onSubmit={submit}>
      <div className="form-grid">
        <label className="field field--wide">
          <span className="field__label">Título</span>
          <span className="input">
            <input name="title" required maxLength={200} defaultValue={preset?.title ?? `Seguimiento · ${projectName}`} />
          </span>
        </label>
        <label className="field">
          <span className="field__label">Fecha</span>
          <span className="input">
            <input name="date" type="date" required min={today()} value={slot.date} onChange={(e) => setSlot({ ...slot, date: e.target.value })} />
          </span>
        </label>
        <div className="form-grid form-grid--tight">
          <label className="field">
            <span className="field__label">Hora (Colombia)</span>
            <span className="input">
              <input name="time" type="time" required step={900} value={slot.time} onChange={(e) => setSlot({ ...slot, time: e.target.value })} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Duración</span>
            <span className="input">
              <select name="duration" value={slot.duration} onChange={(e) => setSlot({ ...slot, duration: Number(e.target.value) })}>
                {durationOptions(slot.duration).map((m) => (
                  <option key={m} value={m}>
                    {durationLabel(m)}
                  </option>
                ))}
              </select>
            </span>
          </label>
        </div>
      </div>
      <SlotStatus date={slot.date} time={slot.time} duration={slot.duration} onPick={(date, time) => setSlot({ ...slot, date, time })} onConflict={setBlocked} />
      {c.phases.length > 0 && (
        <label className="field">
          <span className="field__label">Fase del proyecto</span>
          <span className="input">
            <select name="phase" defaultValue={preset?.phaseId ?? ''}>
              <option value="">Sin fase (no aparece en el cronograma)</option>
              {c.phases.map((ph) => (
                <option key={ph.id} value={ph.id}>
                  {ph.name}
                </option>
              ))}
            </select>
          </span>
          <small className="hint">La reunión queda en esa fase y aparece en el cronograma con su fecha.</small>
        </label>
      )}
      <label className="field">
        <span className="field__label">Agenda (va en la invitación)</span>
        <textarea name="agenda" rows={3} placeholder="Temas a revisar…" defaultValue={preset?.agenda ?? ''} />
      </label>
      <fieldset className="invitees">
        <legend className="field__label">Invitados</legend>
        <label className="check">
          <input type="checkbox" name="includeClient" defaultChecked /> {c.client.name} · {c.client.email} <span className="tag">Cliente</span>
        </label>
        <label className="check check--sub">
          <input type="checkbox" name="tentative" /> Solo reservar el horario: al cliente se le envía la invitación cuando confirmes que le sirve
        </label>
        {c.team.map((m) => (
          <label key={m.id} className="check">
            <input
              type="checkbox"
              checked={team.has(m.id)}
              onChange={(e) => {
                const next = new Set(team);
                if (e.target.checked) next.add(m.id);
                else next.delete(m.id);
                setTeam(next);
              }}
            />{' '}
            {m.name} · {m.email} <span className="tag">Equipo</span>
          </label>
        ))}
        <label className="field">
          <span className="field__label">Otros invitados (correos separados por coma)</span>
          <span className="input">
            <input name="guests" placeholder="socio@empresa.com, contador@empresa.com" />
          </span>
        </label>
      </fieldset>
      <p className="hint">
        Se crea en tu Google Calendar con enlace de Meet y Google envía las invitaciones. Activa la transcripción en la reunión para que, al
        terminar, la IA prepare el resumen.
      </p>
      <div className="actions actions--tight">
        <button className="btn btn--primary" disabled={busy || blocked}>
          {busy ? 'Agendando…' : 'Agendar y enviar invitaciones'}
        </button>
      </div>
    </form>
  );
}

/** Formulario para agendar. Con `projectId` queda fijo al proyecto; sin él, se elige entre los proyectos activos. */
export function ScheduleMeeting({ projectId, projectName, onDone }: { projectId?: number; projectName?: string; onDone: (m: Meeting) => void }) {
  const projects = useApi<ProjectSummary[]>(projectId ? null : 'projects');
  const [chosen, setChosen] = useState<number | null>(projectId ?? null);
  const active = (projects.data ?? []).filter((p) => p.status === 'activo');
  const current = projectId ? { id: projectId, name: projectName ?? '' } : active.find((p) => p.id === chosen);

  return (
    <div className="card form-section">
      <h2>Agendar reunión</h2>
      {!projectId && (
        <label className="field">
          <span className="field__label">Proyecto en marcha</span>
          <span className="input">
            <select value={chosen ?? ''} onChange={(e) => setChosen(Number(e.target.value) || null)}>
              <option value="">Elige el proyecto…</option>
              {active.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.clientName} · {p.name}
                </option>
              ))}
            </select>
          </span>
        </label>
      )}
      {current && <Fields key={current.id} projectId={current.id} projectName={current.name} onDone={onDone} />}
    </div>
  );
}

/** Agendar en Calendar una reunión que ya está en el plan: título, fecha, fase y agenda vienen de la tarea. */
export function ScheduleFromTask({ projectId, projectName, preset, onDone }: { projectId: number; projectName: string; preset: SchedulePreset; onDone: (m: Meeting) => void }) {
  return <Fields projectId={projectId} projectName={projectName} preset={preset} onDone={onDone} />;
}

/** Fecha (YYYY-MM-DD) y hora (HH:MM) de Colombia a partir de un ISO. */
function bogota(iso: string) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  const time = d.toLocaleTimeString('en-GB', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return { date, time };
}

const SIDE_TAG = { cliente: 'Cliente', deersystems: 'Equipo', otro: 'Invitado' } as const;

/** Editar una reunión agendada: fecha, hora, duración, título e invitados, avisando o no a los invitados. */
export function EditMeeting({ meeting, onDone, onCancel }: { meeting: Meeting; onDone: (m: Meeting) => void; onCancel: () => void }) {
  const contacts = useApi<Contacts>(meeting.projectId ? `projects/${meeting.projectId}/contacts` : null);
  const { date, time } = bogota(meeting.startAt);
  const duration = Math.max(15, Math.round((new Date(meeting.endAt).getTime() - new Date(meeting.startAt).getTime()) / 60_000) || 45);
  const [invited, setInvited] = useState<Set<string>>(new Set(meeting.attendees.map((a) => a.email.toLowerCase())));
  const [extra, setExtra] = useState('');
  const [slot, setSlot] = useState({ date, time, duration });
  const [blocked, setBlocked] = useState(true);
  const { busy, run } = useAction();
  const toast = useToast();

  // Todos los que se pueden marcar: los invitados actuales, el cliente y el equipo.
  const people = new Map<string, { email: string; label: string; tag: string }>();
  for (const a of meeting.attendees) people.set(a.email.toLowerCase(), { email: a.email.toLowerCase(), label: a.name || a.email, tag: SIDE_TAG[a.side] });
  const c = contacts.data;
  if (c?.client.email && !people.has(c.client.email.toLowerCase())) {
    people.set(c.client.email.toLowerCase(), { email: c.client.email.toLowerCase(), label: c.client.name, tag: 'Cliente' });
  }
  for (const m of c?.team ?? []) {
    if (!people.has(m.email.toLowerCase())) people.set(m.email.toLowerCase(), { email: m.email.toLowerCase(), label: m.name, tag: 'Equipo' });
  }
  const options = durationOptions(duration);

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const added = extra.split(/[,;\s]+/).filter((x) => x.includes('@'));
    const notify = fd.get('notify') === 'on';
    run(async () => {
      const m = await api<Meeting>('POST', `meetings/${meeting.id}/update`, {
        title: fd.get('title'),
        date: fd.get('date'),
        time: fd.get('time'),
        durationMinutes: Number(fd.get('duration')),
        attendees: [...invited, ...added],
        notify,
      });
      toast(notify ? 'Reunión actualizada. Google avisó a los invitados.' : 'Reunión actualizada sin avisar a los invitados.');
      onDone(m);
    });
  };

  return (
    <form className="card form-section stack" onSubmit={submit}>
      <h2>Editar reunión</h2>
      <div className="form-grid">
        <label className="field field--wide">
          <span className="field__label">Título</span>
          <span className="input">
            <input name="title" required maxLength={200} defaultValue={meeting.title} />
          </span>
        </label>
        <label className="field">
          <span className="field__label">Fecha</span>
          <span className="input">
            <input name="date" type="date" required min={today()} value={slot.date} onChange={(e) => setSlot({ ...slot, date: e.target.value })} />
          </span>
        </label>
        <div className="form-grid form-grid--tight">
          <label className="field">
            <span className="field__label">Hora (Colombia)</span>
            <span className="input">
              <input name="time" type="time" required step={900} value={slot.time} onChange={(e) => setSlot({ ...slot, time: e.target.value })} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Duración</span>
            <span className="input">
              <select name="duration" value={slot.duration} onChange={(e) => setSlot({ ...slot, duration: Number(e.target.value) })}>
                {options.map((m) => (
                  <option key={m} value={m}>
                    {durationLabel(m)}
                  </option>
                ))}
              </select>
            </span>
          </label>
        </div>
      </div>
      <SlotStatus
        date={slot.date}
        time={slot.time}
        duration={slot.duration}
        excludeMeetingId={meeting.id}
        onPick={(d, t) => setSlot({ ...slot, date: d, time: t })}
        onConflict={setBlocked}
      />
      <fieldset className="invitees">
        <legend className="field__label">Invitados</legend>
        {[...people.values()].map((p) => (
          <label key={p.email} className="check">
            <input
              type="checkbox"
              checked={invited.has(p.email)}
              onChange={(e) => {
                const next = new Set(invited);
                if (e.target.checked) next.add(p.email);
                else next.delete(p.email);
                setInvited(next);
              }}
            />{' '}
            {p.label !== p.email ? `${p.label} · ${p.email}` : p.email} <span className="tag">{p.tag}</span>
          </label>
        ))}
        <label className="field">
          <span className="field__label">Invitar a más personas (correos separados por coma)</span>
          <span className="input">
            <input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="socio@empresa.com, contador@empresa.com" />
          </span>
        </label>
      </fieldset>
      <label className="check">
        <input type="checkbox" name="notify" defaultChecked /> Avisar del cambio a los invitados (Google envía el correo y la invitación a los
        nuevos)
      </label>
      <p className="hint">Si no avisas, el cambio queda en Calendar sin enviar correos: los invitados nuevos no recibirán la invitación con el enlace.</p>
      <div className="actions actions--tight">
        <button className="btn btn--primary" disabled={busy || blocked}>
          {busy ? 'Guardando…' : 'Guardar cambios'}
        </button>
        <button type="button" className="btn btn--outline" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
