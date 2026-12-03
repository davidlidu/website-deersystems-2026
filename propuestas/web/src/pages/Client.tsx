import { Fragment, lazy, Suspense, useState } from 'react';
import { accountSummary, api, docDate, formatDateTime, formatMoney, loadChunk, navigate, useApi, useLocation, type Me, type ProjectSummary, type Receipt, type Statement } from '../lib';
import { daysLate, today } from '../lib';
import { Empty, ErrorBox, Link, Loading, PageHead, SecretBox, useAction, useToast } from '../ui';
import { InvoiceStatus } from './billing/InvoiceStatus';
import { useUngroup } from './billing/GroupBar';
import { ReceiptDetail } from './billing/ReceiptDetail';
import { ReceiptForm } from './billing/ReceiptForm';
import { CatchUpBanner, CatchUpInvoices, useCatchUp } from './billing/CatchUp';
import { ProjectCard } from './Home';
import { ClientPeople, type ClientAccount } from './ClientPeople';
import { AskAi } from './ClientAsk';
import { AnswersDialog, LinkList, type LinkSummary } from './Forms';
import { ClientDocs } from './ClientDocs';

const MailPage = lazy(() => loadChunk(() => import('./Mail')).then((m) => ({ default: m.MailPage })));

interface ClientDetail {
  id: number;
  name: string;
  contact_name: string;
  email: string | null;
  phone: string;
  created_at: string;
  doc_type: string;
  doc_number: string;
  city: string;
  address: string;
  sb_id: string | null;
  extraEmails: ExtraEmail[];
  account: { email: string; active: boolean; lastLoginAt: string | null } | null;
  /** Todas las personas que entran al portal (la principal primero). */
  accounts: ClientAccount[];
  projects: ProjectSummary[];
}

interface ExtraEmail {
  email: string;
  label: string;
  /** Si recibe las cuentas de cobro. */
  invoices: boolean;
}

/** Otros correos del cliente (facturación, contabilidad, gerencia…), cada uno con su etiqueta. */
function ExtraEmails({ list, onChange }: { list: ExtraEmail[]; onChange: (list: ExtraEmail[]) => void }) {
  const edit = (i: number, p: Partial<ExtraEmail>) => onChange(list.map((e, j) => (j === i ? { ...e, ...p } : e)));
  return (
    <div className="field field--wide">
      <span className="field__label">Otros correos</span>
      {list.length > 0 && (
        <div className="extra-emails">
          {list.map((e, i) => (
            <div key={i} className="extra-emails__row">
              <span className="input">
                <input value={e.label} onChange={(ev) => edit(i, { label: ev.target.value })} placeholder="Para qué (p. ej. Facturación)" aria-label="Etiqueta del correo" maxLength={60} />
              </span>
              <span className="input">
                <input type="email" value={e.email} onChange={(ev) => edit(i, { email: ev.target.value })} placeholder="correo@empresa.com" aria-label="Correo" />
              </span>
              <label className="auto-switch auto-switch--left extra-emails__invoices">
                <span className="switch">
                  <input type="checkbox" role="switch" checked={e.invoices} onChange={(ev) => edit(i, { invoices: ev.target.checked })} />
                  <span className="switch__track" aria-hidden="true" />
                </span>
                <span>Recibe cuentas de cobro</span>
              </label>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => onChange(list.filter((_, j) => j !== i))} aria-label={`Quitar ${e.email || 'correo'}`}>
                Quitar
              </button>
            </div>
          ))}
        </div>
      )}
      {list.length < 10 && (
        <button type="button" className="btn btn--outline btn--sm extra-emails__add" onClick={() => onChange([...list, { email: '', label: list.length ? '' : 'Facturación', invoices: true }])}>
          + Agregar correo
        </button>
      )}
    </div>
  );
}

