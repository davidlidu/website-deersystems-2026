import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

// ───────── API ─────────

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Tiempo máximo de una consulta (GET). Las acciones no lo tienen: generar con IA puede tardar varios minutos. */
const GET_TIMEOUT_MS = 45_000;

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path.startsWith('/') ? path : `/api/${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: method === 'GET' ? AbortSignal.timeout(GET_TIMEOUT_MS) : undefined,
    });
  } catch (err) {
    throw new ApiError(
      0,
      (err as Error).name === 'TimeoutError'
        ? 'El servidor tardó demasiado en responder. Inténtalo de nuevo.'
        : 'No hay conexión con el servidor. Revisa tu internet e inténtalo de nuevo.',
    );
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) {
    apiCache.clear();
    navigate('/login');
    throw new ApiError(401, 'Tu sesión venció. Vuelve a entrar.');
  }
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Error ${res.status}`);
  return data as T;
}

/** Carga datos al montar (y cuando cambian las dependencias); `reload` vuelve a pedirlos. */
/**
 * Lo último que se vio de las pantallas principales: al volver a una se muestra al instante y se refresca por detrás
 * (solo con `keep`, en vistas de consulta). Vive en memoria: se va al recargar la página, al salir o al cambiar de
 * cuenta (esas acciones recargan la página).
 */
const apiCache = new Map<string, unknown>();
const CACHE_MAX = 40;
function remember(path: string, data: unknown): void {
  apiCache.delete(path);
  apiCache.set(path, data);
  if (apiCache.size > CACHE_MAX) apiCache.delete(apiCache.keys().next().value!);
}
export const clearApiCache = () => apiCache.clear();

export function useApi<T>(path: string | null, opts: { keep?: boolean } = {}) {
  const keep = !!opts.keep;
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>(() => ({
    data: keep && path ? ((apiCache.get(path) as T | undefined) ?? null) : null,
    error: null,
    loading: !!path,
  }));
  // Si cambia la ruta (otro mes, otro filtro) antes de que llegue la respuesta anterior, esa respuesta vieja se descarta.
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    const cached = keep ? (apiCache.get(path) as T | undefined) : undefined;
    setState((s) => (cached !== undefined ? { data: cached, error: null, loading: true } : { ...s, loading: true }));
    try {
      const data = await api<T>('GET', path);
      if (keep) remember(path, data);
      if (n === seq.current) setState({ data, error: null, loading: false });
    } catch (err) {
      if (n === seq.current) setState({ data: null, error: (err as Error).message, loading: false });
    }
  }, [path, keep]);
  useEffect(() => {
    load();
  }, [load]);
  return {
    ...state,
    reload: load,
    // Lo que deja una acción es lo más nuevo: una recarga que siga en camino ya no lo pisa.
    setData: (data: T) => {
      seq.current++;
      if (keep && path) remember(path, data);
      setState({ data, error: null, loading: false });
    },
  };
}

/**
 * Carga una parte de la app que se descarga aparte (una pantalla, el generador de PDF). Al publicar una versión nueva
 * esos archivos cambian de nombre: una pestaña que quedó abierta pide el viejo, que ya no existe, y la pantalla quedaba
 * en blanco. En ese caso se recarga la página una vez (trae la versión nueva y abre la misma dirección).
 */
export function loadChunk<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((err: unknown) => {
    const key = 'ds:chunk-reload';
    let last = 0;
    try {
      last = Number(sessionStorage.getItem(key)) || 0;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {
      /* sin almacenamiento: igual se intenta una vez */
    }
    // Si ya se recargó hace poco y sigue fallando, no se entra en un ciclo: se muestra el error.
    if (Date.now() - last > 30_000) {
      location.reload();
      return new Promise<T>(() => {});
    }
    console.error(err);
    throw new Error('No se pudo cargar esta parte del portal. Revisa tu conexión y recarga la página.');
  });
}

// ───────── Router mínimo (History API) ─────────

const listeners = new Set<() => void>();
window.addEventListener('popstate', () => listeners.forEach((l) => l()));

export function navigate(to: string, replace = false): void {
  if (to === location.pathname + location.search) return;
  history[replace ? 'replaceState' : 'pushState'](null, '', to);
  listeners.forEach((l) => l());
  window.scrollTo(0, 0);
}

export function useLocation() {
  const href = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => location.pathname + location.search,
  );
  const url = new URL(href, location.origin);
  return { path: url.pathname.replace(/\/+$/, '') || '/', query: url.searchParams };
}

/** "/proyectos/:id" contra "/proyectos/12" → { id: "12" } o null. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/');
  const s = path.split('/');
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

// ───────── Tipos compartidos con el servidor ─────────

export type Role = 'owner' | 'team' | 'client';

export interface Me {
  /** Ya terminó el tour guiado: no se vuelve a mostrar solo. */
  tourDone?: boolean;
  email: string;
  name: string;
  role: Role;
  proposalsUrl?: string;
  client?: { id: number; name: string };
  /** Cliente: si ve pagos, precios y cuentas de cobro (una persona adicional, p. ej. un ejecutivo, puede no verlos). */
  billing?: boolean;
  /** Persona del equipo del cliente que solo ve sus tareas (las asignadas y las entregas que revisa). */
  ownTasks?: boolean;
  /** «Ver como»: eres tú mirando con los permisos de esta persona (solo lectura). */
  preview?: boolean;
}

