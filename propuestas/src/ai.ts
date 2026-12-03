import { GEMINI_API_KEY, OPENROUTER_API_KEY, PARTNERS_URL } from './config.ts';
import { getSetting, logUsage, setSetting } from './partners/db.ts';
import { decrypt, encrypt, mask } from './secrets.ts';

export type Provider = 'gemini' | 'openrouter';
export const PROVIDERS: Provider[] = ['gemini', 'openrouter'];

export interface Target {
  provider: Provider;
  model: string;
}

/** Precio por millón de tokens, en USD. OpenRouter informa el costo real; para Gemini se calcula con esto. */
export interface Price {
  input: number;
  output: number;
}

/**
 * Cada uso tiene su propia configuración: las propuestas son tuyas y pueden ir a un modelo gratis;
 * las transcripciones de reuniones son del cliente y van solo a proveedores privados.
 */
/**
 * - propuestas: generar (propuestas desde un correo, el plan de trabajo desde la propuesta aprobada, el alcance).
 *   Pide redactar y razonar bien: un modelo fuerte (p. ej. Claude Sonnet).
 * - ajustes: cambios mecánicos sobre algo que ya existe (correr fechas, reprogramar reuniones, cronograma, pagos,
 *   marcar entregas, repartir tareas) y clasificar correos. Es JSON estructurado y repetitivo: un modelo rápido y barato.
 * - reuniones: transcripciones y lo que es del cliente; solo proveedores privados.
 */
export type Profile = 'propuestas' | 'ajustes' | 'reuniones';
export const PROFILES: Profile[] = ['propuestas', 'ajustes', 'reuniones'];

export interface Route {
  primary: Target;
  fallback: Target | null;
  /** OpenRouter: usar solo proveedores que no guardan ni entrenan con los datos. */
  privateOnly: boolean;
}

interface Stored {
  profiles: Record<Profile, Route>;
  /** Dictado: con OpenRouter, un modelo de voz a texto (endpoint de transcripción); con Gemini, un modelo multimodal. */
  dictation?: Target;
  monthlyBudgetUsd: number;
  prices: Record<string, Price>;
  keys: Partial<Record<Provider, string>>; // cifradas
}

