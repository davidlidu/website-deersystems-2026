import type { IncomingMessage, ServerResponse } from 'node:http';
import { db as sqlite, getProposal } from '../db.ts';
import { HttpError, json, readJson } from '../http.ts';
import type { Viewer } from './auth.ts';
import { actor, requireOwner, str } from './common.ts';
import * as db from './db.ts';
import { notify } from './notify.ts';
import { parseAds, type NexoAds } from './adEvidence.ts';
import { waiveImplementation } from './adWaiver.ts';

/**
 * Nexo Bot (app.nxobot.com) para agencias. Una propuesta de una plantilla con «plan de Nexo Bot» va a la agencia con
 * su cliente final. Cuando la agencia la aprueba desde el enlace, Partners crea ese cliente dentro de la agencia en
 * Nexo Bot, en implementación (no se le cobra todavía). El proyecto lleva el cronograma de configuración y, en la
 * salida en vivo, Partners avisa a Nexo Bot para que el cliente entre al cobro mensual de la agencia.
 *
 * Variables: NEXOBOT_URL (por defecto https://app.nxobot.com) y NEXOBOT_API_KEY (la PARTNERS_API_KEY de Nexo Bot).
 */

export type NexobotPlan = 'starter' | 'premium' | 'advance';
export const NEXOBOT_PLANS: Record<NexobotPlan, string> = { starter: 'Starter', premium: 'Premium', advance: 'Advance' };
export const isPlan = (v: unknown): v is NexobotPlan => typeof v === 'string' && v in NEXOBOT_PLANS;

const BASE = (process.env.NEXOBOT_URL || 'https://app.nxobot.com').replace(/\/+$/, '');
const KEY = (process.env.NEXOBOT_API_KEY ?? '').trim();
export const nexobotConfigured = () => !!KEY;

// ───────── Columnas ─────────

function addColumn(table: string, column: string, definition: string): void {
  const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  // Sin columnas = la tabla aún no existe (en una base nueva, approvals.ts la crea después de importar este módulo).
  if (cols.length && !cols.some((c) => c.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
/** Agrega las columnas de Nexo Bot. approvals.ts la vuelve a llamar tras crear proposal_approvals. */
export function ensureNexoColumns(): void {
  // El cliente de Partners que es una agencia en Nexo Bot.
  addColumn('clients', 'nexobot_agency_id', 'TEXT');
  // Lo que activa la aprobación: plan y cliente final; y el cliente creado en Nexo Bot (o por qué no se pudo).
  for (const t of ['proposal_approvals', 'projects']) {
    addColumn(t, 'nexobot_plan', 'TEXT');
    addColumn(t, 'nexobot_end_client', 'TEXT');
    addColumn(t, 'nexobot_client_id', 'TEXT');
    addColumn(t, 'nexobot_error', 'TEXT');
  }
  addColumn('projects', 'nexobot_live_at', 'TEXT');
  // Condiciones negociadas en la propuesta (JSON): mensualidad pactada y permanencia.
  addColumn('proposal_approvals', 'nexobot_terms', 'TEXT');
  addColumn('projects', 'nexobot_terms', 'TEXT');
  // El cliente final llega por pauta de la agencia (JSON): evidencia y estado de la revisión en Nexo Bot.
  addColumn('proposal_approvals', 'nexobot_ads', 'TEXT');
  addColumn('projects', 'nexobot_ads', 'TEXT');
}
ensureNexoColumns();

/** Condiciones negociadas con la agencia para este cliente final. */
export interface NexoTerms {
  /** Mensualidad pactada (COP); null = precio mayorista de su nivel. */
  monthlyPrice: number | null;
  /** Permanencia mínima en meses desde la salida en vivo (0 = sin permanencia). */
  commitmentMonths: number;
}
const COMMITMENTS = [0, 3, 6, 12];
function readTerms(raw: unknown): NexoTerms | null {
  let r: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      r = JSON.parse(raw);
    } catch {
      r = null;
    }
  } else if (raw && typeof raw === 'object') r = raw as Record<string, unknown>;
  if (!r) return null;
  const rawPrice = r.monthlyPrice;
  const price = rawPrice === null || rawPrice === undefined || rawPrice === '' ? NaN : Number(rawPrice);
  const months = Number(r.commitmentMonths);
  const t = {
    monthlyPrice: Number.isFinite(price) && price >= 0 ? Math.round(price) : null,
    commitmentMonths: COMMITMENTS.includes(months) ? months : 0,
  };
  return t.monthlyPrice === null && !t.commitmentMonths ? null : t;
}

/** « · $350.000/mes pactado · permanencia 6 meses» para avisos. */
function termsText(t: NexoTerms | null): string {
  if (!t) return '';
  return [t.monthlyPrice !== null ? ` · $${t.monthlyPrice.toLocaleString('es-CO')}/mes pactado` : '', t.commitmentMonths ? ` · permanencia ${t.commitmentMonths} meses` : ''].join('');
}

interface NexoFields {
  nexobot_terms: string | null;
  nexobot_ads: string | null;
  nexobot_plan: string | null;
  nexobot_end_client: string | null;
  nexobot_client_id: string | null;
  nexobot_error: string | null;
}

// ───────── API de Nexo Bot ─────────

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  if (!KEY) throw new HttpError(503, 'Falta configurar NEXOBOT_API_KEY en Partners (la misma PARTNERS_API_KEY de Nexo Bot).');
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/partners${path}`, {
      method,
      headers: { Authorization: `Bearer ${KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'No se pudo conectar con Nexo Bot. Intenta de nuevo en un momento.');
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status === 401 ? 502 : res.status >= 500 ? 502 : res.status, `Nexo Bot: ${data.error ?? `error ${res.status}`}`);
  return data;
}

