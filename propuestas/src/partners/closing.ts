import type { IncomingMessage, ServerResponse } from 'node:http';
import { db as sqlite } from '../db.ts';
import * as google from '../google.ts';
import { HttpError, json, readJson } from '../http.ts';
import { brandedMessage } from '../mail.ts';
import type { Viewer } from './auth.ts';
import { actor, EMAIL_RE, requireOwner, str } from './common.ts';
import * as db from './db.ts';
import { projectAnnexes, shareAnnexes } from './clientDocs.ts';
import { projectAttachmentAnnexes, shareAttachmentAnnex } from './files.ts';
import { createFormLink, formLinkState, type Field, type FormDef } from './forms.ts';
import { cancelUpcomingMeetings, upcomingMeetings, type CancelledMeetings } from './meetings.ts';
import { notify } from './notify.ts';

/**
 * Cierre del proyecto: cuando llega al 100 %, preparas el correo de cierre con una encuesta de satisfacción hecha para
 * ese proyecto. Las preguntas salen de su modalidad (sitio web, software a la medida, automatización con IA,
 * marketing, migración o soporte, proyecto compartido con el equipo del cliente, o general si no encaja en ninguna), que se detecta del nombre, el
 * alcance, la opción aprobada, las tareas y los cobros; tú la ajustas antes de enviar.
 *
 * La encuesta es un formulario de Partners: el cliente la responde en su enlace y las respuestas quedan en su espacio
 * (Clientes → el cliente → Formularios), como cualquier formulario.
 */

export type Modality = 'web' | 'software' | 'ia' | 'marketing' | 'migracion' | 'soporte' | 'compartido' | 'general';

export const MODALITIES: Record<Modality, { label: string; hint: string }> = {
  web: { label: 'Sitio web o tienda en línea', hint: 'WordPress, Shopify, landing, e-commerce' },
  software: { label: 'Software a la medida', hint: 'CRM, plataforma, portal, app, dashboard' },
  ia: { label: 'Automatización e IA', hint: 'Chatbot, agentes, flujos, integraciones' },
  marketing: { label: 'Marketing digital', hint: 'Email, SEO, SEM, campañas, CRM de marketing' },
  migracion: { label: 'Migración o traspaso', hint: 'Datos, hosting, dominios, activos digitales' },
  soporte: { label: 'Soporte o mantenimiento', hint: 'Cobro mensual, bolsa de horas, ajustes' },
  compartido: { label: 'Proyecto compartido', hint: 'Trabajo en conjunto con el equipo del cliente' },
  general: { label: 'General', hint: 'Si no encaja en ninguna: consultoría, diseño, capacitación, acompañamiento…' },
};

const RULES: [Modality, RegExp][] = [
  ['web', /\b(wordpress|woocommerce|shopify|wix|landing|sitio web|p[aá]gina web|web\b|e-?commerce|tienda (en l[ií]nea|online)|cat[aá]logo)/i],
  ['software', /\b(crm|plataforma|portal|aplicaci[oó]n|\bapp\b|dashboard|tablero|sistema|software|m[oó]dulo|desarrollo a la medida|erp|odoo|salesforce)/i],
  ['ia', /\b(ia\b|inteligencia artificial|chatbot|bot\b|agente|automatiza|n8n|whatsapp|openai|gpt|claude|gemini|flujo)/i],
  ['marketing', /\b(email marketing|brevo|mailchimp|seo\b|sem\b|campa[ñn]a|redes sociales|social listening|pauta|ads\b|marketing)/i],
  ['migracion', /\b(migraci[oó]n|migrar|traspaso|transferencia de activos|vps|hosting|dominio|dns)/i],
  ['soporte', /\b(soporte|mantenimiento|bolsa de horas|ajustes por horas|retainer|mensual)/i],
];