const DEFAULT_PROFILES: Record<Profile, Route> = {
  propuestas: {
    primary: { provider: 'gemini', model: 'gemini-flash-latest' },
    fallback: { provider: 'openrouter', model: 'nvidia/nemotron-3-super-120b-a12b:free' },
    privateOnly: false,
  },
  ajustes: {
    primary: { provider: 'openrouter', model: '~openai/gpt-luna-latest' },
    fallback: { provider: 'gemini', model: 'gemini-flash-latest' },
    privateOnly: false,
  },
  reuniones: {
    primary: { provider: 'gemini', model: 'gemini-flash-latest' },
    fallback: { provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' },
    privateOnly: true,
  },
};

const DEFAULTS: Stored = {
  profiles: DEFAULT_PROFILES,
  monthlyBudgetUsd: 5,
  // Referencia de Gemini Flash; ajústala en el panel con la tarifa vigente de ai.google.dev/pricing.
  prices: { 'gemini-flash-latest': { input: 0.3, output: 2.5 } },
  keys: {},
};

function stored(): Stored {
  const raw = getSetting<Partial<Stored> & Partial<Route>>('ai') ?? {};
  const s: Stored = { ...DEFAULTS, ...raw, profiles: { ...DEFAULT_PROFILES, ...(raw.profiles ?? {}) } };
  // Versión anterior: una sola configuración para todo. Pasa a ser la de propuestas.
  if (!raw.profiles && raw.primary) {
    s.profiles.propuestas = { primary: raw.primary, fallback: raw.fallback ?? null, privateOnly: raw.privateOnly ?? true };
  }
  return s;
}

function apiKey(provider: Provider, s = stored()): string | null {
  return decrypt(s.keys[provider]) ?? ((provider === 'gemini' ? GEMINI_API_KEY : OPENROUTER_API_KEY) || null);
}

/** Lo que ve el panel: nunca las claves completas. */
export function publicSettings() {
  const s = stored();
  return {
    profiles: s.profiles,
    dictation: dictationTarget(s),
    dictationOptions: DICTATION_MODELS,
    monthlyBudgetUsd: s.monthlyBudgetUsd,
    prices: s.prices,
    keys: Object.fromEntries(
      PROVIDERS.map((p) => [p, { saved: mask(decrypt(s.keys[p])), fromEnv: !s.keys[p] && !!apiKey(p, s) }]),
    ),
  };
}

const isProvider = (v: unknown): v is Provider => v === 'gemini' || v === 'openrouter';
export const isProfile = (v: unknown): v is Profile => v === 'propuestas' || v === 'ajustes' || v === 'reuniones';

export function parseTarget(v: unknown): Target | null {
  if (!v || typeof v !== 'object') return null;
  const { provider, model } = v as Record<string, unknown>;
  if (!isProvider(provider) || typeof model !== 'string' || !model.trim()) return null;
  return { provider, model: model.trim().slice(0, 200) };
}

/** Aplica lo que llega del panel. Una clave vacía ("") la borra; si no viene, se conserva. */
export function saveSettings(body: Record<string, unknown>): void {
  const s = stored();
  if (body.profiles && typeof body.profiles === 'object') {
    for (const [name, raw] of Object.entries(body.profiles as Record<string, Record<string, unknown>>)) {
      if (!isProfile(name) || !raw || typeof raw !== 'object') continue;
      const route = { ...s.profiles[name] };
      const primary = parseTarget(raw.primary);
      if (primary) route.primary = primary;
      if ('fallback' in raw) route.fallback = parseTarget(raw.fallback);
      if (typeof raw.privateOnly === 'boolean') route.privateOnly = raw.privateOnly;
      s.profiles[name] = route;
    }
  }
  if ('dictation' in body) s.dictation = parseTarget(body.dictation) ?? undefined;
  if (typeof body.monthlyBudgetUsd === 'number' && body.monthlyBudgetUsd >= 0) s.monthlyBudgetUsd = body.monthlyBudgetUsd;
  if (body.prices && typeof body.prices === 'object') {
    s.prices = {};
    for (const [model, p] of Object.entries(body.prices as Record<string, Partial<Price>>)) {
      if (Number.isFinite(p?.input) && Number.isFinite(p?.output)) s.prices[model] = { input: p.input!, output: p.output! };
    }
  }
  if (body.keys && typeof body.keys === 'object') {
    for (const [provider, key] of Object.entries(body.keys as Record<string, unknown>)) {
      if (!isProvider(provider) || typeof key !== 'string') continue;
      if (key.trim()) s.keys[provider] = encrypt(key.trim());
      else delete s.keys[provider];
    }
  }
  setSetting('ai', { profiles: s.profiles, dictation: s.dictation, monthlyBudgetUsd: s.monthlyBudgetUsd, prices: s.prices, keys: s.keys });
}

export class AiError extends Error {}

export interface Completion {
  text: string;
  provider: Provider;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  /** El modelo se quedó sin tokens de salida: el texto puede venir cortado. */
  truncated?: boolean;
  /** Si respondió el respaldo: por qué falló el principal. */
  fallbackReason?: string;
}

export type AiRequest = Request;

interface Request {
  /** Qué configuración usar: la de propuestas o la de reuniones. */
  profile: Profile;
  /** Para qué se usó (aparece en el consumo): "propuesta", "reunion", "prueba"… */
  purpose: string;
  system: string;
  prompt: string;
  json?: boolean;
  maxOutputTokens?: number;
  /** Archivos que el modelo lee directamente (PDF e imágenes), p. ej. los adjuntos de un correo. */
  files?: AiFile[];
  /** Gemini: sin razonamiento previo («thinking»), para respuestas rápidas como el dictado. */
  noThinking?: boolean;
}

export interface AiFile {
  name: string;
  mimeType: string;
  data: Buffer;
}

async function callGemini(target: Target, key: string, req: Request, s: Stored, _privateOnly: boolean): Promise<Omit<Completion, 'latencyMs'>> {
  const model = target.model.replace(/^models\//, '');
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: req.system }] },
      contents: [{ role: 'user', parts: [{ text: req.prompt }, ...(req.files ?? []).map((f) => ({ inlineData: { mimeType: f.mimeType, data: f.data.toString('base64') } }))] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: req.maxOutputTokens ?? 16384,
        ...(req.json ? { responseMimeType: 'application/json' } : {}),
        ...(req.noThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    }),
    signal: AbortSignal.timeout(300_000),
  });
  // Un modelo que no acepta apagar el razonamiento: se repite sin esa opción.
  if (req.noThinking && r.status === 400) {
    const err = (await r.clone().json().catch(() => ({}))) as { error?: { message?: string } };
    if (/thinking/i.test(err.error?.message ?? '')) return callGemini(target, key, { ...req, noThinking: false }, s, _privateOnly);
  }
  const data = (await r.json().catch(() => ({}))) as {
    error?: { message?: string };
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  };
  if (!r.ok) throw new AiError(`Gemini ${r.status}: ${data.error?.message ?? 'error desconocido'}`);
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const text = parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  if (!text) throw new AiError(`Gemini no devolvió texto (${data.candidates?.[0]?.finishReason ?? 'sin candidatos'}).`);
  const u = data.usageMetadata ?? {};
  const inputTokens = u.promptTokenCount ?? 0;
  // El razonamiento interno ("thoughts") se cobra como salida.
  const outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  const price = s.prices[target.model];
  const costUsd = price ? (inputTokens * price.input + outputTokens * price.output) / 1e6 : 0;
  return { text, provider: 'gemini', model: target.model, inputTokens, outputTokens, costUsd, truncated: data.candidates?.[0]?.finishReason === 'MAX_TOKENS' };
}

