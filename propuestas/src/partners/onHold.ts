import * as db from './db.ts';
import { isWorkday } from './holidays.ts';
import { meetingOfTask } from './meetings.ts';

/**
 * Proyectos en espera (stand-by): mientras esperan, el cronograma no corre (nada sale atrasado) y no hay reuniones
 * agendadas. Al retomarlo, lo pendiente se corre los días hábiles que duró la espera, para que arranque desde la
 * fecha que pactes de nuevo.
 */

export const todayBogota = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

const nextDay = (d: string) => new Date(Date.parse(`${d}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Días hábiles (sin fines de semana ni festivos de Colombia) desde `from` (incluido) hasta `to` (sin incluir). */
export function workdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let d = from; d < to && n < 2000; d = nextDay(d)) if (isWorkday(d)) n++;
  return n;
}

/** La fecha corrida `n` días hábiles hacia adelante (cae siempre en día hábil). */
export function addWorkdays(date: string, n: number): string {
  if (n <= 0) return date;
  let d = date;
  for (let i = 0; i < n; i++) {
    d = nextDay(d);
    while (!isWorkday(d)) d = nextDay(d);
  }
  return d;
}

/** Lo que se corre al retomar: las tareas sin completar con fecha (menos las reuniones que ya tienen hora agendada). */
function pendingTasks(projectId: number) {
  return db.listTasks(projectId).filter((t) => t.status !== 'completada' && (t.start_date || t.due_date) && !meetingOfTask(t.id));
}

export interface ResumePlan {
  pausedSince: string;
  resumeDate: string;
  /** Días hábiles que duró la espera: lo que se corre lo pendiente. */
  workdays: number;
  tasks: number;
  endDate: string | null;
  newEndDate: string | null;
}

export function resumePlan(p: db.Project, pausedSince: string, resumeDate: string): ResumePlan {
  const workdays = workdaysBetween(pausedSince, resumeDate);
  return {
    pausedSince,
    resumeDate,
    workdays,
    tasks: pendingTasks(p.id).length,
    endDate: p.end_date,
    newEndDate: p.end_date ? addWorkdays(p.end_date, workdays) : null,
  };
}

/** Corre las fechas de lo pendiente y la entrega estimada. Devuelve cuántas tareas se movieron. */
export function shiftSchedule(p: db.Project, workdays: number): number {
  if (workdays <= 0) return 0;
  const tasks = pendingTasks(p.id);
  for (const t of tasks) {
    db.updateTask(t.id, {
      start_date: t.start_date ? addWorkdays(t.start_date, workdays) : t.start_date,
      due_date: t.due_date ? addWorkdays(t.due_date, workdays) : t.due_date,
    });
  }
  if (p.end_date) db.updateProject(p.id, { end_date: addWorkdays(p.end_date, workdays) });
  return tasks.length;
}