export interface NexoAgency {
  id: string;
  name: string;
  tier: string;
  tierLabel?: string;
  status: string;
  /** Lo que la agencia paga hoy por cada plan (su nivel y sus condiciones). */
  prices?: Record<NexobotPlan, number>;
}

export const listAgencies = async () => (await call<{ agencies: NexoAgency[] }>('GET', '/agencies')).agencies;

/** Detalle del cobro mensual de la agencia (lo calcula Nexo Bot con su nivel, descuentos y clientes en vivo). */
export interface AgencyBill {
  agency: { id: string; name: string; tier: string; tierLabel: string; status: string; discount: number; suspendedByPartners: boolean };
  period: string;
  clients: { billed: number; prorated: number; implementing: number };
  lines: { description: string; quantity: number; unitPrice: number; clientId?: string }[];
  total: number;
}
export const agencyBill = (agencyId: string, period: string) =>
  call<AgencyBill>('GET', `/agencies/${encodeURIComponent(agencyId)}/billing?period=${encodeURIComponent(period)}`);

/** Suspende (o reactiva) la agencia y sus clientes en Nexo Bot por falta de pago. */
export const setSuspension = (agencyId: string, suspend: boolean, reason?: string) =>
  call<{ status: string; clients: number; already: boolean }>('POST', `/agencies/${encodeURIComponent(agencyId)}/suspension`, { suspend, reason });

export const agencyOf = (clientId: number | null | undefined) =>
  clientId ? ((sqlite.prepare('SELECT nexobot_agency_id AS id FROM clients WHERE id = ?').get(clientId) as { id: string | null } | undefined)?.id ?? null) : null;

// ───────── Al aprobar ─────────

/** Lo que pide la propuesta (meta.aprobacion.nexobot): el plan y el cliente final. */
export function readRequest(raw: unknown): { plan: NexobotPlan; endClient: string; terms: NexoTerms | null } | null {
  const r = (raw && typeof raw === 'object' ? raw : null) as { plan?: unknown; endClient?: unknown; price?: unknown; commitmentMonths?: unknown } | null;
  if (!r || !isPlan(r.plan)) return null;
  return { plan: r.plan, endClient: str(r.endClient, 80), terms: readTerms({ monthlyPrice: r.price, commitmentMonths: r.commitmentMonths }) };
}

