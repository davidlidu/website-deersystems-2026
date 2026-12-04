// Guarda una captura de cada sitio del portafolio en public/img/proyectos/<dominio>.webp.
// El sitio muestra esa imagen fija (no carga el sitio en vivo cada vez); sin captura guardada, usa la de Microlink.
//
//   npm run capturas            → solo los sitios que aún no tienen captura
//   npm run capturas -- --todas → vuelve a capturar todos (p. ej. si un cliente rediseñó su sitio)
//
// Necesita Playwright con Chromium (npx playwright install chromium) y acceso a los sitios.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import sharp from 'sharp';
import { chromium } from 'playwright';

const OUT = 'public/img/proyectos';
const todas = process.argv.includes('--todas');

// Lee los proyectos de src/data/content.ts (dominio y URL de cada uno).
const src = readFileSync('src/data/content.ts', 'utf8');
const proyectos = [...src.matchAll(/domain:\s*'([^']+)',\s*url:\s*'([^']+)'/g)].map(([, domain, url]) => ({ domain, url }));

mkdirSync(OUT, { recursive: true });
const pendientes = proyectos.filter((p) => todas || !existsSync(`${OUT}/${p.domain}.webp`));
if (!pendientes.length) {
  console.log('Todas las capturas están guardadas. Usa --todas para repetirlas.');
  process.exit(0);
}

const browser = await chromium.launch();
let fallos = 0;
for (const p of pendientes) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(p.url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(4000); // animaciones de entrada, sliders, fuentes
    await page.keyboard.press('Escape'); // cierra popups de newsletter o cookies que lo permitan
    await page.waitForTimeout(800);
    const png = await page.screenshot();
    await sharp(png).resize({ width: 960 }).webp({ quality: 80 }).toFile(`${OUT}/${p.domain}.webp`);
    console.log(`✓ ${p.domain}`);
  } catch (e) {
    fallos++;
    console.log(`✗ ${p.domain}: ${String(e.message).split('\n')[0]}`);
  }
  await page.close();
}
await browser.close();
process.exit(fallos ? 1 : 0);
