import type { IncomingMessage, ServerResponse } from 'node:http';
import { PARTNERS_URL } from '../config.ts';
import { db as sqlite } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
import { brandedMessage } from '../mail.ts';
import type { Viewer } from './auth.ts';
import { getInvoice, invoiceSummary, nextNumber, payUrl, receiptSavedHooks, saveInvoice } from './billing.ts';
import { requireOwner } from './common.ts';
import * as db from './db.ts';
import { todayBogota } from './finance.ts';
import { agencyBill, agencyOf, nexobotConfigured, setSuspension } from './nexobot.ts';
import { notify } from './notify.ts';

/**
 * Cobro mensual de Nexo Bot a las agencias. El día de corte, por cada cliente ligado a una agencia de Nexo Bot, Partners
 * pide a Nexo Bot el detalle del mes (cuota, clientes en vivo a precio mayorista, proporcionales de las salidas en vivo
 * y conversaciones adicionales) y crea la cuenta de cobro consolidada. Te avisa para que la revises y la envíes (el PDF
 * sale del navegador). Si vence sin pagarse, le recuerda a la agencia y, a los días de suspensión, te avisa o la
 * suspende en Nexo Bot; cuando la paga, se reactiva sola.
 */

export interface NexoBillingSettings {
  /** Generar la cuenta de cobro sola cada mes. */
  enabled: boolean;
  /** Día del mes en que se genera (1–28). */
  cutDay: number;
  /** Días para pagar desde la fecha de la cuenta. */
  dueDays: number;
  /** Recordatorios a la agencia: días después del vencimiento. */
  remindDays: number[];
  /** Días de atraso para suspender. */
  suspendDays: number;
  /** true = suspende sola en Nexo Bot; false = solo te avisa para que decidas. */
  autoSuspend: boolean;
}

const DEFAULTS: NexoBillingSettings = { enabled: true, cutDay: 1, dueDays: 5, remindDays: [1, 5], suspendDays: 15, autoSuspend: false };

export function getSettings(): NexoBillingSettings {
  return { ...DEFAULTS, ...(db.getSetting<Partial<NexoBillingSettings>>('nexobot_billing') ?? {}) };
}

