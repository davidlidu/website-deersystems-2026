import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../config.ts';
import * as pdb from '../db.ts';
import * as proposals from '../proposals.ts';
import { checkSlug, slugify } from '../storage.ts';
import { setProposalClient } from './approvals.ts';
import { trayectoriaGroups } from './portfolio.ts';
import { plantillaActiva } from './templates.ts';

/**
 * Cotizador 2026 en línea: corre generar_propuesta.py (el mismo del cotizador) en el servidor con el diseño activo de
 * Partners y publica el HTML en propuestas.deersystems.net. Lo usan las herramientas del conector MCP, así que una
 * propuesta se genera y publica desde cualquier chat, sin el computador de David ni Drive.
 *
 * El contenido.json de cada versión se guarda en /data/cotizador/contenidos/{id}/v{n}.json, fuera de la carpeta
 * pública: lleva la tarifa interna y las horas, que nunca se publican.
 */

const DIR = fileURLToPath(new URL('../../cotizador/', import.meta.url));
const GENERADOR = join(DIR, 'generar_propuesta.py');
const CONTENIDOS = join(DATA_DIR, 'cotizador', 'contenidos');
const PYTHON = process.env.PYTHON_BIN || 'python3';

export class CotizadorError extends Error {}

export const guia = () => readFileSync(join(DIR, 'GUIA.md'), 'utf8');

export function ejemplos(): Record<string, unknown> {
  const dir = join(DIR, 'ejemplos');
  const out: Record<string, unknown> = {};
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) out[f] = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  return out;
}

/** NRO de 5 dígitos que ya aparecen en propuestas publicadas, en la guía (los anteriores a Partners) y en los contenidos guardados. */
export function nrosUsados(): Set<string> {
  const usados = new Set<string>();
  const add = (s: string) => { for (const m of s.matchAll(/(?<!\d)(\d{5})(?!\d)/g)) usados.add(m[1]); };
  for (const p of pdb.listProposals()) add(`${p.slug} ${p.filename} ${p.title}`);
  const tabla = guia().split('## NROs usados antes de Partners')[1]?.split('\n---')[0] ?? '';
  for (const m of tabla.matchAll(/^\|\s*(\d{5})\s*\|/gm)) usados.add(m[1]);
  return usados;
}

export function nroLibre(): string {
  const usados = nrosUsados();
  for (;;) {
    const n = String(10000 + Math.floor(Math.random() * 90000));
    if (!usados.has(n)) return n;
  }
}

interface Resultado {
  ok: boolean;
  errores: string;
  salida: string;
  archivo?: string;
  html?: Buffer;
}

/** Corre el generador sobre el contenido. No publica nada. */
export async function generar(contenido: unknown): Promise<Resultado> {
  if (!contenido || typeof contenido !== 'object') throw new CotizadorError('contenido debe ser el objeto de contenido.json.');
  const tmp = await mkdtemp(join(tmpdir(), 'cotizador-'));
  try {
    await writeFile(join(tmp, 'contenido.json'), JSON.stringify(contenido, null, 2));
    await writeFile(join(tmp, 'plantilla-propuesta.html'), plantillaActiva());
    // Los sitios de la trayectoria: los del portafolio de Partners (el generador los lee de COTIZADOR_PORTAFOLIO).
    await writeFile(join(tmp, 'portafolio.json'), JSON.stringify(trayectoriaGroups()));
    const out = join(tmp, 'out');
    await mkdir(out);
    const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(PYTHON, ['-I', GENERADOR, join(tmp, 'contenido.json'), join(tmp, 'plantilla-propuesta.html'), out], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, COTIZADOR_PORTAFOLIO: join(tmp, 'portafolio.json') } }, (err, so, se) =>
        resolve({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout: String(so), stderr: String(se) }),
      );
    });
    const archivos = (await readdir(out)).filter((f) => f.endsWith('.html'));
    if (code !== 0 || archivos.length !== 1) return { ok: false, errores: (stderr || stdout).trim() || 'El generador no produjo la propuesta.', salida: stdout.trim() };
    return { ok: true, errores: '', salida: stdout.trim().replace(/^✓ .*\/([^/\n]+)$/m, '✓ $1'), archivo: archivos[0], html: await readFile(join(out, archivos[0])) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function guardarContenido(proposalId: number, version: number, contenido: unknown) {
  const dir = join(CONTENIDOS, String(proposalId));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `v${version}.json`), JSON.stringify(contenido, null, 2));
}

/** El contenido.json de la versión publicada (o de una versión dada), si la propuesta salió del cotizador en línea. */
export function contenidoDe(proposalId: number, version?: number): { version: number; contenido: unknown } | null {
  const dir = join(CONTENIDOS, String(proposalId));
  if (!existsSync(dir)) return null;
  const versiones = readdirSync(dir).map((f) => Number(/^v(\d+)\.json$/.exec(f)?.[1])).filter((n) => n > 0).sort((a, b) => b - a);
  const v = version ?? versiones[0];
  if (!v || !versiones.includes(v)) return null;
  return { version: v, contenido: JSON.parse(readFileSync(join(dir, `v${v}.json`), 'utf8')) };
}

/**
 * Genera y publica. Con un slug que ya existe, publica una versión nueva en el mismo enlace solo si `replace` es true.
 * El NRO no se puede repetir con otra propuesta.
 */
export async function publicar(contenido: any, opts: { slug?: string; replace?: boolean; note?: string; clientId?: number; by: string }) {
  const nro = String(contenido?.meta?.nro ?? '');
  const slug = slugify(opts.slug || '');
  const actual = slug ? pdb.getProposalBySlug(slug) : undefined;
  if (actual && !opts.replace) throw new CotizadorError(`Ya hay una propuesta en /${slug}. Pasa replace: true para publicarla como versión nueva en el mismo enlace.`);
  if (/^\d{5}$/.test(nro) && !actual) {
    const otra = pdb.listProposals().find((p) => new RegExp(`(?<!\\d)${nro}(?!\\d)`).test(`${p.slug} ${p.filename}`));
    if (otra) throw new CotizadorError(`El NRO ${nro} ya lo usa /${otra.slug}. Pide uno libre con proposal_guide o publica sobre ese slug con replace: true.`);
  }

  const r = await generar(contenido);
  if (!r.ok) return { published: false, errors: r.errores };

  const upload = { filename: r.archivo!, files: new Map<string, Uint8Array>([['index.html', r.html!]]), size: r.html!.length, hasAssets: false };
  const titulo = String(contenido?.meta?.titulo ?? '').slice(0, 200);
  let p: pdb.Proposal;
  if (actual) {
    p = await proposals.replace(actual, upload, { by: opts.by, note: opts.note || 'Generada con el cotizador en línea' });
  } else {
    const destino = slug || slugify(r.archivo!);
    checkSlug(destino);
    p = await proposals.publish(upload, { slug: destino, title: titulo, by: opts.by });
  }
  await guardarContenido(p.id, p.version, contenido);
  if (opts.clientId) setProposalClient(p.id, opts.clientId);
  return { published: true, id: p.id, slug: p.slug, version: p.version, url: proposals.publicUrl(p.slug), file: r.archivo, generator: r.salida };
}
