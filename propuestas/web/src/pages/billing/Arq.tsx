import { useEffect, useState } from 'react';
import { api, docDate, formatMoney, today, useApi } from '../../lib';
import { Link, MoneyInput, useAction, useToast } from '../../ui';

/**
 * Saldo en ARQ: los pagos en USD que entraron a tu cuenta de ARQ y que aún no pasas a pesos. Su ingreso no está en el
 * Gestor (sus pesos son un estimado). Al pasar a pesos eliges cuáles fueron, escribes los pesos que te llegaron y la
 * fecha: ahí entra el ingreso, con la TRM real del retiro.
 */
interface ArqItem {
  id: number;
  date: string;
  usd: number;
  amount: number;
  estimatedCop: number;
  clientName: string;
  projectId: number | null;
  projectName: string;
  label: string;
}

export function ArqBalance() {
  const { data, reload } = useApi<{ items: ArqItem[]; usd: number }>('billing/arq');
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [date, setDate] = useState(today());
  const [cop, setCop] = useState('');
  const { busy, run } = useAction();
  const toast = useToast();
  const items = data?.items ?? [];

  useEffect(() => setSel(new Set(items.map((i) => i.id))), [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!items.length) return null;
  const chosen = items.filter((i) => sel.has(i.id));
  const usd = Math.round(chosen.reduce((n, i) => n + i.usd, 0) * 100) / 100;
  const trm = usd && Number(cop) ? Number(cop) / usd : 0;
  const toggle = (id: number) => {
    const next = new Set(sel);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSel(next);
  };

  const convert = () =>
    run(async () => {
      const r = await api<{ warning: string | null }>('POST', 'billing/arq/convert', { ids: [...sel], date, totalCop: Number(cop) });
      if (r.warning) toast(`Pasado a pesos, pero el Gestor respondió: ${r.warning} Reintenta desde Abonos.`, true);
      else toast(`Listo: ${formatMoney(Number(cop))} registrados en tu Gestor financiero.`);
      setOpen(false);
      setCop('');
      reload();
    });

  return (
    <section className="card arq">
      <div className="arq__head">
        <div>
          <span className="eyebrow">Saldo en ARQ</span>
          <strong className="arq__total">{formatMoney(data!.usd, 'USD')}</strong>
          <span className="hint">
            {items.length} {items.length === 1 ? 'pago' : 'pagos'} sin pasar a pesos · su ingreso entra al Gestor cuando los pases
          </span>
        </div>
        <button className="btn btn--primary btn--sm" onClick={() => setOpen(!open)}>
          {open ? 'Cerrar' : 'Pasar a pesos'}
        </button>
      </div>

      <ul className="arq__list">
        {items.map((i) => (
          <li key={i.id}>
            {open && <input type="checkbox" checked={sel.has(i.id)} onChange={() => toggle(i.id)} aria-label={`Incluir ${i.clientName}`} />}
            <span>
              <strong>{i.clientName}</strong>
              <small>
                {i.projectId ? <Link to={`/proyectos/${i.projectId}?tab=pagos`}>{i.projectName}</Link> : i.projectName}
                {i.projectName ? ' · ' : ''}
                {i.label} · {docDate(i.date)}
              </small>
            </span>
            <span className="arq__amount">
              {formatMoney(i.usd, 'USD')}
              <small>≈ {formatMoney(i.estimatedCop)}</small>
            </span>
          </li>
        ))}
      </ul>

      {open && (
        <div className="arq__convert">
          <label className="field">
            <span className="field__label">Fecha en que llegaron</span>
            <span className="input">
              <input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Pesos que te llegaron (COP)</span>
            <span className="input">
              <MoneyInput value={cop} onChange={setCop} />
            </span>
          </label>
          <button className="btn btn--primary btn--sm" disabled={busy || !chosen.length || !Number(cop)} onClick={convert}>
            {busy ? 'Registrando…' : `Registrar ${formatMoney(usd, 'USD')} pasados a pesos`}
          </button>
          <p className="hint">
            {trm ? `TRM efectiva: ${trm.toLocaleString('es-CO', { maximumFractionDigits: 2 })} por dólar. ` : ''}
            Los pesos se reparten entre los pagos elegidos según sus dólares; los de un mismo cliente quedan como un solo ingreso en el Gestor.
          </p>
        </div>
      )}
    </section>
  );
}