async function callOpenRouter(target: Target, key: string, req: Request, _s: Stored, privateOnly: boolean): Promise<Omit<Completion, 'latencyMs'>> {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      'HTTP-Referer': PARTNERS_URL,
      'X-Title': 'DeerSystems Partners',
    },
    body: JSON.stringify({
      model: target.model,
      messages: [
        { role: 'system', content: req.system },
        {
          role: 'user',
          content: req.files?.length
            ? [
                { type: 'text', text: req.prompt },
                ...req.files.map((f) =>
                  f.mimeType.startsWith('image/')
                    ? { type: 'image_url', image_url: { url: `data:${f.mimeType};base64,${f.data.toString('base64')}` } }
                    : { type: 'file', file: { filename: f.name, file_data: `data:${f.mimeType};base64,${f.data.toString('base64')}` } },
                ),
              ]
            : req.prompt,
        },
      ],
      // Los modelos Claude recientes (Sonnet 5.5, Opus 5.5…) rechazan cambiar la temperatura: va la de por defecto.
      ...(/^anthropic\//.test(target.model) ? {} : { temperature: 0.2 }),
      max_tokens: req.maxOutputTokens ?? 16384,
      usage: { include: true },
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      ...(privateOnly ? { provider: { data_collection: 'deny' } } : {}),
    }),
    signal: AbortSignal.timeout(300_000),
  });
  const data = (await r.json().catch(() => ({}))) as {
    error?: { message?: string };
    model?: string;
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  };
  if (!r.ok || data.error) {
    const hint =
      privateOnly && /no endpoints|data policy|guardrail/i.test(data.error?.message ?? '')
        ? ' Ningún proveedor de este modelo cumple "solo proveedores privados".'
        : '';
    throw new AiError(`OpenRouter ${r.status}: ${data.error?.message ?? 'error desconocido'}.${hint}`);
  }
  const text = data.choices?.[0]?.message?.content ?? '';
  if (!text) throw new AiError(`OpenRouter no devolvió texto (${data.choices?.[0]?.finish_reason ?? 'sin respuesta'}).`);
  return {
    text,
    provider: 'openrouter',
    model: target.model,
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
    costUsd: data.usage?.cost ?? 0,
    truncated: data.choices?.[0]?.finish_reason === 'length',
  };
}