/** La modalidad del proyecto, por lo que dicen su nombre, su alcance, la opción aprobada y sus tareas (y si se comparte). */
export function detectModalities(p: db.Project): Modality[] {
  const tasks = db.listTasks(p.id).map((t) => t.title).join(' · ');
  const text = `${p.name}\n${p.approved_option}\n${p.scope.slice(0, 20_000)}\n${tasks}`;
  const score = new Map<Modality, number>();
  for (const [m, re] of RULES) {
    const hits = text.match(new RegExp(re.source, 'gi'))?.length ?? 0;
    if (hits) score.set(m, hits + (re.test(p.name) ? 5 : 0));
  }
  // Cobros mensuales (soporte, IA por uso, servidor): pesan hacia soporte o mantenimiento.
  let recurring = 0;
  try {
    recurring = (sqlite.prepare("SELECT COUNT(*) AS n FROM payments WHERE project_id = ? AND (label LIKE '%mensual%' OR label LIKE '%mes %')").get(p.id) as { n: number }).n;
  } catch {
    recurring = 0;
  }
  if (recurring) score.set('soporte', (score.get('soporte') ?? 0) + 2);
  // Las dos que más pesan (una sola si la segunda casi no aparece).
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  const out = ranked.filter(([, n], i) => i === 0 || (i === 1 && n >= Math.max(3, ranked[0][1] / 3))).map(([m]) => m);
  // Nada lo identifica: la encuesta general (objetivos, valor, proceso y acompañamiento).
  if (!out.length) out.push('general');
  let people: { side?: string }[] = [];
  try {
    people = JSON.parse(p.people || '[]');
  } catch {
    people = [];
  }
  if (people.some((x) => x.side === 'cliente')) out.push('compartido');
  return out;
}

// ───────── Banco de preguntas ─────────

const q = (id: string, type: Field['type'], label: string, opts: Partial<Field> = {}): Field => ({
  id,
  type,
  label,
  help: opts.help ?? '',
  required: opts.required ?? false,
  options: opts.options ?? [],
});
const section = (id: string, label: string, help = ''): Field => q(id, 'seccion', label, { help });

/** Preguntas de todas las encuestas: la experiencia general con DeerSystems. */
function core(projectName: string): Field[] {
  return [
    section('s_general', 'Tu experiencia general', `Sobre «${projectName}». Te toma unos 3 minutos.`),
    q('satisfaccion', 'escala', 'En general, ¿qué tan satisfecho quedaste con el proyecto?', { help: '1 = nada satisfecho · 5 = muy satisfecho', required: true }),
    q('nps', 'unica', '¿Qué tan probable es que recomiendes a DeerSystems a un colega o a otra empresa?', {
      help: '0 = nada probable · 10 = muy probable',
      required: true,
      options: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
    }),
    q('alcance', 'escala', '¿Recibiste lo que se acordó en la propuesta?', { help: '1 = muy poco · 5 = todo lo acordado' }),
    q('tiempos', 'escala', '¿Cómo calificas el cumplimiento de los tiempos y del cronograma?'),
    q('comunicacion', 'escala', '¿Cómo calificas la comunicación y los avances que te compartimos?'),
    q('calidad', 'escala', '¿Cómo calificas la calidad del trabajo entregado?'),
    q('plataforma', 'escala', '¿Qué tan útil te resultó seguir el proyecto en DeerSystems Partners (tareas, entregas, reuniones)?'),
  ];
}

