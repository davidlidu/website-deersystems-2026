import type { IncomingMessage, ServerResponse } from 'node:http';
import { AiError, completeJson } from '../ai.ts';
import { PARTNERS_URL, SUPERADMIN_EMAIL } from '../config.ts';
import { db as sqlite } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
import { brandedMessage } from '../mail.ts';
import { clientContext } from './ask.ts';
import { hashToken, newToken, type Viewer } from './auth.ts';
import { EMAIL_RE, requireOwner, str } from './common.ts';
import * as db from './db.ts';

/**
 * Correos con la marca desde Partners (solo el administrador): renovaciones de dominio y hosting, avisos,
 * recordatorios. Un mismo mensaje a varios destinatarios, cada uno en su propio correo (nadie ve a los demás) y con
 * sus datos: {nombre}, {empresa}, {correo} y los que agregues (p. ej. {dominio}, {vence}, {valor}).
 * Se envía desde la cuenta de Google conectada; queda el historial con el resultado de cada envío.
 *
 * Desde la pestaña «Correos» de un cliente, la IA escribe el correo con todo el contexto del cliente (personas,
 * proyectos, cronograma, reuniones, pagos…). Variables de acceso al portal: {usuario} (su correo), {portal} y
 * {enlace_acceso}, un enlace personal para crear su contraseña que se genera al enviar (vence en 7 días): las
 * contraseñas nunca viajan en el correo.
 */

export interface Draft {
  subject: string;
  eyebrow: string;
  title: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  footnote: string;
  /** Datos propios de cada destinatario (además de nombre, empresa y correo), p. ej. ["dominio", "vence", "valor"]. */
  fields: string[];
}

export interface Recipient {
  email: string;
  name: string;
  company: string;
  /** Valor de cada dato propio para este destinatario. */
  data: Record<string, string>;
}