const approvalFields = (id: number) =>
  sqlite.prepare('SELECT nexobot_plan, nexobot_end_client, nexobot_client_id, nexobot_error, nexobot_terms, nexobot_ads FROM proposal_approvals WHERE id = ?').get(id) as unknown as
    | NexoFields
    | undefined;
const setApprovalFields = (id: number, f: Partial<NexoFields>) => {
  for (const [k, v] of Object.entries(f)) sqlite.prepare(`UPDATE proposal_approvals SET ${k} = ? WHERE id = ?`).run(v ?? null, id);
};

/** Crea el cliente final en Nexo Bot (en implementación). Si falla, queda el motivo para reintentar. */
/** Lo que Nexo Bot responde sobre la pauta del cliente. */
interface NexoAdSummary {
  status: 'pending' | 'approved' | 'rejected';
  reviewNote: string | null;
}
const withStatus = (ads: NexoAds | null, s: NexoAdSummary | null | undefined): NexoAds | null =>
  ads ? { ...ads, status: s?.status ?? ads.status ?? null, reviewNote: s?.reviewNote ?? ads.reviewNote ?? null } : null;

async function createClient(ref: string, partnersClientId: number | null, plan: NexobotPlan, endClient: string, terms: NexoTerms | null, ads: NexoAds | null) {
  const agencyId = agencyOf(partnersClientId);
  if (!agencyId) {
    const name = partnersClientId ? db.getClient(partnersClientId)?.name : null;
    throw new HttpError(
      409,
      name
        ? `${name} no está ligado a una agencia de Nexo Bot: lígalo en Clientes → ${name} y reintenta.`
        : 'La propuesta no tiene un cliente (la agencia) asignado: asígnaselo y reintenta.',
    );
  }
  if (endClient.length < 2) throw new HttpError(400, 'Falta el nombre del cliente final.');
  return call<{ id: string; name: string; agency: string; created: boolean; adCampaign?: NexoAdSummary | null }>('POST', '/clients', {
    agencyId,
    name: endClient,
    plan,
    ref,
    monthlyPrice: terms?.monthlyPrice ?? null,
    commitmentMonths: terms?.commitmentMonths ?? 0,
    // Pauta: sin implementación, primer mes a la mitad y 3 meses de permanencia, cuando DeerSystems aprueba la evidencia.
    fromAds: ads ? { evidence: ads.evidence, note: ads.note, implementedByDeer: ads.implementedByDeer } : null,
  });
}

