import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AiError } from '../ai.ts';
import { HOME_URL } from '../config.ts';
import { db as sqlite, getProposal, type Proposal } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
import * as mail from '../mail.ts';
import { resolveFile } from '../storage.ts';
import { EMAIL_RE, str } from './common.ts';
import * as db from './db.ts';
import { extractDraft, type Draft } from './extract.ts';
import { APPROVAL_BODY_WITH_ADS, readAds } from './adEvidence.ts';
import { ensureNexoColumns, linkProject, provisionApproval, approvalView as nexobotApproval, readRequest as nexobotRequest } from './nexobot.ts';
import { notify } from './notify.ts';
import type { PaymentInput } from './payments.ts';

/**
 * Aprobación desde la propuesta: el cliente abre /{slug}/aprobar, elige la opción y acepta.
 * Queda registrado quién, cuándo y qué versión aprobó, y en segundo plano la IA arma el plan de trabajo.
 * No se crea nada para el cliente (acceso, reuniones, cobros) hasta que tú revisas el plan y creas el proyecto.
 */

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS proposal_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    option_id TEXT NOT NULL DEFAULT '',
    option_name TEXT NOT NULL DEFAULT '',
    option_summary TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    company TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'generando',
    draft TEXT,
    ai TEXT,
    error TEXT,
    project_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposal_approvals_proposal ON proposal_approvals(proposal_id);
  -- Opciones o fases que se retiraron del alcance de un proyecto después de aprobadas (ver scope.ts).
  CREATE TABLE IF NOT EXISTS scope_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    option_id TEXT NOT NULL DEFAULT '',
    option_name TEXT NOT NULL DEFAULT '',
    amount REAL,
    currency TEXT NOT NULL DEFAULT 'COP',
    reason TEXT NOT NULL DEFAULT '',
    label_before TEXT NOT NULL DEFAULT '',
    label_after TEXT NOT NULL DEFAULT '',
    phases TEXT NOT NULL DEFAULT '[]',
    tasks_removed INTEGER NOT NULL DEFAULT 0,
    payments TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS scope_changes_project ON scope_changes(project_id, id);