interface Result {
  email: string;
  ok: boolean;
  error?: string;
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS mail_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    draft TEXT NOT NULL,
    seed_key TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mail_campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    draft TEXT NOT NULL,
    recipients TEXT NOT NULL DEFAULT '[]',
    results TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'enviando',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
`);
// El cliente al que se le escribió desde su pestaña «Correos» (null = envío general).
if (!(sqlite.prepare('PRAGMA table_info(mail_campaigns)').all() as { name: string }[]).some((c) => c.name === 'client_id')) {
  sqlite.exec('ALTER TABLE mail_campaigns ADD COLUMN client_id INTEGER');
}
// Los nombres de los adjuntos que llevó el envío (para verlo después en «Ver el correo»).
if (!(sqlite.prepare('PRAGMA table_info(mail_campaigns)').all() as { name: string }[]).some((c) => c.name === 'attachments')) {
  sqlite.exec("ALTER TABLE mail_campaigns ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
}

/** Variables que Partners llena solo (no son columnas de la tabla de destinatarios). */
const AUTO_VARS = ['nombre', 'nombre_completo', 'empresa', 'correo', 'usuario', 'portal', 'enlace_acceso'];
const ACCESS_DAYS = 7;
const LINK_SAMPLE = `${PARTNERS_URL}/restablecer?token=(se-genera-al-enviar)`;

const now = () => new Date().toISOString();
const parse = <T>(s: string | null, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

// Un envío que quedó a medias cuando el servidor se reinició (despliegue) no va a terminar.
sqlite.prepare("UPDATE mail_campaigns SET status = 'interrumpido', finished_at = ? WHERE status = 'enviando'").run(now());

/** Nombre de un dato propio como variable: «Fecha de vencimiento» → fecha_de_vencimiento. */
const fieldKey = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30);

export function cleanDraft(raw: unknown): Draft {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const fields = [...new Set((Array.isArray(b.fields) ? b.fields : []).map((f) => fieldKey(str(f, 40))).filter(Boolean))]
    .filter((f) => !AUTO_VARS.includes(f))
    .slice(0, 8);
  return {
    subject: str(b.subject, 200),
    eyebrow: str(b.eyebrow, 80),
    title: str(b.title, 200),
    body: typeof b.body === 'string' ? b.body.trim().slice(0, 20_000) : '',
    ctaLabel: str(b.ctaLabel, 80),
    ctaUrl: /^(https?:\/\/|\{(enlace_acceso|portal)\}$)/.test(str(b.ctaUrl, 500)) ? str(b.ctaUrl, 500) : '',
    footnote: str(b.footnote, 500),
    fields,
  };
}

function cleanRecipients(raw: unknown, fields: string[]): Recipient[] {
  const seen = new Set<string>();
  const out: Recipient[] = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    const r = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const email = str(r.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    const data = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
    out.push({
      email,
      name: str(r.name, 160),
      company: str(r.company, 160),
      data: Object.fromEntries(fields.map((f) => [f, str(data[f], 300)])),
    });
  }
  return out.slice(0, 500);
}

/** Reemplaza {nombre}, {empresa}, {correo}, las variables de acceso y los datos propios. Sin nombre, el saludo queda sin él. */
function fill(text: string, r: Recipient, access?: string): string {
  const first = r.name.split(/\s+/)[0] ?? '';
  const values: Record<string, string> = {
    nombre: first,
    nombre_completo: r.name,
    empresa: r.company,
    correo: r.email,
    usuario: r.email,
    portal: PARTNERS_URL,
    enlace_acceso: access ?? LINK_SAMPLE,
    ...r.data,
  };
  return text
    .replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m))
    .replace(/Hola ,/g, 'Hola,')
    .replace(/[ \t]{2,}/g, ' ');
}

function render(d: Draft, r: Recipient, access?: string) {
  const f = (t: string) => fill(t, r, access);
  return brandedMessage({
    to: r.email,
    subject: f(d.subject),
    eyebrow: f(d.eyebrow),
    title: f(d.title),
    body: f(d.body),
    cta: d.ctaLabel && d.ctaUrl ? { label: f(d.ctaLabel), url: f(d.ctaUrl) } : null,
    footnote: f(d.footnote),
  });
}

const usesAccess = (d: Draft) => /\{enlace_acceso\}/.test([d.subject, d.title, d.body, d.ctaUrl, d.footnote].join('\n'));

/** Quién de la lista no tiene acceso activo al portal (le llegaría el enlace de inicio de sesión, sin contraseña). */
function withoutAccess(list: Recipient[]): string[] {
  return list.filter((r) => !db.getAccountByEmail(r.email)?.active).map((r) => r.email);
}

/**
 * El enlace personal para crear la contraseña (como «¿Olvidaste tu contraseña?», pero vence en 7 días).
 * Si la persona no tiene acceso activo, el enlace de inicio de sesión del portal.
 */
function accessLink(email: string): string {
  const a = db.getAccountByEmail(email);
  if (!a?.active) return PARTNERS_URL;
  const token = newToken();
  db.createReset(hashToken(token), a.id, new Date(Date.now() + ACCESS_DAYS * 86_400_000).toISOString());
  return `${PARTNERS_URL}/restablecer?token=${token}`;
}

type Attachment = NonNullable<google.Mail['attachments']>[number];

/** Adjuntos del correo (en base64 desde el navegador): hasta 10 archivos y 18 MB en total. */
function cleanAttachments(raw: unknown): Attachment[] {
  const out: Attachment[] = [];
  let total = 0;
  for (const x of (Array.isArray(raw) ? raw : []).slice(0, 10)) {
    const a = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const data = Buffer.from(typeof a.data === 'string' ? a.data : '', 'base64');
    if (!data.length) continue;
    total += data.length;
    if (total > 18 * 1024 * 1024) throw new HttpError(413, 'Los adjuntos pesan más de 18 MB: quita alguno o compártelo como enlace de Drive.');
    out.push({ name: str(a.name, 160).replace(/[\r\n"]/g, '') || 'adjunto', mime: /^[\w.+-]+\/[\w.+-]+$/.test(str(a.mime, 100)) ? str(a.mime, 100) : 'application/octet-stream', data });
  }
  return out;
}

/** Variables que usa el mensaje y que le faltan a algún destinatario (para avisar antes de enviar). */
function missing(d: Draft, list: Recipient[]): { email: string; fields: string[] }[] {
  const text = [d.subject, d.eyebrow, d.title, d.body, d.ctaLabel, d.ctaUrl, d.footnote].join('\n');
  const used = new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  return list
    .map((r) => ({
      email: r.email,
      fields: [...used].filter((k) => (k === 'empresa' ? !r.company : k === 'nombre' || k === 'nombre_completo' ? !r.name : k in r.data && !AUTO_VARS.includes(k) ? !r.data[k] : false)),
    }))
    .filter((x) => x.fields.length);
}

// ───────── Plantillas de correo ─────────

const SEEDS: { key: string; name: string; draft: Draft }[] = [
  {
    key: 'renovacion-dominio-hosting',
    name: 'Renovación de dominio y hosting',
    draft: {
      subject: 'Renovación de tu dominio y hosting · {dominio}',
      eyebrow: 'Renovación de servicios',
      title: 'Es momento de renovar tu dominio y hosting',
      body: [
        'Hola {nombre},',
        'Te escribimos para recordarte que el dominio **{dominio}** y el hosting de tu sitio web vencen el **{vence}**.',
        'Para que tu sitio y tus correos sigan funcionando sin interrupciones, la renovación por un año tiene un valor de **{valor}**.',
        '## Qué incluye la renovación',
        '- Dominio {dominio} por un año más\n- Hosting con certificado de seguridad (SSL)\n- Copias de seguridad y soporte de DeerSystems',
        'Responde este correo para confirmar la renovación y te enviamos la cuenta de cobro. Si ya hiciste el pago, no tienes que hacer nada más.',
      ].join('\n\n'),
      ctaLabel: '',
      ctaUrl: '',
      footnote: 'Si el dominio vence, el sitio y los correos dejan de funcionar y recuperarlo puede tener un costo adicional.',
      fields: ['dominio', 'vence', 'valor'],
    },
  },
];

function seed(): void {
  const done = new Set(db.getSetting<string[]>('mail_templates_seeded') ?? []);
  for (const s of SEEDS) {
    if (done.has(s.key)) continue;
    sqlite
      .prepare('INSERT OR IGNORE INTO mail_templates (name, draft, seed_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(s.name, JSON.stringify(s.draft), s.key, now(), now());
    done.add(s.key);
  }
  db.setSetting('mail_templates_seeded', [...done]);
}
seed();

interface TemplateRow {
  id: number;
  name: string;
  draft: string;
  seed_key: string | null;
  updated_at: string;
}
const templateView = (t: TemplateRow) => ({ id: t.id, name: t.name, base: !!t.seed_key, updatedAt: t.updated_at, draft: cleanDraft(parse(t.draft, {})) });

// ───────── Destinatarios sugeridos ─────────

/** Los clientes con sus correos (acceso al portal, contacto y otros), para elegir a quién enviar. */
function contacts() {
  return db.listClients().flatMap((c) => {
    const out: { clientId: number; email: string; name: string; company: string; label: string }[] = [];
    const add = (email: string | null | undefined, name: string, label: string) => {
      const e = email?.trim().toLowerCase();
      if (e && EMAIL_RE.test(e) && !out.some((x) => x.email === e)) out.push({ clientId: c.id, email: e, name, company: c.name, label });
    };
    for (const a of db.listClientAccounts(c.id)) if (a.active) add(a.email, a.name || c.contact_name, a.is_primary ? 'Cuenta principal' : 'Acceso al portal');
    add(c.email, c.contact_name || '', 'Correo de contacto');
    for (const e of db.extraEmails(c)) add(e.email, '', e.label || 'Otro correo');
    return out;
  });
}

// ───────── Correo con IA ─────────

const TZ = 'America/Bogota';
const dateEs = (iso: string | null | undefined) =>
  iso ? new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ }) : 'sin fecha';

/** Lo que el contexto general no trae y un correo sí necesita: las personas con su acceso y el cronograma por fases. */
function mailContext(clientId: number, projectIds: number[]): string {
  const c = db.getClient(clientId)!;
  const projects = db.listProjects(clientId);
  const out: string[] = [`# PERSONAS Y CORREOS DE ${c.name}`];
  const accounts = db.listClientAccounts(clientId);
  for (const a of accounts) {
    const seen = a.all_projects ? 'todos los proyectos' : projects.filter((p) => db.accountSeesProject(a, p)).map((p) => p.name).join(', ') || 'ningún proyecto';
    out.push(
      `- ${a.name || '(sin nombre)'} <${a.email}> · acceso al portal ${a.active ? 'ACTIVO' : 'DESACTIVADO'}${a.is_primary ? ' · persona principal' : ''} · ve ${seen}${a.billing ? ' · ve pagos' : ''}${a.own_tasks ? ' · solo sus tareas' : ''} · ${a.last_login_at ? `último ingreso ${dateEs(a.last_login_at)}` : 'NUNCA HA ENTRADO'}`,
    );
  }
  for (const x of contacts().filter((k) => k.clientId === clientId && !accounts.some((a) => a.email === k.email))) out.push(`- ${x.name || '(sin nombre)'} <${x.email}> · ${x.label} · sin acceso al portal`);
  out.push(`Portal de clientes: ${PARTNERS_URL}`);