/** Preguntas según la modalidad del proyecto. */
const BY_MODALITY: Record<Modality, () => Field[]> = {
  web: () => [
    section('s_web', 'Tu sitio web'),
    q('web_marca', 'escala', '¿El sitio refleja la imagen y el estilo de tu marca?'),
    q('web_admin', 'escala', '¿Qué tan fácil te resulta administrar el contenido (textos, productos, imágenes)?'),
    q('web_movil', 'escala', '¿Cómo calificas la experiencia y la velocidad en el celular?'),
    q('web_resultados', 'unica', '¿Ya ves resultados del sitio (contactos, ventas, consultas)?', {
      options: ['Sí, más de lo esperado', 'Sí, lo esperado', 'Todavía es pronto para saberlo', 'No todavía'],
    }),
  ],
  software: () => [
    section('s_software', 'El sistema'),
    q('sw_procesos', 'escala', '¿El sistema cubre los procesos que acordamos?'),
    q('sw_uso', 'escala', '¿Qué tan fácil es de usar para tu equipo?'),
    q('sw_capacitacion', 'escala', '¿Cómo calificas la capacitación y la documentación que recibieron?'),
    q('sw_estabilidad', 'escala', '¿Cómo ha funcionado desde la salida en vivo (estabilidad, errores, velocidad)?'),
    q('sw_adopcion', 'unica', '¿Cuánto de tu equipo ya lo usa en el día a día?', { options: ['Todo el equipo', 'La mayoría', 'Una parte', 'Aún no lo usamos'] }),
  ],
  ia: () => [
    section('s_ia', 'La automatización y la IA'),
    q('ia_tiempo', 'unica', '¿Cuánto tiempo les ahorra la automatización?', {
      options: ['Menos de 2 horas a la semana', 'Entre 2 y 5 horas a la semana', 'Entre 5 y 10 horas a la semana', 'Más de 10 horas a la semana', 'Aún no lo sabemos'],
    }),
    q('ia_precision', 'escala', '¿Qué tan acertadas son las respuestas o acciones de la IA?'),
    q('ia_confianza', 'escala', '¿Qué tanta confianza le tiene tu equipo a la automatización para trabajar sola?'),
    q('ia_siguiente', 'parrafo', '¿Qué otro proceso te gustaría automatizar?'),
  ],
  marketing: () => [
    section('s_mkt', 'Marketing y resultados'),
    q('mkt_resultados', 'escala', '¿Los resultados (aperturas, clics, posicionamiento, leads) cumplen lo que esperabas?'),
    q('mkt_reportes', 'escala', '¿Qué tan claros y útiles son los reportes?'),
    q('mkt_estrategia', 'escala', '¿Cómo calificas las recomendaciones y la estrategia propuestas?'),
  ],
  migracion: () => [
    section('s_mig', 'La migración'),
    q('mig_continuidad', 'escala', '¿La operación siguió sin interrupciones durante la migración?'),
    q('mig_datos', 'escala', '¿Los datos, archivos y accesos quedaron completos y correctos?'),
    q('mig_control', 'escala', '¿Sientes que ahora tienes el control de tus activos (accesos, cuentas, dominios)?'),
  ],
  soporte: () => [
    section('s_soporte', 'Soporte y mantenimiento'),
    q('sop_respuesta', 'escala', '¿Cómo calificas los tiempos de respuesta a tus solicitudes?'),
    q('sop_solucion', 'escala', '¿Qué tan bien se resolvieron los ajustes y problemas?'),
    q('sop_continuar', 'unica', '¿Te gustaría continuar con soporte o mantenimiento?', { options: ['Sí, mensual', 'Sí, por bolsa de horas', 'Solo cuando lo necesite', 'No por ahora'] }),
  ],
  general: () => [
    section('s_proyecto', 'El proyecto y sus resultados'),
    q('gen_objetivos', 'escala', '¿El proyecto cumplió los objetivos con los que empezamos?', { help: '1 = ninguno · 5 = todos' }),
    q('gen_valor', 'escala', '¿Cómo calificas el valor que recibiste frente a la inversión?'),
    q('gen_proceso', 'escala', '¿Qué tan claro y ordenado fue el proceso de trabajo (etapas, entregas, aprobaciones)?'),
    q('gen_acompanamiento', 'escala', '¿Cómo calificas el acompañamiento y la disposición del equipo para resolver tus dudas?'),
    q('gen_impacto', 'unica', '¿Qué impacto ha tenido el proyecto en tu empresa?', {
      options: ['Muy alto: ya se nota en el día a día', 'Alto', 'Moderado', 'Todavía es pronto para saberlo', 'Poco o ninguno'],
    }),
    q('gen_volver', 'unica', '¿Volverías a trabajar con DeerSystems en otro proyecto?', { options: ['Sí, sin duda', 'Probablemente sí', 'No estoy seguro', 'Probablemente no'] }),
  ],
  compartido: () => [
    section('s_equipo', 'El trabajo en conjunto con tu equipo'),
    q('eq_roles', 'escala', '¿Qué tan claras fueron las responsabilidades de cada parte?'),
    q('eq_revisiones', 'escala', '¿Cómo funcionaron las revisiones y aprobaciones de las entregas?'),
    q('eq_aprendizaje', 'escala', '¿Tu equipo quedó preparado para seguir solo con lo que construimos?'),
  ],
};