`);
ensureNexoColumns();

/**
 * Propuesta vinculada a un cliente que ya existe: al aprobarla desde el enlace no se le piden sus datos
 * (ya los tienes) y el proyecto se crea para ese cliente. Sin vínculo, es un cliente nuevo y llena el formulario.
 */
const hasColumn = (table: string, col: string) => (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
if (!hasColumn('proposals', 'client_id')) sqlite.exec('ALTER TABLE proposals ADD COLUMN client_id INTEGER');
if (!hasColumn('proposal_approvals', 'client_id')) sqlite.exec('ALTER TABLE proposal_approvals ADD COLUMN client_id INTEGER');
// Propuestas de plantillas: qué adicionales marcó el cliente y cómo paga cada mensualidad ({ extras: [i], pay: { i: 'anual' } }).
if (!hasColumn('proposal_approvals', 'choice')) sqlite.exec('ALTER TABLE proposal_approvals ADD COLUMN choice TEXT');
// Cambios de alcance: «retiro» (scope/remove) o «adicional» (scope/add). En un adicional, tasks_removed cuenta las tareas
// creadas y detail guarda el valor base, el descuento y cuándo se paga.
if (!hasColumn('scope_changes', 'kind')) sqlite.exec("ALTER TABLE scope_changes ADD COLUMN kind TEXT NOT NULL DEFAULT 'retiro'");
if (!hasColumn('scope_changes', 'detail')) sqlite.exec("ALTER TABLE scope_changes ADD COLUMN detail TEXT NOT NULL DEFAULT '{}'");

/** El cliente vinculado a la propuesta: el elegido a mano o, si no, el de un proyecto que ya salió de ella. */
export function proposalClient(proposalId: number): db.Client | null {
  const row = sqlite.prepare('SELECT client_id FROM proposals WHERE id = ?').get(proposalId) as { client_id: number | null } | undefined;
  const id = row?.client_id ?? db.projectsForProposal(proposalId)[0]?.client_id ?? null;
  return id ? (db.getClient(id) ?? null) : null;
}

export function setProposalClient(proposalId: number, clientId: number | null): void {
  sqlite.prepare('UPDATE proposals SET client_id = ? WHERE id = ?').run(clientId, proposalId);
}

/** Quien aprueba en nombre de un cliente conocido: su contacto y el correo del acceso al portal (o el del cliente). */
function knownContact(c: db.Client): { name: string; email: string; company: string; phone: string } {
  const account = db.getClientAccount(c.id);
  return { name: c.contact_name || account?.name || c.name, email: (account?.email ?? c.email ?? '').toLowerCase(), company: c.name, phone: c.phone ?? '' };
}

/** Para mostrar en la página pública sin exponer el correo completo: a•••@empresa.com */
const maskEmail = (e: string) => e.replace(/^(.)[^@]*(@.*)$/, '$1•••$2');

/** generando → listo (o error) → convertida (creaste el proyecto) o descartada. */
export type ApprovalStatus = 'generando' | 'listo' | 'error' | 'convertida' | 'descartada';

export interface ApprovalRow {
  id: number;
  proposal_id: number;
  version: number;
  option_id: string;
  option_name: string;
  option_summary: string;
  name: string;
  email: string;
  company: string;
  phone: string;
  notes: string;
  ip: string;
  user_agent: string;
  status: ApprovalStatus;
  draft: string | null;
  ai: string | null;
  error: string | null;
  project_id: number | null;
  created_at: string;
  updated_at: string;
}

const now = () => new Date().toISOString();
export const getApproval = (id: number) => sqlite.prepare('SELECT * FROM proposal_approvals WHERE id = ?').get(id) as unknown as ApprovalRow | undefined;
const setApproval = (id: number, fields: Partial<Pick<ApprovalRow, 'status' | 'draft' | 'ai' | 'error' | 'project_id'>>) => {
  for (const [k, v] of Object.entries(fields)) sqlite.prepare(`UPDATE proposal_approvals SET ${k} = ?, updated_at = ? WHERE id = ?`).run(v ?? null, now(), id);
};

// Un plan que se estaba generando cuando el servidor se reinició (despliegue) no va a terminar: se marca para reintentar.
sqlite
  .prepare("UPDATE proposal_approvals SET status = 'error', error = 'Se interrumpió mientras se generaba el plan. Reintenta.' WHERE status = 'generando'")
  .run();

/** Aprobaciones abiertas (sin proyecto creado ni descartadas) de una propuesta, para la lista de propuestas. */
export function openApprovals(proposalId: number) {
  return (
    sqlite
      .prepare("SELECT * FROM proposal_approvals WHERE proposal_id = ? AND status NOT IN ('convertida', 'descartada') ORDER BY id DESC")
      .all(proposalId) as unknown as ApprovalRow[]
  ).map(approvalSummary);
}

export function approvalSummary(a: ApprovalRow) {
  return {
    id: a.id,
    status: a.status,
    version: a.version,
    name: a.name,
    email: a.email,
    company: a.company,
    phone: a.phone,
    notes: a.notes,
    optionName: a.option_name,
    error: a.error,
    createdAt: a.created_at,
  };
}

// ───────── Datos de la propuesta ─────────

interface GeneratedData {
  meta?: {
    titulo?: string;
    cliente?: string;
    agencia?: string;
    nro?: string;
    aprobacion?: {
      moneda?: string;
      /** Las opciones se suman (fases o módulos): el cliente puede aprobar varias o todas. */
      combinables?: boolean;
      opciones?: {
        id: string;
        nombre: string;
        resumen?: string;
        precio?: number;
        precioTexto?: string;
      }[];
      pagos?: {
        concepto: string;
        cuando: string;
        fecha?: string | null;
        porcentaje: number;
        valores: Record<string, number>;
      }[];
      /** Cobros recurrentes (propuestas de plantillas); con `anual`, el cliente elige pagar mes a mes o por año. */
      recurrentes?: { concepto: string; valor: number; periodo: string; anual?: number | null }[];
      /** Plazo de implementación (propuestas de plantillas). */
      plazo?: string | null;
      /** Adicionales opcionales (propuestas de plantillas). */
      adicionales?: { concepto: string; valor: number; periodo: string; anual?: number | null }[];
      /** Todos los conceptos de la propuesta (propuestas de plantillas): incluidos y opcionales. */
      conceptos?: Concept[];
      /** Plantilla de Nexo Bot para agencias: al aprobar, se crea el cliente final en la agencia con este plan. */
      nexobot?: { plan: string; endClient: string };
    };
  };
  slides?: {
    role?: string;
    type?: string;
    title?: string;
    plans?: { name: string; price: string; unit?: string; items?: string[] }[];
  }[];
}

/** Las propuestas de generar_propuesta.py traen su contenido en <script type="application/json" id="propuesta">. */
export async function generatedData(p: Pick<Proposal, 'id' | 'version'>): Promise<GeneratedData | null> {
  const path = resolveFile(p.id, p.version, 'index.html');
  const html = path ? await readFile(path, 'utf8').catch(() => '') : '';
  const m = /<script\b[^>]*id=["']propuesta["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as GeneratedData;
  } catch {
    return null;
  }
}

export interface PublicOption {
  id: string;
  name: string;
  summary: string;
  price: string;
  /** Valor numérico, para sumar el total cuando se aprueban varias. */
  amount: number | null;
}

/** Alternativas que el cliente puede elegir. Sin datos estructurados (propuestas hechas a mano), una sola oferta. */
export function optionsOf(data: GeneratedData | null): PublicOption[] {
  const ap = data?.meta?.aprobacion;
  if (ap?.opciones && ap.opciones.length > 1) {
    return ap.opciones.map((o) => ({
      id: o.id,
      name: o.nombre,
      summary: o.resumen ?? '',
      price: o.precioTexto ?? '',
      amount: typeof o.precio === 'number' ? o.precio : null,
    }));
  }
  // Con meta.aprobacion y una sola opción (o ninguna), es una sola oferta: los planes de la inversión son conceptos
  // de la misma propuesta (p. ej. setup, mensualidad y servidor), no alternativas para elegir.
  if (ap && Array.isArray(ap.opciones)) return [];
  // Propuestas generadas antes de incluir meta.aprobacion: los planes de la diapositiva de inversión.
  const plans = data?.slides?.find((s) => s.role === 'inversion' || s.type === 'pricing')?.plans ?? [];
  if (plans.length > 1) {
    return plans.map((pl, i) => ({
      id: String.fromCharCode(65 + i),
      name: pl.name,
      summary: (pl.items ?? []).slice(0, 3).join(' · '),
      price: `${pl.price} ${pl.unit ?? ''}`.trim(),
      amount: null,
    }));
  }
  return [];
}

const PHASE_RE = /^(fase|etapa|m[oó]dulo)\b/i;

/**
 * ¿Las opciones se suman (fases, módulos) en vez de ser alternativas (plan A o B)? Lo dice `meta.aprobacion.combinables`;
 * en propuestas anteriores a ese campo, se deduce de que todos los planes de la inversión se llamen «Fase…», «Etapa…» o «Módulo…».
 */
function combinable(data: GeneratedData | null, options: PublicOption[]): boolean {
  if (options.length < 2) return false;
  const flag = data?.meta?.aprobacion?.combinables;
  if (typeof flag === 'boolean') return flag;
  const plans = data?.slides?.find((s) => s.role === 'inversion' || s.type === 'pricing')?.plans ?? [];
  const names = plans.length === options.length ? plans.map((p) => p.name) : options.map((o) => o.name.replace(LABEL_RE, ''));
  return names.every((n) => PHASE_RE.test(n.trim()));
}

/** Prefijo con el que el cotizador nombra las opciones: «Opción 2 · », «Fase 2 · », «Módulo 2 · »… */
const LABEL_RE = /^(opci[oó]n|fase|m[oó]dulo|plan|etapa)\s+\w+\s*·\s*/i;
/** Palabra en plural para varias opciones: «fases» si todas se llaman «Fase N · …». */
const plural = (all: PublicOption[]) => {
  const w = /^(fase|m[oó]dulo|plan|etapa)\s/i.exec(all[0]?.name ?? '')?.[1]?.toLowerCase();
  const p = w && all.every((o) => o.name.toLowerCase().startsWith(w)) ? ({ fase: 'fases', modulo: 'módulos', 'módulo': 'módulos', plan: 'planes', etapa: 'etapas' } as Record<string, string>)[w] : undefined;
  return p ?? 'opciones';
};

/** «Opción 2 · Seguimiento v1» o «Fase 2 · Seguimiento v1» → «Seguimiento v1». */
export const shortName = (o: PublicOption) => o.name.replace(LABEL_RE, '').trim() || o.name;

/** Lo que se guarda cuando el cliente aprueba varias opciones a la vez. */
export function combined(chosen: PublicOption[], all: PublicOption[]): { id: string; name: string; summary: string } {
  if (chosen.length === 1) return { id: chosen[0].id, name: chosen[0].name, summary: chosen[0].summary };
  const ids = chosen.map((o) => o.id);
  const list = ids.length === 2 ? ids.join(' y ') : `${ids.slice(0, -1).join(', ')} y ${ids[ids.length - 1]}`;
  const w = plural(all);
  let name = chosen.length === all.length ? `Propuesta completa (${w} ${list})` : `${w[0].toUpperCase()}${w.slice(1)} ${list} · ${chosen.map(shortName).join(', ')}`;
  if (name.length > 160) name = `${name.slice(0, 157).trimEnd()}…`;
  const summary = chosen.map((o) => `${o.name}${o.summary ? ` (${o.summary})` : ''}${o.price ? ` — ${o.price}` : ''}`).join('\n');
  return { id: ids.join(','), name, summary };
}

/** El plan de pagos exacto de la propuesta para la opción aprobada (en vez de que la IA lo lea del texto). */
export function paymentsOf(data: GeneratedData | null, optionId: string): PaymentInput[] | null {
  const ap = data?.meta?.aprobacion;
  if (!ap?.pagos?.length) return null;
  // Varias opciones aprobadas («1,2,4»): cada pago va por opción, p. ej. «Anticipo · Plan de negocio 2027».
  const keys = optionId ? optionId.split(',') : [Object.keys(ap.pagos[0].valores ?? {})[0] || '_'];
  const names = new Map((ap.opciones ?? []).map((o) => [o.id, o.nombre.replace(LABEL_RE, '').trim() || o.nombre]));
  const currency = ap.moneda === 'USD' ? 'USD' : 'COP';
  // Agrupado por opción (fase): su anticipo y luego su pago contra entrega.
  const out = keys.flatMap((key) =>
    ap.pagos!
      .filter((p) => typeof p.valores?.[key] === 'number' && p.valores[key] > 0)
      .map((p) => {
        const base = p.fecha || /^al aprobar$/i.test(p.cuando) ? p.concepto : `${p.concepto} · ${p.cuando}`;
        return {
          label: (keys.length > 1 ? `${base} · ${names.get(key) ?? `Opción ${key}`}` : base).slice(0, 160),
          percent: p.porcentaje > 0 ? Math.round(p.porcentaje * 100) / 100 : null,
          amount: p.valores[key],
          currency,
          dueDate: p.fecha && /^\d{4}-\d{2}-\d{2}$/.test(p.fecha) ? p.fecha : null,
        };
      }),
  ) as PaymentInput[];
  return out.length ? out : null;
}

/** Opciones que el cliente ya aprobó en esta propuesta (las descartadas no cuentan), con la fecha de la primera vez. */
function alreadyApproved(proposalId: number): Map<string, string> {
  const rows = sqlite
    .prepare("SELECT option_id, created_at FROM proposal_approvals WHERE proposal_id = ? AND status != 'descartada' AND option_id != '' ORDER BY id")
    .all(proposalId) as { option_id: string; created_at: string }[];
  // Lo que se retiró después del alcance (scope.ts) vuelve a quedar disponible para aprobarlo otra vez.
  const removed = new Set(
    (
      sqlite
        .prepare('SELECT s.option_id FROM scope_changes s JOIN projects p ON p.id = s.project_id WHERE p.proposal_id = ? AND s.option_id != \'\'')
        .all(proposalId) as { option_id: string }[]
    ).flatMap((r) => r.option_id.split(',')),
  );
  const out = new Map<string, string>();
  for (const r of rows) for (const id of r.option_id.split(',')) if (!out.has(id) && !removed.has(id)) out.set(id, r.created_at);
  return out;
}

const moneyText = (n: number, c: string) => `$${n.toLocaleString('es-CO')} ${c}`;

/** Un concepto de la propuesta (setup, mensualidad, servidor, adicional…), para aprobarlo y elegir cómo pagarlo. */
interface Concept {
  concepto: string;
  descripcion?: string;
  valor: number;
  periodo: 'unico' | 'mensual' | 'anual' | 'hora';
  opcional: boolean;
  /** Valor si se paga por año (solo mensualidades que lo permiten). */
  anual?: number | null;
}
const PERIOD_TXT: Record<Concept['periodo'], string> = { unico: 'pago único', mensual: '/ mes', anual: '/ año', hora: '/ hora' };
const periodOf = (v: string): Concept['periodo'] => (v === 'mensual' || v === 'anual' || v === 'hora' ? v : 'unico');

/**
 * Los conceptos de una propuesta hecha desde una plantilla: lo incluido y los adicionales opcionales. Las publicadas
 * antes de guardar `conceptos` se reconstruyen con los planes de la inversión y los adicionales. Las demás (del
 * cotizador o subidas a mano) no tienen: devuelve [] y la página funciona como siempre.
 */
export function conceptsOf(data: GeneratedData | null): Concept[] {
  const ap = data?.meta?.aprobacion;
  if (!ap) return [];
  if (Array.isArray(ap.conceptos) && ap.conceptos.length) {
    return ap.conceptos
      .filter((c) => c && typeof c.concepto === 'string' && Number(c.valor) >= 0)
      .map((c) => ({ ...c, valor: Number(c.valor), periodo: periodOf(c.periodo), opcional: !!c.opcional, anual: Number(c.anual) > 0 ? Number(c.anual) : null }));
  }
  if (!ap.recurrentes && !ap.adicionales) return [];
  const plans = data?.slides?.find((x) => x.role === 'inversion')?.plans ?? [];
  const annual = new Map((ap.recurrentes ?? []).map((r) => [r.concepto, Number(r.anual) > 0 ? Number(r.anual) : null]));
  const base: Concept[] = plans.map((pl) => {
    const unit = (pl.unit ?? '').toLowerCase();
    return {
      concepto: pl.name,
      descripcion: pl.items?.[0] ?? '',
      valor: Number(pl.price.replace(/[^\d]/g, '')) || 0,
      periodo: unit.includes('mes') ? 'mensual' : unit.includes('año') ? 'anual' : unit.includes('hora') ? 'hora' : 'unico',
      opcional: false,
      anual: annual.get(pl.name) ?? null,
    };
  });
  const extras: Concept[] = (ap.adicionales ?? []).map((a) => ({
    concepto: a.concepto,
    valor: Number(a.valor) || 0,
    periodo: periodOf(a.periodo),
    opcional: true,
    anual: Number(a.anual) > 0 ? Number(a.anual) : null,
  }));
  return [...base, ...extras];
}

interface Choice {
  extras: Set<number>;
  pay: Record<string, unknown>;
}

/**
 * La elección guardada al aprobar. Las aprobaciones hechas antes de guardarla se reconstruyen con su resumen
 * («Aprobó: … Sincronización de agenda (adicional): … ; Inteligencia artificial: … , pago anual …»).
 */
function choiceOf(a: ApprovalRow, concepts: Concept[]): Choice {
  const saved = parseJson<{ extras?: number[]; pay?: Record<string, unknown> } | null>((a as ApprovalRow & { choice?: string | null }).choice ?? null, null);
  if (saved) return { extras: new Set((saved.extras ?? []).filter((i) => concepts[i]?.opcional)), pay: saved.pay ?? {} };
  const approved = (a.option_summary || a.notes).split('No tomó:')[0];
  const extras = new Set<number>();
  const pay: Record<string, unknown> = {};
  concepts.forEach((c, i) => {
    const at = approved.indexOf(`${c.concepto}${c.opcional ? ' (adicional)' : ''}:`);
    if (at < 0) return;
    if (c.opcional) extras.add(i);
    if (c.anual && /^[^;]*pago anual/.test(approved.slice(at))) pay[String(i)] = 'anual';
  });
  return { extras, pay };
}

const parseJson = <T>(s: string | null, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * El plan de pagos de una propuesta de plantilla con lo que el cliente aprobó: lo de pago único (setup y adicionales
 * de pago único) en un pago, o en anticipo y contra entrega si la propuesta es 50/50; y el primer cobro de cada
 * concepto recurrente (el primer mes, o el año si eligió pago anual o si es anual).
 */
function paymentsFromChoice(data: GeneratedData | null, concepts: Concept[], choice: Choice): { payments: PaymentInput[]; warnings: string[] } {
  const currency = data?.meta?.aprobacion?.moneda === 'USD' ? 'USD' : 'COP';
  const chosen = concepts.map((c, i) => ({ c, i })).filter(({ c, i }) => !c.opcional || choice.extras.has(i));
  const once = chosen.filter(({ c }) => c.periodo === 'unico');
  const total = once.reduce((s, { c }) => s + c.valor, 0);
  const names = once.map(({ c }) => c.concepto).join(' + ');
  const split = (data?.meta?.aprobacion?.pagos?.length ?? 0) >= 2;
  const out: { label: string; amount: number }[] = [];
  if (total) {
    if (split) {
      const first = Math.round(total / 2);
      out.push({ label: `Anticipo 50% · ${names}`, amount: first }, { label: `Contra entrega 50% · ${names}`, amount: total - first });
    } else {
      out.push({ label: `Pago único · ${names}`, amount: total });
    }
  }
  const monthly: string[] = [];
  // Nexo Bot: la mensualidad la cobra Nexo Bot en la cuenta mensual de la agencia desde la salida en vivo.
  const nexobot = !!data?.meta?.aprobacion?.nexobot;
  for (const { c, i } of chosen) {
    if (c.periodo === 'unico' || c.periodo === 'hora' || nexobot) continue;
    const yearly = c.periodo === 'anual' || (!!c.anual && choice.pay[String(i)] === 'anual');
    if (c.periodo === 'mensual' && !yearly) {
      out.push({ label: `${c.concepto} · primer mes`, amount: c.valor });
      monthly.push(`${c.concepto} (${moneyText(c.valor, currency)} / mes)`);
    } else {
      out.push({
        label: c.periodo === 'mensual' ? `${c.concepto} · pago anual (12 meses)` : `${c.concepto} · primer año`,
        amount: c.periodo === 'mensual' ? c.anual! : c.valor,
      });
    }
  }
  const grand = out.reduce((s, p) => s + p.amount, 0);
  return {
    payments: out.map((p) => ({
      label: p.label.slice(0, 160),
      percent: grand ? Math.round((p.amount / grand) * 10000) / 100 : null,
      amount: p.amount,
      currency,
      dueDate: null,
    })),
    warnings: nexobot
      ? ['La mensualidad de Nexo Bot no va en este plan de pagos: se cobra en la cuenta mensual de la agencia desde la salida en vivo.']
      : monthly.length
        ? [`Los meses siguientes de ${monthly.join(', ')} se cobran aparte cada mes: el plan solo trae el primero.`]
        : [],
  };
}

/** Lo que el cliente eligió: qué adicionales suma y cómo paga cada mensualidad que permite pago anual. */
function describeChoice(concepts: Concept[], extras: Set<number>, pay: Record<string, unknown>, currency: string) {
  const lines: string[] = [];
  const totals: Record<'unico' | 'mensual' | 'anual' | 'hora', number> = { unico: 0, mensual: 0, anual: 0, hora: 0 };
  const chosenExtras: string[] = [];
  concepts.forEach((c, i) => {
    if (c.opcional && !extras.has(i)) return;
    const yearly = !!c.anual && pay[String(i)] === 'anual';
    const value = yearly ? c.anual! : c.valor;
    const period = yearly ? 'anual' : c.periodo;
    totals[period] += value;
    if (c.opcional) chosenExtras.push(c.concepto);
    lines.push(
      `${c.concepto}${c.opcional ? ' (adicional)' : ''}: ${moneyText(value, currency)} ${PERIOD_TXT[period]}${
        c.anual ? (yearly ? ', pago anual' : ', mes a mes') : ''
      }`,
    );
  });
  const skipped = concepts.filter((c, i) => c.opcional && !extras.has(i)).map((c) => c.concepto);
  const sum = (Object.keys(totals) as (keyof typeof totals)[])
    .filter((k) => totals[k] > 0)
    .map((k) => `${moneyText(totals[k], currency)} ${PERIOD_TXT[k]}`)
    .join(' + ');
  return {
    /** Corto: lo que ves en la lista de propuestas y en el correo de confirmación. */
    name: chosenExtras.length ? `Propuesta + ${chosenExtras.join(', ')}` : 'Propuesta sin adicionales',
    /** Completo: queda en la aprobación y lo lee la IA del plan. */
    text: `Aprobó: ${lines.join('; ')}.${skipped.length ? ` No tomó: ${skipped.join(', ')}.` : ''} Total: ${sum}.`,
  };
}

const dateEs = (iso: string) =>
  new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Bogota' });

// ───────── Página pública: /{slug}/aprobar ─────────

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(p: Proposal, data: GeneratedData | null, options: PublicOption[], multi: boolean, approved: Map<string, string>, client: db.Client | null): string {
  const title = data?.meta?.titulo || p.title || 'Propuesta DeerSystems';
  const nro = data?.meta?.nro ? `Propuesta N.º DS-${data.meta.nro}` : 'Propuesta';
  // Vía agencia, quien aprueba suele ser la agencia: se prellena ella y no el cliente final.
  const company = client?.name ?? data?.meta?.agencia ?? data?.meta?.cliente ?? '';
  // Sin correo guardado (cliente solo de facturación) no hay a dónde mandar la confirmación: llena el formulario.
  const known = client && knownContact(client).email ? knownContact(client) : null;
  const currency = data?.meta?.aprobacion?.moneda === 'USD' ? 'USD' : 'COP';
  const pending = options.filter((o) => !approved.has(o.id));
  const someDone = pending.length < options.length;
  const opts = multi
    ? `<fieldset class="opts" data-currency="${currency}"><legend>¿Qué apruebas?</legend>
        <p class="muted legend-hint">${
          someDone ? 'Ya aprobaste parte de la propuesta. Elige lo que quieres sumar ahora: una, varias o todo lo pendiente.' : 'Puedes aprobar una, varias o la propuesta completa.'
        }</p>
        ${
          pending.length > 1
            ? `<label class="opt opt--all"><input type="checkbox" id="all">
          <span><strong>${someDone ? 'Todo lo pendiente' : 'Propuesta completa'}</strong><small>${
            someDone ? `Las ${pending.length} opciones que faltan` : `Todas las opciones (${options.length})`
          }</small>${pending.every((o) => o.amount !== null) ? `<em data-total-all></em>` : ''}</span></label>`
            : ''
        }
        ${options
          .map((o) => {
            const at = approved.get(o.id);
            const body = `<span><strong>${esc(o.name)}</strong>${o.summary ? `<small>${esc(o.summary)}</small>` : ''}${
              at ? `<small class="ok">✓ Aprobada el ${esc(dateEs(at))}</small>` : o.price ? `<em>${esc(o.price)}</em>` : ''
            }</span>`;
            return at
              ? `<label class="opt is-done"><input type="checkbox" checked disabled>${body}</label>`
              : `<label class="opt"><input type="checkbox" name="options" value="${esc(o.id)}"${o.amount !== null ? ` data-amount="${o.amount}"` : ''}>${body}</label>`;
          })
          .join('')}
        <p class="total" id="total" hidden></p></fieldset>`
    : options.length
    ? `<fieldset class="opts"><legend>¿Qué opción apruebas?</legend>${options
        .map(
          (o, i) => `<label class="opt"><input type="radio" name="option" value="${esc(o.id)}" required${i === 0 && options.length === 1 ? ' checked' : ''}>
          <span><strong>${esc(o.name)}</strong>${o.summary ? `<small>${esc(o.summary)}</small>` : ''}${o.price ? `<em>${esc(o.price)}</em>` : ''}</span></label>`,
        )
        .join('')}</fieldset>`
    : '';
  const plazo = data?.meta?.aprobacion?.plazo;
  const concepts = conceptsOf(data);
  // Nexo Bot: si el cliente final llega por pauta de la agencia, adjunta la evidencia (beneficio que revisa DeerSystems).
  const adsBlock = data?.meta?.aprobacion?.nexobot
    ? `<fieldset class="opts" id="ads"><legend>¿Este cliente llegó por tu pauta?</legend>
        <label class="opt"><input type="checkbox" id="adsOn"><span><strong>Sí, llegó por un anuncio con el que promocionamos el agente</strong><small>Tu pauta en Meta, Google, TikTok u otra para vender el agente con tu marca. Con la evidencia aprobada: sin implementación con DeerSystems, su primer mes en vivo pagas la mitad del mayorista y hay 3 meses de permanencia.</small></span></label>
        <div id="adsBox" class="adsbox" hidden>
          <label class="f">Captura del anuncio y del mensaje o formulario con el que llegó este cliente (imagen o PDF, hasta 3 archivos de 5 MB)<input type="file" id="adsFiles" accept="image/png,image/jpeg,image/webp,application/pdf" multiple></label>
          <label class="f">O pega un enlace (biblioteca de anuncios, Drive…)<input type="text" id="adsLink" maxlength="1000" placeholder="https://"></label>
          <label class="f">Campaña por la que llegó (opcional)<input type="text" id="adsNote" maxlength="500" placeholder="Ej.: Meta · anuncio «Agente IA para tu negocio»"></label>
          <label class="check"><input type="checkbox" id="adsDeer"><span>La implementación la hacemos con DeerSystems.</span></label>
        </div>
      </fieldset>`
    : '';
  // Cada concepto con su valor; si es una mensualidad que permite pago anual, elige mes a mes o anual.
  const payChoice = (c: Concept, i: number) =>
    c.anual
      ? `<div class="pay" role="radiogroup" aria-label="Cómo pagar ${esc(c.concepto)}">
          <label><input type="radio" name="pay_${i}" value="mensual" checked data-i="${i}"><span>Mes a mes · ${esc(moneyText(c.valor, currency))} / mes</span></label>
          <label><input type="radio" name="pay_${i}" value="anual" data-i="${i}"><span>Pago anual · ${esc(moneyText(c.anual, currency))} / año</span></label>
        </div>`
      : '';
  const conceptBody = (c: Concept, i: number) =>
    `<span><strong>${esc(c.concepto)}</strong>${c.descripcion ? `<small>${esc(c.descripcion)}</small>` : ''}<em>${esc(moneyText(c.valor, currency))} ${PERIOD_TXT[c.periodo]}</em>${payChoice(c, i)}</span>`;
  const attrs = (c: Concept, i: number) =>
    `data-i="${i}" data-valor="${c.valor}" data-periodo="${c.periodo}"${c.anual ? ` data-anual="${c.anual}"` : ''}`;
  const base = concepts.map((c, i) => ({ c, i })).filter((x) => !x.c.opcional);
  const extras = concepts.map((c, i) => ({ c, i })).filter((x) => x.c.opcional);
  const billing = concepts.length
    ? `<fieldset class="opts" id="concepts" data-currency="${currency}"><legend>Lo que apruebas</legend>
        ${base.map(({ c, i }) => `<div class="opt is-fixed"><input type="checkbox" checked disabled ${attrs(c, i)}>${conceptBody(c, i)}</div>`).join('')}
      </fieldset>
      ${
        extras.length
          ? `<fieldset class="opts"><legend>Adicionales opcionales</legend>
        <p class="muted legend-hint">Márcalos si los quieres sumar desde ya. También puedes pedirlos después.</p>
        ${extras.map(({ c, i }) => `<label class="opt"><input type="checkbox" name="extra" value="${i}" ${attrs(c, i)}>${conceptBody(c, i)}</label>`).join('')}
      </fieldset>`
          : ''
      }
      <div class="sum" id="sum" aria-live="polite"></div>`
    : '';
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Aprobar · ${esc(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Space+Grotesk:wght@600;700&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
:root{--canvas:#0a1622;--card:#0f1f2e;--surface:#132638;--hairline:rgba(148,163,184,.18);--ink:#f1f5f9;--body:#cbd5e1;--mute:#94a3b8;--verde:#7ed957;--cian:#38bdf8;--rojo:#f87171}
*{box-sizing:border-box}body{margin:0;background:var(--canvas);color:var(--body);font:400 15px/1.6 Inter,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px 64px}
.brand{font:700 18px/1 'Space Grotesk',sans-serif;letter-spacing:-.02em;text-decoration:none;color:var(--ink)}.brand b{color:var(--verde)}
.card{margin-top:24px;background:var(--card);border:1px solid var(--hairline);border-radius:16px;padding:28px 24px}
.eyebrow{font:500 11px/1.4 'JetBrains Mono',monospace;letter-spacing:.18em;text-transform:uppercase;color:var(--cian);margin:0 0 10px}
h1{margin:0 0 12px;font:700 26px/1.2 'Space Grotesk',sans-serif;letter-spacing:-.03em;color:var(--ink)}
p{margin:0 0 14px}a{color:var(--cian)}
form{display:grid;gap:16px;margin-top:8px}
label.f{display:grid;gap:6px;font:500 13px/1.4 Inter,sans-serif;color:var(--mute)}
input[type=text],input[type=email],input[type=tel],textarea{width:100%;padding:12px 14px;border-radius:10px;border:1px solid var(--hairline);background:var(--surface);color:var(--ink);font:400 15px/1.4 Inter,sans-serif}
input[type=text]:focus,input[type=email]:focus,input[type=tel]:focus,textarea:focus{outline:2px solid var(--cian);outline-offset:1px}
input[type=radio]:focus,input[type=checkbox]:focus{outline:none}
.opt:has(input:focus-visible){outline:2px solid var(--cian);outline-offset:2px}.check:has(input:focus-visible) span{text-decoration:underline}
textarea{min-height:90px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:560px){.row{grid-template-columns:1fr}}
fieldset.opts{border:0;padding:0;margin:0;display:grid;gap:10px}legend{font:600 15px/1.4 'Space Grotesk',sans-serif;color:var(--ink);margin-bottom:8px}
.opt{display:flex;gap:12px;align-items:flex-start;padding:14px;border:1px solid var(--hairline);border-radius:12px;background:var(--surface);cursor:pointer}
.opt:has(input:checked){border-color:var(--verde)}.opt input{margin-top:4px;accent-color:var(--verde)}
.opt span{display:grid;gap:2px}.opt strong{color:var(--ink)}.opt small{color:var(--mute);font-size:13px}.opt em{font:500 13px/1.4 'JetBrains Mono',monospace;color:var(--verde);font-style:normal}
.opt.is-done{cursor:default;opacity:.75}.opt .ok{color:var(--verde)}
.opt--all{border-style:dashed}.opt--all:has(input:checked){border-style:solid;background:rgba(126,217,87,.08)}
.legend-hint{margin:-6px 0 2px}.total{margin:4px 0 0;font:600 15px/1.4 'Space Grotesk',sans-serif;color:var(--ink)}.total em{font:500 14px/1.4 'JetBrains Mono',monospace;color:var(--verde);font-style:normal}
.check{display:flex;gap:10px;align-items:flex-start;font-size:14px}.check input{margin-top:4px;accent-color:var(--verde)}
.hp{position:absolute;left:-9999px}
.opt.is-fixed{cursor:default;border-color:rgba(126,217,87,.35)}.opt.is-fixed input{opacity:.9}
.pay{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}.pay label{display:flex;gap:6px;align-items:center;padding:6px 10px;border:1px solid var(--hairline);border-radius:8px;font-size:13px;color:var(--body);cursor:pointer}
.pay label:has(input:checked){border-color:var(--verde);color:var(--ink)}.pay input{margin:0;accent-color:var(--verde)}
.sum{padding:14px 16px;border-radius:12px;background:rgba(126,217,87,.06);border:1px solid rgba(126,217,87,.35);display:grid;gap:4px}.sum:empty{display:none}
.sum p{margin:0;display:flex;justify-content:space-between;gap:12px}.sum b{font:600 14px/1.4 'Space Grotesk',sans-serif;color:var(--ink)}.sum em{font:500 14px/1.4 'JetBrains Mono',monospace;color:var(--verde);font-style:normal}
button{justify-self:start;padding:13px 24px;border:0;border-radius:8px;background:var(--verde);color:#0a1622;font:600 15px/1 Inter,sans-serif;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
.err{color:var(--rojo);font-size:14px;margin:0}.muted{color:var(--mute);font-size:13px}
.done h1{color:var(--verde)}
.known{padding:14px 16px;border:1px solid rgba(126,217,87,.35);border-radius:12px;background:rgba(126,217,87,.06)}.known p{margin:0 0 6px}.known__who{color:var(--ink)}
.linkbtn{padding:0;border:0;background:none;color:var(--cian);font:500 13px/1.4 Inter,sans-serif;text-decoration:underline;cursor:pointer}
input[readonly]{opacity:.7}
.adsbox{display:grid;gap:12px;padding:14px;border:1px dashed var(--hairline);border-radius:12px}.adsbox[hidden]{display:none}input[type=file]{color:var(--body);font-size:13px}
#who{display:grid;gap:16px}#who[hidden],.known[hidden]{display:none}
</style></head><body><main>
<a class="brand" href="${esc(HOME_URL)}"><b>Deer</b>Systems</a>
${
  multi && !pending.length
    ? `<section class="card done"><p class="eyebrow">${esc(nro)}</p><h1>Ya aprobaste toda la propuesta</h1>
  <p>Todas las opciones de «${esc(title)}» están aprobadas. Si quieres ajustar algo, escríbenos a <a href="mailto:ceo@deersystems.net">ceo@deersystems.net</a>.</p>
  <p><a href="./">Volver a la propuesta</a></p></section>`
    : ''
}<section class="card" id="form-card"${multi && !pending.length ? ' hidden' : ''}>
  <p class="eyebrow">${esc(nro)}</p>
  <h1>Aprobar la propuesta</h1>
  <p>${esc(title)}. Al aprobarla confirmas el alcance, la inversión y la forma de pago tal como aparecen en <a href="./">la propuesta</a>. Con eso preparamos el plan de trabajo y te contactamos para agendar el arranque.</p>
  ${plazo ? `<p class="muted">Implementación: ${esc(plazo)}.</p>` : ''}
  <form id="f" novalidate>
    ${opts}
    ${billing}
    ${adsBlock}
${
  known
    ? `<div class="known" id="known">
      <p class="known__who">Apruebas como <strong>${esc(known.name)}</strong> · ${esc(known.company)}${known.email ? `<br><span class="muted">${esc(maskEmail(known.email))}</span>` : ''}</p>
      <p class="muted">Ya tenemos tus datos: no hace falta llenarlos. La confirmación llega a ese correo.</p>
      <button type="button" class="linkbtn" id="other">¿Apruebas a nombre de otra persona de ${esc(known.company)}?</button>
    </div>
    <input type="hidden" name="known" value="1">`
    : ''
}<div id="who"${known ? ' hidden' : ''}>
    <div class="row">
      <label class="f">Tu nombre<input type="text" name="name" autocomplete="name"${known ? '' : ' required'} maxlength="160"></label>
      <label class="f">Tu correo<input type="email" name="email" autocomplete="email"${known ? '' : ' required'} maxlength="200"></label>
    </div>
    <div class="row">
      <label class="f">Empresa<input type="text" name="company" autocomplete="organization" maxlength="160" value="${esc(company)}"${known ? ' readonly' : ''}></label>
      <label class="f">Teléfono (opcional)<input type="tel" name="phone" autocomplete="tel" maxlength="60"></label>
    </div>
    </div>
    <label class="f">Comentarios (opcional)<textarea name="notes" maxlength="2000" placeholder="Ajustes, fecha en la que quieres arrancar, a quién más incluir…"></textarea></label>
    <label class="hp" aria-hidden="true">Sitio web<input type="text" name="website" tabindex="-1" autocomplete="off"></label>
    <label class="check"><input type="checkbox" name="accept" required><span>Acepto la propuesta y sus condiciones.</span></label>
    <p class="err" id="err" role="alert" hidden></p>
    <button type="submit">Aprobar propuesta</button>
    <p class="muted">Te llega una confirmación a tu correo. Si algo no cuadra, responde ese correo y lo revisamos antes de arrancar.</p>
  </form>
</section>
<section class="card done" id="done" hidden>
  <p class="eyebrow">Propuesta aprobada</p>
  <h1>¡Gracias! Recibimos tu aprobación.</h1>
  <p>Ya estamos preparando el plan de trabajo. Te escribimos pronto para confirmar la fecha de arranque y los siguientes pasos.</p>
  <p><a href="./">Volver a la propuesta</a></p>
</section>
<script>
(function(){
  var f=document.getElementById('f'),err=document.getElementById('err'),btn=f.querySelector('button');
  function fail(m){err.textContent=m;err.hidden=false;}
  var all=document.getElementById('all'),boxes=[].slice.call(f.querySelectorAll('input[name=options]')),total=document.getElementById('total');
  if(boxes.length){
    var cur=f.querySelector('fieldset').getAttribute('data-currency');
    var money=function(n){return '$'+n.toLocaleString('es-CO',{maximumFractionDigits:2})+' '+cur;};
    var priced=boxes.every(function(b){return b.hasAttribute('data-amount');});
    var sum=function(list){return list.reduce(function(t,b){return t+Number(b.getAttribute('data-amount'));},0);};
    var ta=f.querySelector('[data-total-all]');if(ta)ta.textContent=money(sum(boxes));
    var sync=function(){
      var on=boxes.filter(function(b){return b.checked;});
      if(all){all.checked=on.length===boxes.length;all.indeterminate=on.length>0&&on.length<boxes.length;}
      btn.textContent=on.length===boxes.length&&!document.querySelector('.opt.is-done')?'Aprobar la propuesta completa':on.length>1?'Aprobar '+on.length+' opciones':'Aprobar propuesta';
      if(!on.length||!priced){total.hidden=true;return;}
      total.innerHTML='';total.appendChild(document.createTextNode((on.length===1?'1 opción':on.length+' opciones')+' · total '));
      var em=document.createElement('em');em.textContent=money(sum(on));total.appendChild(em);total.hidden=false;
    };
    if(all)all.addEventListener('change',function(){boxes.forEach(function(b){b.checked=all.checked;});sync();});
    boxes.forEach(function(b){b.addEventListener('change',sync);});
  }
  // Resumen en vivo: lo incluido, los adicionales marcados y cómo se paga cada mensualidad.
  var cs=document.getElementById('concepts'),sumBox=document.getElementById('sum');
  if(cs&&sumBox){
    var ccy=cs.getAttribute('data-currency'),lbl={unico:'Pago único',mensual:'Mensual',anual:'Anual',hora:'Por hora'},per={unico:'',mensual:' / mes',anual:' / año',hora:' / hora'};
    var fmt=function(n){return '$'+n.toLocaleString('es-CO')+' '+ccy;};
    var resum=function(){
      var t={unico:0,mensual:0,anual:0,hora:0};
      [].slice.call(f.querySelectorAll('input[data-valor]')).forEach(function(b){
        if(!b.disabled&&!b.checked)return;
        var i=b.getAttribute('data-i'),pick=f.querySelector('input[name=pay_'+i+']:checked');
        if(pick&&pick.value==='anual')t.anual+=Number(b.getAttribute('data-anual'));else t[b.getAttribute('data-periodo')]+=Number(b.getAttribute('data-valor'));
      });
      sumBox.innerHTML='';var h=document.createElement('p');var hb=document.createElement('b');hb.textContent='Total de lo que apruebas';h.appendChild(hb);sumBox.appendChild(h);
      Object.keys(t).forEach(function(k){if(!t[k])return;var p=document.createElement('p'),s=document.createElement('span'),e=document.createElement('em');s.textContent=lbl[k];e.textContent=fmt(t[k])+per[k];p.appendChild(s);p.appendChild(e);sumBox.appendChild(p);});
    };
    f.addEventListener('change',function(e){if(e.target.name==='extra'||String(e.target.name).indexOf('pay_')===0)resum();});
    resum();
  }
  var adsOn=document.getElementById('adsOn');
  if(adsOn)adsOn.addEventListener('change',function(){document.getElementById('adsBox').hidden=!adsOn.checked;});
  function readAds(){
    if(!adsOn||!adsOn.checked)return Promise.resolve(null);
    var files=[].slice.call(document.getElementById('adsFiles').files||[]),link=document.getElementById('adsLink').value.trim();
    if(files.length>3)return Promise.reject(new Error('Adjunta máximo 3 archivos de evidencia.'));
    if(files.some(function(x){return x.size>5*1024*1024;}))return Promise.reject(new Error('Cada archivo de evidencia debe pesar menos de 5 MB.'));
    if(!files.length&&!link)return Promise.reject(new Error('Adjunta la captura del anuncio y de cómo llegó el cliente, o pega un enlace.'));
    return Promise.all(files.map(function(x){return new Promise(function(ok,ko){var r=new FileReader();r.onload=function(){ok({name:x.name,data:String(r.result)});};r.onerror=function(){ko(new Error('No se pudo leer '+x.name));};r.readAsDataURL(x);});}))
      .then(function(list){return {files:list,link:link,note:document.getElementById('adsNote').value.trim(),byDeer:document.getElementById('adsDeer').checked};});
  }
  var other=document.getElementById('other');
  if(other)other.addEventListener('click',function(){
    document.getElementById('known').hidden=true;document.getElementById('who').hidden=false;
    var k=f.querySelector('input[name=known]');if(k)k.remove();
    var n=f.querySelector('input[name=name]'),m=f.querySelector('input[name=email]');n.required=true;m.required=true;n.focus();
  });
  f.addEventListener('submit',function(e){
    e.preventDefault();err.hidden=true;
    var d=new FormData(f),o={};d.forEach(function(v,k){if(k!=='options'&&k!=='extra'&&k.indexOf('pay_')!==0)o[k]=v;});o.accept=!!f.accept.checked;
    o.extras=[].slice.call(f.querySelectorAll('input[name=extra]:checked')).map(function(b){return Number(b.value);});
    o.pay={};[].slice.call(f.querySelectorAll('input[name^=pay_]:checked')).forEach(function(b){o.pay[b.getAttribute('data-i')]=b.value;});
    if(boxes.length){o.options=boxes.filter(function(b){return b.checked;}).map(function(b){return b.value;});if(!o.options.length)return fail('Elige al menos una opción, o la propuesta completa.');}
    if(f.querySelector('input[name=option]')&&!o.option)return fail('Elige la opción que apruebas.');
    var asKnown=!!f.querySelector('input[name=known]');
    if(!asKnown&&!String(o.name||'').trim())return fail('Escribe tu nombre.');
    if(!asKnown&&!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(o.email||'').trim()))return fail('Escribe un correo válido.');
    if(!o.accept)return fail('Marca que aceptas la propuesta.');
    var label=btn.textContent;btn.disabled=true;btn.textContent='Enviando…';
    readAds().then(function(ads){if(ads)o.ads=ads;return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});})
      .then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||'No se pudo enviar.');});})
      .then(function(){document.getElementById('form-card').hidden=true;document.getElementById('done').hidden=false;window.scrollTo(0,0);})
      .catch(function(x){fail(x.message);btn.disabled=false;btn.textContent=label;});
  });
})();
</script>
</main></body></html>`;
}

