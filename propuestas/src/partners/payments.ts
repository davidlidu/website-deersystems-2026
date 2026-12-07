import type { IncomingMessage, ServerResponse } from 'node:http';
import { AiError, completeJson } from '../ai.ts';
import { db as sqlite } from '../db.ts';
import { HttpError, json, readJson } from '../http.ts';
import type { Viewer } from './auth.ts';
import * as billing from './billing.ts';
import { actor, optDate, requireOwner, seesMoney, str, visibleProject } from './common.ts';
import * as db from './db.ts';
import { financeConfigured, projectTrm, todayBogota, trmFor, trmForProject } from './finance.ts';

/**
 * Pagos del proyecto según la propuesta (anticipo, cuotas, contra entrega). Solo tú los editas;
 * el cliente los ve; el equipo nunca (son valores).
 *
 * Al marcar una cuota como pagada se crea su abono (billing.ts), que es el que va al Gestor financiero con la
 * referencia de siempre (deersystems-pago-{id}). El Gestor lleva todo en COP: los pagos en USD se registran con
 * el valor recibido en pesos (por defecto, monto × TRM del día). Cada cuota puede generar su cuenta de cobro.
 */
export type Currency = 'USD' | 'COP';
type SyncStatus = 'ok' | 'error' | null;

interface Row {
  id: number;
  project_id: number;
  label: string;
  percent: number | null;
  amount: number;
  currency: Currency;
  due_date: string | null;
  position: number;
  paid: number;
  paid_at: string | null;
  amount_cop: number | null;
  trm: number | null;
  /** Histórico: el estado de sincronización ahora vive en el abono de la cuota. */
  sync_status: SyncStatus;
  sync_error: string | null;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
  invoice_id: number | null;
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    percent REAL,
    amount REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'COP',
    due_date TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    paid INTEGER NOT NULL DEFAULT 0,
    paid_at TEXT,
    amount_cop REAL,
    trm REAL,
    sync_status TEXT,
    sync_error TEXT,
    synced_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS payments_project ON payments(project_id, position);
`);
if (!(sqlite.prepare('PRAGMA table_info(payments)').all() as { name: string }[]).some((c) => c.name === 'invoice_id')) {
  // La cuenta de cobro que generó la cuota (si la tiene).
  sqlite.exec('ALTER TABLE payments ADD COLUMN invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL');
}

const now = () => new Date().toISOString();
const get = (id: number) => sqlite.prepare('SELECT * FROM payments WHERE id = ?').get(id) as Row | undefined;
const listFor = (projectId: number) => {
  billing.reconcileInvoicePayments({ projectId }); // cuotas cuya cuenta de cobro ya se pagó
  return sqlite.prepare('SELECT * FROM payments WHERE project_id = ? ORDER BY position, id').all(projectId) as unknown as Row[];
};

export interface PaymentInput {
  label: string;
  percent: number | null;
  amount: number;
  currency: Currency;
  dueDate: string | null;
}

/** Valida lo que llega del panel o de la IA. Devuelve null si no sirve (sin concepto o sin monto). */
export function normalizePayment(raw: Record<string, unknown>): PaymentInput | null {
  const amount = Math.round(Number(raw?.amount) * 100) / 100;
  const label = str(raw?.label, 160);
  if (!label || !Number.isFinite(amount) || amount <= 0) return null;
  const percent = Number(raw?.percent);
  return {
    label,
    percent: Number.isFinite(percent) && percent > 0 && percent <= 100 ? Math.round(percent * 100) / 100 : null,
    amount,
    currency: String(raw?.currency).toUpperCase() === 'USD' ? 'USD' : 'COP',
    dueDate: optDate(raw?.dueDate) ?? null,
  };
}

export function createPayments(projectId: number, items: PaymentInput[]): void {
  const start = (sqlite.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM payments WHERE project_id = ?').get(projectId) as { n: number }).n;
  const ins = sqlite.prepare(
    'INSERT INTO payments (project_id, label, percent, amount, currency, due_date, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const ts = now();
  items.forEach((p, i) => ins.run(projectId, p.label, p.percent, p.amount, p.currency, p.dueDate, start + i, ts, ts));
}

function syncOf(r: Row) {
  const receipt = billing.receiptForPayment(r.id);
  return {
    receiptId: receipt?.id ?? null,
    sync: receipt?.sync_status ?? null,
    syncError: receipt?.sync_error ?? null,
    syncedAt: receipt?.synced_at ?? null,
    amountCopReceived: receipt?.amount_cop ?? null,
    financeGroup: receipt?.finance_group ?? null,
  };
}

function view(r: Row, v: Viewer) {
  const owner = v.kind === 'owner';
  return {
    id: r.id,
    label: r.label,
    percent: r.percent,
    amount: r.amount,
    currency: r.currency,
    dueDate: r.due_date,
    paid: !!r.paid,
    paidAt: r.paid_at,
    // Pagada con los abonos de su cuenta de cobro (no con un abono propio).
    paidByInvoice: !!r.paid && billing.paidByInvoice(r.id),
    // Lo del Gestor (pesos recibidos, TRM, sincronización) es solo para ti.
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_id ? (billing.getInvoice(r.invoice_id)?.number ?? null) : null,
    // Lo del Gestor (pesos recibidos, TRM, sincronización) es solo para ti. La sincronización es la del abono.
    ...(owner ? { amountCop: r.amount_cop, trm: r.trm, ...syncOf(r), ...receivedVia(r) } : {}),
  };
}

/** Por dónde entró el pago (p. ej. ARQ) y la nota del abono: «Recibido en ARQ: US$ 447 (comisión US$ 3)». */
function receivedVia(r: Row) {
  const receipt = r.paid ? billing.receiptForPayment(r.id) : undefined;
  return receipt ? { method: receipt.method, receiptNotes: receipt.notes, arqPending: billing.inArq(receipt), convertedAt: receipt.converted_at, arq: receipt.arq_usd !== null ? billing.receiptView(receipt).arq : null } : {};
}

/** ARQ: el cliente paga en USD, ARQ descuenta su comisión y el neto queda en tu cuenta de ARQ (en dólares). */
export const ARQ = 'ARQ';
const usd = (n: number) => `US$ ${n.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;

function visiblePayment(id: number, v: Viewer): Row {
  const r = get(id);
  if (!r) throw new HttpError(404, 'El pago no existe.');
  if (!seesMoney(v)) throw new HttpError(403, 'No tienes acceso a los pagos.');
  visibleProject(r.project_id, v);
  return r;
}

// ───────── Abono de la cuota ─────────

/**
 * La cuota pagada es un abono del cliente (billing.ts): ahí vive el ingreso del Gestor.
 * Pagada → crea o actualiza su abono y lo sincroniza. Desmarcar o borrar la cuota quita el abono (ver rutas).
 */
async function syncPaid(r: Row, opts: { sync?: boolean; method?: string; notes?: string; arqUsd?: number | null } = {}): Promise<Row> {
  if (!r.paid) return r;
  // Pagada por los abonos de su cuenta de cobro: el ingreso ya está ahí; otro abono lo duplicaría.
  if (billing.paidByInvoice(r.id)) return r;
  const project = db.getProject(r.project_id)!;
  const current = billing.receiptForPayment(r.id);
  const saved = billing.saveReceipt(
    {
      clientId: project.client_id,
      projectId: r.project_id,
      // La cuota manda: si la asocias a otra cuenta de cobro (o a ninguna), su abono la sigue.
      invoiceId: r.invoice_id ?? null,
      paymentId: r.id,
      amountCop: r.amount_cop ?? r.amount,
      currency: r.currency,
      amount: r.amount,
      trm: r.trm,
      date: r.paid_at ?? todayBogota(),
      method: opts.method ?? (current?.method || 'Transferencia'),
      notes: opts.notes ?? current?.notes ?? '',
    },
    current ? { id: current.id } : { financeRef: `deersystems-pago-${r.id}` },
  );
  // Cuota nueva pagada en modo «Poner al día»: deja la cuenta al día sin llevar el ingreso al Gestor.
  if (!current) billing.applyCatchUp(saved.id);
  // Vía ARQ: el abono queda en el saldo de ARQ (sin ir al Gestor) hasta que lo pases a pesos.
  if (opts.arqUsd !== undefined) sqlite.prepare('UPDATE receipts SET arq_usd = ?, arq_trm = trm, converted_at = NULL WHERE id = ?').run(opts.arqUsd, saved.id);
  if (opts.sync !== false) await billing.syncReceipt(billing.getReceipt(saved.id) ?? saved);
  return get(r.id)!;
}

// Al registrar o editar un abono, las cuotas de su cuenta de cobro quedan al día (y al arrancar, todas).
billing.receiptSavedHooks.push((clientId) => billing.reconcileInvoicePayments({ clientId }));

// Antes de los abonos, el estado de sincronización vivía en la cuota: se pasa a su abono, con la misma referencia.
for (const r of sqlite.prepare('SELECT * FROM payments WHERE paid = 1').all() as unknown as Row[]) {
  if (billing.receiptForPayment(r.id) || billing.paidByInvoice(r.id)) continue;
  const project = db.getProject(r.project_id);
  if (!project) continue;
  const saved = billing.saveReceipt(
    {
      clientId: project.client_id,
      projectId: r.project_id,
      invoiceId: null,
      paymentId: r.id,
      amountCop: r.amount_cop ?? r.amount,
      currency: r.currency,
      amount: r.amount,
      trm: r.trm,
      date: r.paid_at ?? r.updated_at.slice(0, 10),
      method: 'Transferencia',
      notes: '',
    },
    { financeRef: `deersystems-pago-${r.id}`, synced: r.sync_status === 'ok' },
  );
  if (r.sync_status === 'error') sqlite.prepare("UPDATE receipts SET sync_status = 'error', sync_error = ? WHERE id = ?").run(r.sync_error, saved.id);
}

// ───────── IA: pagos a partir de la propuesta ─────────

export const PAYMENTS_PROMPT = `"payments": el plan de pagos que pactó el cliente según los valores y la forma de pago de la propuesta (anticipo, cuotas, pago contra entrega, mensualidades). Cada uno:
  { "label": "tipo de abono, p. ej. Anticipo, Segundo pago, Pago contra entrega", "percent": porcentaje del total o null, "amount": monto numérico sin separadores, "currency": "USD" o "COP", "dueDate": "YYYY-MM-DD" }
  Fechas coherentes con el cronograma (el anticipo al inicio, el pago final en la entrega). Si la propuesta no trae valores, [].`;

async function suggestPayments(project: db.Project) {
  if (!project.pricing.trim()) throw new HttpError(400, 'El proyecto no tiene valores ni forma de pago guardados (pestaña Propuesta y valores).');
  const { data } = await completeJson<{ payments?: unknown }>({
    profile: 'ajustes',
    purpose: 'pagos',
    system: 'Eres el asistente financiero de DeerSystems. Responde SOLO con un objeto JSON válido, en español.',
    prompt: `Proyecto "${project.name}". Inicio: ${project.start_date ?? 'sin fecha'}. Entrega estimada: ${project.end_date ?? 'sin fecha'}. Hoy: ${todayBogota()}.
Opción aprobada: ${project.approved_option || '(única)'}. Ajustes al aprobar: ${project.approval_notes || '(ninguno)'}.

VALORES Y FORMA DE PAGO:
"""
${project.pricing.slice(0, 15_000)}
"""

Devuelve { ${PAYMENTS_PROMPT} }
Usa solo los valores de la opción aprobada.`,
  });
  return (Array.isArray(data.payments) ? data.payments : [])
    .map((p) => normalizePayment(p as Record<string, unknown>))
    .filter((p): p is PaymentInput => !!p)
    .slice(0, 24);
}

// ───────── Rutas ─────────

/** Porcentaje de cada cuota sobre el total de las cuotas del proyecto en esa moneda. */
function rebalancePercents(projectId: number, currency: string) {
  const rows = sqlite.prepare('SELECT id, amount FROM payments WHERE project_id = ? AND currency = ?').all(projectId, currency) as { id: number; amount: number }[];
  const total = rows.reduce((n, x) => n + x.amount, 0);
  if (!total) return;
  const set = sqlite.prepare('UPDATE payments SET percent = ? WHERE id = ?');
  for (const x of rows) set.run(Math.round((x.amount / total) * 10000) / 100, x.id);
}

export async function handlePayments(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  switch (route) {
    case 'GET projects/:id/payments': {
      if (!seesMoney(v)) throw new HttpError(403, 'No tienes acceso a los pagos.');
      visibleProject(id, v);
      json(res, 200, { payments: listFor(id).map((r) => view(r, v)), trm: projectTrm(id), ...(v.kind === 'owner' ? { finance: financeConfigured() } : {}) });
      return true;
    }

    // TRM fija del proyecto: un valor, la oficial de hoy (`today: true`) o quitarla (null).
    case 'PUT projects/:id/trm': {
      requireOwner(v);
      const project = visibleProject(id, v);
      const body = await readJson(req);
      let trm: number | null = null;
      let date: string | null = null;
      if (body.today === true) {
        date = todayBogota();
        trm = await trmFor(date);
        if (!trm) throw new HttpError(502, 'No se pudo obtener la TRM de hoy. Escríbela a mano.');
      } else if (body.trm !== null) {
        trm = Math.round(Number(body.trm) * 100) / 100;
        if (!(trm >= 500 && trm <= 50_000)) throw new HttpError(400, 'La TRM no parece válida (pesos por dólar, p. ej. 4.150,25).');
        date = optDate(body.date) ?? todayBogota();
      }
      db.updateProject(project.id, { trm, trm_date: date });
      if (trm !== project.trm) {
        const a = actor(v);
        db.logActivity({ projectId: project.id, actorKind: a.kind, actorName: a.name, type: 'trm_set', data: { from: project.trm, to: trm }, internal: true });
      }
      json(res, 200, { trm: projectTrm(project.id) });
      return true;
    }

    case 'POST projects/:id/payments': {
      requireOwner(v);
      visibleProject(id, v);
      const body = await readJson(req);
      const items = (Array.isArray(body.payments) ? body.payments : [body]).map((p) => normalizePayment(p as Record<string, unknown>));
      if (!items.length || items.some((p) => !p)) throw new HttpError(400, 'Cada pago necesita un concepto y un monto mayor a cero.');
      createPayments(id, items as PaymentInput[]);
      json(res, 201, { payments: listFor(id).map((r) => view(r, v)) });
      return true;
    }

    case 'POST projects/:id/payments/suggest': {
      requireOwner(v);
      const project = visibleProject(id, v);
      try {
        json(res, 200, { payments: await suggestPayments(project) });
      } catch (err) {
        if (err instanceof AiError) throw new HttpError(502, err.message);
        throw err;
      }
      return true;
    }

    case 'PATCH payments/:id': {
      requireOwner(v);
      const r = visiblePayment(id, v);
      const body = await readJson(req);
      const next = normalizePayment({
        label: body.label ?? r.label,
        percent: body.percent === undefined ? r.percent : body.percent,
        amount: body.amount ?? r.amount,
        currency: body.currency ?? r.currency,
        dueDate: body.dueDate === undefined ? r.due_date : body.dueDate,
      });
      if (!next) throw new HttpError(400, 'El pago necesita un concepto y un monto mayor a cero.');
      // Asociar la cuota a una cuenta de cobro ya hecha (p. ej. una por el total, pagada en cuotas), o quitarla.
      let invoiceId = r.invoice_id;
      if (body.invoiceId !== undefined) {
        invoiceId = Number(body.invoiceId) || null;
        if (invoiceId) {
          const inv = billing.getInvoice(invoiceId);
          const clientId = db.getProject(r.project_id)?.client_id;
          if (!inv || inv.client_id !== clientId) throw new HttpError(400, 'La cuenta de cobro no es de este cliente.');
          if (inv.status === 'anulada') throw new HttpError(400, 'Esa cuenta de cobro está anulada.');
        }
      }
      sqlite
        .prepare('UPDATE payments SET label = ?, percent = ?, amount = ?, currency = ?, due_date = ?, invoice_id = ?, updated_at = ? WHERE id = ?')
        .run(next.label, next.percent, next.amount, next.currency, next.dueDate, invoiceId, now(), r.id);
      // Si cambió el monto o la moneda, el % de las cuotas de esa moneda se recalcula sobre su total.
      if (next.amount !== r.amount || next.currency !== r.currency) {
        rebalancePercents(r.project_id, next.currency);
        if (next.currency !== r.currency) rebalancePercents(r.project_id, r.currency);
      }
      let updated = get(r.id)!;
      // Si ya estaba pagado en COP, el ingreso del Gestor sigue el nuevo monto. En USD manda el valor recibido en pesos.
      if (updated.paid) {
        if (updated.currency === 'COP') sqlite.prepare('UPDATE payments SET amount_cop = amount WHERE id = ?').run(r.id);
        updated = await syncPaid(get(r.id)!);
      }
      json(res, 200, view(updated, v));
      return true;
    }

    case 'POST payments/:id/paid': {
      // Marcar o desmarcar como pagado. Al marcar: fecha del pago y, si es en USD, pesos recibidos y TRM.
      requireOwner(v);
      const r = visiblePayment(id, v);
      const body = await readJson(req);
      if (body.paid === false) {
        if (billing.paidByInvoice(r.id))
          throw new HttpError(409, 'Esta cuota está pagada con los abonos de su cuenta de cobro. Para dejarla pendiente, quita el abono de la cuenta o desasóciala.');
        // Primero se quita el abono (y su ingreso del Gestor); si el Gestor falla, la cuota sigue pagada.
        const receipt = billing.receiptForPayment(r.id);
        if (receipt) await billing.deleteReceipt(receipt);
        sqlite.prepare('UPDATE payments SET paid = 0, paid_at = NULL, amount_cop = NULL, trm = NULL, updated_at = ? WHERE id = ?').run(now(), r.id);
      } else {
        const paidAt = optDate(body.paidAt) ?? todayBogota();
        let amountCop = r.amount;
        let trm: number | null = null;
        // Vía ARQ (solo cuotas en USD): la cuota queda pagada completa; el neto queda en tu saldo de ARQ y su ingreso
        // va al Gestor cuando lo pases a pesos (Facturación → Saldo en ARQ). Mientras, los pesos son un estimado.
        const arq = r.currency === 'USD' && body.method === ARQ;
        let via: { method: string; notes: string; arqUsd: number | null } = { method: 'Transferencia', notes: '', arqUsd: null };
        if (arq) {
          const net = Math.round(Number(body.receivedUsd) * 100) / 100;
          if (!(net > 0 && net <= r.amount)) throw new HttpError(400, `Escribe cuántos dólares entraron a ARQ (entre 0 y ${usd(r.amount)}).`);
          const fee = Math.round((r.amount - net) * 100) / 100;
          const est = await billing.arqEstimate(net, paidAt, r.project_id);
          amountCop = est.cop;
          trm = est.trm;
          via = { method: ARQ, notes: `Recibido en ARQ: ${usd(net)}${fee > 0 ? ` (comisión ARQ ${usd(fee)})` : ''}`, arqUsd: net };
        } else if (r.currency === 'USD') {
          trm = Number(body.trm) > 0 ? Number(body.trm) : await trmForProject(r.project_id, paidAt);
          const given = Number(body.amountCop);
          amountCop = given > 0 ? Math.round(given * 100) / 100 : trm ? Math.round(r.amount * trm) : 0;
          if (!amountCop) throw new HttpError(400, 'No se pudo obtener la TRM. Escribe cuántos pesos recibiste.');
        }
        sqlite
          .prepare('UPDATE payments SET paid = 1, paid_at = ?, amount_cop = ?, trm = ?, updated_at = ? WHERE id = ?')
          .run(paidAt, amountCop, trm, now(), r.id);
        json(res, 200, view(await syncPaid(get(r.id)!, via), v));
        return true;
      }
      json(res, 200, view(await syncPaid(get(r.id)!), v));
      return true;
    }

    // Pago conjunto: varias cuotas pagadas con una sola transferencia. El valor recibido se reparte entre ellas
    // (en proporción a lo que vale cada una) y al Gestor va un solo ingreso por el total.
    case 'POST projects/:id/payments/together': {
      requireOwner(v);
      const project = visibleProject(id, v);
      const body = await readJson(req);
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number))];
      const rows = ids.map((pid) => get(pid)).filter((r): r is Row => !!r && r.project_id === project.id);
      if (rows.length < 2) throw new HttpError(400, 'Elige al menos dos cuotas.');
      if (rows.some((r) => r.paid)) throw new HttpError(400, 'Elige solo cuotas pendientes (las pagadas se unen con «Unir en el Gestor»).');
      const paidAt = optDate(body.paidAt) ?? todayBogota();
      const usd = rows.some((r) => r.currency === 'USD');
      const trm = usd ? (Number(body.trm) > 0 ? Number(body.trm) : await trmForProject(project.id, paidAt)) : null;
      if (usd && !trm) throw new HttpError(400, 'No se pudo obtener la TRM: escríbela.');
      // Lo que vale cada cuota en pesos, para repartir el total en proporción.
      const weights = rows.map((r) => (r.currency === 'USD' ? r.amount * trm! : r.amount));
      const expected = weights.reduce((n, w) => n + w, 0);
      const total = Number(body.totalCop) > 0 ? Math.round(Number(body.totalCop) * 100) / 100 : Math.round(expected);
      let left = total;
      const shares = rows.map((_, i) => {
        if (i === rows.length - 1) return Math.round(left * 100) / 100; // el último se lleva el ajuste del redondeo
        const share = Math.round((total * weights[i]) / expected);
        left -= share;
        return share;
      });
      const receipts: number[] = [];
      for (const [i, r] of rows.entries()) {
        sqlite
          .prepare('UPDATE payments SET paid = 1, paid_at = ?, amount_cop = ?, trm = ?, updated_at = ? WHERE id = ?')
          .run(paidAt, shares[i], r.currency === 'USD' ? trm : null, now(), r.id);
        await syncPaid(get(r.id)!, { sync: false });
        receipts.push(billing.receiptForPayment(r.id)!.id);
      }
      await billing.groupReceipts(receipts, { date: paidAt, description: str(body.description, 300) });
      json(res, 200, { payments: listFor(project.id).map((r) => view(r, v)), total, shares: rows.map((r, i) => ({ id: r.id, amountCop: shares[i] })) });
      return true;
    }

    case 'POST payments/:id/sync': {
      requireOwner(v);
      json(res, 200, view(await syncPaid(visiblePayment(id, v)), v));
      return true;
    }

    case 'DELETE payments/:id': {
      requireOwner(v);
      const r = visiblePayment(id, v);
      // Primero se quita su abono (y el ingreso del Gestor); si falla, la cuota se queda para no dejar un ingreso huérfano.
      const receipt = billing.receiptForPayment(r.id);
      if (receipt) await billing.deleteReceipt(receipt);
      sqlite.prepare('DELETE FROM payments WHERE id = ?').run(r.id);
      json(res, 200, { ok: true });
      return true;
    }

  }
  return false;
}

// Cuotas cuya cuenta de cobro ya estaba pagada antes de este cambio.
billing.reconcileInvoicePayments();
