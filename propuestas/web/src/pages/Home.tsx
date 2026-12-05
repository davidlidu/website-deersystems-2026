import { useMemo, useState } from 'react';
import { accountSummary, docDate, formatDate, formatDateTime, formatMoney, PROJECT_STATUS, useApi, type Me, type ProjectSummary, type Statement } from '../lib';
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

function ClientHome({ me }: { me: Me }) {
  const { data, error, loading, reload } = useApi<ProjectSummary[]>('projects');
  if (loading) return <Loading />;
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
  last_login_at: string | null;
  account_active: number | null;
}

function StaffHome({ me }: { me: Me }) {
  const clients = useApi<ClientRow[]>('clients');
  const projects = useApi<ProjectSummary[]>('projects');
  const [filter, setFilter] = useState('');
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (clients.data ?? []).filter((c) => !q || `${c.name} ${c.contact_name} ${c.email ?? ''}`.toLowerCase().includes(q));
  }, [clients.data, filter]);

  if (clients.loading || projects.loading) return <Loading />;
  if (clients.error || projects.error) return <ErrorBox message={(clients.error ?? projects.error)!} onRetry={clients.reload} />;
  const active = projects.data!.filter((p) => p.status === 'activo');

  return (
    <>
      {me.role === 'owner' && <ClientsTabs active="clientes" />}
      <PageHead eyebrow="Clientes" title={<>Proyectos <span className="grad">en marcha</span></>}>
        <p>
          {me.role === 'owner' ? (
            <>
              Cuando un cliente aprueba una propuesta, márcala como aprobada en <Link to="/propuestas">Propuestas</Link> y aparece aquí.
            </>
          ) : (
            'Clientes y proyectos activos de DeerSystems.'
          )}
        </p>
      </PageHead>

      <section className="section" data-tour="projects">
        <div className="section__head">
          <h2>Activos</h2>
          <span className="mono">{active.length}</span>
        </div>
        {active.length ? (
          <div className="grid">{active.map((p) => <ProjectCard key={p.id} p={p} showClient />)}</div>
        ) : (
          <Empty>No hay proyectos activos.</Empty>
        )}
      </section>

      <section className="section">
        <div className="section__head">
          <h2>Todos los clientes</h2>
          <span className="input input--search">
            <input placeholder="Buscar cliente…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </span>
        </div>
        {shown.length ? (
          <div className="table card">
            <div className="table__row table__row--head">
              <span>Cliente</span>
              <span>Proyectos</span>
              <span>Último ingreso</span>
            </div>
            {shown.map((c) => (
              <Link key={c.id} to={`/clientes/${c.id}`} className="table__row">
                <span>
                  <strong>{c.name}</strong>
                  <small>{[c.contact_name, c.email ?? 'Solo facturación'].filter(Boolean).join(' · ')}</small>
                </span>
                <span className="mono">
                  {c.active_projects} activos · {c.projects} total
                </span>
                <span className="mono">{c.account_active === 0 ? 'Acceso desactivado' : c.last_login_at ? formatDateTime(c.last_login_at) : 'Nunca'}</span>
              </Link>
            ))}
          </div>
        ) : (
          <Empty>{filter ? 'Ningún cliente coincide.' : 'Todavía no hay clientes.'}</Empty>
        )}
      </section>
    </>
  );
}

export function HomePage({ me }: { me: Me }) {
  return me.role === 'client' ? <ClientHome me={me} /> : <StaffHome me={me} />;
}