/** Tú y las personas del cliente con permiso de pagos ven valores; el equipo, nunca. */
export const seesMoney = (me: Me) => me.role === 'owner' || (me.role === 'client' && me.billing !== false);

export type TaskStatus = 'pendiente' | 'en_progreso' | 'en_revision' | 'bloqueada' | 'completada';
export type Side = 'deersystems' | 'cliente';

export const STATUS: Record<TaskStatus, string> = {
  pendiente: 'Pendiente',
  en_progreso: 'En progreso',
  en_revision: 'En revisión',
  bloqueada: 'Bloqueada',
  completada: 'Completada',
};
export const STATUSES = Object.keys(STATUS) as TaskStatus[];
/** Lo que puede elegir el cliente en sus tareas. */
export const CLIENT_STATUSES: TaskStatus[] = ['pendiente', 'en_progreso', 'en_revision'];

export const PROJECT_STATUS = { activo: 'Activo', pausado: 'En espera', finalizado: 'Finalizado' } as const;
export type ProjectStatus = keyof typeof PROJECT_STATUS;

export interface Progress {
  total: number;
  done: number;
  percent: number;
}

export interface ProjectSummary {
  id: number;
  clientId: number;
  clientName: string;
  name: string;
  approvedOption: string;
  status: ProjectStatus;
  /** En espera desde (AAAA-MM-DD). */
  pausedAt?: string | null;
  startDate: string | null;
  endDate: string | null;
  approvedAt: string;
  progress: Progress;
  proposalUrl?: string | null;
  /** Solo equipo: tareas atrasadas y entregas en revisión (0 si está en espera o finalizado). */
  attention?: { overdue: number; review: number };
}

export interface Task {
  id: number;
  phaseId: number | null;
  title: string;
  description: string;
  status: TaskStatus;
  side: Side;
  assigneeId: number | null;
  assigneeName: string | null;
  /** Persona del cliente a cargo (proyectos compartidos), solo en tareas del cliente. */
  clientAssignee?: string | null;
  /** Entregas al cliente: la persona del cliente que la revisa. */
  clientReviewer?: string | null;
  /** De todos: tú, tu equipo, el cliente y su equipo. */
  everyone?: boolean;
  startDate: string | null;
  dueDate: string | null;
  completedAt: string | null;
  source: 'propuesta' | 'manual' | 'reunion';
  /** Reunión con el cliente: se marca con la franja naranja. */
  isMeeting: boolean;
  /** El proyecto está en espera: el cronograma no corre y nada sale atrasado. */
  onHold?: boolean;
  comments: number;
  files: number;
  canChangeStatus: boolean;
  canEdit: boolean;
  /** Entrega al cliente: la revisa y aprueba o pide ajustes. Las demás tareas del equipo son operativas. */
  clientDelivery: boolean;
  /** Entregas y ajustes: rondas pedidas, incluidas en el proyecto (0 = sin límite) y quién aprobó. */
  revisionRound: number;
  revisionsIncluded: number;
  approvedAt: string | null;
  approvedBy: string | null;
  /** Puede aprobar o pedir ajustes (cliente: en revisión; equipo: también reabrir una completada). */
  canReview: boolean;
}

export interface Note {
  id: number;
  taskId: number | null;
  kind: 'nota' | 'avance';
  visibility: 'shared' | 'internal';
  authorKind: Role;
  authorName: string;
  body: string;
  /** Lo redactó el generador de avances con IA. */
  ai: boolean;
  /** Avances: cuándo se le envió completo al cliente por correo; null = solo está en el portal. */
  emailedAt: string | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
  canDelete: boolean;
}

export interface Attachment {
  id: number;
  taskId: number | null;
  name: string;
  mime: string;
  size: number;
  visibility: 'shared' | 'internal';
  authorKind: Role;
  authorName: string;
  createdAt: string;
  canDelete: boolean;
  canChangeVisibility: boolean;
  /** Visor de Drive (o vista del portal para imágenes y PDF); null si no hay vista disponible. */
  viewUrl: string | null;
  downloadName: string;
  linked: boolean;
  /** Página HTML publicada por el servidor: viewUrl la abre en el portal (con sus animaciones). */
  page: boolean;
  /** La página se abre sin iniciar sesión (anexa al correo de cierre). */
  publicPage?: boolean;
  /** Se abre sin iniciar sesión con su enlace público. */
  isPublic?: boolean;
  /** El enlace público (solo lo recibe el administrador). */
  publicUrl?: string | null;
}

export interface AppNotification {
  id: number;
  type: string;
  title: string;
  body: string;
  link: string;
  read: boolean;
  createdAt: string;
}

