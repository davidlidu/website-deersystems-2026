import { formatMoney, type InvoiceSummary } from '../../lib';

/** Estado de una cuenta de cobro: Anulada, Pagada, Abono parcial (con lo que falta por pagar) o Pendiente. */
export function InvoiceStatus({ i }: { i: Pick<InvoiceSummary, 'status' | 'paid' | 'applied' | 'totalCop'> }) {
  if (i.status === 'anulada') return <span className="pill pill--bloqueada">Anulada</span>;
  if (i.paid) return <span className="pill pill--completada">Pagada</span>;
  if (i.applied > 0)
    return (
      <span className="pill-stack">
        <span className="pill pill--en_progreso">Abono parcial</span>
        <small className="pill-stack__note">Saldo {formatMoney(Math.max(0, i.totalCop - i.applied))}</small>
      </span>
    );
  return <span className="pill pill--pendiente">Pendiente</span>;
}
