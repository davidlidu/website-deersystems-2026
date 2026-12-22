import { randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DATA_DIR, PARTNERS_URL } from '../config.ts';
import { HttpError, json, readJson, sendFile } from '../http.ts';
import type { Viewer } from './auth.ts';
import { requireOwner } from './common.ts';
import { captureSite, portfolioWebp } from '../shots.ts';
import { getSetting, setSetting } from './db.ts';

/**
 * Portafolio: los sitios hechos por DeerSystems. Se editan aquí y de aquí los toman:
 * - el sitio web (deersystems.net) y la página de agencias, con GET /api/public/portafolio;
 * - la diapositiva «Trayectoria» de las propuestas (plantillas de Partners y Cotizador).
 *
 * Cada sitio puede tener una captura: la de deersystems.net/img/proyectos (las que ya existían), una tomada desde
 * aquí con el Chromium del servidor (Microlink solo si no hay Chromium) o una subida a mano. Todas quedan en WebP
 * 960×600 en /data/portafolio y se sirven públicas en /portafolio-img/.
 * Con «capture» apagado no se muestra ninguna (ni en vivo): el sitio todavía no está listo para mostrarse.
 */

export type Platform = 'WordPress' | 'Shopify' | 'React';
export const PLATFORMS: Platform[] = ['WordPress', 'Shopify', 'React'];
/** Cómo se llama cada plataforma donde la lee un cliente (la clave «React» se conserva por compatibilidad). */
export const PLATFORM_LABEL: Record<Platform, string> = { WordPress: 'WordPress', Shopify: 'Shopify · E-Commerce', React: 'Sitios web a medida' };

export interface PortfolioItem {
  id: string;
  name: string;
  url: string;
  domain: string;
  platform: Platform;
  emoji: string;
  /** false: sin captura por ahora. */
  capture: boolean;
  /** URL de la captura (null: aún no tiene). */
  image: string | null;
}

const DIR = join(DATA_DIR, 'portafolio');
const KEY = 'portfolio';
const MAX_IMAGE = 8 * 1024 * 1024;

const saved = (d: string) => `https://deersystems.net/img/proyectos/${d}.webp`;
const seed = (name: string, url: string, platform: Platform, emoji: string, capture = true): PortfolioItem => {
  const domain = domainOf(url);
  return { id: domain, name, url, domain, platform, emoji, capture, image: capture ? saved(domain) : null };
};

/** El portafolio con el que arrancó (el mismo de src/data/content.ts del sitio). */
const DEFAULTS: PortfolioItem[] = [
  seed('Latam Motos', 'https://latammotos.com/', 'WordPress', '🏍️'),
  seed('Propiedades Nakama', 'https://propiedadesnakama.com/', 'WordPress', '🏠'),
  seed('Frotex', 'https://frotex.com/', 'WordPress', '🏭'),
  seed('Made Mármol', 'https://mademarmol.co/', 'WordPress', '🪨'),
  seed('LendingSpot', 'https://lendingspot.net/', 'WordPress', '💰'),
  seed('Licores Medellín', 'https://licoresmedellin.com/', 'Shopify', '🍷'),
  seed('Santiago Corazón', 'https://santiagocorazon.org/', 'Shopify', '❤️'),
  seed('Tom Lampert', 'https://tomlampert.com/', 'Shopify', '🎨'),
  seed('PL Sportswear', 'https://plsportswear.com/', 'Shopify', '👕'),
  seed('Call to Action Plus', 'https://calltoactionplus.com/', 'React', '📣'),
  seed('Hesvor', 'https://www.hesvor.com/', 'React', '⚡'),
  seed('Primo Team', 'https://primoteam.com/', 'React', '🚀'),
  seed('Plan Libre', 'https://www.planlibre.co/', 'React', '🗺️', false),
];

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

export function listPortfolio(): PortfolioItem[] {
  return getSetting<PortfolioItem[]>(KEY) ?? DEFAULTS.map((x) => ({ ...x }));
}

/** Los grupos de la diapositiva «Trayectoria»: [nombre, url, captura|null] por plataforma, en el orden del portafolio. */
export function trayectoriaGroups() {
  const items = listPortfolio();
  return PLATFORMS.map((p) => ({
    label: PLATFORM_LABEL[p],
    ...(p === 'Shopify' ? { variant: 'ai' } : {}),
    items: items.filter((x) => x.platform === p).map((x) => [x.name, x.url.replace(/\/$/, ''), x.capture ? x.image : null]),
  })).filter((g) => g.items.length);
}

