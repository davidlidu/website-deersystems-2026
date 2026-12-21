import { useMemo, useState } from 'react';
import { accountSummary, docDate, formatDate, formatDateTime, formatMoney, navigate, PROJECT_STATUS, timeAgo, useApi, useLocation, type Me, type ProjectSummary, type Statement } from '../lib';
import { daysLate, today } from '../lib';
import { Empty, ErrorBox, Link, Loading, PageHead, ProgressBar } from '../ui';
import { InvoiceStatus } from './billing/InvoiceStatus';
import { PayQr } from './PayQr';
import { ClientDocs } from './ClientDocs';
import { MyMeetings } from '../MyMeetings';

/** Clientes agrupa las vistas del administrador: clientes y proyectos, propuestas, reuniones, formularios y correos. */
export function ClientsTabs({ active }: { active: 'clientes' | 'propuestas' | 'reuniones' | 'formularios' | 'correos' }) {
  return (
    <div className="tabs subtabs" role="tablist" data-tour="clients-tabs">
      <Link to="/" role="tab" aria-selected={active === 'clientes'} className={active === 'clientes' ? 'is-active' : ''}>
        Clientes y proyectos
      </Link>
      <Link to="/propuestas" role="tab" aria-selected={active === 'propuestas'} className={active === 'propuestas' ? 'is-active' : ''}>
        Propuestas
      </Link>
      <Link to="/reuniones" role="tab" aria-selected={active === 'reuniones'} className={active === 'reuniones' ? 'is-active' : ''}>
        Reuniones
      </Link>
      <Link to="/formularios" role="tab" aria-selected={active === 'formularios'} className={active === 'formularios' ? 'is-active' : ''}>
        Formularios
      </Link>
      <Link to="/correos" role="tab" aria-selected={active === 'correos'} className={active === 'correos' ? 'is-active' : ''}>
        Correos
      </Link>
    </div>
  );
}

export function ProjectCard({ p, showClient }: { p: ProjectSummary; showClient?: boolean }) {
  return (
    <Link to={`/proyectos/${p.id}`} className={`project card is-${p.status}`}>
      <div className="project__top">
        <div>
          {showClient && <span className="project__client">{p.clientName}</span>}
          <h3 className="project__name">{p.name}</h3>
          {p.approvedOption && <span className="project__option">{p.approvedOption}</span>}
        </div>
        <span className={`tag tag--${p.status}`}>{PROJECT_STATUS[p.status]}</span>
      </div>
      <ProgressBar progress={p.progress} />
      <div className="project__meta">
        <span>
          {p.progress.done}/{p.progress.total} tareas
        </span>
        {(p.startDate || p.endDate) && (
          <span>
            {formatDate(p.startDate)} → {formatDate(p.endDate)}
          </span>
        )}
      </div>
    </Link>
  );
}

