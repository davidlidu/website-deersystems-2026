import { db } from '../db.ts';

/** Estados fijos de una tarea, en el orden en que avanza. */
export const TASK_STATUSES = ['pendiente', 'en_progreso', 'en_revision', 'bloqueada', 'completada'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
/** Lo que un cliente puede hacer con sus propias tareas: nunca darlas por completadas. */
export const CLIENT_STATUSES: readonly TaskStatus[] = ['pendiente', 'en_progreso', 'en_revision'];

export const PROJECT_STATUSES = ['activo', 'pausado', 'finalizado'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export type Role = 'team' | 'client';
/** "deersystems" = lo resuelve tu lado (tú o alguien del equipo); "cliente" = le toca al cliente. */
export type Side = 'deersystems' | 'cliente';

export interface Client {
  id: number;
  name: string;
  contact_name: string;
  /** Correo de acceso y contacto. Puede faltar en clientes solo de facturación (importados de SmartBilling). */
  email: string | null;
  phone: string;
  created_at: string;
  drive_folder_id: string | null;
  /** Documento para la cuenta de cobro: NIT, CC, CE o pasaporte. */
  doc_type: string;
  doc_number: string;
  city: string;
  address: string;
  /** Id del cliente en SmartBilling, si vino de allá (la importación es idempotente). */
  sb_id: string | null;
  /** Otros correos del cliente (facturación, contabilidad…), en JSON: [{email, label, invoices}]. */
  extra_emails: string;
}

export interface Account {
  id: number;
  email: string;
  name: string;
  role: Role;
  client_id: number | null;
  password_hash: string;
  active: number;
  session_version: number;
  last_login_at: string | null;
  created_at: string;
  /** Cuentas de cliente: 1 = ve todos los proyectos del cliente; 0 = solo los de account_projects (p. ej. un ejecutivo de una agencia). */
  all_projects: number;
  /** 1 = la persona principal del cliente (si ninguna lo está, es la primera que se creó). */
  is_primary: number;
  /** Cuentas de cliente: ve pagos, cuentas de cobro y estado de cuenta. */
  billing: number;
  /** Cuentas de cliente: 1 = solo ve sus tareas (las que lo tienen como persona del cliente), p. ej. el equipo del cliente en un proyecto compartido. */
  own_tasks: number;
}

export interface Project {
  id: number;
  client_id: number;
  proposal_id: number | null;
  name: string;
  scope: string;
  pricing: string;
  approved_option: string;
  approval_notes: string;
  status: ProjectStatus;
  start_date: string | null;
  end_date: string | null;
  approved_at: string;
  approved_by: string;
  /** Rondas de ajustes incluidas en este proyecto; null = las de Configuración (por defecto 2). */
  revision_rounds: number | null;
  /** TRM fija del proyecto (pagos en USD): se fija al aprobar y se puede ajustar en Pagos. */
  trm: number | null;
  trm_date: string | null;
  /** Equipo del proyecto en JSON (ProjectPerson[]): quién hace qué y con qué habilidades. */
  people: string;
  /** En espera desde (AAAA-MM-DD); null si no está en espera. */
  paused_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Phase {
  id: number;
  project_id: number;
  name: string;
  position: number;
}

export interface Task {
  id: number;
  project_id: number;
  phase_id: number | null;
  title: string;
  description: string;
  status: TaskStatus;
  side: Side;
  assignee_id: number | null;
  start_date: string | null;
  due_date: string | null;
  position: number;
  source: 'propuesta' | 'manual' | 'reunion';
  /** 'reunion' = reunión con el cliente en el cronograma (se pinta con la franja naranja). */
  kind: 'tarea' | 'reunion';
  completed_at: string | null;
  /** 1 = entrega al cliente: la revisa, la aprueba o pide ajustes (con rondas). 0 = tarea operativa del equipo. */
  client_delivery: number;
  /** Rondas de ajustes pedidas sobre esta entrega (0 = primera versión). */
  revision_round: number;
  /** Cuándo y quién aprobó la entrega («Paula Méndez» o «Laura (por el cliente)»). */
  approved_at: string | null;
  approved_by: string | null;
  /** Persona del cliente a cargo (proyectos compartidos), solo en tareas del cliente. */
  client_assignee: string;
  /** Entregas al cliente: la persona del cliente que la revisa y la aprueba o pide ajustes ('' = el cliente en general). */
  client_reviewer: string;
  /** 1 = es de todos: tú, tu equipo, el cliente y su equipo (la ven todos y a todos les llegan sus avisos). */
  everyone: number;
  created_at: string;
  updated_at: string;
}

db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact_name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('team', 'client')),
    client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    session_version INTEGER NOT NULL DEFAULT 1,
    last_login_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    proposal_id INTEGER,
    name TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    pricing TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'activo',
    start_date TEXT,
    end_date TEXT,
    approved_at TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS projects_client ON projects(client_id);
  CREATE INDEX IF NOT EXISTS projects_proposal ON projects(proposal_id);
  CREATE TABLE IF NOT EXISTS phases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    phase_id INTEGER REFERENCES phases(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pendiente',
    side TEXT NOT NULL DEFAULT 'deersystems',
    assignee_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    start_date TEXT,
    due_date TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'manual',
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ai_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    purpose TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    ok INTEGER NOT NULL,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS ai_usage_at ON ai_usage(at);
`);

/** Columnas agregadas después de la primera versión: se crean si la base es anterior. */
function addColumn(table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn('projects', 'approved_option', "TEXT NOT NULL DEFAULT ''");
addColumn('projects', 'approval_notes', "TEXT NOT NULL DEFAULT ''");
addColumn('projects', 'revision_rounds', 'INTEGER');
addColumn('tasks', 'revision_round', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tasks', 'client_delivery', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tasks', 'approved_at', 'TEXT');
addColumn('tasks', 'approved_by', 'TEXT');
addColumn('tasks', 'client_assignee', "TEXT NOT NULL DEFAULT ''");
addColumn('tasks', 'client_reviewer', "TEXT NOT NULL DEFAULT ''");
addColumn('tasks', 'everyone', 'INTEGER NOT NULL DEFAULT 0');
addColumn('projects', 'trm', 'REAL');
addColumn('projects', 'trm_date', 'TEXT');
addColumn('projects', 'people', "TEXT NOT NULL DEFAULT '[]'");

const now = () => new Date().toISOString();
const all = <T>(sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as unknown as T[];
const one = <T>(sql: string, ...params: (string | number | null)[]) =>
  db.prepare(sql).get(...params) as unknown as T | undefined;

/** Ejecuta varias escrituras como una sola: o quedan todas o ninguna. */
export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ───────── Ajustes (JSON por clave) ─────────

export function getSetting<T>(key: string): T | null {
  const row = one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row ? (JSON.parse(row.value) as T) : null;
}

export function setSetting(key: string, value: unknown): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

export function deleteSetting(key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

// ───────── Cuentas ─────────

export const getAccount = (id: number) => one<Account>('SELECT * FROM accounts WHERE id = ?', id);
export const getAccountByEmail = (email: string) => one<Account>('SELECT * FROM accounts WHERE email = ?', email);
/**
 * La cuenta principal del cliente: la que marcaste como principal o, si no, la primera que se creó (las demás son
 * ejecutivos o personas adicionales). Es el contacto del cliente: a ella le llegan, p. ej., las cuentas de cobro.
 */
export const getClientAccount = (clientId: number) =>
  one<Account>("SELECT * FROM accounts WHERE client_id = ? AND role = 'client' ORDER BY is_primary DESC, id LIMIT 1", clientId);
/** Todas las personas de todos los clientes (para «Ver como»). */
export const listAllClientAccounts = () => all<Account>("SELECT * FROM accounts WHERE role = 'client' AND client_id IS NOT NULL ORDER BY client_id, is_primary DESC, name");
/** Todas las personas del cliente que entran al portal, la principal primero. */
export const listClientAccounts = (clientId: number) =>
  all<Account>("SELECT * FROM accounts WHERE client_id = ? AND role = 'client' ORDER BY is_primary DESC, id", clientId);

/** Cambia la persona principal del cliente. Si el correo del cliente era el de la anterior, pasa a ser el de la nueva. */
export function setPrimaryAccount(clientId: number, accountId: number): void {
  transaction(() => {
    const before = getClientAccount(clientId);
    const next = getAccount(accountId)!;
    db.prepare("UPDATE accounts SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE client_id = ? AND role = 'client'").run(accountId, clientId);
    const client = getClient(clientId);
    if (client && before && client.email === before.email) db.prepare('UPDATE clients SET email = ? WHERE id = ?').run(next.email, clientId);
  });
}

/** Proyectos que ve una cuenta de cliente limitada (si ve todos, no se usa). */
export const accountProjectIds = (accountId: number) =>
  all<{ project_id: number }>('SELECT project_id FROM account_projects WHERE account_id = ? ORDER BY project_id', accountId).map((r) => r.project_id);

export function setAccountAccess(id: number, a: { allProjects: boolean; billing: boolean; projectIds: number[]; ownTasks?: boolean }): void {
  transaction(() => {
    db.prepare('UPDATE accounts SET all_projects = ?, billing = ? WHERE id = ?').run(a.allProjects ? 1 : 0, a.billing ? 1 : 0, id);
    if (a.ownTasks !== undefined) db.prepare('UPDATE accounts SET own_tasks = ? WHERE id = ?').run(a.ownTasks ? 1 : 0, id);
    db.prepare('DELETE FROM account_projects WHERE account_id = ?').run(id);
    const add = db.prepare('INSERT OR IGNORE INTO account_projects (account_id, project_id) VALUES (?, ?)');
    for (const p of a.projectIds) add.run(id, p);
  });
}

/** ¿Esta cuenta de cliente ve el proyecto? */
export const accountSeesProject = (a: Account, p: { id: number; client_id: number }) =>
  a.client_id === p.client_id && (!!a.all_projects || !!one('SELECT 1 FROM account_projects WHERE account_id = ? AND project_id = ?', a.id, p.id));

/** Las personas activas del cliente que ven un proyecto: a quién le llegan sus avisos y correos. */
export function projectClientAccounts(projectId: number): Account[] {
  const p = getProject(projectId);
  if (!p) return [];
  return listClientAccounts(p.client_id).filter((a) => a.active && accountSeesProject(a, p));
}
export const listTeam = () => all<Account>("SELECT * FROM accounts WHERE role = 'team' ORDER BY name, email");

export function createAccount(a: { email: string; name: string; role: Role; clientId: number | null; passwordHash: string }) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO accounts (email, name, role, client_id, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(a.email, a.name, a.role, a.clientId, a.passwordHash, now());
  return getAccount(Number(lastInsertRowid))!;
}

/** Cambia la contraseña y cierra todas las sesiones abiertas de esa cuenta. */
export function setPassword(id: number, passwordHash: string): void {
  db.prepare('UPDATE accounts SET password_hash = ?, session_version = session_version + 1 WHERE id = ?').run(passwordHash, id);
}

export function updateAccount(id: number, fields: { name?: string; active?: boolean }): void {
  if (fields.name !== undefined) db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(fields.name, id);
  if (fields.active !== undefined) {
    db.prepare('UPDATE accounts SET active = ?, session_version = session_version + 1 WHERE id = ?').run(
      fields.active ? 1 : 0,
      id,
    );
  }
}

export function touchLogin(id: number): void {
  db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').run(now(), id);
}

export function deleteAccount(id: number): void {
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
}

export function createReset(tokenHash: string, accountId: number, expiresAt: string): void {
  db.prepare('DELETE FROM password_resets WHERE account_id = ? OR expires_at < ?').run(accountId, now());
  db.prepare('INSERT INTO password_resets (token_hash, account_id, expires_at) VALUES (?, ?, ?)').run(
    tokenHash,
    accountId,
    expiresAt,
  );
}

/** Consume el enlace de recuperación: sirve una sola vez y solo antes de vencer. */
export function useReset(tokenHash: string): number | null {
  const row = one<{ account_id: number; expires_at: string; used: number }>(
    'SELECT * FROM password_resets WHERE token_hash = ?',
    tokenHash,
  );
  if (!row || row.used || row.expires_at < now()) return null;
  db.prepare('UPDATE password_resets SET used = 1 WHERE token_hash = ?').run(tokenHash);
  return row.account_id;
}

// ───────── Clientes ─────────

export const getClient = (id: number) => one<Client>('SELECT * FROM clients WHERE id = ?', id);
export const getClientByEmail = (email: string) => one<Client>('SELECT * FROM clients WHERE email = ?', email);

export function listClients() {
  return all<
    Client & {
      projects: number;
      active_projects: number;
      paused_projects: number;
      last_login_at: string | null;
      account_active: number | null;
      /** Personas del cliente con acceso al portal (cuentas activas) y cuentas en total. */
      access_count: number;
      accounts_total: number;
      /** El último ingreso de cualquiera de sus personas. */
      last_any_login_at: string | null;
    }
  >(
    `SELECT c.*,
       (SELECT COUNT(*) FROM projects p WHERE p.client_id = c.id) AS projects,
       (SELECT COUNT(*) FROM projects p WHERE p.client_id = c.id AND p.status = 'activo') AS active_projects,
       (SELECT COUNT(*) FROM projects p WHERE p.client_id = c.id AND p.status = 'pausado') AS paused_projects,
       (SELECT COUNT(*) FROM accounts x WHERE x.client_id = c.id AND x.role = 'client' AND x.active = 1) AS access_count,
       (SELECT COUNT(*) FROM accounts x WHERE x.client_id = c.id AND x.role = 'client') AS accounts_total,
       (SELECT MAX(x.last_login_at) FROM accounts x WHERE x.client_id = c.id AND x.role = 'client') AS last_any_login_at,
       a.last_login_at, a.active AS account_active
     FROM clients c LEFT JOIN accounts a ON a.id = (SELECT id FROM accounts WHERE client_id = c.id AND role = 'client' ORDER BY is_primary DESC, id LIMIT 1)
     ORDER BY c.name`,
  );
}

export function createClient(c: {
  name: string;
  contactName: string;
  email: string | null;
  phone: string;
  docType?: string;
  docNumber?: string;
  city?: string;
  address?: string;
  sbId?: string | null;
}): Client {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO clients (name, contact_name, email, phone, doc_type, doc_number, city, address, sb_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(c.name, c.contactName, c.email || null, c.phone, c.docType ?? '', c.docNumber ?? '', c.city ?? '', c.address ?? '', c.sbId ?? null, now());
  return getClient(Number(lastInsertRowid))!;
}

export function updateClient(
  id: number,
  fields: {
    name?: string;
    contact_name?: string;
    phone?: string;
    email?: string | null;
    doc_type?: string;
    doc_number?: string;
    city?: string;
    address?: string;
    sb_id?: string | null;
    extra_emails?: ExtraEmail[];
  },
): void {
  for (const [col, value] of Object.entries(fields)) {
    if (value !== undefined) db.prepare(`UPDATE clients SET ${col} = ? WHERE id = ?`).run(Array.isArray(value) ? JSON.stringify(value) : value, id);
  }
}

/** Correo adicional del cliente. `invoices`: si recibe las cuentas de cobro. */
export interface ExtraEmail {
  email: string;
  label: string;
  invoices: boolean;
}

export function extraEmails(client: Pick<Client, 'extra_emails'> | undefined): ExtraEmail[] {
  try {
    const list = JSON.parse(client?.extra_emails || '[]');
    return Array.isArray(list) ? list.filter((e) => typeof e?.email === 'string' && e.email) : [];
  } catch {
    return [];
  }
}

/** A quién van las cuentas de cobro: la cuenta del portal o el correo de contacto, más los adicionales marcados. */
export function invoiceEmails(clientId: number): string[] {
  const client = getClient(clientId);
  if (!client) return [];
  const main = getClientAccount(clientId)?.email || client.email;
  return [...new Set([main, ...extraEmails(client).filter((e) => e.invoices).map((e) => e.email)].filter((e): e is string => !!e).map((e) => e.toLowerCase()))];
}

// ───────── Proyectos, fases y tareas ─────────

export interface Progress {
  total: number;
  done: number;
  percent: number;
}

/** % de avance = tareas completadas / total. Sin tareas, 0 %. */
export function progressOf(projectId: number): Progress {
  const row = one<{ total: number; done: number }>(
    "SELECT COUNT(*) AS total, COALESCE(SUM(status = 'completada'), 0) AS done FROM tasks WHERE project_id = ?",
    projectId,
  )!;
  return { ...row, percent: row.total ? Math.round((row.done / row.total) * 100) : 0 };
}

export const getProject = (id: number) => one<Project>('SELECT * FROM projects WHERE id = ?', id);
export const listProjects = (clientId?: number) =>
  clientId === undefined
    ? all<Project>("SELECT * FROM projects ORDER BY status = 'activo' DESC, approved_at DESC")
    : all<Project>("SELECT * FROM projects WHERE client_id = ? ORDER BY status = 'activo' DESC, approved_at DESC", clientId);
export const projectsForProposal = (proposalId: number) =>
  all<Project>('SELECT * FROM projects WHERE proposal_id = ? ORDER BY approved_at', proposalId);

export function createProject(p: {
  clientId: number;
  proposalId: number | null;
  name: string;
  scope: string;
  pricing: string;
  approvedOption: string;
  approvalNotes: string;
  startDate: string | null;
  endDate: string | null;
  by: string;
}): Project {
  const t = now();
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO projects (client_id, proposal_id, name, scope, pricing, approved_option, approval_notes, start_date, end_date, approved_at, approved_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(p.clientId, p.proposalId, p.name, p.scope, p.pricing, p.approvedOption, p.approvalNotes, p.startDate, p.endDate, t, p.by, t, t);
  return getProject(Number(lastInsertRowid))!;
}

export function updateProject(
  id: number,
  fields: Partial<Pick<Project, 'name' | 'scope' | 'pricing' | 'approved_option' | 'approval_notes' | 'status' | 'start_date' | 'end_date' | 'revision_rounds' | 'trm' | 'trm_date' | 'people' | 'paused_at'>>,
): void {
  for (const [col, value] of Object.entries(fields)) {
    if (value !== undefined) db.prepare(`UPDATE projects SET ${col} = ?, updated_at = ? WHERE id = ?`).run(value, now(), id);
  }
}

export function deleteProject(id: number): void {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

export const listPhases = (projectId: number) =>
  all<Phase>('SELECT * FROM phases WHERE project_id = ? ORDER BY position, id', projectId);

export function createPhase(projectId: number, name: string, position: number): Phase {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO phases (project_id, name, position) VALUES (?, ?, ?)')
    .run(projectId, name, position);
  return one<Phase>('SELECT * FROM phases WHERE id = ?', Number(lastInsertRowid))!;
}

export const getTask = (id: number) => one<Task>('SELECT * FROM tasks WHERE id = ?', id);
export const listTasks = (projectId: number) =>
  all<Task>('SELECT * FROM tasks WHERE project_id = ? ORDER BY position, id', projectId);

export function createTask(t: {
  projectId: number;
  phaseId: number | null;
  title: string;
  description: string;
  side: Side;
  assigneeId: number | null;
  startDate: string | null;
  dueDate: string | null;
  position: number;
  source: Task['source'];
  kind?: Task['kind'];
  /** Entrega al cliente (solo tareas del equipo que no son reuniones). */
  clientDelivery?: boolean;
  /** Persona del cliente a cargo (solo tareas del cliente). */
  clientAssignee?: string;
  /** De todos: tú, tu equipo, el cliente y su equipo (no en reuniones). */
  everyone?: boolean;
}): Task {
  const ts = now();
  const delivery = t.clientDelivery && t.side === 'deersystems' && (t.kind ?? 'tarea') === 'tarea' ? 1 : 0;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO tasks (project_id, phase_id, title, description, side, assignee_id, start_date, due_date, position, source, kind, client_delivery, client_assignee, everyone, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      t.projectId,
      t.phaseId,
      t.title,
      t.description,
      t.side,
      t.assigneeId,
      t.startDate,
      t.dueDate,
      t.position,
      t.source,
      t.kind ?? 'tarea',
      delivery,
      t.side === 'cliente' ? (t.clientAssignee ?? '').slice(0, 120) : '',
      t.everyone && (t.kind ?? 'tarea') === 'tarea' ? 1 : 0,
      ts,
      ts,
    );
  return getTask(Number(lastInsertRowid))!;
}

/** Se llaman cuando una tarea queda completada (p. ej. la salida en vivo de Nexo Bot). Nunca deben lanzar. */
export const taskCompletedHooks: ((taskId: number) => void)[] = [];
const taskCompleted = (id: number) => {
  for (const h of taskCompletedHooks) {
    try {
      h(id);
    } catch (err) {
      console.error(err);
    }
  }
};

export function setTaskStatus(id: number, status: TaskStatus): void {
  // Si deja de estar completada, deja de estar aprobada.
  db.prepare(
    `UPDATE tasks SET status = ?, updated_at = ?,
       completed_at = CASE WHEN ? = 'completada' THEN COALESCE(completed_at, ?) ELSE NULL END,
       approved_at = CASE WHEN ? = 'completada' THEN approved_at ELSE NULL END,
       approved_by = CASE WHEN ? = 'completada' THEN approved_by ELSE NULL END
     WHERE id = ?`,
  ).run(status, now(), status, now(), status, status, id);
  if (status === 'completada') taskCompleted(id);
}

// ───────── Entregas y ajustes ─────────

/** Rondas de ajustes incluidas por defecto (Configuración → Entregas y ajustes). 0 = sin límite. */
export function defaultRevisionRounds(): number {
  const n = Number(getSetting<{ revisionRounds?: number }>('reviews')?.revisionRounds);
  return Number.isInteger(n) && n >= 0 && n <= 20 ? n : 2;
}

/** Las del proyecto si se fijaron (p. ej. lo que dice la propuesta); si no, las de Configuración. */
export function includedRounds(project: Pick<Project, 'revision_rounds'> | undefined): number {
  const n = project?.revision_rounds;
  return n !== null && n !== undefined && n >= 0 ? n : defaultRevisionRounds();
}

/** El cliente (o el equipo por él) aprueba la entrega: queda completada y firmada. */
export function approveTask(id: number, by: string): void {
  const t = now();
  db.prepare(
    `UPDATE tasks SET status = 'completada', completed_at = COALESCE(completed_at, ?), approved_at = ?, approved_by = ?, updated_at = ? WHERE id = ?`,
  ).run(t, t, by.slice(0, 200), t, id);
  taskCompleted(id);
}

/** Se piden ajustes: suma una ronda y la entrega vuelve a En progreso. */
export function requestTaskChanges(id: number): void {
  db.prepare(
    `UPDATE tasks SET revision_round = revision_round + 1, status = 'en_progreso', completed_at = NULL, approved_at = NULL, approved_by = NULL, updated_at = ? WHERE id = ?`,
  ).run(now(), id);
}

// ───────── Consumo de IA ─────────

export interface UsageRow {
  provider: string;
  model: string;
  purpose: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  latency_ms: number;
  ok: boolean;
  error: string | null;
}

export function logUsage(u: UsageRow): void {
  db.prepare(
    `INSERT INTO ai_usage (at, provider, model, purpose, input_tokens, output_tokens, cost_usd, latency_ms, ok, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(now(), u.provider, u.model, u.purpose, u.input_tokens, u.output_tokens, u.cost_usd, u.latency_ms, u.ok ? 1 : 0, u.error);
}

/** Totales desde una fecha, agrupados por proveedor y modelo. */
export function usageSince(since: string) {
  return all<{ provider: string; model: string; calls: number; failed: number; input_tokens: number; output_tokens: number; cost_usd: number }>(
    `SELECT provider, model, COUNT(*) AS calls, SUM(ok = 0) AS failed,
       SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd
     FROM ai_usage WHERE at >= ? GROUP BY provider, model ORDER BY cost_usd DESC, calls DESC`,
    since,
  );
}

export function usageByDay(since: string) {
  return all<{ day: string; calls: number; tokens: number; cost_usd: number }>(
    `SELECT substr(at, 1, 10) AS day, COUNT(*) AS calls, SUM(input_tokens + output_tokens) AS tokens, SUM(cost_usd) AS cost_usd
     FROM ai_usage WHERE at >= ? GROUP BY day ORDER BY day`,
    since,
  );
}

export const recentUsage = (limit: number) =>
  all<UsageRow & { id: number; at: string }>('SELECT * FROM ai_usage ORDER BY id DESC LIMIT ?', limit);

// ───────── Fase 2: edición de tareas y fases, notas, avances y bitácora ─────────

db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'nota' CHECK (kind IN ('nota', 'avance')),
    visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'internal')),
    author_kind TEXT NOT NULL,
    author_id INTEGER,
    author_name TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notes_project ON notes(project_id, created_at);
  CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id INTEGER,
    actor_kind TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    internal INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS activity_project ON activity(project_id, id);
`);
// Avances: los que redactó la IA llevan la marca; cada proyecto puede publicar uno automático al día.
addColumn('notes', 'ai', 'INTEGER NOT NULL DEFAULT 0');
addColumn('notes', 'emailed_at', 'TEXT');
addColumn('projects', 'auto_updates', 'INTEGER NOT NULL DEFAULT 0');

export type TaskFields = Partial<
  Pick<
    Task,
    'title' | 'description' | 'side' | 'assignee_id' | 'phase_id' | 'start_date' | 'due_date' | 'position' | 'kind' | 'client_delivery' | 'client_assignee' | 'client_reviewer' | 'everyone'
  >
>;

export function updateTask(id: number, fields: TaskFields): void {
  for (const [col, value] of Object.entries(fields)) {
    if (value !== undefined) db.prepare(`UPDATE tasks SET ${col} = ?, updated_at = ? WHERE id = ?`).run(value, now(), id);
  }
}

export function deleteTask(id: number): void {
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}

export function nextTaskPosition(projectId: number): number {
  return one<{ p: number }>('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE project_id = ?', projectId)!.p;
}

export const getPhase = (id: number) => one<Phase>('SELECT * FROM phases WHERE id = ?', id);

export function nextPhasePosition(projectId: number): number {
  return one<{ p: number }>('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM phases WHERE project_id = ?', projectId)!.p;
}

export function updatePhase(id: number, fields: { name?: string; position?: number }): void {
  if (fields.name !== undefined) db.prepare('UPDATE phases SET name = ? WHERE id = ?').run(fields.name, id);
  if (fields.position !== undefined) db.prepare('UPDATE phases SET position = ? WHERE id = ?').run(fields.position, id);
}

/** Las tareas de la fase no se borran: quedan "Sin fase". */
export function deletePhase(id: number): void {
  db.prepare('DELETE FROM phases WHERE id = ?').run(id);
}

export interface Note {
  id: number;
  project_id: number;
  task_id: number | null;
  kind: 'nota' | 'avance';
  visibility: 'shared' | 'internal';
  author_kind: 'owner' | 'team' | 'client';
  author_id: number | null;
  author_name: string;
  body: string;
  /** 1 = lo redactó la IA (generador de avances). */
  ai: number;
  /** Avances: cuándo se le envió completo al cliente por correo (al publicar o con «Enviar por correo»). */
  emailed_at: string | null;
  created_at: string;
  updated_at: string;
}

export const getNote = (id: number) => one<Note>('SELECT * FROM notes WHERE id = ?', id);

/** Notas de un proyecto (o de una tarea). Sin `internal`, el cliente no ve las internas. */
export function listNotes(projectId: number, opts: { internal: boolean; taskId?: number | null; kind?: Note['kind'] }) {
  const where = ['project_id = ?'];
  const params: (string | number)[] = [projectId];
  if (!opts.internal) where.push("visibility = 'shared'");
  if (opts.taskId === null) where.push('task_id IS NULL');
  else if (opts.taskId !== undefined) {
    where.push('task_id = ?');
    params.push(opts.taskId);
  }
  if (opts.kind) {
    where.push('kind = ?');
    params.push(opts.kind);
  }
  return all<Note>(`SELECT * FROM notes WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`, ...params);
}

/** Cantidad de comentarios por tarea, para mostrar el contador en la lista. */
export function commentCounts(projectId: number, internal: boolean): Map<number, number> {
  const rows = all<{ task_id: number; n: number }>(
    `SELECT task_id, COUNT(*) AS n FROM notes WHERE project_id = ? AND task_id IS NOT NULL ${internal ? '' : "AND visibility = 'shared'"} GROUP BY task_id`,
    projectId,
  );
  return new Map(rows.map((r) => [r.task_id, r.n]));
}

export function createNote(n: Omit<Note, 'id' | 'created_at' | 'updated_at' | 'ai' | 'emailed_at'> & { ai?: boolean }): Note {
  const t = now();
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO notes (project_id, task_id, kind, visibility, author_kind, author_id, author_name, body, ai, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(n.project_id, n.task_id, n.kind, n.visibility, n.author_kind, n.author_id, n.author_name, n.body, n.ai ? 1 : 0, t, t);
  return getNote(Number(lastInsertRowid))!;
}

export function updateNote(id: number, body: string, visibility?: Note['visibility']): void {
  db.prepare('UPDATE notes SET body = ?, updated_at = ? WHERE id = ?').run(body, now(), id);
  if (visibility) db.prepare('UPDATE notes SET visibility = ? WHERE id = ?').run(visibility, id);
}

export function markNoteEmailed(id: number): void {
  db.prepare('UPDATE notes SET emailed_at = ? WHERE id = ?').run(now(), id);
}

export function deleteNote(id: number): void {
  db.prepare('DELETE FROM notes WHERE id = ?').run(id);
}

export interface Activity {
  id: number;
  project_id: number;
  task_id: number | null;
  actor_kind: string;
  actor_name: string;
  type: string;
  data: string;
  internal: number;
  created_at: string;
}

/** Bitácora: cada cambio queda registrado. `internal` = no lo ve el cliente. */
export function logActivity(a: {
  projectId: number;
  taskId?: number | null;
  actorKind: string;
  actorName: string;
  type: string;
  data?: Record<string, unknown>;
  internal?: boolean;
}): void {
  db.prepare(
    `INSERT INTO activity (project_id, task_id, actor_kind, actor_name, type, data, internal, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(a.projectId, a.taskId ?? null, a.actorKind, a.actorName, a.type, JSON.stringify(a.data ?? {}), a.internal ? 1 : 0, now());
}

export function listActivity(projectId: number, opts: { internal: boolean; taskId?: number; limit?: number }) {
  const where = ['project_id = ?'];
  const params: (string | number)[] = [projectId];
  if (!opts.internal) where.push('internal = 0');
  if (opts.taskId !== undefined) {
    where.push('task_id = ?');
    params.push(opts.taskId);
  }
  params.push(opts.limit ?? 200);
  return all<Activity>(`SELECT * FROM activity WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...params);
}

// ───────── Fase 3: notificaciones y adjuntos en Drive ─────────

db.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('owner', 'account')),
    recipient_id INTEGER,
    project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
    task_id INTEGER,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT NOT NULL DEFAULT '/',
    read_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notifications_recipient ON notifications(recipient_kind, recipient_id, id);
  CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    drive_file_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'internal')),
    author_kind TEXT NOT NULL,
    author_id INTEGER,
    author_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS attachments_project ON attachments(project_id, id);
`);
addColumn('clients', 'drive_folder_id', 'TEXT');

// Clientes solo de facturación (sin acceso al portal): el correo deja de ser obligatorio.
// SQLite no permite quitar NOT NULL: se reconstruye la tabla con las llaves foráneas apagadas
// (si no, borrar la tabla vieja arrastraría en cascada sus proyectos).
if ((db.prepare('PRAGMA table_info(clients)').all() as { name: string; notnull: number }[]).find((c) => c.name === 'email')?.notnull) {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE clients_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        contact_name TEXT NOT NULL DEFAULT '',
        email TEXT UNIQUE,
        phone TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        drive_folder_id TEXT
      );
      INSERT INTO clients_new (id, name, contact_name, email, phone, created_at, drive_folder_id)
        SELECT id, name, contact_name, email, phone, created_at, drive_folder_id FROM clients;
      DROP TABLE clients;
      ALTER TABLE clients_new RENAME TO clients;
      COMMIT;
    `);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  const broken = db.prepare('PRAGMA foreign_key_check').all();
  if (broken.length) throw new Error(`Migración de clientes: ${broken.length} referencias rotas.`);
}
addColumn('clients', 'doc_type', "TEXT NOT NULL DEFAULT ''");
addColumn('clients', 'doc_number', "TEXT NOT NULL DEFAULT ''");
addColumn('clients', 'city', "TEXT NOT NULL DEFAULT ''");
addColumn('clients', 'address', "TEXT NOT NULL DEFAULT ''");
addColumn('clients', 'sb_id', 'TEXT');
addColumn('clients', 'extra_emails', "TEXT NOT NULL DEFAULT '[]'");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS clients_sb_id ON clients(sb_id) WHERE sb_id IS NOT NULL");
addColumn('projects', 'drive_folder_id', 'TEXT');
// En espera (stand-by): desde qué día. Al retomarlo, lo pendiente del cronograma se corre lo que duró la espera.
addColumn('projects', 'paused_at', 'TEXT');

// Varias personas por cliente (p. ej. los ejecutivos de una agencia), cada una con todos sus proyectos o solo algunos.
addColumn('accounts', 'all_projects', 'INTEGER NOT NULL DEFAULT 1');
addColumn('accounts', 'billing', 'INTEGER NOT NULL DEFAULT 1');
addColumn('accounts', 'is_primary', 'INTEGER NOT NULL DEFAULT 0');
addColumn('accounts', 'own_tasks', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`
  CREATE TABLE IF NOT EXISTS account_projects (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (account_id, project_id)
  );
`);

/** Destinatario de una notificación: el administrador (sin cuenta) o una cuenta del equipo o cliente. */
export type Recipient = { kind: 'owner' } | { kind: 'account'; id: number };

const recipientWhere = (r: Recipient) =>
  r.kind === 'owner' ? { sql: "recipient_kind = 'owner'", params: [] as number[] } : { sql: "recipient_kind = 'account' AND recipient_id = ?", params: [r.id] };

export interface Notification {
  id: number;
  recipient_kind: 'owner' | 'account';
  recipient_id: number | null;
  project_id: number | null;
  task_id: number | null;
  type: string;
  title: string;
  body: string;
  link: string;
  read_at: string | null;
  created_at: string;
}

export function createNotification(
  r: Recipient,
  n: { projectId: number | null; taskId?: number | null; type: string; title: string; body: string; link: string; collapse?: boolean },
): void {
  // Varios cambios seguidos de la misma tarea sin leer se funden en un solo aviso, que se actualiza.
  if (n.collapse && n.taskId) {
    const w = recipientWhere(r);
    const prev = one<{ id: number }>(
      `SELECT id FROM notifications WHERE ${w.sql} AND read_at IS NULL AND type = ? AND task_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1`,
      ...w.params,
      n.type,
      n.taskId,
      new Date(Date.now() - 30 * 60_000).toISOString(),
    );
    if (prev) {
      db.prepare('UPDATE notifications SET title = ?, body = ?, link = ?, created_at = ? WHERE id = ?').run(n.title, n.body, n.link, now(), prev.id);
      return;
    }
  }
  db.prepare(
    `INSERT INTO notifications (recipient_kind, recipient_id, project_id, task_id, type, title, body, link, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.kind, r.kind === 'account' ? r.id : null, n.projectId, n.taskId ?? null, n.type, n.title, n.body, n.link, now());
}

export function listNotifications(r: Recipient, limit = 40) {
  const w = recipientWhere(r);
  return all<Notification>(`SELECT * FROM notifications WHERE ${w.sql} ORDER BY id DESC LIMIT ?`, ...w.params, limit);
}

export function unreadCount(r: Recipient): number {
  const w = recipientWhere(r);
  return one<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE ${w.sql} AND read_at IS NULL`, ...w.params)!.n;
}

/** Marca como leídas: todas, o solo las indicadas (siempre del mismo destinatario). */
export function markRead(r: Recipient, ids?: number[]): void {
  const w = recipientWhere(r);
  if (ids?.length) {
    db.prepare(
      `UPDATE notifications SET read_at = ? WHERE ${w.sql} AND read_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
    ).run(now(), ...w.params, ...ids);
  } else {
    db.prepare(`UPDATE notifications SET read_at = ? WHERE ${w.sql} AND read_at IS NULL`).run(now(), ...w.params);
  }
}