/** La agencia aprobó: si la propuesta activa un plan de Nexo Bot, se crea el cliente final. Nunca rompe la aprobación. */
export async function provisionApproval(approvalId: number, request: { plan: NexobotPlan; endClient: string; terms: NexoTerms | null } | null, newAds?: NexoAds | null): Promise<void> {
  const a = sqlite.prepare('SELECT proposal_id, client_id FROM proposal_approvals WHERE id = ?').get(approvalId) as
    | { proposal_id: number; client_id: number | null }
    | undefined;
  if (!a) return;
  const current = approvalFields(approvalId);
  const plan = request?.plan ?? (isPlan(current?.nexobot_plan) ? current.nexobot_plan : null);
  if (!plan) return;
  const endClient = request?.endClient || current?.nexobot_end_client || '';
  const terms = request ? request.terms : readTerms(current?.nexobot_terms);
  const ads = newAds ?? parseAds(current?.nexobot_ads);
  setApprovalFields(approvalId, { nexobot_plan: plan, nexobot_end_client: endClient, nexobot_terms: terms ? JSON.stringify(terms) : null, nexobot_ads: ads ? JSON.stringify(ads) : null });
  const proposal = getProposal(a.proposal_id);
  const title = proposal?.title || proposal?.slug || 'la propuesta';
  try {
    const r = await createClient(`partners-aprobacion-${approvalId}`, a.client_id, plan, endClient, terms, ads);
    const adsNow = withStatus(ads, r.adCampaign);
    setApprovalFields(approvalId, { nexobot_client_id: r.id, nexobot_error: null, nexobot_ads: adsNow ? JSON.stringify(adsNow) : null });
    // Si el proyecto ya se creó, queda ligado también.
    sqlite
      .prepare('UPDATE projects SET nexobot_client_id = ?, nexobot_error = NULL, nexobot_ads = ? WHERE id = (SELECT project_id FROM proposal_approvals WHERE id = ?)')
      .run(r.id, adsNow ? JSON.stringify(adsNow) : null, approvalId);
    notify('proposal_approved', {
      actor: null,
      projectId: null,
      title: `Nexo Bot: ${r.name} quedó creado en ${r.agency}`,
      body: `Plan ${NEXOBOT_PLANS[plan]}${termsText(terms)}, en implementación: no se cobra hasta la salida en vivo.${ads ? ' Viene de pauta: revisa la evidencia en Nexo Bot; si la apruebas, Partners anula sola la implementación pendiente del proyecto.' : ''}`,
      path: `/propuestas/${a.proposal_id}/aprobar?aprobacion=${approvalId}`,
    });
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'Error inesperado al crear el cliente en Nexo Bot.';
    if (!(err instanceof HttpError)) console.error(err);
    setApprovalFields(approvalId, { nexobot_error: message });
    notify('proposal_approved', {
      actor: null,
      projectId: null,
      title: `Nexo Bot: no se pudo crear el cliente de «${title}»`,
      body: `${message} Reintenta desde la aprobación.`,
      path: `/propuestas/${a.proposal_id}/aprobar?aprobacion=${approvalId}`,
    });
  }
}

/** Al crear el proyecto desde la aprobación: hereda el plan, el cliente final y el cliente de Nexo Bot. */
export function linkProject(approvalId: number, projectId: number): void {
  const f = approvalFields(approvalId);
  if (!f?.nexobot_plan) return;
  const p = projectFields(projectId);
  if (p?.nexobot_client_id) return;
  sqlite
    .prepare('UPDATE projects SET nexobot_plan = ?, nexobot_end_client = ?, nexobot_client_id = ?, nexobot_error = ?, nexobot_terms = ?, nexobot_ads = ? WHERE id = ?')
    .run(f.nexobot_plan, f.nexobot_end_client, f.nexobot_client_id, f.nexobot_error, f.nexobot_terms, f.nexobot_ads, projectId);
  // La pauta pudo aprobarse antes de crear el proyecto: sus cuotas ya existen, así que se anula aquí.
  void waiveImplementation(projectId).catch((err) => console.warn('Pauta de Nexo Bot:', (err as Error).message));
}

/** Para la pantalla de la aprobación. */
export function approvalView(approvalId: number) {
  const f = approvalFields(approvalId);
  if (!f?.nexobot_plan) return null;
  return {
    plan: f.nexobot_plan,
    planName: NEXOBOT_PLANS[f.nexobot_plan as NexobotPlan] ?? f.nexobot_plan,
    endClient: f.nexobot_end_client ?? '',
    clientId: f.nexobot_client_id,
    error: f.nexobot_error,
    terms: readTerms(f.nexobot_terms),
    ads: parseAds(f.nexobot_ads),
  };
}

// ───────── Proyecto: salida en vivo ─────────

const projectFields = (id: number) =>
  sqlite.prepare('SELECT client_id, nexobot_plan, nexobot_end_client, nexobot_client_id, nexobot_error, nexobot_live_at, nexobot_terms, nexobot_ads FROM projects WHERE id = ?').get(id) as unknown as
    | (NexoFields & { client_id: number; nexobot_live_at: string | null })
    | undefined;

