import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { PARTNERS_URL } from '../config.ts';
import { db as sqlite } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, MIME, readBody, readJson } from '../http.ts';
import { brandedMessage } from '../mail.ts';
import type { Viewer } from './auth.ts';
import { actor, requireOwner, str } from './common.ts';
import * as db from './db.ts';
import { notify } from './notify.ts';

/**
 * Documentación del cliente: contratos, RUT, cámara de comercio, documentos legales, presentaciones… Todo lo que es del
 * cliente y no de una tarea. Se guarda en su carpeta de Drive (DeerSystems Partners / Cliente / Documentación) o se
 * enlaza desde tu Drive con el selector. Cada documento tiene una categoría y, si es de un proyecto, ese proyecto.
 * Se puede enviar por correo como adjunto.
 *
 * Quién ve qué: el administrador, todo. El cliente entra a la misma sección desde su espacio: sube lo que se le pida
 * (queda compartido y te llega el aviso) y ve solo lo compartido (lo suyo y lo que tú marques como visible para él).
 * El equipo de DeerSystems no la ve.
 */

export const CATEGORIES = ['contrato', 'rut', 'legal', 'presentacion', 'propuesta', 'informe', 'factura', 'tecnico', 'otro'] as const;
export type Category = (typeof CATEGORIES)[number];

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS client_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    category TEXT NOT NULL DEFAULT 'otro',
    name TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    drive_file_id TEXT NOT NULL,
    drive_url TEXT,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    linked INTEGER NOT NULL DEFAULT 0,
    author_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS client_documents_client ON client_documents(client_id, id);