/** Las notificaciones viejas y leídas no hacen falta: se limpian a los 90 días. */
export function pruneNotifications(): void {
  db.prepare('DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < ?').run(
    new Date(Date.now() - 90 * 86_400_000).toISOString(),
  );
}

export interface Attachment {
  id: number;
  project_id: number;
  task_id: number | null;
  drive_file_id: string;
  name: string;
  mime: string;
  size: number;
  visibility: 'shared' | 'internal';
  author_kind: 'owner' | 'team' | 'client';
  author_id: number | null;
  author_name: string;
  created_at: string;
}

export const getAttachment = (id: number) => one<Attachment>('SELECT * FROM attachments WHERE id = ?', id);

export function listAttachments(projectId: number, opts: { internal: boolean; taskId?: number }) {
  const where = ['project_id = ?'];
  const params: (string | number)[] = [projectId];
  if (!opts.internal) where.push("visibility = 'shared'");
  if (opts.taskId !== undefined) {
    where.push('task_id = ?');
    params.push(opts.taskId);
  }
  return all<Attachment>(`SELECT * FROM attachments WHERE ${where.join(' AND ')} ORDER BY id DESC`, ...params);
}

export function attachmentCounts(projectId: number, internal: boolean): Map<number, number> {
  const rows = all<{ task_id: number; n: number }>(
    `SELECT task_id, COUNT(*) AS n FROM attachments WHERE project_id = ? AND task_id IS NOT NULL ${internal ? '' : "AND visibility = 'shared'"} GROUP BY task_id`,
    projectId,
  );
  return new Map(rows.map((r) => [r.task_id, r.n]));
}