/** Cierre: lo que más valoró, qué mejorar, testimonio y próximos pasos. */
function closingQuestions(modalities: Modality[]): Field[] {
  const next = [
    ...(modalities.includes('web') ? ['Mantenimiento y actualizaciones del sitio', 'SEO y posicionamiento'] : []),
    ...(modalities.includes('software') ? ['Nuevas funcionalidades o módulos', 'Integraciones con otras herramientas'] : []),
    ...(modalities.includes('ia') ? ['Automatizar otros procesos con IA'] : []),
    ...(modalities.includes('marketing') ? ['Nuevas campañas o canales'] : []),
    ...(modalities.includes('general') ? ['Un nuevo proyecto', 'Asesoría o consultoría puntual'] : []),
    'Soporte mensual',
    'Por ahora nada',
  ];
  return [
    section('s_cierre', 'Para terminar'),
    q('mejor', 'parrafo', '¿Qué fue lo que más valoraste de trabajar con DeerSystems?'),
    q('mejorar', 'parrafo', '¿Qué deberíamos mejorar para la próxima vez?'),
    q('proximo', 'multiple', '¿En qué te gustaría que te acompañáramos después?', { options: [...new Set(next)] }),
    q('testimonio_ok', 'sino', '¿Podemos publicar tu opinión como testimonio (con el nombre de tu empresa)?'),
    q('testimonio', 'parrafo', 'Si quieres, escribe aquí el testimonio en tus palabras', { help: 'Lo publicamos solo si respondiste que sí.' }),
  ];
}

/** La encuesta completa para el proyecto, según sus modalidades. */
export function surveyFor(p: db.Project, modalities: Modality[]): FormDef {
  const fields = [...core(p.name), ...modalities.flatMap((m) => BY_MODALITY[m]()), ...closingQuestions(modalities)];
  return {
    title: `Encuesta de satisfacción · ${p.name}`,
    description: `Gracias por confiar en DeerSystems para «${p.name}». Tu opinión nos ayuda a mejorar y a acompañarte mejor en lo que sigue. Son unos 3 minutos y se guarda mientras respondes.`,
    fields,
    allowFiles: false,
    comments: true,
  };
}

// ───────── Estado y correo ─────────

interface Closing {
  linkId: number;
  sentAt: string;
  to: string[];
  modalities: Modality[];
  /** Informes y documentos anexos (con su enlace público). */
  annexes?: { name: string; url: string }[];
}
const closingKey = (projectId: number) => `project_closing:${projectId}`;
const fmt = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }) : '');