  const chosen = projectIds.length ? projects.filter((p) => projectIds.includes(p.id)) : projects.filter((p) => p.status !== 'finalizado');
  for (const p of chosen) {
    const phases = db.listPhases(p.id);
    const tasks = db.listTasks(p.id);
    out.push('', `# CRONOGRAMA: ${p.name} [${p.status}] · ${dateEs(p.start_date)} → ${dateEs(p.end_date)} · enlace: ${PARTNERS_URL}/proyectos/${p.id}`);
    for (const ph of [...phases, { id: null as number | null, name: 'Sin fase' }]) {
      const list = tasks.filter((t) => t.phase_id === ph.id);
      if (!list.length) continue;
      const dates = list.flatMap((t) => [t.start_date, t.due_date]).filter(Boolean).sort() as string[];
      out.push(`## Fase: ${ph.name}${dates.length ? ` · ${dateEs(dates[0])} → ${dateEs(dates[dates.length - 1])}` : ''}`);
      for (const t of list.slice(0, 40)) {
        const who = t.side === 'cliente' ? `cliente${t.client_assignee ? ` (${t.client_assignee})` : ''}` : 'DeerSystems';
        out.push(`- ${t.kind === 'reunion' ? '[Reunión] ' : ''}${t.title} · ${t.start_date ? `${dateEs(t.start_date)} → ` : ''}${dateEs(t.due_date)} · ${t.status} · a cargo: ${who}${t.client_delivery ? ' · entrega al cliente' : ''}${t.client_reviewer ? ` · revisa ${t.client_reviewer}` : ''}`);
      }
    }
  }
  return out.join('\n');
}