/** Llama a un modelo concreto y registra el consumo, salga bien o mal. */
async function callTarget(target: Target, req: Request, s: Stored, privateOnly: boolean): Promise<Completion> {
  const started = Date.now();
  const log = (c: Partial<Completion>, error: string | null) =>
    logUsage({
      provider: target.provider,
      model: target.model,
      purpose: req.purpose,
      input_tokens: c.inputTokens ?? 0,
      output_tokens: c.outputTokens ?? 0,
      cost_usd: c.costUsd ?? 0,
      latency_ms: Date.now() - started,
      ok: !error,
      error,
    });
  const key = apiKey(target.provider, s);
  if (!key) {
    const message = `Falta la clave de ${target.provider === 'gemini' ? 'Gemini' : 'OpenRouter'}.`;
    log({}, message);
    throw new AiError(message);
  }
  try {
    const result = await (target.provider === 'gemini' ? callGemini : callOpenRouter)(target, key, req, s, privateOnly);
    log(result, null);
    return { ...result, latencyMs: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? (err.name === 'TimeoutError' ? 'Tiempo de espera agotado.' : err.message) : String(err);
    log({}, message.slice(0, 500));
    throw new AiError(message);
  }
}

// ───────── Instrucciones propias por tarea ─────────

/**
 * Cada tarea de la IA tiene su prompt en el código; aquí guardas instrucciones adicionales que se suman al final del
 * prompt de sistema (p. ej. «las reuniones de avance duran 30 minutos»). Se ajustan desde Configuración, a mano o
 * pidiéndole a la IA el cambio.
 */
export const PROMPT_TASKS = {
  plan: { label: 'Plan de trabajo al aprobar una propuesta', hint: 'Fases, tareas, fechas, reuniones de avance y alcance.', purposes: ['propuesta', 'propuesta-opciones'] },
  ajuste: { label: 'Ajustes del plan con IA', hint: '«Corre una semana todo», «reprograma las reuniones»…', purposes: ['ajuste del plan', 'ajuste del plan del proyecto'] },
  pagos: { label: 'Plan de pagos', hint: 'Cuotas, porcentajes y fechas de pago.', purposes: ['pagos'] },
  avance: { label: 'Avance del día', hint: 'El texto del avance que se publica al cliente.', purposes: ['avance'] },
  reunion: { label: 'Resumen de reuniones', hint: 'Resumen, acuerdos y tareas a partir de la transcripción.', purposes: ['reunion'] },
  correo: { label: 'Correo con la propuesta tras la llamada', hint: 'El mensaje que acompaña el enlace de la propuesta.', purposes: ['propuesta-correo'] },
  correos: { label: 'Correos a clientes con IA', hint: 'Cómo escribe los correos (accesos, cronogramas, avisos) desde la pestaña «Correos» de cada cliente.', purposes: ['correo-cliente'] },
  cliente: { label: 'Pregúntale a la IA sobre un cliente', hint: 'Cómo responde sobre el estado, las reuniones y los pendientes de un cliente.', purposes: ['cliente'] },
} as const;
export type PromptTask = keyof typeof PROMPT_TASKS;
export const isPromptTask = (v: unknown): v is PromptTask => typeof v === 'string' && v in PROMPT_TASKS;

const taskOf = (purpose: string): PromptTask | null =>
  (Object.keys(PROMPT_TASKS) as PromptTask[]).find((k) => (PROMPT_TASKS[k].purposes as readonly string[]).includes(purpose)) ?? null;

export const instructions = (): Partial<Record<PromptTask, string>> => getSetting<Partial<Record<PromptTask, string>>>('ai_instructions') ?? {};

export function saveInstructions(task: PromptTask, text: string): void {
  setSetting('ai_instructions', { ...instructions(), [task]: text.trim().slice(0, 6000) });
}

/** El último prompt que se usó en cada tarea: para que la IA sepa qué está ajustando al reescribir las instrucciones. */
export const lastPrompt = (task: PromptTask): { system: string; prompt: string; at: string } | null => getSetting(`ai_prompt_last:${task}`);

function withInstructions(req: Request): Request {
  const task = taskOf(req.purpose);
  if (!task) return req;
  try {
    setSetting(`ai_prompt_last:${task}`, { system: req.system.slice(0, 8000), prompt: req.prompt.slice(0, 12_000), at: new Date().toISOString() });
  } catch {
    // Guardar la muestra es opcional: nunca debe frenar la llamada.
  }
  const extra = instructions()[task]?.trim();
  return extra ? { ...req, system: `${req.system}\n\nINSTRUCCIONES ADICIONALES DEL RESPONSABLE (tienen prioridad sobre las anteriores si chocan):\n${extra}` } : req;
}

/** Usa el modelo principal y, si falla, el de respaldo. */
export async function complete(raw: Request): Promise<Completion> {
  const req = withInstructions(raw);
  const s = stored();
  const route = s.profiles[req.profile];
  try {
    return await callTarget(route.primary, req, s, route.privateOnly);
  } catch (err) {
    if (!route.fallback) throw err;
    console.warn(`IA principal falló (${(err as Error).message}); probando el respaldo.`);
    try {
      const result = await callTarget(route.fallback, req, s, route.privateOnly);
      return { ...result, fallbackReason: `${route.primary.model}: ${(err as Error).message}`.slice(0, 300) };
    } catch (fallbackErr) {
      throw new AiError(
        `Principal (${route.primary.model}): ${(err as Error).message} · Respaldo (${route.fallback.model}): ${(fallbackErr as Error).message}`,
      );
    }
  }
}

/** Pide JSON y lo interpreta, tolerando que el modelo lo envuelva en ```json. */
export async function completeJson<T>(req: Omit<Request, 'json'>): Promise<{ data: T; completion: Completion }> {
  const completion = await complete({ ...req, json: true });
  const raw = completion.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  const start = raw.search(/[[{]/);
  try {
    return { data: JSON.parse(start > 0 ? raw.slice(start) : raw) as T, completion };
  } catch {
    throw new AiError(`El modelo ${completion.model} no devolvió un JSON válido. Prueba otro modelo.`);
  }
}

/**
 * Prueba de conexión: un mensaje mínimo al modelo indicado (aunque aún no esté guardado),
 * con la regla de privacidad del perfil, o la que llegue del panel.
 */
export async function testConnection(profile: Profile, target?: Target, privateOnly?: boolean) {
  const s = stored();
  const route = s.profiles[profile];
  const c = await callTarget(
    target ?? route.primary,
    {
      profile,
      purpose: 'prueba',
      system: 'Responde únicamente con JSON.',
      prompt: 'Devuelve exactamente {"ok": true, "saludo": "<un saludo corto en español>"}',
      json: true,
      maxOutputTokens: 512,
    },
    s,
    privateOnly ?? route.privateOnly,
  );
  return { ...c, text: c.text.slice(0, 300) };
}

export interface ModelInfo {
  id: string;
  name: string;
  context: number | null;
  free: boolean;
  /** USD por millón de tokens, si el proveedor lo informa. */
  price: Price | null;
  jsonMode: boolean;
}

/** Modelos disponibles para el selector del panel. */
export async function listModels(provider: Provider): Promise<ModelInfo[]> {
  if (provider === 'openrouter') {
    const r = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new AiError(`OpenRouter ${r.status} al listar modelos.`);
    const { data } = (await r.json()) as {
      data: {
        id: string;
        name: string;
        context_length?: number;
        pricing?: { prompt?: string; completion?: string };
        supported_parameters?: string[];
        architecture?: { output_modalities?: string[] };
      }[];
    };
    return data
      .filter((m) => (m.architecture?.output_modalities ?? ['text']).includes('text'))
      .map((m) => {
        const input = Number(m.pricing?.prompt ?? NaN) * 1e6;
        const output = Number(m.pricing?.completion ?? NaN) * 1e6;
        return {
          id: m.id,
          name: m.name,
          context: m.context_length ?? null,
          free: m.id.endsWith(':free') || (input === 0 && output === 0),
          price: Number.isFinite(input) && Number.isFinite(output) ? { input, output } : null,
          jsonMode: (m.supported_parameters ?? []).some((p) => p === 'response_format' || p === 'structured_outputs'),
        };
      })
      .sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
  }

  const key = apiKey('gemini');
  if (!key) throw new AiError('Guarda primero la clave de Gemini para ver sus modelos.');
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { 'x-goog-api-key': key },
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await r.json().catch(() => ({}))) as {
    error?: { message?: string };
    models?: { name: string; displayName: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[];
  };
  if (!r.ok) throw new AiError(`Gemini ${r.status}: ${data.error?.message ?? 'no se pudieron listar los modelos'}`);
  const prices = stored().prices;
  return (data.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/i.test(m.name))
    .map((m) => {
      const id = m.name.replace(/^models\//, '');
      return { id, name: m.displayName, context: m.inputTokenLimit ?? null, free: false, price: prices[id] ?? null, jsonMode: true };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Saldo y límites de la clave de OpenRouter (Gemini no expone consumo por API). */
export async function openRouterKeyInfo() {
  const key = apiKey('openrouter');
  if (!key) return null;
  const r = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!r?.ok) return { error: `No se pudo consultar la clave (${r?.status ?? 'sin conexión'}).` };
  const { data } = (await r.json()) as {
    data: { label?: string; usage?: number; limit?: number | null; limit_remaining?: number | null; is_free_tier?: boolean };
  };
  return {
    label: data.label ?? '',
    usageUsd: data.usage ?? 0,
    limitUsd: data.limit ?? null,
    remainingUsd: data.limit_remaining ?? null,
    // Sin haber comprado créditos: 50 peticiones diarias a modelos :free; con 10 USD o más, 1.000.
    freeTier: data.is_free_tier ?? null,
  };
}

export function budget() {
  return stored().monthlyBudgetUsd;
}

// ───────── Costo estimado antes de llamar a la IA ─────────

/** Precios de referencia (USD por millón de tokens) cuando el panel no tiene uno guardado. */
const KNOWN_PRICES: Record<string, Price> = {
  'anthropic/claude-sonnet-5.5': { input: 2, output: 10 },
  'anthropic/claude-opus-5.5': { input: 4, output: 20 },
  'anthropic/claude-haiku-5.5': { input: 0.1, output: 0.5 },
  'gemini-flash-latest': { input: 0.3, output: 2.5 },
};
let orPrices: { at: number; map: Map<string, Price> } | null = null;

async function priceOf(t: Target, s: Stored): Promise<Price | null> {
  if (s.prices[t.model]) return s.prices[t.model];
  if (t.provider === 'openrouter') {
    try {
      if (!orPrices || Date.now() - orPrices.at > 6 * 3_600_000) {
        const list = await listModels('openrouter');
        orPrices = { at: Date.now(), map: new Map(list.filter((m) => m.price).map((m) => [m.id, m.price!])) };
      }
      const p = orPrices.map.get(t.model);
      if (p) return p;
    } catch {
      // Sin conexión con OpenRouter: se usa la referencia.
    }
  }
  return KNOWN_PRICES[t.model] ?? (t.model.endsWith(':free') ? { input: 0, output: 0 } : null);
}

/** Tokens aproximados de un archivo: cada página de PDF va como texto e imagen; una imagen, unos 1.600. */
function fileTokens(f: AiFile): number {
  if (f.mimeType.startsWith('image/')) return 1600;
  const pages = (f.data.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length || Math.max(1, Math.round(f.data.length / 60_000));
  return pages * 2000;
}

/**
 * Cuánto costaría aproximadamente una llamada, con el modelo principal del perfil: tokens de entrada contados por
 * caracteres (unos 3,5 por token en español) y por archivos, y los de salida según la tarea (los modelos que razonan
 * gastan más). Es una estimación: el costo real queda en el consumo de IA.
 */
export async function estimateCost(req: Omit<Request, 'json'>, expectedOutput = 6000) {
  const s = stored();
  const t = s.profiles[req.profile].primary;
  const files = req.files ?? [];
  const inputTokens = Math.round((req.system.length + req.prompt.length) / 3.5) + files.reduce((n, f) => n + fileTokens(f), 0);
  const thinking = /^anthropic\/|gemini-(2\.5|3)|flash-latest|pro/i.test(t.model);
  const outputTokens = Math.round(expectedOutput * (thinking ? 1.6 : 1));
  const price = await priceOf(t, s);
  const costUsd = price ? (inputTokens * price.input + outputTokens * price.output) / 1e6 : null;
  return { provider: t.provider, model: t.model, inputTokens, outputTokens, files: files.length, costUsd, maxUsd: costUsd === null ? null : costUsd * 1.8 };
}

// ───────── Dictado: transcribir audio ─────────

/**
 * Transcribe un audio corto (el dictado de un ajuste) con Gemini, que entiende audio y cuesta fracciones de centavo
 * por minuto. Usa el modelo de Gemini del perfil «ajustes» si lo tiene, si no el de cualquier perfil, y si no
 * `gemini-flash-latest`. Necesita la clave de Gemini.
 */
/**
 * Modelos para dictar. Los de OpenRouter van al endpoint de transcripción (voz a texto puro: rápido y barato, aceptan
 * audio comprimido webm/mp4/ogg); los de Gemini, como audio dentro de un mensaje, sin razonamiento previo.
 * Precios de referencia (diciembre 2026), por hora de audio.
 */
export const DICTATION_MODELS: { target: Target; label: string; hint: string }[] = [
  { target: { provider: 'openrouter', model: 'openai/whisper-large-v3-turbo' }, label: 'Whisper Large V3 Turbo (recomendado)', hint: '≈ US$0,01–0,04 por hora · el más rápido' },
  { target: { provider: 'openrouter', model: 'openai/whisper-large-v3' }, label: 'Whisper Large V3', hint: '≈ US$0,03–0,11 por hora · un poco más preciso' },
  { target: { provider: 'openrouter', model: 'mistralai/voxtral-mini-transcribe-3-0' }, label: 'Voxtral Mini Transcribe 3', hint: '≈ US$0,21 por hora · muy bueno en español' },
  { target: { provider: 'openrouter', model: 'openai/gpt-4o-mini-transcribe' }, label: 'GPT-4o Mini Transcribe', hint: '≈ US$0,20 por hora (por tokens)' },
  { target: { provider: 'gemini', model: 'gemini-flash-lite-latest' }, label: 'Gemini Flash-Lite (clave de Gemini)', hint: '≈ US$0,10 por hora · sin razonamiento' },
  { target: { provider: 'gemini', model: 'gemini-flash-latest' }, label: 'Gemini Flash (clave de Gemini)', hint: '≈ US$0,25 por hora · sin razonamiento' },
];

/** El modelo de dictado: el elegido, o el recomendado según las claves que haya. */
function dictationTarget(s: Stored): Target {
  if (s.dictation && apiKey(s.dictation.provider, s)) return s.dictation;
  if (apiKey('openrouter', s)) return DICTATION_MODELS[0].target;
  return { provider: 'gemini', model: 'gemini-flash-lite-latest' };
}

/** Qué motor usa el dictado, para que el navegador grabe en el formato que conviene. */
export function dictationInfo(): { available: boolean; compressed: boolean; model: string } {
  const s = stored();
  const t = dictationTarget(s);
  return { available: !!apiKey(t.provider, s), compressed: t.provider === 'openrouter', model: t.model };
}

const AUDIO_FORMAT: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/flac': 'flac',
};

/** Frases que Whisper «oye» en el silencio (vienen de subtítulos de videos): si es todo lo que hay, no se dijo nada. */
const SILENCE_HALLUCINATIONS = /^(¡?gracias( por ver( el video)?)?[.!]*|subt[ií]tulos (realizados )?por la comunidad de amara\.org\.?|¡?suscr[ií]bete[^.]*[.!]*|amara\.org\.?|\.+|…)$/i;

const VOCAB = 'DeerSystems, Partners, cronograma, propuesta, cuenta de cobro, entregable, Gmail, Drive, WhatsApp, CRM.';

async function callStt(target: Target, key: string, audio: Buffer, mime: string, prev: string): Promise<Omit<Completion, 'latencyMs'>> {
  const r = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'HTTP-Referer': PARTNERS_URL, 'X-Title': 'DeerSystems Partners' },
    body: JSON.stringify({
      model: target.model,
      input_audio: { data: audio.toString('base64'), format: AUDIO_FORMAT[mime] ?? 'webm' },
      language: 'es',
      temperature: 0,
      // Lo dicho justo antes (para que siga la frase) y el vocabulario de la casa.
      prompt: `${VOCAB} ${prev}`.trim().slice(-600),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = (await r.json().catch(() => ({}))) as { text?: string; error?: { message?: string }; usage?: { cost?: number; input_tokens?: number; output_tokens?: number } };
  if (!r.ok || data.error) throw new AiError(`OpenRouter ${r.status}: ${data.error?.message ?? 'no se pudo transcribir'}.`);
  return {
    text: data.text ?? '',
    provider: 'openrouter',
    model: target.model,
    inputTokens: data.usage?.input_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
    costUsd: data.usage?.cost ?? 0,
    truncated: false,
  };
}

/**
 * Dictado: el audio de un tramo (el navegador manda cada pausa por separado mientras la persona habla).
 * `prev` es lo ya transcrito, para que el tramo siga la frase. Si el modelo de OpenRouter falla, prueba con Gemini.
 */
export async function transcribe(audio: Buffer, mimeType: string, prev = ''): Promise<{ text: string; model: string; costUsd: number; latencyMs: number }> {
  const s = stored();
  const target = dictationTarget(s);
  const gemini: Target = target.provider === 'gemini' ? target : { provider: 'gemini', model: 'gemini-flash-lite-latest' };
  const attempts = target.provider === 'openrouter' ? [target, ...(apiKey('gemini', s) ? [gemini] : [])] : [gemini];
  if (!apiKey(attempts[0].provider, s)) throw new AiError('Para dictar con IA, guarda la clave de OpenRouter o de Gemini en Configuración → IA.');
  let last: unknown = null;
  for (const t of attempts) {
    const started = Date.now();
    const log = (c: Partial<Completion>, error: string | null) =>
      logUsage({ provider: t.provider, model: t.model, purpose: 'dictado', input_tokens: c.inputTokens ?? 0, output_tokens: c.outputTokens ?? 0, cost_usd: c.costUsd ?? 0, latency_ms: Date.now() - started, ok: !error, error });
    try {
      let c: Omit<Completion, 'latencyMs'>;
      if (t.provider === 'openrouter') {
        c = await callStt(t, apiKey('openrouter', s)!, audio, mimeType, prev);
        log(c, null);
      } else {
        const r = await callTarget(
          t,
          {
            profile: 'ajustes',
            purpose: 'dictado',
            system: 'Eres un transcriptor. Escribe exactamente lo que dice la persona en el audio, en español, con puntuación correcta. Devuelve solo el texto transcrito, sin comillas, sin comentarios ni encabezados. Si no se entiende nada, devuelve una cadena vacía.',
            prompt: prev ? `Transcribe este audio. Es la continuación de: «${prev.slice(-300)}». Devuelve solo lo nuevo.` : 'Transcribe este audio.',
            files: [{ name: 'dictado', mimeType, data: audio }],
            maxOutputTokens: 1024,
            noThinking: true,
          },
          s,
          false,
        );
        c = r;
      }
      const text = c.text.trim().replace(/^["«]|["»]$/g, '');
      return { text: SILENCE_HALLUCINATIONS.test(text) ? '' : text, model: c.model, costUsd: c.costUsd, latencyMs: Date.now() - started };
    } catch (err) {
      if (t.provider === 'openrouter') log({}, (err as Error).message.slice(0, 500));
      last = err;
    }
  }
  throw last instanceof AiError ? last : new AiError((last as Error)?.message ?? 'No se pudo transcribir.');
}
