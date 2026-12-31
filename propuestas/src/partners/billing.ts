import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { db as sqlite } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
import { invoiceForClient } from '../mail.ts';
import type { Viewer } from './auth.ts';
import { clientSees, EMAIL_RE, optDate, requireOwner, seesMoney, str } from './common.ts';
import * as db from './db.ts';
import { onScheduled, readSendAt, scheduleMail } from './scheduled.ts';
import { deleteIncome, FinanceError, paymentMethodFor, projectTrm, todayBogota, trmFor, trmForProject, upsertIncome } from './finance.ts';

/**
 * Facturación (lo que antes vivía en SmartBilling):
 * - Cuentas de cobro con sus ítems (COP, o USD con TRM; el total en COP siempre queda guardado).
 * - Abonos (receipts): lo que entra. Van ligados al cliente, como en SmartBilling; opcionalmente a un proyecto,
 *   a una cuenta de cobro o a una cuota del plan de pagos. Cada abono es un ingreso en el Gestor financiero.
 * - Estado de cuenta del cliente: facturado − abonado (las anuladas no cuentan).
 *
 * Todo es solo del administrador, salvo que el cliente ve sus cuentas de cobro (no anuladas), sus abonos y su saldo.
 */

export type Currency = 'USD' | 'COP';

export interface InvoiceRow {
  id: number;
  client_id: number;
  project_id: number | null;
  number: string;
  kind: 'cuenta_cobro';
  date: string;
  due_date: string | null;
  currency: Currency;
  exchange_rate: number | null;
  total: number;
  total_cop: number;
  notes: string;
  status: 'emitida' | 'anulada';
  sent_at: string | null;
  sb_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ItemRow {
  id: number;
  invoice_id: number;
  description: string;
  quantity: number;
  unit: string;
  unit_price: number;
  position: number;
}

export interface ReceiptRow {
  id: number;
  client_id: number;
  project_id: number | null;
  invoice_id: number | null;
  payment_id: number | null;
  amount_cop: number;
  currency: Currency;
  amount: number;
  trm: number | null;
  date: string;
  method: string;
  notes: string;
  proof_url: string | null;
  finance_ref: string;
  finance_category: string | null;
  finance_description: string | null;
  sync_status: 'ok' | 'error' | null;
  sync_error: string | null;
  synced_at: string | null;
  sb_id: string | null;
  /** 1 = no se envía al Gestor financiero (p. ej. un abono que no es ingreso tuyo). */
  skip_finance: number;
  /** Registrado en modo «Poner al día»: marca la cuenta como pagada sin llevar el ingreso al Gestor. */
  catch_up: number;
  /** Referencia de la entrada unida del Gestor (varios abonos = un solo ingreso). */
  finance_group: string | null;
  /** Pagos vía ARQ: los dólares que entraron a la cuenta de ARQ (null: no es de ARQ). */
  arq_usd: number | null;
  /** Fecha en que pasaste ese dinero a pesos (null: sigue en ARQ y su ingreso aún no va al Gestor). */
  converted_at: string | null;
  /** TRM con la que se estima en pesos lo que sigue en ARQ. */
  arq_trm: number | null;
  created_at: string;
  updated_at: string;
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    number TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'cuenta_cobro',
    date TEXT NOT NULL,
    due_date TEXT,
    currency TEXT NOT NULL DEFAULT 'COP',
    exchange_rate REAL,
    total REAL NOT NULL DEFAULT 0,
    total_cop REAL NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'emitida' CHECK (status IN ('emitida', 'anulada')),
    sent_at TEXT,
    sb_id TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS invoices_client ON invoices(client_id, date);
  CREATE TABLE IF NOT EXISTS invoice_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit TEXT NOT NULL DEFAULT '',
    unit_price REAL NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS invoice_items_invoice ON invoice_items(invoice_id, position);
  CREATE TABLE IF NOT EXISTS receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
    payment_id INTEGER UNIQUE REFERENCES payments(id) ON DELETE SET NULL,
    amount_cop REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'COP',
    amount REAL NOT NULL,
    trm REAL,
    date TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    proof_url TEXT,
    finance_ref TEXT NOT NULL UNIQUE,
    finance_category TEXT,
    finance_description TEXT,
    sync_status TEXT,
    sync_error TEXT,
    synced_at TEXT,
    sb_id TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS receipts_client ON receipts(client_id, date);
`);
if (!(sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).some((c) => c.name === 'skip_finance')) {
  sqlite.exec('ALTER TABLE receipts ADD COLUMN skip_finance INTEGER NOT NULL DEFAULT 0');
}
if (!(sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).some((c) => c.name === 'catch_up')) {
  sqlite.exec('ALTER TABLE receipts ADD COLUMN catch_up INTEGER NOT NULL DEFAULT 0');
}
if (!(sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).some((c) => c.name === 'arq_usd')) {
  sqlite.exec('ALTER TABLE receipts ADD COLUMN arq_usd REAL');
  sqlite.exec('ALTER TABLE receipts ADD COLUMN converted_at TEXT');
}

/**
 * Pagos vía ARQ: el cliente paga en USD, ARQ descuenta su comisión y el neto queda en dólares en tu cuenta de ARQ.
 * Mientras no lo pases a pesos, el abono no va al Gestor (sus pesos son un estimado con la TRM del día del pago). Al
 * pasarlo, registras los pesos que de verdad llegaron y ahí entra el ingreso, con la fecha del paso a pesos.
 */

/**
 * Modo «Poner al día»: mientras está encendido, los abonos que registras (y las cuotas que marcas pagadas) solo
 * dejan las cuentas de cobro al día; no llevan el ingreso al Gestor financiero, porque ese dinero ya se contó allá.
 */
export const catchUpMode = (): { enabled: boolean; since: string | null } => ({
  enabled: false,
  since: null,
  ...(db.getSetting<{ enabled: boolean; since: string | null }>('billing_catch_up') ?? {}),
});
/** Deja el abono fuera del Gestor y marcado como de puesta al día (si el modo está encendido). */
export function applyCatchUp(id: number): boolean {
  if (!catchUpMode().enabled) return false;
  sqlite.prepare('UPDATE receipts SET skip_finance = 1, catch_up = 1 WHERE id = ?').run(id);
  return true;
}

if (!(sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).some((c) => c.name === 'finance_group')) {
  sqlite.exec('ALTER TABLE receipts ADD COLUMN finance_group TEXT');
}
// Entradas unidas: varios abonos del mismo cliente que en el Gestor son un solo ingreso (p. ej. dos cuotas pagadas en una transferencia).
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS finance_groups (
    ref TEXT PRIMARY KEY,
    client_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);
// Un abono que cubre varias cuentas de cobro (p. ej. una transferencia por tres cuentas): cuánto le toca a cada una.
// Si el abono va a una sola, se usa receipts.invoice_id como siempre y aquí no hay filas.
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS receipt_invoices (
    receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    amount_cop REAL NOT NULL,
    PRIMARY KEY (receipt_id, invoice_id)
  );
  CREATE INDEX IF NOT EXISTS receipt_invoices_invoice ON receipt_invoices(invoice_id);
`);
interface GroupRow {
  ref: string;
  client_id: number;
  date: string;
  description: string;
  created_at: string;
}
const getGroup = (ref: string) => sqlite.prepare('SELECT * FROM finance_groups WHERE ref = ?').get(ref) as GroupRow | undefined;
const groupMembers = (ref: string) => sqlite.prepare('SELECT * FROM receipts WHERE finance_group = ? ORDER BY date, id').all(ref) as unknown as ReceiptRow[];

const now = () => new Date().toISOString();
const round2 = (n: number) => Math.round(n * 100) / 100;

export const getInvoice = (id: number) => sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvoiceRow | undefined;
export const getReceipt = (id: number) => sqlite.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as ReceiptRow | undefined;
export const receiptForPayment = (paymentId: number) =>
  sqlite.prepare('SELECT * FROM receipts WHERE payment_id = ?').get(paymentId) as ReceiptRow | undefined;
const itemsOf = (invoiceId: number) =>
  sqlite.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY position, id').all(invoiceId) as unknown as ItemRow[];

// ───────── HTML de los ítems ─────────

const ALLOWED = new Set([
  'b', 'strong', 'i', 'em', 'u', 'br', 'p', 'div', 'ul', 'ol', 'li', 'span', 'h3', 'h4', 'img',
  // Tablas (SmartBilling las usa en los ítems; también llegan al pegar desde Excel o Sheets).
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);
/** Solo imágenes incrustadas (data:) de tipos de imagen: nada que cargue de internet ni ejecute código. */
const IMG_SRC = /\bsrc\s*=\s*["'](data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+)["']/i;

/**
 * Las descripciones de los ítems vienen con formato (negrita, listas) del editor de SmartBilling.
 * Se guardan con una lista blanca de etiquetas y sin atributos: el HTML nunca puede ejecutar nada.
 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/<(script|style|iframe|object|embed|svg|math|template)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-z0-9]+)\b[^>]*>/gi, (tag, name: string) => {
      const n = name.toLowerCase();
      if (!ALLOWED.has(n)) return '';
      if (n === 'img') {
        const src = tag.match(IMG_SRC)?.[1];
        return src && !tag.startsWith('</') ? `<img src="${src.replace(/\s+/g, '')}" alt="">` : '';
      }
      return tag.startsWith('</') ? `</${n}>` : n === 'br' ? '<br>' : `<${n}>`;
    })
    .replace(/<(?![a-z/])/gi, '&lt;')
    .trim();
}

/** Texto plano (para correos, búsquedas y la bitácora). */
export const htmlText = (html: string) =>
  html
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// ───────── Cuentas de cobro ─────────

/** Siguiente consecutivo: el mayor número usado + 1 (mismo criterio que SmartBilling, que solo mira los dígitos). */
export function nextNumber(): string {
  const rows = sqlite.prepare('SELECT number FROM invoices').all() as { number: string }[];
  let max = 0;
  for (const r of rows) {
    const n = Number(r.number.replace(/\D+/g, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

interface ItemInput {
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
}

interface InvoiceInput {
  clientId: number;
  projectId: number | null;
  number: string;
  date: string;
  dueDate: string | null;
  currency: Currency;
  exchangeRate: number | null;
  notes: string;
  items: ItemInput[];
}

function readItems(raw: unknown): ItemInput[] {
  const items = (Array.isArray(raw) ? raw : [])
    .slice(0, 100)
    .map((it: Record<string, unknown>) => ({
      description: sanitizeHtml(typeof it?.description === 'string' ? it.description : ''),
      quantity: round2(Number(it?.quantity)),
      unit: str(it?.unit, 40),
      unitPrice: round2(Number(it?.unitPrice)),
    }))
    .filter((it) => htmlText(it.description) || it.description.includes('<img') || it.unitPrice);
  if (!items.length) throw new HttpError(400, 'La cuenta de cobro necesita al menos un ítem.');
  if (items.some((it) => !htmlText(it.description) && !it.description.includes('<img'))) throw new HttpError(400, 'Cada ítem necesita una descripción.');
  if (items.some((it) => it.description.length > 3_000_000)) throw new HttpError(400, 'Un ítem tiene imágenes muy pesadas (máx. ~2 MB por ítem).');
  if (items.some((it) => !Number.isFinite(it.quantity) || it.quantity <= 0)) throw new HttpError(400, 'La cantidad de cada ítem debe ser mayor a cero.');
  if (items.some((it) => !Number.isFinite(it.unitPrice) || it.unitPrice < 0)) throw new HttpError(400, 'El valor unitario no es válido.');
  return items;
}

function readInvoice(body: Record<string, unknown>, current?: InvoiceRow): InvoiceInput {
  const clientId = Number(body.clientId ?? current?.client_id);
  if (!db.getClient(clientId)) throw new HttpError(400, 'Elige el cliente.');
  const projectId = body.projectId === undefined ? (current?.project_id ?? null) : Number(body.projectId) || null;
  if (projectId && db.getProject(projectId)?.client_id !== clientId) throw new HttpError(400, 'El proyecto no es de ese cliente.');
  const number = str(body.number ?? current?.number, 40) || nextNumber();
  const date = optDate(body.date ?? current?.date) ?? todayBogota();
  const dueDate = body.dueDate === undefined ? (current?.due_date ?? null) : (optDate(body.dueDate) ?? null);
  if (dueDate && dueDate < date) throw new HttpError(400, 'El vencimiento no puede ser antes de la fecha.');
  const currency: Currency = String(body.currency ?? current?.currency).toUpperCase() === 'USD' ? 'USD' : 'COP';
  const exchangeRate = currency === 'USD' ? Number(body.exchangeRate ?? current?.exchange_rate) : null;
  if (currency === 'USD' && !(exchangeRate! > 0)) throw new HttpError(400, 'Las cuentas de cobro en USD necesitan la TRM.');
  return {
    clientId,
    projectId,
    number,
    date,
    dueDate,
    currency,
    exchangeRate: exchangeRate ? round2(exchangeRate) : null,
    notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 5000) : (current?.notes ?? ''),
    items: body.items === undefined && current ? itemsOf(current.id).map((i) => ({ description: i.description, quantity: i.quantity, unit: i.unit, unitPrice: i.unit_price })) : readItems(body.items),
  };
}

/** Total en la moneda de la cuenta y en COP (SmartBilling redondea el equivalente a pesos enteros). */
export function totalsOf(items: ItemInput[], currency: Currency, exchangeRate: number | null) {
  const total = round2(items.reduce((n, it) => n + it.quantity * it.unitPrice, 0));
  return { total, totalCop: currency === 'USD' ? Math.round(total * (exchangeRate ?? 0)) : total };
}

function numberTaken(number: string, exceptId?: number) {
  const row = sqlite.prepare('SELECT id FROM invoices WHERE number = ?').get(number) as { id: number } | undefined;
  return !!row && row.id !== exceptId;
}

/** Reemplaza solo los ítems (mismo total), p. ej. para volver a importar el formato de SmartBilling. */
export function replaceItems(invoiceId: number, items: ItemInput[]): void {
  sqlite.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(invoiceId);
  const ins = sqlite.prepare('INSERT INTO invoice_items (invoice_id, description, quantity, unit, unit_price, position) VALUES (?, ?, ?, ?, ?, ?)');
  items.forEach((it, i) => ins.run(invoiceId, it.description, it.quantity, it.unit, it.unitPrice, i));
}

export function saveInvoice(input: InvoiceInput, opts: { id?: number; sbId?: string | null; totalCop?: number } = {}): InvoiceRow {
  if (numberTaken(input.number, opts.id)) throw new HttpError(409, `Ya existe una cuenta de cobro con el número ${input.number}.`);
  const t = totalsOf(input.items, input.currency, input.exchangeRate);
  // Al importar se respeta el total en COP que guardó SmartBilling, para que los reportes cuadren al peso.
  const totalCop = opts.totalCop ?? t.totalCop;
  const ts = now();
  let id = opts.id;
  sqlite.exec('SAVEPOINT save_invoice');
  try {
    if (id) {
      sqlite
        .prepare(
          `UPDATE invoices SET client_id = ?, project_id = ?, number = ?, date = ?, due_date = ?, currency = ?, exchange_rate = ?,
             total = ?, total_cop = ?, notes = ?, updated_at = ? WHERE id = ?`,
        )
        .run(input.clientId, input.projectId, input.number, input.date, input.dueDate, input.currency, input.exchangeRate, t.total, totalCop, input.notes, ts, id);
      sqlite.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
    } else {
      const r = sqlite
        .prepare(
          `INSERT INTO invoices (client_id, project_id, number, date, due_date, currency, exchange_rate, total, total_cop, notes, sb_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.clientId, input.projectId, input.number, input.date, input.dueDate, input.currency, input.exchangeRate, t.total, totalCop, input.notes, opts.sbId ?? null, ts, ts);
      id = Number(r.lastInsertRowid);
    }
    const ins = sqlite.prepare('INSERT INTO invoice_items (invoice_id, description, quantity, unit, unit_price, position) VALUES (?, ?, ?, ?, ?, ?)');
    input.items.forEach((it, i) => ins.run(id!, it.description, it.quantity, it.unit, it.unitPrice, i));
    sqlite.exec('RELEASE save_invoice');
  } catch (err) {
    sqlite.exec('ROLLBACK TO save_invoice');
    sqlite.exec('RELEASE save_invoice');
    throw err;
  }
  return getInvoice(id!)!;
}

/** Lo abonado a una cuenta de cobro: los abonos aplicados solo a ella y la parte que le tocó de los repartidos. */
const appliedTo = (invoiceId: number) =>
  (
    sqlite
      .prepare(
        `SELECT (SELECT COALESCE(SUM(amount_cop), 0) FROM receipts WHERE invoice_id = ?)
              + (SELECT COALESCE(SUM(amount_cop), 0) FROM receipt_invoices WHERE invoice_id = ?) AS n`,
      )
      .get(invoiceId, invoiceId) as { n: number }
  ).n;

/** Los abonos de una cuenta de cobro, con lo que le tocó a ella de cada uno. */
function receiptsOfInvoice(invoiceId: number): { row: ReceiptRow; applied: number }[] {
  const direct = sqlite.prepare('SELECT * FROM receipts WHERE invoice_id = ?').all(invoiceId) as unknown as ReceiptRow[];
  const shared = sqlite
    .prepare('SELECT r.*, ri.amount_cop AS applied_cop FROM receipt_invoices ri JOIN receipts r ON r.id = ri.receipt_id WHERE ri.invoice_id = ?')
    .all(invoiceId) as unknown as (ReceiptRow & { applied_cop: number })[];
  return [...direct.map((row) => ({ row, applied: row.amount_cop })), ...shared.map(({ applied_cop, ...row }) => ({ row, applied: applied_cop }))].sort(
    (a, b) => a.row.date.localeCompare(b.row.date) || a.row.id - b.row.id,
  );
}

export interface Application {
  invoiceId: number;
  number: string;
  amountCop: number;
}

/** A qué cuentas de cobro quedó aplicado un abono y cuánto a cada una (en el orden en que se aplicó). */
function applicationsOf(r: ReceiptRow): Application[] {
  if (r.invoice_id) return [{ invoiceId: r.invoice_id, number: getInvoice(r.invoice_id)?.number ?? '', amountCop: r.amount_cop }];
  return (
    sqlite
      .prepare(
        'SELECT ri.invoice_id, ri.amount_cop, i.number FROM receipt_invoices ri JOIN invoices i ON i.id = ri.invoice_id WHERE ri.receipt_id = ? ORDER BY ri.rowid',
      )
      .all(r.id) as { invoice_id: number; amount_cop: number; number: string }[]
  ).map((a) => ({ invoiceId: a.invoice_id, number: a.number, amountCop: a.amount_cop }));
}

/**
 * Reparte un abono entre varias cuentas de cobro en el orden en que se eligieron, cubriendo el saldo de cada una.
 * La última recibe lo que alcance (y le queda el saldo pendiente); si sobra, queda a favor en la cuenta del cliente.
 */
function allocate(receiptId: number, amountCop: number, invoiceIds: number[]): void {
  sqlite.prepare('DELETE FROM receipt_invoices WHERE receipt_id = ?').run(receiptId);
  const invoices = invoiceIds
    .map((id) => getInvoice(id))
    .filter((i): i is InvoiceRow => !!i);
  const ins = sqlite.prepare('INSERT INTO receipt_invoices (receipt_id, invoice_id, amount_cop) VALUES (?, ?, ?)');
  let left = amountCop;
  for (const inv of invoices) {
    const take = round2(Math.min(left, Math.max(0, inv.total_cop - appliedTo(inv.id))));
    if (take <= 0) continue;
    ins.run(receiptId, inv.id, take);
    left = round2(left - take);
  }
}

// ───────── Saldo a favor ─────────

/** Lo que falta por pagar de cada cuenta de cobro abierta del cliente (sin anuladas). */
function openInvoices(clientId: number) {
  return (sqlite.prepare("SELECT * FROM invoices WHERE client_id = ? AND status != 'anulada' ORDER BY date, id").all(clientId) as unknown as InvoiceRow[])
    .map((inv) => ({ inv, pending: round2(inv.total_cop - appliedTo(inv.id)) }))
    .filter((x) => x.pending > 0.5);
}

/**
 * Saldo a favor del cliente que no quedó en ninguna cuenta de cobro: lo que deben sus cuentas abiertas menos el saldo
 * real (facturado − abonado). Sale de abonos que sobraron en una cuenta (p. ej. uno de $1.310.000 a una de $825.000) o
 * que no se aplicaron a ninguna.
 */
export function clientCredit(clientId: number): number {
  const owed = openInvoices(clientId).reduce((n, x) => n + x.pending, 0);
  return round2(Math.max(0, Math.min(owed, owed - statement(clientId).totals.balance)));
}

/**
 * Aplica el saldo a favor a las cuentas abiertas (en el orden dado; si no, de la más antigua a la más nueva). Mueve lo
 * que sobra de abonos ya registrados: primero lo que se pasó en una cuenta ya pagada, luego lo que no quedó en
 * ninguna. Nunca usa abonos de «Poner al día» ni mueve más que el saldo a favor.
 */
export function applyCredit(clientId: number, order: number[] = []): { number: string; amountCop: number }[] {
  let credit = clientCredit(clientId);
  if (credit <= 0.5) return [];
  const open = openInvoices(clientId);
  const targets = [...order.map((id) => open.find((x) => x.inv.id === id)).filter((x): x is (typeof open)[number] => !!x), ...open.filter((x) => !order.includes(x.inv.id))];

  // Dónde hay dinero que sobra: la parte de un abono que excede lo que debía su cuenta, o que no está en ninguna.
  type Source = { receiptId: number; fromInvoice: number | null; available: number };
  const sources: Source[] = [];
  const receipts = sqlite.prepare('SELECT * FROM receipts WHERE client_id = ? AND catch_up = 0 ORDER BY date DESC, id DESC').all(clientId) as unknown as ReceiptRow[];
  const invoices = sqlite.prepare("SELECT * FROM invoices WHERE client_id = ? AND status != 'anulada'").all(clientId) as unknown as InvoiceRow[];
  for (const inv of invoices) {
    let excess = round2(appliedTo(inv.id) - inv.total_cop);
    if (excess <= 0.5) continue;
    for (const { row, applied } of receiptsOfInvoice(inv.id).reverse()) {
      if (row.catch_up || excess <= 0.5) continue;
      const take = round2(Math.min(excess, applied));
      sources.push({ receiptId: row.id, fromInvoice: inv.id, available: take });
      excess = round2(excess - take);
    }
  }
  for (const r of receipts) {
    const used = applicationsOf(r).reduce((n, a) => n + a.amountCop, 0);
    const free = round2(r.amount_cop - used);
    if (free > 0.5) sources.push({ receiptId: r.id, fromInvoice: null, available: free });
  }

  const moved: { number: string; amountCop: number }[] = [];
  const addTo = (receiptId: number, invoiceId: number, amount: number) => {
    const row = sqlite.prepare('SELECT amount_cop FROM receipt_invoices WHERE receipt_id = ? AND invoice_id = ?').get(receiptId, invoiceId) as { amount_cop: number } | undefined;
    if (row) sqlite.prepare('UPDATE receipt_invoices SET amount_cop = ? WHERE receipt_id = ? AND invoice_id = ?').run(round2(row.amount_cop + amount), receiptId, invoiceId);
    else sqlite.prepare('INSERT INTO receipt_invoices (receipt_id, invoice_id, amount_cop) VALUES (?, ?, ?)').run(receiptId, invoiceId, round2(amount));
  };
  // Un abono aplicado directo a una cuenta pasa a repartirse (para poder mover una parte a otra).
  const toShared = (receiptId: number) => {
    const r = getReceipt(receiptId)!;
    if (!r.invoice_id) return;
    sqlite.prepare('UPDATE receipts SET invoice_id = NULL WHERE id = ?').run(r.id);
    addTo(r.id, r.invoice_id, r.amount_cop);
  };
  db.transaction(() => {
    for (const t of targets) {
      let need = Math.min(t.pending, credit);
      for (const src of sources) {
        if (need <= 0.5) break;
        const m = round2(Math.min(need, src.available));
        if (m <= 0.5) continue;
        if (src.fromInvoice) {
          toShared(src.receiptId);
          const row = sqlite.prepare('SELECT amount_cop FROM receipt_invoices WHERE receipt_id = ? AND invoice_id = ?').get(src.receiptId, src.fromInvoice) as { amount_cop: number };
          const rest = round2(row.amount_cop - m);
          if (rest <= 0.5) sqlite.prepare('DELETE FROM receipt_invoices WHERE receipt_id = ? AND invoice_id = ?').run(src.receiptId, src.fromInvoice);
          else sqlite.prepare('UPDATE receipt_invoices SET amount_cop = ? WHERE receipt_id = ? AND invoice_id = ?').run(rest, src.receiptId, src.fromInvoice);
        }
        addTo(src.receiptId, t.inv.id, m);
        src.available = round2(src.available - m);
        need = round2(need - m);
        credit = round2(credit - m);
        const last = moved.find((x) => x.number === t.inv.number);
        if (last) last.amountCop = round2(last.amountCop + m);
        else moved.push({ number: t.inv.number, amountCop: m });
      }
      if (credit <= 0.5) break;
    }
  });
  if (moved.length) reconcileInvoicePayments({ clientId });
  return moved;
}

/**
 * Cuotas de un proyecto asociadas a una cuenta de cobro que se pagó con abonos a la cuenta (no a la cuota): se marcan
 * pagadas con la fecha del último abono, sin crear otro abono, porque el ingreso ya está en los de la cuenta.
 * Si la cuenta deja de estar pagada (se borró o anuló un abono, o se anuló la cuenta), vuelven a pendientes.
 * Una cuota pagada «por su cuenta de cobro» es la que está pagada, tiene cuenta y no tiene abono propio.
 */
export function reconcileInvoicePayments(where: { projectId?: number; clientId?: number } = {}): void {
  const filter = where.projectId ? 'AND p.project_id = ?' : where.clientId ? 'AND pr.client_id = ?' : '';
  const args = where.projectId ? [where.projectId] : where.clientId ? [where.clientId] : [];
  const rows = sqlite
    .prepare(
      `SELECT p.id, p.paid, p.invoice_id, p.amount, p.currency FROM payments p JOIN projects pr ON pr.id = p.project_id
        WHERE p.invoice_id IS NOT NULL ${filter}`,
    )
    .all(...args) as { id: number; paid: number; invoice_id: number; amount: number; currency: string }[];
  const now = new Date().toISOString();
  for (const p of rows) {
    const inv = getInvoice(p.invoice_id);
    const covered = !!inv && inv.status !== 'anulada' && appliedTo(inv.id) >= inv.total_cop - 0.5 && inv.total_cop > 0;
    const own = !!receiptForPayment(p.id);
    if (!p.paid && covered) {
      const last = sqlite
        .prepare(
          `SELECT MAX(d) AS d FROM (SELECT date AS d FROM receipts WHERE invoice_id = ?
             UNION ALL SELECT r.date FROM receipt_invoices ri JOIN receipts r ON r.id = ri.receipt_id WHERE ri.invoice_id = ?)`,
        )
        .get(inv!.id, inv!.id) as { d: string | null };
      sqlite
        .prepare('UPDATE payments SET paid = 1, paid_at = ?, amount_cop = ?, trm = NULL, updated_at = ? WHERE id = ?')
        .run(last.d ?? inv!.date, p.currency === 'COP' ? p.amount : null, now, p.id);
    } else if (p.paid && !own && !covered) {
      sqlite.prepare('UPDATE payments SET paid = 0, paid_at = NULL, amount_cop = NULL, trm = NULL, updated_at = ? WHERE id = ?').run(now, p.id);
    }
  }
}

/** ¿La cuota ya está pagada por los abonos de su cuenta de cobro? Entonces no lleva abono propio. */
export function paidByInvoice(paymentId: number): boolean {
  const p = sqlite.prepare('SELECT invoice_id FROM payments WHERE id = ?').get(paymentId) as { invoice_id: number | null } | undefined;
  if (!p?.invoice_id || receiptForPayment(paymentId)) return false;
  const inv = getInvoice(p.invoice_id);
  return !!inv && inv.status !== 'anulada' && appliedTo(inv.id) >= inv.total_cop - 0.5 && inv.total_cop > 0;
}

function invoiceSummary(r: InvoiceRow) {
  const client = db.getClient(r.client_id);
  const applied = appliedTo(r.id);
  return {
    id: r.id,
    number: r.number,
    date: r.date,
    dueDate: r.due_date,
    clientId: r.client_id,
    clientName: client?.name ?? '',
    projectId: r.project_id,
    projectName: r.project_id ? (db.getProject(r.project_id)?.name ?? null) : null,
    currency: r.currency,
    exchangeRate: r.exchange_rate,
    total: r.total,
    totalCop: r.total_cop,
    status: r.status,
    applied,
    // Pagada solo si los abonos aplicados a ella la cubren. Lo importado de SmartBilling no traía esa relación.
    paid: r.status !== 'anulada' && applied >= r.total_cop - 0.5 && applied > 0,
    sentAt: r.sent_at,
    imported: !!r.sb_id,
  };
}

/** Link de pago en línea (Wompi) si está activo para esta cuenta de cobro y el pago en línea está encendido. */
export function payUrl(r: InvoiceRow): string | null {
  const row = r as InvoiceRow & { online_link_url?: string | null };
  return row.online_link_url && db.getSetting<{ enabled?: boolean }>('online_payments')?.enabled && r.status !== 'anulada' ? row.online_link_url : null;
}

// ── Historial de envíos: cada correo que salió con la cuenta de cobro (cuándo y a quién).
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS invoice_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    sent_at TEXT NOT NULL,
    to_emails TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '[]',
    scheduled INTEGER NOT NULL DEFAULT 0,
    scheduled_id INTEGER UNIQUE
  );
  CREATE INDEX IF NOT EXISTS invoice_sends_invoice ON invoice_sends(invoice_id, sent_at);
`);
// Lo anterior al historial: los programados que salieron (con sus destinatarios) y, si no hay nada, la última fecha de envío.
sqlite.exec(`
  INSERT OR IGNORE INTO invoice_sends (invoice_id, sent_at, to_emails, scheduled, scheduled_id)
    SELECT ref_id, sent_at, COALESCE(json_extract(mail, '$.to'), ''), 1, id FROM scheduled_mails
    WHERE kind = 'invoice' AND status = 'enviado' AND sent_at IS NOT NULL AND ref_id IN (SELECT id FROM invoices);
  INSERT INTO invoice_sends (invoice_id, sent_at)
    SELECT id, sent_at FROM invoices i
    WHERE sent_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM invoice_sends s WHERE s.invoice_id = i.id AND abs(julianday(s.sent_at) - julianday(i.sent_at)) < 0.01);
`);

function recordSend(invoiceId: number, to: string, opts: { files?: string[]; scheduledId?: number } = {}): void {
  const at = now();
  sqlite
    .prepare('INSERT INTO invoice_sends (invoice_id, sent_at, to_emails, files, scheduled, scheduled_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(invoiceId, at, to, JSON.stringify(opts.files ?? []), opts.scheduledId ? 1 : 0, opts.scheduledId ?? null);
  sqlite.prepare('UPDATE invoices SET sent_at = ? WHERE id = ?').run(at, invoiceId);
}

/** Envíos de la cuenta de cobro, del más reciente al más antiguo. `to` vacío: envío anterior al historial (sin destinatarios guardados). */
function invoiceSends(invoiceId: number) {
  const rows = sqlite.prepare('SELECT * FROM invoice_sends WHERE invoice_id = ? ORDER BY sent_at DESC, id DESC').all(invoiceId) as unknown as {
    sent_at: string;
    to_emails: string;
    files: string;
    scheduled: number;
  }[];
  return rows.map((r) => ({
    at: r.sent_at,
    to: r.to_emails ? r.to_emails.split(/\s*,\s*/).filter(Boolean) : [],
    files: JSON.parse(r.files) as string[],
    scheduled: !!r.scheduled,
  }));
}

// Cuenta de cobro programada: no sale si la anulaste o la borraste; al salir queda como enviada.
onScheduled<{ files?: string[] }>('invoice', {
  check: (id) => {
    const r = getInvoice(id);
    return !r ? 'La cuenta de cobro ya no existe.' : r.status === 'anulada' ? 'La cuenta de cobro está anulada.' : null;
  },
  sent: (id, meta, to, scheduledId) => {
    if (getInvoice(id)) recordSend(id, to, { files: meta?.files, scheduledId });
  },
});

export function invoiceDetail(r: InvoiceRow) {
  const client = db.getClient(r.client_id)!;
  return {
    ...invoiceSummary(r),
    notes: r.notes,
    payUrl: payUrl(r),
    items: itemsOf(r.id).map((i) => ({ id: i.id, description: i.description, quantity: i.quantity, unit: i.unit, unitPrice: i.unit_price })),
    client: {
      id: client.id,
      name: client.name,
      contactName: client.contact_name,
      docType: client.doc_type,
      docNumber: client.doc_number,
      city: client.city,
      address: client.address,
      phone: client.phone,
      email: client.email,
      /** A quién se propone enviarla: cuenta o contacto, más los correos adicionales que reciben cuentas de cobro. */
      invoiceEmails: db.invoiceEmails(client.id),
    },
    receipts: receiptsOfInvoice(r.id).map(({ row, applied }) => ({ ...receiptView(row), appliedCop: applied })),
  };
}

// ───────── Abonos ─────────

function receiptView(r: ReceiptRow) {
  const applications = applicationsOf(r);
  return {
    id: r.id,
    clientId: r.client_id,
    clientName: db.getClient(r.client_id)?.name ?? '',
    projectId: r.project_id,
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_id ? (getInvoice(r.invoice_id)?.number ?? null) : null,
    applications,
    /** Lo que no quedó en ninguna cuenta de cobro (a favor en la cuenta del cliente). */
    unappliedCop: round2(r.amount_cop - applications.reduce((n, a) => n + a.amountCop, 0)),
    paymentId: r.payment_id,
    amountCop: r.amount_cop,
    currency: r.currency,
    amount: r.amount,
    trm: r.trm,
    date: r.date,
    method: r.method,
    notes: r.notes,
    proofUrl: r.proof_url,
    sync: r.sync_status,
    syncError: r.sync_error,
    syncedAt: r.synced_at,
    sendToFinance: !r.skip_finance,
    catchUp: !!r.catch_up,
    arq: r.arq_usd !== null ? { ...arqState(r), convertedAt: r.converted_at, pending: inArq(r) } : null,
    financeDescription: r.finance_group ? (getGroup(r.finance_group)?.description ?? incomeDescription(r)) : incomeDescription(r),
    group: r.finance_group ? groupInfo(r.finance_group, r.id) : null,
    customDescription: !!r.finance_description,
    imported: !!r.sb_id,
    createdAt: r.created_at,
  };
}

/** Lo que ve el cliente de un abono: sin datos del Gestor. */
const receiptForClient = (r: ReceiptRow) => ({
  id: r.id,
  date: r.date,
  amountCop: r.amount_cop,
  currency: r.currency,
  amount: r.amount,
  invoiceId: r.invoice_id,
  applications: applicationsOf(r),
  method: r.method,
});

const money = (n: number, currency: Currency) => `${currency} ${n.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

/** Descripción del ingreso en el Gestor. Los importados conservan la que ya tenían allá. */
function incomeDescription(r: ReceiptRow): string {
  if (r.finance_description) return r.finance_description;
  const payment = r.payment_id
    ? (sqlite.prepare('SELECT label, percent FROM payments WHERE id = ?').get(r.payment_id) as { label: string; percent: number | null } | undefined)
    : undefined;
  const project = r.project_id ? db.getProject(r.project_id) : undefined;
  const applied = applicationsOf(r);
  const parts: string[] = [];
  if (payment) parts.push(`${project?.name ?? 'Proyecto'} — ${payment.label}`, ...(payment.percent ? [`${payment.percent}%`] : []));
  else parts.push(project ? `${project.name} — Abono` : 'Abono');
  if (applied.length === 1) parts.push(`cuenta de cobro ${applied[0].number}`);
  else if (applied.length > 1) parts.push(`cuentas de cobro ${applied.map((a) => a.number).join(', ')}`);
  if (r.currency === 'USD') parts.push(`${money(r.amount, 'USD')}${r.trm ? ` a TRM ${r.trm.toLocaleString('es-CO')}` : ''}`);
  // Pagos vía ARQ: lo recibido y la comisión quedan en la descripción del ingreso.
  if (r.method === 'ARQ') parts.push(r.notes ? r.notes.slice(0, 120) : 'vía ARQ');
  else if (!payment && r.notes) parts.push(r.notes.slice(0, 120));
  return parts.join(' · ');
}

function groupInfo(ref: string, selfId: number) {
  const g = getGroup(ref);
  const members = groupMembers(ref);
  return {
    ref,
    date: g?.date ?? null,
    total: round2(members.reduce((n, m) => n + m.amount_cop, 0)),
    members: members.map((m) => ({ id: m.id, date: m.date, amountCop: m.amount_cop, label: incomeDescription({ ...m, finance_description: null }), self: m.id === selfId })),
  };
}

/** Descripción automática de la entrada unida: lo de cada abono, separado por « + ». */
function groupDescription(members: ReceiptRow[]): string {
  return members
    .map((m) => incomeDescription({ ...m, finance_description: null }))
    .join(' + ')
    .slice(0, 300);
}

/** Lleva la entrada unida al Gestor (un solo ingreso por la suma). Si quedan menos de dos abonos, se deshace. */
async function syncGroup(ref: string): Promise<void> {
  const group = getGroup(ref);
  const members = groupMembers(ref);
  if (!group || members.length < 2) {
    await dissolveGroup(ref);
    return;
  }
  const first = members[0];
  try {
    await upsertIncome(ref, {
      amount: round2(members.reduce((n, m) => n + m.amount_cop, 0)),
      date: group.date,
      clientName: first.finance_category || db.getClient(first.client_id)?.name || 'Cliente',
      description: group.description || groupDescription(members),
      paymentMethod: paymentMethodFor(first.method),
    });
    sqlite.prepare("UPDATE receipts SET sync_status = 'ok', sync_error = NULL, synced_at = ? WHERE finance_group = ?").run(now(), ref);
  } catch (err) {
    if (!(err instanceof FinanceError)) throw err;
    sqlite.prepare("UPDATE receipts SET sync_status = 'error', sync_error = ? WHERE finance_group = ?").run(err.message, ref);
  }
}

/** Separa una entrada unida: quita el ingreso único del Gestor y cada abono vuelve a ser su propio ingreso. */
export async function dissolveGroup(ref: string): Promise<void> {
  try {
    await deleteIncome(ref);
  } catch (err) {
    if (!(err instanceof FinanceError)) throw err;
    throw new HttpError(502, `No se pudo quitar la entrada unida del Gestor: ${err.message}`);
  }
  const members = groupMembers(ref);
  sqlite.prepare('UPDATE receipts SET finance_group = NULL, sync_status = NULL WHERE finance_group = ?').run(ref);
  sqlite.prepare('DELETE FROM finance_groups WHERE ref = ?').run(ref);
  for (const m of members) await syncReceipt(getReceipt(m.id)!);
}

/**
 * Une varios abonos del mismo cliente en una sola entrada del Gestor. Cada abono sigue igual en Partners
 * (su cuota, su cuenta de cobro, el saldo); solo en el Gestor quedan como un ingreso por la suma.
 */
export async function groupReceipts(ids: number[], opts: { date?: string | null; description?: string }): Promise<string> {
  const rows = [...new Set(ids)].map((id) => getReceipt(id)).filter((r): r is ReceiptRow => !!r);
  if (rows.length < 2) throw new HttpError(400, 'Elige al menos dos abonos.');
  if (new Set(rows.map((r) => r.client_id)).size > 1) throw new HttpError(400, 'Solo se unen abonos del mismo cliente.');
  if (rows.some((r) => r.skip_finance)) throw new HttpError(400, 'Hay abonos que no se envían al Gestor: quítalos de la selección.');
  if (rows.some((r) => r.arq_usd !== null)) throw new HttpError(400, 'Los pagos de ARQ entran al Gestor al pasarlos a pesos (Facturación → Saldo en ARQ): quítalos de la selección.');
  // Si alguno ya estaba en otra entrada unida, esa se suma a la nueva.
  const oldGroups = [...new Set(rows.map((r) => r.finance_group).filter((g): g is string => !!g))];
  for (const g of oldGroups) for (const m of groupMembers(g)) if (!rows.some((r) => r.id === m.id)) rows.push(m);
  // Primero se quitan los ingresos sueltos; si el Gestor falla, se restauran los que ya se quitaron.
  const removed: ReceiptRow[] = [];
  try {
    for (const g of oldGroups) await deleteIncome(g);
    for (const r of rows) {
      if (r.sync_status && !r.finance_group) {
        await deleteIncome(r.finance_ref);
        removed.push(r);
      }
    }
  } catch (err) {
    for (const r of removed) await syncReceipt(r);
    if (err instanceof FinanceError) throw new HttpError(502, `No se pudo unir en el Gestor: ${err.message}`);
    throw err;
  }
  const ref = `deersystems-grupo-${randomUUID()}`;
  const date = optDate(opts.date) ?? rows.map((r) => r.date).sort().at(-1)!;
  sqlite.prepare('INSERT INTO finance_groups (ref, client_id, date, description, created_at) VALUES (?, ?, ?, ?, ?)').run(ref, rows[0].client_id, date, (opts.description ?? '').trim().slice(0, 300), now());
  for (const g of oldGroups) sqlite.prepare('DELETE FROM finance_groups WHERE ref = ?').run(g);
  const set = sqlite.prepare('UPDATE receipts SET finance_group = ? WHERE id = ?');
  for (const r of rows) set.run(ref, r.id);
  await syncGroup(ref);
  return ref;
}

/** Lleva el abono al Gestor (crea o actualiza el ingreso). Nunca lanza: deja el estado en el abono. */
export async function syncReceipt(r: ReceiptRow): Promise<ReceiptRow> {
  if (r.finance_group) {
    if (!r.skip_finance) {
      await syncGroup(r.finance_group).catch((err) => {
        if (!(err instanceof HttpError)) throw err;
        sqlite.prepare("UPDATE receipts SET sync_status = 'error', sync_error = ? WHERE id = ?").run(err.message, r.id);
      });
      return getReceipt(r.id)!;
    }
    // Ya no va al Gestor: sale de la entrada unida, que se actualiza (o se deshace si queda uno).
    const ref = r.finance_group;
    sqlite.prepare('UPDATE receipts SET finance_group = NULL, sync_status = NULL WHERE id = ?').run(r.id);
    await syncGroup(ref).catch(() => {});
    return getReceipt(r.id)!;
  }
  if (r.skip_finance || r.arq_usd !== null) {
    // No va al Gestor (o es de ARQ: sus ingresos son los pasos a pesos): si ya estaba allá, se quita el ingreso.
    try {
      if (r.sync_status) await deleteIncome(r.finance_ref);
      sqlite.prepare('UPDATE receipts SET sync_status = NULL, sync_error = NULL, synced_at = NULL WHERE id = ?').run(r.id);
    } catch (err) {
      if (!(err instanceof FinanceError)) throw err;
      sqlite.prepare("UPDATE receipts SET sync_status = 'error', sync_error = ? WHERE id = ?").run(`No se pudo quitar del Gestor: ${err.message}`, r.id);
    }
    return getReceipt(r.id)!;
  }
  try {
    await upsertIncome(r.finance_ref, {
      amount: r.amount_cop,
      date: r.date,
      clientName: r.finance_category || db.getClient(r.client_id)?.name || 'Cliente',
      description: incomeDescription(r),
      paymentMethod: paymentMethodFor(r.method),
    });
    sqlite.prepare("UPDATE receipts SET sync_status = 'ok', sync_error = NULL, synced_at = ? WHERE id = ?").run(now(), r.id);
  } catch (err) {
    if (!(err instanceof FinanceError)) throw err;
    sqlite.prepare("UPDATE receipts SET sync_status = 'error', sync_error = ? WHERE id = ?").run(err.message, r.id);
  }
  return getReceipt(r.id)!;
}

/** Borra el abono: primero el ingreso del Gestor; si falla, el abono se queda para no dejar un ingreso huérfano. */
export async function deleteReceipt(r: ReceiptRow): Promise<void> {
  assertArqDeletable(r);
  if (r.finance_group) {
    // Su ingreso es el de la entrada unida: se borra el abono y la entrada se recalcula sin él.
    sqlite.prepare('DELETE FROM receipts WHERE id = ?').run(r.id);
    await syncGroup(r.finance_group);
    return;
  }
  if (r.sync_status) {
    try {
      await deleteIncome(r.finance_ref);
    } catch (err) {
      if (err instanceof FinanceError) throw new HttpError(502, `${err.message} El abono no se borró.`);
      throw err;
    }
  }
  sqlite.prepare('DELETE FROM receipts WHERE id = ?').run(r.id);
}

/** Se llaman al registrar o editar un abono (p. ej. para reactivar en Nexo Bot a una agencia que pagó). */
export const receiptSavedHooks: ((clientId: number) => void)[] = [];
const runReceiptHooks = (clientId: number) => {
  for (const h of receiptSavedHooks) {
    try {
      h(clientId);
    } catch (err) {
      console.warn('Hook de abono:', (err as Error).message);
    }
  }
};

export interface ReceiptInput {
  clientId: number;
  projectId: number | null;
  invoiceId: number | null;
  /** Varias cuentas de cobro: el abono se reparte entre ellas (invoiceId queda vacío). Sin el dato, no se toca el reparto. */
  invoiceIds?: number[];
  paymentId?: number | null;
  amountCop: number;
  currency: Currency;
  amount: number;
  trm: number | null;
  date: string;
  method: string;
  notes: string;
}

/** Crea o actualiza un abono (sin sincronizar). */
export function saveReceipt(
  input: ReceiptInput,
  opts: { id?: number; financeRef?: string; sbId?: string | null; financeCategory?: string | null; financeDescription?: string | null; synced?: boolean; proofUrl?: string | null } = {},
): ReceiptRow {
  const ts = now();
  if (opts.id) {
    sqlite
      .prepare(
        `UPDATE receipts SET client_id = ?, project_id = ?, invoice_id = ?, amount_cop = ?, currency = ?, amount = ?, trm = ?, date = ?,
           method = ?, notes = ?, updated_at = ? WHERE id = ?`,
      )
      .run(input.clientId, input.projectId, input.invoiceId, input.amountCop, input.currency, input.amount, input.trm, input.date, input.method, input.notes, ts, opts.id);
    if (input.invoiceIds) allocate(opts.id, input.amountCop, input.invoiceId ? [] : input.invoiceIds);
    runReceiptHooks(input.clientId);
    return getReceipt(opts.id)!;
  }
  const r = sqlite
    .prepare(
      `INSERT INTO receipts (client_id, project_id, invoice_id, payment_id, amount_cop, currency, amount, trm, date, method, notes, proof_url,
         finance_ref, finance_category, finance_description, sync_status, synced_at, sb_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.clientId,
      input.projectId,
      input.invoiceId,
      input.paymentId ?? null,
      input.amountCop,
      input.currency,
      input.amount,
      input.trm,
      input.date,
      input.method,
      input.notes,
      opts.proofUrl ?? null,
      opts.financeRef ?? `deersystems-abono-${randomUUID()}`,
      opts.financeCategory ?? null,
      opts.financeDescription ?? null,
      opts.synced ? 'ok' : null,
      opts.synced ? ts : null,
      opts.sbId ?? null,
      ts,
      ts,
    );
  const newId = Number(r.lastInsertRowid);
  if (input.invoiceIds && !input.invoiceId) allocate(newId, input.amountCop, input.invoiceIds);
  runReceiptHooks(input.clientId);
  return getReceipt(newId)!;
}

/** El interruptor «Enviar al Gestor financiero» del abono (sin el dato, se deja como estaba). */
function setSendToFinance(id: number, value: unknown): void {
  if (typeof value === 'boolean') sqlite.prepare('UPDATE receipts SET skip_finance = ? WHERE id = ?').run(value ? 0 : 1, id);
}

/** En USD sin TRM ni pesos: la TRM fija del proyecto o, si no tiene, la oficial de la fecha del abono. */
async function withTrm(body: Record<string, unknown>, current?: ReceiptRow): Promise<Record<string, unknown>> {
  const usd = String(body.currency ?? current?.currency ?? 'COP').toUpperCase() === 'USD';
  if (!usd || Number(body.trm) > 0 || Number(body.amountCop) > 0 || (current?.trm && body.amount === undefined)) return body;
  const date = optDate(body.date ?? current?.date) ?? todayBogota();
  return { ...body, trm: await trmForProject(Number(body.projectId ?? current?.project_id) || null, date) };
}

function readReceipt(body: Record<string, unknown>, current?: ReceiptRow): ReceiptInput {
  const clientId = Number(body.clientId ?? current?.client_id);
  if (!db.getClient(clientId)) throw new HttpError(400, 'Elige el cliente.');
  const projectId = body.projectId === undefined ? (current?.project_id ?? null) : Number(body.projectId) || null;
  if (projectId && db.getProject(projectId)?.client_id !== clientId) throw new HttpError(400, 'El proyecto no es de ese cliente.');
  // Una cuenta de cobro (invoiceId) o varias (invoiceIds, el abono se reparte). Sin ninguno de los dos, queda como estaba.
  let invoiceId = body.invoiceId === undefined ? (current?.invoice_id ?? null) : Number(body.invoiceId) || null;
  let invoiceIds: number[] | undefined;
  if (Array.isArray(body.invoiceIds)) {
    const ids = [...new Set((body.invoiceIds as unknown[]).map(Number).filter((n) => n > 0))];
    invoiceId = ids.length === 1 ? ids[0] : null;
    invoiceIds = ids.length > 1 ? ids : [];
  } else if (body.invoiceId !== undefined) invoiceIds = [];
  else if (current && !current.invoice_id) {
    // Al editar sin tocar las cuentas: el reparto se recalcula con el monto nuevo.
    const prev = (sqlite.prepare('SELECT invoice_id FROM receipt_invoices WHERE receipt_id = ? ORDER BY rowid').all(current.id) as { invoice_id: number }[]).map((a) => a.invoice_id);
    if (prev.length) invoiceIds = prev;
  }
  for (const iid of invoiceId ? [invoiceId] : (invoiceIds ?? [])) {
    if (getInvoice(iid)?.client_id !== clientId) throw new HttpError(400, 'La cuenta de cobro no es de ese cliente.');
  }
  const currency: Currency = String(body.currency ?? current?.currency ?? 'COP').toUpperCase() === 'USD' ? 'USD' : 'COP';
  const amount = round2(Number(body.amount ?? current?.amount));
  if (!(amount > 0)) throw new HttpError(400, 'El monto debe ser mayor a cero.');
  const trm = currency === 'USD' ? Number(body.trm ?? current?.trm) || null : null;
  const amountCop = currency === 'USD' ? round2(Number(body.amountCop) || (trm ? Math.round(amount * trm) : 0)) : amount;
  if (!(amountCop > 0)) throw new HttpError(400, 'Escribe cuántos pesos se recibieron (o la TRM).');
  return {
    clientId,
    projectId,
    invoiceId,
    invoiceIds,
    amountCop,
    currency,
    amount,
    trm,
    date: optDate(body.date ?? current?.date) ?? todayBogota(),
    method: str(body.method ?? current?.method ?? 'Transferencia', 60),
    notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : (current?.notes ?? ''),
  };
}

// ───────── Estado de cuenta ─────────

/** Abono a una cuenta de cobro desde «Poner al día» o «Marcar pagada»: por lo pendiente, o por un monto menor (parcial). */
async function settleInvoice(inv: InvoiceRow, body: Record<string, unknown>): Promise<ReceiptRow> {
  if (inv.status === 'anulada') throw new HttpError(409, 'La cuenta de cobro está anulada.');
  const missing = round2(inv.total_cop - appliedTo(inv.id));
  if (missing <= 0.5) throw new HttpError(409, 'Ya está pagada.');
  const asked = Number(body.amount);
  if (body.amount !== undefined && body.amount !== null && body.amount !== '' && !(asked > 0)) throw new HttpError(400, 'El monto del abono no es válido.');
  if (asked > missing + 0.5) throw new HttpError(400, `El abono supera lo pendiente (${missing.toLocaleString('es-CO')}).`);
  const amount = asked > 0 ? round2(asked) : missing;
  const r = saveReceipt({
    clientId: inv.client_id,
    projectId: inv.project_id,
    invoiceId: inv.id,
    invoiceIds: [],
    amountCop: amount,
    currency: 'COP',
    amount,
    trm: null,
    date: optDate(body.date) ?? inv.date,
    method: str(body.method, 60) || 'Transferencia',
    notes: str(body.notes, 500) || (catchUpMode().enabled ? 'Registrado para poner la cartera al día.' : ''),
  });
  if (!applyCatchUp(r.id)) await syncReceipt(getReceipt(r.id)!);
  return getReceipt(r.id)!;
}

// ───────── ARQ: saldo en dólares y paso a pesos ─────────
//
// Cada pago vía ARQ es un abono con arq_usd (los dólares que entraron a ARQ). Ese abono nunca lleva su propio ingreso
// al Gestor: los ingresos son los pasos a pesos (arq_conversions), que pueden ser por partes («hoy pasé US$ 288,31 y me
// llegaron $1.000.000»). Cada paso se descuenta del saldo empezando por los pagos más antiguos (arq_allocations) y entra
// al Gestor con su fecha, un ingreso por cliente. Lo que sigue en ARQ vale en pesos un estimado (TRM del día del pago).

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS arq_conversions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    usd REAL NOT NULL,
    cop REAL NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS arq_allocations (
    conversion_id INTEGER NOT NULL REFERENCES arq_conversions(id) ON DELETE CASCADE,
    receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    usd REAL NOT NULL,
    cop REAL NOT NULL,
    PRIMARY KEY (conversion_id, receipt_id)
  );
  CREATE TABLE IF NOT EXISTS arq_incomes (
    conversion_id INTEGER NOT NULL REFERENCES arq_conversions(id) ON DELETE CASCADE,
    client_id INTEGER NOT NULL,
    finance_ref TEXT NOT NULL UNIQUE,
    sync_status TEXT,
    sync_error TEXT,
    PRIMARY KEY (conversion_id, client_id)
  );
`);
if (!(sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).some((c) => c.name === 'arq_trm')) {
  // La TRM con la que se estima en pesos lo que sigue en ARQ (la oficial del día del pago).
  sqlite.exec('ALTER TABLE receipts ADD COLUMN arq_trm REAL');
  sqlite.exec('UPDATE receipts SET arq_trm = trm WHERE arq_usd IS NOT NULL');
}

interface ConversionRow {
  id: number;
  date: string;
  usd: number;
  cop: number;
  created_at: string;
}
interface ArqIncomeRow {
  conversion_id: number;
  client_id: number;
  finance_ref: string;
  sync_status: 'ok' | 'error' | null;
  sync_error: string | null;
}

/** Lo que ya pasaste a pesos de un pago de ARQ y lo que sigue allá. */
function arqState(r: Pick<ReceiptRow, 'id' | 'arq_usd'>) {
  const s = sqlite.prepare('SELECT COALESCE(SUM(usd), 0) AS usd, COALESCE(SUM(cop), 0) AS cop FROM arq_allocations WHERE receipt_id = ?').get(r.id) as { usd: number; cop: number };
  return { usd: r.arq_usd ?? 0, convertedUsd: round2(s.usd), convertedCop: round2(s.cop), leftUsd: round2(Math.max(0, (r.arq_usd ?? 0) - s.usd)) };
}

/** Sigue (todo o en parte) en tu saldo de ARQ. */
export const inArq = (r: Pick<ReceiptRow, 'id' | 'arq_usd'>) => r.arq_usd !== null && arqState(r).leftUsd > 0.004;

/** Los pesos del abono (y de su cuota): lo ya pasado a pesos más el estimado de lo que sigue en ARQ. */
function refreshArq(id: number) {
  const r = getReceipt(id);
  if (!r || r.arq_usd === null) return;
  const s = arqState(r);
  const est = r.arq_trm ?? r.trm ?? 0;
  const cop = round2(s.convertedCop + Math.round(s.leftUsd * est));
  const done = s.leftUsd <= 0.004;
  const trm = done ? round2(s.convertedCop / (r.arq_usd || 1)) : (r.arq_trm ?? r.trm);
  const last = done
    ? ((sqlite.prepare('SELECT MAX(c.date) AS d FROM arq_allocations a JOIN arq_conversions c ON c.id = a.conversion_id WHERE a.receipt_id = ?').get(r.id) as { d: string | null }).d ?? null)
    : null;
  sqlite.prepare('UPDATE receipts SET amount_cop = ?, trm = ?, converted_at = ?, updated_at = ? WHERE id = ?').run(cop, trm, last, now(), r.id);
  if (r.payment_id) sqlite.prepare('UPDATE payments SET amount_cop = ?, trm = ?, updated_at = ? WHERE id = ?').run(cop, trm, now(), r.payment_id);
}

/** Estimado en pesos de un pago que entra a ARQ: neto × TRM oficial del día del pago (o la fija del proyecto, si no hay). */
export async function arqEstimate(usd: number, date: string, projectId: number | null): Promise<{ cop: number; trm: number | null }> {
  const trm = (await trmFor(date)) ?? projectTrm(projectId)?.trm ?? null;
  return { cop: trm ? Math.round(usd * trm) : 0, trm };
}

const arqReceipts = () => sqlite.prepare('SELECT * FROM receipts WHERE arq_usd IS NOT NULL ORDER BY date, id').all() as unknown as ReceiptRow[];
const paymentLabel = (r: ReceiptRow) =>
  (r.payment_id ? (sqlite.prepare('SELECT label FROM payments WHERE id = ?').get(r.payment_id) as { label: string } | undefined)?.label : undefined) ?? 'Abono';

function arqItem(r: ReceiptRow) {
  const s = arqState(r);
  return {
    id: r.id,
    date: r.date,
    usd: s.usd,
    leftUsd: s.leftUsd,
    convertedUsd: s.convertedUsd,
    /** Estimado de lo que sigue en ARQ (lo real se sabe al pasarlo a pesos). */
    estimatedCop: Math.round(s.leftUsd * (r.arq_trm ?? r.trm ?? 0)),
    clientId: r.client_id,
    clientName: db.getClient(r.client_id)?.name ?? '',
    projectId: r.project_id,
    projectName: r.project_id ? (db.getProject(r.project_id)?.name ?? '') : '',
    label: paymentLabel(r),
  };
}

function conversionView(c: ConversionRow) {
  const incomes = sqlite.prepare('SELECT * FROM arq_incomes WHERE conversion_id = ?').all(c.id) as unknown as ArqIncomeRow[];
  const parts = sqlite.prepare('SELECT * FROM arq_allocations WHERE conversion_id = ? ORDER BY receipt_id').all(c.id) as { receipt_id: number; usd: number; cop: number }[];
  return {
    id: c.id,
    date: c.date,
    usd: c.usd,
    cop: c.cop,
    trm: round2(c.cop / c.usd),
    sync: incomes.some((i) => i.sync_status === 'error') ? 'error' : incomes.every((i) => i.sync_status === 'ok') ? 'ok' : null,
    syncError: incomes.find((i) => i.sync_error)?.sync_error ?? null,
    parts: parts.map((p) => {
      const r = getReceipt(p.receipt_id);
      return { receiptId: p.receipt_id, usd: p.usd, cop: p.cop, clientName: r ? (db.getClient(r.client_id)?.name ?? '') : '', label: r ? paymentLabel(r) : '' };
    }),
  };
}

/** Lleva al Gestor los ingresos de un paso a pesos (uno por cliente). Nunca lanza: deja el estado en cada ingreso. */
async function syncConversion(id: number): Promise<void> {
  const c = sqlite.prepare('SELECT * FROM arq_conversions WHERE id = ?').get(id) as ConversionRow | undefined;
  if (!c) return;
  const parts = sqlite
    .prepare('SELECT a.usd, a.cop, r.* FROM arq_allocations a JOIN receipts r ON r.id = a.receipt_id WHERE a.conversion_id = ?')
    .all(id) as unknown as (ReceiptRow & { usd: number; cop: number })[];
  for (const clientId of new Set(parts.map((p) => p.client_id))) {
    const mine = parts.filter((p) => p.client_id === clientId);
    const ref = `deersystems-arq-${id}-${clientId}`;
    sqlite.prepare('INSERT OR IGNORE INTO arq_incomes (conversion_id, client_id, finance_ref) VALUES (?, ?, ?)').run(id, clientId, ref);
    const usd = round2(mine.reduce((n, p) => n + p.usd, 0));
    const what = mine.map((p) => `${p.project_id ? `${db.getProject(p.project_id)?.name ?? 'Proyecto'} — ` : ''}${paymentLabel(p)}`).join(' + ');
    try {
      await upsertIncome(ref, {
        amount: round2(mine.reduce((n, p) => n + p.cop, 0)),
        date: c.date,
        clientName: db.getClient(clientId)?.name || 'Cliente',
        description: `${what} · ${money(usd, 'USD')} pasados de ARQ a pesos a TRM ${round2(c.cop / c.usd).toLocaleString('es-CO')}`.slice(0, 300),
        paymentMethod: 'transfer',
      });
      sqlite.prepare("UPDATE arq_incomes SET sync_status = 'ok', sync_error = NULL WHERE finance_ref = ?").run(ref);
    } catch (err) {
      if (!(err instanceof FinanceError)) throw err;
      sqlite.prepare("UPDATE arq_incomes SET sync_status = 'error', sync_error = ? WHERE finance_ref = ?").run(err.message, ref);
    }
  }
}

/**
 * Pasaste a pesos parte (o todo) tu saldo de ARQ: `usd` dólares que se convirtieron en `cop` pesos. Se descuenta del
 * saldo empezando por los pagos más antiguos, cada uno con su parte de los pesos, y entra al Gestor con esa fecha.
 */
async function convertArq(usd: number, cop: number, date: string) {
  if (!(usd > 0)) throw new HttpError(400, 'Escribe cuántos dólares pasaste a pesos.');
  if (!(cop > 0)) throw new HttpError(400, 'Escribe cuántos pesos te llegaron.');
  const pending = arqReceipts().map((r) => ({ r, left: arqState(r).leftUsd })).filter((x) => x.left > 0.004);
  const balance = round2(pending.reduce((n, x) => n + x.left, 0));
  if (usd > balance + 0.01) throw new HttpError(400, `En tu saldo de ARQ hay ${money(balance, 'USD')}: no puedes pasar ${money(usd, 'USD')}.`);
  const c = sqlite.prepare('INSERT INTO arq_conversions (date, usd, cop, created_at) VALUES (?, ?, ?, ?)').run(date, usd, cop, now());
  const id = Number(c.lastInsertRowid);
  let usdLeft = Math.min(usd, balance);
  let copLeft = cop;
  const ins = sqlite.prepare('INSERT INTO arq_allocations (conversion_id, receipt_id, usd, cop) VALUES (?, ?, ?, ?)');
  for (const { r, left } of pending) {
    if (usdLeft <= 0.004) break;
    const take = round2(Math.min(left, usdLeft));
    usdLeft = round2(usdLeft - take);
    const part = usdLeft <= 0.004 ? round2(copLeft) : Math.round((cop * take) / usd);
    copLeft = round2(copLeft - part);
    ins.run(id, r.id, take, part);
    refreshArq(r.id);
  }
  await syncConversion(id);
  const view = conversionView(sqlite.prepare('SELECT * FROM arq_conversions WHERE id = ?').get(id) as unknown as ConversionRow);
  return { conversion: view, warning: view.sync === 'error' ? view.syncError : null };
}

/** Deshace un paso a pesos: sus ingresos salen del Gestor y esos dólares vuelven al saldo de ARQ. */
async function undoConversion(id: number) {
  const c = sqlite.prepare('SELECT * FROM arq_conversions WHERE id = ?').get(id) as ConversionRow | undefined;
  if (!c) throw new HttpError(404, 'Ese paso a pesos no existe.');
  for (const inc of sqlite.prepare('SELECT * FROM arq_incomes WHERE conversion_id = ?').all(id) as unknown as ArqIncomeRow[]) {
    if (inc.sync_status !== 'ok') continue; // nunca llegó al Gestor: no hay nada que quitar
    try {
      await deleteIncome(inc.finance_ref);
    } catch (err) {
      if (err instanceof FinanceError) throw new HttpError(502, `No se pudo quitar el ingreso del Gestor: ${err.message} No se deshizo.`);
      throw err;
    }
  }
  const receipts = (sqlite.prepare('SELECT receipt_id FROM arq_allocations WHERE conversion_id = ?').all(id) as { receipt_id: number }[]).map((x) => x.receipt_id);
  sqlite.prepare('DELETE FROM arq_conversions WHERE id = ?').run(id);
  for (const rid of receipts) refreshArq(rid);
}

/** Un pago de ARQ que ya pasaste a pesos (en todo o en parte) no se puede borrar sin deshacer antes ese paso. */
export function assertArqDeletable(r: ReceiptRow) {
  if (r.arq_usd !== null && arqState(r).convertedUsd > 0)
    throw new HttpError(409, 'Este pago de ARQ ya está pasado a pesos (en todo o en parte). Deshaz ese paso a pesos en Facturación → Saldo en ARQ y vuelve a intentarlo.');
}

function arqOverview() {
  const items = arqReceipts().map(arqItem).filter((i) => i.leftUsd > 0.004);
  const conversions = (sqlite.prepare('SELECT * FROM arq_conversions ORDER BY date DESC, id DESC LIMIT 12').all() as unknown as ConversionRow[]).map(conversionView);
  return { items, usd: round2(items.reduce((n, i) => n + i.leftUsd, 0)), estimatedCop: items.reduce((n, i) => n + i.estimatedCop, 0), conversions };
}

// Pagos vía ARQ registrados antes del saldo: pasan a él y su ingreso (un estimado) sale del Gestor. Se leen los dólares
// de la nota «Recibido en ARQ: US$ 447».
{
  const old = sqlite.prepare("SELECT * FROM receipts WHERE method = 'ARQ' AND arq_usd IS NULL").all() as unknown as ReceiptRow[];
  for (const r of old) {
    const m = r.notes.match(/US\$\s*([\d.,]+)/);
    const usd = m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : r.currency === 'USD' ? r.amount : NaN;
    if (Number.isFinite(usd) && usd > 0) sqlite.prepare('UPDATE receipts SET arq_usd = ?, arq_trm = trm WHERE id = ?').run(usd, r.id);
  }
  // Pagos que ya pasaste a pesos completos con la versión anterior (su ingreso iba en el abono o en una entrada unida):
  // se vuelven un paso a pesos con la misma referencia en el Gestor, para no duplicar el ingreso.
  const done = sqlite
    .prepare('SELECT * FROM receipts WHERE arq_usd IS NOT NULL AND converted_at IS NOT NULL AND id NOT IN (SELECT receipt_id FROM arq_allocations)')
    .all() as unknown as ReceiptRow[];
  for (const key of new Set(done.map((r) => r.finance_group ?? `r${r.id}`))) {
    const rows = done.filter((r) => (r.finance_group ?? `r${r.id}`) === key);
    const usd = round2(rows.reduce((n, r) => n + r.arq_usd!, 0));
    const cop = round2(rows.reduce((n, r) => n + r.amount_cop, 0));
    const c = sqlite.prepare('INSERT INTO arq_conversions (date, usd, cop, created_at) VALUES (?, ?, ?, ?)').run(rows[0].converted_at!, usd, cop, now());
    const cid = Number(c.lastInsertRowid);
    for (const r of rows) sqlite.prepare('INSERT INTO arq_allocations (conversion_id, receipt_id, usd, cop) VALUES (?, ?, ?, ?)').run(cid, r.id, r.arq_usd, r.amount_cop);
    const ref = rows[0].finance_group ?? rows[0].finance_ref;
    const synced = rows[0].finance_group ? 'ok' : rows[0].sync_status;
    sqlite
      .prepare('INSERT INTO arq_incomes (conversion_id, client_id, finance_ref, sync_status, sync_error) VALUES (?, ?, ?, ?, ?)')
      .run(cid, rows[0].client_id, ref, synced, synced === 'error' ? (rows[0].sync_error ?? 'No se pudo registrar en el Gestor.') : null);
    for (const r of rows)
      sqlite.prepare("UPDATE receipts SET finance_group = NULL, finance_ref = ?, sync_status = NULL, sync_error = NULL WHERE id = ?").run(`deersystems-abono-${randomUUID()}`, r.id);
    if (rows[0].finance_group) sqlite.prepare('DELETE FROM finance_groups WHERE ref = ?').run(rows[0].finance_group);
  }
  if (old.length)
    setTimeout(async () => {
      for (const { id } of old) {
        const r = getReceipt(id);
        if (!r || r.arq_usd === null) continue;
        const est = await arqEstimate(r.arq_usd, r.date, r.project_id);
        if (est.trm) sqlite.prepare('UPDATE receipts SET arq_trm = ? WHERE id = ?').run(est.trm, id);
        refreshArq(id);
        await syncReceipt(getReceipt(id)!).catch((err) => console.warn('ARQ:', (err as Error).message));
      }
    }, 2000);
}

export function statement(clientId: number) {
  const invoices = sqlite.prepare("SELECT * FROM invoices WHERE client_id = ? ORDER BY date DESC, id DESC").all(clientId) as unknown as InvoiceRow[];
  const receipts = sqlite.prepare('SELECT * FROM receipts WHERE client_id = ? ORDER BY date DESC, id DESC').all(clientId) as unknown as ReceiptRow[];
  const invoiced = invoices.filter((i) => i.status !== 'anulada').reduce((n, i) => n + i.total_cop, 0);
  // Los abonos de «Poner al día» solo marcan las cuentas como pagadas: ese dinero ya está contado (en otros abonos o
  // fuera del sistema), así que no suman a lo abonado ni al saldo.
  const paid = receipts.filter((r) => !r.catch_up).reduce((n, r) => n + r.amount_cop, 0);
  const catchUp = receipts.filter((r) => r.catch_up).reduce((n, r) => n + r.amount_cop, 0);
  return { invoices, receipts, totals: { invoiced, paid, balance: round2(invoiced - paid), catchUp: round2(catchUp) } };
}

/**
 * El plan de pagos de los proyectos del cliente, en pesos: lo que vale lo acordado, lo pagado y lo pendiente, con
 * los próximos pagos. Sirve para el estado de cuenta de los clientes a los que no se les emite cuenta de cobro
 * (sin esto, el estado de cuenta mostraba «Facturado $0» y lo pagado como saldo a favor).
 * Los pagos en USD se pasan con la TRM fija del proyecto o, ya pagados, con su valor en pesos; sin TRM quedan aparte.
 */
export function projectPlan(clientId: number, v: Viewer) {
  const projects = db.listProjects(clientId).filter((p) => v.kind !== 'client' || clientSees(v, p));
  let total = 0;
  let paid = 0;
  let usdWithoutTrm = 0;
  let usdPaidWithoutTrm = 0;
  const upcoming: { label: string; projectName: string; dueDate: string | null; amount: number; currency: string; amountCop: number | null }[] = [];
  reconcileInvoicePayments({ clientId });
  for (const p of projects) {
    const trm = projectTrm(p.id)?.trm ?? null;
    const rows = sqlite.prepare('SELECT * FROM payments WHERE project_id = ? ORDER BY position, id').all(p.id) as {
      label: string;
      amount: number;
      currency: string;
      due_date: string | null;
      paid: number;
      amount_cop: number | null;
    }[];
    for (const r of rows) {
      const cop = r.currency === 'USD' ? (r.paid && r.amount_cop ? r.amount_cop : trm ? r.amount * trm : null) : r.amount;
      if (cop === null) {
        if (r.paid) usdPaidWithoutTrm += r.amount;
        else {
          usdWithoutTrm += r.amount;
          upcoming.push({ label: r.label, projectName: p.name, dueDate: r.due_date, amount: r.amount, currency: r.currency, amountCop: null });
        }
        continue;
      }
      total += cop;
      if (r.paid) paid += cop;
      else upcoming.push({ label: r.label, projectName: p.name, dueDate: r.due_date, amount: r.amount, currency: r.currency, amountCop: r.currency === 'USD' ? Math.round(cop) : null });
    }
  }
  upcoming.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
  // Vencidos: pagos sin pagar con fecha anterior a hoy (Bogotá). Van primero en la lista (ordenada por fecha) y se
  // suman aparte, en pesos y, los que no tienen TRM, en dólares.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  const late = upcoming.filter((u) => u.dueDate && u.dueDate < today);
  const overdue = {
    count: late.length,
    cop: round2(late.reduce((s, u) => s + (u.currency === 'USD' ? (u.amountCop ?? 0) : u.amount), 0)),
    usdWithoutTrm: round2(late.filter((u) => u.currency === 'USD' && !u.amountCop).reduce((s, u) => s + u.amount, 0)),
  };
  return {
    total: round2(total),
    paid: round2(paid),
    pending: round2(total - paid),
    usdWithoutTrm: round2(usdWithoutTrm),
    usdPaidWithoutTrm: round2(usdPaidWithoutTrm),
    overdue,
    // Todos los vencidos y, después, los próximos (hasta completar 8).
    upcoming: [...late, ...upcoming.filter((u) => !late.includes(u)).slice(0, Math.max(0, 8 - late.length))],
  };
}

// ───────── Perfil del emisor (lo que va en la cuenta de cobro) ─────────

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
  /** Datos para pagos en dólares (cuenta en EE. UU.): salen en las cuentas de cobro en USD y donde haya pagos en USD. */
  bankInfoUsd: string;
  /** Texto legal en letra pequeña (p. ej. art. 616-2 del ET, no responsable de IVA). */
  legalNote: string;
  signatureName: string;
  signatureDoc: string;
  defaultNotes: string;
  defaultDueDays: number;
  logo: string | null;
  signature: string | null;
  qr: string | null;
}

/** La cuenta en EE. UU. para recibir USD (se puede cambiar en Configuración → Facturación). */
const USD_DEFAULT = `Pagos en dólares (USD) · cuenta bancaria en EE. UU.
Beneficiario: David Lidueñas Gil
Banco: Lead Bank
Número de cuenta: 211412772914
Routing number (ABA): 101019644
Tipo de cuenta: Checking
Dirección del beneficiario: Calle 56, 41114, Medellín, Antioquia 050012, Colombia

Desde Wise: registra un destinatario nuevo en USD con cuenta bancaria en EE. UU. y usa estos datos.`;

const EMPTY_PROFILE: BillingProfile = {
  name: '',
  docType: 'CC',
  docNumber: '',
  personType: 'Persona natural · No responsable de IVA',
  address: '',
  city: '',
  phone: '',
  email: '',
  bankInfo: '',
  bankInfoUsd: USD_DEFAULT,
  legalNote: '',
  signatureName: '',
  signatureDoc: '',
  defaultNotes: '',
  defaultDueDays: 0,
  logo: null,
  signature: null,
  qr: null,
};

// Antes el texto legal iba dentro de la forma de pago: se separa por la primera línea en blanco (una sola vez).
{
  const saved = db.getSetting<Partial<BillingProfile>>('billing_profile');
  if (saved && saved.legalNote === undefined && saved.bankInfo) {
    const [pay, ...rest] = saved.bankInfo.split(/\n\s*\n/);
    db.setSetting('billing_profile', { ...saved, bankInfo: pay.trim(), legalNote: rest.join('\n\n').trim() });
  }
}

export const billingProfile = (): BillingProfile => ({ ...EMPTY_PROFILE, ...(db.getSetting<Partial<BillingProfile>>('billing_profile') ?? {}) });

// ── Imágenes del perfil como archivos aparte: van en la cuenta de cobro como data URL de hasta ~1,5 MB cada una, y
// dentro del JSON se descargaban completas cada vez que se abría una (sin caché). Ahora la vista recibe un enlace con
// la huella de la imagen, que el navegador guarda: se baja una sola vez mientras no cambie.
const PROFILE_IMAGES = ['logo', 'signature', 'qr'] as const;
type ProfileImage = (typeof PROFILE_IMAGES)[number];
const imageTags = new Map<string, string>();
/** Huella corta de la imagen (se recuerda la última de cada una para no recalcularla en cada petición). */
function imageTag(kind: ProfileImage, data: string): string {
  const key = `${kind}:${data.length}:${data.slice(-64)}`;
  let tag = imageTags.get(key);
  if (!tag) {
    tag = createHash('sha1').update(data).digest('hex').slice(0, 12);
    for (const k of imageTags.keys()) if (k.startsWith(`${kind}:`)) imageTags.delete(k);
    imageTags.set(key, tag);
  }
  return tag;
}
const imageUrl = (kind: ProfileImage, data: string | null) => (data ? `/api/billing/profile/image/${kind}?v=${imageTag(kind, data)}` : null);

/** El perfil para mostrar (cuenta de cobro, formulario, inicio del cliente): las imágenes como enlace, no como data URL. */
export function profileForView(p: BillingProfile = billingProfile()): BillingProfile {
  return { ...p, logo: imageUrl('logo', p.logo), signature: imageUrl('signature', p.signature), qr: imageUrl('qr', p.qr) };
}

/** Imágenes (logo, firma, QR de pago) como data URL; máx. ~1,5 MB cada una. */
function readImage(v: unknown, current: string | null): string | null {
  if (v === undefined) return current;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(v)) throw new HttpError(400, 'La imagen debe ser PNG, JPG, WEBP o GIF.');
  if (v.length > 2_000_000) throw new HttpError(400, 'La imagen pesa demasiado (máx. 1,5 MB).');
  return v;
}

export function saveBillingProfile(body: Record<string, unknown>): BillingProfile {
  const c = billingProfile();
  const text = (k: keyof BillingProfile, max = 200) => (typeof body[k] === 'string' ? (body[k] as string).trim().slice(0, max) : (c[k] as string));
  const next: BillingProfile = {
    name: text('name'),
    docType: text('docType', 20),
    docNumber: text('docNumber', 40),
    personType: text('personType', 120),
    address: text('address'),
    city: text('city', 100),
    phone: text('phone', 60),
    email: text('email'),
    bankInfo: text('bankInfo', 2000),
    bankInfoUsd: text('bankInfoUsd', 2000),
    legalNote: text('legalNote', 3000),
    signatureName: text('signatureName'),
    signatureDoc: text('signatureDoc', 60),
    defaultNotes: text('defaultNotes', 5000),
    defaultDueDays: Number.isFinite(Number(body.defaultDueDays)) ? Math.max(0, Math.min(120, Math.round(Number(body.defaultDueDays)))) : c.defaultDueDays,
    logo: readImage(body.logo, c.logo),
    signature: readImage(body.signature, c.signature),
    qr: readImage(body.qr, c.qr),
  };
  db.setSetting('billing_profile', next);
  return next;
}

/** Lo que el cliente necesita para pagar: datos bancarios y QR. */
export const paymentInstructions = () => {
  const p = billingProfile();
  return { name: p.name, docType: p.docType, docNumber: p.docNumber, bankInfo: p.bankInfo, bankInfoUsd: p.bankInfoUsd, qr: imageUrl('qr', p.qr) };
};

// ───────── Búsqueda en el contenido ─────────

/** Sin HTML ni Markdown y con espacios simples: «Diseño <b>web</b>» → «Diseño web». */
const strip = (t: string) =>
  t
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[*_`#>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Para comparar: minúsculas y sin tildes (mismo largo que el texto, para ubicar el fragmento). */
const fold = (t: string) => t.normalize('NFC').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const plain = (t: string) => fold(strip(t));

/**
 * Cuentas de cobro cuyo contenido tiene todas las palabras buscadas (en cualquier orden): descripción de los ítems,
 * notas, número, cliente y proyecto. Un número (p. ej. «1.258.000») también encuentra ese total o ese valor de ítem.
 * Devuelve el fragmento donde aparece, para mostrarlo en la lista.
 */
export function searchInvoices(q: string): { id: number; snippet: string }[] {
  const words = plain(q).split(' ').filter((w) => w.length > 1 || /\d/.test(w));
  if (!words.length) return [];
  const amount = /^[\d.,$\s]+$/.test(q.trim()) ? Number(q.replace(/[^\d]/g, '')) : 0;
  const items = new Map<number, { text: string; values: number[] }[]>();
  for (const it of sqlite.prepare('SELECT invoice_id, description, quantity, unit_price FROM invoice_items ORDER BY invoice_id, position').all() as {
    invoice_id: number;
    description: string;
    quantity: number;
    unit_price: number;
  }[]) {
    const list = items.get(it.invoice_id) ?? [];
    list.push({ text: strip(it.description).normalize('NFC'), values: [it.unit_price, it.quantity * it.unit_price] });
    items.set(it.invoice_id, list);
  }
  const clients = new Map(db.listClients().map((c) => [c.id, plain(c.name)]));
  const out: { id: number; snippet: string }[] = [];
  for (const r of sqlite.prepare('SELECT id, number, client_id, project_id, notes, total, total_cop FROM invoices ORDER BY date DESC, id DESC').all() as {
    id: number;
    number: string;
    client_id: number;
    project_id: number | null;
    notes: string;
    total: number;
    total_cop: number;
  }[]) {
    const its = items.get(r.id) ?? [];
    const notes = strip(r.notes).normalize('NFC');
    const hay = [r.number.toLowerCase(), clients.get(r.client_id) ?? '', r.project_id ? plain(db.getProject(r.project_id)?.name ?? '') : '', fold(notes), ...its.map((i) => fold(i.text))].join(' · ');
    const byAmount = amount > 0 && [r.total, r.total_cop, ...its.flatMap((i) => i.values)].some((n) => Math.round(n) === amount);
    if (!byAmount && !words.every((w) => hay.includes(w))) continue;
    // El fragmento: el primer ítem (o las notas) donde aparece la primera palabra.
    const source = [...its.map((i) => i.text), notes].find((t) => words.some((w) => fold(t).includes(w))) ?? '';
    const at = Math.max(0, fold(source).indexOf(words.find((w) => fold(source).includes(w)) ?? ''));
    const from = Math.max(0, at - 40);
    const snippet = source ? `${from > 0 ? '…' : ''}${source.slice(from, from + 140)}${source.length > from + 140 ? '…' : ''}` : '';
    out.push({ id: r.id, snippet });
  }
  return out;
}

// ───────── Rutas ─────────

function visibleInvoice(id: number, v: Viewer): InvoiceRow {
  const r = getInvoice(id);
  // El cliente solo ve las suyas y nunca las anuladas; el equipo, ninguna.
  if (!r || !seesMoney(v) || (v.kind === 'client' && (r.client_id !== v.clientId || r.status === 'anulada'))) {
    throw new HttpError(404, 'La cuenta de cobro no existe.');
  }
  return r;
}

function filterBy(url: URL) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const clientId = Number(url.searchParams.get('clientId'));
  const projectId = Number(url.searchParams.get('projectId'));
  if (clientId) {
    where.push('client_id = ?');
    args.push(clientId);
  }
  if (projectId) {
    where.push('project_id = ?');
    args.push(projectId);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export async function handleBilling(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer, url: URL): Promise<boolean> {
  switch (route) {
    // ── Cuentas de cobro
    case 'GET invoices': {
      if (!seesMoney(v)) throw new HttpError(403, 'No tienes acceso a la facturación.');
      const f = filterBy(url);
      if (v.kind === 'client') {
        f.sql = f.sql ? `${f.sql} AND client_id = ? AND status != 'anulada'` : "WHERE client_id = ? AND status != 'anulada'";
        f.args.push(v.clientId);
      }
      const rows = sqlite.prepare(`SELECT * FROM invoices ${f.sql} ORDER BY date DESC, id DESC`).all(...f.args) as unknown as InvoiceRow[];
      json(res, 200, rows.map(invoiceSummary));
      return true;
    }

    // Buscar en el contenido: ítems, notas, montos (además de número, cliente y proyecto, que filtra la lista).
    case 'GET invoices/search': {
      requireOwner(v);
      json(res, 200, searchInvoices(url.searchParams.get('q') ?? ''));
      return true;
    }

    case 'GET invoices/next-number':
      requireOwner(v);
      json(res, 200, { number: nextNumber() });
      return true;

    case 'POST invoices': {
      requireOwner(v);
      // Los ítems pueden traer imágenes incrustadas.
      const body = await readJson(req, 12 * 1024 * 1024);
      const invoice = saveInvoice(readInvoice(body));
      // Desde una cuota del plan de pagos: la cuota queda ligada a su cuenta de cobro.
      const paymentId = Number(body.paymentId) || null;
      if (paymentId) {
        const p = sqlite.prepare('SELECT project_id FROM payments WHERE id = ?').get(paymentId) as { project_id: number } | undefined;
        if (p && db.getProject(p.project_id)?.client_id === invoice.client_id) {
          sqlite.prepare('UPDATE payments SET invoice_id = ? WHERE id = ?').run(invoice.id, paymentId);
          sqlite.prepare('UPDATE receipts SET invoice_id = ? WHERE payment_id = ? AND invoice_id IS NULL').run(invoice.id, paymentId);
        }
      }
      json(res, 201, invoiceDetail(invoice));
      return true;
    }

    case 'GET invoices/:id': {
      const r = visibleInvoice(id, v);
      const detail = invoiceDetail(r);
      json(res, 200, {
        ...detail,
        receipts: v.kind === 'owner' ? detail.receipts : receiptsOfInvoice(r.id).map(({ row, applied }) => ({ ...receiptForClient(row), appliedCop: applied })),
        profile: profileForView(),
        ...(v.kind === 'owner' ? { sends: invoiceSends(r.id) } : {}),
      });
      return true;
    }

    case 'PUT invoices/:id': {
      requireOwner(v);
      const current = visibleInvoice(id, v);
      if (current.status === 'anulada') throw new HttpError(409, 'La cuenta de cobro está anulada.');
      const updated = saveInvoice(readInvoice(await readJson(req, 12 * 1024 * 1024), current), { id: current.id });
      json(res, 200, invoiceDetail(updated));
      return true;
    }

    case 'PATCH invoices/:id': {
      // Anular o reactivar. Anular no borra: el número queda usado y deja de contar en el saldo.
      requireOwner(v);
      const current = visibleInvoice(id, v);
      const body = await readJson(req);
      if (body.status === 'anulada' || body.status === 'emitida') {
        sqlite.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?').run(body.status, now(), current.id);
      }
      if (body.sent === true) recordSend(current.id, '');
      json(res, 200, invoiceDetail(getInvoice(current.id)!));
      return true;
    }

    case 'POST invoices/:id/send': {
      // El PDF lo genera el navegador (igual que lo descargas) y llega aquí para adjuntarlo al correo.
      requireOwner(v);
      const current = visibleInvoice(id, v);
      if (current.status === 'anulada') throw new HttpError(409, 'La cuenta de cobro está anulada.');
      const body = await readJson(req, 40 * 1024 * 1024);
      const client = db.getClient(current.client_id)!;
      // Uno o varios correos (separados por coma, punto y coma o espacio). Sin ninguno: los de cuentas de cobro del cliente.
      const list = [...new Set(String(body.to ?? '').toLowerCase().split(/[\s,;]+/).filter(Boolean))];
      if (!list.length) list.push(...db.invoiceEmails(client.id));
      if (!list.length) throw new HttpError(400, 'El cliente no tiene correo: escríbelo para enviarle la cuenta de cobro.');
      const bad = list.find((e) => !EMAIL_RE.test(e));
      if (bad) throw new HttpError(400, `«${bad}» no es un correo válido.`);
      if (list.length > 10) throw new HttpError(400, 'Máximo 10 destinatarios.');
      const to = list.join(', ');
      const pdf = typeof body.pdf === 'string' ? Buffer.from(body.pdf.replace(/^data:application\/pdf;base64,/, ''), 'base64') : null;
      if (!pdf || pdf.subarray(0, 4).toString() !== '%PDF') throw new HttpError(400, 'Falta el PDF de la cuenta de cobro.');
      const sendAt = readSendAt(body.sendAt);
      if (!sendAt && !google.connectionStatus().connected) throw new HttpError(409, 'Conecta Google en Configuración para enviar correos.');
      const longDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' });
      const cop = (n: number) => `$ ${n.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
      // Archivos adicionales: de Drive van como enlace (se comparten "con el enlace", solo lectura); del computador, adjuntos sin guardarse aquí.
      const driveIds = (Array.isArray(body.driveFiles) ? body.driveFiles : []).filter((x): x is string => typeof x === 'string' && /^[\w-]{10,}$/.test(x)).slice(0, 10);
      const links: { name: string; url: string }[] = [];
      for (const fileId of driveIds) {
        try {
          const meta = await google.fileMeta(fileId);
          await google.setLinkSharing(fileId, true);
          links.push({ name: meta.name, url: meta.webViewLink ?? `https://drive.google.com/file/d/${fileId}/view` });
        } catch (err) {
          if (err instanceof google.GoogleError) throw new HttpError(502, `Drive: ${err.message}`);
          throw err;
        }
      }
      const extra = (Array.isArray(body.files) ? body.files : []).slice(0, 5).map((f: Record<string, unknown>) => {
        const m = /^data:([\w.+/-]+);base64,(.+)$/.exec(String(f?.data ?? ''));
        if (!m) throw new HttpError(400, 'Un archivo adicional no llegó bien.');
        return { name: str(f.name, 120) || 'archivo', mime: m[1], data: Buffer.from(m[2], 'base64') };
      });
      if (extra.reduce((n: number, f: { data: Buffer }) => n + f.data.length, 0) > 15 * 1024 * 1024) {
        throw new HttpError(413, 'Los adjuntos suman más de 15 MB: compártelos mejor desde Drive.');
      }
      const profile = billingProfile();
      const qr = profile.qr?.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/);
      const mail = invoiceForClient({
        to,
        // Saludo: el nombre del contacto, o la razón social completa (no «Hola, INVERSIONES»).
        name: client.contact_name ? client.contact_name.split(' ')[0] : client.name,
        number: current.number,
        date: longDate(current.date),
        total: current.currency === 'USD' ? money(current.total, 'USD') : cop(current.total_cop),
        totalCop: current.currency === 'USD' ? cop(current.total_cop) : null,
        dueDate: current.due_date ? longDate(current.due_date) : null,
        projectName: current.project_id ? (db.getProject(current.project_id)?.name ?? null) : null,
        bankInfo: current.currency === 'USD' && profile.bankInfoUsd ? profile.bankInfoUsd : profile.bankInfo,
        portal: !!db.getClientAccount(client.id)?.active,
        payUrl: payUrl(current),
        qr: !!qr,
        links,
        extraFiles: extra.map((f) => f.name),
      });
      const safe = (t: string) => t.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80);
      const full = {
        ...mail,
        attachments: [
          { name: `Cuenta de Cobro-${safe(current.number)} ${safe(client.name)}.pdf`, mime: 'application/pdf', data: pdf },
          ...(qr ? [{ name: `qr-pago.${qr[1].split('/')[1]}`, mime: qr[1], data: Buffer.from(qr[2], 'base64'), cid: 'qr-pago' }] : []),
          ...extra,
        ],
      };
      // Para el historial: lo que fue además del PDF.
      const sentFiles = [...links.map((l) => l.name), ...extra.map((f: { name: string }) => f.name)];
      if (sendAt) {
        // Programada: sale con el PDF de hoy a la hora elegida (si para entonces no está anulada).
        const s = scheduleMail({
          kind: 'invoice',
          refId: current.id,
          sendAt,
          mail: full,
          meta: { files: sentFiles },
          label: `cuenta de cobro ${current.number}`,
          path: `/cuentas-de-cobro/${current.id}`,
        });
        json(res, 200, { ...invoiceDetail(current), sentTo: to, scheduledAt: s.sendAt });
        return true;
      }
      try {
        await google.sendMail(full);
      } catch (err) {
        if (err instanceof google.GoogleError) throw new HttpError(502, err.message);
        throw err;
      }
      recordSend(current.id, to, { files: sentFiles });
      json(res, 200, { ...invoiceDetail(getInvoice(current.id)!), sentTo: to });
      return true;
    }

    case 'DELETE invoices/:id': {
      requireOwner(v);
      const current = visibleInvoice(id, v);
      if (appliedTo(current.id) > 0) throw new HttpError(409, 'Tiene abonos aplicados: anúlala en lugar de borrarla.');
      sqlite.prepare('UPDATE payments SET invoice_id = NULL WHERE invoice_id = ?').run(current.id);
      sqlite.prepare('DELETE FROM invoices WHERE id = ?').run(current.id);
      json(res, 200, { ok: true });
      return true;
    }

    // ── Abonos
    // ── Modo «Poner al día»
    case 'GET billing/catch-up':
      requireOwner(v);
      json(res, 200, catchUpMode());
      return true;

    case 'PUT billing/catch-up': {
      requireOwner(v);
      const enabled = (await readJson(req)).enabled === true;
      db.setSetting('billing_catch_up', { enabled, since: enabled ? now() : null });
      json(res, 200, catchUpMode());
      return true;
    }

    // Pone al día una cuenta de cobro: abono por lo que le falta, o por `amount` si es un abono parcial.
    // En «Poner al día» no va al Gestor ni suma a lo abonado.
    case 'POST invoices/:id/settle': {
      requireOwner(v);
      const inv = visibleInvoice(id, v);
      const body = await readJson(req);
      const r = await settleInvoice(inv, body);
      json(res, 201, { receipt: receiptView(r), invoice: invoiceSummary(getInvoice(inv.id)!) });
      return true;
    }

    // Varias a la vez: cada una queda pagada por lo que le falta, con la misma fecha.
    case 'POST invoices/settle': {
      requireOwner(v);
      const body = await readJson(req);
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter((n: number) => n > 0))] as number[];
      if (!ids.length) throw new HttpError(400, 'Elige al menos una cuenta de cobro.');
      const done: number[] = [];
      const errors: string[] = [];
      for (const invoiceId of ids.slice(0, 200)) {
        const inv = getInvoice(invoiceId);
        if (!inv) continue;
        try {
          await settleInvoice(inv, { date: body.date ?? null, method: body.method, notes: body.notes });
          done.push(inv.id);
        } catch (err) {
          errors.push(`${inv.number}: ${(err as Error).message}`);
        }
      }
      json(res, 200, { settled: done.length, errors });
      return true;
    }

    case 'GET receipts': {
      requireOwner(v);
      const f = filterBy(url);
      // Lo de «Poner al día» no son abonos (solo marcan cuentas como pagadas): no se listan aquí, para que no parezcan
      // pagos dobles. Se ven en la cuenta de cobro y en el estado de cuenta del cliente.
      const where = f.sql ? `${f.sql} AND catch_up = 0` : 'WHERE catch_up = 0';
      const rows = sqlite.prepare(`SELECT * FROM receipts ${where} ORDER BY date DESC, id DESC`).all(...f.args) as unknown as ReceiptRow[];
      json(res, 200, rows.map(receiptView));
      return true;
    }

    case 'POST receipts': {
      requireOwner(v);
      const body = await readJson(req);
      const r = saveReceipt(readReceipt(await withTrm(body)));
      setSendToFinance(r.id, body.sendToFinance);
      applyCatchUp(r.id);
      // Con el saldo a favor del cliente: se aplica también a las cuentas marcadas (y después a las demás abiertas).
      const order = Array.isArray(body.invoiceIds) ? (body.invoiceIds as unknown[]).map(Number) : body.invoiceId ? [Number(body.invoiceId)] : [];
      const creditApplied = body.useCredit === true ? applyCredit(r.client_id, order) : [];
      json(res, 201, { ...receiptView(await syncReceipt(getReceipt(r.id)!)), creditApplied });
      return true;
    }

    // Saldo a favor del cliente que no está en ninguna cuenta de cobro (para aplicarlo al registrar un abono).
    case 'GET clients/:id/credit': {
      requireOwner(v);
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      json(res, 200, { credit: clientCredit(id) });
      return true;
    }

    case 'POST clients/:id/credit/apply': {
      requireOwner(v);
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      const body = await readJson(req);
      const order = Array.isArray(body.invoiceIds) ? (body.invoiceIds as unknown[]).map(Number) : [];
      json(res, 200, { applied: applyCredit(id, order), credit: clientCredit(id) });
      return true;
    }

    case 'PATCH receipts/:id': {
      requireOwner(v);
      const current = getReceipt(id);
      if (!current) throw new HttpError(404, 'El abono no existe.');
      if (current.payment_id) throw new HttpError(409, 'Este abono viene de una cuota del plan de pagos: edítalo desde la pestaña Pagos del proyecto.');
      const body = await readJson(req);
      saveReceipt(readReceipt(await withTrm(body, current), current), { id: current.id });
      setSendToFinance(current.id, body.sendToFinance);
      // Descripción del ingreso en el Gestor: vacía = la arma Partners con el proyecto, la cuenta de cobro y las notas.
      if (typeof body.financeDescription === 'string') {
        sqlite.prepare('UPDATE receipts SET finance_description = ? WHERE id = ?').run(body.financeDescription.trim().slice(0, 300) || null, current.id);
      }
      json(res, 200, receiptView(await syncReceipt(getReceipt(current.id)!)));
      return true;
    }

    case 'GET billing/arq':
      requireOwner(v);
      json(res, 200, arqOverview());
      return true;

    case 'POST billing/arq/convert': {
      requireOwner(v);
      const body = await readJson(req);
      const date = optDate(body.date) ?? todayBogota();
      const r = await convertArq(round2(Number(body.usd)), round2(Number(body.cop)), date);
      json(res, 200, { ...r, ...arqOverview() });
      return true;
    }

    case 'POST billing/arq/conversions/:id/sync':
      requireOwner(v);
      await syncConversion(id);
      json(res, 200, arqOverview());
      return true;

    case 'DELETE billing/arq/conversions/:id':
      requireOwner(v);
      await undoConversion(id);
      json(res, 200, arqOverview());
      return true;

    case 'POST receipts/group': {
      requireOwner(v);
      const body = await readJson(req);
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter((n: number) => n > 0);
      const ref = await groupReceipts(ids, { date: typeof body.date === 'string' ? body.date : null, description: typeof body.description === 'string' ? body.description : '' });
      json(res, 200, { ref, receipts: groupMembers(ref).map(receiptView) });
      return true;
    }

    case 'POST receipts/ungroup': {
      requireOwner(v);
      const ref = str((await readJson(req)).ref, 80);
      if (!getGroup(ref)) throw new HttpError(404, 'La entrada unida no existe.');
      const ids = groupMembers(ref).map((m) => m.id);
      await dissolveGroup(ref);
      json(res, 200, { receipts: ids.map((id) => receiptView(getReceipt(id)!)) });
      return true;
    }

    case 'POST receipts/:id/sync': {
      requireOwner(v);
      const current = getReceipt(id);
      if (!current) throw new HttpError(404, 'El abono no existe.');
      json(res, 200, receiptView(await syncReceipt(current)));
      return true;
    }

    case 'DELETE receipts/:id': {
      requireOwner(v);
      const current = getReceipt(id);
      if (!current) throw new HttpError(404, 'El abono no existe.');
      if (current.payment_id) throw new HttpError(409, 'Este abono viene de una cuota del plan de pagos: desmárcala como pagada en la pestaña Pagos del proyecto.');
      await deleteReceipt(current);
      json(res, 200, { ok: true });
      return true;
    }

    // ── Estado de cuenta, reportes y perfil
    case 'GET clients/:id/statement': {
      if (!seesMoney(v) || (v.kind === 'client' && v.clientId !== id)) throw new HttpError(403, 'No tienes acceso a la facturación.');
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      const s = statement(id);
      const owner = v.kind === 'owner';
      json(res, 200, {
        totals: s.totals,
        plan: projectPlan(id, v),
        invoices: s.invoices.filter((i) => owner || i.status !== 'anulada').map(invoiceSummary),
        // Al cliente no se le muestran los de «Poner al día» (solo dejan sus cuentas como pagadas).
        receipts: owner ? s.receipts.map(receiptView) : s.receipts.filter((r) => !r.catch_up).map(receiptForClient),
        ...(owner ? {} : { howToPay: paymentInstructions() }),
      });
      return true;
    }

    case 'GET billing/report': {
      // Lo mismo que usaban los reportes de SmartBilling: cuentas de cobro (total en COP), abonos y clientes.
      requireOwner(v);
      const invoices = (sqlite.prepare("SELECT * FROM invoices WHERE status != 'anulada' ORDER BY date").all() as unknown as InvoiceRow[]).map(invoiceSummary);
      // Los de «Poner al día» no son ingresos: no cuentan en los reportes.
      const receipts = (sqlite.prepare('SELECT * FROM receipts WHERE catch_up = 0 ORDER BY date').all() as unknown as ReceiptRow[]).map((r) => ({
        id: r.id,
        clientId: r.client_id,
        date: r.date,
        amountCop: r.amount_cop,
      }));
      const clients = db.listClients().map((c) => ({ id: c.id, name: c.name, docNumber: c.doc_number, city: c.city, phone: c.phone }));
      json(res, 200, { invoices, receipts, clients });
      return true;
    }

    case 'GET billing/profile':
      requireOwner(v);
      // Configuración edita las imágenes (las necesita completas); el formulario de la cuenta de cobro solo las muestra.
      json(res, 200, url.searchParams.get('images') === 'url' ? profileForView() : billingProfile());
      return true;

    // Logo, firma o QR de pago del perfil, como imagen. Con ?v= (la huella) el navegador la guarda: cambia el enlace si cambia la imagen.
    case 'GET billing/profile/image/logo':
    case 'GET billing/profile/image/signature':
    case 'GET billing/profile/image/qr': {
      if (!seesMoney(v)) throw new HttpError(403, 'No tienes acceso a la facturación.');
      const kind = route.split('/').pop() as ProfileImage;
      const m = billingProfile()[kind]?.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/);
      if (!m) throw new HttpError(404, 'No hay imagen.');
      const body = Buffer.from(m[2], 'base64');
      const fresh = url.searchParams.get('v') === imageTag(kind, billingProfile()[kind]!);
      res.writeHead(200, {
        'Content-Type': m[1],
        'Content-Length': body.length,
        'Cache-Control': fresh ? 'private, max-age=31536000, immutable' : 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return true;
    }

    case 'PUT billing/profile':
      requireOwner(v);
      // Lleva hasta tres imágenes (logo, firma y QR de pago).
      json(res, 200, saveBillingProfile(await readJson(req, 8 * 1024 * 1024)));
      return true;
  }
  return false;
}

export { receiptView, invoiceSummary, todayBogota };
