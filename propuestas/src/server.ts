import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endSession, googleAuthUrl, googleCallback, googleConfigured, sessionEmail, startSession } from './auth.ts';
import { DEV_LOGIN, HOME_URL, PARTNERS_HOST, PARTNERS_URL, PORT, PUBLIC_URL, SUPERADMIN_EMAIL } from './config.ts';
import * as db from './db.ts';
import { HttpError, json, readJson, redirect, sendFile } from './http.ts';
import { projectsForProposal, pruneNotifications } from './partners/db.ts';
import { startShareFixer } from './partners/files.ts';
import { linkOrphanMeetings, startScheduler } from './partners/meetings.ts';
import { startUpdatesScheduler } from './partners/updates.ts';
import { startScheduledMails } from './partners/scheduled.ts';
import { startInboxScanner } from './partners/inbox.ts';
import { startFormFilesToDrive } from './partners/forms.ts';
import { flushAll } from './partners/notify.ts';
import { approveScript, handleApprovalPage } from './partners/approvals.ts';
import { handleAdEvidence } from './partners/adEvidence.ts';
import { handleAnnex } from './partners/proposalMail.ts';
import { handlePartners } from './partners/routes.ts';
// Después de routes: nexobot.ts agrega columnas a tablas que crean los módulos de propuestas y cobros.
import { startNexoBilling } from './partners/nexoBilling.ts';
import { startAdsWatch } from './partners/nexobot.ts';
import { ensureIndexes } from './partners/indexes.ts';
import { optimizePortfolioImages } from './partners/portfolio.ts';
import * as proposals from './proposals.ts';
import { resolveFile, UploadError } from './storage.ts';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

/** Vistas previas de enlaces y rastreadores: no cuentan como apertura del cliente. */
const BOT_UA = /bot|crawl|spider|preview|whatsapp|facebookexternalhit|slack|telegram|discord|curl|wget/i;

async function notFound(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await sendFile(req, res, join(PUBLIC_DIR, '404.html'), { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }, 404);
}

const ADMIN_HEADERS = { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex' };

async function handleAuth(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /auth/google') {
    return redirect(res, googleConfigured() ? googleAuthUrl(res) : '/admin/login?error=config');
  }
  if (route === 'GET /auth/google/callback') {
    const result = await googleCallback(req, res, url.searchParams).catch(() => ({ error: 'google' as const }));
    if ('error' in result) return redirect(res, `/admin/login?error=${result.error}`);
    startSession(res, result.email);
    return redirect(res, '/admin');
  }
  if (route === 'GET /auth/dev' && DEV_LOGIN) {
    startSession(res, SUPERADMIN_EMAIL);
    return redirect(res, '/admin');
  }
  if (route === 'POST /auth/logout') {
    endSession(res);
    return redirect(res, '/admin/login');
  }
  return notFound(req, res);
}

