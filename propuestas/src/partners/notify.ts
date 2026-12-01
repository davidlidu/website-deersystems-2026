import { PARTNERS_URL, SUPERADMIN_EMAIL } from '../config.ts';
import * as google from '../google.ts';
import { notificationDigest } from '../mail.ts';
import type { Viewer } from './auth.ts';
import { accountOwnsTask } from './common.ts';
import * as db from './db.ts';
import { pushTo } from './push.ts';
import * as telegram from './telegram.ts';

/**
 * Tipos de aviso. "staff" = te llega a ti y al equipo; "team" = a la persona del equipo asignada;
 * "client" = al cliente del proyecto. Cada uno se enciende o apaga en Configuración → Avisos.
 */
export const EVENTS = {
  client_comment: { audience: 'staff', label: 'El cliente comenta una tarea o deja una nota', app: true, email: true },
  client_status: { audience: 'staff', label: 'El cliente cambia el estado de una tarea', app: true, email: true },
  client_review: { audience: 'staff', label: 'El cliente aprueba una entrega o pide ajustes', app: true, email: true },
  client_file: { audience: 'staff', label: 'El cliente sube un archivo', app: true, email: true },
  client_document: { audience: 'owner', label: 'El cliente sube un documento a su documentación (contratos, RUT…)', app: true, email: true },
  team_assigned: { audience: 'team', label: 'A alguien del equipo le asignan una tarea', app: true, email: true },
  client_task: { audience: 'client', label: 'Hay una tarea nueva para el cliente', app: true, email: true },
  delivery_ready: { audience: 'client', label: 'Una entrega queda lista para que el cliente la revise', app: true, email: true },
  staff_update: { audience: 'client', label: 'DeerSystems publica un avance', app: true, email: true },
  staff_comment: { audience: 'client', label: 'DeerSystems comenta o deja una nota compartida', app: true, email: true },
  staff_file: { audience: 'client', label: 'DeerSystems comparte un archivo', app: true, email: false },
  meeting_scheduled: { audience: 'client', label: 'Se agenda una reunión (además de la invitación de Google Calendar)', app: true, email: false },
  meeting_to_confirm: { audience: 'client', label: 'Hay una reunión reservada para que el cliente la confirme o proponga otro horario', app: true, email: true },
  meeting_reply: { audience: 'owner', label: 'El cliente confirma una reunión o propone otro horario', app: true, email: true },
  meeting_draft: { audience: 'owner', label: 'Hay un resumen de reunión listo para revisar', app: true, email: true },
  meeting_summary: { audience: 'client', label: 'Se aprueba el resumen de una reunión (además del correo con el resumen)', app: true, email: false },
  online_payment: { audience: 'owner', label: 'Llega un pago en línea (Wompi)', app: true, email: true },
  scheduled_mail: { audience: 'owner', label: 'Sale (o falla) un correo que programaste', app: true, email: false },
  quote_request: { audience: 'owner', label: 'Llega a tu correo una solicitud de cotización (la detecta la IA)', app: true, email: false },
  form_submitted: { audience: 'owner', label: 'Un cliente envía un formulario u onboarding', app: true, email: true },
  form_requested: { audience: 'client', label: 'Hay un formulario para que el cliente lo llene (además del correo)', app: true, email: false },
  proposal_approved: { audience: 'owner', label: 'Un cliente aprueba una propuesta desde el enlace (y el plan con IA queda listo)', app: true, email: true },
} as const;

export type EventType = keyof typeof EVENTS;

type Channels = { app: boolean; email: boolean; telegram: boolean };

/** Por Telegram solo te llega a ti: los avisos tuyos o del cliente para el equipo (no los que van al cliente). */
export const telegramAllowed = (type: EventType) => EVENTS[type].audience === 'owner' || EVENTS[type].audience === 'staff';

export interface NotifySettings {
  events: Record<EventType, Channels>;
  /** Los avisos del cliente también llegan por correo al equipo (si no, solo a ti). */
  teamEmail: boolean;
  /** Minutos que se esperan para juntar varios avisos en un solo correo. */
  digestMinutes: number;
}

const DEFAULTS: NotifySettings = {
  events: Object.fromEntries(
    Object.entries(EVENTS).map(([k, e]) => [k, { app: e.app, email: e.email, telegram: telegramAllowed(k as EventType) }]),
  ) as NotifySettings['events'],
  teamEmail: false,
  digestMinutes: 3,
};

export function getSettings(): NotifySettings {
  const saved = db.getSetting<Partial<NotifySettings>>('notifications') ?? {};
  const events = { ...DEFAULTS.events };
  for (const [k, e] of Object.entries(saved.events ?? {})) if (k in EVENTS) events[k as EventType] = { ...DEFAULTS.events[k as EventType], ...e };
  return { ...DEFAULTS, ...saved, events };
}

