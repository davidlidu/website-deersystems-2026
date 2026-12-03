import type { IncomingMessage, ServerResponse } from 'node:http';
import { db as sqlite, getProposal } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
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
 * de Drive (los Documentos, Hojas y Presentaciones de Google se adjuntan en PDF).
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

const MAX_SUPPORT = 18 * 1024 * 1024;
type Attachment = NonNullable<google.Mail['attachments']>[number];
/** Un documento de soporte: subido desde el computador (base64) o elegido en Drive (se descarga al enviar). */
type Support = { kind: 'file'; name: string; mime: string; data: Buffer } | { kind: 'drive'; id: string; name: string };

const GOOGLE_NATIVE = /^application\/vnd\.google-apps\.(document|spreadsheet|presentation|drawing)$/;

/** Los documentos de soporte como adjuntos del correo (los de Google en PDF). */
async function supportAttachments(list: Support[]): Promise<Attachment[]> {
  const out: Attachment[] = [];
  let total = 0;
  for (const s of list) {
    let att: Attachment;
    if (s.kind === 'file') att = { name: s.name, mime: s.mime, data: s.data };
    else {
      const meta = await google.fileMeta(s.id);
      const native = GOOGLE_NATIVE.test(meta.mimeType ?? '');
      const r = native ? await google.exportPdf(s.id) : await google.downloadFile(s.id);
      if (!r.ok) throw new google.GoogleError(`Drive ${r.status}: no se pudo descargar «${meta.name}».`);
      att = { name: native && !/\.pdf$/i.test(meta.name) ? `${meta.name}.pdf` : meta.name, mime: native ? 'application/pdf' : meta.mimeType || 'application/octet-stream', data: Buffer.from(await r.arrayBuffer()) };
    }
    total += att.data.length;
    if (total > MAX_SUPPORT) throw new HttpError(413, `Los documentos de soporte pesan más de 18 MB (Gmail no los deja salir). Quita «${att.name}» o comparte su enlace de Drive en el mensaje.`);
    out.push(att);
  }
  return out;
}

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
    if (typeof r.driveId === 'string' && r.driveId) out.push({ kind: 'drive', id: str(r.driveId, 200), name });
    else if (typeof r.data === 'string' && r.data) {
      const mime = str(r.mime, 100);
      out.push({ kind: 'file', name, mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream', data: Buffer.from(r.data, 'base64') });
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
      const m = proposalsOffer({ to: d.to.join(', ') || 'cliente@empresa.com', subject: d.subject, name: d.name, message: d.message, items: d.items, support: d.support.map((s) => s.name) });
      json(res, 200, { subject: m.subject, to: m.to, html: m.html });
      return true;
    }

    case 'POST proposals/send': {
      requireOwner(v);
      if (!google.connectionStatus().connected) throw new HttpError(409, 'Conecta Google en Configuración para enviar correos.');
      const d = await readDraft(req, true);
      let attachments: Attachment[] = [];
      try {
        attachments = await supportAttachments(d.support);
      } catch (err) {
        throw err instanceof google.GoogleError ? new HttpError(502, err.message) : err;
      }
      const m = proposalsOffer({ to: d.to.join(', '), subject: d.subject, name: d.name, message: d.message, items: d.items, support: attachments.map((a) => a.name) });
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
      for (const it of d.items) log.run(it.id, [...d.to, ...d.cc].join(', '), d.subject, at, v.email, attachments.map((a) => a.name).join(', '));
      // Enviada a un cliente que ya existe: queda vinculada, así al aprobarla no se le piden sus datos.
      const known = new Set(d.to.map((e) => pdb.getClientByEmail(e)?.id ?? pdb.getAccountByEmail(e)?.client_id).filter((x): x is number => !!x));
      if (known.size === 1) {
        const [clientId] = known;
        for (const it of d.items) if (!proposalClient(it.id)) setProposalClient(it.id, clientId);
      }
      if (request) markReplied(request.id, d.items.map((it) => it.id));
      json(res, 200, { ok: true, to: [...d.to, ...d.cc], count: d.items.length, replied: !!request, attachments: attachments.map((a) => a.name) });
      return true;
    }
  }
  return false;
}
