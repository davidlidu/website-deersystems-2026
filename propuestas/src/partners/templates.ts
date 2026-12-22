import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AiError, completeJson, estimateCost, type AiFile, type AiRequest } from '../ai.ts';
import { DATA_DIR } from '../config.ts';
import { db as sqlite, getProposal, getProposalBySlug, type Proposal } from '../db.ts';
import { HttpError, json, readBody, readJson } from '../http.ts';
import * as proposals from '../proposals.ts';
import { slugify } from '../storage.ts';
import { setProposalClient } from './approvals.ts';
import type { Viewer } from './auth.ts';
import { requireOwner, str } from './common.ts';
import * as db from './db.ts';
import { trayectoriaGroups } from './portfolio.ts';
import { linkProposal } from './inbox.ts';

/**
 * Plantillas de propuestas: propuestas prediseñadas (los planes para agencias y las que armas a la medida) guardadas
 * como datos. Con una plantilla se publica una propuesta en propuestas.deersystems.net (HTML con la marca, con el
 * botón de aprobar) y se le asigna a un cliente para enviársela.
 */

export type Billing = 'unico' | 'mensual' | 'anual' | 'hora';
export const BILLINGS: Billing[] = ['unico', 'mensual', 'anual', 'hora'];
export type Category = 'agencia' | 'personalizada';

export interface TemplateItem {
  name: string;
  description: string;
  price: number;
  billing: Billing;
  /** Adicional que el cliente puede sumar (no entra en los totales). */
  optional: boolean;
  details: string[];
  /** Cobro mensual que el cliente puede pagar por año (12 meses) al aprobar. */
  annual: boolean;
  /** Horas del ítem (suma de sus actividades). El precio de pago único = horas × tarifa; la tarifa nunca se muestra. */
  hours?: number;
  /** Actividades con sus horas (salen del correo o las estima la IA): van en la tabla «Detalle», como en el Cotizador 2026. */
  tasks?: TemplateTask[];
}

export interface TemplateTask {
  name: string;
  /** Fase del cronograma a la que pertenece (título exacto de una fase). */
  phase: string;
  hours: number;
}

export interface TemplatePhase {
  title: string;
  /** «Semana 1», «Semanas 2 a 3», «Día 1». */
  when: string;
  text: string;
}

// ───────── Tarifa por hora (como meta.tarifa del Cotizador 2026) ─────────

export interface Rates {
  cop: number;
  usd: number;
}

const DEFAULT_RATES: Rates = { cop: 50_000, usd: 20 };
export const getRates = (): Rates => ({ ...DEFAULT_RATES, ...(db.getSetting<Partial<Rates>>('proposal_rates') ?? {}) });
const rateFor = (currency: 'COP' | 'USD', r = getRates()) => (currency === 'USD' ? r.usd : r.cop);

export interface TemplateData {
  /** Lo que ve el cliente como título de la propuesta. */
  title: string;
  /** A quién va dirigida (p. ej. la agencia). */
  agency: string;
  /** Cliente final de la agencia, si aplica. */
  endClient: string;
  intro: string;
  currency: 'COP' | 'USD';
  items: TemplateItem[];
  includes: string[];
  terms: string[];
  validityDays: number;
  /** Plazo de implementación (p. ej. «Máximo 1 mes desde la aprobación»); vacío = no se muestra. */
  timeline: string;
  /** Fases del cronograma (opcional): con 2 o más se muestra la diapositiva «Cronograma» con las horas de cada fase. */
  phases?: TemplatePhase[];
  /**
   * Plantilla de Nexo Bot para agencias: al aprobar la agencia, Partners crea el cliente final («endClient») en su
   * cuenta de Nexo Bot con este plan, en implementación. La mensualidad la cobra Nexo Bot desde la salida en vivo.
   */
  nexobotPlan?: 'starter' | 'premium' | 'advance';
  /** Mensualidad pactada con la agencia para este cliente (COP): Nexo Bot la cobra en lugar del precio mayorista. */
  nexobotPrice?: number;
  /** Permanencia mínima en meses desde la salida en vivo (3, 6 o 12). */
  nexobotCommitment?: number;
}

/** Tipo de plantilla, para encontrarla rápido. Sin tipo guardado, se deduce del nombre y el título. */
export const TEMPLATE_TYPES = ['web', 'tienda', 'chatbot', 'mantenimiento', 'marketing', 'software', 'otro'] as const;
export type TemplateType = (typeof TEMPLATE_TYPES)[number];
const isType = (v: unknown): v is TemplateType => typeof v === 'string' && (TEMPLATE_TYPES as readonly string[]).includes(v);

/** Deduce el tipo por palabras clave del nombre y el título (el orden importa: «Mantenimiento WordPress» es mantenimiento). */
export function inferType(name: string, title: string): TemplateType {
  const t = `${name} ${title}`.toLowerCase();
  if (/mantenimiento|soporte|hosting|ajustes|por horas|bolsa de horas/.test(t)) return 'mantenimiento';
  if (/nexo ?bot|chatbot|agente|inteligencia artificial|\bia\b|whatsapp|asistente/.test(t)) return 'chatbot';
  if (/shopify|tienda|e-?commerce|woocommerce/.test(t)) return 'tienda';
  if (/email|sms|marketing|campa[ñn]|redes sociales|\bseo\b|pauta|ads\b/.test(t)) return 'marketing';
  if (/wordpress|landing|website|sitio web|p[áa]gina web|\bweb\b/.test(t)) return 'web';
  if (/\bapp\b|aplicaci[óo]n|software|sistema|plataforma|\bcrm\b|\berp\b|automatizaci|integraci|portal/.test(t)) return 'software';
  return 'otro';
}

interface Row {
  id: number;
  name: string;
  type: string | null;
  category: Category;
  data: string;
  seed_key: string | null;
  uses: number;
  created_at: string;
  updated_at: string;
}

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS proposal_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'personalizada',
    data TEXT NOT NULL DEFAULT '{}',
    seed_key TEXT UNIQUE,
    uses INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);
if (!(sqlite.prepare('PRAGMA table_info(proposal_templates)').all() as { name: string }[]).some((c) => c.name === 'type')) {
  sqlite.exec('ALTER TABLE proposal_templates ADD COLUMN type TEXT');
}

const now = () => new Date().toISOString();
const get = (id: number) => sqlite.prepare('SELECT * FROM proposal_templates WHERE id = ?').get(id) as unknown as Row | undefined;

// ───────── Validación ─────────

const lines = (v: unknown, max = 40) =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [])
    .map((x) => str(x, 400))
    .filter(Boolean)
    .slice(0, max);

export function cleanData(raw: unknown): TemplateData {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 40).flatMap((x): TemplateItem[] => {
    const i = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const name = str(i.name, 160);
    if (!name) return [];
    const price = Math.max(0, Math.round(Number(i.price) || 0));
    const tasks = (Array.isArray(i.tasks) ? i.tasks : []).slice(0, 30).flatMap((x): TemplateTask[] => {
      const t = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
      const tname = str(t.name, 200);
      const hours = Math.min(2000, Math.round((Number(t.hours) || 0) * 2) / 2);
      return tname && hours > 0 ? [{ name: tname, phase: str(t.phase, 120), hours }] : [];
    });
    const taskHours = tasks.reduce((s, t) => s + t.hours, 0);
    return [
      {
        name,
        description: str(i.description, 600),
        price,
        billing: BILLINGS.includes(i.billing as Billing) ? (i.billing as Billing) : 'unico',
        optional: i.optional === true,
        details: lines(i.details, 20),
        annual: i.annual === true && i.billing === 'mensual',
        ...(taskHours > 0 ? { hours: taskHours } : Number(i.hours) > 0 ? { hours: Math.min(2000, Math.round(Number(i.hours) * 2) / 2) } : {}),
        ...(tasks.length ? { tasks } : {}),
      },
    ];
  });
  return {
    title: str(b.title, 200),
    agency: str(b.agency, 160),
    endClient: str(b.endClient, 160),
    intro: str(b.intro, 3000),
    currency: b.currency === 'USD' ? 'USD' : 'COP',
    items,
    includes: lines(b.includes),
    terms: lines(b.terms),
    validityDays: Math.min(365, Math.max(0, Math.round(Number(b.validityDays) || 0))) || 30,
    timeline: str(b.timeline, 160),
    ...(() => {
      const phases = (Array.isArray(b.phases) ? b.phases : []).slice(0, 6).flatMap((x): TemplatePhase[] => {
        const p = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        const title = str(p.title, 120);
        return title ? [{ title, when: str(p.when, 60), text: str(p.text, 400) }] : [];
      });
      return phases.length ? { phases } : {};
    })(),
    ...(b.nexobotPlan === 'starter' || b.nexobotPlan === 'premium' || b.nexobotPlan === 'advance' ? { nexobotPlan: b.nexobotPlan } : {}),
    ...(typeof b.nexobotPrice === 'number' && Number.isFinite(b.nexobotPrice) && b.nexobotPrice >= 0 ? { nexobotPrice: Math.round(b.nexobotPrice) } : {}),
    ...([3, 6, 12].includes(Number(b.nexobotCommitment)) ? { nexobotCommitment: Number(b.nexobotCommitment) } : {}),
  };
}