export function saveSettings(body: Record<string, unknown>): NotifySettings {
  const s = getSettings();
  if (body.events && typeof body.events === 'object') {
    for (const [k, v] of Object.entries(body.events as Record<string, { app?: unknown; email?: unknown; telegram?: unknown }>)) {
      if (!(k in EVENTS) || !v) continue;
      const key = k as EventType;
      s.events[key] = {
        app: typeof v.app === 'boolean' ? v.app : s.events[key].app,
        email: typeof v.email === 'boolean' ? v.email : s.events[key].email,
        telegram: telegramAllowed(key) && (typeof v.telegram === 'boolean' ? v.telegram : s.events[key].telegram),
      };
    }
  }
  if (typeof body.teamEmail === 'boolean') s.teamEmail = body.teamEmail;
  if (typeof body.digestMinutes === 'number') s.digestMinutes = Math.min(60, Math.max(1, Math.round(body.digestMinutes)));
  db.setSetting('notifications', s);
  return s;
}

export function recipientOf(v: Viewer): db.Recipient {
  return v.kind === 'owner' ? { kind: 'owner' } : { kind: 'account', id: v.account.id };
}

// ───────── Correo: se agrupan los avisos de unos minutos en un solo mensaje ─────────

interface Pending {
  name: string;
  client: boolean;
  items: { title: string; body: string; url: string }[];
}
const queue = new Map<string, Pending>();

function enqueueMail(to: string, name: string, client: boolean, item: Pending['items'][number], minutes: number): void {
  const pending = queue.get(to);
  if (pending) {
    pending.items.push(item);
    return;
  }
  queue.set(to, { name, client, items: [item] });
  setTimeout(() => flush(to), minutes * 60_000).unref();
}

async function flush(to: string): Promise<void> {
  const pending = queue.get(to);
  queue.delete(to);
  if (!pending?.items.length) return;
  if (!google.connectionStatus().connected) return console.warn(`Aviso por correo a ${to} sin enviar: Google no está conectado.`);
  try {
    await google.sendMail(notificationDigest({ to, name: pending.name, items: pending.items.slice(0, 20), client: pending.client }));
  } catch (err) {
    console.error(`No se pudo enviar el resumen de avisos a ${to}:`, (err as Error).message);
  }
}

/** Al apagar el servidor (despliegue), se envía lo que esté en cola en vez de perderlo. */
export async function flushAll(): Promise<void> {
  await Promise.all([...queue.keys()].map(flush));
}

// ───────── Disparar un aviso ─────────

interface Target {
  recipient: db.Recipient;
  email: string | null;
  name: string;
  client: boolean;
}

export function notify(
  type: EventType,
  ctx: {
    /** null = lo dispara el sistema (p. ej. la sincronización de reuniones). */
    actor: Viewer | null;
    projectId: number | null;
    taskId?: number | null;
    title: string;
    body?: string;
    /** Ruta dentro de partners, p. ej. /proyectos/3?tarea=12 */
    path: string;
    /** Para team_assigned: la cuenta del equipo asignada. */
    accountId?: number;
    /** Solo el aviso en la app: el correo lo manda quien llama (p. ej. el avance completo). */
    skipEmail?: boolean;
  },
): void {
  try {
    const s = getSettings();
    const pref = s.events[type];
    if (!pref.app && !pref.email && !pref.telegram) return;
    const audience = EVENTS[type].audience;
    const project = ctx.projectId ? db.getProject(ctx.projectId) : undefined;
    // Solo los avisos para ti pueden no tener proyecto (p. ej. una reunión aún sin asociar).
    if (!project && audience !== 'owner') return;
    const actorAccount = !ctx.actor || ctx.actor.kind === 'owner' ? null : ctx.actor.account.id;
    const targets: Target[] = [];

    if (audience === 'owner') {
      targets.push({ recipient: { kind: 'owner' }, email: SUPERADMIN_EMAIL, name: '', client: false });
    } else if (audience === 'staff') {
      if (ctx.actor?.kind !== 'owner') targets.push({ recipient: { kind: 'owner' }, email: SUPERADMIN_EMAIL, name: '', client: false });
      for (const a of db.listTeam()) {
        if (!a.active || a.id === actorAccount) continue;
        targets.push({ recipient: { kind: 'account', id: a.id }, email: s.teamEmail ? a.email : null, name: a.name, client: false });
      }
    } else if (audience === 'team' && ctx.accountId && ctx.accountId !== actorAccount) {
      const a = db.getAccount(ctx.accountId);
      if (a?.active && a.role === 'team') targets.push({ recipient: { kind: 'account', id: a.id }, email: a.email, name: a.name, client: false });
    } else if (audience === 'client' && project) {
      // Todas las personas del cliente que ven el proyecto (p. ej. el ejecutivo que lo lleva), menos quien lo hizo.
      const task = ctx.taskId ? db.getTask(ctx.taskId) : undefined;
      for (const a of db.projectClientAccounts(project.id)) {
        if (a.id === actorAccount) continue;
        // Quien solo ve sus tareas recibe solo los avisos de sus tareas.
        if (a.own_tasks && !(task && accountOwnsTask(a, task, project))) continue;
        targets.push({ recipient: { kind: 'account', id: a.id }, email: a.email, name: a.name, client: true });
      }
    }

    const body = (ctx.body ?? '').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
    for (const t of targets) {
      // Lo que tú apagas vale para todos; cada persona puede además apagar lo suyo en «Mi cuenta».
      const own = t.recipient.kind === 'account' ? db.getPersonalPrefs(t.recipient.id)[type] : undefined;
      const app = pref.app && own?.app !== false;
      const email = pref.email && own?.email !== false;
      if (app) {
        db.createNotification(t.recipient, {
          projectId: project?.id ?? null,
          taskId: ctx.taskId,
          type,
          title: ctx.title,
          body,
          link: ctx.path,
          collapse: type === 'client_status',
        });
        // También en los dispositivos donde la persona activó las notificaciones (celular, iPad, Mac).
        pushTo(t.recipient, { title: ctx.title, body: body || (project?.name ?? ''), path: ctx.path, tag: ctx.taskId ? `${type}-${ctx.taskId}` : undefined });
      }
      if (pref.telegram && t.recipient.kind === 'owner' && telegramAllowed(type)) {
        telegram.sendAlert({ title: ctx.title, body: body || project?.name, path: ctx.path });
      }
      if (email && t.email && !ctx.skipEmail) {
        enqueueMail(t.email, t.name, t.client, { title: ctx.title, body: body || (project?.name ?? ''), url: `${PARTNERS_URL}${ctx.path}` }, s.digestMinutes);
      }
    }
  } catch (err) {
    // Un aviso que falla nunca debe romper la acción que lo disparó.
    console.error('No se pudo registrar el aviso:', err);
  }
}

