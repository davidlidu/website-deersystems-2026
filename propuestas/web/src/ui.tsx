import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';
import { navigate, STATUS, type Progress, type TaskStatus } from './lib';

// ───────── Enlaces internos ─────────

export function Link({ to, ...props }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      href={to}
      {...props}
      onClick={(e) => {
        props.onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(to);
      }}
    />
  );
}

// ───────── Campos de dinero ─────────

/** "1000000.5" → "1.000.000,5" (miles con punto, decimales con coma, como en Colombia). */
function groupMoney(raw: string) {
  const [int, dec] = raw.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return dec === undefined ? grouped : `${grouped},${dec}`;
}

/** Lo escrito ("1.000.000,5", "$ 2.500.000") → número plano ("1000000.5"). Un punto al final se toma como coma decimal. */
function parseMoney(text: string) {
  let s = text.replace(/[^\d.,]/g, '');
  if (!s.includes(',') && s.endsWith('.')) s = `${s.slice(0, -1)},`;
  const [int, ...dec] = s.split(',');
  const i = int.replace(/\./g, '').replace(/^0+(?=\d)/, '');
  return dec.length ? `${i || '0'}.${dec.join('').replace(/\./g, '')}` : i;
}

/**
 * Input de montos que separa los miles con punto mientras escribes.
 * `value` y `onChange` van en número plano ("1000000"), así `Number(value)` sigue funcionando.
 */
export function MoneyInput({
  value,
  onChange,
  ...props
}: { value: string; onChange: (value: string) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null); // cifras (y coma) antes del cursor, para dejarlo donde iba
  const shown = groupMoney(value);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || caret.current === null || document.activeElement !== el) return;
    let pos = 0;
    for (let seen = 0; pos < shown.length && seen < caret.current; pos++) if (/[\d,]/.test(shown[pos])) seen++;
    caret.current = null;
    el.setSelectionRange(pos, pos);
  });
  return (
    <input
      {...props}
      ref={ref}
      inputMode="decimal"
      value={shown}
      onChange={(e) => {
        let text = e.target.value;
        let at = e.target.selectionStart ?? text.length;
        // Borrar solo un punto de miles no cambiaría nada: se borra la cifra de al lado.
        const kind = (e.nativeEvent as InputEvent).inputType;
        if (parseMoney(text) === value && text.length === shown.length - 1) {
          if (kind === 'deleteContentBackward' && at > 0) text = text.slice(0, --at) + text.slice(at + 1);
          else if (kind === 'deleteContentForward') text = text.slice(0, at) + text.slice(at + 1);
        }
        const trailingDot = at === text.length && !text.includes(',') && text.endsWith('.');
        caret.current = (text.slice(0, at).match(/[\d,]/g)?.length ?? 0) + (trailingDot ? 1 : 0);
        onChange(parseMoney(text));
      }}
    />
  );
}

// ───────── Avisos ─────────

type Toast = { message: string; error: boolean } | null;
const ToastContext = createContext<(message: string, error?: boolean) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast>(null);
  const timer = useRef<number>(undefined);
  const show = useCallback((message: string, error = false) => {
    setToast({ message, error });
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), error ? 7000 : 3500);
  }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className={`toast${toast ? ' is-on' : ''}${toast?.error ? ' is-error' : ''}`} role="status">
        {toast?.message}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

