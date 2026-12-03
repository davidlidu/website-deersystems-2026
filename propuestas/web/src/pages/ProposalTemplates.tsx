import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { QuoteRequest, RequestDraft } from './QuoteRequests';

/** La solicitud del correo para la que se está creando la propuesta (si la hay). */
const RequestCtx = createContext<QuoteRequest | null>(null);
import { api, ApiError, useApi } from '../lib';
import { Empty, ErrorBox, Loading, MoneyInput, useAction, useToast } from '../ui';
import type { ProposalRow } from './Proposals';

/**
 * Plantillas de propuestas: los planes para agencias y las propuestas a la medida, guardados como datos.
 * Con «Usar» se publica una propuesta con la marca (y botón de aprobar) para un cliente, lista para enviar.
 */

type Billing = 'unico' | 'mensual' | 'anual' | 'hora';
type Category = 'agencia' | 'personalizada';
type TemplateType = 'web' | 'tienda' | 'chatbot' | 'mantenimiento' | 'marketing' | 'software' | 'otro';
/** Tipos de plantilla, en el orden en que se muestran. */
const TYPES: { key: TemplateType; label: string; icon: string }[] = [
  { key: 'web', label: 'Sitios web y landing pages', icon: '🌐' },
  { key: 'tienda', label: 'Tiendas en línea', icon: '🛒' },
  { key: 'chatbot', label: 'Chatbots e IA', icon: '🤖' },
  { key: 'mantenimiento', label: 'Mantenimiento y soporte', icon: '🛠️' },
  { key: 'marketing', label: 'Marketing', icon: '📣' },
  { key: 'software', label: 'Software a la medida', icon: '🧩' },
  { key: 'otro', label: 'Otras', icon: '📄' },
];
const typeLabel = (k: TemplateType) => TYPES.find((t) => t.key === k)?.label ?? 'Otras';
/** Igual que en el servidor (inferType): para el tipo sugerido mientras escribes una plantilla nueva. */
function guessType(name: string, title: string): TemplateType {
  const t = `${name} ${title}`.toLowerCase();
  if (/mantenimiento|soporte|hosting|ajustes|por horas|bolsa de horas/.test(t)) return 'mantenimiento';
  if (/nexo ?bot|chatbot|agente|inteligencia artificial|\bia\b|whatsapp|asistente/.test(t)) return 'chatbot';
  if (/shopify|tienda|e-?commerce|woocommerce/.test(t)) return 'tienda';
  if (/email|sms|marketing|campa[ñn]|redes sociales|\bseo\b|pauta|ads\b/.test(t)) return 'marketing';
  if (/wordpress|landing|website|sitio web|p[áa]gina web|\bweb\b/.test(t)) return 'web';
  if (/\bapp\b|aplicaci[óo]n|software|sistema|plataforma|\bcrm\b|\berp\b|automatizaci|integraci|portal/.test(t)) return 'software';
  return 'otro';
}
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

interface Item {
  name: string;
  description: string;
  price: number;
  billing: Billing;
  optional: boolean;
  details: string[];
  /** Mensualidad que el cliente puede pagar por año (12 meses) al aprobar. */
  annual?: boolean;
  /** Horas del ítem (suma de sus actividades): el precio de pago único = horas × tarifa. La tarifa no se muestra. */
  hours?: number;
  /** Actividades con su fase y sus horas: van en la tabla «Detalle» de la propuesta. */
  tasks?: Task[];
}

interface Task {
  name: string;
  phase: string;
  hours: number;
}

interface Phase {
  title: string;
  when: string;
  text: string;
}

/** Costo estimado de generar con IA, antes de gastar. */
export interface Estimate {
  model: string;
  inputTokens: number;
  outputTokens: number;
  files: number;
  costUsd: number | null;
  maxUsd: number | null;
}

interface Rates {
  cop: number;
  usd: number;
}

export interface TemplateData {
  phases?: Phase[];
  title: string;
  agency: string;
  endClient: string;
  intro: string;
  currency: 'COP' | 'USD';
  items: Item[];
  includes: string[];
  terms: string[];
  validityDays: number;
  /** Plazo de implementación, p. ej. «Máximo 1 mes desde la aprobación». */
  timeline?: string;
  /** Nexo Bot para agencias: al aprobar, se crea el cliente final en la agencia con este plan. */
  nexobotPlan?: NexoPlan;
  /** Mensualidad pactada con la agencia (Nexo Bot la cobra en lugar del precio de su nivel). */
  nexobotPrice?: number;
  /** Permanencia mínima en meses desde la salida en vivo. */
  nexobotCommitment?: number;
}

type NexoPlan = 'starter' | 'premium' | 'advance';
/** Planes de Nexo Bot (precio de lista y topes, como en pricing.ts de Nexo Bot). */
const NEXO_PLANS: Record<NexoPlan, { label: string; price: number; summary: string }> = {
  starter: { label: 'Starter', price: 590_000, summary: 'Hasta 800 conversaciones al mes, 2 canales y 2 integraciones' },
  premium: { label: 'Premium', price: 1_150_000, summary: 'Hasta 1.800 conversaciones al mes, 3 canales y 4 integraciones' },
  advance: { label: 'Advance', price: 1_490_000, summary: 'Hasta 3.000 conversaciones al mes, 6 canales y 6 integraciones' },
};
/** Precio de agencia por defecto: nivel Partner (30% sobre la lista), redondeado a miles. */
const agencyPrice = (p: NexoPlan) => Math.round((NEXO_PLANS[p].price * 0.7) / 1000) * 1000;

export const COMMITMENTS = [0, 3, 6, 12] as const;
const commitmentLabel = (m: number) => (m === 0 ? 'Sin permanencia' : m === 12 ? '1 año' : `${m} meses`);

/** Lo negociado con la agencia para este cliente final. */
interface NexoDeal {
  plan: NexoPlan;
  monthly: number;
  /** true = la mensualidad es un precio pactado: Nexo Bot la cobra así, no con el precio de su nivel. */
  fixedPrice: boolean;
  /** null = implementación sin costo. */
  implementation: number | null;
  commitment: number;
  /** Condición especial que se agrega a los términos. */
  special: string;
}

/**
 * Aplica lo negociado a la propuesta: plan y mensualidad en el primer ítem mensual, la implementación (con su valor o
 * sin costo) en el primer pago único, y la permanencia y la condición especial en los términos.
 */
