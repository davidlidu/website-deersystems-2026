import type { IncomingMessage, ServerResponse } from 'node:http';
import { db as sqlite } from '../db.ts';
import { HttpError, json, readJson } from '../http.ts';
import type { Viewer } from './auth.ts';
import { requireOwner } from './common.ts';
import * as db from './db.ts';

/**
 * Notas internas sobre un cliente (ficha del cliente, solo el administrador): información importante que no cabe en un
 * proyecto (cómo prefiere que lo contacten, quién decide, acuerdos comerciales, cuidados…). El cliente no las ve.
 */
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS client_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    author_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS client_notes_client ON client_notes(client_id, pinned, created_at);
`);

export interface ClientNote {
  id: number;
  client_id: number;
  body: string;
  pinned: number;
  author_name: string;
  created_at: string;
  updated_at: string;
}

const MAX = 10_000;

/** Las fijadas primero; luego las más recientes. */
export const listClientNotes = (clientId: number) =>
  sqlite.prepare('SELECT * FROM client_notes WHERE client_id = ? ORDER BY pinned DESC, created_at DESC, id DESC').all(clientId) as unknown as ClientNote[];

const getNote = (id: number) => sqlite.prepare('SELECT * FROM client_notes WHERE id = ?').get(id) as unknown as ClientNote | undefined;

const view = (n: ClientNote) => ({
  id: n.id,
  body: n.body,
  pinned: !!n.pinned,
  authorName: n.author_name,
  createdAt: n.created_at,
  updatedAt: n.updated_at,
});

export async function handleClientNotes(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  switch (route) {
    case 'GET clients/:id/notes': {
      requireOwner(v);
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      json(res, 200, listClientNotes(id).map(view));
      return true;
    }
    case 'POST clients/:id/notes': {
      requireOwner(v);
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      const body = await readJson(req, 50_000);
      const text = typeof body.body === 'string' ? body.body.trim().slice(0, MAX) : '';
      if (!text) throw new HttpError(400, 'Escribe la nota.');
      const t = new Date().toISOString();
      const { lastInsertRowid } = sqlite
        .prepare('INSERT INTO client_notes (client_id, body, pinned, author_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, text, body.pinned ? 1 : 0, v.name || v.email, t, t);
      json(res, 201, view(getNote(Number(lastInsertRowid))!));
      return true;
    }
    case 'PATCH client-notes/:id': {
      requireOwner(v);
      const n = getNote(id);
      if (!n) throw new HttpError(404, 'La nota no existe.');
      const body = await readJson(req, 50_000);
      const text = typeof body.body === 'string' ? body.body.trim().slice(0, MAX) : n.body;
      if (!text) throw new HttpError(400, 'La nota está vacía.');
      const pinned = typeof body.pinned === 'boolean' ? (body.pinned ? 1 : 0) : n.pinned;
      // Fijar o soltar no cambia la fecha de edición.
      const updated = text !== n.body ? new Date().toISOString() : n.updated_at;
      sqlite.prepare('UPDATE client_notes SET body = ?, pinned = ?, updated_at = ? WHERE id = ?').run(text, pinned, updated, id);
      json(res, 200, view(getNote(id)!));
      return true;
    }
    case 'DELETE client-notes/:id': {
      requireOwner(v);
      if (!getNote(id)) throw new HttpError(404, 'La nota no existe.');
      sqlite.prepare('DELETE FROM client_notes WHERE id = ?').run(id);
      json(res, 200, { ok: true });
      return true;
    }
  }
  return false;
}