function saveSettings(b: Record<string, unknown>): NexoBillingSettings {
  const cur = getSettings();
  const int = (v: unknown, min: number, max: number, def: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  const next: NexoBillingSettings = {
    enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
    cutDay: int(b.cutDay ?? cur.cutDay, 1, 28, cur.cutDay),
    dueDays: int(b.dueDays ?? cur.dueDays, 0, 60, cur.dueDays),
    remindDays: Array.isArray(b.remindDays)
      ? [...new Set(b.remindDays.map((x) => int(x, 0, 90, -1)).filter((x) => x >= 0))].sort((x, y) => x - y).slice(0, 5)
      : cur.remindDays,
    suspendDays: int(b.suspendDays ?? cur.suspendDays, 1, 120, cur.suspendDays),
    autoSuspend: typeof b.autoSuspend === 'boolean' ? b.autoSuspend : cur.autoSuspend,
  };
  db.setSetting('nexobot_billing', next);
  return next;
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS nexobot_invoices (
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    period TEXT NOT NULL,
    invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
    error TEXT,
    reminders TEXT NOT NULL DEFAULT '[]',
    suspended_at TEXT,
    reactivated_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (client_id, period)
  );
`);

interface Row {
  client_id: number;
  period: string;
  invoice_id: number | null;
  error: string | null;
  reminders: string;
  suspended_at: string | null;
  reactivated_at: string | null;
  created_at: string;
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const monthName = (period: string) => `${MONTHS[Number(period.slice(5, 7)) - 1]} de ${period.slice(0, 4)}`;
const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
const cop = (n: number) => `$${Math.round(n).toLocaleString('es-CO')}`;

const rowOf = (clientId: number, period: string) =>
  sqlite.prepare('SELECT * FROM nexobot_invoices WHERE client_id = ? AND period = ?').get(clientId, period) as unknown as Row | undefined;
const linkedClients = () => sqlite.prepare("SELECT id, name FROM clients WHERE nexobot_agency_id IS NOT NULL AND nexobot_agency_id != ''").all() as { id: number; name: string }[];

/** El estado de la cuenta de cobro: pagada, anulada, vencida y cuántos días. */
function stateOf(r: Row) {
  const inv = r.invoice_id ? getInvoice(r.invoice_id) : undefined;
  if (!inv) return null;
  const s = invoiceSummary(inv);
  const today = todayBogota();
  const overdue = !s.paid && inv.status !== 'anulada' && inv.due_date && inv.due_date < today ? daysBetween(inv.due_date, today) : 0;
  return { inv, s, overdue };
}

// ───────── Generar ─────────

/** Crea la cuenta de cobro de Nexo Bot del mes para la agencia (una por mes). */
export async function generate(clientId: number, period: string, by: 'auto' | 'manual'): Promise<number | null> {
  const client = db.getClient(clientId);
  const agencyId = agencyOf(clientId);
  if (!client || !agencyId) throw new HttpError(400, 'Este cliente no está ligado a una agencia de Nexo Bot.');
  const existing = rowOf(clientId, period);
  if (existing?.invoice_id && getInvoice(existing.invoice_id)) throw new HttpError(409, `Ya está la cuenta de cobro de Nexo Bot de ${monthName(period)}.`);
  const bill = await agencyBill(agencyId, period);
  const items = bill.lines.filter((l) => l.quantity > 0 && l.unitPrice >= 0).map((l) => ({ description: l.description, quantity: l.quantity, unit: '', unitPrice: l.unitPrice }));
  const ts = new Date().toISOString();
  if (!items.length || bill.total <= 0) {
    // Nada que cobrar (p. ej. todos en implementación): queda registrado para no volver a intentarlo cada hora.
    sqlite
      .prepare('INSERT OR REPLACE INTO nexobot_invoices (client_id, period, invoice_id, error, created_at) VALUES (?, ?, NULL, ?, ?)')
      .run(clientId, period, 'Sin nada que cobrar este mes', ts);
    return null;
  }
  const s = getSettings();
  const date = todayBogota();
  const inv = saveInvoice({
    clientId,
    projectId: null,
    number: nextNumber(),
    date,
    dueDate: addDays(date, s.dueDays),
    currency: 'COP',
    exchangeRate: null,
    notes: `Nexo Bot · ${monthName(period)} · nivel ${bill.agency.tierLabel} (${bill.agency.discount}% de descuento sobre la lista). Mensualidades por anticipado; proporcionales y conversaciones adicionales del mes anterior.`,
    items,
  });
  sqlite
    .prepare('INSERT OR REPLACE INTO nexobot_invoices (client_id, period, invoice_id, error, reminders, created_at) VALUES (?, ?, ?, NULL, ?, ?)')
    .run(clientId, period, inv.id, '[]', ts);
  notify('proposal_approved', {
    actor: null,
    projectId: null,
    title: `Cuenta de cobro de Nexo Bot lista: ${client.name} · ${monthName(period)}`,
    body: `${cop(inv.total_cop)} · ${bill.clients.billed} ${bill.clients.billed === 1 ? 'cliente' : 'clientes'} en vivo${bill.clients.prorated ? `, ${bill.clients.prorated} proporcional` : ''}. ${by === 'auto' ? 'Revísala y envíala.' : ''}`.trim(),
    path: `/cuentas-de-cobro/${inv.id}`,
  });
  return inv.id;
}

// ───────── Recordatorios, suspensión y reactivación ─────────

async function remind(r: Row, st: NonNullable<ReturnType<typeof stateOf>>) {
  const client = db.getClient(r.client_id)!;
  const to = db.invoiceEmails(r.client_id);
  if (!to.length || !google.connectionStatus().connected) return false;
  const pay = payUrl(st.inv);
  const s = getSettings();
  const left = s.suspendDays - st.overdue;
  await google.sendMail(
    brandedMessage({
      to: to.join(', '),
      subject: `Recordatorio: cuenta de cobro ${st.inv.number} de Nexo Bot vencida`,
      eyebrow: 'Nexo Bot · Cobro mensual',
      title: `Tu cuenta de cobro ${st.inv.number} está vencida`,
      body: [
        `Hola, ${client.contact_name ? client.contact_name.split(' ')[0] : client.name}:`,
        '',
        `La cuenta de cobro **${st.inv.number}** de Nexo Bot (${monthName(r.period)}) por **${cop(st.inv.total_cop - st.s.applied)}** venció el ${st.inv.due_date} y lleva ${st.overdue} ${st.overdue === 1 ? 'día' : 'días'} sin pagarse.`,
        '',
        left > 0
          ? `Si no recibimos el pago en los próximos ${left} ${left === 1 ? 'día' : 'días'}, el servicio de tu agencia y de tus clientes en Nexo Bot puede quedar en pausa.`
          : 'El servicio de tu agencia y de tus clientes en Nexo Bot puede quedar en pausa hasta que se registre el pago.',
        '',
        'Si ya pagaste, responde este correo con el comprobante y lo aplicamos.',
      ].join('\n'),
      cta: pay ? { label: 'Pagar en línea', url: pay } : { label: 'Ver la cuenta de cobro', url: `${PARTNERS_URL}/cuentas-de-cobro/${st.inv.id}` },
    }),
  );
  return true;
}

async function suspend(r: Row, agencyId: string, reason: string) {
  await setSuspension(agencyId, true, reason);
  sqlite.prepare('UPDATE nexobot_invoices SET suspended_at = ?, reactivated_at = NULL WHERE client_id = ? AND period = ?').run(new Date().toISOString(), r.client_id, r.period);
}

/** Revisa las cuentas de Nexo Bot: recordatorios, suspensión y reactivación al pagar. */
async function followUp(): Promise<void> {
  const s = getSettings();
  const rows = sqlite.prepare('SELECT * FROM nexobot_invoices WHERE invoice_id IS NOT NULL').all() as unknown as Row[];
  for (const r of rows) {
    const agencyId = agencyOf(r.client_id);
    const client = db.getClient(r.client_id);
    const st = stateOf(r);
    if (!agencyId || !client || !st) continue;
    const done = new Set<string>(JSON.parse(r.reminders || '[]') as string[]);
    const mark = (k: string) => {
      done.add(k);
      sqlite.prepare('UPDATE nexobot_invoices SET reminders = ? WHERE client_id = ? AND period = ?').run(JSON.stringify([...done]), r.client_id, r.period);
    };

    // Pagada (o anulada) y suspendida por esta cuenta: se reactiva si no le queda otra cuenta de Nexo Bot en mora.
    if (r.suspended_at && !r.reactivated_at && (st.s.paid || st.inv.status === 'anulada')) {
      const other = rows.some((o) => o.client_id === r.client_id && o.period !== r.period && (stateOf(o)?.overdue ?? 0) >= s.suspendDays);
      if (!other) {
        await setSuspension(agencyId, false);
        sqlite.prepare('UPDATE nexobot_invoices SET reactivated_at = ? WHERE client_id = ? AND period = ?').run(new Date().toISOString(), r.client_id, r.period);
        notify('proposal_approved', {
          actor: null,
          projectId: null,
          title: `Nexo Bot: ${client.name} reactivada`,
          body: `Se registró el pago de la cuenta ${st.inv.number}: la agencia y sus clientes vuelven a funcionar.`,
          path: `/clientes/${r.client_id}`,
        });
      }
      continue;
    }
    // Solo se recuerda lo que ya se le envió y sigue sin pagarse.
    if (!st.overdue || !st.inv.sent_at) continue;

    // Un solo recordatorio aunque se hayan cumplido varios días a la vez (p. ej. si el servidor estuvo apagado).
    const due = s.remindDays.filter((d) => st.overdue >= d && !done.has(`r${d}`));
    if (due.length) {
      for (const d of due) mark(`r${d}`);
      const sent = await remind(r, st).catch((err) => (console.warn('Recordatorio de Nexo Bot:', err), false));
      notify('proposal_approved', {
        actor: null,
        projectId: null,
        title: `Nexo Bot: ${client.name} lleva ${st.overdue} ${st.overdue === 1 ? 'día' : 'días'} de atraso`,
        body: `Cuenta ${st.inv.number} (${monthName(r.period)}). ${sent ? 'Se le envió un recordatorio por correo.' : 'No se pudo enviar el recordatorio (sin correo o sin Google conectado).'}`,
        path: `/cuentas-de-cobro/${st.inv.id}`,
      });
    }

    if (st.overdue >= s.suspendDays && !r.suspended_at && !done.has('s')) {
      mark('s');
      if (s.autoSuspend) {
        try {
          await suspend(r, agencyId, `Cuenta de cobro ${st.inv.number} con ${st.overdue} días de atraso`);
          notify('proposal_approved', {
            actor: null,
            projectId: null,
            title: `Nexo Bot: ${client.name} suspendida por falta de pago`,
            body: `La cuenta ${st.inv.number} lleva ${st.overdue} días de atraso. Se reactiva sola cuando registres el pago.`,
            path: `/clientes/${r.client_id}`,
          });
        } catch (err) {
          notify('proposal_approved', {
            actor: null,
            projectId: null,
            title: `Nexo Bot: no se pudo suspender a ${client.name}`,
            body: (err as Error).message,
            path: `/clientes/${r.client_id}`,
          });
        }
      } else {
        notify('proposal_approved', {
          actor: null,
          projectId: null,
          title: `Nexo Bot: ${client.name} lleva ${st.overdue} días de atraso`,
          body: `La cuenta ${st.inv.number} sigue sin pagarse. Si quieres, suspende la agencia en Nexo Bot desde su ficha.`,
          path: `/clientes/${r.client_id}`,
        });
      }
    }
  }
}

let running = false;
/** Cada hora: genera las cuentas del mes (desde el día de corte) y hace el seguimiento de las vencidas. */
export async function tick(): Promise<void> {
  if (running || !nexobotConfigured()) return;
  running = true;
  try {
    const s = getSettings();
    const today = todayBogota();
    const period = today.slice(0, 7);
    if (s.enabled && Number(today.slice(8, 10)) >= s.cutDay) {
      for (const c of linkedClients()) {
        if (rowOf(c.id, period)) continue;
        try {
          await generate(c.id, period, 'auto');
        } catch (err) {
          const message = (err as Error).message;
          sqlite
            .prepare('INSERT OR REPLACE INTO nexobot_invoices (client_id, period, invoice_id, error, created_at) VALUES (?, ?, NULL, ?, ?)')
            .run(c.id, period, message, new Date().toISOString());
          notify('proposal_approved', {
            actor: null,
            projectId: null,
            title: `No se pudo generar el cobro de Nexo Bot de ${c.name}`,
            body: `${message} Genéralo desde la ficha del cliente.`,
            path: `/clientes/${c.id}`,
          });
        }
      }
    }
    await followUp();
  } finally {
    running = false;
  }
}

export function startNexoBilling(): void {
  // Al registrar un abono de una agencia, revisa enseguida si ya se puede reactivar (sin esperar a la hora).
  receiptSavedHooks.push((clientId) => {
    if (agencyOf(clientId)) setTimeout(() => void tick().catch((err) => console.warn('Cobro de Nexo Bot:', err.message)), 2_000).unref();
  });
  setTimeout(() => void tick().catch((err) => console.warn('Cobro de Nexo Bot:', err.message)), 90_000).unref();
  setInterval(() => void tick().catch((err) => console.warn('Cobro de Nexo Bot:', err.message)), 60 * 60_000).unref();
}

// ───────── Rutas ─────────

function history(clientId: number) {
  const rows = sqlite.prepare('SELECT * FROM nexobot_invoices WHERE client_id = ? ORDER BY period DESC LIMIT 24').all(clientId) as unknown as Row[];
  return rows.map((r) => {
    const st = stateOf(r);
    return {
      period: r.period,
      periodName: monthName(r.period),
      error: r.invoice_id ? null : r.error,
      invoice: st
        ? {
            id: st.inv.id,
            number: st.inv.number,
            totalCop: st.inv.total_cop,
            dueDate: st.inv.due_date,
            sentAt: st.inv.sent_at,
            paid: st.s.paid,
            cancelled: st.inv.status === 'anulada',
            overdue: st.overdue,
          }
        : null,
      suspendedAt: r.suspended_at,
      reactivatedAt: r.reactivated_at,
    };
  });
}

export async function handleNexoBilling(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer, url: URL): Promise<boolean> {
  if (!route.includes('nexobot')) return false;
  switch (route) {
    case 'GET nexobot/billing-settings':
      requireOwner(v);
      return json(res, 200, getSettings()), true;

    case 'PUT nexobot/billing-settings':
      requireOwner(v);
      return json(res, 200, saveSettings(await readJson(req))), true;

    case 'GET clients/:id/nexobot/billing': {
      requireOwner(v);
      const agencyId = agencyOf(id);
      const period = todayBogota().slice(0, 7);
      return json(res, 200, { settings: getSettings(), period, periodName: monthName(period), history: agencyId ? history(id) : [] }), true;
    }

    // Lo que se cobraría este mes (o el que se pida), sin crear nada.
    case 'GET clients/:id/nexobot/billing/preview': {
      requireOwner(v);
      const agencyId = agencyOf(id);
      if (!agencyId) throw new HttpError(400, 'Este cliente no está ligado a una agencia de Nexo Bot.');
      const period = /^\d{4}-\d{2}$/.test(url.searchParams.get('period') ?? '') ? url.searchParams.get('period')! : todayBogota().slice(0, 7);
      return json(res, 200, await agencyBill(agencyId, period)), true;
    }

    case 'POST clients/:id/nexobot/billing': {
      requireOwner(v);
      const body = await readJson(req);
      const period = /^\d{4}-\d{2}$/.test(String(body.period ?? '')) ? String(body.period) : todayBogota().slice(0, 7);
      const row = rowOf(id, period);
      if (row && !row.invoice_id) sqlite.prepare('DELETE FROM nexobot_invoices WHERE client_id = ? AND period = ?').run(id, period);
      const invoiceId = await generate(id, period, 'manual');
      if (!invoiceId) throw new HttpError(409, `No hay nada que cobrar en ${monthName(period)}: no tiene clientes en vivo ni cuota.`);
      return json(res, 201, { invoiceId }), true;
    }

    // Suspender o reactivar la agencia en Nexo Bot a mano.
    case 'POST clients/:id/nexobot/suspension': {
      requireOwner(v);
      const agencyId = agencyOf(id);
      if (!agencyId) throw new HttpError(400, 'Este cliente no está ligado a una agencia de Nexo Bot.');
      const body = await readJson(req);
      const r = await setSuspension(agencyId, body.suspend === true, body.suspend === true ? 'Falta de pago (desde Partners)' : undefined);
      const latest = sqlite.prepare('SELECT period FROM nexobot_invoices WHERE client_id = ? AND invoice_id IS NOT NULL ORDER BY period DESC LIMIT 1').get(id) as { period: string } | undefined;
      if (latest) {
        if (body.suspend === true) sqlite.prepare('UPDATE nexobot_invoices SET suspended_at = ?, reactivated_at = NULL WHERE client_id = ? AND period = ?').run(new Date().toISOString(), id, latest.period);
        else sqlite.prepare('UPDATE nexobot_invoices SET reactivated_at = ? WHERE client_id = ? AND suspended_at IS NOT NULL AND reactivated_at IS NULL').run(new Date().toISOString(), id);
      }
      return json(res, 200, r), true;
    }
  }
  return false;
}