const parse = (s: string): TemplateData => {
  try {
    return cleanData(JSON.parse(s));
  } catch {
    return cleanData({});
  }
};

// ───────── Plantillas base ─────────

const AGENCY_TERMS = [
  'Pagos: 50% para iniciar y 50% al entregar el proyecto terminado.',
  'El diseño, mockup o layout corre por cuenta de la agencia: necesitamos la guía de marca o el diseño aprobado antes de iniciar.',
  'Textos, imágenes en alta resolución y logotipo listos antes del inicio.',
  'Los tiempos de entrega aplican desde la recepción de todos los insumos completos.',
];

function agencyPlan(key: string, name: string, title: string, intro: string, price: number, details: string[], billing: Billing = 'unico', extraTerms: string[] = []) {
  return {
    key,
    name: `Agencias · ${name}`,
    category: 'agencia' as Category,
    data: cleanData({
      title,
      agency: '',
      endClient: '',
      intro,
      currency: 'COP',
      items: [{ name: title, description: intro, price, billing, optional: false, details }],
      includes: [],
      terms: [...AGENCY_TERMS, ...extraTerms],
      validityDays: 30,
    }),
  };
}

const SEEDS: { key: string; name: string; category: Category; data: TemplateData }[] = [
  {
    key: 'chatbot-grupo-oral-flex-click-lab',
    name: 'Chatbot Grupo Oral Flex Click Lab',
    category: 'agencia',
    data: cleanData({
      title: 'Chatbot con inteligencia artificial para Grupo Oral Flex',
      agency: 'Click Lab',
      endClient: 'Grupo Oral Flex',
      intro:
        'Propuesta para implementar un chatbot con inteligencia artificial que atiende a los pacientes de Grupo Oral Flex: responde preguntas frecuentes, informa sobre los servicios y canaliza las solicitudes. Click Lab la presenta a su cliente y DeerSystems se encarga de la implementación técnica y la operación del sistema.',
      currency: 'COP',
      items: [
        {
          name: 'Instalación y setup del sistema',
          description: 'Puesta en marcha del chatbot con la información de Grupo Oral Flex.',
          price: 1_000_000,
          billing: 'unico',
          optional: false,
          details: [
            'Configuración del chatbot y de su base de conocimiento',
            'Conexión con el canal de atención acordado',
            'Pruebas y puesta en producción',
          ],
        },
        {
          name: 'Inteligencia artificial',
          description: 'Consumo de inteligencia artificial del chatbot: hasta 800 chats mensuales.',
          price: 70_000,
          billing: 'mensual',
          optional: false,
          details: [],
          annual: true,
        },
        {
          name: 'Servidor',
          description: 'Alojamiento y operación del sistema.',
          price: 850_000,
          billing: 'anual',
          optional: false,
          details: [],
        },
        {
          name: 'Soporte',
          description: 'En caso de requerir soporte: ajustes, cambios en las respuestas y acompañamiento.',
          price: 200_000,
          billing: 'mensual',
          optional: true,
          details: [],
        },
        {
          name: 'Sincronización de agenda',
          description: 'Ítem adicional: conexión del chatbot con la agenda para consultar disponibilidad y agendar citas.',
          price: 250_000,
          billing: 'unico',
          optional: true,
          details: [],
        },
      ],
      includes: [],
      terms: [
        'La instalación y el setup son un pago único.',
        'La mensualidad de inteligencia artificial cubre hasta 800 chats mensuales y se puede pagar mes a mes o por año.',
        'El servidor se paga por año.',
        'El soporte mensual y la sincronización de agenda son opcionales: se suman solo si se requieren.',
        'Valores en pesos colombianos (COP).',
      ],
      validityDays: 30,
      timeline: 'Máximo 1 mes desde la aprobación',
    }),
  },
  {
    key: 'nexobot-agencia',
    name: 'Agencias · Nexo Bot (implementación y plan)',
    category: 'agencia',
    data: cleanData({
      title: 'Nexo Bot: agente de WhatsApp con inteligencia artificial',
      agency: '',
      endClient: '',
      nexobotPlan: 'starter',
      intro:
        'Implementación de Nexo Bot para tu cliente: un agente con inteligencia artificial que atiende por WhatsApp (y los canales del plan), responde con la información del negocio, agenda y escala a una persona cuando hace falta. DeerSystems hace la implementación técnica junto con la agencia; la agencia queda a cargo de la relación con su cliente.',
      currency: 'COP',
      items: [
        {
          name: 'Implementación de Nexo Bot',
          description: 'Puesta en marcha del agente con DeerSystems: pago único al aprobar.',
          price: 330_000,
          billing: 'unico',
          optional: false,
          details: [
            'Configuración del agente y de su base de conocimiento con la información del negocio',
            'Conexión del número de WhatsApp y de los canales del plan',
            'Pruebas con la agencia y ajustes',
            'Salida en vivo y acompañamiento de la primera semana',
          ],
        },
        {
          name: 'Plan Starter de Nexo Bot (precio de agencia)',
          description: 'Hasta 800 conversaciones al mes, 2 canales y 2 integraciones. Se cobra desde la salida en vivo, en la cuenta mensual de la agencia.',
          price: 413_000,
          billing: 'mensual',
          optional: false,
          details: [],
        },
      ],
      includes: [],
      terms: [
        'La implementación se paga al aprobar: con ese pago arranca la configuración.',
        'La mensualidad empieza en la salida en vivo y va en la cuenta de cobro mensual de la agencia, junto con sus demás clientes de Nexo Bot.',
        'Cliente conseguido con pauta de la agencia: si llegó por un anuncio con el que la agencia promociona el agente y se adjunta la evidencia al aprobar (captura del anuncio y del mensaje o formulario con el que llegó), al aprobarla DeerSystems no cobra la implementación y el primer mes en vivo se paga a la mitad del valor mensual. Permanencia mínima de 3 meses; si el cliente se retira antes, se cobra lo exonerado.',
        'El número de WhatsApp y la cuenta de Meta son del cliente final; el consumo de Meta lo paga él directamente.',
        'La agencia da el soporte de primer nivel a su cliente; DeerSystems, el soporte técnico.',
        'Los tiempos corren desde que la agencia entrega la información del negocio y los accesos completos.',
        'Valores en pesos colombianos (COP), sin IVA.',
      ],
      validityDays: 30,
      timeline: '2 a 3 semanas desde la aprobación y la entrega de los insumos',
      phases: [
        { title: 'Insumos y accesos', when: 'Semana 1', text: 'La agencia entrega la información del negocio, preguntas frecuentes, tono y los accesos a Meta y WhatsApp.' },
        { title: 'Configuración', when: 'Semanas 1 a 2', text: 'DeerSystems configura el agente, su base de conocimiento, los canales y las integraciones del plan.' },
        { title: 'Pruebas y ajustes', when: 'Semana 2', text: 'La agencia prueba el agente con casos reales y pide los ajustes.' },
        { title: 'Salida en vivo', when: 'Semana 3', text: 'El agente empieza a atender. Desde aquí corre la mensualidad.' },
      ],
    }),
  },
  agencyPlan('wp-landing', 'WordPress · Plan A Landing Page', 'Landing Page en WordPress', 'Una página de alta conversión para captar leads y comunicar la propuesta de valor.', 1_000_000, [
    '1 página, hasta 6 secciones',
    'Configuración de WordPress y adaptación de marca',
    'Diseño orientado a conversión',
    'Formulario de captación con notificación',
    'Píxel de Facebook / Google',
    'SEO básico y WhatsApp flotante',
    'Hasta 6 productos o servicios destacados (sin catálogo)',
    'Capacitación grabada de 1 h',
    'Entrega: 3 a 5 días hábiles',
  ]),
  agencyPlan('wp-website', 'WordPress · Plan B Website sin pasarela', 'Website en WordPress (sin pasarela)', 'Sitio completo de 4 páginas para una presencia digital sólida, sin pagos en línea.', 1_440_000, [
    '4 páginas: Inicio, Nosotros, Servicios y Contacto',
    'Configuración de WordPress y adaptación de marca',
    'Menú de navegación y footer',
    'Formulario de contacto con notificación',
    'Google Maps integrado',
    'Galería o portafolio básico',
    'Blog activado y configurado',
    'Píxel de Facebook / Google, SEO básico y WhatsApp flotante',
    'Catálogo informativo de hasta 15 productos o servicios (sin carrito)',
    'Capacitación grabada de 1 h',
    'Entrega: 5 a 8 días hábiles',
  ]),
  agencyPlan(
    'wp-ecommerce',
    'WordPress · Plan C Website con pasarela',
    'Website con tienda en WordPress (WooCommerce)',
    'Sitio de 4 páginas con WooCommerce y pasarela de pagos, listo para vender en línea.',
    1_680_000,
    [
      '4 páginas: Inicio, Nosotros, Tienda y Contacto',
      'Configuración de WordPress y adaptación de marca',
      'Menú de navegación, footer, Google Maps y blog',
      'WooCommerce configurado',
      'Pasarela: Wompi, PayU, Mercado Pago o ePayco (tarjeta y PSE)',
      'Carrito, checkout y confirmación',
      'Pruebas en sandbox antes del lanzamiento',
      'Píxel de Facebook / Google, SEO básico y WhatsApp flotante',
      'Carga de hasta 50 productos',
      'Capacitación grabada de 1 h',
      'Entrega: 7 a 10 días hábiles',
    ],
    'unico',
    ['La agencia o el cliente final crea la cuenta en la pasarela; nosotros hacemos la integración técnica.'],
  ),
  agencyPlan(
    'shopify-basico',
    'Shopify · Básico',
    'Tienda Shopify · Catálogo online',
    'Para mostrar productos con pasarela de pago, sin gestión avanzada de inventario.',
    1_760_000,
    [
      'Hasta 20 productos cargados',
      'Instalación y configuración del tema',
      'Adaptación de marca',
      'Pasarela de pago configurada',
      'Integración con redes sociales',
      'Configuración de envíos básica',
      'SEO básico',
      'Capacitación grabada de 1 h',
      'Entrega: 5 a 8 días hábiles',
    ],
    'unico',
    ['El cliente final debe tener una cuenta activa de Shopify.'],
  ),
  agencyPlan(
    'shopify-estandar',
    'Shopify · Estándar',
    'Tienda Shopify completa',
    'Tienda funcional para negocios con catálogo mediano y ventas activas.',
    2_240_000,
    [
      'Hasta 100 productos cargados',
      'Instalación y personalización parcial del tema',
      'Adaptación de marca',
      'Pasarela de pago configurada',
      'Integración con redes sociales',
      'Colecciones y filtros de catálogo',
      'Configuración de envíos estándar',
      'SEO básico',
      'Capacitación grabada de 1 h',
      'Entrega: 8 a 12 días hábiles',
    ],
    'unico',
    ['El cliente final debe tener una cuenta activa de Shopify.'],
  ),
  agencyPlan(
    'shopify-avanzado',
    'Shopify · Avanzado',
    'Tienda Shopify avanzada',
    'Para marcas con catálogos grandes que necesitan personalización y lógica avanzada.',
    2_880_000,
    [
      'Hasta 300 productos cargados (importación masiva)',
      'Instalación y personalización avanzada del tema',
      'Adaptación de marca',
      'Pasarela de pago configurada',
      'Redes sociales completas: Facebook, Instagram y Google Shopping',
      'Colecciones, filtros y variantes avanzadas',
      'Configuración de envíos avanzada',
      'SEO básico',
      'Capacitación grabada de 1 h',
      'Más de 300 productos: se cotiza aparte',
      'Entrega: 12 a 18 días hábiles',
    ],
    'unico',
    ['El cliente final debe tener una cuenta activa de Shopify.'],
  ),
  {
    key: 'email-sms',
    name: 'Agencias · Email y SMS marketing',
    category: 'agencia',
    data: cleanData({
      title: 'Email y SMS marketing',
      intro: 'Base de datos limpia, canales de envío por correo y SMS configurados en Brevo y campañas saliendo a tiempo con el diseño que entrega la agencia.',
      currency: 'COP',
      items: [
        {
          name: 'Setup de email y SMS marketing',
          description: 'Base de datos lista y canal de envío configurado, para empezar a enviar campañas.',
          price: 650_000,
          billing: 'unico',
          details: [
            'Normalización de hasta 5.000 contactos: filtrado, deduplicado y validación',
            'Importación en listas y segmentos',
            'Creación y configuración de la cuenta Brevo, si el cliente no la tiene',
            'Subdominio de envío con SPF, DKIM y DMARC',
            'Activación del canal SMS y configuración del remitente',
            'Gestión de bajas y cumplimiento de habeas data',
            'Entrega: 3 a 5 días hábiles',
          ],
        },
        {
          name: 'Gestión de campañas',
          description: 'Montaje y envío de campañas con el diseño que entrega la agencia.',
          price: 480_000,
          billing: 'mensual',
          details: [
            'Hasta 4 campañas al mes, por email o SMS',
            'Segmentación, pruebas y programación del envío',
            'Informe por campaña: entregas, aperturas, clics, rebotes y bajas',
          ],
        },
        { name: 'Cada 5.000 contactos adicionales', description: 'Normalización e importación de más contactos.', price: 150_000, billing: 'unico', optional: true },
        { name: 'Campaña adicional', description: 'Una campaña más en el mes.', price: 120_000, billing: 'unico', optional: true },
      ],
      terms: [
        'Pagos: el setup 50% para iniciar y 50% al entregar; la gestión de campañas se paga mes a mes.',
        'El diseño de las campañas y los textos SMS los entrega la agencia.',
        'La licencia de Brevo y los créditos SMS los paga el cliente directamente a Brevo.',
        'Las campañas no usadas en el mes no se acumulan.',
      ],
      validityDays: 30,
    }),
  },
  agencyPlan(
    'mantenimiento-basico',
    'Mantenimiento WordPress · Básico',
    'Mantenimiento WordPress · Plan Básico',
    'Ideal para sitios informativos que requieren estabilidad y actualizaciones puntuales.',
    280_000,
    [
      'Actualización de WordPress, temas y plugins',
      'Escaneo básico de malware y revisión de usuarios',
      'Copia de seguridad semanal (archivos y base de datos)',
      'Limpieza básica de base de datos y ajustes menores de caché',
      'Hasta 15 productos actualizados y cambios menores de contenido',
      'SEO on-page básico',
      'Reporte mensual',
    ],
    'mensual',
  ),
  agencyPlan(
    'mantenimiento-premium',
    'Mantenimiento WordPress · Premium',
    'Mantenimiento WordPress · Plan Premium',
    'Para marcas activas con e-commerce que necesitan el sitio siempre optimizado.',
    550_000,
    [
      'Actualización de WordPress, temas y plugins',
      'Escaneo avanzado de malware y firewall',
      'Backups automáticos semanales y respaldo manual',
      'Optimización de imágenes, caché, scripts y Core Web Vitals',
      'Hasta 35 productos actualizados y hasta 5 blogs al mes',
      'SEO on-page avanzado y revisión de Search Console',
      'Informe detallado con métricas y recomendaciones',
    ],
    'mensual',
  ),
  agencyPlan(
    'ajustes-horas',
    'Ajustes por horas',
    'Ajustes por horas (WordPress o Shopify)',
    'Para sitios que ya existen y necesitan cambios puntuales, sin armar un proyecto completo.',
    50_000,
    [
      'Modificaciones de diseño, textos e imágenes',
      'Corrección de errores y ajuste de plugins',
      'Optimización de velocidad',
      'Soporte técnico puntual',
      'Mínimo facturable: 1 hora',
    ],
    'hora',
    ['Estimación previa para tu aprobación, cobro según horas reales y reporte de actividades.'],
  ),
];