/** Las personas del cliente que ven el proyecto y a las que este aviso les llega por correo (lo permites tú y no lo apagaron en «Mi cuenta»). */
export function clientEmailsFor(type: EventType, projectId: number): db.Account[] {
  if (!getSettings().events[type].email) return [];
  return db.projectClientAccounts(projectId).filter((a) => db.getPersonalPrefs(a.id)[type]?.email !== false);
}

/** Cómo lo lee cada persona en «Mi cuenta» (el texto de Configuración está escrito para ti). */
const PERSONAL_LABEL: Partial<Record<EventType, { client?: string; team?: string }>> = {
  client_comment: { team: 'El cliente comenta una tarea o deja una nota' },
  client_status: { team: 'El cliente cambia el estado de una tarea' },
  client_file: { team: 'El cliente sube un archivo' },
  team_assigned: { team: 'Me asignan una tarea' },
  client_task: { client: 'Tengo una tarea nueva por hacer' },
  staff_update: { client: 'DeerSystems publica un avance del proyecto' },
  staff_comment: { client: 'DeerSystems comenta o me deja una nota' },
  staff_file: { client: 'DeerSystems comparte un archivo' },
  meeting_scheduled: { client: 'Se agenda una reunión' },
  meeting_summary: { client: 'Llega el resumen de una reunión' },
  meeting_to_confirm: { client: 'Tengo una reunión por confirmar' },
  form_requested: { client: 'Tengo un formulario por llenar' },
};

/** Avisos que le pueden llegar a esta persona, con lo que tú permites y lo que ella eligió. */
export function personalSettings(v: Viewer) {
  if (v.kind === 'owner') return [];
  const role = v.kind === 'client' ? 'client' : 'team';
  const global = getSettings().events;
  const mine = db.getPersonalPrefs(v.account.id);
  return (Object.keys(EVENTS) as EventType[])
    .filter((k) => PERSONAL_LABEL[k]?.[role])
    .map((key) => ({
      key,
      label: PERSONAL_LABEL[key]![role]!,
      // Si tú lo apagaste para todos, aparece desactivado y no se puede encender.
      allowed: { app: global[key].app, email: global[key].email && (role === 'client' || key === 'team_assigned' || getSettings().teamEmail) },
      app: global[key].app && mine[key]?.app !== false,
      email: global[key].email && mine[key]?.email !== false,
    }));
}

export function savePersonal(v: Viewer, body: Record<string, unknown>) {
  if (v.kind === 'owner') return [];
  const prefs = db.getPersonalPrefs(v.account.id);
  const allowed = new Set(personalSettings(v).map((p) => p.key));
  for (const [k, val] of Object.entries((body.events ?? {}) as Record<string, { app?: unknown; email?: unknown }>)) {
    if (!allowed.has(k as EventType) || !val) continue;
    prefs[k] = {
      ...prefs[k],
      ...(typeof val.app === 'boolean' ? { app: val.app } : {}),
      ...(typeof val.email === 'boolean' ? { email: val.email } : {}),
    };
  }
  db.setPersonalPrefs(v.account.id, prefs);
  return personalSettings(v);
}