/** Sube un archivo tal cual (sin JSON). Devuelve la respuesta del servidor. */
export async function upload<T>(path: string, file: File, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams({ filename: file.name, ...params });
  const res = await fetch(`/api/${path}?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Error ${res.status}`);
  return data as T;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export type MeetingStatus = 'programada' | 'esperando' | 'borrador' | 'aprobada' | 'sin_transcripcion' | 'error' | 'descartada';

export const MEETING_STATUS: Record<MeetingStatus, string> = {
  programada: 'Programada',
  esperando: 'Esperando transcripción',
  borrador: 'Por revisar',
  aprobada: 'Enviada',
  sin_transcripcion: 'Sin transcripción',
  error: 'Error de IA',
  descartada: 'Descartada',
};

export interface Meeting {
  id: number;
  projectId: number | null;
  projectName: string | null;
  /** Fase del proyecto; null = fuera de las fases. */
  phaseId?: number | null;
  /** proyecto = seguimiento; discovery / proposal = llamadas comerciales; cliente = reunión con un cliente sin proyecto. */
  kind?: 'proyecto' | 'discovery' | 'proposal' | 'cliente';
  prospect?: { company: string; contact: string; email: string } | null;
  /** Solo tú: la propuesta de la Proposal Call y si ya se envió. */
  proposal?: { id: number; title: string; slug: string; url: string; version: number; active: boolean; views: number } | null;
  proposalSentAt?: string | null;
  proposalSentTo?: string[];
  clientId: number | null;
  clientName: string | null;
  title: string;
  startAt: string;
  endAt: string;
  meetUrl: string | null;
  status: MeetingStatus;
  /** Reservada en Calendar, aún sin invitar al cliente (se confirma con él). */
  tentative?: boolean;
  /** Solo tú: a quién se invitará al confirmarla. */
  pendingAttendees?: string[];
  /** Reserva: otro día y hora que propuso el cliente (tú y el cliente lo ven). */
  clientProposal?: { startAt: string; endAt: string; note: string; by: string; at: string } | null;
  /** El cliente puede confirmar esta reserva o proponer otro horario. */
  canRespond?: boolean;
  /** Reunión confirmada que el cliente puede pedir reagendar. */
  canReschedule?: boolean;
  attendees: { email: string; name: string; side: 'deersystems' | 'cliente' | 'otro' }[];
  summary?: string;
  agreements?: string[];
  taskIds?: number[];
  approvedAt?: string | null;
  calendarUrl?: string | null;
  proposedTasks?: { title: string; description: string; side: Side; dueDate: string | null; assigneeId?: number | null; clientAssignee?: string }[];
  /** Personas del cliente a las que se les pueden asignar las tareas del resumen (equipo del proyecto, portal y asistentes). */
  clientPeople?: string[];
  /** Ajustes que el cliente pidió en la reunión sobre entregas que ya existen (detectados por la IA). */
  proposedChanges?: { taskId: number; request: string; title: string; status: TaskStatus; round: number }[];
  /** Formularios que la IA sugiere enviarle al cliente para aclarar o reunir información. */
  proposedForms?: { title: string; why: string; fields: { type: string; label: string; help: string; required: boolean; options: string[] }[] }[];
  /** Reuniones que se acordaron en la conversación, para agendarlas desde el resumen. */
  proposedMeetings?: {
    title: string;
    date: string | null;
    time: string | null;
    durationMinutes: number | null;
    agenda: string;
    who: string;
    scheduledId?: number | null;
    dismissed?: boolean;
  }[];
  hasTranscript?: boolean;
  /** Hay grabación de Meet (se reproduce en meetings/:id/recording). */
  hasRecording?: boolean;
  /** Solo el administrador: transcripción y grabación ocultas al cliente en esta reunión; enlace a la grabación en Drive. */
  clientHidden?: boolean;
  recordingUrl?: string | null;
  transcriptSource?: 'meet' | 'manual' | 'drive' | 'gemini' | null;
  transcriptUrl?: string | null;
  transcript?: string | null;
  ai?: { provider: string; model: string; costUsd: number; latencyMs: number; fallbackReason?: string | null } | null;
  error?: string | null;
  sentTo?: string[];
  /** Solo tú: la cuenta principal del cliente y su correo de contacto. */
  clientContacts?: { email: string; name: string; label: string }[];
}

/** «jueves, 26 de noviembre, 10:00 a. m.» en hora de Colombia. */
export const formatMeetingLong = (iso: string) =>
  new Date(iso).toLocaleString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' });

/** Avisa a la cabecera que cambiaron las reuniones por confirmar (para recargar el aviso). */
export const PENDING_MEETINGS_EVENT = 'ds:pending-meetings';

export function formatMeetingTime(iso: string): string {
  return new Date(iso).toLocaleString('es-CO', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

export interface ActivityItem {
  id: number;
  taskId: number | null;
  actorKind: Role;
  actorName: string;
  type: string;
  data: Record<string, unknown>;
  internal: boolean;
  createdAt: string;
}

export interface ProjectDetail extends ProjectSummary {
  /** Solo equipo: reuniones que aún no ocurren (se cancelan al finalizar el proyecto). */
  upcomingMeetings?: UpcomingMeeting[];
  /** Solo en la respuesta de finalizarlo: las reuniones que se cancelaron. */
  meetingsCancelled?: CancelledMeetings;
  scope: string;
  approvalNotes: string;
  pricing?: string;
  /** Solo equipo: el proyecto publica solo el avance del día a las 5:00 p. m. */
  autoUpdates?: boolean;
  /** Rondas de ajustes del proyecto (null = las de Configuración) y las que rigen. */
  revisionRounds: number | null;
  revisionsIncluded: number;
  /** Solo equipo: el equipo del proyecto compartido (quién hace qué y con qué habilidades). */
  people?: ProjectPerson[];
  /** Persona del cliente que solo ve sus tareas (equipo del cliente en un proyecto compartido). */
  ownTasksOnly?: boolean;
  /** TRM fija del proyecto (pagos en USD), si la tiene. */
  trm?: { trm: number; date: string | null } | null;
  /** Solo tú: el cliente final de la agencia en Nexo Bot (en implementación o en vivo). */
  nexobot?: {
    plan: string;
    planName: string;
    endClient: string;
    clientId: string | null;
    error: string | null;
    liveAt: string | null;
    url: string | null;
    /** Lo negociado en la propuesta: mensualidad pactada y permanencia. */
    terms: NexoTerms | null;
    /** Viene de pauta de la agencia (evidencia y estado de la revisión). */
    ads: NexoAds | null;
  } | null;
  phases: { id: number; name: string }[];
  tasks: Task[];
}

/** Persona del equipo de un proyecto compartido. 'yo' = DeerSystems (tú), el orquestador. */
export interface ProjectPerson {
  key: string;
  name: string;
  side: Side;
  skills: string;
  accountId: number | null;
  lead: boolean;
}

/** Quién hace una tarea, en corto: «Paula», «Cliente · Ana», «DeerSystems». */
export const taskOwner = (t: Pick<Task, 'side' | 'assigneeName' | 'clientAssignee' | 'everyone'>) =>
  t.everyone ? 'Todos' : t.side === 'cliente' ? (t.clientAssignee ? `Cliente · ${t.clientAssignee}` : 'Cliente') : (t.assigneeName ?? 'DeerSystems');

export interface TeamMember {
  id: number;
  name: string;
  email: string;
  active: boolean;
  lastLoginAt: string | null;
}

// ───────── Formato ─────────

/**
 * Formateadores reutilizables: crear un Intl.DateTimeFormat (lo que hace por dentro cada toLocaleDateString) es caro,
 * y en el calendario se formatean miles de fechas por render.
 */
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const numberFormats = new Map<string, Intl.NumberFormat>();
/** Igual que dateFormat, para números y dinero: en Facturación se formatean miles de montos por pantalla. */
export function numberFormat(opts: Intl.NumberFormatOptions = {}, locale = 'es-CO'): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(opts)}`;
  let f = numberFormats.get(key);
  if (!f) numberFormats.set(key, (f = new Intl.NumberFormat(locale, opts)));
  return f;
}

export function dateFormat(locale: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(opts)}`;
  let f = dateFormats.get(key);
  if (!f) dateFormats.set(key, (f = new Intl.DateTimeFormat(locale, opts)));
  return f;
}

export function formatDate(iso: string | null | undefined, withYear = true): string {
  if (!iso) return '—';
  // Las fechas "YYYY-MM-DD" son días, no instantes: se leen en hora local para no correrse un día.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso);
  return dateFormat('es-CO', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) }).format(d);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return dateFormat('es-CO', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

export const usd = (n: number) =>
  `US$ ${numberFormat({ minimumFractionDigits: n > 0 && n < 0.01 ? 4 : 2, maximumFractionDigits: n < 0.01 ? 4 : 2 }).format(n)}`;

export const compact = (n: number) => numberFormat({ notation: 'compact', maximumFractionDigits: 1 }).format(n);

/** Hoy en Bogotá, como "YYYY-MM-DD". */
let todayAt = 0;
let todayIso = '';
export const today = () => {
  // Se llama miles de veces por render (isOverdue): se recalcula a lo sumo cada 10 s.
  const now = Date.now();
  if (now - todayAt > 10_000) {
    todayIso = dateFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    todayAt = now;
  }
  return todayIso;
};
/** Días desde una fecha AAAA-MM-DD hasta hoy (Bogotá). */
export const daysLate = (iso: string) => Math.max(0, Math.round((Date.parse(`${today()}T12:00:00`) - Date.parse(`${iso}T12:00:00`)) / 86_400_000));

/** Atrasada: con fecha vencida y sin completar. Las de un proyecto en espera no cuentan (el cronograma no corre). */
export const isOverdue = (t: Pick<Task, 'dueDate' | 'status'> & { onHold?: boolean }) => !!t.dueDate && t.status !== 'completada' && !t.onHold && t.dueDate < today();

// ───────── Fechas de calendario ("YYYY-MM-DD", sin zona horaria) ─────────

const parseDay = (iso: string) => new Date(`${iso}T12:00:00`);
const toDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function addDays(iso: string, days: number): string {
  const d = parseDay(iso);
  d.setDate(d.getDate() + days);
  return toDay(d);
}

export const daysBetween = (a: string, b: string) => Math.round((parseDay(b).getTime() - parseDay(a).getTime()) / 86_400_000);

/** Lunes de la semana del día dado. */
export function startOfWeek(iso: string): string {
  const day = (parseDay(iso).getDay() + 6) % 7;
  return addDays(iso, -day);
}

export function startOfMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

export function addMonths(iso: string, n: number): string {
  const d = parseDay(startOfMonth(iso));
  d.setMonth(d.getMonth() + n);
  return toDay(d);
}

/** 6 semanas × 7 días que cubren el mes, empezando en lunes. */
export function monthGrid(iso: string): string[] {
  const first = startOfWeek(startOfMonth(iso));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

export function dayLabel(iso: string, opts: Intl.DateTimeFormatOptions): string {
  return dateFormat('es-CO', opts).format(parseDay(iso));
}

/** Relativo y corto: "hace 5 min", "ayer", "12 oct". */
export function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'ahora';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86_400) return `hace ${Math.floor(s / 3600)} h`;
  if (s < 172_800) return 'ayer';
  return new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
}