const MAIL_SYSTEM = `Eres quien redacta los correos de DeerSystems (agencia colombiana de software, automatización e IA) a sus clientes. David, el dueño, te dice el objetivo del correo y tú lo escribes usando SOLO los datos del contexto del cliente (personas, proyectos, cronograma, reuniones, pagos).
Devuelve SOLO un JSON con esta forma:
{"subject": "...", "eyebrow": "...", "title": "...", "body": "...", "ctaLabel": "...", "ctaUrl": "...", "footnote": "...", "recipients": ["correo@cliente.com"], "note": "..."}
- subject: asunto claro y corto. eyebrow: 2 a 4 palabras (p. ej. el nombre del proyecto o «Accesos al portal»). title: el titular del correo.
- body: el mensaje en español de Colombia, cálido y profesional, tuteando salvo que el contexto muestre trato de usted. Formato permitido: párrafos separados por una línea en blanco, **negrita**, [texto](https://enlace), viñetas con «- » (una por línea, sin líneas en blanco entre ellas) y títulos con «## ». No uses tablas ni HTML.
- Empieza con «Hola {nombre},». El correo va a cada destinatario por separado, así que escríbelo para una persona y usa variables en lugar de nombres propios del destinatario:
  {nombre} (su primer nombre), {empresa}, {usuario} (su correo, con el que entra al portal), {portal} (la dirección del portal) y {enlace_acceso} (un enlace personal para crear su contraseña; vence en 7 días).
- ACCESOS: NUNCA escribas contraseñas ni inventes credenciales. Si el objetivo es dar acceso al portal, explica: entrar con su correo ({usuario}), crear su contraseña con el botón (ctaLabel «Crear mi contraseña», ctaUrl «{enlace_acceso}»), que el enlace vence en 7 días y que si vence puede usar «¿Olvidaste tu contraseña?» en {portal}. Explica brevemente qué va a encontrar (sus proyectos, tareas asignadas, cronograma, reuniones) según lo que la persona ve en el contexto.
- CRONOGRAMA: si el objetivo lo pide, resume las fases con sus fechas en viñetas (fase · fechas · lo principal) y las próximas fechas clave (entregas, reuniones, lo que le toca al cliente). Fechas como «12 de enero». Si lleva el PDF del plan adjunto, menciónalo.
- ctaLabel/ctaUrl: un solo botón, opcional. Puede ser {enlace_acceso}, {portal} o un enlace del contexto (p. ej. el del proyecto). Si no hace falta, déjalos vacíos.
- footnote: una línea opcional (p. ej. «Si tienes dudas, responde este correo.»).
- recipients: a quién enviarlo, elegidos SOLO de los correos de «PERSONAS Y CORREOS», según el objetivo (p. ej. «el equipo de TI» → las personas cuyo nombre, correo o tareas indiquen TI/sistemas/tecnología). Si no puedes saberlo, deja la lista vacía.
- note: una nota corta para David (no va en el correo): a quién elegiste y por qué, o qué dato faltó (p. ej. «X no tiene acceso al portal: créalo antes de enviar»).
- No inventes fechas, valores, nombres ni acuerdos que no estén en el contexto.`;

