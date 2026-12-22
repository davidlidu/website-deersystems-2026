import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PARTNERS_URL } from './config.ts';
import { deleteSetting, getSetting, setSetting } from './partners/db.ts';
import { decrypt, encrypt } from './secrets.ts';

export const REDIRECT_URI = `${PARTNERS_URL}/auth/google/callback`;

/**
 * Permisos que pide "Conectar Google". Se piden todos de una vez para no tener que reconectar en
 * cada fase: Gmail (enviar y leer la bandeja para detectar solicitudes de cotización), Drive (solo archivos que crea la
 * app), Calendar (leer y crear eventos) y Meet (transcripciones).
 */
const MEET = 'https://meet.googleapis.com/v2';

export const CONNECT_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/meetings.space.readonly',
  // Activar grabación y transcripción automáticas en las reuniones que crea la plataforma.
  'https://www.googleapis.com/auth/meetings.space.settings',
  // Leer el documento de «Notas de Gemini» que Meet adjunta al evento (trae la pestaña «Transcripción»). Solo lectura.
  'https://www.googleapis.com/auth/documents.readonly',
  // Reproducir en el portal las grabaciones de Meet (quedan en el Drive de la cuenta, no las creó la app). Solo lectura.
  'https://www.googleapis.com/auth/drive.readonly',
];

export function authUrl(state: string, mode: 'login' | 'connect'): string {
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    state,
    scope: mode === 'connect' ? CONNECT_SCOPES.join(' ') : 'openid email',
    prompt: mode === 'connect' ? 'consent select_account' : 'select_account',
    ...(mode === 'connect' ? { access_type: 'offline', include_granted_scopes: 'true' } : {}),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Canjea el código. Devuelve el correo verificado y, al conectar, el refresh token. */
export async function exchangeCode(code: string) {
  const r = await gfetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
    }),
  });
  if (!r.ok) return null;
  const data = (await r.json()) as { id_token?: string; refresh_token?: string; access_token?: string; expires_in?: number; scope?: string };
  // El id_token llega directo de Google por TLS, así que basta con leer sus claims.
  const claims = JSON.parse(Buffer.from(data.id_token?.split('.')[1] ?? '', 'base64url').toString() || '{}');
  if (claims.aud !== GOOGLE_CLIENT_ID || claims.email_verified !== true || typeof claims.email !== 'string') return null;
  return {
    email: (claims.email as string).toLowerCase(),
    refreshToken: data.refresh_token ?? null,
    scopes: (data.scope ?? '').split(' ').filter(Boolean),
  };
}

interface Connection {
  email: string;
  refreshToken: string; // cifrado
  scopes: string[];
  connectedAt: string;
  error?: string;
}

export function saveConnection(email: string, refreshToken: string, scopes: string[]): void {
  setSetting('google', { email, refreshToken: encrypt(refreshToken), scopes, connectedAt: new Date().toISOString() });
  cached = null;
}

export function disconnect(): void {
  const c = getSetting<Connection>('google');
  const token = decrypt(c?.refreshToken);
  if (token) {
    // Revoca en Google; si falla, igual se olvida localmente.
    fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
  }
  deleteSetting('google');
  cached = null;
}

export function connectionStatus() {
  const c = getSetting<Connection>('google');
  if (!c) return { connected: false as const };
  const missing = CONNECT_SCOPES.filter((s) => s.startsWith('https://') && !c.scopes.includes(s));
  return {
    connected: true as const,
    email: c.email,
    connectedAt: c.connectedAt,
    missingScopes: missing,
    error: c.error ?? null,
    meetAuto: getSetting<{ ok: boolean; error: string | null; at: string }>('meet_auto'),
  };
}

/** ¿La cuenta conectada tiene alguno de estos permisos? (p. ej. calendar.events o el antiguo calendar.readonly) */
export function hasAnyScope(...scopes: string[]): boolean {
  const c = getSetting<Connection>('google');
  return !!c && scopes.some((s) => c.scopes.includes(`https://www.googleapis.com/auth/${s}`));
}

export class GoogleError extends Error {}

/**
 * fetch con tiempo máximo hasta que Google responde (no corta la descarga del cuerpo: los archivos de Drive se
 * reenvían en streaming). Una llamada colgada ya no deja la petición ni la sincronización esperando para siempre.
 */
function gfetch(url: string, init: RequestInit = {}, ms = 30_000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new GoogleError('Google no respondió a tiempo. Inténtalo de nuevo.')), ms);
  return fetch(url, { ...init, signal: ctrl.signal })
    .catch((err: unknown) => {
      throw ctrl.signal.aborted ? ctrl.signal.reason : err;
    })
    .finally(() => clearTimeout(timer));
}

let cached: { token: string; expires: number } | null = null;

/** Access token vigente de la cuenta conectada; lo renueva con el refresh token cuando vence. */
export async function accessToken(): Promise<string> {
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  const c = getSetting<Connection>('google');
  const refresh = decrypt(c?.refreshToken);
  if (!c || !refresh) throw new GoogleError('Google no está conectado. Conéctalo en Configuración.');
  const r = await gfetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  });
  const data = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !data.access_token) {
    const error = data.error === 'invalid_grant' ? 'Google revocó el acceso. Vuelve a conectar la cuenta.' : `Google: ${data.error ?? r.status}`;
    setSetting('google', { ...c, error });
    throw new GoogleError(error);
  }
  if (c.error) setSetting('google', { ...c, error: undefined });
  cached = { token: data.access_token, expires: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cached.token;
}