export type Currency = 'USD' | 'COP';

/** Pago del proyecto según la propuesta. Lo de sincronización con el Gestor solo llega para el administrador. */
export interface Payment {
  id: number;
  label: string;
  percent: number | null;
  amount: number;
  currency: Currency;
  dueDate: string | null;
  paid: boolean;
  paidAt: string | null;
  /** Pagada con los abonos de su cuenta de cobro (no con un abono propio de la cuota). */
  paidByInvoice?: boolean;
  /** Cuenta de cobro que generó la cuota (si la tiene). */
  invoiceId: number | null;
  invoiceNumber: string | null;
  amountCop?: number | null;
  trm?: number | null;
  /** Medio del abono de la cuota (p. ej. «ARQ») y su nota: lo recibido y la comisión. Solo para ti. */
  method?: string;
  receiptNotes?: string;
  /** Vía ARQ: sigue en tu saldo de ARQ (sin pasar a pesos; su ingreso aún no va al Gestor). */
  arqPending?: boolean;
  convertedAt?: string | null;
  arq?: ArqState | null;
  sync?: 'ok' | 'error' | null;
  syncError?: string | null;
  syncedAt?: string | null;
  /** Abono de la cuota (solo tú). */
  receiptId?: number | null;
  amountCopReceived?: number | null;
  /** La cuota está unida con otras en una sola entrada del Gestor. */
  financeGroup?: string | null;
}