function defaults(p: db.Project) {
  const client = db.getClient(p.client_id);
  const accounts = db.projectClientAccounts(p.id);
  const to = [...new Set([...accounts.map((a) => a.email.toLowerCase()), ...(client?.email ? [client.email.toLowerCase()] : [])])].slice(0, 10);
  const first = (client?.contact_name || accounts[0]?.name || '').split(/\s+/)[0];
  const tasks = db.listTasks(p.id);
  const deliveries = tasks.filter((t) => t.client_delivery && t.status === 'completada').map((t) => t.title);
  const done = tasks.filter((t) => t.status === 'completada').length;
  const message = [
    `Hola${first ? ` ${first}` : ''},`,
    '',
    `Con este correo cerramos oficialmente el proyecto **${p.name}**. Completamos ${done} ${done === 1 ? 'tarea' : 'tareas'}${p.start_date ? ` entre el ${fmt(p.start_date)} y el ${fmt(new Date().toISOString().slice(0, 10))}` : ''}.`,
    ...(deliveries.length ? ['', '**Lo que entregamos:**', ...deliveries.slice(0, 10).map((d) => `- ${d}`)] : []),
    '',
    'Gracias por tu confianza y por el trabajo en equipo. Todo el historial (tareas, entregas, reuniones y documentos) sigue disponible en tu espacio de DeerSystems Partners.',
    '',
    'Nos ayudaría mucho que respondas una encuesta corta sobre cómo te fue: son unos 3 minutos y nos sirve para mejorar.',
  ].join('\n');
  // Para elegir los destinatarios: las cuentas con acceso al proyecto y el correo del cliente.
  const recipients = [
    ...accounts.map((a) => ({ email: a.email.toLowerCase(), name: a.name, hint: 'Acceso al portal' })),
    ...(client?.email ? [{ email: client.email.toLowerCase(), name: client.contact_name || client.name, hint: 'Correo del cliente' }] : []),
  ].filter((r, i, all) => all.findIndex((x) => x.email === r.email) === i);
  return { to, recipients, subject: `Cierre del proyecto ${p.name} · DeerSystems`, message };
}

function stateOf(p: db.Project) {
  const progress = db.progressOf(p.id);
  const saved = db.getSetting<Closing>(closingKey(p.id));
  const link = saved ? formLinkState(saved.linkId) : null;
  return {
    eligible: progress.total > 0 && progress.percent === 100,
    progress,
    status: p.status,
    sent: saved && link ? { at: saved.sentAt, to: saved.to, modalities: saved.modalities, survey: link, annexes: saved.annexes ?? [] } : null,
  };
}