// ───────── Gmail ─────────

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
/** Encabezado con tildes y ñ (RFC 2047). */
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

export interface Mail {
  to: string;
  /** Con copia (separados por coma): p. ej. los demás del hilo al responder una solicitud. */
  cc?: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /** Adjuntos (p. ej. el PDF de la cuenta de cobro). Con `cid`, va en línea dentro del HTML (src="cid:…"). */
  attachments?: { name: string; mime: string; data: Buffer; cid?: string }[];
  /** Responder dentro de un hilo de Gmail: el hilo y el Message-ID del correo que se responde. */
  thread?: { id: string; messageId: string | null };
}

/** Envía desde la cuenta conectada (normalmente ceo@deersystems.net). */
export async function sendMail(mail: Mail): Promise<void> {
  const from = getSetting<Connection>('google')?.email;
  const boundary = `ds-${Date.now().toString(36)}`;
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(mail.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(mail.html),
    `--${boundary}--`,
  ];
  const head = [
    `From: ${header('DeerSystems')} <${from}>`,
    `To: ${mail.to}`,
    ...(mail.cc ? [`Cc: ${mail.cc}`] : []),
    `Subject: ${header(mail.subject)}`,
    ...(mail.replyTo ? [`Reply-To: ${mail.replyTo}`] : []),
    ...(mail.thread?.messageId ? [`In-Reply-To: ${mail.thread.messageId}`, `References: ${mail.thread.messageId}`] : []),
    'MIME-Version: 1.0',
  ];
  let raw: string;
  const b64lines = (d: Buffer) => d.toString('base64').replace(/.{76}/g, '$&\r\n');
  const inline = (mail.attachments ?? []).filter((a) => a.cid);
  const files = (mail.attachments ?? []).filter((a) => !a.cid);
  if (inline.length || files.length) {
    // multipart/mixed → [multipart/related → (multipart/alternative: texto + HTML) + imágenes en línea] + adjuntos.
    const mixed = `${boundary}-m`;
    const related = `${boundary}-r`;
    const content = inline.length
      ? [
          `Content-Type: multipart/related; boundary="${related}"`,
          '',
          `--${related}`,
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          ...body,
          ...inline.flatMap((a) => [
            `--${related}`,
            `Content-Type: ${a.mime}; name="${header(a.name)}"`,
            `Content-ID: <${a.cid}>`,
            `Content-Disposition: inline; filename="${header(a.name)}"`,
            'Content-Transfer-Encoding: base64',
            '',
            b64lines(a.data),
          ]),
          `--${related}--`,
        ]
      : [`Content-Type: multipart/alternative; boundary="${boundary}"`, '', ...body];
    raw = [
      ...head,
      `Content-Type: multipart/mixed; boundary="${mixed}"`,
      '',
      `--${mixed}`,
      ...content,
      ...files.flatMap((a) => [
        `--${mixed}`,
        `Content-Type: ${a.mime}; name="${header(a.name)}"`,
        `Content-Disposition: attachment; filename="${header(a.name)}"`,
        'Content-Transfer-Encoding: base64',
        '',
        b64lines(a.data),
      ]),
      `--${mixed}--`,
    ].join('\r\n');
  } else {
    raw = [...head, `Content-Type: multipart/alternative; boundary="${boundary}"`, '', ...body].join('\r\n');
  }

  const r = await gfetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url'), ...(mail.thread ? { threadId: mail.thread.id } : {}) }),
  });
  if (!r.ok) {
    const data = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new GoogleError(`Gmail no envió el correo: ${data.error?.message ?? r.status}`);
  }
}

// ───────── Gmail: leer la bandeja (solicitudes de cotización) ─────────

export interface InboxMessage {
  id: string;
  threadId: string;
  messageId: string | null;
  from: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  date: string;
  snippet: string;
  text: string;
  labels: string[];
  /** Adjuntos del correo (sin descargar: se bajan con inboxAttachment). */
  attachments: InboxAttachment[];
  /** Ids de los Google Docs enlazados en el correo (p. ej. las notas de Gemini). */
  docIds: string[];
  /** Los demás del hilo (Para y CC del correo, sin el remitente ni tu cuenta): para responder a todos. */
  participants: { email: string; name: string }[];
}

/** «Ana <ana@x.com>, "Pérez, Luis" <luis@y.co>, z@w.com» → lista de correos con nombre. */
export function parseAddresses(header: string): { email: string; name: string }[] {
  const out: { email: string; name: string }[] = [];
  for (const m of header.matchAll(/(?:"([^"]*)"|([^,<"]*?))\s*<([^>]+)>|([^\s,<>"]+@[^\s,<>"]+)/g)) {
    const email = (m[3] ?? m[4] ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
    out.push({ email, name: (m[1] ?? m[2] ?? '').trim() });
  }
  return out;
}