/** "USD 1.500" / "COP 3.200.000": sin decimales si no hacen falta. */
export const money = (n: number, currency: Currency) =>
  `${currency} ${numberFormat({ minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(n)}`;

/** Pago en edición (aún sin guardar): los números como texto, tal como se escriben. */
export type PaymentDraft = { label: string; percent: string; amount: string; currency: Currency; dueDate: string };

export const emptyDraft = (currency: Currency = 'COP'): PaymentDraft => ({ label: '', percent: '', amount: '', currency, dueDate: '' });

export const draftBody = (d: PaymentDraft) => ({
  label: d.label,
  percent: d.percent ? Number(d.percent) : null,
  amount: Number(d.amount),
  currency: d.currency,
  dueDate: d.dueDate || null,
});

// ───────── Facturación ─────────

/** Cuenta de cobro en listas y reportes. `totalCop` es siempre en pesos. */
export interface InvoiceSummary {
  id: number;
  number: string;
  date: string;
  dueDate: string | null;
  clientId: number;
  clientName: string;
  projectId: number | null;
  projectName: string | null;
  currency: Currency;
  exchangeRate: number | null;
  total: number;
  totalCop: number;
  status: 'emitida' | 'anulada';
  applied: number;
  paid: boolean;
  sentAt: string | null;
  imported: boolean;
}

export interface InvoiceItem {
  id?: number;
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
}

export interface BillingProfile {
  name: string;
  docType: string;
  docNumber: string;
  personType: string;
  address: string;
  city: string;
  phone: string;
  email: string;
  bankInfo: string;
  /** Datos para pagos en dólares (cuenta en EE. UU.). */
  bankInfoUsd?: string;
  /** Texto legal en letra pequeña (art. 616-2 del ET, etc.). */
  legalNote: string;
  signatureName: string;
  signatureDoc: string;
  defaultNotes: string;
  defaultDueDays: number;
  logo: string | null;
  signature: string | null;
  qr: string | null;
}

export interface BillingClient {
  id: number;
  name: string;
  contactName: string;
  docType: string;
  docNumber: string;
  city: string;
  address: string;
  phone: string;
  email: string | null;
  /** A quién se propone enviar la cuenta de cobro (contacto más los correos adicionales que la reciben). */
  invoiceEmails?: string[];
}