/** Datos que salen en la cuenta de cobro, editables por el administrador. */
function BillingData({ c, onSaved }: { c: ClientDetail; onSaved: () => void }) {
  const [f, setF] = useState({
    name: c.name,
    contactName: c.contact_name,
    docType: c.doc_type || 'NIT',
    docNumber: c.doc_number,
    city: c.city,
    address: c.address,
    phone: c.phone,
    email: c.email ?? '',
    extraEmails: c.extraEmails ?? [],
  });
  const { busy, run } = useAction();
  const toast = useToast();
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  return (
    <section className="card form-section" style={{ marginTop: 24 }}>
      <h2>Datos de facturación</h2>
      <div className="form-grid">
        <label className="field">
          <span className="field__label">Nombre o razón social</span>
          <span className="input">
            <input value={f.name} onChange={(e) => set({ name: e.target.value })} />
          </span>
        </label>
        <label className="field">
          <span className="field__label">Documento</span>
          <span className="doc-field">
            <span className="input">
              <select value={f.docType} onChange={(e) => set({ docType: e.target.value })} aria-label="Tipo de documento">
                {['NIT', 'CC', 'CE', 'Pasaporte'].map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </span>
            <span className="input">
              <input value={f.docNumber} onChange={(e) => set({ docNumber: e.target.value })} aria-label="Número de documento" placeholder="Número" />
            </span>
          </span>
        </label>
        {(
          [
            ['contactName', 'Contacto'],
            ['city', 'Ciudad'],
            ['address', 'Dirección'],
            ['phone', 'Teléfono'],
            ['email', 'Correo de contacto'],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="field">
            <span className="field__label">{label}</span>
            <span className="input">
              <input value={f[k]} type={k === 'email' ? 'email' : 'text'} onChange={(e) => set({ [k]: e.target.value })} />
            </span>
          </label>
        ))}
        <ExtraEmails list={f.extraEmails} onChange={(extraEmails) => set({ extraEmails })} />
      </div>
      <button
        className="btn btn--primary btn--sm"
        disabled={busy}
        onClick={() =>
          run(async () => {
            await api('PATCH', `clients/${c.id}`, f);
            set({ extraEmails: f.extraEmails.filter((e) => e.email.trim()) });
            toast('Datos guardados.');
            onSaved();
          })
        }
      >
        Guardar
      </button>
    </section>
  );
}

/** Estado de cuenta: cuentas de cobro, abonos y saldo (como el reporte por cliente de SmartBilling). */
function ClientStatement({ clientId }: { clientId: number }) {
  const { data, error, loading, reload } = useApi<Statement>(`clients/${clientId}/statement`);
  const [paying, setPaying] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Receipt | null>(null);
  const { ungroup } = useUngroup(() => reload());
  const { run } = useAction();
  const toast = useToast();
  const catchUp = useCatchUp();
  const remove = (r: Receipt) => {
    if (!confirm(`¿Eliminar el abono de ${formatMoney(r.amountCop)} del ${docDate(r.date)}? La cuenta de cobro vuelve a quedar con ese saldo y también se borra el ingreso de tu Gestor financiero.`)) return;
    run(async () => {
      await api('DELETE', `receipts/${r.id}`);
      setOpenId(null);
      if (editing?.id === r.id) setEditing(null);
      toast('Abono eliminado.');
      reload();
    });
  };
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const s = data!;
  const acc = accountSummary(s);
  return (
    <section className="section">
      <div className="section__head">
        <h2>Estado de cuenta</h2>
        <div className="actions actions--tight">
          <Link className="btn btn--primary btn--sm" to={`/facturacion/nueva?cliente=${clientId}`}>
            + Cuenta de cobro
          </Link>
          <button className="btn btn--outline btn--sm" onClick={() => setPaying(!paying)}>
            {paying ? 'Cerrar' : '+ Abono'}
          </button>
        </div>
      </div>
      <div className="kpis">
        <div className="kpi card">
          <small>{acc.byPlan ? 'Valor de sus proyectos' : 'Facturado'}</small>
          <strong>{formatMoney(acc.base)}</strong>
          {acc.usdTotal > 0 && <span className="hint">+ {formatMoney(acc.usdTotal, 'USD')} en dólares sin TRM.</span>}
          {acc.byPlan && <span className="hint">Según el plan de pagos (facturado: {formatMoney(s.totals.invoiced)}).</span>}
        </div>
        <div className="kpi card">
          <small>Abonado</small>
          <strong>{formatMoney(acc.paid)}</strong>
          {acc.usdPaid > 0 && <span className="hint">+ {formatMoney(acc.usdPaid, 'USD')} en dólares.</span>}
          {(s.totals.catchUp ?? 0) > 0 && (
            <span className="hint">No incluye {formatMoney(s.totals.catchUp!)} de «Poner al día»: solo marcan cuentas como pagadas.</span>
          )}
        </div>
        <div className="kpi card">
          <small>{acc.balance < 0 ? 'Saldo a favor del cliente' : 'Saldo pendiente'}</small>
          {acc.balance === 0 && acc.usdWithoutTrm > 0 ? (
            <>
              <strong>{formatMoney(acc.usdWithoutTrm, 'USD')}</strong>
              <span className="hint">En dólares. Para verlo en pesos, fija la TRM en Pagos del proyecto.</span>
            </>
          ) : (
            <>
              <strong>{formatMoney(Math.abs(acc.balance))}</strong>
              {acc.usdWithoutTrm > 0 && <span className="hint">+ {formatMoney(acc.usdWithoutTrm, 'USD')} sin TRM (fíjala en Pagos del proyecto).</span>}
            </>
          )}
          {!!s.plan?.overdue?.count && (
            <span className="hint hint--late">
              Vencido: {s.plan.overdue.cop ? formatMoney(s.plan.overdue.cop) : ''}
              {s.plan.overdue.cop && s.plan.overdue.usdWithoutTrm ? ' + ' : ''}
              {s.plan.overdue.usdWithoutTrm ? formatMoney(s.plan.overdue.usdWithoutTrm, 'USD') : ''} ({s.plan.overdue.count} {s.plan.overdue.count === 1 ? 'pago' : 'pagos'})
            </span>
          )}
        </div>
      </div>
      {acc.byPlan && s.plan!.upcoming.length > 0 && (
        <div className="table card plan-upcoming">
          {s.plan!.upcoming.map((u, i) => (
            <div key={i} className="table__row pay-client">
              <span>
                <strong>{u.label}</strong>
                <small>{u.projectName}</small>
              </span>
              <span className="mono">{u.dueDate ? docDate(u.dueDate) : 'Sin fecha'}</span>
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
      {editing && (
        <ReceiptForm
          key={editing.id}
          receipt={editing}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {paying && (
        <ReceiptForm
          clientId={clientId}
          onCancel={() => setPaying(false)}
          onDone={() => {
            setPaying(false);
            reload();
          }}
        />
      )}
      <CatchUpBanner mode={catchUp.data} />
      <div className="statement">
        <div>
          <h3 className="subhead">Cuentas de cobro</h3>
          {s.invoices.length ? (
            catchUp.data?.enabled ? (
              <CatchUpInvoices invoices={s.invoices} onDone={reload} />
            ) : (
              <div className="table card">
                {s.invoices.map((i) => (
                  <Link key={i.id} to={`/cuentas-de-cobro/${i.id}`} className={`table__row pay-client${i.status === 'anulada' ? ' is-void' : ''}`}>
                    <span className="mono">
                      <strong>{i.number}</strong>
                    </span>
                    <span className="mono">{docDate(i.date)}</span>
                    <span className="mono">{formatMoney(i.totalCop)}</span>
                    <span>
                      <InvoiceStatus i={i} />
                    </span>
                  </Link>
                ))}
              </div>
            )
          ) : (
            <Empty>Sin cuentas de cobro.</Empty>
          )}
        </div>
        <div>
          <h3 className="subhead">Abonos</h3>
          {s.receipts.length ? (
            <div className="table card">
              {s.receipts.map((r) => (
                <Fragment key={r.id}>
                  <button
                    type="button"
                    className={`table__row pay-client is-clickable${openId === r.id ? ' is-open' : ''}`}
                    aria-expanded={openId === r.id}
                    title="Ver detalle del pago"
                    onClick={() => setOpenId(openId === r.id ? null : r.id)}
                  >
                    <span className="mono">{docDate(r.date)}</span>
                    <span className="mono">{formatMoney(r.amountCop)}</span>
                    <span>{r.method}</span>
                    <span>
                      {(r.applications ?? []).length > 0 ? <small>CC {r.applications!.map((a) => a.number).join(', ')}</small> : null}
                      {r.catchUp ? (
                        <small className="sync sync--off">Puesta al día</small>
                      ) : (
                        r.sendToFinance === false && <small className="sync sync--off">No se envía</small>
                      )}
                    </span>
                  </button>
                  {openId === r.id && (
                    <ReceiptDetail
                      r={r}
                      onUngroup={ungroup}
                      onDelete={r.paymentId ? undefined : () => remove(r)}
                      onEdit={
                        r.paymentId
                          ? undefined
                          : () => {
                              setPaying(false);
                              setEditing(r);
                              setTimeout(() => document.querySelector('.receipt-form')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
                            }
                      }
                    />
                  )}
                </Fragment>
              ))}
            </div>
          ) : (
            <Empty>Sin abonos.</Empty>
          )}
        </div>
      </div>
    </section>
  );
}

export function ClientPage({ me, id }: { me: Me; id: number }) {
  const { data, error, loading, reload } = useApi<ClientDetail>(`clients/${id}`);
  const [secret, setSecret] = useState<{ password: string; mailed: boolean; error?: string } | null>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  const { query } = useLocation();

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const c = data!;
  const owner = me.role === 'owner';
  // Pestañas (solo el administrador): el resumen del cliente y su documentación.
  const asked = query.get('tab');
  const tab = owner && (asked === 'documentos' || asked === 'correos') ? asked : 'resumen';

  const resetPassword = () => {
    if (!confirm(`¿Generar una contraseña nueva para ${c.email}?\n\nLa actual deja de funcionar y se le envía la nueva por correo.`)) return;
    run(async () => {
      const r = await api<{ password: string; mail: { sent: boolean; error?: string } }>('POST', `clients/${c.id}/password`);
      setSecret({ password: r.password, mailed: r.mail.sent, error: r.mail.error });
      toast(r.mail.sent ? 'Contraseña nueva enviada por correo.' : 'Contraseña generada, pero el correo no salió.', !r.mail.sent);
    });
  };

  const giveAccess = () => {
    const email = prompt('¿Con qué correo va a entrar? Le llega su contraseña por correo.', c.email ?? '');
    if (!email) return;
    run(async () => {
      const r = await api<{ password: string; mail: { sent: boolean; error?: string } }>('POST', `clients/${c.id}/access`, { email });
      setSecret({ password: r.password, mailed: r.mail.sent, error: r.mail.error });
      toast(r.mail.sent ? 'Acceso creado y enviado por correo.' : 'Acceso creado, pero el correo no salió.', !r.mail.sent);
      await reload();
    });
  };

  const toggleAccess = () =>
    run(async () => {
      await api('PATCH', `clients/${c.id}`, { active: !c.account!.active });
      toast(c.account!.active ? 'Acceso desactivado.' : 'Acceso activado.');
      await reload();
    });

  return (
    <>
      <div className="crumbs">
        <Link to="/">Clientes</Link> / {c.name}
      </div>
      <PageHead eyebrow="Cliente" title={c.name}>
        <div className="facts">
          {c.contact_name && (
            <span>
              <small>Contacto</small>
              {c.contact_name}
            </span>
          )}
          <span>
            <small>Correo</small>
            {c.email ?? 'Sin correo'}
          </span>
          {c.doc_number && (
            <span>
              <small>{c.doc_type || 'NIT/CC'}</small>
              {c.doc_number}
            </span>
          )}
          {c.phone && (
            <span>
              <small>Teléfono</small>
              {c.phone}
            </span>
          )}
          <span>
            <small>Último ingreso</small>
            {c.account?.lastLoginAt ? formatDateTime(c.account.lastLoginAt) : 'Nunca'}
          </span>
        </div>
        {owner && !c.account && (
          <div className="actions">
            <button className="btn btn--outline btn--sm" disabled={busy} onClick={giveAccess}>
              Dar acceso al portal
            </button>
            <span className="hint">Este cliente solo tiene facturación: aún no entra al portal.</span>
          </div>
        )}
        {owner && c.account && (
          <div className="actions">
            <button className="btn btn--outline btn--sm" disabled={busy} onClick={resetPassword}>
              Generar y enviar contraseña nueva
            </button>
            <button className="btn btn--outline btn--sm btn--danger" disabled={busy} onClick={toggleAccess}>
              {c.account.active ? 'Desactivar acceso' : 'Activar acceso'}
            </button>
          </div>
        )}
        {secret && (
          <SecretBox
            label="Contraseña nueva"
            value={secret.password}
            note={secret.mailed ? 'Ya se envió al cliente. Solo se muestra esta vez.' : `No se envió: ${secret.error}. Compártela por otro medio.`}
          />
        )}
      </PageHead>
      {owner && (
        <div className="segmented tpl-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'resumen'} className={tab === 'resumen' ? 'is-active' : ''} onClick={() => navigate(`/clientes/${c.id}`)}>
            Resumen
          </button>
          <button role="tab" aria-selected={tab === 'documentos'} className={tab === 'documentos' ? 'is-active' : ''} onClick={() => navigate(`/clientes/${c.id}?tab=documentos`)}>
            Documentación
          </button>
          <button role="tab" aria-selected={tab === 'correos'} className={tab === 'correos' ? 'is-active' : ''} onClick={() => navigate(`/clientes/${c.id}?tab=correos`)}>
            Correos
          </button>
        </div>
      )}
      {tab === 'documentos' ? (
        <ClientDocs clientId={c.id} clientName={c.name} clientEmail={c.email} projects={c.projects} />
      ) : tab === 'correos' ? (
        <Suspense fallback={<Loading />}>
          <MailPage client={{ id: c.id, name: c.name }} ownerName={me.name} />
        </Suspense>
      ) : (
        <>
      {owner && <AskAi clientId={c.id} />}
      <section className="section">
        <div className="section__head">
          <h2>Proyectos</h2>
          <span className="mono">{c.projects.length}</span>
        </div>
        {c.projects.length ? (
          <div className="grid">{c.projects.map((p) => <ProjectCard key={p.id} p={p} />)}</div>
        ) : (
          <Empty>Este cliente no tiene proyectos.</Empty>
        )}
      </section>
      {owner && <ClientForms clientId={c.id} />}
      {owner && c.account && <ClientPeople clientId={c.id} accounts={c.accounts} projects={c.projects} onChange={reload} />}
      {owner && <ClientStatement clientId={c.id} />}
      {owner && <BillingData key={c.id} c={c} onSaved={reload} />}
      {owner && <NexoAgency clientId={c.id} clientName={c.name} />}
        </>
      )}
    </>
  );
}

/**
 * Si el cliente es una agencia de Nexo Bot: con qué agencia de app.nxobot.com se liga. Así, cuando apruebe una propuesta
 * de Nexo Bot, su cliente final se crea en esa cuenta (en implementación) y se cobra desde la salida en vivo.
 */
function NexoAgency({ clientId, clientName }: { clientId: number; clientName: string }) {
  const current = useApi<{ agencyId: string | null; agencyName: string | null; configured: boolean }>(`clients/${clientId}/nexobot`);
  const [list, setList] = useState<{ id: string; name: string; tier: string; status: string }[] | null>(null);
  const [open, setOpen] = useState(false);
  const { busy, run } = useAction();
  const toast = useToast();
  if (!current.data) return null;
  const { agencyId, configured } = current.data;
  const linkedName = list?.find((a) => a.id === agencyId)?.name ?? current.data.agencyName;
  const load = () =>
    run(async () => {
      const r = await api<{ configured: boolean; agencies: { id: string; name: string; tier: string; status: string }[] }>('GET', 'nexobot/agencies');
      setList(r.agencies);
      setOpen(true);
    });
  const save = (id: string) =>
    run(async () => {
      await api('PUT', `clients/${clientId}/nexobot`, { agencyId: id || null });
      toast(id ? `${clientName} quedó ligado a su agencia en Nexo Bot.` : 'Se quitó la agencia de Nexo Bot.');
      current.reload();
      setOpen(false);
    });
  if (!configured && !agencyId) return null;
  return (
    <section className="card form-section" style={{ marginTop: 24 }}>
      <h2>Agencia en Nexo Bot</h2>
      <p className="hint">
        {agencyId
          ? `Ligado a ${linkedName ?? 'su agencia'} en app.nxobot.com. Cuando apruebe una propuesta de Nexo Bot, el cliente final se crea en esa cuenta, en implementación.`
          : 'Si este cliente revende Nexo Bot, lígalo con su agencia: al aprobar una propuesta de Nexo Bot, su cliente final se crea allá automáticamente.'}
      </p>
      {open && list ? (
        <label className="field">
          <span className="field__label">Agencia</span>
          <span className="input">
            <select value={agencyId ?? ''} disabled={busy} onChange={(e) => save(e.target.value)}>
              <option value="">Ninguna</option>
              {list.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {a.tier}
                  {a.status !== 'active' ? ' (suspendida)' : ''}
                </option>
              ))}
            </select>
          </span>
        </label>
      ) : (
        <button type="button" className="btn btn--outline btn--sm" disabled={busy || !configured} onClick={load}>
          {agencyId ? 'Cambiar agencia' : 'Ligar con su agencia de Nexo Bot'}
        </button>
      )}
      {!configured && <p className="hint">Falta configurar NEXOBOT_API_KEY en Partners.</p>}
    </section>
  );
}

/** Los formularios y onboardings que le enviaste al cliente, con sus respuestas (quedan en su espacio). */
function ClientForms({ clientId }: { clientId: number }) {
  const { data, reload } = useApi<LinkSummary[]>(`clients/${clientId}/forms`);
  const [viewing, setViewing] = useState<number | null>(null);
  return (
    <section className="section">
      <div className="section__head">
        <h2>Formularios y onboardings</h2>
        <span className="mono">{data?.length ?? 0}</span>
      </div>
      {data && data.length ? (
        <LinkList links={data} onView={setViewing} onChange={reload} />
      ) : (
        <Empty>
          Aún no le has enviado formularios. Créalos y envíalos desde <Link to="/formularios">Formularios</Link>.
        </Empty>
      )}
      {viewing && <AnswersDialog id={viewing} onClose={() => setViewing(null)} onChange={reload} />}
    </section>
  );
}