export interface InboxAttachment {
  name: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

/** Ids de correos de la bandeja que cumplen la búsqueda de Gmail (los más recientes primero). */
export async function inboxIds(q: string, max = 25): Promise<string[]> {
  const params = new URLSearchParams({ q, maxResults: String(max) });
  const r = await gfetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  const data = (await r.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } };
  if (!r.ok) throw new GoogleError(`Gmail ${r.status}: ${data.error?.message ?? 'no se pudo leer la bandeja'}.`);
  return (data.messages ?? []).map((m) => m.id);
}

interface Part {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: Part[];
  headers?: { name: string; value: string }[];
}

const decodeB64 = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const htmlToText = (h: string) =>
  h
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** El correo completo en texto (prefiere text/plain; si no hay, el HTML sin etiquetas). */
export async function inboxMessage(id: string): Promise<InboxMessage> {
  const r = await gfetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  const m = (await r.json().catch(() => ({}))) as { id: string; threadId: string; snippet?: string; labelIds?: string[]; internalDate?: string; payload?: Part; error?: { message?: string } };
  if (!r.ok) throw new GoogleError(`Gmail ${r.status}: ${m.error?.message ?? 'no se pudo leer el correo'}.`);
  const headers = new Map((m.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  let plain = '';
  let html = '';
  const attachments: InboxAttachment[] = [];
  const walk = (p?: Part) => {
    if (!p) return;
    if (p.filename && p.body?.attachmentId) {
      attachments.push({ name: p.filename, mimeType: p.mimeType ?? 'application/octet-stream', size: p.body.size ?? 0, attachmentId: p.body.attachmentId });
      return;
    }
    if (p.mimeType === 'text/plain' && p.body?.data && !plain) plain = decodeB64(p.body.data);
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = decodeB64(p.body.data);
    for (const c of p.parts ?? []) walk(c);
  };
  walk(m.payload);
  const from = headers.get('from') ?? '';
  const email = (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
  const name = from.replace(/<[^>]+>/, '').replace(/"/g, '').trim();
  return {
    id: m.id,
    threadId: m.threadId,
    messageId: headers.get('message-id') ?? null,
    from,
    fromName: name && name !== email ? name : '',
    fromEmail: email,
    subject: headers.get('subject') ?? '',
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : new Date().toISOString(),
    snippet: m.snippet ?? '',
    text: (plain || htmlToText(html)).trim().slice(0, 40_000),
    labels: m.labelIds ?? [],
    attachments,
    docIds: [...new Set([...`${html}\n${plain}`.matchAll(/docs\.google\.com\/document\/d\/([\w-]{20,})/g)].map((x) => x[1]))],
    participants: (() => {
      const me = (getSetting<Connection>('google')?.email ?? '').toLowerCase();
      const seen = new Set([email, me]);
      return parseAddresses(`${headers.get('to') ?? ''}, ${headers.get('cc') ?? ''}`).filter((p) => !seen.has(p.email) && (seen.add(p.email), true));
    })(),
  };
}

/** Descarga un adjunto de un correo. */
export async function inboxAttachment(messageId: string, attachmentId: string): Promise<Buffer> {
  const r = await gfetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: { Authorization: `Bearer ${await accessToken()}` } },
  );
  const data = (await r.json().catch(() => ({}))) as { data?: string; error?: { message?: string } };
  if (!r.ok || !data.data) throw new GoogleError(`Gmail ${r.status}: ${data.error?.message ?? 'no se pudo bajar el adjunto'}.`);
  return Buffer.from(data.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// ───────── Drive ─────────
// Con el permiso drive.file la app solo ve lo que ella misma crea: la carpeta
// "DeerSystems Partners" y lo que hay dentro. El resto de tu Drive queda fuera de su alcance.

const DRIVE = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const r = await gfetch(url, { ...init, headers: { Authorization: `Bearer ${await accessToken()}`, ...init.headers } });
  if (!r.ok && r.status !== 404) {
    const data = (await r.clone().json().catch(() => ({}))) as { error?: { message?: string } };
    throw new GoogleError(`Drive ${r.status}: ${data.error?.message ?? 'error'}`);
  }
  return r;
}

/** ¿La carpeta sigue existiendo y no está en la papelera? */
async function folderAlive(id: string | null | undefined): Promise<boolean> {
  if (!id) return false;
  const r = await driveFetch(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id,trashed`);
  if (r.status === 404) return false;
  const f = (await r.json()) as { trashed?: boolean };
  return !f.trashed;
}

async function createFolder(name: string, parent?: string): Promise<{ id: string; webViewLink: string }> {
  const r = await driveFetch(`${DRIVE}/files?fields=id,webViewLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }),
  });
  return (await r.json()) as { id: string; webViewLink: string };
}

/** Carpeta raíz "DeerSystems Partners" en el Drive de la cuenta conectada. */
export async function rootFolder(): Promise<{ id: string; url: string }> {
  const saved = getSetting<{ id: string; url: string }>('drive');
  if (saved && (await folderAlive(saved.id))) return saved;
  const f = await createFolder('DeerSystems Partners');
  const root = { id: f.id, url: f.webViewLink };
  setSetting('drive', root);
  return root;
}

export const driveRoot = () => getSetting<{ id: string; url: string }>('drive');