/** Para el cliente: sus cuentas de cobro (de todos sus proyectos), lo abonado, su saldo y cómo pagar. */
function MyAccount({ clientId }: { clientId: number }) {
  const { data } = useApi<Statement>(`clients/${clientId}/statement`);
  const plan = data?.plan;
  const hasPlan = !!plan && (plan.total > 0 || plan.usdWithoutTrm > 0 || (plan.usdPaidWithoutTrm ?? 0) > 0);
  if (!data || (!data.invoices.length && !data.receipts.length && !hasPlan)) return null;
  const { invoices, howToPay } = data;
  // Hay clientes a los que no se les emite cuenta de cobro: lo que deben sale del plan de pagos de sus proyectos.
  const { byPlan, base, paid, balance, usdWithoutTrm, usdPaid, usdTotal } = accountSummary(data);
  // Pagos o cuentas en dólares: se muestran también los datos de la cuenta en EE. UU.
  const hasUsd = !!plan?.upcoming.some((u) => u.currency === 'USD') || invoices.some((i) => i.currency === 'USD' && i.status !== 'anulada' && !i.paid);
  return (
    <section className="section">
      <div className="section__head">
        <h2>Mi estado de cuenta</h2>
      </div>
      <div className="kpis">
        <div className="kpi card">
          <small>{byPlan ? 'Valor de tus proyectos' : 'Facturado'}</small>
          <strong>{formatMoney(base)}</strong>
          {usdTotal > 0 && <small>+ {formatMoney(usdTotal, 'USD')}</small>}
        </div>
        <div className="kpi card">
          <small>Pagado</small>
          <strong>{formatMoney(paid)}</strong>
          {usdPaid > 0 && <small>+ {formatMoney(usdPaid, 'USD')}</small>}
        </div>
        <div className="kpi card">
          <small>{balance < 0 ? 'Saldo a tu favor' : 'Por pagar'}</small>
          {balance === 0 && usdWithoutTrm > 0 ? (
            <strong>{formatMoney(usdWithoutTrm, 'USD')}</strong>
          ) : (
            <>
              <strong>{formatMoney(Math.abs(balance))}</strong>
              {usdWithoutTrm > 0 && <small>+ {formatMoney(usdWithoutTrm, 'USD')}</small>}
            </>
          )}
        </div>
      </div>
      {byPlan && plan!.upcoming.length > 0 && (
        <div className="table card">
          {plan!.upcoming.map((u, i) => (
            <div key={i} className="table__row pay-client">
              <span>
                <strong>{u.label}</strong>
                <small>{u.projectName}</small>
              </span>
              <span className="mono">{u.dueDate ? formatDate(u.dueDate) : 'Sin fecha'}</span>
              <span className="mono">
                {formatMoney(u.amount, u.currency)}
                {u.amountCop ? <small> ≈ {formatMoney(u.amountCop)}</small> : null}
              </span>
              <span>
                {u.dueDate && u.dueDate < today() ? (
                  <span className="tag tag--late" title={`Venció hace ${daysLate(u.dueDate)} ${daysLate(u.dueDate) === 1 ? 'día' : 'días'}`}>
                    Vencido · {daysLate(u.dueDate)} d
                  </span>
                ) : (
                  <span className="tag tag--warn">Pendiente</span>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
      {invoices.length > 0 && (
        <div className="table card">
          {invoices.map((i) => (
            <Link key={i.id} to={`/cuentas-de-cobro/${i.id}`} className="table__row pay-client">
              <span>
                <strong>Cuenta de cobro {i.number}</strong>
                {i.projectName && <small>{i.projectName}</small>}
              </span>
              <span className="mono">{docDate(i.date)}</span>
              <span className="mono">{formatMoney(i.currency === 'USD' ? i.total : i.totalCop, i.currency)}</span>
              <span>
                <InvoiceStatus i={i} />
              </span>
            </Link>
          ))}
        </div>
      )}
      {howToPay && (howToPay.bankInfo || howToPay.qr || (hasUsd && howToPay.bankInfoUsd)) && (balance > 0 || usdWithoutTrm > 0) && (
        <section className="card how-to-pay" style={{ marginTop: 12 }}>
          <div>
            <h3 className="subhead">Cómo pagar</h3>
            {howToPay.bankInfo && <p className="pre">{howToPay.bankInfo}</p>}
            {hasUsd && howToPay.bankInfoUsd && <p className="pre how-to-pay__usd">{howToPay.bankInfoUsd}</p>}
          </div>
          {howToPay.qr && <PayQr src={howToPay.qr} />}
        </section>
      )}
    </section>
  );
}

interface MyForm {
  id: number;
  title: string;
  projectName: string | null;
  status: 'pendiente' | 'en_progreso' | 'enviado';
  url: string;
  progress: { done: number; total: number };
  submittedAt: string | null;
}

/** Formularios y onboardings que DeerSystems le envió al cliente: los pendientes arriba, para llenarlos. */
function MyForms() {
  const { data } = useApi<MyForm[]>('me/forms');
  if (!data?.length) return null;
  const label = { pendiente: 'Por llenar', en_progreso: 'Sin terminar', enviado: 'Enviado' } as const;
  return (
    <section className="section" data-tour="my-forms">
      <div className="section__head">
        <h2>Formularios</h2>
        <span className="mono">{data.length}</span>
      </div>
      <div className="list">
        {[...data].sort((a, b) => Number(a.status === 'enviado') - Number(b.status === 'enviado')).map((f) => (
          <a key={f.id} className="item card myform" href={f.url}>
            <div>
              <div className="item__title">
                {f.title}
                <span className={`tag${f.status === 'enviado' ? ' tag--activo' : ' tag--warn'}`}>{label[f.status]}</span>
              </div>
              <div className="item__meta">
                {f.projectName && <span>{f.projectName}</span>}
                <span>
                  {f.progress.done} de {f.progress.total} respondidas
                </span>
                {f.submittedAt && <span>Enviado {formatDateTime(f.submittedAt)}</span>}
              </div>
            </div>
            <span className="btn btn--outline btn--sm">{f.status === 'enviado' ? 'Ver' : 'Llenar'}</span>
          </a>
        ))}
      </div>
    </section>
  );
}

interface MyProposal {
  id: number;
  title: string;
  url: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  status: 'aprobada' | 'en_proceso' | 'por_decidir';
  approvedOption: string | null;
  approvedAt: string | null;
  projects: { id: number; name: string }[];
}

/** Las propuestas y cotizaciones que DeerSystems le hizo al cliente: las abre, y ve cuál aprobó y qué proyecto salió. */
function MyProposals({ clientId }: { clientId: number }) {
  const { data } = useApi<MyProposal[]>(`clients/${clientId}/proposals`, { keep: true });
  if (!data?.length) return null;
  const tag = {
    aprobada: { label: 'Aprobada', cls: 'tag--activo' },
    en_proceso: { label: 'Aprobada · en preparación', cls: 'tag--review' },
    por_decidir: { label: 'Por decidir', cls: 'tag--warn' },
  } as const;
  return (
    <section className="section" data-tour="my-proposals">
      <div className="section__head">
        <h2>Propuestas y cotizaciones</h2>
        <span className="mono">{data.length}</span>
      </div>
      <div className="list">
        {data.map((p) => (
          <article key={p.id} className="item card myform">
            <div>
              <div className="item__title">
                {p.title}
                <span className={`tag ${tag[p.status].cls}`}>{tag[p.status].label}</span>
              </div>
              <div className="item__meta">
                <span>{p.version > 1 ? `Versión ${p.version} · actualizada ${formatDate(p.updatedAt.slice(0, 10), false)}` : `Enviada ${formatDate(p.createdAt.slice(0, 10), false)}`}</span>
                {p.approvedOption && <span>Opción aprobada: {p.approvedOption}</span>}
                {p.projects.map((pr) => (
                  <Link key={pr.id} to={`/proyectos/${pr.id}`}>
                    Proyecto: {pr.name}
                  </Link>
                ))}
              </div>
            </div>
            <a className="btn btn--outline btn--sm" href={p.url} target="_blank" rel="noopener">
              {p.status === 'por_decidir' ? 'Ver y aprobar' : 'Ver propuesta'}
            </a>
          </article>
        ))}
      </div>
    </section>
  );
}

function ClientHome({ me }: { me: Me }) {
  const { data, error, loading, reload } = useApi<ProjectSummary[]>('projects', { keep: true });
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const current = data!.filter((p) => p.status !== 'finalizado');
  const history = data!.filter((p) => p.status === 'finalizado');
  return (
    <>
      <PageHead eyebrow={me.client?.name ?? 'Tu espacio'} title={<>Hola, <span className="grad">{me.name.split(' ')[0] || 'bienvenido'}</span></>}>
        <p>Aquí ves el avance de tus proyectos con DeerSystems, las tareas de cada parte y el historial.</p>
      </PageHead>
      <MyMeetings />
      <section className="section" data-tour="projects">
        <div className="section__head">
          <h2>En curso</h2>
          <span className="mono">{current.length}</span>
        </div>
        {current.length ? (
          <div className="grid">{current.map((p) => <ProjectCard key={p.id} p={p} />)}</div>
        ) : (
          <Empty>No tienes proyectos en curso.</Empty>
        )}
      </section>
      <MyForms />
      {me.client && <ClientDocs client clientId={me.client.id} clientName={me.client.name} clientEmail={null} projects={data!} />}
      {me.client && me.billing !== false && <MyProposals clientId={me.client.id} />}
      {me.client && me.billing !== false && <MyAccount clientId={me.client.id} />}
      {history.length > 0 && (
        <section className="section">
          <div className="section__head">
            <h2>Historial</h2>
            <span className="mono">{history.length}</span>
          </div>
          <div className="grid">{history.map((p) => <ProjectCard key={p.id} p={p} />)}</div>
        </section>
      )}
    </>
  );
}

interface ClientRow {
  id: number;
  name: string;
  contact_name: string;
  email: string | null;
  projects: number;
  active_projects: number;
  paused_projects: number;
  last_login_at: string | null;
  account_active: number | null;
  /** Personas con acceso al portal (cuentas activas) y cuentas en total. */
  access_count: number;
  accounts_total: number;
  last_any_login_at: string | null;
}

type Filter = 'curso' | 'activo' | 'pausado' | 'finalizado' | 'todos';
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'curso', label: 'En curso' },
  { key: 'activo', label: 'Activos' },
  { key: 'pausado', label: 'En espera' },
  { key: 'finalizado', label: 'Finalizados' },
  { key: 'todos', label: 'Todos' },
];
const inFilter = (p: ProjectSummary, f: Filter) =>
  f === 'todos' ? true : f === 'curso' ? p.status === 'activo' || p.status === 'pausado' : p.status === f;

/** Acceso al portal en palabras: sin portal, desactivado o cuántas personas entran. */
function access(c: ClientRow): { label: string; tone: 'none' | 'off' | 'on' } {
  if (!c.accounts_total) return { label: 'Sin portal (solo facturación)', tone: 'none' };
  if (!c.access_count) return { label: 'Acceso desactivado', tone: 'off' };
  return { label: c.access_count === 1 ? '1 persona con acceso' : `${c.access_count} personas con acceso`, tone: 'on' };
}

const lastLogin = (c: ClientRow) => (c.last_any_login_at ? `Último ingreso ${timeAgo(c.last_any_login_at)}` : c.accounts_total ? 'Nunca ha ingresado' : '');
const weight = (p: ProjectSummary) => (p.attention ? p.attention.overdue + p.attention.review : 0);
const STATUS_ORDER: Record<string, number> = { activo: 0, pausado: 1, finalizado: 2 };

function Attention({ p }: { p: ProjectSummary }) {
  if (!p.attention) return null;
  return (
    <>
      {p.attention.overdue > 0 && <span className="tag tag--late">{p.attention.overdue === 1 ? '1 atrasada' : `${p.attention.overdue} atrasadas`}</span>}
      {p.attention.review > 0 && <span className="tag tag--review">{p.attention.review === 1 ? '1 por revisar' : `${p.attention.review} por revisar`}</span>}
    </>
  );
}

function ProjectRow({ p }: { p: ProjectSummary }) {
  const when =
    p.status === 'pausado'
      ? p.pausedAt
        ? `En espera desde el ${formatDate(p.pausedAt, false)}`
        : 'En espera'
      : p.status === 'finalizado'
        ? 'Finalizado'
        : p.endDate
          ? `Entrega ${formatDate(p.endDate, false)}`
          : 'Sin fecha de entrega';
  return (
    <Link to={`/proyectos/${p.id}`} className={`cp-project is-${p.status}`}>
      <span className="cp-project__name">
        <strong>{p.name}</strong>
        {p.approvedOption && <small>{p.approvedOption}</small>}
      </span>
      <span className={`tag tag--${p.status}`}>{PROJECT_STATUS[p.status]}</span>
      <span className="cp-project__bar">
        <ProgressBar progress={p.progress} size="sm" />
      </span>
      <span className="cp-project__when">{when}</span>
      <span className="cp-project__flags">
        <Attention p={p} />
      </span>
    </Link>
  );
}

/** Por cliente: cada cliente con su acceso al portal y, adentro, sus proyectos. */
function ByClient({ groups, owner }: { groups: { c: ClientRow; projects: ProjectSummary[] }[]; owner: boolean }) {
  const [closed, setClosed] = useState<Set<number>>(new Set());
  const toggle = (id: number) => setClosed((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  return (
    <div className="cp-list">
      {groups.map(({ c, projects }) => {
        const a = access(c);
        const open = !closed.has(c.id);
        return (
          <div key={c.id} className={`cp-client card${open ? ' is-open' : ''}`}>
            <div className="cp-client__head">
              <button className="cp-client__toggle" aria-expanded={open} aria-label={open ? 'Ocultar proyectos' : 'Ver proyectos'} onClick={() => toggle(c.id)}>
                {open ? '▾' : '▸'}
              </button>
              <span className="cp-client__name">
                <Link to={`/clientes/${c.id}`}>
                  <strong>{c.name}</strong>
                </Link>
                <small>{[c.contact_name, c.email].filter(Boolean).join(' · ')}</small>
              </span>
              <span className="cp-client__access">
                <span className={`tag tag--access-${a.tone}`}>{a.label}</span>
                {lastLogin(c) && <small>{lastLogin(c)}</small>}
              </span>
              {owner && (
                <Link className="btn btn--outline btn--sm" to={a.tone === 'none' ? `/clientes/${c.id}` : `/clientes/${c.id}?ver=accesos`}>
                  {a.tone === 'none' ? 'Dar acceso' : 'Ver accesos'}
                </Link>
              )}
            </div>
            {open &&
              (projects.length ? (
                <div className="cp-client__projects">
                  {projects.map((p) => (
                    <ProjectRow key={p.id} p={p} />
                  ))}
                </div>
              ) : (
                <p className="hint cp-client__empty">Sin proyectos {c.projects ? 'con este filtro' : 'todavía'}.</p>
              ))}
          </div>
        );
      })}
    </div>
  );
}

/** Directorio: los datos de contacto y de acceso de cada cliente, en columnas. */
function Directory({ clients }: { clients: ClientRow[] }) {
  return (
    <div className="table card cp-dir">
      <div className="table__row table__row--head">
        <span>Cliente</span>
        <span>Portal</span>
        <span>Último ingreso</span>
        <span>Proyectos</span>
      </div>
      {clients.map((c) => {
        const a = access(c);
        return (
          <Link key={c.id} to={`/clientes/${c.id}`} className="table__row">
            <span>
              <strong>{c.name}</strong>
              <small>{[c.contact_name, c.email ?? 'Sin correo'].filter(Boolean).join(' · ')}</small>
            </span>
            <span>
              <span className={`tag tag--access-${a.tone}`}>{a.label}</span>
            </span>
            <span className="mono">{c.last_any_login_at ? formatDateTime(c.last_any_login_at) : c.accounts_total ? 'Nunca' : '—'}</span>
            <span className="mono">
              {c.active_projects} {c.active_projects === 1 ? 'activo' : 'activos'}
              {c.paused_projects ? ` · ${c.paused_projects} en espera` : ''} · {c.projects} en total
            </span>
          </Link>
        );
      })}
    </div>
  );
}

function StaffHome({ me }: { me: Me }) {
  const clients = useApi<ClientRow[]>('clients', { keep: true });
  const projects = useApi<ProjectSummary[]>('projects', { keep: true });
  const { query } = useLocation();
  const view = query.get('vista') === 'directorio' ? 'directorio' : 'clientes';
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('curso');
  const owner = me.role === 'owner';

  const all = projects.data ?? [];
  const list = clients.data ?? [];
  const needle = q.trim().toLowerCase();
  const clientHit = (c: ClientRow) => !needle || `${c.name} ${c.contact_name} ${c.email ?? ''}`.toLowerCase().includes(needle);
  const projectHit = (p: ProjectSummary) => !needle || `${p.name} ${p.approvedOption ?? ''}`.toLowerCase().includes(needle);

  const groups = useMemo(() => {
    const byClient = new Map<number, ProjectSummary[]>();
    for (const p of all) byClient.set(p.clientId, [...(byClient.get(p.clientId) ?? []), p]);
    return list
      .map((c) => {
        const mine = byClient.get(c.id) ?? [];
        // Si el cliente coincide con la búsqueda se ven sus proyectos del filtro; si no, solo los proyectos que coinciden.
        const projects = mine
          .filter((p) => inFilter(p, filter) && (clientHit(c) || projectHit(p)))
          .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || weight(b) - weight(a) || a.name.localeCompare(b.name));
        return { c, projects };
      })
      .filter(({ c, projects }) => projects.length > 0 || (filter === 'todos' && clientHit(c)))
      // Primero lo que pide atención; luego los que tienen algo activo; después por nombre.
      .sort(
        (a, b) =>
          b.projects.reduce((n, p) => n + weight(p), 0) - a.projects.reduce((n, p) => n + weight(p), 0) ||
          Number(b.projects.some((p) => p.status === 'activo')) - Number(a.projects.some((p) => p.status === 'activo')) ||
          a.c.name.localeCompare(b.c.name),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, list, filter, needle]);

  if ((clients.loading && !clients.data) || (projects.loading && !projects.data)) return <Loading />;
  if (clients.error || projects.error) return <ErrorBox message={(clients.error ?? projects.error)!} onRetry={clients.reload} />;

  const count = (f: Filter) => all.filter((p) => inFilter(p, f)).length;
  const attention = all.reduce((n, p) => n + weight(p), 0);
  const noPortal = list.filter((c) => !c.accounts_total).length;
  const dirShown = list.filter((c) => clientHit(c) || all.some((p) => p.clientId === c.id && projectHit(p)));

  return (
    <>
      {owner && <ClientsTabs active="clientes" />}
      <PageHead eyebrow="Clientes" title={<>Clientes y <span className="grad">proyectos</span></>}>
        <p>
          {owner ? (
            <>
              Cada cliente con quién tiene acceso al portal y sus proyectos. Cuando un cliente aprueba una propuesta, márcala como aprobada en{' '}
              <Link to="/propuestas">Propuestas</Link> y su proyecto aparece aquí.
            </>
          ) : (
            'Clientes y proyectos de DeerSystems.'
          )}
        </p>
      </PageHead>

      <div className="cp-stats">
        <button className={`cp-stat${filter === 'activo' ? ' is-on' : ''}`} onClick={() => setFilter('activo')}>
          <strong>{count('activo')}</strong> proyectos activos
        </button>
        <button className={`cp-stat${filter === 'pausado' ? ' is-on' : ''}`} onClick={() => setFilter('pausado')}>
          <strong>{count('pausado')}</strong> en espera
        </button>
        <span className={`cp-stat${attention ? ' is-alert' : ''}`}>
          <strong>{attention}</strong> {attention === 1 ? 'pendiente que pide atención' : 'pendientes que piden atención'}
        </span>
        <button
          className="cp-stat"
          onClick={() => navigate('/?vista=directorio')}
          title="Clientes sin cuentas en el portal: solo reciben correos y cuentas de cobro"
        >
          <strong>{noPortal}</strong> {noPortal === 1 ? 'cliente sin portal' : 'clientes sin portal'}
        </button>
      </div>

      <div className="cp-toolbar">
        <div className="tabs subtabs" role="tablist">
          <Link to="/" role="tab" aria-selected={view === 'clientes'} className={view === 'clientes' ? 'is-active' : ''}>
            Por cliente
          </Link>
          <Link to="/?vista=directorio" role="tab" aria-selected={view === 'directorio'} className={view === 'directorio' ? 'is-active' : ''}>
            Directorio
          </Link>
        </div>
        <span className="input input--search">
          <input placeholder="Buscar cliente o proyecto…" value={q} onChange={(e) => setQ(e.target.value)} />
        </span>
      </div>

      {view === 'clientes' ? (
        <section className="section cp-section" data-tour="projects">
          <div className="filters" role="group" aria-label="Estado de los proyectos">
            {FILTERS.map((f) => (
              <button key={f.key} className={`chip${filter === f.key ? ' is-active' : ''}`} aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>
                {f.label} <span className="mono">{count(f.key)}</span>
              </button>
            ))}
          </div>
          {groups.length ? (
            <ByClient groups={groups} owner={owner} />
          ) : (
            <Empty>{needle ? 'Nada coincide con la búsqueda.' : filter === 'pausado' ? 'No hay proyectos en espera.' : 'No hay proyectos con este filtro.'}</Empty>
          )}
        </section>
      ) : (
        <section className="section cp-section">
          {dirShown.length ? <Directory clients={dirShown} /> : <Empty>{needle ? 'Ningún cliente coincide.' : 'Todavía no hay clientes.'}</Empty>}
        </section>
      )}
    </>
  );
}

export function HomePage({ me }: { me: Me }) {
  return me.role === 'client' ? <ClientHome me={me} /> : <StaffHome me={me} />;
}