/** Entrada unida del Gestor: varios abonos del mismo cliente en un solo ingreso. */
export interface ReceiptGroup {
  ref: string;
  date: string | null;
  total: number;
  members: { id: number; date: string; amountCop: number; label: string; self: boolean }[];
}

/** Abono (lo que entró). Los datos del Gestor solo llegan al administrador. */
export interface ReceiptApplication {
  invoiceId: number;
  number: string;
  amountCop: number;
}

/** Un pago vía ARQ: dólares que entraron, cuánto ya pasaste a pesos (y en cuántos pesos) y cuánto sigue en ARQ. */
export interface ArqState {
  usd: number;
  convertedUsd: number;
  convertedCop: number;
  leftUsd: number;
  /** Fecha en que terminaste de pasarlo a pesos (null: sigue todo o parte en ARQ). */
  convertedAt: string | null;
  pending: boolean;
}

export interface Receipt {
  id: number;
  clientId?: number;
  clientName?: string;
  projectId?: number | null;
  invoiceId: number | null;
  invoiceNumber?: string | null;
  /** Cuentas de cobro a las que quedó aplicado y cuánto a cada una (varias si el abono se repartió). */
  applications?: ReceiptApplication[];
  /** Lo que no quedó en ninguna cuenta de cobro: a favor en la cuenta del cliente. */
  unappliedCop?: number;
  /** En el detalle de una cuenta de cobro: lo que le tocó a ella de este abono. */
  appliedCop?: number;
  paymentId?: number | null;
  amountCop: number;
  currency: Currency;
  amount: number;
  trm?: number | null;
  date: string;
  method: string;
  notes?: string;
  proofUrl?: string | null;
  sync?: 'ok' | 'error' | null;
  syncError?: string | null;
  syncedAt?: string | null;
  /** false = este abono no se envía al Gestor financiero. */
  sendToFinance?: boolean;
  /** Registrado en modo «Poner al día» (no fue al Gestor). */
  catchUp?: boolean;
  /** Pago vía ARQ: dólares que entraron a ARQ y si ya los pasaste a pesos (pending: sigue en ARQ, sin ir al Gestor). */
  arq?: ArqState | null;
  /** Descripción con la que queda el ingreso en el Gestor. */
  financeDescription?: string | null;
  /** La descripción del Gestor se escribió a mano (o vino de SmartBilling). */
  customDescription?: boolean;
  /** Entrada unida del Gestor: varios abonos en un solo ingreso. */
  group?: ReceiptGroup | null;
  imported?: boolean;
  createdAt?: string;
}

export interface InvoiceDetail extends InvoiceSummary {
  notes: string;
  /** Link de pago en línea (Wompi), solo si lo activaste para esta cuenta de cobro. */
  payUrl: string | null;
  items: InvoiceItem[];
  client: BillingClient;
  receipts: Receipt[];
  profile: BillingProfile;
  /** Solo para DeerSystems: cada correo con la cuenta de cobro, del más reciente al más antiguo. */
  sends?: InvoiceSend[];
}

export interface InvoiceSend {
  at: string;
  /** Vacío: envío anterior al historial (no quedaron guardados los destinatarios). */
  to: string[];
  files: string[];
  scheduled: boolean;
}

export interface Statement {
  /** catchUp: lo registrado en «Poner al día», que no cuenta en lo abonado ni en el saldo. */
  totals: { invoiced: number; paid: number; balance: number; catchUp?: number };
  invoices: InvoiceSummary[];
  receipts: Receipt[];
  /** El plan de pagos de los proyectos (en pesos): para clientes a los que no se les emite cuenta de cobro. */
  plan?: {
    total: number;
    paid: number;
    pending: number;
    usdWithoutTrm: number;
    /** Pagos en USD ya pagados sin valor en pesos ni TRM. */
    usdPaidWithoutTrm?: number;
    /** Pagos vencidos (sin pagar, con fecha anterior a hoy). */
    overdue?: { count: number; cop: number; usdWithoutTrm: number };
    upcoming: { label: string; projectName: string; dueDate: string | null; amount: number; currency: Currency; amountCop: number | null }[];
  };
  howToPay?: { name: string; docType: string; docNumber: string; bankInfo: string; bankInfoUsd?: string; qr: string | null };
}

/**
 * El saldo del cliente: con sus cuentas de cobro o, si el plan de pagos de sus proyectos es mayor (clientes a los
 * que no se les emite cuenta de cobro), con el plan. Así no aparece «Facturado $0» con lo pagado como saldo a favor.
 */