/** Devuelve la carpeta guardada si sigue viva; si no, la crea dentro de `parent` y avisa con `save`. */
export async function ensureFolder(saved: string | null, name: string, parent: string, save: (id: string) => void): Promise<string> {
  if (await folderAlive(saved)) return saved!;
  const f = await createFolder(name.replace(/[\\/]/g, '-').slice(0, 120) || 'Sin nombre', parent);
  save(f.id);
  return f.id;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: string;
  webViewLink: string;
}

/** Subida reanudable (sirve para archivos grandes) a una carpeta. */
export async function uploadFile(folderId: string, name: string, mime: string, data: Buffer): Promise<DriveFile> {
  const init = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,webViewLink`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(data.length),
    },
    body: JSON.stringify({ name, parents: [folderId] }),
  });
  const location = init.headers.get('location');
  if (!location) throw new GoogleError('Drive no aceptó la subida.');
  const r = await gfetch(location, { method: 'PUT', headers: { 'Content-Type': mime }, body: new Uint8Array(data) }, 180_000);
  if (!r.ok) throw new GoogleError(`Drive ${r.status}: no se pudo subir el archivo.`);
  return (await r.json()) as DriveFile;
}

/** Descarga el contenido (para reenviarlo al navegador sin exponer el Drive). */
export async function downloadFile(fileId: string): Promise<Response> {
  const r = await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`);
  if (r.status === 404) throw new GoogleError('El archivo ya no está en Drive.');
  return r;
}

/**
 * Un archivo de Drive en streaming, con soporte de Range (el reproductor de video pide trozos para adelantar).
 * Necesita drive.readonly cuando el archivo no lo creó la app (p. ej. una grabación de Meet).
 */
export async function streamFile(fileId: string, range?: string): Promise<Response> {
  const r = await gfetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(range ? { Range: range } : {}) },
  });
  if (r.status === 404) throw new GoogleError('La grabación ya no está en Drive.');
  if (r.status === 403) throw new GoogleError('Partners no tiene permiso para leer la grabación: vuelve a conectar Google en Configuración.');
  if (!r.ok && r.status !== 206) throw new GoogleError(`Drive ${r.status}: no se pudo leer la grabación.`);
  return r;
}

/**
 * La grabación de una reunión: primero el video que Meet adjunta al evento del calendario; si no, la que reporta la
 * API de Meet para ese código. null si no se grabó (o aún se está procesando).
 */
export async function meetingRecording(eventId: string | null, meetingCode: string | null, startIso: string): Promise<{ fileId: string; mime: string } | null> {
  if (eventId) {
    const ev = await calendarEvent(eventId).catch(() => null);
    const video = (ev?.attachments ?? []).find((a) => a.fileId && (a.mimeType ?? '').startsWith('video/'));
    if (video?.fileId) return { fileId: video.fileId, mime: video.mimeType ?? 'video/mp4' };
  }
  if (!meetingCode || !hasAnyScope('meetings.space.readonly')) return null;
  const since = new Date(new Date(startIso).getTime() - 3 * 3600_000).toISOString();
  const until = new Date(new Date(startIso).getTime() + 12 * 3600_000).toISOString();
  const filter = `space.meeting_code = "${meetingCode}" AND start_time >= "${since}" AND start_time <= "${until}"`;
  const records = await meetAll<{ name: string }>(`conferenceRecords?filter=${encodeURIComponent(filter)}`, 'conferenceRecords');
  for (const rec of records) {
    const recs = await meetAll<{ state: string; driveDestination?: { file?: string } }>(`${rec.name}/recordings`, 'recordings');
    const done = recs.find((x) => x.state === 'FILE_GENERATED' && x.driveDestination?.file);
    if (done) return { fileId: done.driveDestination!.file!, mime: 'video/mp4' };
  }
  return null;
}

/** Va a la papelera de Drive, no se borra: se puede recuperar desde ahí por 30 días. */
export async function trashFile(fileId: string): Promise<void> {
  await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  });
}

export const fileUrl = (fileId: string) => `https://drive.google.com/file/d/${fileId}/view`;

// ───────── Calendar ─────────

export interface CalendarEvent {
  id: string;
  status?: string;
  summary?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  /** "transparent" = marcado como disponible: no ocupa el horario. */
  transparency?: string;
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean }[];
  conferenceData?: { conferenceId?: string; conferenceSolution?: { key?: { type?: string } } };
  extendedProperties?: { private?: Record<string, string> };
  /** Archivos adjuntos: Meet adjunta aquí las «Notas de Gemini» y la transcripción. */
  attachments?: { fileId?: string; fileUrl?: string; title?: string; mimeType?: string }[];
}

/**
 * Crea la reunión en tu Google Calendar con enlace de Meet y envía la invitación a los asistentes.
 * Queda marcada (extendedProperties) como agendada desde la plataforma y con su proyecto.
 */
