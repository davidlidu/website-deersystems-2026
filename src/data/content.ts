export const WHATSAPP_NUMBER = '573128765844';
export const WHATSAPP_DISPLAY = '+57 312 876 5844';

export function whatsappLink(message: string) {
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

export type Platform = 'WordPress' | 'Shopify' | 'React';

export type Project = {
  name: string;
  domain: string;
  url: string;
  platform: Platform;
  emoji: string;
  /** false: todavía sin captura (ni guardada ni en vivo); se muestra el emoji hasta confirmarla. */
  capture?: false;
  /** Captura elegida en Partners (null: sin captura por ahora). Sin definir: la guardada en el sitio. */
  image?: string | null;
};

// Portafolio tomado de la Propuesta Comercial DeerSystems 2026.
export const PROJECTS: Project[] = [
  { name: 'Latam Motos', domain: 'latammotos.com', url: 'https://latammotos.com/', platform: 'WordPress', emoji: '🏍️' },
  { name: 'Propiedades Nakama', domain: 'propiedadesnakama.com', url: 'https://propiedadesnakama.com/', platform: 'WordPress', emoji: '🏠' },
  { name: 'Frotex', domain: 'frotex.com', url: 'https://frotex.com/', platform: 'WordPress', emoji: '🏭' },
  { name: 'Made Mármol', domain: 'mademarmol.co', url: 'https://mademarmol.co/', platform: 'WordPress', emoji: '🪨' },
  { name: 'LendingSpot', domain: 'lendingspot.net', url: 'https://lendingspot.net/', platform: 'WordPress', emoji: '💰' },
  { name: 'Licores Medellín', domain: 'licoresmedellin.com', url: 'https://licoresmedellin.com/', platform: 'Shopify', emoji: '🍷' },
  { name: 'Santiago Corazón', domain: 'santiagocorazon.org', url: 'https://santiagocorazon.org/', platform: 'Shopify', emoji: '❤️' },
  { name: 'Tom Lampert', domain: 'tomlampert.com', url: 'https://tomlampert.com/', platform: 'Shopify', emoji: '🎨' },
  { name: 'PL Sportswear', domain: 'plsportswear.com', url: 'https://plsportswear.com/', platform: 'Shopify', emoji: '👕' },
  { name: 'Call to Action Plus', domain: 'calltoactionplus.com', url: 'https://calltoactionplus.com/', platform: 'React', emoji: '📣' },
  { name: 'Hesvor', domain: 'hesvor.com', url: 'https://www.hesvor.com/', platform: 'React', emoji: '⚡' },
  { name: 'Primo Team', domain: 'primoteam.com', url: 'https://primoteam.com/', platform: 'React', emoji: '🚀' },
  { name: 'Plan Libre', domain: 'planlibre.co', url: 'https://www.planlibre.co/', platform: 'React', emoji: '🗺️', capture: false },
];

/** El portafolio se edita en Partners; este es el que se muestra si no responde. */
export const PORTFOLIO_API = 'https://partners.deersystems.net/api/public/portafolio';

const PLATFORMS: Platform[] = ['WordPress', 'Shopify', 'React'];

/** El portafolio vigente desde Partners, o null si no responde o viene mal (se queda el de arriba). */
export async function loadPortfolio(signal?: AbortSignal): Promise<Project[] | null> {
  try {
    const r = await fetch(PORTFOLIO_API, { signal });
    if (!r.ok) return null;
    const body = (await r.json()) as { projects?: Array<Record<string, unknown>> };
    const list = (body.projects ?? []).flatMap((x): Project[] => {
      const { name, url, domain, platform, emoji, image } = x;
      if (typeof name !== 'string' || typeof url !== 'string' || typeof domain !== 'string' || !/^https?:\/\//.test(url)) return [];
      if (!PLATFORMS.includes(platform as Platform)) return [];
      return [{
        name,
        url,
        domain,
        platform: platform as Platform,
        emoji: typeof emoji === 'string' && emoji ? emoji : '🌐',
        image: typeof image === 'string' && image.startsWith('https://') ? image : null,
      }];
    });
    return list.length ? list : null;
  } catch {
    return null;
  }
}

/** Captura guardada en el sitio (scripts/capturar-portafolio.mjs): se muestra fija, sin cargar el sitio en vivo. */
export function savedShotUrl(domain: string) {
  return `/img/proyectos/${domain}.webp`;
}

/** Respaldo mientras un sitio no tiene captura guardada: Microlink la toma en vivo. */
export function screenshotUrl(url: string) {
  return `https://api.microlink.io/?url=${encodeURIComponent(url)}&screenshot=true&meta=false&embed=screenshot.url`;
}

export const STACK = [
  'n8n', 'IA / LLMs', 'API REST', 'React', 'Next.js', 'JavaScript', 'WordPress', 'WooCommerce',
  'Shopify', 'Wompi', 'PayU', 'Mercado Pago', 'ePayco', 'Docker', 'VPS', 'cPanel',
  'Dominios & DNS', 'Correo corporativo', 'HTML5', 'CSS3',
];

export const SECTORS = [
  { icon: 'shirt', title: 'Marcas de ropa', text: 'Catálogos sincronizados, pedidos que llegan solos al equipo y seguimiento postventa por WhatsApp.' },
  { icon: 'paw', title: 'Tiendas para mascotas', text: 'Recompras automáticas, recordatorios de alimento e inventario conectado con tu tienda online.' },
  { icon: 'home', title: 'Realtors', text: 'Leads de portales al CRM en segundos, asignación por zona y nurturing hasta la cita.' },
  { icon: 'bank', title: 'Lenders en USA', text: 'Pre-calificación, captura de documentos y pipelines que no dejan caer ni un préstamo.' },
  { icon: 'spark', title: 'Coaches y marcas personales', text: 'Funnels, agendamiento, cobros y onboarding de alumnos sin tocar una hoja de cálculo.' },
  { icon: 'building', title: 'Empresas en crecimiento', text: 'Integración entre áreas, reportes automáticos y procesos que escalan sin sumar nómina.' },
] as const;