export function accountSummary(s: Statement) {
  const plan = s.plan;
  const byPlan = !!plan && (plan.total > 0 || plan.usdWithoutTrm > 0 || (plan.usdPaidWithoutTrm ?? 0) > 0) && plan.total >= s.totals.invoiced;
  const base = byPlan ? plan!.total : s.totals.invoiced;
  // Lo de «Poner al día» solo marca como pagadas cuentas viejas (de antes de Partners) cuyo dinero ya está en los abonos
  // reales: no suma al pago ni cambia el saldo.
  const caughtUp = s.totals.catchUp ?? 0;
  const paid = byPlan ? Math.max(s.totals.paid, plan!.paid) : s.totals.paid;
  // Lo que está en dólares sin TRM no se puede sumar a los pesos: va aparte (si todo lo pendiente es en USD, se muestra en USD).
  const usdWithoutTrm = plan?.usdWithoutTrm ?? 0;
  const usdPaid = plan?.usdPaidWithoutTrm ?? 0;
  // Vencido: con cuentas de cobro, las que pasaron su fecha límite y aún deben algo; con plan de pagos, las cuotas con
  // fecha pasada. Siempre dice a qué se refiere (refs), para que no se confunda con el saldo.
  const lateInvoices = byPlan
    ? []
    : s.invoices
        .filter((i) => i.status !== 'anulada' && !i.paid && !!i.dueDate && i.dueDate < today())
        .map((i) => ({ ref: i.number, due: Math.max(0, Math.round((i.totalCop - (i.applied ?? 0)) * 100) / 100) }))
        .filter((i) => i.due >= 0.5);
  const overdue = byPlan
    ? {
        kind: 'plan' as const,
        count: plan?.overdue?.count ?? 0,
        cop: plan?.overdue?.cop ?? 0,
        usd: plan?.overdue?.usdWithoutTrm ?? 0,
        refs: (plan?.upcoming ?? []).filter((u) => u.dueDate && u.dueDate < today()).map((u) => u.label),
      }
    : { kind: 'cuentas' as const, count: lateInvoices.length, cop: lateInvoices.reduce((n, i) => n + i.due, 0), usd: 0, refs: lateInvoices.map((i) => i.ref) };
  const balance = Math.round((base - paid) * 100) / 100;
  // Abonos que no se asignaron a ninguna cuenta de cobro bajan el saldo pero no la cuenta vencida: lo vencido nunca puede
  // ser más que lo que se debe.
  const coveredByUnassigned = overdue.kind === 'cuentas' && overdue.cop > Math.max(0, balance);
  if (coveredByUnassigned) overdue.cop = Math.max(0, balance);
  return {
    byPlan,
    base,
    paid,
    caughtUp,
    balance,
    usdWithoutTrm,
    usdPaid,
    usdTotal: Math.round((usdWithoutTrm + usdPaid) * 100) / 100,
    overdue: { ...overdue, coveredByUnassigned },
  };
}

/** «$ 3.225.000 en 2 cuentas de cobro vencidas (CC 506, 519)» o «… en 2 cuotas del plan con fecha pasada (Anticipo, Entrega 1)». */
export function overdueText(o: ReturnType<typeof accountSummary>['overdue']): string {
  if (!o.count) return '';
  const amount = [o.cop ? formatMoney(o.cop) : '', o.usd ? formatMoney(o.usd, 'USD') : ''].filter(Boolean).join(' + ');
  const what = o.kind === 'cuentas' ? (o.count === 1 ? 'cuenta de cobro vencida' : 'cuentas de cobro vencidas') : o.count === 1 ? 'cuota del plan con fecha pasada' : 'cuotas del plan con fecha pasada';
  const refs = o.refs.length ? ` (${o.kind === 'cuentas' ? 'CC ' : ''}${o.refs.slice(0, 4).join(', ')}${o.refs.length > 4 ? '…' : ''})` : '';
  if (!amount) return '';
  return `${amount} en ${o.count} ${what}${refs}${o.coveredByUnassigned ? ', descontando abonos sin cuenta de cobro asignada' : ''}`;
}

/** Como en SmartBilling: "$ 2.500.000" en COP y "US$ 1.500,00" en USD. */
/** Condiciones de Nexo Bot negociadas con la agencia para un cliente final. */
export interface NexoTerms {
  monthlyPrice: number | null;
  commitmentMonths: number;
}
/** El cliente final llega por pauta de la agencia: evidencia y estado de la revisión en Nexo Bot. */
export interface NexoAds {
  evidence: string[];
  note: string | null;
  implementedByDeer: boolean;
  status?: 'pending' | 'approved' | 'rejected' | null;
  reviewNote?: string | null;
  waivedAt?: string | null;
  waiveBlocked?: boolean;
}
const AD_STATUS: Record<string, string> = { pending: 'evidencia en revisión en Nexo Bot', approved: 'pauta aprobada: sin implementación y primer mes a la mitad', rejected: 'evidencia rechazada' };
/** «Viene de pauta · evidencia en revisión en Nexo Bot». */
export function nexoAdsText(a: NexoAds | null | undefined): string {
  if (!a) return '';
  const waived = a.status === 'approved' && a.waivedAt ? (a.waiveBlocked ? ' · revisa la implementación ya pagada o facturada' : ' · implementación anulada') : '';
  return `Viene de pauta · ${AD_STATUS[a.status ?? 'pending'] ?? 'evidencia enviada'}${a.status === 'rejected' && a.reviewNote ? ` (${a.reviewNote})` : ''}${waived}`;
}
/** « · $350.000/mes pactado · permanencia de 6 meses (hasta el 16 may 2027)». */
export function nexoTermsText(t: NexoTerms | null | undefined, liveAt?: string | null): string {
  if (!t) return '';
  const parts: string[] = [];
  if (t.monthlyPrice !== null) parts.push(`$${t.monthlyPrice.toLocaleString('es-CO')}/mes pactado`);
  if (t.commitmentMonths) {
    let until = '';
    if (liveAt) {
      const d = new Date(liveAt);
      d.setMonth(d.getMonth() + t.commitmentMonths);
      until = ` (hasta el ${d.toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: 'numeric', month: 'short', year: 'numeric' })})`;
    }
    parts.push(`permanencia de ${t.commitmentMonths === 12 ? '1 año' : `${t.commitmentMonths} meses`}${until}`);
  }
  return parts.length ? ` · ${parts.join(' · ')}` : '';
}