export function projectView(id: number) {
  const f = projectFields(id);
  if (!f?.nexobot_plan) return null;
  return {
    plan: f.nexobot_plan,
    planName: NEXOBOT_PLANS[f.nexobot_plan as NexobotPlan] ?? f.nexobot_plan,
    endClient: f.nexobot_end_client ?? '',
    clientId: f.nexobot_client_id,
    error: f.nexobot_error,
    liveAt: f.nexobot_live_at,
    terms: readTerms(f.nexobot_terms),
    ads: parseAds(f.nexobot_ads),
    url: f.nexobot_client_id ? BASE : null,
  };
}

async function createForProject(projectId: number): Promise<void> {
  const f = projectFields(projectId);
  if (!f?.nexobot_plan || f.nexobot_client_id) return;
  try {
    const ads = parseAds(f.nexobot_ads);
    const r = await createClient(`partners-proyecto-${projectId}`, f.client_id, f.nexobot_plan as NexobotPlan, f.nexobot_end_client ?? '', readTerms(f.nexobot_terms), ads);
    const adsNow = withStatus(ads, r.adCampaign);
    sqlite.prepare('UPDATE projects SET nexobot_client_id = ?, nexobot_error = NULL, nexobot_ads = ? WHERE id = ?').run(r.id, adsNow ? JSON.stringify(adsNow) : null, projectId);
  } catch (err) {
    sqlite.prepare('UPDATE projects SET nexobot_error = ? WHERE id = ?').run((err as Error).message, projectId);
    throw err;
  }
}

/** Trae de Nexo Bot el estado de la revisión de la pauta (en revisión, aprobada o rechazada). */
export async function refreshAds(projectId: number): Promise<void> {
  const f = projectFields(projectId);
  const ads = parseAds(f?.nexobot_ads);
  if (!f?.nexobot_client_id || !ads) return;
  const r = await call<{ adCampaign: NexoAdSummary | null }>('GET', `/clients/${encodeURIComponent(f.nexobot_client_id)}/ads`);
  const next = withStatus(ads, r.adCampaign);
  sqlite.prepare('UPDATE projects SET nexobot_ads = ? WHERE id = ?').run(next ? JSON.stringify(next) : null, projectId);
  await waiveImplementation(projectId);
}

/** Proyectos con la pauta en revisión (o aprobada y sin aplicar): se consulta Nexo Bot hasta que se resuelva. */
async function watchAds(): Promise<void> {
  const rows = sqlite
    .prepare(
      `SELECT id FROM projects WHERE nexobot_client_id IS NOT NULL AND nexobot_ads IS NOT NULL
         AND (COALESCE(json_extract(nexobot_ads, '$.status'), 'pending') = 'pending'
              OR (json_extract(nexobot_ads, '$.status') = 'approved' AND json_extract(nexobot_ads, '$.waivedAt') IS NULL))`,
    )
    .all() as { id: number }[];
  for (const { id } of rows) await refreshAds(id).catch((err) => console.warn('Pauta de Nexo Bot:', (err as Error).message));
}

/** Cada 10 minutos: cuando DeerSystems aprueba la pauta en Nexo Bot, Partners anula la implementación sin esperar a nadie. */
export function startAdsWatch(): void {
  if (!KEY) return;
  setTimeout(() => void watchAds(), 60_000).unref();
  setInterval(() => void watchAds(), 10 * 60_000).unref();
}

/** Salida en vivo: Nexo Bot empieza a cobrarle el cliente a la agencia. */
export async function goLive(projectId: number, by: { kind: string; name: string }): Promise<string> {
  const f = projectFields(projectId);
  if (!f?.nexobot_plan) throw new HttpError(400, 'Este proyecto no activa un plan de Nexo Bot.');
  if (f.nexobot_live_at) return f.nexobot_live_at;
  if (!f.nexobot_client_id) await createForProject(projectId);
  const id = projectFields(projectId)!.nexobot_client_id!;
  const r = await call<{ liveAt: string }>('POST', `/clients/${encodeURIComponent(id)}/live`);
  sqlite.prepare('UPDATE projects SET nexobot_live_at = ?, nexobot_error = NULL WHERE id = ?').run(r.liveAt, projectId);
  await refreshAds(projectId).catch(() => undefined);
  db.logActivity({ projectId, actorKind: by.kind, actorName: by.name, type: 'nexobot_live', data: { endClient: f.nexobot_end_client, plan: f.nexobot_plan } });
  notify('proposal_approved', {
    actor: null,
    projectId: null,
    title: `Nexo Bot: ${f.nexobot_end_client || 'el cliente'} salió en vivo`,
    body: `Desde hoy entra al cobro mensual de la agencia (plan ${NEXOBOT_PLANS[f.nexobot_plan as NexobotPlan] ?? f.nexobot_plan}).`,
    path: `/proyectos/${projectId}`,
  });
  return r.liveAt;
}