/** Ejecuta una acción, bloquea mientras corre y muestra el error si falla. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
      setBusy(true);
      try {
        return await action();
      } catch (err) {
        toast((err as Error).message, true);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );
  return { busy, run };
}

// ───────── Piezas visuales ─────────

export function ProgressBar({ progress, size = 'md' }: { progress: Progress; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <div className={`progress progress--${size}`} title={`${progress.done} de ${progress.total} tareas completadas`}>
      <div className="progress__track">
        <div className="progress__fill" style={{ width: `${progress.percent}%` }} />
      </div>
      <span className="progress__value">{progress.percent}%</span>
    </div>
  );
}

export function StatusPill({ status }: { status: TaskStatus }) {
  return <span className={`pill pill--${status}`}>{STATUS[status]}</span>;
}

export function Loading({ label = 'Cargando…' }: { label?: string }) {
  return (
    <div className="loading" role="status">
      <span className="loading__dot" /> {label}
    </div>
  );
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="alert" role="alert">
      {message}
      {onRetry && (
        <button className="btn btn--outline btn--sm" onClick={onRetry}>
          Reintentar
        </button>
      )}
    </div>
  );
}

/** Pie de una lista por tandas (usePaged): «Mostrar N más · Mostrar todas». */
export function ShowMore({ rest, more, all, step = 300 }: { rest: number; more: () => void; all: () => void; step?: number }) {
  if (!rest) return null;
  return (
    <div className="show-more">
      <button className="btn btn--outline btn--sm" onClick={more}>
        Mostrar {Math.min(rest, step)} más
      </button>
      {rest > step && (
        <button className="linklike" onClick={all}>
          Mostrar todas ({rest} más)
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty card">{children}</div>;
}

export function PageHead({ eyebrow, title, children }: { eyebrow: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="page__head">
      <p className="eyebrow">{eyebrow}</p>
      <h1>{title}</h1>
      {children}
    </div>
  );
}

/** Contraseña recién generada: se ve una sola vez, con botón para copiar. */
export function SecretBox({ label, value, note }: { label: string; value: string; note?: ReactNode }) {
  const toast = useToast();
  return (
    <div className="secret card">
      <span className="field__label">{label}</span>
      <div className="secret__row">
        <code>{value}</code>
        <button
          className="btn btn--outline btn--sm"
          type="button"
          onClick={() => navigator.clipboard.writeText(value).then(() => toast('Copiado.'))}
        >
          Copiar
        </button>
      </div>
      {note && <p className="secret__note">{note}</p>}
    </div>
  );
}

// ───────── Markdown básico (títulos, listas, negritas, enlaces) ─────────

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(!\[[^\]]*\]\(\/api\/images\/\d+\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const key = out.length;
    if (t.startsWith('![')) {
      // Captura pegada en un comentario o nota: se abre en grande en otra pestaña.
      const [, alt, src] = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(t)!;
      out.push(
        <a key={key} className="md__img" href={src} target="_blank" rel="noopener noreferrer">
          <img src={src} alt={alt || 'Imagen'} loading="lazy" />
        </a>,
      );
    } else if (t.startsWith('**')) out.push(<strong key={key}>{t.slice(2, -2)}</strong>);
    else if (t.startsWith('`')) out.push(<code key={key}>{t.slice(1, -1)}</code>);
    else if (t.startsWith('[')) {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      // Los enlaces a otra parte del portal (una tarea, las reuniones) se abren aquí mismo; las páginas HTML, en otra pestaña.
      const local = href.startsWith(`${location.origin}/`) && !href.startsWith(`${location.origin}/paginas/`) ? href.slice(location.origin.length) : null;
      out.push(
        local ? (
          <Link key={key} to={local}>
            {label}
          </Link>
        ) : (
          <a key={key} href={href} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        ),
      );
    } else out.push(<em key={key}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let para: string[] = [];
  // Tabla en Markdown (| a | b |): filas seguidas que empiezan y terminan con «|».
  let table: string[][] | null = null;
  const cells = (line: string) =>
    line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'));
  const isRule = (row: string[]) => row.length > 0 && row.every((c) => /^:?-{2,}:?$/.test(c));
  const flushTable = () => {
    if (!table) return;
    const rows = table;
    table = null;
    const ruleAt = rows.findIndex(isRule);
    const head = ruleAt === 1 ? rows[0] : null;
    const align = ruleAt === 1 ? rows[1].map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : 'left') as 'left') : [];
    const body = rows.filter((r, i) => !isRule(r) && !(head && i === 0));
    const width = Math.max(head?.length ?? 0, ...body.map((r) => r.length));
    const fill = (r: string[]) => [...r, ...Array(Math.max(0, width - r.length)).fill('')];
    blocks.push(
      <div key={blocks.length} className="md__table">
        <table>
          {head && (
            <thead>
              <tr>
                {fill(head).map((c, i) => (
                  <th key={i} style={align[i] && align[i] !== 'left' ? { textAlign: align[i] } : undefined}>
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {body.map((r, j) => (
              <tr key={j}>
                {fill(r).map((c, i) => (
                  <td key={i} style={align[i] && align[i] !== 'left' ? { textAlign: align[i] } : undefined}>
                    {inline(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
  };
  const flush = () => {
    flushTable();
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join(' '))}</p>);
    para = [];
    if (list) {
      const items = list.items.map((it, i) => <li key={i}>{inline(it)}</li>);
      blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    }
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const ul = /^[-*•]\s+(.*)$/.exec(line);
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    const row = line.length > 1 && line.startsWith('|') && line.endsWith('|');
    if (row) {
      if (!table) flush();
      (table ??= []).push(cells(line));
      continue;
    }
    if (table) flushTable();
    if (!line) flush();
    else if (h) {
      flush();
      const level = Math.min(h[1].length + 2, 5);
      const Tag = `h${level}` as 'h3';
      blocks.push(<Tag key={blocks.length}>{inline(h[2])}</Tag>);
    } else if (ul || ol) {
      if (para.length) {
        blocks.push(<p key={blocks.length}>{inline(para.join(' '))}</p>);
        para = [];
      }
      const ordered = !!ol;
      if (list && list.ordered !== ordered) flush();
      list ??= { ordered, items: [] };
      list.items.push((ul ?? ol)![1]);
    } else {
      if (list) flush();
      para.push(line);
    }
  }
  flush();
  return <div className="md">{blocks}</div>;
}