export function createAttachment(a: Omit<Attachment, 'id' | 'created_at'>): Attachment {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO attachments (project_id, task_id, drive_file_id, name, mime, size, visibility, author_kind, author_id, author_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(a.project_id, a.task_id, a.drive_file_id, a.name, a.mime, a.size, a.visibility, a.author_kind, a.author_id, a.author_name, now());
  return getAttachment(Number(lastInsertRowid))!;
}

export function deleteAttachment(id: number): void {
  db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
}

export function setClientFolder(id: number, folderId: string | null): void {
  db.prepare('UPDATE clients SET drive_folder_id = ? WHERE id = ?').run(folderId, id);
}

export function setProjectFolder(id: number, folderId: string | null): void {
  db.prepare('UPDATE projects SET drive_folder_id = ? WHERE id = ?').run(folderId, id);
}

export function clientFolder(id: number): string | null {
  return one<{ f: string | null }>('SELECT drive_folder_id AS f FROM clients WHERE id = ?', id)?.f ?? null;
}

export function projectFolder(id: number): string | null {
  return one<{ f: string | null }>('SELECT drive_folder_id AS f FROM projects WHERE id = ?', id)?.f ?? null;
}

// Archivos: enlace de Drive, si ya se compartió por enlace y si viene de tu Drive (no se sube ni se borra).
addColumn('attachments', 'drive_url', 'TEXT');
addColumn('attachments', 'link_shared', 'INTEGER NOT NULL DEFAULT 0');
addColumn('attachments', 'linked', 'INTEGER NOT NULL DEFAULT 0');
if (!(db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).some((c) => c.name === 'kind')) {
  addColumn('tasks', 'kind', "TEXT NOT NULL DEFAULT 'tarea'");
  // Proyectos creados antes: las reuniones de avance del plan se reconocen por el título.
  db.exec("UPDATE tasks SET kind = 'reunion' WHERE source = 'propuesta' AND title LIKE 'Reuni_n%'");
}

export interface AttachmentExtra {
  drive_url: string | null;
  link_shared: number;
  linked: number;
  /** Página HTML guardada en el servidor (no en Drive): se abre en /paginas/{token}/. */
  page_token: string | null;
  /** 1 = la página se abre sin iniciar sesión. */
  public_page: number;
  /** Enlace público (/a/{token}) de un archivo de Drive: se abre sin iniciar sesión. */
  share_token: string | null;
}

// Páginas HTML (con animaciones, etc.) que el servidor publica para que el cliente las vea en el portal.
addColumn('attachments', 'page_token', 'TEXT');
// 1 = la página se abre sin iniciar sesión (p. ej. un informe anexo al correo de cierre); el token la protege.
addColumn('attachments', 'public_page', 'INTEGER NOT NULL DEFAULT 0');
// Enlace público de un archivo (no página): /a/{token}, sin iniciar sesión; el token es la llave.
addColumn('attachments', 'share_token', 'TEXT');

export const getAttachmentByShareToken = (token: string) =>
  one<Attachment & AttachmentExtra>('SELECT * FROM attachments WHERE share_token = ?', token);

/** Activa o quita el enlace público de un archivo (página: public_page; archivo de Drive: share_token). */
export function setAttachmentLink(id: number, on: boolean, token: string | null): void {
  db.prepare('UPDATE attachments SET public_page = ?, share_token = ? WHERE id = ?').run(on ? 1 : 0, on ? token : null, id);
}

export const getAttachmentByPageToken = (token: string) =>
  one<Attachment & AttachmentExtra>('SELECT * FROM attachments WHERE page_token = ?', token);

export function setAttachmentPage(id: number, token: string): void {
  db.prepare('UPDATE attachments SET page_token = ?, link_shared = 1 WHERE id = ?').run(token, id);
}


export function updateAttachment(id: number, fields: Partial<{ visibility: 'shared' | 'internal'; link_shared: number; drive_url: string | null }>): void {
  for (const [col, value] of Object.entries(fields)) {
    if (value !== undefined) db.prepare(`UPDATE attachments SET ${col} = ? WHERE id = ?`).run(value, id);
  }
  // Si vuelve a ser interno, deja de abrirse sin sesión.
  if (fields.visibility === 'internal') db.prepare('UPDATE attachments SET public_page = 0, share_token = NULL WHERE id = ?').run(id);
}

export function setAttachmentPublic(id: number, value: boolean): void {
  db.prepare('UPDATE attachments SET public_page = ? WHERE id = ?').run(value ? 1 : 0, id);
}

export function setAttachmentSource(id: number, fields: { drive_url: string | null; linked: boolean }): void {
  db.prepare('UPDATE attachments SET drive_url = ?, linked = ? WHERE id = ?').run(fields.drive_url, fields.linked ? 1 : 0, id);
}

/** Archivos compartidos que aún no tienen el acceso por enlace (subidos antes de este cambio, o si falló). */
export const pendingLinkShares = () =>
  all<Attachment & AttachmentExtra>("SELECT * FROM attachments WHERE visibility = 'shared' AND link_shared = 0 AND page_token IS NULL ORDER BY id LIMIT 50");

// Preferencias de avisos de cada persona (cliente o equipo): {tipo: {app, email}}. Solo pueden apagar.
addColumn('accounts', 'notify_prefs', "TEXT NOT NULL DEFAULT '{}'");

export type PersonalPrefs = Record<string, { app?: boolean; email?: boolean }>;

export function getPersonalPrefs(accountId: number): PersonalPrefs {
  const row = one<{ p: string }>('SELECT notify_prefs AS p FROM accounts WHERE id = ?', accountId);
  try {
    return row ? (JSON.parse(row.p) as PersonalPrefs) : {};
  } catch {
    return {};
  }
}

export function setPersonalPrefs(accountId: number, prefs: PersonalPrefs): void {
  db.prepare('UPDATE accounts SET notify_prefs = ? WHERE id = ?').run(JSON.stringify(prefs), accountId);
}

// Tour guiado: si la persona lo terminó, no se vuelve a mostrar (en ningún dispositivo).
addColumn('accounts', 'tour_done', 'INTEGER NOT NULL DEFAULT 0');

export function tourDone(accountId: number | null): boolean {
  if (accountId === null) return !!getSetting<boolean>('owner_tour_done');
  return !!one<{ d: number }>('SELECT tour_done AS d FROM accounts WHERE id = ?', accountId)?.d;
}

// Tour nuevo para las personas del cliente asignadas a sus tareas: lo ven una vez más (aunque ya hubieran terminado el anterior).
if (!getSetting<boolean>('tour_assigned_v1')) {
  db.prepare("UPDATE accounts SET tour_done = 0 WHERE role = 'client' AND own_tasks = 1").run();
  setSetting('tour_assigned_v1', true);
}

export function setTourDone(accountId: number | null, done: boolean): void {
  if (accountId === null) setSetting('owner_tour_done', done);
  else db.prepare('UPDATE accounts SET tour_done = ? WHERE id = ?').run(done ? 1 : 0, accountId);
}
