/**
 * Pauta aprobada en Nexo Bot: DeerSystems no cobra la implementación. Al enterarse de la aprobación, Partners quita
 * la implementación de las cuotas del proyecto que aún no se pagaron ni están en una cuenta de cobro. Si ya se pagó o
 * ya se facturó, no se toca: queda el aviso para resolverlo a mano (saldo a favor o nota crédito).
 */
import { db as sqlite, getProposal } from '../db.ts';
import * as db from './db.ts';
import { notify } from './notify.ts';
import { parseAds } from './adEvidence.ts';

/** Respaldo si no se puede leer la propuesta: el concepto de la plantilla de agencias. */
const FALLBACK = { names: ['Implementación de Nexo Bot'], value: null as number | null };
const IMPLEMENTATION = /implementaci[oó]n/i;

interface PaymentRow {
  id: number;
  label: string;
  amount: number;
  currency: string;
  paid: number;
  invoice_id: number | null;
}

const money = (n: number, currency: string) =>
  currency === 'USD' ? `US$ ${n.toLocaleString('es-CO', { maximumFractionDigits: 2 })}` : `$${Math.round(n).toLocaleString('es-CO')}`;

/** «Anticipo 50% · Implementación + Dominio» → prefijo «Anticipo 50%» y conceptos [Implementación, Dominio]. */
function splitLabel(label: string): { prefix: string; names: string[] } {
  const i = label.indexOf(' · ');
  if (i < 0) return { prefix: '', names: [label.trim()] };
  return { prefix: label.slice(0, i), names: label.slice(i + 3).split(' + ').map((s) => s.trim()) };
}

/** Los conceptos de pago único de implementación de la propuesta que aprobó la agencia, con su valor. */
async function implementationConcepts(projectId: number): Promise<{ names: string[]; value: number | null; values: Map<string, number> }> {
  const a = sqlite
    .prepare('SELECT proposal_id, version FROM proposal_approvals WHERE project_id = ? AND nexobot_plan IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get(projectId) as { proposal_id: number; version: number } | undefined;
  const proposal = a ? getProposal(a.proposal_id) : undefined;
  if (!a || !proposal) return { ...FALLBACK, values: new Map() };
  // Import diferido: approvals.ts importa nexobot.ts, que importa este módulo.
  const { generatedData, conceptsOf } = await import('./approvals.ts');
  const concepts = conceptsOf(await generatedData({ ...proposal, version: a.version }));
  const values = new Map(concepts.filter((c) => c.periodo === 'unico').map((c) => [c.concepto, c.valor]));
  const impl = concepts.filter((c) => c.periodo === 'unico' && IMPLEMENTATION.test(c.concepto));
  if (!impl.length) return { ...FALLBACK, values };
  return { names: impl.map((c) => c.concepto), value: impl.reduce((s, c) => s + c.valor, 0), values };
}

/**
 * Quita la implementación de las cuotas pendientes del proyecto si la pauta está aprobada. Se hace una sola vez
 * (queda marcada en la pauta con `waivedAt`) y deja el detalle en la bitácora interna del proyecto.
 */
export async function waiveImplementation(projectId: number): Promise<void> {
  const row = sqlite.prepare('SELECT name, nexobot_end_client, nexobot_ads FROM projects WHERE id = ?').get(projectId) as
    | { name: string; nexobot_end_client: string | null; nexobot_ads: string | null }
    | undefined;
  const ads = parseAds(row?.nexobot_ads);
  if (!row || !ads || ads.status !== 'approved' || ads.waivedAt) return;

  const impl = await implementationConcepts(projectId);
  const isImpl = (n: string) => impl.names.includes(n);
  const payments = sqlite
    .prepare('SELECT id, label, amount, currency, paid, invoice_id FROM payments WHERE project_id = ? ORDER BY position, id')
    .all(projectId) as unknown as PaymentRow[];

  const removed: string[] = [];
  const reduced: string[] = [];
  const blocked: string[] = [];
  const now = new Date().toISOString();
  for (const p of payments) {
    const { prefix, names } = splitLabel(p.label);
    if (!names.some(isImpl)) continue;
    if (p.paid || p.invoice_id) {
      blocked.push(`${p.label} (${money(p.amount, p.currency)}, ${p.paid ? 'ya pagada' : 'en una cuenta de cobro'})`);
      continue;
    }
    const rest = names.filter((n) => !isImpl(n));
    if (!rest.length) {
      sqlite.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
      removed.push(`${p.label} (${money(p.amount, p.currency)})`);
      continue;
    }
    // Cuota que junta la implementación con otros conceptos: se descuenta la parte de la implementación.
    const total = names.reduce((s, n) => s + (impl.values.get(n) ?? NaN), 0);
    const implTotal = names.filter(isImpl).reduce((s, n) => s + (impl.values.get(n) ?? NaN), 0);
    if (!Number.isFinite(total) || !Number.isFinite(implTotal) || total <= 0) {
      blocked.push(`${p.label} (${money(p.amount, p.currency)}, junta la implementación con otros conceptos)`);
      continue;
    }
    const amount = Math.round((p.amount - (p.amount * implTotal) / total) * 100) / 100;
    if (amount <= 0) {
      sqlite.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
      removed.push(`${p.label} (${money(p.amount, p.currency)})`);
      continue;
    }
    const label = `${prefix ? `${prefix} · ` : ''}${rest.join(' + ')}`.slice(0, 160);
    sqlite.prepare('UPDATE payments SET label = ?, amount = ?, percent = NULL, updated_at = ? WHERE id = ?').run(label, amount, now, p.id);
    reduced.push(`${p.label}: de ${money(p.amount, p.currency)} a ${money(amount, p.currency)}`);
  }

  sqlite.prepare('UPDATE projects SET nexobot_ads = ? WHERE id = ?').run(JSON.stringify({ ...ads, waivedAt: now, waiveBlocked: blocked.length > 0 }), projectId);
  const who = row.nexobot_end_client || row.name;
  db.logActivity({ projectId, actorKind: 'system', actorName: 'Partners', type: 'nexobot_ads_waived', data: { removed, reduced, blocked }, internal: true });
  const done = [...removed.map((s) => `Se anuló ${s}.`), ...reduced.map((s) => `Se descontó la implementación de ${s}.`)];
  notify('proposal_approved', {
    actor: null,
    projectId: null,
    title: blocked.length ? `Pauta aprobada: revisa el cobro de implementación de ${who}` : `Pauta aprobada: se anuló la implementación de ${who}`,
    body: [
      ...done,
      ...(blocked.length ? [`No se tocó, resuélvelo a mano (saldo a favor o nota crédito): ${blocked.join('; ')}.`] : []),
      ...(!done.length && !blocked.length ? ['No había cuotas de implementación pendientes en el proyecto.'] : []),
    ].join(' '),
    path: `/proyectos/${projectId}`,
  });
}