export async function createCalendarEvent(e: {
  summary: string;
  description: string;
  startIso: string;
  endIso: string;
  attendees: string[];
  privateProps: Record<string, string>;
}): Promise<CalendarEvent> {
  const params = new URLSearchParams({ conferenceDataVersion: '1', sendUpdates: 'all' });
  const r = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: e.summary,
      description: e.description,
      start: { dateTime: e.startIso, timeZone: 'America/Bogota' },
      end: { dateTime: e.endIso, timeZone: 'America/Bogota' },
      attendees: e.attendees.map((email) => ({ email })),
      conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      extendedProperties: { private: e.privateProps },
      guestsCanModify: false,
      reminders: { useDefault: true },
    }),
  });
  const data = (await r.json().catch(() => ({}))) as CalendarEvent & { error?: { message?: string } };
  if (!r.ok) {
    const hint = r.status === 403 ? ' Vuelve a conectar Google en Configuración para dar el permiso de crear eventos.' : '';
    throw new GoogleError(`Calendar ${r.status}: ${data.error?.message ?? 'no se pudo crear la reunión'}.${hint}`);
  }
  // Grabación y transcripción automáticas: si falla, la reunión queda creada igual y se informa en Configuración.
  if (data.conferenceData?.conferenceId) await enableAutoArtifacts(data.conferenceData.conferenceId);
  return data;
}

/**
 * Activa en la sala de Meet la grabación y la transcripción automáticas: empiezan solas cuando la reunión inicia
 * (Meet avisa a los asistentes, como siempre que se graba). Necesita el permiso meetings.space.settings y una edición de
 * Workspace con grabación (Business Standard o superior). No frena la creación de la reunión: el resultado queda en
 * la configuración (`meet_auto`) para verlo en Configuración → Google.
 */
export async function enableAutoArtifacts(meetingCode: string): Promise<boolean> {
  const save = (ok: boolean, error: string | null) => setSetting('meet_auto', { ok, error, at: new Date().toISOString() });
  if (!hasAnyScope('meetings.space.settings')) {
    save(false, 'Falta el permiso de Meet para activar la grabación: vuelve a conectar Google y acéptalo.');
    return false;
  }
  try {
    const headers = { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' };
    const space = (await (await gfetch(`${MEET}/spaces/${encodeURIComponent(meetingCode)}`, { headers })).json().catch(() => ({}))) as { name?: string; error?: { message?: string } };
    if (!space.name) throw new GoogleError(space.error?.message ?? 'no se encontró la sala de Meet');
    const mask = ['config.artifactConfig.recordingConfig.autoRecordingGeneration', 'config.artifactConfig.transcriptionConfig.autoTranscriptionGeneration'].join(',');
    const r = await gfetch(`${MEET}/${space.name}?updateMask=${encodeURIComponent(mask)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        config: {
          artifactConfig: {
            recordingConfig: { autoRecordingGeneration: 'ON' },
            transcriptionConfig: { autoTranscriptionGeneration: 'ON' },
          },
        },
      }),
    });
    const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!r.ok) throw new GoogleError(`Meet ${r.status}: ${body.error?.message ?? 'no se pudo activar la grabación'}`);
    save(true, null);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('No se activó la grabación automática de Meet:', message);
    save(false, message.slice(0, 300));
    return false;
  }
}

/**
 * Cambia título, horario o invitados del evento. Con `notify`, Google avisa del cambio a los invitados
 * (y envía la invitación a los nuevos); sin él, el evento cambia en silencio.
 */
export async function updateCalendarEvent(
  eventId: string,
  e: {
    summary: string;
    startIso: string;
    endIso: string;
    attendees: string[];
    /** Cambia la descripción a partir de la actual (p. ej. quitar «Reservada: por confirmar…» al confirmar). */
    description?: (current: string) => string;
  },
  notify: boolean,
): Promise<CalendarEvent> {
  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`;
  const headers = { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' };
  // La lista de invitados se reemplaza entera: se conservan los que siguen (con su respuesta) y el organizador.
  const current = (await (await gfetch(url, { headers })).json().catch(() => ({}))) as CalendarEvent;
  const keep = new Map((current.attendees ?? []).filter((a) => a.email).map((a) => [a.email!.toLowerCase(), a]));
  const wanted = new Set(e.attendees.map((x) => x.toLowerCase()));
  const attendees = [
    ...[...keep.values()].filter((a) => a.organizer || a.self),
    ...[...wanted].filter((email) => !keep.get(email)?.organizer && !keep.get(email)?.self).map((email) => keep.get(email) ?? { email }),
  ];
  const params = new URLSearchParams({ sendUpdates: notify ? 'all' : 'none' });
  const r = await gfetch(`${url}?${params}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      summary: e.summary,
      ...(e.description ? { description: e.description((current as CalendarEvent & { description?: string }).description ?? '') } : {}),
      start: { dateTime: e.startIso, timeZone: 'America/Bogota' },
      end: { dateTime: e.endIso, timeZone: 'America/Bogota' },
      attendees,
    }),
  });
  const data = (await r.json().catch(() => ({}))) as CalendarEvent & { error?: { message?: string } };
  if (!r.ok) {
    const hint = r.status === 403 ? ' Vuelve a conectar Google en Configuración para dar el permiso de editar eventos.' : '';
    throw new GoogleError(`Calendar ${r.status}: ${data.error?.message ?? 'no se pudo actualizar la reunión'}.${hint}`);
  }
  return data;
}

/** Cancela el evento y avisa a los invitados. */
export async function cancelCalendarEvent(eventId: string): Promise<void> {
  const r = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${await accessToken()}` },
  });
  if (!r.ok && r.status !== 404 && r.status !== 410) {
    const data = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new GoogleError(`Calendar ${r.status}: ${data.error?.message ?? 'no se pudo cancelar'}`);
  }
}

/** Un evento del calendario principal, como está ahora. Si lo borraron, vuelve con estado «cancelled». */
export async function calendarEvent(eventId: string): Promise<CalendarEvent> {
  const r = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, { headers: { Authorization: `Bearer ${await accessToken()}` } }, 8000);
  if (r.status === 404 || r.status === 410) return { id: eventId, status: 'cancelled' } as CalendarEvent;
  const data = (await r.json().catch(() => ({}))) as CalendarEvent & { error?: { message?: string } };
  if (!r.ok) throw new GoogleError(`Calendar ${r.status}: ${data.error?.message ?? 'no se pudo leer el evento'}`);
  return data;
}

/** Eventos del calendario principal de la cuenta conectada, con las recurrencias expandidas. */
export async function calendarEvents(timeMin: string, timeMax: string): Promise<CalendarEvent[]> {
  const out: CalendarEvent[] = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      showDeleted: 'true',
      ...(pageToken ? { pageToken } : {}),
    });
    const r = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
      headers: { Authorization: `Bearer ${await accessToken()}` },
    });
    const data = (await r.json().catch(() => ({}))) as { items?: CalendarEvent[]; nextPageToken?: string; error?: { message?: string } };
    if (!r.ok) throw new GoogleError(`Calendar ${r.status}: ${data.error?.message ?? 'error'}`);
    out.push(...(data.items ?? []));
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return out;
}