/** En la propuesta publicada, el botón de aprobar (antes un mailto) lleva a /{slug}/aprobar. */
export function approveScript(slug: string): string {
  const url = JSON.stringify(`/${slug}/aprobar`);
  return `<script>(function(){var u=${url};window.DS_APPROVE_URL=u;function fix(){var a=document.querySelectorAll('a[href^="mailto:"]');for(var i=0;i<a.length;i++){if(/Aprobaci/i.test(decodeURIComponent(a[i].getAttribute('href')||''))){a[i].setAttribute('href',u);a[i].removeAttribute('target');}}}fix();document.addEventListener('DOMContentLoaded',fix);})();</script>`;
}

// Límite por IP: 5 aprobaciones por hora (el formulario es público).
const hits = new Map<string, number[]>();
function rateLimit(ip: string) {
  const t = Date.now();
  const recent = (hits.get(ip) ?? []).filter((x) => t - x < 3_600_000);
  if (recent.length >= 5) throw new HttpError(429, 'Demasiados intentos. Espera un rato o escríbenos a ceo@deersystems.net.');
  recent.push(t);
  hits.set(ip, recent);
}

export async function handleApprovalPage(req: IncomingMessage, res: ServerResponse, proposal: Proposal): Promise<void> {
  const data = await generatedData(proposal);
  const options = optionsOf(data);
  const multi = combinable(data, options);
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY',
    });
    return void res.end(req.method === 'HEAD' ? undefined : page(proposal, data, options, multi, alreadyApproved(proposal.id), proposalClient(proposal.id)));
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Método no permitido.');

  // Con Nexo Bot puede venir la evidencia de pauta (archivos en base64).
  const withNexo = !!nexobotRequest(data?.meta?.aprobacion?.nexobot);
  const body = await readJson(req, withNexo ? APPROVAL_BODY_WITH_ADS : 16 * 1024);
  // Campo trampa: solo lo llenan los robots. Se responde como si todo fuera bien.
  if (str(body.website, 200)) return json(res, 200, { ok: true });
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '')
    .split(',')[0]
    .trim();
  // Cliente ya conocido: sin cambiar de persona, se usan sus datos guardados.
  const client = proposalClient(proposal.id);
  const known = client ? knownContact(client) : null;
  const useKnown = !!known && known.email !== '' && !str(body.email, 200);
  const name = useKnown ? known.name : str(body.name, 160);
  const email = useKnown ? known.email : str(body.email, 200).toLowerCase();
  if (!name) throw new HttpError(400, 'Escribe tu nombre.');
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Escribe un correo válido.');
  if (body.accept !== true) throw new HttpError(400, 'Marca que aceptas la propuesta.');
  // Con opciones que se suman llega la lista (`options`); con alternativas, una sola (`option`).
  const wanted = new Set(multi && Array.isArray(body.options) ? body.options.map((x) => str(x, 20)) : [str(body.option, 20)]);
  const chosen = options.filter((o) => wanted.has(o.id));
  if (options.length && (!chosen.length || (!multi && chosen.length > 1)))
    throw new HttpError(400, multi ? 'Elige al menos una opción, o la propuesta completa.' : 'Elige la opción que apruebas.');
  if (multi) {
    const done = alreadyApproved(proposal.id);
    const repeated = chosen.filter((o) => done.has(o.id));
    if (repeated.length)
      throw new HttpError(
        409,
        `${repeated.map(shortName).join(', ')} ya ${repeated.length > 1 ? 'están aprobadas' : 'está aprobada'}. Recarga la página para ver lo que falta.`,
      );
  }
  const option = chosen.length ? combined(chosen, options) : undefined;
  // Propuesta de plantilla: lo incluido, los adicionales marcados y cómo paga cada mensualidad. Queda en la aprobación
  // (lo ves tú en Propuestas y lo lee la IA del plan) y en el correo de confirmación.
  const currency = data?.meta?.aprobacion?.moneda === 'USD' ? 'USD' : 'COP';
  const concepts = conceptsOf(data);
  const wantedExtras = new Set(
    (Array.isArray(body.extras) ? body.extras : []).map(Number).filter((i) => Number.isInteger(i) && concepts[i]?.opcional),
  );
  const pay = (body.pay && typeof body.pay === 'object' ? body.pay : {}) as Record<string, unknown>;
  const choice = concepts.length ? describeChoice(concepts, wantedExtras, pay, currency) : null;
  // Solo cuentan los envíos válidos: un error al llenar el formulario no bloquea al cliente.
  rateLimit(ip);
  // Nexo Bot: el cliente final llega por pauta de la agencia (evidencia guardada; Nexo Bot la revisa).
  const ads = withNexo && body.ads ? await readAds(body.ads) : null;

  // Doble clic o reenvío: si ya aprobó lo mismo en las últimas 24 h y sigue abierta, no se repite.
  // Otra opción (p. ej. la fase siguiente) sí entra como aprobación nueva.
  const dup = sqlite
    .prepare(
      "SELECT id FROM proposal_approvals WHERE proposal_id = ? AND email = ? AND option_id = ? AND status IN ('generando', 'listo', 'error') AND created_at > ?",
    )
    .get(proposal.id, email, option?.id ?? '', new Date(Date.now() - 86_400_000).toISOString());
  if (dup) return json(res, 200, { ok: true });

  const t = now();
  const { lastInsertRowid } = sqlite
    .prepare(
      `INSERT INTO proposal_approvals (proposal_id, version, option_id, option_name, option_summary, name, email, company, phone, notes, ip, user_agent, status, client_id, choice, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'generando', ?, ?, ?, ?)`,
    )
    .run(
      proposal.id,
      proposal.version,
      option?.id ?? '',
      option?.name ?? choice?.name ?? '',
      option?.summary ?? choice?.text ?? '',
      name,
      email,
      client ? client.name : str(body.company, 160),
      str(body.phone, 60) || (useKnown ? known.phone : ''),
      [choice?.text ?? '', str(body.notes, 2000)].filter(Boolean).join('\n'),
      ip.slice(0, 64),
      String(req.headers['user-agent'] ?? '').slice(0, 300),
      client?.id ?? null,
      concepts.length ? JSON.stringify({ extras: [...wantedExtras], pay }) : null,
      t,
      t,
    );
  const id = Number(lastInsertRowid);
  json(res, 200, { ok: true });

  const title = data?.meta?.titulo || proposal.title || proposal.slug;
  notify('proposal_approved', {
    actor: null,
    projectId: null,
    title: `${name} aprobó «${title}»`,
    body: `${option ? `${option.name}. ` : choice ? `${choice.name}. ` : ''}Estamos armando el plan de trabajo con IA para que lo revises.`,
    path: `/propuestas/${proposal.id}/aprobar?aprobacion=${id}`,
  });
  void confirmToClient(email, name, title, option?.name ?? choice?.text ?? '');
  void generatePlan(id);
  // Nexo Bot: la agencia aprobó el plan de su cliente final; se crea en su cuenta, en implementación.
  const nexo = nexobotRequest(data?.meta?.aprobacion?.nexobot);
  if (nexo) void provisionApproval(id, nexo, ads);
}