// ───────── Envío ─────────

interface CampaignRow {
  id: number;
  subject: string;
  draft: string;
  recipients: string;
  results: string;
  status: 'enviando' | 'enviado' | 'con_errores' | 'interrumpido';
  created_by: string;
  created_at: string;
  finished_at: string | null;
  client_id: number | null;
  attachments: string;
}
const getCampaign = (id: number) => sqlite.prepare('SELECT * FROM mail_campaigns WHERE id = ?').get(id) as unknown as CampaignRow | undefined;
const campaignView = (c: CampaignRow, full = false) => {
  const recipients = parse<Recipient[]>(c.recipients, []);
  const results = parse<Result[]>(c.results, []);
  return {
    id: c.id,
    subject: c.subject,
    status: c.status,
    total: recipients.length,
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    createdAt: c.created_at,
    finishedAt: c.finished_at,
    clientId: c.client_id,
    ...(full ? { draft: cleanDraft(parse(c.draft, {})), recipients, results, attachments: parse<string[]>(c.attachments, []) } : {}),
  };
};

/** Uno por uno, con una pausa corta para no chocar con los límites de Gmail. */
async function run(id: number, d: Draft, list: Recipient[], attachments: Attachment[] = []): Promise<void> {
  const results: Result[] = [];
  const access = usesAccess(d);
  for (const r of list) {
    try {
      await google.sendMail({ ...render(d, r, access ? accessLink(r.email) : undefined), ...(attachments.length ? { attachments } : {}) });
      results.push({ email: r.email, ok: true });
    } catch (err) {
      results.push({ email: r.email, ok: false, error: (err as Error).message.slice(0, 300) });
    }
    sqlite.prepare('UPDATE mail_campaigns SET results = ? WHERE id = ?').run(JSON.stringify(results), id);
    await new Promise((ok) => setTimeout(ok, 400));
  }
  const status = results.some((r) => !r.ok) ? 'con_errores' : 'enviado';
  sqlite.prepare('UPDATE mail_campaigns SET status = ?, finished_at = ? WHERE id = ?').run(status, now(), id);
}

function requireGoogle() {
  if (!google.connectionStatus().connected) throw new HttpError(503, 'Conecta Google en Configuración para enviar correos.');
}