async function handleAdminPage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido.');
  const path = url.pathname.replace(/\/+$/, '');
  const logged = sessionEmail(req) !== null;
  if (path === '/admin') {
    if (!logged) return redirect(res, '/admin/login');
    await sendFile(req, res, join(PUBLIC_DIR, 'admin.html'), ADMIN_HEADERS);
  } else if (path === '/admin/login') {
    if (logged) return redirect(res, '/admin');
    await sendFile(req, res, join(PUBLIC_DIR, 'login.html'), ADMIN_HEADERS);
  } else if (/^\/admin\/static\/[\w.-]+$/.test(path)) {
    const ok = await sendFile(req, res, join(PUBLIC_DIR, path.slice('/admin/static/'.length)), { 'Cache-Control': 'no-cache' });
    if (!ok) await notFound(req, res);
  } else {
    await notFound(req, res);
  }
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const email = sessionEmail(req);
  if (!email) throw new HttpError(401, 'Sesión no válida. Vuelve a entrar.');
  // Las cookies SameSite=Lax ya bloquean escrituras desde otros sitios; esto lo refuerza.
  if (req.method !== 'GET' && req.headers.origin !== new URL(PUBLIC_URL).origin) {
    throw new HttpError(403, 'Origen no permitido.');
  }
  const isSuper = email === SUPERADMIN_EMAIL;
  const parts = url.pathname.slice('/admin/api/'.length).split('/').map(decodeURIComponent);
  const route = `${req.method} ${parts[0]}${parts.length > 1 ? '/:id' : ''}${parts[2] ? `/${parts[2]}` : ''}`;

  const proposal = () => {
    const p = db.getProposal(Number(parts[1]));
    if (!p) throw new HttpError(404, 'La propuesta no existe.');
    return p;
  };

  switch (route) {
    case 'GET me':
      return json(res, 200, { email, superadmin: isSuper, publicUrl: PUBLIC_URL, partnersUrl: PARTNERS_URL });

    case 'GET proposals':
      return json(
        res,
        200,
        db.listProposals().map((p) => ({
          ...p,
          projects: projectsForProposal(p.id).map((pr) => ({ id: pr.id, name: pr.name, approvedOption: pr.approved_option })),
        })),
      );

    case 'POST proposals': {
      const upload = await proposals.readUpload(req, url);
      const created = await proposals.publish(upload, {
        slug: url.searchParams.get('slug') ?? undefined,
        title: url.searchParams.get('title') ?? '',
        by: email,
      });
      return json(res, 201, created);
    }

    case 'PUT proposals/:id/file': {
      const upload = await proposals.readUpload(req, url);
      return json(res, 200, await proposals.replace(proposal(), upload, { by: email }));
    }

    case 'PATCH proposals/:id': {
      const current = proposal();
      const body = await readJson(req);
      db.updateProposal(current.id, {
        title: typeof body.title === 'string' ? body.title.trim().slice(0, 200) : undefined,
        active: typeof body.active === 'boolean' ? body.active : undefined,
      });
      return json(res, 200, db.getProposal(current.id));
    }

    case 'DELETE proposals/:id': {
      if (projectsForProposal(proposal().id).length) {
        throw new HttpError(409, 'Esta propuesta ya generó proyectos. Pausa el enlace en lugar de eliminarla, para no perder el historial.');
      }
      await proposals.remove(proposal());
      return json(res, 200, { ok: true });
    }

    case 'GET users':
      if (!isSuper) break;
      return json(res, 200, db.listUsers());

    case 'POST users': {
      if (!isSuper) break;
      const body = await readJson(req);
      const newEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) throw new HttpError(400, 'Correo no válido.');
      if (newEmail !== SUPERADMIN_EMAIL) db.addUser(newEmail, email);
      return json(res, 200, db.listUsers());
    }

    case 'DELETE users/:id':
      if (!isSuper) break;
      db.removeUser(parts[1].toLowerCase());
      return json(res, 200, db.listUsers());
  }
  throw new HttpError(isSuper ? 404 : 403, isSuper ? 'Ruta no encontrada.' : 'Solo el superusuario puede hacer esto.');
}