// ───────── Meet: grabaciones y transcripciones ─────────


async function meetGet<T>(path: string): Promise<T> {
  const r = await gfetch(`${MEET}/${path}`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  const data = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!r.ok) throw new GoogleError(`Meet ${r.status}: ${data.error?.message ?? 'error'}`);
  return data;
}

async function meetAll<T>(path: string, key: string): Promise<T[]> {
  const out: T[] = [];
  let pageToken = '';
  for (let page = 0; page < 50; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const data = await meetGet<Record<string, unknown>>(`${path}${sep}pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    out.push(...((data[key] as T[] | undefined) ?? []));
    pageToken = (data.nextPageToken as string | undefined) ?? '';
    if (!pageToken) break;
  }
  return out;
}

export type TranscriptResult =
  | { state: 'ready'; record: string; text: string; docUrl: string | null }
  | { state: 'pending' | 'none'; record: string | null; reason?: string };

/**
 * Busca la transcripción de una reunión por su código de Meet (abc-defg-hij) cerca de la hora de inicio.
 * "pending": la reunión existe pero la transcripción aún se está generando; "none": no se transcribió.
 */
export async function meetTranscript(meetingCode: string, startIso: string): Promise<TranscriptResult> {
  const since = new Date(new Date(startIso).getTime() - 3 * 3600_000).toISOString();
  const filter = `space.meeting_code = "${meetingCode}" AND start_time >= "${since}"`;
  const records = await meetAll<{ name: string; startTime: string; endTime?: string }>(
    `conferenceRecords?filter=${encodeURIComponent(filter)}`,
    'conferenceRecords',
  );
  if (!records.length) {
    return { state: 'none', record: null, reason: `Meet no tiene registro de una reunión con el código ${meetingCode} desde las ${new Date(since).toLocaleString('es-CO', { timeZone: 'America/Bogota', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' })} (¿se hizo en otro enlace o con otra cuenta?).` };
  }
  // La sesión que empezó más cerca de la hora agendada.
  const target = new Date(startIso).getTime();
  records.sort((a, b) => Math.abs(new Date(a.startTime).getTime() - target) - Math.abs(new Date(b.startTime).getTime() - target));
  const record = records[0];
  if (!record.endTime) return { state: 'pending', record: record.name };

  const transcripts = await meetAll<{ name: string; state: string; docsDestination?: { exportUri?: string } }>(
    `${record.name}/transcripts`,
    'transcripts',
  );
  const done = transcripts.find((t) => t.state === 'FILE_GENERATED' || t.state === 'ENDED');
  if (!done) {
    return transcripts.length
      ? { state: 'pending', record: record.name }
      : {
          state: 'none',
          record: record.name,
          reason: 'La reunión se encontró en Meet, pero Meet no entregó la transcripción por su API. Si usaste «Tomar notas con Gemini», la transcripción queda dentro de ese documento (pestaña «Transcripción»): impórtalo desde Drive.',
        };
  }

  const participants = await meetAll<{
    name: string;
    signedinUser?: { displayName?: string };
    anonymousUser?: { displayName?: string };
    phoneUser?: { displayName?: string };
  }>(`${record.name}/participants`, 'participants');
  const names = new Map(
    participants.map((p) => [p.name, p.signedinUser?.displayName ?? p.anonymousUser?.displayName ?? p.phoneUser?.displayName ?? 'Participante']),
  );
  const entries = await meetAll<{ participant?: string; text?: string; startTime?: string }>(`${done.name}/entries`, 'transcriptEntries');
  if (!entries.length) {
    return done.state === 'FILE_GENERATED'
      ? { state: 'none', record: record.name, reason: 'Meet generó la transcripción, pero vacía. Impórtala desde Drive o pega el texto.' }
      : { state: 'pending', record: record.name };
  }

  // Une las intervenciones seguidas de la misma persona: "Laura: …".
  const lines: string[] = [];
  let last = '';
  for (const e of entries) {
    const who = names.get(e.participant ?? '') ?? 'Participante';
    const text = (e.text ?? '').trim();
    if (!text) continue;
    if (who === last) lines[lines.length - 1] += ` ${text}`;
    else lines.push(`${who}: ${text}`);
    last = who;
  }
  return { state: 'ready', record: record.name, text: lines.join('\n'), docUrl: done.docsDestination?.exportUri ?? null };
}

/** Sin tildes, comillas ni signos, en minúsculas: para comparar el título de una reunión con el asunto de un correo. */
const loose = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Las notas de «Tomar notas con Gemini». Meet no las entrega por su API, pero Gemini las manda por correo
 * («Notas: “<título>”, 14 dic 2026», de gemini-notes@google.com) con el resumen, los detalles y los próximos pasos.
 * Busca ese correo por el título de la reunión, desde el día de la reunión hasta dos días después.
 */
export async function geminiNotes(title: string, startIso: string): Promise<{ text: string; url: string; docIds: string[] } | null> {
  const day = (d: number) => {
    const t = new Date(new Date(startIso).getTime() + d * 86_400_000);
    return `${t.getUTCFullYear()}/${t.getUTCMonth() + 1}/${t.getUTCDate()}`;
  };
  const ids = await inboxIds(`from:gemini-notes@google.com after:${day(-1)} before:${day(3)}`, 20);
  const want = loose(title);
  if (!want) return null;
  for (const id of ids) {
    const m = await inboxMessage(id);
    const quoted = /[“"«](.+)[”"»]/.exec(m.subject)?.[1] ?? m.subject;
    const got = loose(quoted);
    if (!got || !(got === want || got.includes(want) || want.includes(got))) continue;
    if (new Date(m.date).getTime() < new Date(startIso).getTime() - 3600_000) continue;
    // Desde «Notas rápidas» (o «Resumen»/«Summary»): lo de antes es la cabecera del correo.
    const start = m.text.search(/notas r[aá]pidas|^resumen|^summary/im);
    const text = (start > 0 ? m.text.slice(start) : m.text).trim();
    if (text.length < 80) continue;
    return { text: `Notas de la reunión tomadas por Gemini (no es la transcripción literal):\n\n${text}`, url: `https://mail.google.com/mail/u/0/#all/${m.id}`, docIds: m.docIds };
  }
  return null;
}

// ───────── Drive: compartir por enlace, metadatos y Google Picker ─────────

/**
 * Lectura para "cualquiera con el enlace" (sin aparecer en búsquedas). Así el cliente puede abrir el
 * archivo en el visor de Drive desde el portal, sin cuenta ni invitación. Se quita al volverlo interno.
 */
export async function setLinkSharing(fileId: string, on: boolean): Promise<void> {
  if (on) {
    await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/permissions?sendNotificationEmail=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'anyone', role: 'reader', allowFileDiscovery: false }),
    });
  } else {
    await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/permissions/anyoneWithLink`, { method: 'DELETE' });
  }
}

/** Metadatos de un archivo (por ejemplo, uno elegido con el Picker). */
export async function fileMeta(fileId: string): Promise<DriveFile> {
  const r = await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,webViewLink`);
  if (r.status === 404) throw new GoogleError('No se encontró el archivo en Drive (¿se eligió desde el selector?).');
  return (await r.json()) as DriveFile;
}

