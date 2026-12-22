import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, useApi } from '../lib';
import { ErrorBox, Loading, PageHead, useAction, useToast } from '../ui';

/**
 * Portafolio: los sitios que muestra deersystems.net, la página de agencias y la diapositiva «Trayectoria» de las
 * propuestas. Lo que se guarda aquí se ve allá (el sitio lo lee en cada visita, con unos minutos de caché).
 */

type Platform = 'WordPress' | 'Shopify' | 'React';
const PLATFORMS: Platform[] = ['WordPress', 'Shopify', 'React'];
/** La clave «React» se conserva (la leen el sitio y la página de agencias); se muestra como la entiende un cliente. */
const LABEL: Record<Platform, string> = { WordPress: 'WordPress', Shopify: 'Shopify', React: 'Sitios web a medida' };

interface Item {
  id: string;
  name: string;
  url: string;
  domain: string;
  platform: Platform;
  emoji: string;
  capture: boolean;
  image: string | null;
}

const readAsDataUrl = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`No se pudo leer «${f.name}».`));
    r.readAsDataURL(f);
  });

export function PortfolioPage() {
  const { data, error, loading, reload } = useApi<{ items: Item[] }>('portfolio');
  const [items, setItems] = useState<Item[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [working, setWorking] = useState<string | null>(null); // sitio con una captura en curso
  const { busy, run } = useAction();
  const toast = useToast();
  const upload = useRef<HTMLInputElement>(null);
  const uploadFor = useRef<string | null>(null);

  useEffect(() => {
    if (data) {
      setItems(data.items);
      setDirty(false);
    }
  }, [data]);

  if (loading && !items) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  const list = items ?? [];

  const edit = (id: string, patch: Partial<Item>) => {
    setItems(list.map((x) => (x.id === id ? { ...x, ...patch } : x)));
    setDirty(true);
  };
  const move = (id: string, dir: -1 | 1) => {
    const it = list.find((x) => x.id === id)!;
    const same = list.filter((x) => x.platform === it.platform);
    const k = same.indexOf(it);
    const other = same[k + dir];
    if (!other) return;
    const next = [...list];
    const a = next.indexOf(it), b = next.indexOf(other);
    [next[a], next[b]] = [next[b], next[a]];
    setItems(next);
    setDirty(true);
  };
  const remove = (id: string) => {
    const it = list.find((x) => x.id === id)!;
    if (!confirm(`¿Quitar ${it.name} del portafolio? Deja de verse en el sitio web y en las propuestas nuevas.`)) return;
    setItems(list.filter((x) => x.id !== id));
    setDirty(true);
  };
  const save = (next = list) =>
    run(async () => {
      const r = await api<{ items: Item[] }>('PUT', 'portfolio', { items: next });
      setItems(r.items);
      setDirty(false);
      toast('Portafolio guardado. El sitio web lo muestra en unos minutos.');
      return r.items;
    });

  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const form = e.currentTarget;
    const item = {
      id: '',
      name: String(fd.get('name') ?? '').trim(),
      url: String(fd.get('url') ?? '').trim(),
      platform: String(fd.get('platform')) as Platform,
      emoji: String(fd.get('emoji') ?? '').trim() || '🌐',
      capture: fd.get('capture') === 'on',
      image: null,
      domain: '',
    };
    void (async () => {
      const saved = await save([...list, item]);
      if (!saved) return;
      form.reset();
      // Recién agregado y con captura: se toma de una vez.
      const added = saved[saved.length - 1];
      if (added?.capture) capture(added);
    })();
  };

  const capture = (it: Item) => {
    if (dirty) return toast('Primero guarda los cambios del portafolio.', true);
    setWorking(it.id);
    void run(async () => {
      const r = await api<{ items: Item[] }>('POST', `portfolio/capture?id=${encodeURIComponent(it.id)}`);
      setItems(r.items);
      toast(`Captura de ${it.name} lista.`);
    }).finally(() => setWorking(null));
  };
  const pickUpload = (it: Item) => {
    if (dirty) return toast('Primero guarda los cambios del portafolio.', true);
    uploadFor.current = it.id;
    upload.current?.click();
  };
  const onUpload = (f: File | undefined) => {
    const id = uploadFor.current;
    if (!f || !id) return;
    setWorking(id);
    void run(async () => {
      const r = await api<{ items: Item[] }>('POST', `portfolio/upload?id=${encodeURIComponent(id)}`, { data: await readAsDataUrl(f) });
      setItems(r.items);
      toast('Captura subida.');
    }).finally(() => setWorking(null));
  };

  return (
    <>
      <PageHead eyebrow="Portafolio" title={<>Sitios <span className="grad">publicados</span></>}>
        <p>
          Lo que guardes aquí se ve en <a href="https://deersystems.net/#proyectos" target="_blank" rel="noreferrer">deersystems.net</a>, en la página de
          agencias y en la diapositiva «Trayectoria» de las propuestas nuevas (o las que vuelvas a publicar).
        </p>
      </PageHead>

      <input ref={upload} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { onUpload(e.target.files?.[0]); e.target.value = ''; }} />

      {dirty && (
        <div className="pf-save">
          <span>Tienes cambios sin guardar.</span>
          <span className="actions actions--tight">
            <button className="btn btn--outline btn--sm" disabled={busy} onClick={() => { setItems(data?.items ?? []); setDirty(false); }}>
              Descartar
            </button>
            <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void save()}>
              Guardar cambios
            </button>
          </span>
        </div>
      )}

      {PLATFORMS.map((p) => {
        const group = list.filter((x) => x.platform === p);
        return (
          <section key={p} className="section">
            <div className="section__head">
              <h2>{LABEL[p]}</h2>
              <span className="mono">{group.length} {group.length === 1 ? 'sitio' : 'sitios'}</span>
            </div>
            {group.length === 0 && <p className="hint">Aún no hay sitios en {LABEL[p]}.</p>}
            <div className="pf-grid">
              {group.map((it, k) => (
                <article key={it.id} className="card pf-card">
                  <div className="pf-shot">
                    <span aria-hidden="true">{it.emoji}</span>
                    {it.capture && it.image && <img key={it.image} src={it.image} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.display = 'none')} />}
                    {working === it.id && <span className="pf-shot__busy">Tomando captura…</span>}
                    {!it.capture && <span className="pf-shot__tag">Sin captura por ahora</span>}
                  </div>
                  <div className="pf-fields">
                    <label className="field">
                      <span className="field__label">Nombre</span>
                      <span className="input"><input value={it.name} onChange={(e) => edit(it.id, { name: e.target.value })} /></span>
                    </label>
                    <label className="field">
                      <span className="field__label">Sitio</span>
                      <span className="input"><input value={it.url} onChange={(e) => edit(it.id, { url: e.target.value })} /></span>
                    </label>
                    <div className="pf-row">
                      <label className="field">
                        <span className="field__label">Plataforma</span>
                        <span className="input">
                          <select value={it.platform} onChange={(e) => edit(it.id, { platform: e.target.value as Platform })}>
                            {PLATFORMS.map((x) => (
                              <option key={x} value={x}>
                                {LABEL[x]}
                              </option>
                            ))}
                          </select>
                        </span>
                      </label>
                      <label className="field pf-emoji">
                        <span className="field__label">Ícono</span>
                        <span className="input"><input value={it.emoji} maxLength={8} onChange={(e) => edit(it.id, { emoji: e.target.value })} /></span>
                      </label>
                    </div>
                    <label className="check">
                      <input type="checkbox" checked={it.capture} onChange={(e) => edit(it.id, { capture: e.target.checked })} />
                      Mostrar captura (apágalo si el sitio aún no está listo)
                    </label>
                  </div>
                  <div className="actions actions--tight pf-actions">
                    <button className="btn btn--outline btn--xs" disabled={busy || !it.capture} onClick={() => capture(it)} title="Toma la captura del sitio en vivo">
                      {it.image ? 'Nueva captura' : 'Tomar captura'}
                    </button>
                    <button className="btn btn--outline btn--xs" disabled={busy || !it.capture} onClick={() => pickUpload(it)}>
                      Subir captura
                    </button>
                    <a className="btn btn--outline btn--xs" href={it.url} target="_blank" rel="noreferrer">
                      Abrir
                    </a>
                    <span className="pf-order">
                      <button className="icon-btn" disabled={k === 0} onClick={() => move(it.id, -1)} aria-label={`Subir ${it.name}`} title="Antes">
                        ↑
                      </button>
                      <button className="icon-btn" disabled={k === group.length - 1} onClick={() => move(it.id, 1)} aria-label={`Bajar ${it.name}`} title="Después">
                        ↓
                      </button>
                      <button className="icon-btn" onClick={() => remove(it.id)} aria-label={`Quitar ${it.name}`} title="Quitar del portafolio">
                        ✕
                      </button>
                    </span>
                  </div>
                </article>
              ))}
            </div>
          </section>
        );
      })}

      <section className="section">
        <div className="section__head">
          <h2>Agregar un sitio</h2>
        </div>
        <form className="card pf-add" onSubmit={add}>
          <label className="field">
            <span className="field__label">Nombre</span>
            <span className="input"><input name="name" required placeholder="Plan Libre" /></span>
          </label>
          <label className="field">
            <span className="field__label">Sitio</span>
            <span className="input"><input name="url" required placeholder="https://www.planlibre.co" /></span>
          </label>
          <label className="field">
            <span className="field__label">Plataforma</span>
            <span className="input">
              <select name="platform" defaultValue="WordPress">
                {PLATFORMS.map((x) => (
                  <option key={x} value={x}>
                                {LABEL[x]}
                              </option>
                ))}
              </select>
            </span>
          </label>
          <label className="field pf-emoji">
            <span className="field__label">Ícono</span>
            <span className="input"><input name="emoji" maxLength={8} placeholder="🌐" /></span>
          </label>
          <label className="check">
            <input type="checkbox" name="capture" defaultChecked />
            Tomar la captura al agregarlo
          </label>
          <button className="btn btn--primary btn--sm" disabled={busy || dirty} title={dirty ? 'Primero guarda los cambios' : undefined}>
            Agregar al portafolio
          </button>
        </form>
      </section>
    </>
  );
}