/** /{slug} y /{slug}/ruta/al/asset. Cualquier otra cosa es un 404 neutro, sin pistas de qué existe. */
async function handleProposal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  let segments: string[];
  try {
    segments = url.pathname.slice(1).split('/').map(decodeURIComponent);
  } catch {
    return notFound(req, res);
  }
  const proposal = db.getProposalBySlug(segments[0].toLowerCase());
  if (!proposal || !proposal.active) return notFound(req, res);

  // Aprobación desde el enlace: /{slug}/aprobar (formulario y envío).
  if (segments.length === 2 && segments[1] === 'aprobar') return handleApprovalPage(req, res, proposal);
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(req, res);

  // Con assets, las rutas relativas del HTML solo resuelven bien bajo /{slug}/.
  if (segments.length === 1 && proposal.has_assets) return redirect(res, `/${proposal.slug}/${url.search}`);

  let rel = segments.slice(1).join('/');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const file = resolveFile(proposal.id, proposal.version, rel);
  // La página de la propuesta lleva el botón de aprobar apuntando a /{slug}/aprobar.
  if (rel === 'index.html' && file && req.method === 'GET') {
    const html = await readFile(file, 'utf8').catch(() => null);
    if (html === null) return notFound(req, res);
    const script = approveScript(proposal.slug);
    const out = /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${script}</body>`) : html + script;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow, noarchive' });
    res.end(out);
    if (!BOT_UA.test(req.headers['user-agent'] ?? '') && sessionEmail(req) === null) db.countView(proposal.id);
    return;
  }
  const sent =
    file !== null &&
    (await sendFile(req, res, file, {
      // no-cache: al reemplazar la propuesta el cliente ve la nueva versión de inmediato.
      'Cache-Control': 'no-cache',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
    }));
  if (!sent) return notFound(req, res);

  const isPage = rel === 'index.html' && req.method === 'GET' && !req.headers.range;
  if (isPage && !BOT_UA.test(req.headers['user-agent'] ?? '') && sessionEmail(req) === null) {
    db.countView(proposal.id);
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Un solo servidor para los dos subdominios: el Host decide cuál atiende.
  const partners = req.headers.host === PARTNERS_HOST;
  const url = new URL(req.url ?? '/', partners ? PARTNERS_URL : PUBLIC_URL);
  const path = url.pathname;

  if (path === '/healthz') return json(res, 200, { ok: true });
  if (path === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return void res.end('User-agent: *\nDisallow: /\n');
  }
  if (path === '/favicon.svg' || path === '/favicon.ico') {
    await sendFile(req, res, join(PUBLIC_DIR, 'favicon.svg'), { 'Cache-Control': 'public, max-age=86400' });
    return;
  }
  if (partners) return handlePartners(req, res, url);
  // La raíz no lista nada: con sesión lleva al panel y al resto lo manda al sitio principal.
  if (path === '/') return redirect(res, sessionEmail(req) ? '/admin' : HOME_URL);
  if (path.startsWith('/auth/')) return handleAuth(req, res, url);
  if (path.startsWith('/admin/api/')) return handleApi(req, res, url);
  if (path === '/admin' || path.startsWith('/admin/')) return handleAdminPage(req, res, url);
  // Documentos de soporte de las propuestas publicados como enlace.
  if (await handleAnnex(req, res, url)) return;
  // Evidencia de pauta de Nexo Bot (enlace con token aleatorio).
  if (await handleAdEvidence(req, res, url)) return;
  return handleProposal(req, res, url);
}

ensureIndexes();
pruneNotifications();
// Reuniones agendadas al aprobar propuestas que quedaron sin ligar a su tarea del plan.
try {
  const n = linkOrphanMeetings();
  if (n) console.log(`Reuniones ligadas a su tarea del plan: ${n}.`);
} catch (err) {
  console.error('No se pudieron ligar las reuniones a sus tareas:', (err as Error).message);
}
// Capturas del portafolio que quedaron en PNG/JPG pesados: a WebP liviano (solo la primera vez).
optimizePortfolioImages()
  .then((n) => n && console.log(`Capturas del portafolio optimizadas: ${n}.`))
  .catch((err) => console.error('No se pudieron optimizar las capturas del portafolio:', (err as Error).message));
startScheduler();
startUpdatesScheduler();
startScheduledMails();
startInboxScanner();
startFormFilesToDrive();
startShareFixer();
startNexoBilling();
startAdsWatch();

// En cada despliegue Dokploy detiene el contenedor: antes de salir se envían los correos de avisos en cola.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    flushAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}

// Una promesa rechazada que nadie atrapó (p. ej. en una tarea programada) se registra, pero no tumba el servidor.
process.on('unhandledRejection', (reason) => {
  console.error('[sin atrapar] promesa rechazada:', reason instanceof Error ? (reason.stack ?? reason.message) : reason);
});
// Una excepción sin atrapar deja el proceso en un estado incierto: se registra y se sale para que Docker lo reinicie.
process.on('uncaughtException', (err) => {
  console.error('[sin atrapar] excepción:', err.stack ?? err.message);
  flushAll().finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 5000).unref();
});

/** Ruta sin ids ni datos (para los registros): /api/projects/12/tasks → /api/projects/:id/tasks. */
const routeOf = (req: IncomingMessage) =>
  `${req.method} ${(req.url ?? '/').split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 120)}`;

createServer((req, res) => {
  handle(req, res).catch((err) => {
    const badInput = err instanceof UploadError || err instanceof URIError;
    const status = err instanceof HttpError ? err.status : badInput ? 400 : 500;
    if (status === 500) console.error(`[500] ${req.headers.host === PARTNERS_HOST ? 'partners ' : ''}${routeOf(req)}`, err);
    if (res.headersSent) return void res.destroy();
    // Si el cliente sigue enviando el archivo, cerrar tras responder evita dejar la conexión colgada.
    res.setHeader('Connection', 'close');
    json(res, status, { error: status === 500 ? 'Error interno.' : err.message });
  });
}).listen(PORT, () => {
  console.log(`Propuestas DeerSystems en ${PUBLIC_URL} y partners en ${PARTNERS_URL} (puerto ${PORT})`);
  if (!googleConfigured()) console.warn('Falta GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET: el login con Google no funcionará.');
  if (DEV_LOGIN) {
    console.warn(`DEV_LOGIN activo: ${PUBLIC_URL}/auth/dev y ${PARTNERS_URL}/auth/dev entran como ${SUPERADMIN_EMAIL}.`);
  }
});
