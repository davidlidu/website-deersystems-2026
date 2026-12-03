import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DATA_DIR, PUBLIC_URL } from '../config.ts';
import { db as sqlite, getProposal } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson, sendFile } from '../http.ts';
import { proposalsOffer } from '../mail.ts';
import * as proposals from '../proposals.ts';
import type { Viewer } from './auth.ts';
import { proposalClient, setProposalClient } from './approvals.ts';
import { EMAIL_RE, requireOwner, str } from './common.ts';
import * as pdb from './db.ts';
import { getRequest, markReplied } from './inbox.ts';

/**
 * Enviar una o varias propuestas publicadas por correo, en un solo mensaje comercial, a quien elijas.
 * Cada envío queda registrado para ver en la lista a quién y cuándo se mandó cada propuesta.
 * Puede llevar documentos de soporte adjuntos (p. ej. una investigación que valida la propuesta), del computador o
 * de Drive (los Documentos, Hojas y Presentaciones de Google se adjuntan en PDF), o como enlace: uno que pegues o el
 * archivo publicado en propuestas.deersystems.net/_anexos/… (p. ej. un reporte animado en HTML, que adjunto no se ve).
 */

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS proposal_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
    to_emails TEXT NOT NULL,
    subject TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    sent_by TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposal_sends_proposal ON proposal_sends(proposal_id, id);
`);
if (!(sqlite.prepare('PRAGMA table_info(proposal_sends)').all() as { name: string }[]).some((c) => c.name === 'attachments')) {
  sqlite.exec("ALTER TABLE proposal_sends ADD COLUMN attachments TEXT NOT NULL DEFAULT ''");
}
// Documentos de soporte publicados como enlace: /_anexos/{token}/{archivo} en el dominio de las propuestas.
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS proposal_annexes (
    token TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL
  );
`);
const ANNEX_DIR = join(DATA_DIR, 'anexos');
const MAX_ANNEX = 25 * 1024 * 1024;
// El HTML publicado corre en un sandbox sin origen: sus scripts (animaciones, gráficos) funcionan, pero no ven las
// cookies ni la sesión del dominio de las propuestas.
const ANNEX_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-presentation';

const safeName = (n: string) =>
  n
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'documento';

/** Publica el archivo y devuelve su enlace público (difícil de adivinar). */
async function publishAnnex(name: string, mime: string, data: Buffer, by: string): Promise<string> {
  if (data.length > MAX_ANNEX) throw new HttpError(413, `«${name}» pesa más de 25 MB: compártelo con un enlace de Drive.`);
  const token = randomBytes(18).toString('base64url');
  const file = safeName(name);
  await mkdir(join(ANNEX_DIR, token), { recursive: true });
  await writeFile(join(ANNEX_DIR, token, file), data);
  sqlite.prepare('INSERT INTO proposal_annexes (token, file_name, mime, created_at, created_by) VALUES (?, ?, ?, ?, ?)').run(token, file, mime, new Date().toISOString(), by);
  return `${PUBLIC_URL}/_anexos/${token}/${encodeURIComponent(file)}`;
}