export async function handleClosing(route: string, id: number, req: IncomingMessage, res: ServerResponse, v: Viewer): Promise<boolean> {
  if (!route.includes('/closing')) return false;
  requireOwner(v);
  const p = db.getProject(id);
  if (!p) throw new HttpError(404, 'El proyecto no existe.');
  switch (route) {
    // Lo que muestra el proyecto: si ya llegó al 100 %, la modalidad detectada, la encuesta propuesta y el correo.
    case 'GET projects/:id/closing': {
      const detected = detectModalities(p);
      json(res, 200, {
        ...stateOf(p),
        modalities: Object.entries(MODALITIES).map(([key, m]) => ({ key, ...m })),
        detected,
        // Preguntas de cada modalidad, para mostrarlas al elegirla.
        questions: Object.fromEntries(
          (Object.keys(MODALITIES) as Modality[]).map((m) => [m, BY_MODALITY[m]().filter((f) => f.type !== 'seccion').map((f) => f.label)]),
        ),
        core: core(p.name).filter((f) => f.type !== 'seccion').map((f) => f.label),
        ...defaults(p),
        // Las que se cancelan si lo marcas como finalizado.
        upcomingMeetings: upcomingMeetings(p.id),
        // Lo de la Documentación del proyecto (att-) y lo de la documentación del cliente para este proyecto (doc-).
        annexes: [
          ...projectAttachmentAnnexes(p.id).map((a) => ({ ...a, key: `att-${a.id}`, where: 'Documentación del proyecto' })),
          ...projectAnnexes(p.id).map((d) => ({ ...d, key: `doc-${d.id}`, page: /html/i.test(d.mime), where: 'Documentación del cliente' })),
        ],
      });
      return true;
    }

    // Enviar el correo de cierre con la encuesta (y, si lo pides, marcar el proyecto como finalizado).
    case 'POST projects/:id/closing': {
      const body = await readJson(req);
      const st = stateOf(p);
      if (!st.eligible && body.force !== true) throw new HttpError(409, `El proyecto va en ${st.progress.percent} %: el cierre se envía al llegar al 100 %.`);
      if (!google.connectionStatus().connected) throw new HttpError(409, 'Conecta Google en Configuración para enviar correos.');
      const modalities = (Array.isArray(body.modalities) ? body.modalities : []).filter((m): m is Modality => typeof m === 'string' && m in MODALITIES);
      // Sin ninguna: la encuesta general.
      if (!modalities.length) modalities.push('general');
      const list = (x: unknown) => [...new Set(String(Array.isArray(x) ? x.join(',') : (x ?? '')).split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
      const to = list(body.to);
      const cc = list(body.cc).filter((e) => !to.includes(e));
      const bad = [...to, ...cc].find((e) => !EMAIL_RE.test(e));
      if (!to.length) throw new HttpError(400, 'Escribe al menos un correo de destino.');
      if (bad) throw new HttpError(400, `Revisa el correo: ${bad}`);
      if (to.length + cc.length > 20) throw new HttpError(400, 'Máximo 20 destinatarios.');
      // Informes adicionales: quedan visibles para el cliente y con enlace público (se abren sin iniciar sesión).
      const keys = (Array.isArray(body.annexes) ? body.annexes : []).map(String);
      const idsOf = (prefix: string) => keys.filter((k) => k.startsWith(prefix)).map((k) => Number(k.slice(prefix.length))).filter((n) => n > 0);
      const annexes: { name: string; url: string }[] = [];
      for (const aid of idsOf('att-')) {
        const x = await shareAttachmentAnnex(p.id, aid);
        if (x) annexes.push(x);
      }
      annexes.push(...shareAnnexes(p.id, idsOf('doc-')));
      const def = surveyFor(p, modalities);
      const link = createFormLink(def, p.client_id, p.id, to);
      const subject = str(body.subject, 200) || `Cierre del proyecto ${p.name} · DeerSystems`;
      const m = brandedMessage({
        to: to.join(', '),
        subject,
        eyebrow: 'Cierre del proyecto',
        title: `Cerramos «${p.name}»: gracias por confiar en DeerSystems`,
        body: [
          String(body.message ?? '').trim().slice(0, 8000) || defaults(p).message,
          ...(annexes.length
            ? [`**${annexes.length === 1 ? 'Informe adicional' : 'Informes adicionales'}** (se abren sin iniciar sesión):\n${annexes.map((x) => `- [${x.name.replace(/[[\]]/g, '')}](${x.url})`).join('\n')}`]
            : []),
        ].join('\n\n'),
        cta: { label: 'Responder la encuesta (3 minutos)', url: link.url },
        footnote: 'Si tienes preguntas o quieres seguir con una nueva etapa, responde este correo.',
      });
      if (cc.length) m.cc = cc.join(', ');
      try {
        await google.sendMail(m);
      } catch (err) {
        sqlite.prepare('DELETE FROM form_links WHERE id = ?').run(link.id);
        throw err instanceof google.GoogleError ? new HttpError(502, err.message) : err;
      }
      const sentAt = new Date().toISOString();
      db.setSetting(closingKey(p.id), { linkId: link.id, sentAt, to: [...to, ...cc], modalities, annexes } satisfies Closing);
      const a = actor(v);
      db.logActivity({ projectId: p.id, actorKind: a.kind, actorName: a.name, type: 'project_closing', data: { to: [...to, ...cc], survey: link.url, annexes: annexes.map((x) => x.name) } });
      notify('form_requested', { actor: v, projectId: p.id, title: `Encuesta de satisfacción de «${p.name}»`, body: 'Cuéntanos cómo te fue: son unos 3 minutos.', path: `/f/${link.token}` });
      let meetingsCancelled: CancelledMeetings | null = null;
      if (body.finalize === true && p.status !== 'finalizado') {
        db.updateProject(p.id, { status: 'finalizado' });
        db.logActivity({ projectId: p.id, actorKind: a.kind, actorName: a.name, type: 'project_status', data: { from: p.status, to: 'finalizado' } });
        meetingsCancelled = await cancelUpcomingMeetings(p.id, v);
      }
      json(res, 200, { ...stateOf(db.getProject(p.id)!), meetingsCancelled });
      return true;
    }
  }
  return false;
}