/** Documentos, hojas y presentaciones de Google no tienen archivo: se exportan a PDF para descargarlos. */
export const isGoogleNative = (mime: string) => mime.startsWith('application/vnd.google-apps.');

interface DocsTab {
  tabProperties?: { title?: string };
  documentTab?: { body?: { content?: DocsElement[] } };
  childTabs?: DocsTab[];
}
interface DocsElement {
  paragraph?: { elements?: { textRun?: { content?: string } }[] };
  table?: { tableRows?: { tableCells?: { content?: DocsElement[] }[] }[] };
}

const docsText = (content: DocsElement[] = []): string =>
  content
    .map((el) =>
      el.paragraph
        ? (el.paragraph.elements ?? []).map((e) => e.textRun?.content ?? '').join('')
        : el.table
          ? (el.table.tableRows ?? []).map((row) => (row.tableCells ?? []).map((c) => docsText(c.content).trim()).join(' | ') + '\n').join('')
          : '',
    )
    .join('');

/**
 * Las notas de Gemini traen pestañas («Las notas» y «Transcripción»). La API de Docs las lee todas;
 * si hay una pestaña de transcripción se usa esa, que es la conversación completa.
 */
async function docTabsText(fileId: string): Promise<string | null> {
  const r = await gfetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}?includeTabsContent=true`, {
    headers: { Authorization: `Bearer ${await accessToken()}` },
  });
  if (!r.ok) return null; // p. ej. la API de Docs no está habilitada: se usa la exportación de Drive
  const doc = (await r.json()) as { tabs?: DocsTab[] };
  const flat: DocsTab[] = [];
  const walk = (tabs: DocsTab[] = []) => tabs.forEach((t) => (flat.push(t), walk(t.childTabs)));
  walk(doc.tabs);
  if (!flat.length) return null;
  const isTranscript = (t: DocsTab) => /transcrip/i.test(t.tabProperties?.title ?? '');
  const transcript = flat.filter(isTranscript);
  const chosen = transcript.length ? [...transcript, ...flat.filter((t) => !isTranscript(t))] : flat;
  return chosen
    .map((t) => `## ${t.tabProperties?.title ?? 'Documento'}\n${docsText(t.documentTab?.body?.content).trim()}`)
    .join('\n\n');
}

