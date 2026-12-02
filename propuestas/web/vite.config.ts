import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

/**
 * Versión de la app: la fecha y hora (Bogotá) en que se compiló, p. ej. «2026.12.02-1530». Va dentro del código
 * (__APP_VERSION__) y en version.json; Partners la consulta para avisar cuando hay una versión nueva desplegada.
 */
const BUILT = new Date();
const bogota = new Date(BUILT.getTime() - 5 * 3600_000);
const pad = (n: number) => String(n).padStart(2, '0');
const VERSION = `${bogota.getUTCFullYear()}.${pad(bogota.getUTCMonth() + 1)}.${pad(bogota.getUTCDate())}-${pad(bogota.getUTCHours())}${pad(bogota.getUTCMinutes())}`;

const versionFile = (): Plugin => ({
  name: 'partners-version',
  apply: 'build',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ version: VERSION, builtAt: BUILT.toISOString() }) });
  },
});

// En desarrollo: `npm run dev` (API en :3000) y `npm run dev:web` (Vite en :5173, que reenvía /api y /auth).
// Con PARTNERS_URL=http://localhost:5173 en .env, el servidor reconoce las peticiones reenviadas como de partners.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), versionFile()],
  define: { __APP_VERSION__: JSON.stringify(VERSION), __APP_BUILT_AT__: JSON.stringify(BUILT.toISOString()) },
  build: {
    outDir: fileURLToPath(new URL('../public/partners', import.meta.url)),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: false },
      '/auth': { target: 'http://localhost:3000', changeOrigin: false },
      '/favicon.svg': { target: 'http://localhost:3000', changeOrigin: false },
    },
  },
});