export const formatMoney = (n: number, currency: Currency = 'COP') =>
  numberFormat({ style: 'currency', currency, minimumFractionDigits: currency === 'USD' ? 2 : 0, maximumFractionDigits: currency === 'USD' ? 2 : 0 }).format(n || 0);

/**
 * Listas largas por tandas: se pintan las primeras `page` filas y el resto con «Mostrar más». Pintar cientos de filas
 * de una vez es lo que más tarda en pantallas como Facturación. Vuelve a la primera tanda cuando cambia la lista (filtros).
 */
export function usePaged<T>(list: T[], page = 150) {
  const [count, setCount] = useState(page);
  useEffect(() => setCount(page), [list, page]);
  return {
    visible: list.length > count ? list.slice(0, count) : list,
    rest: Math.max(0, list.length - count),
    more: () => setCount((c) => c + page * 2),
    all: () => setCount(Infinity),
  };
}

/** "dd/mm/aaaa", el formato de la cuenta de cobro. */
export const docDate = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

export const formatTrm = (n: number | null | undefined) =>
  n ? numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n) : '—';

/** ¿El HTML tiene texto? (un editor vacío deja "<br>" o "<p></p>"). */
export const hasText = (html: string) => html.replace(/<[^>]+>|&nbsp;/g, '').trim().length > 0;

// ───────── Filtro por fecha (listas de facturación) ─────────

export type DateRange = { mode: 'todas' | 'dia' | 'mes' | 'rango'; day: string; month: string; from: string; to: string };

export const emptyRange = (): DateRange => ({ mode: 'todas', day: today(), month: today().slice(0, 7), from: '', to: '' });

/** ¿La fecha (AAAA-MM-DD) entra en el filtro? */
export function inRange(date: string, r: DateRange): boolean {
  const d = date.slice(0, 10);
  if (r.mode === 'dia') return d === r.day;
  if (r.mode === 'mes') return d.slice(0, 7) === r.month;
  if (r.mode === 'rango') return (!r.from || d >= r.from) && (!r.to || d <= r.to);
  return true;
}


/** Duraciones de una reunión: de 15 minutos a 5 horas. */
export const MEETING_DURATIONS = [15, 30, 45, 60, 90, 120, 150, 180, 210, 240, 270, 300];

/** 45 → «45 min», 90 → «1 h 30 min», 300 → «5 h». */
export const durationLabel = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`);

/** Las duraciones de la lista más la que ya tenga la reunión, si no está entre ellas. */
export const durationOptions = (current?: number) =>
  current && !MEETING_DURATIONS.includes(current) ? [...MEETING_DURATIONS, current].sort((a, b) => a - b) : MEETING_DURATIONS;

export interface UpcomingMeeting {
  id: number;
  title: string;
  startAt: string;
}

export interface CancelledMeetings {
  cancelled: { title: string; startAt: string }[];
  failed: { title: string; startAt: string; error: string }[];
}

/** Aviso antes de finalizar un proyecto que aún tiene reuniones agendadas. */
export function upcomingMeetingsWarning(list: UpcomingMeeting[]): string {
  const when = (m: UpcomingMeeting) => `«${m.title}» (${formatDateTime(m.startAt)})`;
  return list.length === 1
    ? `Se cancelará la reunión ${when(list[0])} y Google avisará a los invitados.`
    : `Se cancelarán ${list.length} reuniones (${list.map(when).join(', ')}) y Google avisará a los invitados.`;
}

/** Resultado para el aviso: « · Se cancelaron 2 reuniones.» y, si alguna falló, cuál. */
export function cancelledMeetingsNote(r: CancelledMeetings | null | undefined): { text: string; error: boolean } {
  if (!r || (!r.cancelled.length && !r.failed.length)) return { text: '', error: false };
  const ok = r.cancelled.length ? ` Se ${r.cancelled.length === 1 ? 'canceló 1 reunión pendiente' : `cancelaron ${r.cancelled.length} reuniones pendientes`}.` : '';
  const bad = r.failed.length ? ` No se pudo cancelar ${r.failed.map((m) => `«${m.title}»`).join(', ')}: ${r.failed[0].error}` : '';
  return { text: ok + bad, error: r.failed.length > 0 };
}
