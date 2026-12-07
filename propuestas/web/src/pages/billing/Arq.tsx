import { useState } from 'react';
import { api, docDate, formatMoney, today, useApi } from '../../lib';
import { Link, MoneyInput, useAction, useToast } from '../../ui';

/**
 * Saldo en ARQ: los dólares de pagos vía ARQ que aún no pasas a pesos. Su ingreso no está en el Gestor (lo que sigue
 * allá vale un estimado). Puedes pasarlo por partes: escribes cuántos dólares pasaste y cuántos pesos te llegaron; se
 * descuenta empezando por los pagos más antiguos y entra al Gestor con la fecha y la TRM real de ese paso.
 */
interface ArqItem {
  id: number;
  date: string;
  usd: number;
  leftUsd: number;
  convertedUsd: number;
  estimatedCop: number;
  clientName: string;
  projectId: number | null;
  projectName: string;
  label: string;
}
interface Conversion {
  id: number;
  date: string;
  usd: number;
  cop: number;
  trm: number;
  sync: 'ok' | 'error' | null;
  syncError: string | null;
  parts: { receiptId: number; usd: number; cop: number; clientName: string; label: string }[];
}
interface Overview {
  items: ArqItem[];
  usd: number;
  estimatedCop: number;
  conversions: Conversion[];
}

const num = (n: number) => n.toLocaleString('es-CO', { maximumFractionDigits: 2 });

export function ArqBalance() {
  const { data, setData } = useApi<Overview>('billing/arq');
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today());
  const [usd, setUsd] = useState('');
  const [cop, setCop] = useState('');
  const { busy, run } = useAction();
  const toast = useToast();
  if (!data || (!data.items.length && !data.conversions.length)) return null;

  const trm = Number(usd) && Number(cop) ? Number(cop) / Number(usd) : 0;
  const tooMuch = Number(usd) > data.usd + 0.01;

  const convert = () =>
    run(async () => {
      const r = await api<Overview & { warning: string | null }>('POST', 'billing/arq/convert', { usd: Number(usd), cop: Number(cop), date });
      setData(r);
      if (r.warning) toast(`Pasado a pesos, pero el Gestor respondió: ${r.warning} Puedes reintentarlo abajo.`, true);
      else toast(`Listo: ${formatMoney(Number(cop))} registrados en tu Gestor financiero.`);
      setOpen(false);
      setUsd('');
      setCop('');
    });
  const undo = (c: Conversion) => {
    if (!confirm(`¿Deshacer el paso a pesos del ${docDate(c.date)} (${formatMoney(c.usd, 'USD')} → ${formatMoney(c.cop)})? Su ingreso sale del Gestor y esos dólares vuelven al saldo de ARQ.`)) return;
    run(async () => {
      setData(await api<Overview>('DELETE', `billing/arq/conversions/${c.id}`));
      toast('Deshecho: los dólares volvieron a tu saldo de ARQ.');
    });
  };
  const retry = (c: Conversion) => run(async () => setData(await api<Overview>('POST', `billing/arq/conversions/${c.id}/sync`)));

  return (
    <section className="card arq">
      <div className="arq__head">
        <div>
          <span className="eyebrow">Saldo en ARQ</span>
          <strong className="arq__total">{formatMoney(data.usd, 'USD')}</strong>
          <span className="hint">
            {data.items.length
              ? `≈ ${formatMoney(data.estimatedCop)} estimado · su ingreso entra al Gestor a medida que lo pases a pesos`
              : 'Todo pasado a pesos.'}
          </span>
        </div>
        {data.items.length > 0 && (
          <button
            className="btn btn--primary btn--sm"
            onClick={() => {
              setOpen(!open);
              if (!usd) setUsd(String(data.usd));
            }}
          >
            {open ? 'Cerrar' : 'Pasar a pesos'}
          </button>
        )}
      </div>

      {open && (
        <div className="arq__convert">
          <label className="field">
            <span className="field__label">Fecha en que llegaron</span>
            <span className="input">
              <input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Dólares que pasaste (USD)</span>
            <span className="input">
              <MoneyInput value={usd} onChange={setUsd} />
            </span>
          </label>
          <label className="field">
            <span className="field__label">Pesos que te llegaron (COP)</span>
            <span className="input">
              <MoneyInput value={cop} onChange={setCop} />
            </span>
          </label>
          <button className="btn btn--primary btn--sm" disabled={busy || !Number(usd) || !Number(cop) || tooMuch} onClick={convert}>
            {busy ? 'Registrando…' : 'Registrar paso a pesos'}
          </button>
          <p className={`hint${tooMuch ? ' hint--error' : ''}`}>
            {tooMuch
              ? `En tu saldo hay ${formatMoney(data.usd, 'USD')}.`
              : `${trm ? `TRM efectiva: ${num(trm)} por dólar. ` : ''}Puedes pasarlo por partes: se descuenta del saldo empezando por los pagos más antiguos y entra al Gestor con esta fecha.`}
          </p>
        </div>
      )}

      {data.items.length > 0 && (
        <ul className="arq__list">
          {data.items.map((i) => (
            <li key={i.id}>
              <span>
                <strong>{i.clientName}</strong>
                <small>
                  {i.projectId ? <Link to={`/proyectos/${i.projectId}?tab=pagos`}>{i.projectName}</Link> : i.projectName}
                  {i.projectName ? ' · ' : ''}
                  {i.label} · {docDate(i.date)}
                </small>
              </span>
              <span className="arq__amount">
                {formatMoney(i.leftUsd, 'USD')}
                <small>{i.convertedUsd > 0 ? `de ${formatMoney(i.usd, 'USD')} · ${formatMoney(i.convertedUsd, 'USD')} ya en pesos` : `≈ ${formatMoney(i.estimatedCop)}`}</small>
              </span>
            </li>
          ))}
        </ul>
      )}

      {data.conversions.length > 0 && (
        <details className="arq__history" open={!data.items.length || undefined}>
          <summary>Pasos a pesos ({data.conversions.length})</summary>
          <ul className="arq__list">
            {data.conversions.map((c) => (
              <li key={c.id}>
                <span>
                  <strong>
                    {docDate(c.date)} · {formatMoney(c.usd, 'USD')} → {formatMoney(c.cop)}
                  </strong>
                  <small>
                    TRM {num(c.trm)} · {c.parts.map((p) => `${p.clientName} — ${p.label} (${formatMoney(p.usd, 'USD')})`).join(' + ')}
                  </small>
                  {c.sync === 'error' && (
                    <small className="sync sync--error">
                      ⚠ No se registró en el Gestor: {c.syncError}{' '}
                      <button className="linklike" disabled={busy} onClick={() => retry(c)}>
                        Reintentar
                      </button>
                    </small>
                  )}
                </span>
                <span className="arq__amount">
                  {c.sync === 'ok' && <small className="sync sync--ok">✓ En el Gestor</small>}
                  <button className="linklike" disabled={busy} onClick={() => undo(c)}>
                    Deshacer
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
