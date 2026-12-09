import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DATA_DIR, PUBLIC_URL } from '../config.ts';
import { HttpError, sendFile } from '../http.ts';

/**
 * Evidencia de pauta de Nexo Bot: al aprobar una propuesta de Nexo Bot, la agencia puede marcar que el cliente final
 * consiguió al cliente con su propia pauta (anuncios que promocionan el agente
 * con su marca) y adjuntar la captura del anuncio y del mensaje o formulario con el que llegó. Los archivos se guardan aquí y se
 * abren en {PUBLIC_URL}/evidencia-pauta/{token}.{ext}: el token largo y aleatorio es lo único que da acceso.
 * Nexo Bot recibe esos enlaces y DeerSystems los revisa allá antes de aplicar el beneficio.
 */

const DIR = join(DATA_DIR, 'ad-evidence');
const ROUTE = '/evidencia-pauta/';
const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const MIME_OF: Record<string, string> = Object.fromEntries(Object.entries(TYPES).map(([m, e]) => [e, m]));

/** Lo que el cliente marcó al aprobar. Se guarda en la aprobación y en el proyecto (JSON). */
export interface NexoAds {
  evidence: string[];
  note: string | null;
  implementedByDeer: boolean;
  /** Estado en Nexo Bot: pending (en revisión), approved o rejected. */
  status?: 'pending' | 'approved' | 'rejected' | null;
  reviewNote?: string | null;
  /** Cuándo Partners quitó la implementación de las cuotas del proyecto (pauta aprobada). */
  waivedAt?: string | null;
  /** Había cuotas de implementación ya pagadas o facturadas que quedaron para resolver a mano. */
  waiveBlocked?: boolean;
}

/** Tamaño máximo del cuerpo de la aprobación cuando puede traer evidencia (en base64 pesa ~4/3). */
export const APPROVAL_BODY_WITH_ADS = Math.ceil(MAX_FILES * MAX_BYTES * 1.4) + 64 * 1024;

/** Archivos que se reconocen por su contenido, no por lo que dice el navegador. */
function sniff(b: Buffer): string | null {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length > 4 && b.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Lee `ads` del envío de la aprobación: { files: [{ name, data (base64) }], link, note, byDeer }.
 * Guarda los archivos y devuelve los enlaces. Sin `ads` devuelve null; con `ads` pero sin evidencia, error.
 */
export async function readAds(raw: unknown): Promise<NexoAds | null> {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { files?: unknown; link?: unknown; note?: unknown; byDeer?: unknown };
  const files = Array.isArray(r.files) ? r.files.slice(0, MAX_FILES + 1) : [];
  if (files.length > MAX_FILES) throw new HttpError(400, `Adjunta máximo ${MAX_FILES} archivos de evidencia.`);
  const evidence: string[] = [];
  for (const f of files) {
    const data = text((f as { data?: unknown })?.data, MAX_BYTES * 2).replace(/^data:[^,]*,/, '');
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length) continue;
    if (bytes.length > MAX_BYTES) throw new HttpError(413, 'Cada archivo de evidencia debe pesar menos de 5 MB.');
    const mime = sniff(bytes);
    if (!mime) throw new HttpError(400, 'La evidencia debe ser una imagen (PNG, JPG, WEBP) o un PDF.');
    await mkdir(DIR, { recursive: true });
    const name = `${randomBytes(24).toString('base64url')}.${TYPES[mime]}`;
    await writeFile(join(DIR, name), bytes);
    evidence.push(`${PUBLIC_URL}${ROUTE}${name}`);
  }
  const link = text(r.link, 1000);
  if (link) {
    if (!/^https?:\/\/[^\s]+$/i.test(link)) throw new HttpError(400, 'El enlace de la evidencia debe empezar por http:// o https://');
    evidence.push(link);
  }
  if (!evidence.length) throw new HttpError(400, 'Adjunta la captura del anuncio y de cómo llegó el cliente, o pega un enlace.');
  return { evidence, note: text(r.note, 500) || null, implementedByDeer: r.byDeer === true, status: null };
}

export function parseAds(raw: unknown): NexoAds | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const a = JSON.parse(raw) as NexoAds;
    return Array.isArray(a?.evidence) && a.evidence.length ? a : null;
  } catch {
    return null;
  }
}

/** Sirve un archivo de evidencia. Devuelve false si la ruta no es de evidencia. */
export async function handleAdEvidence(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith(ROUTE)) return false;
  const name = url.pathname.slice(ROUTE.length);
  const m = /^[A-Za-z0-9_-]{32}\.(png|jpg|webp|pdf)$/.exec(name);
  const ok =
    !!m &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    (await sendFile(req, res, join(DIR, name), {
      'Content-Type': MIME_OF[m[1]],
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
    }));
  if (!ok) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('No encontrado');
  }
  return true;
}