function withNexoPlan(d: TemplateData, deal: NexoDeal): TemplateData {
  const { plan, monthly, implementation, commitment } = deal;
  const commitText = commitment ? ` Permanencia mínima de ${commitmentLabel(commitment)} desde la salida en vivo.` : '';
  let monthDone = false;
  let implDone = false;
  let freeImpl: Item | null = null;
  const items = d.items.flatMap((it): Item[] => {
    if (!monthDone && it.billing === 'mensual' && !it.optional) {
      monthDone = true;
      return [
        {
          ...it,
          name: `Plan ${NEXO_PLANS[plan].label} de Nexo Bot (precio de agencia)`,
          description: `${NEXO_PLANS[plan].summary}. Se cobra desde la salida en vivo, en la cuenta mensual de la agencia.${commitText}`,
          price: monthly,
        },
      ];
    }
    if (!implDone && it.billing === 'unico' && !it.optional) {
      implDone = true;
      if (implementation === null) {
        freeImpl = it;
        return [];
      }
      return [{ ...it, price: implementation }];
    }
    return [it];
  });
  const impl = freeImpl as Item | null;
  const includes = impl ? [`${impl.name} sin costo${impl.details.length ? `: ${impl.details.join('; ').toLowerCase()}` : ''}`, ...d.includes] : d.includes;
  // Lo negociado va primero: la propuesta muestra solo los primeros términos.
  const terms = [
    ...(deal.special.trim() ? [deal.special.trim()] : []),
    ...(commitment
      ? [
          `Permanencia mínima de ${commitmentLabel(commitment)} contados desde la salida en vivo. Si la agencia cancela antes, se cobran las mensualidades que falten para completarla.`,
        ]
      : []),
    ...d.terms.map((t) => (impl && /implementaci[oó]n se paga/i.test(t) ? 'La implementación no tiene costo: arranca al aprobar la propuesta.' : t)),
  ];
  return {
    ...d,
    nexobotPlan: plan,
    nexobotPrice: deal.fixedPrice ? monthly : undefined,
    nexobotCommitment: commitment || undefined,
    items,
    includes,
    terms,
  };
}

interface Template {
  id: number;
  name: string;
  type: TemplateType;
  category: Category;
  base: boolean;
  uses: number;
  updatedAt: string;
  data: TemplateData;
  totals: Record<Billing, number>;
}

interface ClientOption {
  id: number;
  name: string;
  /** Agencia de Nexo Bot ligada a este cliente. */
  nexobot_agency_id?: string | null;
}

const BILLING: Record<Billing, string> = { unico: 'Pago único', mensual: 'Mensual', anual: 'Anual', hora: 'Por hora' };
const PERIOD: Record<Billing, string> = { unico: 'único', mensual: '/ mes', anual: '/ año', hora: '/ hora' };
const money = (n: number, c: TemplateData['currency']) => (c === 'USD' ? `USD $${n.toLocaleString('es-CO')}` : `$${n.toLocaleString('es-CO')}`);

const emptyItem = (): Item => ({ name: '', description: '', price: 0, billing: 'unico', optional: false, details: [] });
const emptyData = (): TemplateData => ({
  title: '',
  agency: '',
  endClient: '',
  intro: '',
  currency: 'COP',
  items: [emptyItem()],
  includes: [],
  terms: ['Pagos: 50% para iniciar y 50% al entregar.', 'Valores en pesos colombianos (COP).'],
  validityDays: 30,
});

/** Igual que slugify() del servidor. */
const slugify = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);

const defaultSlug = (d: TemplateData) => {
  const who = d.endClient || d.agency;
  return slugify(who && !d.title.toLowerCase().includes(who.toLowerCase()) ? `${d.title} ${who}` : d.title);
};

function totalsLine(t: Pick<Template, 'totals'>, c: TemplateData['currency']) {
  return (Object.keys(PERIOD) as Billing[])
    .filter((b) => t.totals[b] > 0)
    .map((b) => `${money(t.totals[b], c)} ${PERIOD[b]}`)
    .join(' · ');
}

type Editing = { id: number | null; name: string; category: Category; type?: TemplateType; data: TemplateData };

export function ProposalTemplates({
  onPublished,
  request = null,
  draft = null,
  onCancelRequest,
}: {
  onPublished: (p: ProposalRow, send: boolean) => void;
  request?: QuoteRequest | null;
  draft?: RequestDraft | null;
  onCancelRequest?: () => void;
}) {
  return (
    <RequestCtx.Provider value={request}>
      {request && <RequestBanner request={request} draft={draft} onCancel={onCancelRequest} />}
      <TemplatesBody onPublished={onPublished} draft={draft} />
    </RequestCtx.Provider>
  );
}

function RequestBanner({ request, draft, onCancel }: { request: QuoteRequest; draft: RequestDraft | null; onCancel?: () => void }) {
  const skipped = draft?.attachments?.skipped ?? [];
  return (
    <div className="push-card qreq-banner">
      <div>
        <strong>Propuesta para la solicitud de {request.company || request.fromName || request.fromEmail}</strong>
        <p className="hint">
          «{request.subject}» ·{' '}
          {draft
            ? `La IA la armó con el correo${draft.attachments?.read.length ? ` y ${draft.attachments.read.length} adjunto(s): ${draft.attachments.read.join(', ')}` : ''}${draft.ai ? ` (${draft.ai.model}, costó ${draft.ai.costUsd ? `US$${draft.ai.costUsd.toFixed(3).replace('.', ',')}` : 'sin costo informado'})` : ''}. Revisa las actividades, las horas y los valores, guárdala y publícala.`
            : 'Elige una plantilla y usa «Usar»: al publicarla podrás responder el correo con ella.'}
          {skipped.length > 0 && ` No se pudieron leer: ${skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.`}
        </p>
      </div>
      {onCancel && (
        <button className="btn btn--outline btn--sm" onClick={onCancel}>
          Volver a la solicitud
        </button>
      )}
    </div>
  );
}