async function confirmToClient(to: string, name: string, title: string, option: string) {
  if (!google.connectionStatus().connected) return;
  try {
    await google.sendMail(mail.proposalApproved({ to, name, proposalTitle: title, option }));
  } catch (err) {
    console.error('No se pudo enviar la confirmación de aprobación:', err);
  }
}

/** Si antes aprobó otras partes de la misma propuesta, la IA arma solo lo nuevo, como continuación. */
function earlierNote(a: ApprovalRow): string {
  const prev = sqlite
    .prepare("SELECT option_name FROM proposal_approvals WHERE proposal_id = ? AND id < ? AND status != 'descartada' AND option_name != '' ORDER BY id")
    .all(a.proposal_id, a.id) as { option_name: string }[];
  if (!prev.length) return '';
  return `Ya había aprobado antes ${prev.map((r) => `«${r.option_name}»`).join(', ')}, que ya está en marcha: este plan es SOLO para lo que aprueba ahora y se suma al proyecto existente. No repitas fases, tareas, reuniones de arranque ni pagos de lo anterior.`;
}

/** Arma el plan con IA (fases, tareas, reuniones) y le pone el plan de pagos exacto de la propuesta. */
export async function generatePlan(id: number): Promise<void> {
  const a = getApproval(id);
  const proposal = a ? getProposal(a.proposal_id) : undefined;
  if (!a || !proposal) return;
  setApproval(id, { status: 'generando', error: null });
  // La versión que el cliente aprobó, aunque después se haya reemplazado la propuesta.
  const approved = { ...proposal, version: a.version };
  try {
    const { draft, ai } = await extractDraft(approved, {
      option: a.option_name ? { name: a.option_name, summary: a.option_summary, multiple: a.option_id.includes(',') } : null,
      notes: [a.notes ? `Comentarios del cliente al aprobar: ${a.notes}` : '', earlierNote(a)].filter(Boolean).join('\n'),
    });
    draft.approvalNotes = a.notes;
    const data = await generatedData(approved);
    const concepts = conceptsOf(data);
    if (concepts.length) {
      // Propuesta de plantilla: los pagos salen de lo que el cliente aprobó (adicionales y pago anual incluidos).
      const choice = choiceOf(a, concepts);
      const plan = paymentsFromChoice(data, concepts, choice);
      draft.payments = plan.payments;
      draft.warnings.push(...plan.warnings);
    } else {
      const exact = paymentsOf(data, a.option_id);
      if (exact) draft.payments = exact;
    }
    const linked = (a as ApprovalRow & { client_id: number | null }).client_id;
    const client = linked ? db.getClient(linked) : undefined;
    if (client) {
      // Cliente que ya existe: el proyecto es para él, con sus datos guardados (aunque apruebe otra persona de su empresa).
      const k = knownContact(client);
      draft.clientEmail = k.email;
      draft.contactName = k.name;
      draft.clientName = client.name;
      draft.clientPhone = k.phone || a.phone;
      if (a.email !== k.email) draft.approvalNotes = [`Aprobó ${a.name} (${a.email}) a nombre de ${client.name}.`, a.notes].filter(Boolean).join('\n');
    } else {
      // Quien aprobó es el contacto del cliente: su correo es el del acceso al portal.
      draft.clientEmail = a.email;
      draft.contactName = a.name;
      draft.clientName = draft.clientName || a.company || a.name;
      draft.clientPhone = draft.clientPhone || a.phone;
    }
    setApproval(id, {
      status: 'listo',
      draft: JSON.stringify(draft),
      ai: JSON.stringify(ai),
    });
    notify('proposal_approved', {
      actor: null,
      projectId: null,
      title: `Plan listo para revisar: «${proposal.title || proposal.slug}»`,
      body: `Aprobada por ${a.name}. Revisa y ajusta el plan antes de crear el proyecto.`,
      path: `/propuestas/${proposal.id}/aprobar?aprobacion=${id}`,
    });
  } catch (err) {
    const message = err instanceof AiError || err instanceof HttpError ? err.message : 'Error inesperado al generar el plan.';
    if (!(err instanceof AiError)) console.error(err);
    setApproval(id, { status: 'error', error: message });
    notify('proposal_approved', {
      actor: null,
      projectId: null,
      title: `No se pudo armar el plan de «${proposal.title || proposal.slug}»`,
      body: `${message} Ábrelo para reintentar.`,
      path: `/propuestas/${proposal.id}/aprobar?aprobacion=${id}`,
    });
  }
}

/** Para la pantalla de revisión en Partners: la aprobación con su plan. */
export function approvalDetail(a: ApprovalRow) {
  const draft = a.draft ? (JSON.parse(a.draft) as Draft) : null;
  const linked = (a as ApprovalRow & { client_id: number | null }).client_id;
  const existing = (linked ? db.getClient(linked) : undefined) ?? (draft?.clientEmail ? db.getClientByEmail(draft.clientEmail) : undefined);
  return {
    approval: approvalSummary(a),
    draft,
    ai: a.ai ? JSON.parse(a.ai) : null,
    existingClientId: existing?.id ?? null,
    nexobot: nexobotApproval(a.id),
  };
}

export function closeApproval(id: number, status: 'convertida' | 'descartada', projectId?: number) {
  setApproval(id, { status, ...(projectId ? { project_id: projectId } : {}) });
  if (status === 'convertida' && projectId) linkProject(id, projectId);
}