/** Crea las plantillas base que falten (una vez cada una: si la eliminas, no vuelve). */
function seed(): void {
  const done = new Set(db.getSetting<string[]>('proposal_templates_seeded') ?? []);
  const t = now();
  for (const s of SEEDS) {
    if (done.has(s.key)) continue;
    sqlite
      .prepare('INSERT OR IGNORE INTO proposal_templates (name, category, data, seed_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.name, s.category, JSON.stringify(s.data), s.key, t, t);
    done.add(s.key);
  }
  db.setSetting('proposal_templates_seeded', [...done]);
}
seed();

/**
 * Ajustes a plantillas base que ya se crearon (una vez cada uno). Chatbot Grupo Oral Flex: la IA se puede pagar por
 * año y la implementación dura máximo 1 mes. Solo completa lo que falte: no pisa lo que hayas editado.
 */
function patchSeeds(): void {
  const done = new Set(db.getSetting<string[]>('proposal_templates_patches') ?? []);
  const key = 'chatbot-anual-y-plazo';
  if (done.has(key)) return;
  const r = sqlite.prepare('SELECT * FROM proposal_templates WHERE seed_key = ?').get('chatbot-grupo-oral-flex-click-lab') as unknown as Row | undefined;
  if (r) {
    const d = parse(r.data);
    if (!d.timeline) d.timeline = 'Máximo 1 mes desde la aprobación';
    for (const it of d.items) if (it.billing === 'mensual' && /inteligencia artificial/i.test(it.name)) it.annual = true;
    d.terms = d.terms.map((t) =>
      t === 'La mensualidad de inteligencia artificial cubre hasta 800 chats mensuales.'
        ? 'La mensualidad de inteligencia artificial cubre hasta 800 chats mensuales y se puede pagar mes a mes o por año.'
        : t,
    );
    sqlite.prepare('UPDATE proposal_templates SET data = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(d), now(), r.id);
  }
  done.add(key);
  db.setSetting('proposal_templates_patches', [...done]);
}
patchSeeds();

// ───────── La propuesta en HTML (diseño del Cotizador 2026) ─────────

/**
 * La propuesta se publica con la plantilla del Cotizador 2026 (plantilla-propuesta.html): una presentación con el
 * Design System de DeerSystems que se dibuja a partir del JSON en <script id="propuesta">. Aquí se arma ese JSON
 * (portada con ficha, contexto, alcance, inversión, adicionales, medios de pago, trayectoria y cierre) igual que
 * generar_propuesta.py, e incluye meta.aprobacion para que Partners lea los valores exactos al aprobar.
 */
const BUNDLED = readFileSync(new URL('./plantilla-propuesta.html', import.meta.url), 'utf8');
/**
 * La fuente del diseño es el repositorio (propuestas/src/partners/plantilla-propuesta.html): cada despliegue lo publica.
 * Desde Partners (Propuestas → Plantillas → Diseño) se puede subir una plantilla para probarla; queda en /data y tiene
 * prioridad solo hasta el siguiente despliegue que cambie la del código. Entonces se archiva
 * (plantilla-propuesta.reemplazada-{fecha}.html) y vuelve a mandar la del repositorio.
 */
const DESIGN_FILE = join(DATA_DIR, 'cotizador', 'plantilla-propuesta.html');
const BUNDLED_MARK = join(DATA_DIR, 'cotizador', 'plantilla-codigo.sha256');
const BUNDLED_HASH = createHash('sha256').update(BUNDLED).digest('hex');
function syncWithRepo(): void {
  try {
    const previo = existsSync(BUNDLED_MARK) ? readFileSync(BUNDLED_MARK, 'utf8').trim() : '';
    if (previo === BUNDLED_HASH) return;
    mkdirSync(join(DATA_DIR, 'cotizador'), { recursive: true });
    if (existsSync(DESIGN_FILE)) {
      renameSync(DESIGN_FILE, join(DATA_DIR, 'cotizador', `plantilla-propuesta.reemplazada-${new Date().toISOString().slice(0, 10)}.html`));
      console.log('[cotizador] La plantilla del repositorio cambió: se archivó la subida a mano y se usa la del código.');
    }
    writeFileSync(BUNDLED_MARK, BUNDLED_HASH);
  } catch (err) {
    console.error('[cotizador] No se pudo sincronizar la plantilla con el repositorio:', (err as Error).message);
  }
}
syncWithRepo();
let design: string | null = existsSync(DESIGN_FILE) ? readFileSync(DESIGN_FILE, 'utf8') : null;
const plantilla = () => design ?? BUNDLED;
/** El diseño activo (el subido en Partners o el del código); lo usa también el cotizador en línea. */
export const plantillaActiva = plantilla;

/** Una plantilla del cotizador sirve si trae el bloque de datos y el de SEO que llena el generador. */
function checkDesign(html: string): void {
  if (!/<script type="application\/json" id="propuesta">[\s\S]*?<\/script>/.test(html)) {
    throw new HttpError(400, 'Ese archivo no es la plantilla del cotizador: le falta el bloque <script type="application/json" id="propuesta">.');
  }
  if (!/<!--SEO:INICIO[\s\S]*?<!--SEO:FIN-->/.test(html)) throw new HttpError(400, 'Ese archivo no es la plantilla del cotizador: le falta el bloque SEO.');
}

function designInfo() {
  return {
    custom: !!design,
    updatedAt: design && existsSync(DESIGN_FILE) ? statSync(DESIGN_FILE).mtime.toISOString() : null,
    size: plantilla().length,
  };
}

const CONTACTO = { name: 'David Lidueñas Gil', role: 'CEO', email: 'ceo@deersystems.net', web: 'deersystems.net', legal: 'NIT 1036658641-8 · Persona natural' };
const ESLOGAN = 'Sistemas conectados que trabajan por ti.';
const PRESENTA = 'David Lidueñas Gil · DeerSystems';
const MEDIOS_PAGO = {
  titular: 'David Lidueñas Gil · NIT 1036658641-8',
  medios: [
    { nombre: 'Transferencia Bancolombia', detalle: 'Cuenta de ahorros', valor: '236-982348-14' },
    { nombre: 'Nequi', detalle: 'Número celular', valor: '312 876 5844' },
    { nombre: 'Llave Bre-B', detalle: 'Desde la app de cualquier banco', valor: '@deersystems' },
  ],
  resumen: 'Transferencia Bancolombia, Nequi, llave Bre-B o QR',
};
const TRAYECTORIA = {
  role: 'trayectoria',
  type: 'proof',
  menu: 'Por qué DeerSystems',
  eyebrow: 'Trayectoria',
  title: 'Más de 10 años desarrollando web y más de 12 sitios en producción.',
  stats: [
    { figure: '10+', label: 'años desarrollando web' },
    { figure: '12+', label: 'sitios en producción para clientes reales' },
    { figure: '3', label: 'especialidades: WordPress, Shopify y sitios web a medida' },
  ],
  groups: [
    {
      label: 'WordPress',
      items: [
        ['Latam Motos', 'https://latammotos.com'],
        ['Propiedades Nakama', 'https://propiedadesnakama.com'],
        ['Frotex', 'https://frotex.com'],
        ['Made Mármol', 'https://mademarmol.co'],
        ['LendingSpot', 'https://lendingspot.net'],
      ],
    },
    {
      label: 'Shopify · E-Commerce',
      variant: 'ai',
      items: [
        ['Licores Medellín', 'https://licoresmedellin.com'],
        ['Santiago Corazón', 'https://santiagocorazon.org'],
        ['Tom Lampert', 'https://tomlampert.com'],
        ['PL Sportswear', 'https://plsportswear.com'],
      ],
    },
    {
      label: 'Sitios web a medida',
      items: [
        ['Call to Action Plus', 'https://calltoactionplus.com'],
        ['Hesvor', 'https://hesvor.com'],
        ['Primo Team', 'https://primoteam.com'],
        ['Plan Libre', 'https://www.planlibre.co'],
      ],
    },
  ],
  tags: ['Portafolio en deersystems.net'],
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const cop = (n: number) => `$${Math.round(n).toLocaleString('es-CO')}`;
const PERIOD: Record<Billing, string> = { unico: 'pago único', mensual: '/ mes', anual: '/ año', hora: '/ hora' };
const GROUP: Record<Billing, string> = { unico: 'Pago único', mensual: 'Mensual', anual: 'Anual', hora: 'Por hora' };
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const priceText = (i: TemplateItem, c: string) =>
  `${cop(i.price)} ${c} ${PERIOD[i.billing]}`.replace(' pago único', ' · pago único') + (i.annual ? ` · o ${cop(i.price * 12)} ${c} / año` : '');
const annualLine = (i: TemplateItem, c: string) => (i.annual ? `También en pago anual: ${cop(i.price * 12)} ${c} / año (12 meses).` : '');

/** «12 h» / «1,5 h» (o sin la «h» en las celdas numéricas). */
const hoursText = (h: number, unit = true) => `${Number.isInteger(h) ? h : String(h).replace('.', ',')}${unit ? ' h' : ''}`;
const lower = (s: string) => (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** «Chatbot con inteligencia artificial para» + «Grupo Oral Flex.»: el cliente (o las últimas palabras) va resaltado. */
function headline(d: TemplateData): { title: string; accent: string } {
  const t = d.title.trim().replace(/[.]$/, '');
  for (const who of [d.endClient, d.agency]) {
    if (who && t.toLowerCase().endsWith(who.toLowerCase()) && t.length > who.length) return { title: t.slice(0, -who.length).trim(), accent: `${who}.` };
  }
  const words = t.split(/\s+/);
  const n = words.length > 4 ? 3 : Math.max(1, words.length - 1);
  return words.length > 1 ? { title: words.slice(0, -n).join(' '), accent: `${words.slice(-n).join(' ')}.` } : { title: '', accent: `${t}.` };
}

/** Datos de la presentación (lo mismo que arma generar_propuesta.py para la plantilla). */
export function proposalData(d: TemplateData, date = new Date(), nro = String(10000 + Math.floor(Math.random() * 90000))) {
  const c = d.currency;
  const local = new Date(date.getTime() - 5 * 3_600_000);
  const fecha = `${local.getUTCDate()} de ${MESES[local.getUTCMonth()]} de ${local.getUTCFullYear()}`;
  const vigencia = `${d.validityDays} días calendario`;
  const base = d.items.filter((i) => !i.optional);
  const extras = d.items.filter((i) => i.optional);
  const cliente = d.endClient || d.agency || 'Cliente';
  const who = d.endClient || d.agency;
  const unico = base.filter((i) => i.billing === 'unico').reduce((s, i) => s + i.price, 0);
  // Pago partido solo si los términos lo dicen («50% para iniciar y 50% al entregar»), no por cualquier «50%» (p. ej. un descuento).
  const split = d.terms.some((t) => /50\s*%[^.]*(iniciar|anticipo|entreg)/i.test(t));
  const ficha = d.agency && d.endClient ? [['Agencia', d.agency], ['Cliente final', d.endClient]] : [['Cliente', cliente]];
  const h = headline(d);
  const intro = d.intro.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const slides: Record<string, unknown>[] = [];

  slides.push({
    role: 'portada',
    type: 'cover',
    menu: 'Bienvenida',
    eyebrow: `Propuesta N.º DS-${nro}`,
    title: h.title,
    accent: h.accent,
    lead: intro[0] ?? '',
    slogan: ESLOGAN,
    ficha: [...ficha, ...(d.timeline ? [['Implementación', d.timeline]] : []), ['Fecha', fecha], ['Vigencia', vigencia], ['Presenta', PRESENTA]],
  });
  if (intro.length) {
    slides.push({
      role: 'contexto',
      type: 'split',
      menu: 'El reto',
      eyebrow: 'Contexto y objetivo',
      title: who ? `Lo que proponemos para ${who}.` : 'Lo que proponemos.',
      left: { heading: d.includes.length ? 'Lo que incluye' : 'La propuesta', items: (d.includes.length ? d.includes : base.map((i) => i.name)).slice(0, 6) },
      right: { eyebrow: 'Cómo lo resolvemos', paragraphs: intro.slice(0, 3) },
    });
  }
  const cards = base.map((i) => ({ title: i.name, items: (i.details.length ? i.details : [i.description]).filter(Boolean).slice(0, 6) }));
  if (cards.length) {
    slides.push({ role: 'alcance', type: 'cards', menu: 'Qué incluye', eyebrow: 'Qué incluye', title: 'Esto incluye la propuesta.', cards, cols: Math.min(4, cards.length) });
  }
  // Detalle, como en el Cotizador 2026: cada actividad con su fase y sus horas, el total de horas y el valor.
  // Nunca la tarifa por hora: solo horas y totales.
  const detailed = base.filter((i) => i.tasks?.length);
  const phaseCol = detailed.some((i) => i.tasks!.some((t) => t.phase));
  for (const i of detailed) {
    const total = i.tasks!.reduce((s, t) => s + t.hours, 0);
    slides.push({
      role: 'detalle',
      type: 'table',
      menu: detailed.length > 1 ? i.name.slice(0, 40) : 'En detalle',
      eyebrow: detailed.length > 1 ? `Detalle · ${i.name}` : 'Detalle de actividades',
      title: `${hoursText(total)} de trabajo para ${lower(i.name)}.`,
      columns: phaseCol ? ['Actividad', 'Fase', 'Horas'] : ['Actividad', 'Horas'],
      rows: i.tasks!.map((t) => (phaseCol ? [t.name, t.phase || '—', hoursText(t.hours, false)] : [t.name, hoursText(t.hours, false)])),
      total: phaseCol ? ['Total horas', '', hoursText(total)] : ['Total horas', hoursText(total)],
      aside: {
        eyebrow: 'Inversión',
        figure: cop(i.price),
        unit: `${c}${i.billing === 'unico' ? ' · pago único' : ` ${PERIOD[i.billing]}`}`,
        text: i.description || (i.details[0] ?? ''),
      },
      numeric: true,
    });
  }

  // Inversión: un plan por ítem, la tarjeta «Cómo se paga» y las condiciones.
  const steps: { value: string; label: string; text: string }[] = [];
  if (unico) {
    if (split) {
      steps.push({ value: '50%', label: 'Anticipo', text: `Al aprobar. ${cop(unico / 2)} ${c}.` });
      steps.push({ value: '50%', label: 'Contra entrega', text: `Al entregar. ${cop(unico - Math.round(unico / 2))} ${c}.` });
    } else {
      steps.push({ value: 'Único', label: `${cop(unico)} ${c}`, text: base.filter((i) => i.billing === 'unico').map((i) => i.name).join(', ') + '.' });
    }
  }
  for (const b of ['mensual', 'anual', 'hora'] as Billing[]) {
    const its = base.filter((i) => i.billing === b);
    if (its.length) steps.push({ value: GROUP[b], label: `${cop(its.reduce((s, i) => s + i.price, 0))} ${c} ${PERIOD[b]}`, text: its.map((i) => (i.annual ? `${i.name} (o ${cop(i.price * 12)} ${c} al año)` : i.name)).join(', ') + '.' });
  }
  slides.push({
    role: 'inversion',
    type: 'pricing',
    menu: 'Tu inversión',
    eyebrow: 'Inversión y forma de pago',
    title: base.length > 1 ? 'Una inversión clara, separada por concepto.' : 'Una inversión clara, sin sorpresas.',
    plans: base.map((i) => ({ name: i.name, price: cop(i.price), unit: `${c} ${i.billing === 'unico' ? '· pago único' : PERIOD[i.billing]}`, items: [i.description, ...i.details, annualLine(i, c)].filter(Boolean).slice(0, 6) })),
    payment: { heading: 'Cómo se paga', steps },
    notes: {
      heading: 'Ten en cuenta',
      items: [
        ...(d.timeline ? [`Implementación: ${d.timeline.charAt(0).toLowerCase()}${d.timeline.slice(1).replace(/\.$/, '')}.`] : []),
        ...(d.terms.length ? d.terms : [`Valores en ${c === 'USD' ? 'dólares (USD)' : 'pesos colombianos (COP)'}.`]),
      ]
        .slice(0, 6)
        .concat(`La propuesta tiene vigencia de ${vigencia} desde su fecha.`)
        .slice(0, 7),
    },
    tags: [c === 'USD' ? 'Dólares (USD)' : 'Pesos colombianos (COP)'],
  });
  if (extras.length) {
    slides.push({
      role: 'adicionales',
      type: 'cards',
      menu: 'Extras opcionales',
      eyebrow: 'Adicionales opcionales',
      title: 'Súmalos solo si los necesitas.',
      cards: extras.map((i) => ({ chip: 'Opcional', title: i.name, text: i.description, items: i.details.length ? i.details.slice(0, 5) : undefined, foot: `+ ${priceText(i, c)}` })),
      cols: Math.min(3, extras.length),
    });
  }
  slides.push({
    role: 'medios',
    type: 'methods',
    menu: 'Dónde pagas',
    eyebrow: 'Dónde pagas',
    title: 'Paga desde la app de tu banco, sin complicaciones.',
    holder: MEDIOS_PAGO.titular,
    methods:
      c === 'USD'
        ? [
            { nombre: 'Cuenta en EE. UU. (USD)', detalle: 'Lead Bank · Checking · Routing 101019644 · Beneficiario: David Lidueñas Gil', valor: '211412772914' },
            ...MEDIOS_PAGO.medios,
          ]
        : MEDIOS_PAGO.medios,
    qr: true,
    qrKey: '@deersystems',
    note:
      (c === 'USD'
        ? 'Los pagos en dólares (USD) se reciben en la cuenta en EE. UU. (Lead Bank). Desde Wise: registra un destinatario nuevo en USD con cuenta bancaria en EE. UU. y usa estos datos (dirección del beneficiario: Calle 56, 41114, Medellín, Antioquia 050012, Colombia). '
        : '') +
      'Cada pago se hace por el valor indicado en la propuesta. Al recibirlo te enviamos la cuenta de cobro y la confirmación.',
  });
  // Cronograma: las fases con su momento y las horas de las actividades de cada una.
  if ((d.phases?.length ?? 0) >= 2) {
    const tasks = base.flatMap((i) => i.tasks ?? []);
    slides.push({
      role: 'cronograma',
      type: 'timeline',
      menu: 'Ruta de trabajo',
      eyebrow: 'Cronograma',
      title: d.timeline ? `${d.timeline.replace(/\.$/, '')}, por fases.` : 'Así avanzamos, fase por fase.',
      steps: d.phases!.map((p) => {
        const h = tasks.filter((t) => t.phase.trim().toLowerCase() === p.title.trim().toLowerCase()).reduce((s, t) => s + t.hours, 0);
        return { when: p.when, title: p.title, text: p.text, hours: h ? hoursText(h, false) : 0 };
      }),
      callout: { eyebrow: 'Ten en cuenta', text: 'Las fechas exactas se acuerdan al aprobar, según la disponibilidad de los insumos que nos entregues.' },
    });
  }
  // Los sitios salen del portafolio que se edita en Partners (con su captura).
  slides.push({ ...structuredClone(TRAYECTORIA), groups: trayectoriaGroups() });
  slides.push({
    role: 'cierre',
    type: 'closing',
    menu: 'Empecemos',
    bg: 'soft',
    eyebrow: 'Siguiente paso',
    title: 'Aprueba la propuesta y arrancamos.',
    summary: [
      ...base.map((i) => [i.name, priceText(i, c)]),
      ...extras.map((i) => [`${i.name} (opcional)`, priceText(i, c)]),
      ...(unico && split ? [['Forma de pago', '50% anticipo · 50% contra entrega']] : []),
      ...(d.timeline ? [['Implementación', d.timeline]] : []),
      ['Medios de pago', MEDIOS_PAGO.resumen],
      ['Vigencia', vigencia],
    ],
    contact: CONTACTO,
    cta: { label: 'Aprobar la propuesta', href: `mailto:${CONTACTO.email}?subject=Aprobaci%C3%B3n%20propuesta%20DS-${nro}` },
    secondary: { label: 'Ver portafolio', href: 'https://deersystems.net/' },
  });

  const tipo = d.title.slice(0, 60);
  const titulo = d.title;
  const descripcion = (intro[0] ?? d.title).slice(0, 160);
  return {
    meta: {
      cliente,
      ...(d.agency && d.endClient ? { agencia: d.agency } : {}),
      nro,
      tipo,
      titulo,
      archivo: `Propuesta_${tipo.replace(/\s+/g, '_')}_${cliente.replace(/\s+/g, '')}_${nro}`,
      seo: { titulo: `${titulo} · Propuesta DS-${nro}`, descripcion, url: '' },
      // Datos exactos para Partners al aprobar desde el enlace (una sola oferta; los pagos únicos del plan).
      aprobacion: {
        moneda: c,
        opciones: [],
        pagos: unico
          ? split
            ? [
                { concepto: 'Anticipo', cuando: 'Al aprobar', fecha: null, porcentaje: 50, valores: { _: Math.round(unico / 2) } },
                { concepto: 'Contra entrega', cuando: 'Al entregar', fecha: null, porcentaje: 50, valores: { _: unico - Math.round(unico / 2) } },
              ]
            : [{ concepto: 'Pago único', cuando: 'Al aprobar', fecha: null, porcentaje: 100, valores: { _: unico } }]
          : [],
        // Cobros recurrentes; con `anual`, el cliente elige al aprobar si paga mes a mes o por año (12 meses).
        recurrentes: base.filter((i) => i.billing !== 'unico').map((i) => ({ concepto: i.name, valor: i.price, periodo: i.billing, anual: i.annual ? i.price * 12 : null })),
        plazo: d.timeline || null,
        ...(d.nexobotPlan
          ? { nexobot: { plan: d.nexobotPlan, endClient: d.endClient, price: d.nexobotPrice ?? null, commitmentMonths: d.nexobotCommitment ?? 0 } }
          : {}),
        adicionales: extras.map((i) => ({ concepto: i.name, valor: i.price, periodo: i.billing, anual: i.annual ? i.price * 12 : null })),
        // Todo lo de la propuesta, para la página de aprobar: el cliente ve lo incluido, marca los adicionales
        // y elige cómo pagar cada mensualidad que permite pago anual.
        conceptos: d.items.map((i) => ({
          concepto: i.name,
          descripcion: i.description,
          valor: i.price,
          periodo: i.billing,
          opcional: i.optional,
          anual: i.annual ? i.price * 12 : null,
        })),
      },
    },
    slides,
  };
}

function seoHtml(m: { seo: { titulo: string; descripcion: string } }): string {
  const t = esc(m.seo.titulo);
  const d = esc(m.seo.descripcion);
  const img = 'https://deersystems.net/img/og-image.png';
  const alt = esc('DeerSystems · Sistemas conectados que trabajan por ti');
  return [
    '<!--SEO:INICIO — lo escribe Partners (plantillas de propuestas); no editar a mano-->',
    `<title>${t}</title>`,
    `<meta name="description" content="${d}">`,
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="author" content="DeerSystems">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="DeerSystems">',
    '<meta property="og:locale" content="es_CO">',
    `<meta property="og:title" content="${t}">`,
    `<meta property="og:description" content="${d}">`,
    `<meta property="og:image" content="${img}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    `<meta property="og:image:alt" content="${alt}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${t}">`,
    `<meta name="twitter:description" content="${d}">`,
    `<meta name="twitter:image" content="${img}">`,
    '<!--SEO:FIN-->',
  ].join('\n');
}

export function renderHtml(d: TemplateData, date = new Date()): string {
  const data = proposalData(d, date);
  const payload = JSON.stringify(data, null, 2).replace(/<\//g, '<\\/');
  return plantilla().replace(/(<script type="application\/json" id="propuesta">)[\s\S]*?(<\/script>)/, (_m, a: string, b: string) => `${a}\n${payload}\n${b}`).replace(
    /<!--SEO:INICIO[\s\S]*?<!--SEO:FIN-->/,
    () => seoHtml(data.meta),
  );
}

// ───────── Vista y API ─────────

/** URL sugerida: el título y, si no lo menciona, el cliente. */
export function defaultSlug(d: TemplateData): string {
  const who = d.endClient || d.agency;
  return who && !d.title.toLowerCase().includes(who.toLowerCase()) ? `${d.title} ${who}` : d.title;
}

function view(r: Row) {
  const data = parse(r.data);
  const base = data.items.filter((i) => !i.optional);
  const sum = (b: Billing) => base.filter((i) => i.billing === b).reduce((s, i) => s + i.price, 0);
  return {
    id: r.id,
    name: r.name,
    type: isType(r.type) ? r.type : inferType(r.name, data.title),
    category: r.category,
    base: !!r.seed_key,
    uses: r.uses,
    updatedAt: r.updated_at,
    data,
    totals: { unico: sum('unico'), mensual: sum('mensual'), anual: sum('anual'), hora: sum('hora') },
  };
}

function save(id: number | null, body: Record<string, unknown>): Row {
  const name = str(body.name, 160);
  if (!name) throw new HttpError(400, 'Ponle un nombre a la plantilla.');
  const data = cleanData(body.data);
  if (!data.title) throw new HttpError(400, 'Falta el título de la propuesta.');
  if (!data.items.length) throw new HttpError(400, 'Agrega al menos un ítem con su valor.');
  const category: Category = body.category === 'agencia' ? 'agencia' : 'personalizada';
  // Sin tipo elegido (o el mismo que se deduce), se guarda vacío para seguir deduciéndolo si cambia el nombre.
  const type = isType(body.type) && body.type !== inferType(name, data.title) ? body.type : null;
  const t = now();
  if (id) {
    if (!get(id)) throw new HttpError(404, 'La plantilla no existe.');
    sqlite
      .prepare('UPDATE proposal_templates SET name = ?, type = ?, category = ?, data = ?, updated_at = ? WHERE id = ?')
      .run(name, type, category, JSON.stringify(data), t, id);
    return get(id)!;
  }
  const r = sqlite
    .prepare('INSERT INTO proposal_templates (name, type, category, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, type, category, JSON.stringify(data), t, t);
  return get(Number(r.lastInsertRowid))!;
}

/**
 * Borrador de plantilla con IA a partir de lo que describes (servicio, cliente, valores) o, desde una solicitud de
 * cotización, del correo completo con sus adjuntos (`files`: PDF e imágenes que el modelo lee directamente).
 */
/** Lo que se le manda a la IA para armar la propuesta: sirve para generarla y para estimar su costo antes. */
export function draftRequest(brief: string, opts: { files?: AiFile[]; fromEmail?: boolean } = {}): AiRequest {
  if (brief.length < 20) throw new HttpError(400, 'Describe un poco más la propuesta: servicio, cliente y valores.');
  const rates = getRates();
  const source = opts.fromEmail
    ? `Te paso una solicitud de cotización que llegó por correo, con el texto de sus adjuntos (y, si los hay, los PDF o imágenes adjuntos). Arma la propuesta que responde EXACTAMENTE a lo que piden. "agency" es la empresa que pide la cotización; si es una agencia que cotiza para su cliente, el cliente va en "endClient".`
    : 'Convierte la descripción en una propuesta comercial estructurada.';
  return {
    profile: 'propuestas',
    purpose: 'plantilla',
    files: opts.files,
    system: `Eres el asistente comercial de DeerSystems, una agencia colombiana de desarrollo de software, automatización e IA. Armas propuestas como el Cotizador 2026 de DeerSystems.
${source}
Escribe en español neutro, claro y en segunda persona, sin relleno ni emojis.

CÓMO SE ARMA (Cotizador 2026):
- Cada ítem de pago único (desarrollo, implementación, ajustes) lleva sus ACTIVIDADES en "tasks": [{"name": "actividad concreta", "phase": "título exacto de una fase", "hours": horas}]. Entre 3 y 12 actividades por ítem.
- Si el correo o los adjuntos ya traen qué hacer, las tareas o las horas, cópialos TAL CUAL en "tasks" (mismos nombres y mismas horas); no los resumas, no los juntes, no cambies las horas. Solo estima horas (múltiplos de 0,5, realistas para un desarrollador senior) para lo que no las trae.
- "phases": de 3 a 6 fases del cronograma (las del correo si las hay), cada una con "when" ("Semana 1", "Semanas 2 a 3", o "Día 1" en trabajos cortos) y "text" (una frase). Cada actividad va en una de estas fases.
- "details" de cada ítem: 2 a 5 frases cortas de lo que incluye (el alcance), no las actividades.

PRECIOS:
1. Si el correo o las indicaciones dan el precio de algo, usa ese precio y pon "priceFromEmail": true en ese ítem.
2. Si no, el precio de un ítem de pago único es la suma de las horas de sus actividades × la tarifa: ${rates.cop.toLocaleString('es-CO')} COP por hora o ${rates.usd} USD por hora, según la moneda de la propuesta.
3. Nunca uses "billing": "hora" ni cobres por hora: cotiza el total de horas como pago único.
4. Lo recurrente (servidor, hosting, IA por uso, soporte, mantenimiento) usa el precio del catálogo si hay uno equivalente en la misma moneda (no conviertas entre COP y USD); si no, deja 0 para que el responsable lo ponga.
5. NUNCA escribas la tarifa por hora, «costo por hora», «valor hora» ni fórmulas de precio en ningún texto (title, intro, description, details, terms, phases). Las horas solo van en "tasks".${catalog()}

Devuelve SOLO JSON con esta forma:
{"name": "nombre corto de la plantilla", "data": {"title": "título llamativo que nombra el resultado para el cliente (máx. 10 palabras)", "agency": "empresa que pide", "endClient": "cliente final si es una agencia, si no vacío", "intro": "2 a 4 frases: qué entendimos y cómo lo resolvemos", "currency": "COP" o "USD", "items": [{"name": "...", "description": "una frase", "price": número entero sin puntos, "priceFromEmail": false, "billing": "unico" | "mensual" | "anual", "optional": true si es un adicional, "tasks": [{"name": "...", "phase": "...", "hours": 4}], "details": ["qué incluye", "..."], "annual": true solo si es mensual y se permite pagarlo por año}], "phases": [{"title": "...", "when": "Semana 1", "text": "..."}], "includes": [], "terms": ["condiciones: forma de pago, qué no incluye"], "validityDays": 30, "timeline": "plazo total, p. ej. 4 semanas desde la aprobación"}}`,
    prompt: brief.slice(0, opts.fromEmail ? 60_000 : 6000),
    maxOutputTokens: 16_000,
  };
}

/** Quita de los textos cualquier mención de la tarifa o del costo por hora (el cliente solo ve horas y totales). */
const RATE_TEXT = /(tarifa|costo|valor|precio)\s+(por\s+)?hora|\/\s*hora\b|por hora\b/i;

/**
 * Borrador de propuesta con IA a partir de lo que describes o, desde una solicitud de cotización, del correo
 * completo con sus adjuntos (`files`: PDF e imágenes que el modelo lee directamente).
 */
export async function draftWithAi(
  brief: string,
  opts: { files?: AiFile[]; fromEmail?: boolean } = {},
): Promise<{ name: string; data: TemplateData; ai: { model: string; costUsd: number; inputTokens: number; outputTokens: number } }> {
  const req = draftRequest(brief, opts);
  const { data, completion } = await completeJson<{ name?: unknown; data?: unknown }>(req);
  const raw = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<string, unknown>;
  const fromEmail = new Set(
    (Array.isArray(raw.items) ? raw.items : []).flatMap((x, k) => ((x as Record<string, unknown>)?.priceFromEmail === true ? [k] : [])),
  );
  const d = cleanData(raw);
  const rate = rateFor(d.currency);
  d.items = d.items.map((i, k) => {
    // Nunca cobro por hora: el total de horas pasa a pago único.
    const billing = i.billing === 'hora' ? 'unico' : i.billing;
    const price = billing === 'unico' && i.hours && !fromEmail.has(k) ? Math.round(i.hours * rate) : i.price;
    return { ...i, billing, price, details: i.details.filter((x) => !RATE_TEXT.test(x)), description: RATE_TEXT.test(i.description) ? '' : i.description };
  });
  d.terms = d.terms.filter((x) => !RATE_TEXT.test(x));
  d.includes = d.includes.filter((x) => !RATE_TEXT.test(x));
  if (RATE_TEXT.test(d.intro)) d.intro = d.intro.split(/(?<=\.)\s+/).filter((x) => !RATE_TEXT.test(x)).join(' ');
  return {
    name: str(data.name, 160) || 'Propuesta personalizada',
    data: d,
    ai: { model: completion.model, costUsd: completion.costUsd, inputTokens: completion.inputTokens, outputTokens: completion.outputTokens },
  };
}

/** Los precios ya definidos en tus plantillas (servidor, IA, soporte…), para que la IA los use como referencia. */
function catalog(): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of sqlite.prepare('SELECT data FROM proposal_templates ORDER BY uses DESC, id').all() as { data: string }[]) {
    const d = parse(r.data);
    for (const i of d.items) {
      const key = `${i.name.toLowerCase()}|${i.billing}|${d.currency}`;
      if (!i.price || i.billing === 'hora' || seen.has(key) || out.length >= 60) continue;
      seen.add(key);
      out.push(`- ${i.name}: ${i.price.toLocaleString('es-CO')} ${d.currency} (${i.billing === 'unico' ? 'pago único' : `por ${i.billing === 'mensual' ? 'mes' : 'año'}`})`);
    }
  }
  return out.length ? `\nCATÁLOGO DE PRECIOS DE DEERSYSTEMS (de sus plantillas):\n${out.join('\n')}` : '';
}

export async function handleTemplates(
  route: string,
  id: number,
  req: IncomingMessage,
  res: ServerResponse,
  v: Viewer,
  proposalView: (p: Proposal) => unknown,
): Promise<boolean> {
  if (!route.includes('proposal-templates')) return false;
  requireOwner(v);
  switch (route) {
    case 'GET proposal-templates': {
      const rows = sqlite.prepare('SELECT * FROM proposal_templates ORDER BY category, name COLLATE NOCASE').all() as unknown as Row[];
      json(res, 200, rows.map(view));
      return true;
    }
    case 'POST proposal-templates':
      json(res, 201, view(save(null, await readJson(req))));
      return true;
    case 'PUT proposal-templates/:id':
      json(res, 200, view(save(id, await readJson(req))));
      return true;
    case 'DELETE proposal-templates/:id':
      if (!get(id)) throw new HttpError(404, 'La plantilla no existe.');
      sqlite.prepare('DELETE FROM proposal_templates WHERE id = ?').run(id);
      json(res, 200, { ok: true });
      return true;

    // Vista previa: el HTML tal como lo verá el cliente (con lo que hay en pantalla, guardado o no).
    // El diseño de las propuestas (plantilla del cotizador): ver cuál se usa, subir una versión nueva o volver a la original.
    // Tarifa por hora con la que se cotiza el desarrollo (como meta.tarifa del Cotizador 2026).
    case 'GET proposal-templates/rates':
      json(res, 200, getRates());
      return true;
    case 'PUT proposal-templates/rates': {
      const body = await readJson(req);
      const n = (v: unknown, fallback: number, max: number) => (Number(v) > 0 ? Math.min(max, Math.round(Number(v) * 100) / 100) : fallback);
      const cur = getRates();
      const next: Rates = { cop: Math.round(n(body.cop, cur.cop, 10_000_000)), usd: n(body.usd, cur.usd, 10_000) };
      db.setSetting('proposal_rates', next);
      json(res, 200, next);
      return true;
    }
    case 'GET proposal-templates/design':
      json(res, 200, designInfo());
      return true;
    case 'PUT proposal-templates/design': {
      const html = (await readBody(req, 5 * 1024 * 1024)).toString('utf8');
      checkDesign(html);
      await mkdir(join(DATA_DIR, 'cotizador'), { recursive: true });
      await writeFile(DESIGN_FILE, html);
      design = html;
      json(res, 200, designInfo());
      return true;
    }
    case 'DELETE proposal-templates/design':
      await rm(DESIGN_FILE, { force: true });
      design = null;
      json(res, 200, designInfo());
      return true;

    case 'POST proposal-templates/preview': {
      const body = await readJson(req);
      json(res, 200, { html: renderHtml(cleanData(body.data)) });
      return true;
    }

    case 'POST proposal-templates/draft/estimate': {
      const body = await readJson(req);
      json(res, 200, { estimate: await estimateCost(draftRequest(str(body.brief, 6000)), 7000) });
      return true;
    }
    case 'POST proposal-templates/draft': {
      const body = await readJson(req);
      try {
        json(res, 200, await draftWithAi(str(body.brief, 6000)));
      } catch (err) {
        if (err instanceof AiError) throw new HttpError(502, err.message);
        throw err;
      }
      return true;
    }

    // Publica una propuesta a partir de la plantilla (con los ajustes de este cliente) y la asigna al cliente.
    case 'POST proposal-templates/:id/publish': {
      const t = get(id);
      if (!t) throw new HttpError(404, 'La plantilla no existe.');
      const body = await readJson(req);
      const data = cleanData(body.data ?? parse(t.data));
      if (!data.items.length) throw new HttpError(400, 'La propuesta no tiene ítems.');
      const clientId = Number(body.clientId) || null;
      if (clientId && !db.getClient(clientId)) throw new HttpError(400, 'El cliente no existe.');
      const html = Buffer.from(renderHtml(data), 'utf8');
      const slug = slugify(str(body.slug, 120) || defaultSlug(data));
      const upload = { filename: `${slug}.html`, files: new Map([['index.html', html]]), size: html.length, hasAssets: false };
      // Misma URL que una propuesta ya publicada: con `replace`, se publica como versión nueva en el mismo enlace
      // (el cliente que ya lo tiene ve la propuesta actualizada; la anterior queda en el historial).
      const current = getProposalBySlug(slug);
      if (current && body.replace !== true) {
        throw new HttpError(409, `Ya hay una propuesta publicada en /${slug}. Puedes publicarla como versión nueva en ese mismo enlace.`);
      }
      const created = current
        ? await proposals.replace(current, upload, { by: v.email, note: `Actualizada desde la plantilla «${t.name}»` })
        : await proposals.publish(upload, { slug, title: str(body.title, 200) || [data.agency, data.endClient].filter(Boolean).join(' · ') || t.name, by: v.email });
      if (clientId) setProposalClient(created.id, clientId);
      sqlite.prepare('UPDATE proposal_templates SET uses = uses + 1 WHERE id = ?').run(id);
      // Creada para una solicitud de cotización del correo: queda enlazada y la solicitud pasa a «En proceso».
      if (Number(body.requestId)) linkProposal(Number(body.requestId), created.id);
      json(res, 201, proposalView(getProposal(created.id)!));
      return true;
    }
  }
  return false;
}