/** GET /_anexos/{token}/{archivo} (dominio público de las propuestas). */
export async function handleAnnex(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/_anexos/')) return false;
  const [token, file] = url.pathname.slice('/_anexos/'.length).split('/').map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return '';
    }
  });
  const row = /^[\w-]{20,}$/.test(token ?? '')
    ? (sqlite.prepare('SELECT file_name, mime FROM proposal_annexes WHERE token = ?').get(token) as { file_name: string; mime: string } | undefined)
    : undefined;
  if (!row || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('No encontrado.');
    return true;
  }
  if (file !== row.file_name) {
    res.writeHead(302, { Location: `/_anexos/${token}/${encodeURIComponent(row.file_name)}` });
    res.end();
    return true;
  }
  const html = /html/i.test(row.mime) || /\.html?$/i.test(row.file_name);
  await sendFile(req, res, join(ANNEX_DIR, token, row.file_name), {
    ...(html ? { 'Content-Type': 'text/html; charset=utf-8' } : { 'Content-Type': row.mime }),
    'Content-Security-Policy': ANNEX_CSP,
    'Cache-Control': 'public, max-age=300',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  return true;
}

const MAX_SUPPORT = 18 * 1024 * 1024;
type Attachment = NonNullable<google.Mail['attachments']>[number];
/**
 * Un documento de soporte: subido desde el computador (base64), elegido en Drive (se descarga al enviar) o un enlace
 * pegado. Los archivos van adjuntos o, con `link`, publicados como enlace.
 */
type Support =
  | { kind: 'file'; name: string; mime: string; data: Buffer; link: boolean }
  | { kind: 'drive'; id: string; name: string; link: boolean }
  | { kind: 'url'; name: string; url: string };

const GOOGLE_NATIVE = /^application\/vnd\.google-apps\.(document|spreadsheet|presentation|drawing)$/;

/** Los documentos de soporte: adjuntos del correo (los de Google en PDF) y enlaces (pegados o publicados). */
async function supportParts(list: Support[], by: string): Promise<{ attachments: Attachment[]; shown: { name: string; url?: string }[] }> {
  const out: Attachment[] = [];
  const shown: { name: string; url?: string }[] = [];
  let total = 0;
  for (const s of list) {
    if (s.kind === 'url') {
      shown.push({ name: s.name, url: s.url });
      continue;
    }
    let att: Attachment;
    if (s.kind === 'file') att = { name: s.name, mime: s.mime, data: s.data };
    else {
      const meta = await google.fileMeta(s.id);
      const native = GOOGLE_NATIVE.test(meta.mimeType ?? '');
      const r = native ? await google.exportPdf(s.id) : await google.downloadFile(s.id);
      if (!r.ok) throw new google.GoogleError(`Drive ${r.status}: no se pudo descargar «${meta.name}».`);
      att = { name: native && !/\.pdf$/i.test(meta.name) ? `${meta.name}.pdf` : meta.name, mime: native ? 'application/pdf' : meta.mimeType || 'application/octet-stream', data: Buffer.from(await r.arrayBuffer()) };
    }
    if (s.link) {
      shown.push({ name: s.name.replace(/\.[a-z0-9]{2,5}$/i, ''), url: await publishAnnex(att.name, att.mime, att.data, by) });
      continue;
    }
    total += att.data.length;
    if (total > MAX_SUPPORT) throw new HttpError(413, `Los adjuntos pesan más de 18 MB (Gmail no los deja salir). Envía «${att.name}» como enlace.`);
    out.push(att);
    shown.push({ name: att.name });
  }
  return { attachments: out, shown };
}

/** Para la vista previa: cómo se verá cada documento (los que se publican al enviar llevan un enlace de muestra). */
const previewSupport = (list: Support[]) =>
  list.map((s) =>
    s.kind === 'url' ? { name: s.name, url: s.url } : s.link ? { name: s.name.replace(/\.[a-z0-9]{2,5}$/i, ''), url: `${PUBLIC_URL}/_anexos/se-publica-al-enviar` } : { name: s.name },
  );

/** El último envío de una propuesta, para mostrarlo en la lista. */
export function lastSend(proposalId: number): { to: string; at: string; count: number } | null {
  const row = sqlite
    .prepare('SELECT to_emails AS "to", sent_at AS at, (SELECT COUNT(*) FROM proposal_sends WHERE proposal_id = ?) AS count FROM proposal_sends WHERE proposal_id = ? ORDER BY id DESC LIMIT 1')
    .get(proposalId, proposalId) as { to: string; at: string; count: number } | undefined;
  return row ?? null;
}

interface Draft {
  /** Solicitud de cotización que se responde (en el mismo hilo de Gmail). */
  requestId: number | null;
  to: string[];
  /** Con copia (p. ej. los demás del hilo al responder una solicitud). */
  cc: string[];
  subject: string;
  name: string;
  message: string;
  items: { id: number; title: string; note: string; url: string }[];
  support: Support[];
}

function readSupport(raw: unknown): Support[] {
  const out: Support[] = [];
  for (const x of (Array.isArray(raw) ? raw : []).slice(0, 8)) {
    const r = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const name = str(r.name, 160).replace(/[\r\n"]/g, '') || 'documento';
    const link = r.link === true;
    const url = str(r.url, 1000);
    if (url) {
      if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new HttpError(400, `«${url}» no es un enlace válido (debe empezar por https://).`);
      out.push({ kind: 'url', name: name === 'documento' ? url.replace(/^https?:\/\//, '').slice(0, 80) : name, url });
    } else if (Number(r.clientDocId)) {
      // Un documento de la documentación del cliente: se toma su archivo de Drive.
      const doc = sqlite.prepare('SELECT name, drive_file_id FROM client_documents WHERE id = ?').get(Number(r.clientDocId)) as { name: string; drive_file_id: string } | undefined;
      if (!doc) throw new HttpError(404, 'Uno de los documentos del cliente ya no existe.');
      out.push({ kind: 'drive', id: doc.drive_file_id, name: doc.name, link });
    } else if (typeof r.driveId === 'string' && r.driveId) out.push({ kind: 'drive', id: str(r.driveId, 200), name, link });
    else if (typeof r.data === 'string' && r.data) {
      const mime = str(r.mime, 100);
      out.push({ kind: 'file', name, mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream', data: Buffer.from(r.data, 'base64'), link });
    }
  }
  return out;
}

async function readDraft(req: IncomingMessage, strict: boolean): Promise<Draft> {
  const body = await readJson(req, 26 * 1024 * 1024);
  const rawTo = Array.isArray(body.to) ? body.to.join(',') : String(body.to ?? '');
  const to = [...new Set(rawTo.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (strict) {
    if (!to.length) throw new HttpError(400, 'Escribe al menos un correo de destino.');
    const bad = to.find((e) => !EMAIL_RE.test(e));
    if (bad) throw new HttpError(400, `«${bad}» no es un correo válido.`);
    if (to.length > 10) throw new HttpError(400, 'Máximo 10 destinatarios por envío.');
  }
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) throw new HttpError(400, 'Elige al menos una propuesta.');
  if (rawItems.length > 10) throw new HttpError(400, 'Máximo 10 propuestas por correo.');
  const items = rawItems.map((raw) => {
    const r = raw as Record<string, unknown>;
    const p = getProposal(Number(r.id));
    if (!p) throw new HttpError(404, 'Una de las propuestas ya no existe.');
    if (strict && !p.active) throw new HttpError(400, `«${p.title || p.slug}» está pausada: actívala antes de enviarla (si no, el cliente verá un 404).`);
    return { id: p.id, title: str(r.title, 160) || p.title || p.slug, note: str(r.note, 600), url: proposals.publicUrl(p.slug) };
  });
  const subject = str(body.subject, 200) || (items.length > 1 ? `${items.length} propuestas de DeerSystems para ti` : `Tu propuesta: ${items[0].title}`);
  const cc = [...new Set(String(Array.isArray(body.cc) ? body.cc.join(',') : (body.cc ?? '')).split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))].filter((e) => !to.includes(e));
  if (cc.find((e) => !EMAIL_RE.test(e))) throw new HttpError(400, `Revisa los correos con copia: ${cc.find((e) => !EMAIL_RE.test(e))}.`);
  if (to.length + cc.length > 20) throw new HttpError(400, 'Máximo 20 destinatarios entre Para y CC.');
  return { requestId: Number(body.requestId) || null, to, cc, subject, name: str(body.name, 120), message: String(body.message ?? '').slice(0, 4000), items, support: readSupport(body.support) };
}

export async function handleProposalMail(route: string, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  switch (route) {
    // Cómo se verá el correo con lo que hay en pantalla.
    case 'POST proposals/send/preview': {
      requireOwner(v);
      const d = await readDraft(req, false);
      const m = proposalsOffer({ to: d.to.join(', ') || 'cliente@empresa.com', subject: d.subject, name: d.name, message: d.message, items: d.items, support: previewSupport(d.support) });
      json(res, 200, { subject: m.subject, to: m.to, html: m.html });
      return true;
    }

    case 'POST proposals/send': {
      requireOwner(v);
      if (!google.connectionStatus().connected) throw new HttpError(409, 'Conecta Google en Configuración para enviar correos.');
      const d = await readDraft(req, true);
      let parts: Awaited<ReturnType<typeof supportParts>>;
      try {
        parts = await supportParts(d.support, v.email);
      } catch (err) {
        throw err instanceof google.GoogleError ? new HttpError(502, err.message) : err;
      }
      const { attachments, shown } = parts;
      const m = proposalsOffer({ to: d.to.join(', '), subject: d.subject, name: d.name, message: d.message, items: d.items, support: shown });
      if (attachments.length) m.attachments = attachments;
      if (d.cc.length) m.cc = d.cc.join(', ');
      // Respuesta a una solicitud de cotización: sale en el mismo hilo de Gmail (con «Re:» y las cabeceras de respuesta).
      const request = d.requestId ? getRequest(d.requestId) : undefined;
      if (request) {
        m.thread = { id: request.thread_id, messageId: request.message_id };
        if (!/^re:/i.test(m.subject)) m.subject = `Re: ${request.subject || m.subject}`;
      }
      try {
        await google.sendMail(m);
      } catch (err) {
        throw err instanceof google.GoogleError ? new HttpError(502, err.message) : err;
      }
      const at = new Date().toISOString();
      const log = sqlite.prepare('INSERT INTO proposal_sends (proposal_id, to_emails, subject, sent_at, sent_by, attachments) VALUES (?, ?, ?, ?, ?, ?)');
      const docs = shown.map((x) => (x.url ? `${x.name} (${x.url})` : x.name)).join(', ');
      for (const it of d.items) log.run(it.id, [...d.to, ...d.cc].join(', '), d.subject, at, v.email, docs);
      // Enviada a un cliente que ya existe: queda vinculada, así al aprobarla no se le piden sus datos.
      const known = new Set(d.to.map((e) => pdb.getClientByEmail(e)?.id ?? pdb.getAccountByEmail(e)?.client_id).filter((x): x is number => !!x));
      if (known.size === 1) {
        const [clientId] = known;
        for (const it of d.items) if (!proposalClient(it.id)) setProposalClient(it.id, clientId);
      }
      if (request) markReplied(request.id, d.items.map((it) => it.id));
      json(res, 200, { ok: true, to: [...d.to, ...d.cc], count: d.items.length, replied: !!request, support: shown });
      return true;
    }
  }
  return false;
}