/**
 * El documento de «Notas de Gemini» (o la transcripción) de una reunión, con todas sus pestañas: la «Transcripción»
 * primero. Lo busca en los adjuntos del evento de Calendar y, si no, en los enlaces del correo de Gemini.
 * Necesita el permiso de solo lectura de Documentos: sin él devuelve null.
 */
export async function meetingDoc(eventId: string | null, extraDocIds: string[] = []): Promise<{ text: string; url: string } | null> {
  if (!hasAnyScope('documents.readonly')) return null;
  const ids: string[] = [];
  if (eventId) {
    const ev = await calendarEvent(eventId).catch(() => null);
    const docs = (ev?.attachments ?? []).filter((a) => a.fileId && a.mimeType === 'application/vnd.google-apps.document');
    // Las notas de Gemini primero (traen resumen + transcripción); luego la transcripción sola.
    const rank = (t = '') => (/gemini/i.test(t) ? 0 : /transcrip/i.test(t) ? 1 : 2);
    docs.sort((a, b) => rank(a.title) - rank(b.title));
    ids.push(...docs.map((a) => a.fileId!));
  }
  ids.push(...extraDocIds);
  for (const id of [...new Set(ids)]) {
    const text = await docTabsText(id).catch(() => null);
    if (text && text.replace(/^## .*$/gm, '').trim().length > 200) return { text: text.slice(0, 400_000), url: `https://docs.google.com/document/d/${id}/edit` };
  }
  return null;
}

/** Texto de un archivo de Drive: un Google Doc (transcripción o notas de Gemini, con todas sus pestañas) o un archivo de texto. */
export async function fileText(fileId: string, mime: string): Promise<string> {
  if (mime === 'application/vnd.google-apps.document') {
    const tabs = await docTabsText(fileId).catch(() => null);
    if (tabs && tabs.replace(/^## .*$/gm, '').trim().length > 50) return tabs;
  }
  const url = isGoogleNative(mime)
    ? `${DRIVE}/files/${encodeURIComponent(fileId)}/export?mimeType=text%2Fplain`
    : `${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const r = await driveFetch(url);
  if (r.status === 404) throw new GoogleError('El archivo ya no está en Drive.');
  if (!r.ok) throw new GoogleError(`Drive ${r.status}: no se pudo leer el archivo.`);
  return (await r.text()).replace(/^\uFEFF/, '');
}

/**
 * Un archivo de Drive elegido con el selector, listo para la IA: los Documentos y Presentaciones de Google se exportan a
 * texto y las Hojas a CSV; los demás (PDF, imágenes, Word, Excel, HTML…) se bajan tal cual.
 */
export async function driveFileForAi(fileId: string, mime: string): Promise<{ data: Buffer; mimeType: string; ext: string }> {
  if (mime === 'application/vnd.google-apps.document' || mime === 'application/vnd.google-apps.presentation') {
    return { data: Buffer.from(await fileText(fileId, mime)), mimeType: 'text/plain', ext: 'txt' };
  }
  const url =
    mime === 'application/vnd.google-apps.spreadsheet'
      ? `${DRIVE}/files/${encodeURIComponent(fileId)}/export?mimeType=text%2Fcsv`
      : `${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const r = await driveFetch(url);
  if (r.status === 404) throw new GoogleError('El archivo ya no está en Drive.');
  if (!r.ok) throw new GoogleError(`Drive ${r.status}: no se pudo leer el archivo.`);
  const data = Buffer.from(await r.arrayBuffer());
  return mime === 'application/vnd.google-apps.spreadsheet' ? { data, mimeType: 'text/csv', ext: 'csv' } : { data, mimeType: mime, ext: '' };
}

export async function exportPdf(fileId: string): Promise<Response> {
  const r = await driveFetch(`${DRIVE}/files/${encodeURIComponent(fileId)}/export?mimeType=application%2Fpdf`);
  if (r.status === 404) throw new GoogleError('El archivo ya no está en Drive.');
  return r;
}

/** Número del proyecto de Google Cloud: es el prefijo numérico del ID de cliente OAuth. */
export const cloudProjectNumber = () => /^(\d+)-/.exec(GOOGLE_CLIENT_ID)?.[1] ?? null;

export function pickerApiKey(): string | null {
  return getSetting<{ apiKey?: string }>('google_picker')?.apiKey || null;
}

export function savePickerApiKey(apiKey: string): void {
  setSetting('google_picker', { apiKey: apiKey.trim() });
}
