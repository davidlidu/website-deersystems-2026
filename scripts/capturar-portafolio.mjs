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

// Lee los proyectos de src/data/content.ts (dominio y URL de cada uno). Los marcados `capture: false` se saltan
// hasta que se confirme que ya se les puede tomar captura.
const src = readFileSync('src/data/content.ts', 'utf8');
const proyectos = src
  .split('\n')
  .filter((l) => !/capture:\s*false/.test(l))
  .flatMap((l) => [...l.matchAll(/domain:\s*'([^']+)',\s*url:\s*'([^']+)'/g)].map(([, domain, url]) => ({ domain, url })));

mkdirSync(OUT, { recursive: true });
// Dominios sueltos (p. ej. `npm run capturas -- plsportswear.com`): se vuelven a capturar solo esos.
const solo = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const pendientes = proyectos.filter((p) => (solo.length ? solo.includes(p.domain) : todas || !existsSync(`${OUT}/${p.domain}.webp`)));
if (!pendientes.length) {
  console.log('Todas las capturas están guardadas. Usa --todas para repetirlas.');
  process.exit(0);
}

// Popups que tapan el sitio: newsletters, cookies y avisos de mayoría de edad.
const CERRAR = [
  '[aria-label*="close" i]', '[aria-label*="cerrar" i]', 'button.klaviyo-close-form',
  'button:has-text("Aceptar")', 'button:has-text("Accept")', 'button:has-text("Entendido")',
  'button:has-text("Soy mayor")', 'a:has-text("Soy mayor")', 'button:has-text("Tengo 18")',
];

async function quitarPopups(page) {
  await page.keyboard.press('Escape').catch(() => {});
  for (const sel of CERRAR) {
    const el = page.locator(sel).filter({ visible: true }).first();
    if (await el.count().catch(() => 0)) await el.click({ timeout: 1500 }).catch(() => {});
  }
  await page.waitForTimeout(600);
  // Lo que siga encima: capas fijas que cubren el centro y un tercio o más de la pantalla se quitan de la captura.
  await page.evaluate(() => {
    const W = innerWidth, H = innerHeight;
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      const cubre = r.left < W / 2 && r.right > W / 2 && r.top < H / 2 && r.bottom > H / 2;
      if (cubre && r.width * r.height > W * H * 0.3 && el.tagName !== 'HEADER' && !el.querySelector('nav')) el.remove();
    }
    for (const el of [document.documentElement, document.body]) el.style.setProperty('overflow', 'auto', 'important');
  });
}

const browser = await chromium.launch();
let fallos = 0;
for (const p of pendientes) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'es-CO' });
  try {
    await page.goto(p.url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(5000); // popups con retraso, animaciones de entrada, sliders, fuentes
    await quitarPopups(page);
    await page.waitForTimeout(2500); // que terminen las animaciones de lo que estaba debajo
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