`);
// Visibilidad (internal = solo tú; shared = también el cliente) y quién lo subió (para que el cliente maneje lo suyo).
for (const [col, def] of [
  ['visibility', "TEXT NOT NULL DEFAULT 'internal'"],
  ['author_kind', "TEXT NOT NULL DEFAULT 'owner'"],
  ['author_account', 'INTEGER'],
  // Enlace público (/d/{token}): quien lo tenga ve el documento sin iniciar sesión. null = sin enlace.
  ['share_token', 'TEXT'],
] as const) {
  if (!(sqlite.prepare('PRAGMA table_info(client_documents)').all() as { name: string }[]).some((c) => c.name === col)) {
    sqlite.exec(`ALTER TABLE client_documents ADD COLUMN ${col} ${def}`);
  }
}

interface Row {
  id: number;
  client_id: number;
  project_id: number | null;
  category: string;
  name: string;
  note: string;
  drive_file_id: string;
  drive_url: string | null;
  mime: string;
  size: number;
  linked: number;
  author_name: string;
  created_at: string;
  updated_at: string;
  visibility: 'internal' | 'shared';
  author_kind: 'owner' | 'client';
  author_account: number | null;
  share_token: string | null;
}

const MAX_FILE = 50 * 1024 * 1024;
/** Lo que cabe adjunto en un correo de Gmail (25 MB, con margen por la codificación). */
const MAX_MAIL = 18 * 1024 * 1024;
const now = () => new Date().toISOString();
const category = (v: unknown): Category => (CATEGORIES.includes(v as Category) ? (v as Category) : 'otro');
const get = (id: number) => sqlite.prepare('SELECT * FROM client_documents WHERE id = ?').get(id) as unknown as Row | undefined;
const driveError = (err: unknown) => (err instanceof google.GoogleError ? new HttpError(502, err.message) : (err as Error));

const isOwner = (v: Viewer) => v.kind === 'owner';
/** El cliente que entra a su propio espacio (las personas limitadas solo ven los documentos de sus proyectos). */
const ownClient = (v: Viewer, clientId: number) => v.kind === 'client' && v.clientId === clientId;
const mine = (v: Viewer, r: Row) => v.kind === 'client' && r.author_kind === 'client' && r.author_account === v.account.id;

/** Puede ver el documento: tú, siempre; el cliente, si es suyo y está compartido (y, si es limitado, de sus proyectos). */
function sees(v: Viewer, r: Row): boolean {
  if (isOwner(v)) return true;
  if (!ownClient(v, r.client_id) || r.visibility !== 'shared' || v.kind !== 'client') return false;
  return !r.project_id || !v.projects || v.projects.has(r.project_id);
}

function visibleDoc(id: number, v: Viewer): Row {
  const r = get(id);
  if (!r || !sees(v, r)) throw new HttpError(404, 'El documento no existe.');
  return r;
}

/** El cliente de la ruta: tú, cualquiera; el cliente, solo el suyo. */
function clientFor(id: number, v: Viewer): db.Client {
  if (!isOwner(v) && !ownClient(v, id)) throw new HttpError(404, 'El cliente no existe.');
  const c = db.getClient(id);
  if (!c) throw new HttpError(404, 'El cliente no existe.');
  return c;
}

function view(r: Row, v: Viewer) {
  return {
    id: r.id,
    clientId: r.client_id,
    projectId: r.project_id,
    projectName: r.project_id ? (db.getProject(r.project_id)?.name ?? null) : null,
    category: r.category,
    name: r.name,
    note: r.note,
    mime: r.mime,
    size: r.size,
    linked: !!r.linked,
    // El cliente no tiene acceso a tu Drive: abre el documento a través del portal.
    url: isOwner(v) ? (r.drive_url ?? google.fileUrl(r.drive_file_id)) : `/api/client-documents/${r.id}/download`,
    authorName: r.author_name,
    createdAt: r.created_at,
    visibility: r.visibility,
    byClient: r.author_kind === 'client',
    canEdit: isOwner(v) || mine(v, r),
    // Solo tú ves (y creas o quitas) el enlace público.
    publicUrl: isOwner(v) && r.share_token ? publicDocUrl(r.share_token) : null,
  };
}

/** El proyecto, si es de este cliente; null = documento general del cliente. */
function projectOf(clientId: number, v: unknown, viewer?: Viewer): number | null {
  const id = Number(v);
  if (!id) return null;
  const p = db.getProject(id);
  if (!p || p.client_id !== clientId) throw new HttpError(400, 'Ese proyecto no es de este cliente.');
  if (viewer?.kind === 'client' && viewer.projects && !viewer.projects.has(p.id)) throw new HttpError(400, 'Ese proyecto no es de este cliente.');
  return p.id;
}

/** Carpeta «Documentación» dentro de la del cliente en Drive. Se crea la primera vez. */
async function docsFolder(client: db.Client): Promise<string> {
  const root = await google.rootFolder();
  const clientFolder = await google.ensureFolder(db.clientFolder(client.id), client.name, root.id, (id) => db.setClientFolder(client.id, id));
  const key = `client_docs_folder:${client.id}`;
  return google.ensureFolder(db.getSetting<string>(key), 'Documentación', clientFolder, (id) => db.setSetting(key, id));
}

/** El contenido para adjuntarlo a un correo: los Documentos, Hojas y Presentaciones de Google se exportan a PDF. */
async function content(r: Row): Promise<{ name: string; mime: string; data: Buffer }> {
  const native = google.isGoogleNative(r.mime);
  const res = native ? await google.exportPdf(r.drive_file_id) : await google.downloadFile(r.drive_file_id);
  if (!res.ok) throw new google.GoogleError(`Drive ${res.status}: no se pudo leer «${r.name}».`);
  return { name: native ? `${r.name}.pdf` : r.name, mime: native ? 'application/pdf' : r.mime, data: Buffer.from(await res.arrayBuffer()) };
}

export const publicDocUrl = (token: string) => `${PARTNERS_URL}/d/${token}`;

/** Los documentos del proyecto que se pueden anexar al cierre (informes, presentaciones…), los más nuevos primero. */
export function projectAnnexes(projectId: number) {
  const rows = sqlite.prepare('SELECT * FROM client_documents WHERE project_id = ? ORDER BY created_at DESC, id DESC').all(projectId) as unknown as Row[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    category: r.category,
    mime: r.mime,
    size: r.size,
    createdAt: r.created_at,
    shared: r.visibility === 'shared',
    publicUrl: r.share_token ? publicDocUrl(r.share_token) : null,
  }));
}

/**
 * Anexa documentos del proyecto a un correo: quedan visibles para el cliente en su espacio y con enlace público
 * (se abren sin iniciar sesión; los HTML se ven como página). Devuelve el nombre y el enlace de cada uno.
 */
export function shareAnnexes(projectId: number, ids: number[]): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  for (const id of [...new Set(ids)]) {
    const r = get(id);
    if (!r || r.project_id !== projectId) continue;
    const token = r.share_token ?? randomBytes(24).toString('base64url');
    sqlite.prepare("UPDATE client_documents SET share_token = ?, visibility = 'shared', updated_at = ? WHERE id = ?").run(token, now(), r.id);
    out.push({ name: r.name.replace(/\.(html?|pdf)$/i, ''), url: publicDocUrl(token) });
  }
  return out;
}

const VIEWABLE = /^(application\/pdf|text\/html|image\/(png|jpe?g|gif|webp))/i;

/** El tipo con que se muestra en el navegador, o null si solo se puede descargar. */
function viewType(r: Row): string | null {
  const native = google.isGoogleNative(r.mime);
  const html = /html/i.test(r.mime) || /\.html?$/i.test(r.name);
  const type = native ? 'application/pdf' : html ? 'text/html; charset=utf-8' : r.mime;
  return VIEWABLE.test(type) ? type : null;
}

async function fetchContent(r: Row): Promise<Response> {
  try {
    return google.isGoogleNative(r.mime) ? await google.exportPdf(r.drive_file_id) : await google.downloadFile(r.drive_file_id);
  } catch (err) {
    throw driveError(err);
  }
}

function pipe(d: Response, res: ServerResponse): void {
  if (d.body) Readable.fromWeb(d.body as import('node:stream/web').ReadableStream).pipe(res);
  else res.end();
}

/** En el navegador. El HTML corre en un sandbox sin origen: sus scripts funcionan, pero no ven la sesión de Partners. */
async function serveView(r: Row, res: ServerResponse): Promise<void> {
  const type = viewType(r);
  if (!type) throw new HttpError(415, 'Este archivo no se puede ver en el navegador: descárgalo.');
  const d = await fetchContent(r);
  const html = type.startsWith('text/html');
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(google.isGoogleNative(r.mime) ? `${r.name}.pdf` : r.name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
    ...(html ? { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-presentation' } : {}),
  });
  pipe(d, res);
}

async function serveDownload(r: Row, res: ServerResponse): Promise<void> {
  const d = await fetchContent(r);
  const name = google.isGoogleNative(r.mime) ? `${r.name}.pdf` : r.name;
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
  });
  pipe(d, res);
}

/**
 * /d/{token}: el documento con su enlace público, sin iniciar sesión (el enlace es la llave). Se abre en el navegador
 * si se puede (PDF, HTML, imágenes, archivos de Google en PDF); si no, o con ?descargar, se descarga.
 */
export async function handlePublicDoc(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido.');
  const token = url.pathname.slice('/d/'.length).replace(/\/+$/, '');
  const r = /^[\w-]{20,}$/.test(token)
    ? (sqlite.prepare('SELECT * FROM client_documents WHERE share_token = ?').get(token) as unknown as Row | undefined)
    : undefined;
  if (!r) throw new HttpError(404, 'El documento no existe o el enlace ya no está activo.');
  if (url.searchParams.has('descargar') || !viewType(r)) return serveDownload(r, res);
  return serveView(r, res);
}

export async function handleClientDocs(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer, url: URL): Promise<boolean> {
  if (!route.includes('documents')) return false;
  switch (route) {
    case 'GET clients/:id/documents': {
      const client = clientFor(id, v);
      const rows = sqlite.prepare('SELECT * FROM client_documents WHERE client_id = ? ORDER BY created_at DESC, id DESC').all(client.id) as unknown as Row[];
      json(res, 200, rows.filter((r) => sees(v, r)).map((r) => view(r, v)));
      return true;
    }

    // Subir un archivo: va a la carpeta «Documentación» del cliente en Drive.
    case 'POST clients/:id/documents': {
      const client = clientFor(id, v);
      if (!google.connectionStatus().connected) throw new HttpError(503, 'Los documentos se guardan en Google Drive, que aún no está conectado.');
      const name = (url.searchParams.get('filename') ?? '').trim().replace(/[\\/]/g, '-').slice(0, 200);
      if (!name) throw new HttpError(400, 'Falta el nombre del archivo.');
      const projectId = projectOf(client.id, url.searchParams.get('projectId'), v);
      // Lo que sube el cliente queda compartido (lo ve él y tú); lo tuyo, como lo marques.
      const visibility = v.kind === 'client' || url.searchParams.get('visibility') === 'shared' ? 'shared' : 'internal';
      const data = await readBody(req, MAX_FILE);
      if (!data.length) throw new HttpError(400, 'El archivo está vacío.');
      const declared = String(req.headers['content-type'] ?? '').split(';')[0].trim();
      const mime = declared && declared !== 'application/octet-stream' ? declared : (MIME[extname(name).toLowerCase()]?.split(';')[0] ?? 'application/octet-stream');
      let file: google.DriveFile;
      try {
        file = await google.uploadFile(await docsFolder(client), name, mime, data);
      } catch (err) {
        throw driveError(err);
      }
      const t = now();
      const r = sqlite
        .prepare(
          `INSERT INTO client_documents (client_id, project_id, category, name, note, drive_file_id, drive_url, mime, size, linked, author_name, created_at, updated_at, visibility, author_kind, author_account)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          client.id,
          projectId,
          category(url.searchParams.get('category')),
          name,
          str(url.searchParams.get('note'), 300),
          file.id,
          file.webViewLink ?? null,
          mime,
          data.length,
          actor(v).name,
          t,
          t,
          visibility,
          v.kind === 'client' ? 'client' : 'owner',
          v.kind === 'client' ? v.account.id : null,
        );
      if (v.kind === 'client') {
        notify('client_document', {
          actor: v,
          projectId,
          title: `${v.name} subió «${name}» a la documentación`,
          body: client.name,
          path: `/clientes/${client.id}?tab=documentos`,
        });
      }
      json(res, 201, view(get(Number(r.lastInsertRowid))!, v));
      return true;
    }

    // Enlazar archivos de tu Drive (elegidos con el selector): no se copian; quitarlos de aquí no los borra de Drive.
    case 'POST clients/:id/documents/drive': {
      requireOwner(v);
      const client = db.getClient(id);
      if (!client) throw new HttpError(404, 'El cliente no existe.');
      const body = await readJson(req);
      const ids = (Array.isArray(body.fileIds) ? body.fileIds : []).filter((x): x is string => typeof x === 'string' && /^[\w-]{10,}$/.test(x)).slice(0, 20);
      if (!ids.length) throw new HttpError(400, 'No llegó ningún archivo.');
      const projectId = projectOf(client.id, body.projectId);
      const out = [];
      for (const fid of ids) {
        let m: google.DriveFile;
        try {
          m = await google.fileMeta(fid);
        } catch (err) {
          throw driveError(err);
        }
        const t = now();
        const r = sqlite
          .prepare(
            `INSERT INTO client_documents (client_id, project_id, category, name, note, drive_file_id, drive_url, mime, size, linked, author_name, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(client.id, projectId, category(body.category), m.name || 'Documento de Drive', m.id ?? fid, m.webViewLink ?? null, m.mimeType ?? 'application/octet-stream', Number(m.size) || 0, actor(v).name, t, t);
        if (body.visibility === 'shared') sqlite.prepare("UPDATE client_documents SET visibility = 'shared' WHERE id = ?").run(Number(r.lastInsertRowid));
        out.push(view(get(Number(r.lastInsertRowid))!, v));
      }
      json(res, 201, out);
      return true;
    }

    // Cambiar la categoría, el proyecto, el nombre o la nota.
    case 'PATCH client-documents/:id': {
      const r = visibleDoc(id, v);
      if (!isOwner(v) && !mine(v, r)) throw new HttpError(403, 'Solo puedes cambiar los documentos que subiste.');
      const body = await readJson(req);
      const next = {
        category: body.category !== undefined ? category(body.category) : r.category,
        project_id: body.projectId !== undefined ? projectOf(r.client_id, body.projectId, v) : r.project_id,
        // Solo tú decides qué ve el cliente (lo que él sube siempre lo ve).
        visibility: isOwner(v) && (body.visibility === 'shared' || body.visibility === 'internal') && r.author_kind !== 'client' ? body.visibility : r.visibility,
        name: typeof body.name === 'string' && body.name.trim() ? str(body.name, 200) : r.name,
        note: typeof body.note === 'string' ? str(body.note, 300) : r.note,
      };
      sqlite
        .prepare('UPDATE client_documents SET category = ?, project_id = ?, name = ?, note = ?, visibility = ?, updated_at = ? WHERE id = ?')
        .run(next.category, next.project_id, next.name, next.note, next.visibility, now(), r.id);
      json(res, 200, view(get(r.id)!, v));
      return true;
    }

    // Quitar: lo subido va a la papelera de Drive (se recupera por 30 días); lo enlazado sigue en tu Drive.
    case 'DELETE client-documents/:id': {
      const r = visibleDoc(id, v);
      if (!isOwner(v) && !mine(v, r)) throw new HttpError(403, 'Solo puedes quitar los documentos que subiste.');
      if (!r.linked) {
        try {
          await google.trashFile(r.drive_file_id);
        } catch (err) {
          console.warn(`Drive: no se pudo mandar a la papelera «${r.name}»:`, (err as Error).message);
        }
      }
      sqlite.prepare('DELETE FROM client_documents WHERE id = ?').run(r.id);
      json(res, 200, { ok: true });
      return true;
    }

    // Ver en el navegador: páginas HTML (reportes animados), PDF e imágenes.
    case 'GET client-documents/:id/view':
      await serveView(visibleDoc(id, v), res);
      return true;

    case 'GET client-documents/:id/download':
      await serveDownload(visibleDoc(id, v), res);
      return true;

    // Enlace público: crearlo (o devolver el que ya hay) y quitarlo. Quitarlo deja sin efecto el enlace enviado.
    case 'POST client-documents/:id/share': {
      requireOwner(v);
      const r = visibleDoc(id, v);
      if (!r.share_token) sqlite.prepare('UPDATE client_documents SET share_token = ? WHERE id = ?').run(randomBytes(24).toString('base64url'), r.id);
      json(res, 200, view(get(r.id)!, v));
      return true;
    }
    case 'DELETE client-documents/:id/share': {
      requireOwner(v);
      const r = visibleDoc(id, v);
      sqlite.prepare('UPDATE client_documents SET share_token = NULL WHERE id = ?').run(r.id);
      json(res, 200, view(get(r.id)!, v));
      return true;
    }

    // Enviar uno o varios documentos por correo, como adjuntos, con la marca de DeerSystems.
    case 'POST client-documents/send': {
      requireOwner(v);
      if (!google.connectionStatus().connected) throw new HttpError(409, 'Conecta Google en Configuración para enviar correos.');
      const body = await readJson(req);
      const rows = (Array.isArray(body.ids) ? body.ids : []).map((x) => get(Number(x))).filter((x): x is Row => !!x);
      if (!rows.length) throw new HttpError(400, 'Elige al menos un documento.');
      const list = (v2: unknown) =>
        [...new Set(String(Array.isArray(v2) ? v2.join(',') : (v2 ?? '')).split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
      const to = list(body.to);
      const cc = list(body.cc).filter((e) => !to.includes(e));
      const bad = [...to, ...cc].find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
      if (!to.length) throw new HttpError(400, 'Escribe al menos un correo de destino.');
      if (bad) throw new HttpError(400, `Revisa el correo: ${bad}`);
      if (to.length + cc.length > 20) throw new HttpError(400, 'Máximo 20 destinatarios.');
      const files = [];
      let total = 0;
      for (const r of rows) {
        let f;
        try {
          f = await content(r);
        } catch (err) {
          throw driveError(err);
        }
        total += f.data.length;
        if (total > MAX_MAIL) throw new HttpError(413, 'Los documentos pesan más de lo que cabe en un correo (18 MB). Envía menos o compártelos por enlace de Drive.');
        files.push({ name: f.name, mime: f.mime, data: f.data });
      }
      const subject = str(body.subject, 200) || (rows.length === 1 ? rows[0].name : `${rows.length} documentos de DeerSystems`);
      const message = String(body.message ?? '').trim().slice(0, 6000) || `Te compartimos ${rows.length === 1 ? 'el documento adjunto' : 'los documentos adjuntos'}.`;
      const m = brandedMessage({
        to: to.join(', '),
        subject,
        eyebrow: 'Documentos',
        title: subject,
        body: `${message}\n\n**Adjuntos:**\n${files.map((f) => `- ${f.name}`).join('\n')}`,
        footnote: 'Si tienes preguntas, responde este correo.',
      });
      if (cc.length) m.cc = cc.join(', ');
      m.attachments = files;
      try {
        await google.sendMail(m);
      } catch (err) {
        throw driveError(err);
      }
      json(res, 200, { ok: true, to, cc, count: files.length });
      return true;
    }
  }
  return false;
}