function TemplatesBody({ onPublished, draft }: { onPublished: (p: ProposalRow, send: boolean) => void; draft: RequestDraft | null }) {
  const { data, error, loading, reload, setData } = useApi<Template[]>('proposal-templates');
  const [editing, setEditing] = useState<Editing | null>(
    draft ? { id: null, name: draft.name, category: 'personalizada', data: { ...draft.data, items: draft.data.items.length ? draft.data.items : [emptyItem()] } } : null,
  );
  const [ai, setAi] = useState(false);
  const [using, setUsing] = useState<{ id: number; name: string; data: TemplateData } | null>(null);
  const [previewing, setPreviewing] = useState<{ id: number; html: string } | null>(null);
  const [typeFilter, setTypeFilter] = useState<TemplateType | 'todas'>('todas');
  const [audience, setAudience] = useState<Category | 'todas'>('todas');
  const [q, setQ] = useState('');
  const { busy, run } = useAction();
  const toast = useToast();

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const list = data!;

  const saved = (t: Template) => {
    setData(list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t]);
    return t;
  };

  if (editing) {
    return (
      <TemplateEditor
        initial={editing}
        onCancel={() => setEditing(null)}
        onSaved={(t) => {
          saved(t);
          setEditing({ id: t.id, name: t.name, category: t.category, type: t.type, data: t.data });
        }}
        onUse={(t, d) => setUsing({ id: t.id, name: t.name, data: d })}
        using={using}
        onCloseUse={() => setUsing(null)}
        onPublished={(p, send) => {
          setUsing(null);
          reload();
          onPublished(p, send);
        }}
      />
    );
  }

  // Filtros: por tipo de servicio, para quién (agencias o personalizadas) y búsqueda por nombre, título o cliente.
  const words = fold(q).split(/\s+/).filter(Boolean);
  const matches = (t: Template) => {
    if (audience !== 'todas' && t.category !== audience) return false;
    if (!words.length) return true;
    const hay = fold([t.name, t.data.title, t.data.agency, t.data.endClient, typeLabel(t.type)].join(' '));
    return words.every((w) => hay.includes(w));
  };
  const visible = list.filter(matches);
  const countOf = (k: TemplateType) => visible.filter((t) => t.type === k).length;
  const shownTypes = TYPES.filter((ty) => (typeFilter === 'todas' || typeFilter === ty.key) && countOf(ty.key) > 0);
  // Dentro de cada tipo: primero las de agencias, luego las personalizadas; por nombre.
  const sorted = (rows: Template[]) =>
    [...rows].sort((a, b) => (a.category === b.category ? a.name.localeCompare(b.name, 'es') : a.category === 'agencia' ? -1 : 1));

  return (
    <>
      <DesignCard />
      <RatesCard />
      <div className="tpl-toolbar">
        <p>
          Elige una plantilla, ajústala para el cliente y publícala: queda en propuestas con su enlace y el botón de aprobar, lista para enviar por
          correo.
        </p>
        <span className="actions actions--tight">
          <button className="btn btn--outline btn--sm" onClick={() => setAi(true)}>
            ✨ Crear con IA
          </button>
          <button className="btn btn--primary btn--sm" onClick={() => setEditing({ id: null, name: '', category: 'personalizada', data: emptyData() })}>
            + Propuesta personalizada
          </button>
        </span>
      </div>

      <div className="filters tpl-filters">
        <button className={`chip${typeFilter === 'todas' ? ' is-active' : ''}`} onClick={() => setTypeFilter('todas')}>
          Todas <span className="mono">{visible.length}</span>
        </button>
        {TYPES.filter((ty) => list.some((t) => t.type === ty.key)).map((ty) => (
          <button key={ty.key} className={`chip${typeFilter === ty.key ? ' is-active' : ''}`} onClick={() => setTypeFilter(typeFilter === ty.key ? 'todas' : ty.key)}>
            {ty.icon} {ty.label} <span className="mono">{countOf(ty.key)}</span>
          </button>
        ))}
      </div>
      <div className="filters tpl-filters">
        {(['todas', 'agencia', 'personalizada'] as const).map((a) => (
          <button key={a} className={`chip${audience === a ? ' is-active' : ''}`} onClick={() => setAudience(a)}>
            {{ todas: 'Para todos', agencia: 'Para agencias', personalizada: 'Personalizadas' }[a]}
          </button>
        ))}
        <span className="input input--search input--chip">
          <input type="search" placeholder="Buscar por nombre, título o cliente…" aria-label="Buscar plantillas" value={q} onChange={(e) => setQ(e.target.value)} />
        </span>
      </div>

      {shownTypes.length === 0 && (
        <Empty>
          {list.length ? 'Ninguna plantilla coincide con el filtro.' : 'Aún no tienes plantillas: crea una propuesta personalizada o una con IA.'}
        </Empty>
      )}
      {shownTypes.map((ty) => {
        const rows = sorted(visible.filter((t) => t.type === ty.key));
        return (
          <section className="section" key={ty.key}>
            <div className="section__head">
              <h2>
                {ty.icon} {ty.label}
              </h2>
              <span className="mono">{rows.length}</span>
            </div>
            <div className="list">
              {rows.map((t) => (
                <article key={t.id} className="item card tpl">
                  <div>
                    <div className="item__title">
                      {t.name}
                      <span className="tag">{t.category === 'agencia' ? 'Agencias' : 'Personalizada'}</span>
                      {t.base && <span className="tag">Base</span>}
                    </div>
                    <div className="tpl__sub">
                      {t.data.title}
                      {(t.data.agency || t.data.endClient) && <> · para {[t.data.agency, t.data.endClient].filter(Boolean).join(' / ')}</>}
                    </div>
                    <div className="item__meta">
                      <span>{totalsLine(t, t.data.currency) || 'Sin valores'}</span>
                      {t.data.items.some((i) => i.optional) && <span>+ {t.data.items.filter((i) => i.optional).length} opcionales</span>}
                      <span>{t.uses ? `Usada ${t.uses} ${t.uses === 1 ? 'vez' : 'veces'}` : 'Sin usar'}</span>
                    </div>
                  </div>
                  <div className="item__actions">
                    <button className="btn btn--primary btn--sm" onClick={() => setUsing({ id: t.id, name: t.name, data: t.data })}>
                      Usar
                    </button>
                    <button
                      className="btn btn--outline btn--sm"
                      disabled={busy}
                      title="Ver la propuesta tal como la verá el cliente"
                      onClick={() => run(async () => setPreviewing({ id: t.id, html: await previewHtml(t.data) }))}
                    >
                      Vista previa
                    </button>
                    <button className="btn btn--outline btn--sm" onClick={() => setEditing({ id: t.id, name: t.name, category: t.category, type: t.type, data: t.data })}>
                      Editar
                    </button>
                    <button
                      className="btn btn--outline btn--sm"
                      onClick={() => setEditing({ id: null, name: `${t.name} (copia)`, category: 'personalizada', type: t.type, data: structuredClone(t.data) })}
                    >
                      Duplicar
                    </button>
                    <button
                      className="btn btn--outline btn--sm btn--danger"
                      disabled={busy}
                      onClick={() => {
                        if (!confirm(`¿Eliminar la plantilla «${t.name}»? Las propuestas ya publicadas con ella no cambian.`)) return;
                        run(async () => {
                          await api('DELETE', `proposal-templates/${t.id}`);
                          setData(list.filter((x) => x.id !== t.id));
                          toast('Plantilla eliminada.');
                        });
                      }}
                    >
                      Eliminar
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        );
      })}

      {ai && (
        <AiDialog
          onClose={() => setAi(false)}
          onDraft={(name, d) => {
            setAi(false);
            setEditing({ id: null, name, category: 'personalizada', data: d });
          }}
        />
      )}
      {previewing && (
        <PreviewDialog
          html={previewing.html}
          onClose={() => setPreviewing(null)}
          onUse={() => {
            const t = list.find((x) => x.id === previewing.id);
            setPreviewing(null);
            if (t) setUsing({ id: t.id, name: t.name, data: t.data });
          }}
        />
      )}
      {using && (
        <PublishDialog
          template={using}
          onClose={() => setUsing(null)}
          onPublished={(p, send) => {
            setUsing(null);
            reload();
            onPublished(p, send);
          }}
        />
      )}
    </>
  );
}

// ───────── Editor ─────────

function TemplateEditor({
  initial,
  onCancel,
  onSaved,
  onUse,
  using,
  onCloseUse,
  onPublished,
}: {
  initial: Editing;
  onCancel: () => void;
  onSaved: (t: Template) => void;
  onUse: (t: Template, d: TemplateData) => void;
  using: { id: number; name: string; data: TemplateData } | null;
  onCloseUse: () => void;
  onPublished: (p: ProposalRow, send: boolean) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [category, setCategory] = useState<Category>(initial.category);
  // '' = automático (se deduce del nombre y el título).
  const [type, setType] = useState<TemplateType | ''>(initial.type ?? '');
  const [d, setD] = useState<TemplateData>(initial.data);
  const [preview, setPreview] = useState<string | null>(null);
  const rates = useApi<Rates>('proposal-templates/rates');
  const rate = rates.data ? (d.currency === 'USD' ? rates.data.usd : rates.data.cop) : 0;
  const { busy, run } = useAction();
  const toast = useToast();
  const set = (patch: Partial<TemplateData>) => setD({ ...d, ...patch });
  const setItem = (i: number, patch: Partial<Item>) => set({ items: d.items.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const move = (i: number, by: number) => {
    const items = [...d.items];
    const [x] = items.splice(i, 1);
    items.splice(i + by, 0, x);
    set({ items });
  };

  const save = () =>
    run(async () => {
      const t = await api<Template>(initial.id ? 'PUT' : 'POST', initial.id ? `proposal-templates/${initial.id}` : 'proposal-templates', { name, category, type: type || guessType(name, d.title), data: d });
      onSaved(t);
      toast('Plantilla guardada.');
      return t;
    });

  return (
    <div className="card form-section stack tpl-editor">
      <div className="form-section__head">
        <h2>{initial.id ? 'Editar plantilla' : 'Nueva propuesta personalizada'}</h2>
        <button className="btn btn--outline btn--sm" onClick={onCancel}>
          ← Volver a las plantillas
        </button>
      </div>

      <div className="form-grid">
        <Field label="Nombre de la plantilla (solo para ti)">
          <input value={name} maxLength={160} onChange={(e) => setName(e.target.value)} placeholder="Chatbot Grupo Oral Flex Click Lab" />
        </Field>
        <Field label="Para quién">
          <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
            <option value="agencia">Para agencias</option>
            <option value="personalizada">Personalizada</option>
          </select>
        </Field>
        <Field label="Tipo de servicio">
          <select value={type} onChange={(e) => setType(e.target.value as TemplateType | '')}>
            <option value="">Automático · {typeLabel(guessType(name, d.title))}</option>
            {TYPES.map((ty) => (
              <option key={ty.key} value={ty.key}>
                {ty.icon} {ty.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Título que ve el cliente" wide>
          <input value={d.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} placeholder="Chatbot con inteligencia artificial para…" />
        </Field>
        <Field label="Preparada para (cliente o agencia)">
          <input value={d.agency} maxLength={160} onChange={(e) => set({ agency: e.target.value })} placeholder="Click Lab" />
        </Field>
        <Field label="Cliente final (si es una agencia)">
          <input value={d.endClient} maxLength={160} onChange={(e) => set({ endClient: e.target.value })} placeholder="Grupo Oral Flex" />
        </Field>
        {category === 'agencia' && (
          <Field label="Activa un plan de Nexo Bot al aprobar">
            <select value={d.nexobotPlan ?? ''} onChange={(e) => set({ nexobotPlan: (e.target.value || undefined) as NexoPlan | undefined })}>
              <option value="">No (propuesta normal)</option>
              {(Object.keys(NEXO_PLANS) as NexoPlan[]).map((p) => (
                <option key={p} value={p}>
                  Sí · plan {NEXO_PLANS[p].label} por defecto
                </option>
              ))}
            </select>
          </Field>
        )}
        <label className="field field--wide">
          <span className="field__label">Introducción</span>
          <textarea rows={3} maxLength={3000} value={d.intro} onChange={(e) => set({ intro: e.target.value })} placeholder="Qué se propone y para qué." />
        </label>
        <Field label="Moneda">
          <select value={d.currency} onChange={(e) => set({ currency: e.target.value as TemplateData['currency'] })}>
            <option value="COP">COP (pesos colombianos)</option>
            <option value="USD">USD (dólares)</option>
          </select>
        </Field>
        <Field label="Vigencia (días)">
          <input type="number" min={1} max={365} value={d.validityDays} onChange={(e) => set({ validityDays: Number(e.target.value) || 30 })} />
        </Field>
        <Field label="Plazo de implementación (opcional)" wide>
          <input
            value={d.timeline ?? ''}
            maxLength={160}
            onChange={(e) => set({ timeline: e.target.value })}
            placeholder="Máximo 1 mes desde la aprobación"
          />
        </Field>
      </div>

      <div>
        <h3 className="subhead">Ítems e inversión</h3>
        <div className="tpl-items">
          {d.items.map((it, i) => (
            <div key={i} className={`tpl-item${it.optional ? ' is-optional' : ''}`}>
              <div className="tpl-item__row">
                <span className="input tpl-item__name">
                  <input value={it.name} maxLength={160} placeholder="Concepto (p. ej. Instalación y setup)" onChange={(e) => setItem(i, { name: e.target.value })} />
                </span>
                <span className="input tpl-item__price">
                  <span className="input__prefix">{d.currency === 'USD' ? 'USD $' : '$'}</span>
                  <MoneyInput value={String(it.price || '')} onChange={(v) => setItem(i, { price: Math.round(Number(v) || 0) })} placeholder="0" aria-label="Valor" />
                </span>
                {it.billing === 'unico' && (
                  <span className="input tpl-item__hours" title={rate ? `Horas estimadas: el valor se calcula con la tarifa (${d.currency === 'USD' ? `USD ${rate}` : `$${rate.toLocaleString('es-CO')}`} por hora). El cliente no ve las horas.` : 'Horas estimadas'}>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      readOnly={!!it.tasks?.length}
                      value={it.hours ?? ''}
                      placeholder="h"
                      aria-label="Horas"
                      onChange={(e) => {
                        const hours = Math.max(0, Number(e.target.value) || 0);
                        setItem(i, hours ? { hours, ...(rate ? { price: Math.round(hours * rate) } : {}) } : { hours: undefined });
                      }}
                    />
                    <span className="input__suffix">h</span>
                  </span>
                )}
                <span className="input input--chip">
                  <select value={it.billing} onChange={(e) => setItem(i, { billing: e.target.value as Billing })} aria-label="Cobro">
                    {(Object.keys(BILLING) as Billing[]).map((b) => (
                      <option key={b} value={b}>
                        {BILLING[b]}
                      </option>
                    ))}
                  </select>
                </span>
                <label className="check tpl-item__opt" title="Adicional que el cliente puede sumar; no entra en los totales">
                  <input type="checkbox" checked={it.optional} onChange={(e) => setItem(i, { optional: e.target.checked })} /> Opcional
                </label>
                {it.billing === 'mensual' && (
                  <label className="check tpl-item__opt" title="Al aprobar, el cliente elige pagarlo mes a mes o los 12 meses en un solo pago">
                    <input type="checkbox" checked={!!it.annual} onChange={(e) => setItem(i, { annual: e.target.checked })} /> Pago anual
                  </label>
                )}
                <span className="tpl-item__tools">
                  <button type="button" className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Subir">
                    ↑
                  </button>
                  <button type="button" className="icon-btn" disabled={i === d.items.length - 1} onClick={() => move(i, 1)} aria-label="Bajar">
                    ↓
                  </button>
                  <button type="button" className="icon-btn" onClick={() => set({ items: d.items.filter((_, j) => j !== i) })} aria-label="Quitar ítem">
                    ✕
                  </button>
                </span>
              </div>
              <span className="input">
                <input value={it.description} maxLength={600} placeholder="Descripción (p. ej. hasta 800 chats mensuales)" onChange={(e) => setItem(i, { description: e.target.value })} />
              </span>
              <textarea
                rows={2}
                value={it.details.join('\n')}
                placeholder="Qué incluye: un punto por línea (opcional)"
                onChange={(e) => setItem(i, { details: e.target.value.split('\n') })}
              />
              {it.billing === 'unico' && (
                <Tasks
                  tasks={it.tasks ?? []}
                  phases={d.phases ?? []}
                  onChange={(tasks) => {
                    const hours = tasks.reduce((s, t) => s + (Number(t.hours) || 0), 0);
                    setItem(i, { tasks: tasks.length ? tasks : undefined, ...(tasks.length ? { hours, ...(rate ? { price: Math.round(hours * rate) } : {}) } : {}) });
                  }}
                />
              )}
            </div>
          ))}
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={() => set({ items: [...d.items, emptyItem()] })}>
          + Agregar ítem
        </button>
      </div>

      <Phases phases={d.phases ?? []} onChange={(phases) => set({ phases: phases.length ? phases : undefined })} />

      <div className="form-grid">
        <label className="field">
          <span className="field__label">Qué incluye (un punto por línea, opcional)</span>
          <textarea rows={4} value={d.includes.join('\n')} onChange={(e) => set({ includes: e.target.value.split('\n') })} />
        </label>
        <label className="field">
          <span className="field__label">Condiciones (un punto por línea)</span>
          <textarea rows={4} value={d.terms.join('\n')} onChange={(e) => set({ terms: e.target.value.split('\n') })} />
        </label>
      </div>

      <div className="actions actions--tight">
        <button className="btn btn--primary" disabled={busy} onClick={save}>
          {busy ? 'Guardando…' : 'Guardar plantilla'}
        </button>
        <button
          className="btn btn--outline"
          disabled={busy}
          onClick={() =>
            run(async () => {
              setPreview(await previewHtml(d));
            })
          }
        >
          Vista previa
        </button>
        <button
          className="btn btn--outline"
          disabled={busy}
          title="Se guarda la plantilla y se publica una propuesta para un cliente"
          onClick={async () => {
            const t = await save();
            if (t) onUse(t, t.data);
          }}
        >
          Guardar y publicar para un cliente
        </button>
      </div>

      {preview !== null && <PreviewDialog html={preview} onClose={() => setPreview(null)} />}
      {using && <PublishDialog template={using} onClose={onCloseUse} onPublished={onPublished} />}
    </div>
  );
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`field${wide ? ' field--wide' : ''}`}>
      <span className="field__label">{label}</span>
      <span className="input">{children}</span>
    </label>
  );
}

// ───────── Diálogos ─────────

function Modal({ title, wide, onClose, children, busy }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog
      ref={ref}
      className={`modal${wide ? ' modal--send tpl-preview' : ' modal--sm'}`}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) ref.current?.close();
      }}
    >
      <div className="modal__in">
        <header className="modal__head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
            ✕
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

/** El HTML de la propuesta tal como se publicaría (con el diseño del Cotizador 2026). */
const previewHtml = async (data: TemplateData) => (await api<{ html: string }>('POST', 'proposal-templates/preview', { data })).html;

function PreviewDialog({ html, onClose, onUse }: { html: string; onClose: () => void; onUse?: () => void }) {
  return (
    <Modal title="Vista previa de la propuesta" wide onClose={onClose}>
      {onUse && (
        <div className="actions actions--tight tpl-preview__bar">
          <span className="hint">Así la verá el cliente. La fecha y el número de propuesta se ponen al publicarla.</span>
          <button className="btn btn--primary btn--sm" onClick={onUse}>
            Usar esta plantilla
          </button>
        </div>
      )}
      {/* La presentación se dibuja con su propio JavaScript: solo scripts, sin acceso al portal (sin allow-same-origin). */}
      <iframe className="mail-preview tpl-preview__frame" sandbox="allow-scripts" srcDoc={html} title="Vista previa de la propuesta" />
    </Modal>
  );
}

function AiDialog({ onClose, onDraft }: { onClose: () => void; onDraft: (name: string, d: TemplateData) => void }) {
  const [brief, setBrief] = useState('');
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const { busy, run } = useAction();
  return (
    <Modal title="Crear una propuesta con IA" onClose={onClose} busy={busy}>
      <p className="hint">
        Describe el servicio, para quién es y los valores. La IA arma la propuesta (ítems, cobros, opcionales y condiciones) y la revisas antes de
        guardarla.
      </p>
      <textarea
        rows={7}
        value={brief}
        onChange={(e) => {
          setBrief(e.target.value);
          setEstimate(null);
        }}
        placeholder="Ej.: Automatización de WhatsApp para la clínica Sonrisas, presentada por la agencia Click Lab. Setup $900.000 pago único, IA $60.000 al mes hasta 500 chats, servidor $850.000 al año. Opcional: soporte $200.000 al mes."
      />
      {estimate ? (
        <EstimateBox
          estimate={estimate}
          busy={busy}
          onBack={() => setEstimate(null)}
          onApprove={() =>
            run(async () => {
              const r = await api<{ name: string; data: TemplateData }>('POST', 'proposal-templates/draft', { brief });
              onDraft(r.name, { ...r.data, items: r.data.items.length ? r.data.items : [emptyItem()] });
            })
          }
        />
      ) : (
        <div className="actions actions--tight">
          <button
            className="btn btn--primary btn--sm"
            disabled={busy || brief.trim().length < 20}
            onClick={() => run(async () => setEstimate((await api<{ estimate: Estimate }>('POST', 'proposal-templates/draft/estimate', { brief })).estimate))}
          >
            {busy ? 'Calculando…' : 'Ver costo y armar'}
          </button>
        </div>
      )}
    </Modal>
  );
}

/** El costo estimado de generar con IA, para aprobarlo antes de gastar. */
export function EstimateBox({ estimate, busy, onApprove, onBack }: { estimate: Estimate; busy: boolean; onApprove: () => void; onBack: () => void }) {
  const money = (n: number) => `US$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`.replace('.', ',');
  const k = (n: number) => `${Math.round(n / 100) / 10} mil`.replace('.', ',');
  return (
    <div className="estimate">
      <strong>
        {estimate.costUsd === null
          ? 'Costo estimado: sin precio para este modelo'
          : estimate.costUsd === 0
            ? 'Costo estimado: gratis (modelo sin costo)'
            : `Costo estimado: ~${money(estimate.costUsd)} (hasta ${money(estimate.maxUsd ?? estimate.costUsd)})`}
      </strong>
      <span className="hint">
        {estimate.model} · unos {k(estimate.inputTokens)} tokens de entrada{estimate.files ? ` (con ${estimate.files} archivo${estimate.files > 1 ? 's' : ''})` : ''} y {k(estimate.outputTokens)} de salida.
        {estimate.costUsd === null && ' Agrega su precio en Configuración → IA para estimarlo.'} El costo real queda en el consumo de IA.
      </span>
      <div className="actions actions--tight">
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={onApprove}>
          {busy ? 'Generando la propuesta…' : 'Aprobar y generar'}
        </button>
        <button className="btn btn--outline btn--sm" disabled={busy} onClick={onBack}>
          Cambiar
        </button>
      </div>
    </div>
  );
}

/** Actividades de un ítem: nombre, fase y horas. El valor del ítem es la suma de horas × tarifa. */
function Tasks({ tasks, phases, onChange }: { tasks: Task[]; phases: Phase[]; onChange: (t: Task[]) => void }) {
  const set = (k: number, patch: Partial<Task>) => onChange(tasks.map((t, j) => (j === k ? { ...t, ...patch } : t)));
  const total = tasks.reduce((s, t) => s + (Number(t.hours) || 0), 0);
  return (
    <div className="tpl-tasks">
      <span className="field__label">Actividades y horas {tasks.length ? `· ${String(total).replace('.', ',')} h` : '(opcional: salen en la tabla «Detalle»)'}</span>
      {tasks.map((t, k) => (
        <div key={k} className="tpl-task">
          <span className="input">
            <input value={t.name} maxLength={200} placeholder="Actividad" onChange={(e) => set(k, { name: e.target.value })} />
          </span>
          <span className="input">
            {phases.length ? (
              <select value={t.phase} onChange={(e) => set(k, { phase: e.target.value })} aria-label="Fase">
                <option value="">Sin fase</option>
                {phases.map((p) => (
                  <option key={p.title} value={p.title}>
                    {p.title}
                  </option>
                ))}
              </select>
            ) : (
              <input value={t.phase} maxLength={120} placeholder="Fase" onChange={(e) => set(k, { phase: e.target.value })} />
            )}
          </span>
          <span className="input tpl-task__hours">
            <input type="number" min={0} step={0.5} value={t.hours || ''} placeholder="h" aria-label="Horas" onChange={(e) => set(k, { hours: Math.max(0, Number(e.target.value) || 0) })} />
            <span className="input__suffix">h</span>
          </span>
          <button type="button" className="icon-btn" onClick={() => onChange(tasks.filter((_, j) => j !== k))} aria-label="Quitar actividad">
            ✕
          </button>
        </div>
      ))}
      <button type="button" className="btn btn--outline btn--xs" onClick={() => onChange([...tasks, { name: '', phase: phases[0]?.title ?? '', hours: 0 }])}>
        + Actividad
      </button>
    </div>
  );
}

/** Fases del cronograma: con 2 o más, la propuesta muestra el cronograma con las horas de cada fase. */
function Phases({ phases, onChange }: { phases: Phase[]; onChange: (p: Phase[]) => void }) {
  const set = (k: number, patch: Partial<Phase>) => onChange(phases.map((p, j) => (j === k ? { ...p, ...patch } : p)));
  return (
    <div>
      <h3 className="subhead">Cronograma (opcional)</h3>
      <div className="tpl-tasks">
        {phases.map((p, k) => (
          <div key={k} className="tpl-task tpl-phase">
            <span className="input">
              <input value={p.title} maxLength={120} placeholder="Fase (p. ej. Diseño)" onChange={(e) => set(k, { title: e.target.value })} />
            </span>
            <span className="input">
              <input value={p.when} maxLength={60} placeholder="Semana 1" onChange={(e) => set(k, { when: e.target.value })} />
            </span>
            <span className="input tpl-phase__text">
              <input value={p.text} maxLength={400} placeholder="Qué pasa en esta fase" onChange={(e) => set(k, { text: e.target.value })} />
            </span>
            <button type="button" className="icon-btn" onClick={() => onChange(phases.filter((_, j) => j !== k))} aria-label="Quitar fase">
              ✕
            </button>
          </div>
        ))}
        <button type="button" className="btn btn--outline btn--xs" onClick={() => onChange([...phases, { title: '', when: `Semana ${phases.length + 1}`, text: '' }])}>
          + Fase
        </button>
      </div>
    </div>
  );
}

function PublishDialog({
  template,
  onClose,
  onPublished,
}: {
  template: { id: number; name: string; data: TemplateData };
  onClose: () => void;
  onPublished: (p: ProposalRow, send: boolean) => void;
}) {
  const clients = useApi<ClientOption[]>('clients');
  const request = useContext(RequestCtx);
  // Para una solicitud del correo: preparada para la empresa que la pidió (si la plantilla no dice para quién es).
  const [agency, setAgency] = useState(template.data.agency || request?.company || request?.fromName || '');
  const [endClient, setEndClient] = useState(template.data.endClient);
  const [clientId, setClientId] = useState('');
  // Si quien escribió ya es cliente, se asigna a ese cliente.
  useEffect(() => {
    const c = request?.knownClient && clients.data?.find((x) => x.name === request.knownClient);
    if (c) setClientId((v) => v || String(c.id));
  }, [clients.data, request]);
  const [slug, setSlug] = useState('');
  // Nexo Bot: lo negociado con la agencia (plan, mensualidad, implementación, permanencia).
  const nexo = template.data.nexobotPlan;
  const [plan, setPlan] = useState<NexoPlan>(nexo ?? 'starter');
  const templateImpl = template.data.items.find((i) => i.billing === 'unico' && !i.optional)?.price ?? 0;
  const [monthly, setMonthly] = useState('');
  const [implMode, setImplMode] = useState<'cobrar' | 'gratis'>('cobrar');
  const [implPrice, setImplPrice] = useState(String(templateImpl));
  const [commitment, setCommitment] = useState(0);
  const [special, setSpecial] = useState('');
  const agencies = useApi<{ configured: boolean; agencies: { id: string; tier: string; tierLabel?: string; prices?: Record<NexoPlan, number> }[] }>(nexo ? 'nexobot/agencies' : null);
  const [done, setDone] = useState<ProposalRow | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  const chosenClient = clients.data?.find((x) => String(x.id) === clientId);
  // Precio que la agencia paga hoy por el plan en Nexo Bot (su nivel); sin agencia ligada, el del nivel Partner.
  const chosenAgency = agencies.data?.agencies.find((a) => a.id === chosenClient?.nexobot_agency_id);
  const levelPrice = chosenAgency?.prices?.[plan] ?? agencyPrice(plan);
  const levelName = chosenAgency?.tierLabel ?? 'Partner';
  const monthlyValue = monthly === '' ? levelPrice : Math.max(0, Math.round(Number(monthly) || 0));
  const fixedPrice = monthly !== '' && monthlyValue !== levelPrice;
  const base = { ...template.data, agency, endClient };
  const data = nexo
    ? withNexoPlan(base, {
        plan,
        monthly: monthlyValue,
        fixedPrice,
        implementation: implMode === 'gratis' ? null : Math.max(0, Math.round(Number(implPrice) || 0)),
        commitment,
        special,
      })
    : base;
  const nexoProblem = !nexo
    ? ''
    : !endClient.trim()
      ? 'Escribe el cliente final: con ese nombre se crea en Nexo Bot.'
      : !clientId
        ? 'Asigna la agencia (el cliente): al aprobar, el cliente final se crea en su cuenta de Nexo Bot.'
        : !chosenClient?.nexobot_agency_id
          ? `${chosenClient?.name ?? 'Este cliente'} aún no está ligado a su agencia en Nexo Bot: lígalo en Clientes → ${chosenClient?.name ?? 'el cliente'} antes de que apruebe.`
          : '';
  const host = location.host.replace(/^partners\./, 'propuestas.');

  if (done) {
    return (
      <Modal title="Propuesta publicada" onClose={() => onPublished(done, false)}>
        <p>
          Quedó en <a href={done.url} target="_blank" rel="noopener">{done.url.replace(/^https?:\/\//, '')}</a>
          {done.client ? <> y asignada a <strong>{done.client.name}</strong></> : null}. Aparece en la lista de propuestas publicadas.
        </p>
        <div className="actions actions--tight">
          <button className="btn btn--primary btn--sm" onClick={() => onPublished(done, true)}>
            {request ? 'Responder el correo con esta propuesta' : 'Enviar por correo'}
          </button>
          <button
            className="btn btn--outline btn--sm"
            onClick={() => navigator.clipboard.writeText(done.url).then(() => toast('Enlace copiado.'), () => toast('No se pudo copiar.', true))}
          >
            Copiar enlace
          </button>
          <a className="btn btn--outline btn--sm" href={done.url} target="_blank" rel="noopener">
            Ver propuesta
          </a>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={`Usar «${template.name}»`} onClose={onClose} busy={busy}>
      <div className="form-grid">
        <label className="field field--wide">
          <span className="field__label">Asignar a un cliente (opcional)</span>
          <span className="input">
            <select
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value);
                const c = clients.data?.find((x) => String(x.id) === e.target.value);
                if (c && !agency) setAgency(c.name);
              }}
            >
              <option value="">Cliente nuevo (llena sus datos al aprobar)</option>
              {(clients.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </span>
        </label>
        <Field label="Preparada para">
          <input value={agency} maxLength={160} onChange={(e) => setAgency(e.target.value)} placeholder="Cliente o agencia" />
        </Field>
        <Field label={nexo ? 'Cliente final (se crea en Nexo Bot)' : 'Cliente final'}>
          <input value={endClient} maxLength={160} onChange={(e) => setEndClient(e.target.value)} />
        </Field>
        {nexo && (
          <>
            <Field label="Plan de Nexo Bot">
              <select
                value={plan}
                onChange={(e) => {
                  setPlan(e.target.value as NexoPlan);
                  setMonthly('');
                }}
              >
                {(Object.keys(NEXO_PLANS) as NexoPlan[]).map((p) => (
                  <option key={p} value={p}>
                    {NEXO_PLANS[p].label} · lista ${NEXO_PLANS[p].price.toLocaleString('es-CO')} / mes
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Mensualidad para la agencia (COP)">
              <input
                inputMode="numeric"
                value={monthly === '' ? String(levelPrice) : monthly}
                onChange={(e) => setMonthly(e.target.value.replace(/\D/g, ''))}
              />
            </Field>
            <Field label="Implementación">
              <select value={implMode} onChange={(e) => setImplMode(e.target.value as 'cobrar' | 'gratis')}>
                <option value="cobrar">Se cobra</option>
                <option value="gratis">Sin costo (incluida)</option>
              </select>
            </Field>
            {implMode === 'cobrar' ? (
              <Field label="Valor de la implementación (COP)">
                <input inputMode="numeric" value={implPrice} onChange={(e) => setImplPrice(e.target.value.replace(/\D/g, ''))} />
              </Field>
            ) : null}
            <Field label="Permanencia mínima">
              <select value={commitment} onChange={(e) => setCommitment(Number(e.target.value))}>
                {COMMITMENTS.map((m) => (
                  <option key={m} value={m}>
                    {commitmentLabel(m)}
                  </option>
                ))}
              </select>
            </Field>
            <label className="field field--wide">
              <span className="field__label">Condición especial (opcional, va en los términos)</span>
              <span className="input">
                <input value={special} maxLength={300} onChange={(e) => setSpecial(e.target.value)} placeholder="Ej.: los 2 primeros meses al 50%" />
              </span>
            </label>
          </>
        )}
        <label className="field field--wide">
          <span className="field__label">URL de la propuesta</span>
          <span className="input">
            <span className="input__prefix">{host}/</span>
            <input value={slug || defaultSlug(data)} maxLength={120} spellCheck={false} onChange={(e) => setSlug(slugify(e.target.value) || e.target.value)} />
          </span>
        </label>
      </div>
      {nexo ? (
        <p className="hint">
          Cuando la agencia apruebe, {endClient.trim() || 'el cliente final'} se crea en su cuenta de Nexo Bot con el plan {NEXO_PLANS[plan].label}, en implementación: la
          mensualidad empieza a correr en la salida en vivo del proyecto.{' '}
          {fixedPrice
            ? `Precio pactado: Nexo Bot le cobrará ${money(monthlyValue, 'COP')} al mes por este cliente, en lugar de ${money(levelPrice, 'COP')} de su nivel ${levelName}.`
            : `La mensualidad es la de su nivel ${levelName} en Nexo Bot; cámbiala si negociaste otro precio y quedará fijo para este cliente.`}
          {commitment ? ` La permanencia de ${commitmentLabel(commitment)} queda en los términos y en Nexo Bot, contada desde la salida en vivo.` : ''}
        </p>
      ) : (
        <p className="hint">Se publica con los valores de la plantilla. Para cambiar ítems o precios solo para este cliente, duplica la plantilla y edítala.</p>
      )}
      {nexoProblem && <p className="callout callout--warn">{nexoProblem}</p>}
      <div className="actions actions--tight">
        <button
          className="btn btn--primary btn--sm"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const body = { data, clientId: Number(clientId) || null, slug: slug || defaultSlug(data), requestId: request?.id ?? null };
              try {
                setDone(await api<ProposalRow>('POST', `proposal-templates/${template.id}/publish`, body));
              } catch (err) {
                // Ya hay una propuesta en esa URL: se ofrece publicarla como versión nueva en el mismo enlace.
                if (!(err instanceof ApiError) || err.status !== 409) throw err;
                if (!confirm(`${err.message}\n\n¿Publicarla como versión nueva? El enlace no cambia y la versión anterior queda en el historial.`)) return;
                setDone(await api<ProposalRow>('POST', `proposal-templates/${template.id}/publish`, { ...body, replace: true }));
              }
            })
          }
        >
          {busy ? 'Publicando…' : 'Publicar propuesta'}
        </button>
        <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => run(async () => setPreview(await previewHtml(data)))}>
          Vista previa
        </button>
      </div>
      {preview !== null && <PreviewDialog html={preview} onClose={() => setPreview(null)} />}
    </Modal>
  );
}

/**
 * El diseño de las propuestas: la plantilla del Cotizador 2026. Cuando la cambias en tu equipo (p. ej. fases
 * desplegables), subes aquí la plantilla-propuesta.html nueva y las propuestas siguientes salen con ella.
 */
/** Tarifa por hora con la que se cotiza el desarrollo (horas × tarifa, como en el Cotizador 2026). Es interna. */
function RatesCard() {
  const { data, setData } = useApi<Rates>('proposal-templates/rates');
  const [cop, setCop] = useState('');
  const [usd, setUsd] = useState('');
  const { busy, run } = useAction();
  const toast = useToast();
  useEffect(() => {
    if (data) {
      setCop(String(data.cop));
      setUsd(String(data.usd));
    }
  }, [data]);
  if (!data) return null;
  const changed = Number(cop) !== data.cop || Number(usd) !== data.usd;
  return (
    <div className="push-card tpl-design">
      <div>
        <strong>Tarifa por hora</strong>
        <p className="hint">
          Con ella se cotiza el desarrollo: precio = horas × tarifa, como en el Cotizador 2026. La IA estima las horas de cada ítem y tú las ajustas en el
          editor. El cliente nunca ve la tarifa ni las horas.
        </p>
      </div>
      <span className="actions actions--tight tpl-rates">
        <span className="input tpl-rates__field">
          <span className="input__prefix">$</span>
          <MoneyInput value={cop} onChange={setCop} aria-label="Tarifa por hora en pesos" />
          <span className="input__suffix">COP/h</span>
        </span>
        <span className="input tpl-rates__field">
          <span className="input__prefix">USD</span>
          <input type="number" min={1} step={0.5} value={usd} onChange={(e) => setUsd(e.target.value)} aria-label="Tarifa por hora en dólares" />
          <span className="input__suffix">/h</span>
        </span>
        <button
          className="btn btn--outline btn--sm"
          disabled={busy || !changed || !(Number(cop) > 0) || !(Number(usd) > 0)}
          onClick={() =>
            run(async () => {
              setData(await api<Rates>('PUT', 'proposal-templates/rates', { cop: Number(cop), usd: Number(usd) }));
              toast('Tarifa guardada.');
            })
          }
        >
          Guardar
        </button>
      </span>
    </div>
  );
}

function DesignCard() {
  const { data, setData } = useApi<{ custom: boolean; updatedAt: string | null; size: number }>('proposal-templates/design');
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  if (!data) return null;
  const upload = (file: File) =>
    run(async () => {
      const res = await fetch('/api/proposal-templates/design', { method: 'PUT', headers: { 'Content-Type': 'text/html' }, body: file });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error ?? `Error ${res.status}`);
      setData(body as typeof data);
      toast('Diseño actualizado: las propuestas que publiques desde ahora salen con la plantilla nueva.');
    });
  return (
    <div className="push-card tpl-design">
      <div>
        <strong>Diseño de las propuestas: plantilla del Cotizador 2026</strong>
        <p className="hint">
          {data.custom && data.updatedAt
            ? `Usando una de prueba que subiste el ${new Date(data.updatedAt).toLocaleString('es-CO', { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' })}: vale hasta el próximo despliegue que cambie la del repositorio.`
            : 'Usando la del repositorio (website-deersystems-2026): se actualiza sola en cada despliegue.'}{' '}
          Los cambios definitivos se hacen en el repositorio. Subir una aquí sirve para probarla. Las propuestas ya publicadas no cambian.
        </p>
      </div>
      <span className="actions actions--tight">
        <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? 'Subiendo…' : 'Subir plantilla nueva'}
        </button>
        {data.custom && (
          <button
            className="btn btn--outline btn--sm"
            disabled={busy}
            onClick={() =>
              confirm('¿Volver a la plantilla que viene con el sistema?') &&
              run(async () => {
                setData(await api('DELETE', 'proposal-templates/design'));
                toast('Volviste a la plantilla del sistema.');
              })
            }
          >
            Usar la del sistema
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept=".html,text/html"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) upload(f);
            e.target.value = '';
          }}
        />
      </span>
    </div>
  );
}
