import { forwardRef, useEffect, useRef, useState } from 'react';
import { accountSummary, docDate, formatMoney, today, useApi, type BillingProfile, type Statement } from '../../lib';
import { Loading, useToast } from '../../ui';
import { downloadPdf } from './pdf';

/** Lo del cliente que va en el encabezado del estado de cuenta. */
export interface StatementClient {
  name: string;
  docType: string;
  docNumber: string;
  address: string;
  city: string;
  phone: string;
  email: string | null;
}

const invoiceState = (i: Statement['invoices'][number]) => {
  const due = Math.max(0, Math.round((i.totalCop - (i.applied ?? 0)) * 100) / 100);
  if (i.paid || due < 0.5) return { due: 0, label: 'Pagada', tone: 'ok' };
  if (i.dueDate && i.dueDate < today()) return { due, label: 'Vencida', tone: 'late' };
  return { due, label: (i.applied ?? 0) > 0 ? 'Abonada' : 'Pendiente', tone: 'pending' };
};

/**
 * Estado de cuenta del cliente, como documento (A4, siempre en blanco): saldo, cuentas de cobro con lo abonado a cada
 * una, pagos programados del plan, abonos recibidos y la forma de pago. Los de «Poner al día» no aparecen como abonos.
 */
export const StatementDocument = forwardRef<HTMLDivElement, { statement: Statement; client: StatementClient; profile: BillingProfile }>(function StatementDocument(
  { statement: s, client: c, profile },
  ref,
) {
  const [logoOk, setLogoOk] = useState(true);
  const acc = accountSummary(s);
  const invoices = s.invoices.filter((i) => i.status !== 'anulada');
  const receipts = s.receipts.filter((r) => !r.catchUp);
  const upcoming = acc.byPlan ? (s.plan?.upcoming ?? []) : [];
  // Con cuentas de cobro, el saldo es lo que le falta a cada una (así cuadra con la tabla). Lo marcado en «Poner al día»
  // cuenta como pagado, pero no aparece como abono: se explica en una nota.
  const states = invoices.map(invoiceState);
  const caughtUp = s.receipts.filter((r) => r.catchUp).reduce((n, r) => n + r.amountCop, 0);
  const byInvoice = !acc.byPlan;
  const base = acc.base;
  const balance = byInvoice ? states.reduce((n, st) => n + st.due, 0) : acc.balance;
  const paid = byInvoice ? Math.round((base - balance) * 100) / 100 : acc.paid;
  const overdueCop = byInvoice ? states.filter((st) => st.tone === 'late').reduce((n, st) => n + st.due, 0) : (s.plan?.overdue?.cop ?? 0);
  const hasUsd = invoices.some((i) => i.currency === 'USD') || upcoming.some((u) => u.currency === 'USD');
  return (
    <div ref={ref} className="cc-doc st-doc">
      <header className="cc-doc__head">
        <div>
          {profile.logo && logoOk ? (
            <img src={profile.logo} alt={profile.name} className="cc-doc__logo" onError={() => setLogoOk(false)} />
          ) : (
            <strong className="cc-doc__brand">{profile.name}</strong>
          )}
        </div>
        <div className="cc-doc__title">
          <h2>ESTADO DE CUENTA</h2>
          <p>
            <strong>Fecha de corte:</strong> {docDate(today())}
          </p>
        </div>
      </header>

      <section className="cc-doc__parties">
        <div>
          <h3>Cliente:</h3>
          <p className="cc-doc__strong">{c.name}</p>
          {c.docNumber && (
            <p>
              {c.docType || 'NIT/CC'}: {c.docNumber}
            </p>
          )}
          {c.address && <p>Dirección: {c.address}</p>}
          {c.city && <p>Ciudad: {c.city}</p>}
          {c.phone && <p>Teléfono: {c.phone}</p>}
        </div>
        <div>
          <h3>Emitido por:</h3>
          <p className="cc-doc__strong">{profile.name}</p>
          {profile.docNumber && (
            <p>
              {profile.docType || 'CC'}: {profile.docNumber}
            </p>
          )}
          {profile.email && <p>{profile.email}</p>}
        </div>
      </section>

      <section className="st-doc__summary" data-pdf-break>
        <div>
          <small>{acc.byPlan ? 'Valor de los proyectos' : 'Total facturado'}</small>
          <strong>{formatMoney(base)}</strong>
        </div>
        <div>
          <small>Total pagado</small>
          <strong>{formatMoney(paid)}</strong>
        </div>
        <div className={balance > 0 ? 'is-due' : ''}>
          <small>{balance < 0 ? 'Saldo a favor' : 'Saldo pendiente'}</small>
          <strong>{formatMoney(Math.abs(balance))}</strong>
          {overdueCop > 0 ? <span>Vencido: {formatMoney(overdueCop)}</span> : null}
        </div>
      </section>
      {byInvoice && caughtUp > 0 && (
        <p className="st-doc__note" data-pdf-break>
          Lo pagado incluye {formatMoney(caughtUp)} de pagos anteriores ya conciliados, que no aparecen en «Abonos recibidos».
        </p>
      )}
      {acc.usdWithoutTrm > 0 && (
        <p className="st-doc__note" data-pdf-break>
          Además, {formatMoney(acc.usdWithoutTrm, 'USD')} pendientes en dólares, que se liquidan a la TRM del día del pago.
        </p>
      )}

      {invoices.length > 0 && (
        <>
          <h3 className="st-doc__title" data-pdf-break>
            Cuentas de cobro
          </h3>
          <table className="cc-doc__items st-doc__table">
            <thead>
              <tr>
                <th>Número</th>
                <th>Fecha</th>
                <th>Vence</th>
                <th className="r">Valor</th>
                <th className="r">Abonado</th>
                <th className="r">Saldo</th>
                <th className="c">Estado</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => {
                const st = invoiceState(i);
                return (
                  <tr key={i.id} data-pdf-break>
                    <td>
                      <strong>{i.number}</strong>
                      {i.projectName && <small>{i.projectName}</small>}
                    </td>
                    <td>{docDate(i.date)}</td>
                    <td>{i.dueDate ? docDate(i.dueDate) : '—'}</td>
                    <td className="r">
                      {formatMoney(i.totalCop)}
                      {i.currency === 'USD' && <small>{formatMoney(i.total, 'USD')}</small>}
                    </td>
                    <td className="r">{formatMoney(Math.min(i.applied ?? 0, i.totalCop))}</td>
                    <td className="r">{st.due ? formatMoney(st.due) : '—'}</td>
                    <td className="c">
                      <span className={`st-doc__tag is-${st.tone}`}>{st.label}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      {upcoming.length > 0 && (
        <>
          <h3 className="st-doc__title" data-pdf-break>
            Pagos programados
          </h3>
          <table className="cc-doc__items st-doc__table">
            <thead>
              <tr>
                <th>Concepto</th>
                <th>Proyecto</th>
                <th>Fecha</th>
                <th className="r">Valor</th>
                <th className="c">Estado</th>
              </tr>
            </thead>
            <tbody>
              {upcoming.map((u, k) => {
                const late = !!u.dueDate && u.dueDate < today();
                return (
                  <tr key={k} data-pdf-break>
                    <td>{u.label}</td>
                    <td>{u.projectName}</td>
                    <td>{u.dueDate ? docDate(u.dueDate) : 'Sin fecha'}</td>
                    <td className="r">
                      {formatMoney(u.amount, u.currency)}
                      {u.currency === 'USD' && u.amountCop ? <small>≈ {formatMoney(u.amountCop)}</small> : null}
                    </td>
                    <td className="c">
                      <span className={`st-doc__tag is-${late ? 'late' : 'pending'}`}>{late ? 'Vencido' : 'Pendiente'}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <h3 className="st-doc__title" data-pdf-break>
        Abonos recibidos
      </h3>
      {receipts.length ? (
        <table className="cc-doc__items st-doc__table">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Medio</th>
              <th>Aplicado a</th>
              <th className="r">Valor</th>
            </tr>
          </thead>
          <tbody>
            {receipts.map((r) => (
              <tr key={r.id} data-pdf-break>
                <td>{docDate(r.date)}</td>
                <td>{r.method || '—'}</td>
                <td>{(r.applications ?? []).length ? `CC ${r.applications!.map((a) => a.number).join(', ')}` : r.paymentId ? 'Plan de pagos' : '—'}</td>
                <td className="r">
                  {formatMoney(r.amountCop)}
                  {r.currency === 'USD' && <small>{formatMoney(r.amount, 'USD')}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="st-doc__note" data-pdf-break>
          Sin abonos registrados.
        </p>
      )}

      {(profile.bankInfo || profile.qr || (hasUsd && profile.bankInfoUsd)) && (balance > 0 || acc.usdWithoutTrm > 0) && (
        <section className="cc-doc__pay" data-pdf-break="pay">
          <div className="cc-doc__pay-text">
            <h3>Forma de pago</h3>
            {profile.bankInfo && <p className="cc-doc__notes">{profile.bankInfo}</p>}
            {hasUsd && profile.bankInfoUsd && <p className="cc-doc__notes">{profile.bankInfoUsd}</p>}
          </div>
          {profile.qr && <img src={profile.qr} alt="Código QR para pagar" className="cc-doc__qr" />}
        </section>
      )}

      <footer className="cc-doc__foot" data-pdf-break>
        {[profile.name, profile.address, profile.phone && `Cel. ${profile.phone}`, profile.email].filter(Boolean).join(' - ')}
      </footer>
    </div>
  );
});

export const statementPdfName = (client: string) => `Estado de cuenta ${client} ${today()}.pdf`.replace(/[\\/:*?"<>|]+/g, '-');

/** Vista previa del estado de cuenta y su descarga en PDF. */
export function StatementPdfDialog({ statement, client, onClose }: { statement: Statement; client: StatementClient; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const doc = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const profile = useApi<BillingProfile>('billing/profile?images=url', { keep: true });
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState(1);
  const toast = useToast();

  useEffect(() => {
    ref.current?.showModal();
  }, []);
  // La hoja mide 794 px (A4): en pantallas angostas se reduce para verla; el PDF siempre sale a tamaño completo.
  useEffect(() => {
    const el = paper.current;
    if (!el) return;
    const fit = () => setZoom(Math.min(1, (el.clientWidth - 24) / 794));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [profile.data]);

  const download = async () => {
    if (!doc.current) return;
    setBusy(true);
    const prev = zoom;
    try {
      setZoom(1);
      await new Promise((r) => setTimeout(r, 60));
      await downloadPdf(doc.current, statementPdfName(client.name));
    } catch (err) {
      toast(`No se pudo generar el PDF: ${(err as Error).message}`, true);
    } finally {
      setZoom(prev);
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      className="modal modal--wide st-modal"
      aria-labelledby="st-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) ref.current?.close();
      }}
    >
      <div className="modal__in">
        <header className="modal__head">
          <h2 id="st-title">Estado de cuenta · {client.name}</h2>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
            ✕
          </button>
        </header>
        <div className="actions actions--tight">
          <button className="btn btn--primary btn--sm" disabled={busy || !profile.data} onClick={download}>
            {busy ? 'Generando PDF…' : 'Descargar PDF'}
          </button>
          <span className="hint">Corte al {docDate(today())}. Lo de «Poner al día» no aparece como abono.</span>
        </div>
        <div className="cc-paper st-paper" ref={paper}>
          {profile.data ? (
            <div style={{ zoom }}>
              <StatementDocument ref={doc} statement={statement} client={client} profile={profile.data} />
            </div>
          ) : (
            <Loading />
          )}
        </div>
      </div>
    </dialog>
  );
}