/** Lo que leen el sitio web y la página de agencias. */
export function publicPortfolio() {
  return listPortfolio().map(({ name, url, domain, platform, emoji, capture, image }) => ({ name, url, domain, platform, emoji, image: capture ? image : null }));
}

function clean(raw: unknown): PortfolioItem[] {
  if (!Array.isArray(raw)) throw new HttpError(400, 'El portafolio debe ser una lista.');
  if (raw.length > 60) throw new HttpError(400, 'Máximo 60 sitios.');
  const seen = new Set<string>();
  return raw.map((r: Record<string, unknown>, i) => {
    const name = String(r.name ?? '').trim().slice(0, 80);
    let url = String(r.url ?? '').trim().slice(0, 300);
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    const domain = domainOf(url);
    if (!name || !domain) throw new HttpError(400, `Sitio ${i + 1}: falta el nombre o una URL válida.`);
    if (seen.has(domain)) throw new HttpError(400, `${domain} está dos veces.`);
    seen.add(domain);
    const platform = PLATFORMS.includes(r.platform as Platform) ? (r.platform as Platform) : 'WordPress';
    const image = typeof r.image === 'string' && /^https:\/\/[^\s"'<>]+$/.test(r.image) ? r.image : null;
    return {
      id: String(r.id || domain).slice(0, 80),
      name,
      url,
      domain,
      platform,
      emoji: String(r.emoji ?? '').trim().slice(0, 8) || '🌐',
      capture: r.capture !== false,
      image,
    };
  });
}

/** Guarda la imagen (PNG, JPG o WebP, leída de sus primeros bytes) y devuelve su URL pública. */
async function storeImage(domain: string, b: Buffer): Promise<string> {
  const type =
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      ? 'png'
      : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
        ? 'jpg'
        : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
          ? 'webp'
          : null;
  if (!type) throw new HttpError(400, 'La captura debe ser una imagen PNG, JPG o WebP.');
  if (b.length > MAX_IMAGE) throw new HttpError(413, 'La captura pesa más de 8 MB.');
  const webp = await portfolioWebp(b).catch(() => {
    throw new HttpError(400, 'No se pudo leer la imagen.');
  });
  await mkdir(DIR, { recursive: true });
  // Nombre nuevo en cada captura: así el navegador y los visitantes no se quedan con la anterior en caché.
  const file = `${domain}-${randomBytes(4).toString('hex')}.webp`;
  await writeFile(join(DIR, file), webp);
  return `${PARTNERS_URL}/portafolio-img/${file}`;
}

/**
 * Borra la captura anterior si era de aquí (las de deersystems.net no se tocan). Las PNG/JPG de antes no se borran:
 * las propuestas ya publicadas las enlazan.
 */
async function dropOld(image: string | null) {
  const prefix = `${PARTNERS_URL}/portafolio-img/`;
  if (image?.startsWith(prefix) && image.endsWith('.webp')) await unlink(join(DIR, image.slice(prefix.length))).catch(() => {});
}

/**
 * Una vez al arrancar: las capturas que quedaron en PNG o JPG (las de Microlink pesaban 1–2 MB) pasan a WebP 960×600.
 * El archivo viejo se conserva para las propuestas ya publicadas que lo enlazan.
 */
export async function optimizePortfolioImages(): Promise<number> {
  const list = getSetting<PortfolioItem[]>(KEY);
  if (!list) return 0;
  const prefix = `${PARTNERS_URL}/portafolio-img/`;
  let n = 0;
  for (const item of list) {
    if (!item.image?.startsWith(prefix) || item.image.endsWith('.webp')) continue;
    try {
      const data = await readFile(join(DIR, item.image.slice(prefix.length)));
      item.image = await storeImage(item.domain, data);
      n++;
    } catch (err) {
      console.error(`Portafolio: no se pudo optimizar la captura de ${item.domain}:`, (err as Error).message);
    }
  }
  if (n) setSetting(KEY, list);
  return n;
}

/** Captura del sitio: el Chromium del servidor; Microlink solo si el servidor no tiene Chromium. */
async function capture(url: string): Promise<Buffer> {
  let shot: Buffer | null;
  try {
    shot = await captureSite(url);
  } catch (err) {
    throw new HttpError(502, `No se pudo tomar la captura (${(err as Error).message.slice(0, 160)}). Puedes subirla a mano.`);
  }
  return shot ?? captureWithMicrolink(url);
}

/** Toma la captura con Microlink (1280×800, sin anuncios ni banners de cookies). */
async function captureWithMicrolink(url: string): Promise<Buffer> {
  const api = `https://api.microlink.io/?url=${encodeURIComponent(url)}&screenshot=true&meta=false&viewport.width=1280&viewport.height=800&waitForTimeout=4000`;
  const r = await fetch(api, { signal: AbortSignal.timeout(60_000) });
  const body = (await r.json().catch(() => null)) as { status?: string; message?: string; data?: { screenshot?: { url?: string } } } | null;
  const shot = body?.data?.screenshot?.url;
  if (!r.ok || !shot) throw new HttpError(502, `Microlink no pudo tomar la captura${body?.message ? `: ${body.message}` : ''}. Puedes subirla a mano.`);
  const img = await fetch(shot, { signal: AbortSignal.timeout(60_000) });
  if (!img.ok) throw new HttpError(502, 'No se pudo descargar la captura de Microlink. Puedes subirla a mano.');
  return Buffer.from(await img.arrayBuffer());
}

function setImage(id: string, image: string | null): PortfolioItem[] {
  const list = listPortfolio();
  const item = list.find((x) => x.id === id);
  if (!item) throw new HttpError(404, 'Ese sitio ya no está en el portafolio.');
  item.image = image;
  setSetting(KEY, list);
  return list;
}

const itemOf = (id: string) => {
  const item = listPortfolio().find((x) => x.id === id);
  if (!item) throw new HttpError(404, 'Ese sitio ya no está en el portafolio.');
  return item;
};

/** Rutas del administrador: /api/portfolio… */
export async function handlePortfolio(route: string, req: IncomingMessage, res: ServerResponse, v: Viewer, url: URL): Promise<boolean> {
  switch (route) {
    case 'GET portfolio':
      requireOwner(v);
      json(res, 200, { items: listPortfolio() });
      return true;

    case 'PUT portfolio': {
      requireOwner(v);
      const body = await readJson(req, 256 * 1024);
      const before = listPortfolio();
      const next = clean(body.items);
      // Las capturas guardadas aquí de los sitios que se quitaron se borran.
      for (const old of before) if (!next.some((x) => x.image === old.image)) await dropOld(old.image);
      setSetting(KEY, next);
      json(res, 200, { items: next });
      return true;
    }

    case 'POST portfolio/capture': {
      requireOwner(v);
      const item = itemOf(String(url.searchParams.get('id') ?? ''));
      const image = await storeImage(item.domain, await capture(item.url));
      await dropOld(item.image);
      json(res, 200, { items: setImage(item.id, image) });
      return true;
    }

    case 'POST portfolio/upload': {
      requireOwner(v);
      const item = itemOf(String(url.searchParams.get('id') ?? ''));
      const body = await readJson(req, 12 * 1024 * 1024);
      const data = String(body.data ?? '').replace(/^data:[^,]*,/, '');
      const image = await storeImage(item.domain, Buffer.from(data, 'base64'));
      await dropOld(item.image);
      json(res, 200, { items: setImage(item.id, image) });
      return true;
    }
  }
  return false;
}

/** Sin sesión: GET /api/public/portafolio (sitio web y agencias) y GET /portafolio-img/{archivo}. */
export async function handlePublicPortfolio(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' });
    return void res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido.');
  if (path === '/api/public/portafolio') {
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    return void res.end(JSON.stringify({ projects: publicPortfolio() }));
  }
  const file = path.slice('/portafolio-img/'.length);
  if (!/^[a-z0-9.-]+-[0-9a-f]{8}\.(png|jpg|webp)$/.test(file)) throw new HttpError(404, 'No encontrado.');
  // Lo que pidan las propuestas viejas en PNG/JPG se sirve igual (el archivo se conserva).
  const ok = await sendFile(req, res, join(DIR, file), { ...cors, 'Cache-Control': 'public, max-age=31536000, immutable' });
  if (!ok) throw new HttpError(404, 'No encontrado.');
}