export async function handleCampaigns(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  if (!route.includes('mail-')) return false;
  requireOwner(v);
  switch (route) {
    case 'GET mail-campaigns': {
      // ?client=ID: solo los envíos y los contactos de ese cliente (su pestaña «Correos»).
      const clientId = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('client')) || null;
      const rows = (
        clientId
          ? sqlite.prepare('SELECT * FROM mail_campaigns WHERE client_id = ? ORDER BY id DESC LIMIT 100').all(clientId)
          : sqlite.prepare('SELECT * FROM mail_campaigns ORDER BY id DESC LIMIT 100').all()
      ) as unknown as CampaignRow[];
      const templates = sqlite.prepare('SELECT * FROM mail_templates ORDER BY name COLLATE NOCASE').all() as unknown as TemplateRow[];
      const g = google.connectionStatus();
      json(res, 200, {
        campaigns: rows.map((c) => campaignView(c)),
        templates: templates.map(templateView),
        contacts: clientId ? contacts().filter((c) => c.clientId === clientId) : contacts(),
        projects: clientId ? db.listProjects(clientId).map((p) => ({ id: p.id, name: p.name, status: p.status })) : [],
        from: g.connected ? g.email : null,
      });
      return true;
    }
    case 'GET mail-campaigns/:id': {
      const c = getCampaign(id);
      if (!c) throw new HttpError(404, 'El envío no existe.');
      json(res, 200, campaignView(c, true));
      return true;
    }

    // Vista previa con los datos de un destinatario (o de ejemplo) y lo que les falta a los demás.
    case 'POST mail-campaigns/preview': {
      const body = await readJson(req, 2_000_000);
      const d = cleanDraft(body.draft);
      const list = cleanRecipients(body.recipients, d.fields);
      const sample = list[Number(body.index) || 0] ?? { email: 'cliente@empresa.com', name: 'Nombre', company: 'Empresa', data: Object.fromEntries(d.fields.map((f) => [f, `{${f}}`])) };
      const m = render(d, sample);
      json(res, 200, { to: m.to, subject: m.subject, html: m.html, missing: missing(d, list), withoutAccess: usesAccess(d) ? withoutAccess(list) : [] });
      return true;
    }

    // Prueba: el correo con los datos del primer destinatario, a tu propia cuenta.
    case 'POST mail-campaigns/test': {
      requireGoogle();
      const body = await readJson(req, 26_000_000);
      const d = cleanDraft(body.draft);
      if (!d.subject || !d.body) throw new HttpError(400, 'Escribe el asunto y el mensaje.');
      const attachments = cleanAttachments(body.attachments);
      const list = cleanRecipients(body.recipients, d.fields);
      const sample = list[Number(body.index) || 0] ?? { email: SUPERADMIN_EMAIL, name: '', company: '', data: {} };
      const to = google.connectionStatus().connected ? (google.connectionStatus() as { email: string }).email || SUPERADMIN_EMAIL : SUPERADMIN_EMAIL;
      const m = render(d, sample);
      try {
        // En la prueba el enlace de acceso es de muestra: no se crea ningún enlace real.
        await google.sendMail({ ...m, to, subject: `[Prueba] ${m.subject}`, ...(attachments.length ? { attachments } : {}) });
      } catch (err) {
        throw err instanceof google.GoogleError ? new HttpError(502, err.message) : err;
      }
      json(res, 200, { ok: true, to });
      return true;
    }

    case 'POST mail-campaigns': {
      requireGoogle();
      const body = await readJson(req, 26_000_000);
      const d = cleanDraft(body.draft);
      const attachments = cleanAttachments(body.attachments);
      const clientId = Number(body.clientId) && db.getClient(Number(body.clientId)) ? Number(body.clientId) : null;
      if (!d.subject) throw new HttpError(400, 'Escribe el asunto.');
      if (!d.body) throw new HttpError(400, 'Escribe el mensaje.');
      const list = cleanRecipients(body.recipients, d.fields);
      if (!list.length) throw new HttpError(400, 'Agrega al menos un destinatario con un correo válido.');
      const { lastInsertRowid } = sqlite
        .prepare('INSERT INTO mail_campaigns (subject, draft, recipients, created_by, created_at, client_id, attachments) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(d.subject, JSON.stringify(d), JSON.stringify(list), v.email, now(), clientId, JSON.stringify(attachments.map((a) => a.name)));
      const cid = Number(lastInsertRowid);
      void run(cid, d, list, attachments).catch((err) => {
        console.error('Envío de correos:', err);
        sqlite.prepare("UPDATE mail_campaigns SET status = 'con_errores', finished_at = ? WHERE id = ?").run(now(), cid);
      });
      json(res, 201, campaignView(getCampaign(cid)!));
      return true;
    }

    // La IA escribe el correo para un cliente con todo su contexto y sugiere a quién enviarlo.
    case 'POST mail-campaigns/ai': {
      const body = await readJson(req, 200_000);
      const clientId = Number(body.clientId);
      if (!db.getClient(clientId)) throw new HttpError(404, 'Elige el cliente.');
      const goal = str(body.goal, 4000);
      if (goal.length < 5) throw new HttpError(400, 'Cuéntale a la IA qué quieres decir en el correo.');
      const projectIds = (Array.isArray(body.projectIds) ? body.projectIds : []).map(Number).filter(Boolean);
      const attachmentNames = (Array.isArray(body.attachmentNames) ? body.attachmentNames : []).map((n) => str(n, 160)).filter(Boolean).slice(0, 10);
      const current = body.draft ? cleanDraft(body.draft) : null;
      const context = `${mailContext(clientId, projectIds)}\n\n${clientContext(clientId, v)}`;
      try {
        const { data, completion } = await completeJson<Record<string, unknown>>({
          profile: 'reuniones',
          purpose: 'correo-cliente',
          system: MAIL_SYSTEM,
          prompt: [
            `CONTEXTO DEL CLIENTE\n"""\n${context}\n"""`,
            attachmentNames.length ? `ADJUNTOS QUE LLEVARÁ EL CORREO: ${attachmentNames.join(', ')}` : 'El correo no lleva adjuntos.',
            current?.body ? `BORRADOR ACTUAL (ajústalo según el objetivo si sirve):\n${JSON.stringify(current)}` : '',
            `OBJETIVO DEL CORREO (lo que pide David): ${goal}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
          maxOutputTokens: 4000,
        });
        const d = cleanDraft({ eyebrow: 'DeerSystems', ...data, fields: [] });
        if (!d.subject || !d.body) throw new AiError('La IA no devolvió el correo completo. Vuelve a intentarlo.');
        const known = new Set(contacts().filter((c) => c.clientId === clientId).map((c) => c.email));
        const recipients = (Array.isArray(data.recipients) ? data.recipients : []).map((e) => String(e).trim().toLowerCase()).filter((e) => known.has(e));
        json(res, 200, {
          draft: d,
          recipients: [...new Set(recipients)],
          note: str(data.note, 600),
          ai: { provider: completion.provider, model: completion.model, costUsd: completion.costUsd },
        });
      } catch (err) {
        if (err instanceof AiError) throw new HttpError(502, err.message);
        throw err;
      }
      return true;
    }

    case 'POST mail-templates':
    case 'PUT mail-templates/:id': {
      const body = await readJson(req, 200_000);
      const name = str(body.name, 120);
      if (!name) throw new HttpError(400, 'Ponle un nombre a la plantilla.');
      const d = cleanDraft(body.draft);
      if (!d.subject || !d.body) throw new HttpError(400, 'La plantilla necesita asunto y mensaje.');
      if (route.startsWith('PUT')) {
        const r = sqlite.prepare('UPDATE mail_templates SET name = ?, draft = ?, updated_at = ? WHERE id = ?').run(name, JSON.stringify(d), now(), id);
        if (!r.changes) throw new HttpError(404, 'La plantilla no existe.');
      } else {
        id = Number(sqlite.prepare('INSERT INTO mail_templates (name, draft, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, JSON.stringify(d), now(), now()).lastInsertRowid);
      }
      json(res, 200, templateView(sqlite.prepare('SELECT * FROM mail_templates WHERE id = ?').get(id) as unknown as TemplateRow));
      return true;
    }
    case 'DELETE mail-templates/:id':
      sqlite.prepare('DELETE FROM mail_templates WHERE id = ?').run(id);
      json(res, 200, { ok: true });
      return true;
  }
  return false;
}
