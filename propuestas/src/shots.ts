import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

/**
 * Capturas e imágenes livianas.
 * - Capturas de sitios con el Chromium del servidor (sin servicios externos con límite diario).
 * - Todo se guarda en WebP: las del portafolio a 960×600 (como las de deersystems.net, ~30–80 KB) y las pegadas en
 *   comentarios hasta 2000 px de ancho.
 */

const CANDIDATES = [process.env.CHROMIUM_PATH, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'];

export function chromiumPath(): string | null {
  return CANDIDATES.find((p): p is string => !!p && existsSync(p)) ?? null;
}

/** Captura 1280×800 del sitio con Chromium sin interfaz. null si el servidor no tiene Chromium. */
export async function captureSite(url: string): Promise<Buffer | null> {
  const bin = chromiumPath();
  if (!bin) return null;
  const dir = await mkdtemp(join(tmpdir(), 'shot-'));
  const file = join(dir, 'shot.png');
  try {
    await new Promise<void>((resolve, reject) =>
      execFile(
        bin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--hide-scrollbars',
          '--mute-audio',
          '--no-first-run',
          '--disable-extensions',
          `--user-data-dir=${join(dir, 'profile')}`,
          '--window-size=1280,800',
          // Deja que la página cargue y anime (sliders, fuentes) antes de tomar la foto.
          '--virtual-time-budget=8000',
          `--screenshot=${file}`,
          url,
        ],
        { timeout: 60_000 },
        (err) => (existsSync(file) ? resolve() : reject(err ?? new Error('Chromium no generó la captura.'))),
      ),
    );
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Captura del portafolio: recorta la parte de arriba en 16:10 y la deja en WebP 960×600. */
export const portfolioWebp = (b: Buffer) =>
  sharp(b).rotate().resize(960, 600, { fit: 'cover', position: 'top' }).webp({ quality: 78, effort: 5 }).toBuffer();

/** Imagen pegada en un comentario: WebP hasta 2000 px de ancho (el texto de una captura sigue legible). */
export const pastedWebp = (b: Buffer) =>
  sharp(b).rotate().resize({ width: 2000, withoutEnlargement: true }).webp({ quality: 82, effort: 4 }).toBuffer();