/** Completar la tarea de «Salida en vivo» del proyecto activa el cobro en Nexo Bot. */
const LIVE_TASK = /salida en vivo|salir en vivo|go[- ]?live/i;
db.taskCompletedHooks.push((taskId) => {
  const t = db.getTask(taskId);
  if (!t || !LIVE_TASK.test(t.title)) return;
  const f = projectFields(t.project_id);
  if (!f?.nexobot_plan || f.nexobot_live_at) return;
  goLive(t.project_id, { kind: 'system', name: 'Partners' }).catch((err) => {
    sqlite.prepare('UPDATE projects SET nexobot_error = ? WHERE id = ?').run(`Salida en vivo: ${(err as Error).message}`, t.project_id);
    notify('proposal_approved', {
      actor: null,
      projectId: null,
      title: `Nexo Bot: no se pudo activar ${f.nexobot_end_client || 'el cliente'}`,
      body: `${(err as Error).message} Ábrelo y usa «Salida en vivo».`,
      path: `/proyectos/${t.project_id}`,
    });
  });
});

// ───────── Rutas ─────────

export async function handleNexobot(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  if (!route.includes('nexobot')) return false;
  switch (route) {
    case 'GET nexobot/agencies':
      requireOwner(v);
      if (!nexobotConfigured()) return json(res, 200, { configured: false, agencies: [] }), true;
      return json(res, 200, { configured: true, agencies: await listAgencies() }), true;

    // Liga (o desliga) el cliente de Partners con su agencia en Nexo Bot.
    case 'PUT clients/:id/nexobot': {
      requireOwner(v);
      if (!db.getClient(id)) throw new HttpError(404, 'El cliente no existe.');
      const body = await readJson(req);
      const agencyId = str(body.agencyId, 80) || null;
      sqlite.prepare('UPDATE clients SET nexobot_agency_id = ? WHERE id = ?').run(agencyId, id);
      return json(res, 200, { agencyId }), true;
    }

    case 'GET clients/:id/nexobot': {
      requireOwner(v);
      const agencyId = agencyOf(id);
      // El nombre de la agencia en Nexo Bot, si responde (si no, la tarjeta igual muestra que está ligado).
      const agencyName = agencyId && nexobotConfigured() ? await listAgencies().then((l) => l.find((a) => a.id === agencyId)?.name ?? null, () => null) : null;
      return json(res, 200, { agencyId, agencyName, configured: nexobotConfigured() }), true;
    }

    // Reintentar crear el cliente final desde la aprobación.
    case 'POST proposal-approvals/:id/nexobot': {
      requireOwner(v);
      await provisionApproval(id, null);
      const view = approvalView(id);
      if (view?.error) throw new HttpError(409, view.error);
      return json(res, 200, view), true;
    }

    case 'POST projects/:id/nexobot': {
      requireOwner(v);
      await createForProject(id);
      return json(res, 200, projectView(id)), true;
    }

    // Estado de la revisión de la pauta en Nexo Bot.
    case 'POST projects/:id/nexobot/ads': {
      requireOwner(v);
      await refreshAds(id);
      return json(res, 200, projectView(id)), true;
    }

    case 'POST projects/:id/nexobot/live': {
      requireOwner(v);
      await goLive(id, actor(v));
      return json(res, 200, projectView(id)), true;
    }
  }
  return false;
}
