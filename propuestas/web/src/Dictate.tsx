import { useEffect, useRef, useState } from 'react';

/**
 * Dictar en vez de escribir. Graba en el navegador y manda cada tramo a Partners apenas haces una pausa, así el texto
 * va apareciendo mientras hablas y al tocar «Terminar» solo falta el último tramo. Con OpenRouter el audio va
 * comprimido (webm/opus o mp4) a un modelo de voz a texto (Whisper); con Gemini, en WAV. Si no hay clave de IA, usa
 * el reconocimiento de voz del navegador (Web Speech API).
 */

const MAX_SECONDS = 600;
const RATE = 16_000;
/** Un tramo se corta en la primera pausa después de este tiempo… */
const MIN_SEGMENT_MS = 2_500;
/** …o a la fuerza al llegar a este (si la persona no hace pausas). */
const MAX_SEGMENT_MS = 20_000;
/** Silencio que cuenta como pausa. */
const PAUSE_MS = 600;
/** Volumen (RMS) desde el que se considera que hay voz. */
const VOICE_RMS = 0.012;

/** Junta lo que ya estaba escrito con lo dictado. */
export const appendDictation = (current: string, said: string) => {
  const t = said.trim();
  if (!t) return current;
  const sentence = t.charAt(0).toUpperCase() + t.slice(1);
  const base = current.trimEnd();
  return base ? `${base}${/[.!?:,;]$/.test(base) ? '' : '.'} ${sentence}` : sentence;
};

// ───────── Grabación por tramos ─────────

interface Recorder {
  /** Termina: devuelve el último tramo (null si no tenía voz). */
  stop(): Promise<Blob | null>;
  cancel(): void;
}

const COMPRESSED = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'];
const compressedType = () => (typeof MediaRecorder === 'undefined' ? null : (COMPRESSED.find((t) => MediaRecorder.isTypeSupported(t)) ?? null));

/**
 * Graba y entrega un tramo en cada pausa (o cada 20 s). Los tramos sin voz se descartan: no se paga por silencio y
 * el modelo no «inventa» frases. `compressed` usa MediaRecorder (mucho más liviano); si no, WAV a 16 kHz.
 */
async function startRecording(compressed: boolean, onSegment: (b: Blob) => void, onLevel: (rms: number) => void): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);

  const type = compressed ? compressedType() : null;
  let segStart = Date.now();
  let lastVoice = 0;
  let voiced = false;

  // Comprimido: un MediaRecorder por tramo (cada archivo queda completo y se puede transcribir solo).
  let rec: MediaRecorder | null = null;
  let parts: Blob[] = [];
  const newRecorder = () => {
    parts = [];
    rec = new MediaRecorder(stream, { mimeType: type!, audioBitsPerSecond: 24_000 });
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    rec.start();
  };
  const closeRecorder = () =>
    new Promise<Blob>((ok) => {
      const r = rec!;
      const mine = parts;
      r.onstop = () => ok(new Blob(mine, { type: type!.split(';')[0] }));
      r.stop();
    });

  // WAV: muestras crudas (ScriptProcessor funciona en todos los navegadores, también Safari en iOS).
  let node: ScriptProcessorNode | null = null;
  let chunks: Float32Array[] = [];
  if (type) newRecorder();
  else {
    node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(node);
    node.connect(ctx.destination);
  }

  const cut = async (): Promise<Blob | null> => {
    const had = voiced;
    voiced = false;
    segStart = Date.now();
    if (type) {
      const blob = await closeRecorder();
      return had ? blob : null;
    }
    const taken = chunks;
    chunks = [];
    return had ? wav(taken, ctx.sampleRate) : null;
  };

  const buf = new Float32Array(analyser.fftSize);
  let cutting = false;
  const timer = window.setInterval(async () => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    onLevel(rms);
    const now = Date.now();
    if (rms > VOICE_RMS) {
      voiced = true;
      lastVoice = now;
    }
    const age = now - segStart;
    const paused = voiced && now - lastVoice > PAUSE_MS && age > MIN_SEGMENT_MS;
    if (!cutting && (paused || age > MAX_SEGMENT_MS)) {
      cutting = true;
      const blob = await cut();
      if (type) newRecorder();
      cutting = false;
      if (blob) onSegment(blob);
    }
  }, 100);

  const close = () => {
    window.clearInterval(timer);
    node?.disconnect();
    source.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  return {
    cancel: () => {
      if (rec && rec.state !== 'inactive') rec.stop();
      close();
    },
    async stop() {
      window.clearInterval(timer);
      const blob = await cut();
      close();
      return blob;
    },
  };
}

function wav(chunks: Float32Array[], rate: number): Blob {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Float32Array(length);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  // A 16 kHz: el audio pesa poco y alcanza para la voz.
  const ratio = rate / RATE;
  const samples = Math.floor(all.length / ratio);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (o: number, s: string) => [...s].forEach((ch, i) => view.setUint8(o + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const v = Math.max(-1, Math.min(1, all[Math.floor(i * ratio)]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

// ───────── Reconocimiento del navegador (respaldo) ─────────

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}

const BrowserSpeech = (): (new () => Recognition) | null => {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const SPEECH_ERRORS: Record<string, string> = {
  'not-allowed': 'Permite el micrófono para este sitio y vuelve a intentarlo.',
  'service-not-allowed': 'Permite el micrófono para este sitio y vuelve a intentarlo.',
  'no-speech': 'No se escuchó nada. Vuelve a intentarlo.',
  'audio-capture': 'No se encontró un micrófono.',
  network: 'El dictado del navegador no se pudo conectar. Guarda la clave de OpenRouter o de Gemini en Configuración → IA para dictar con IA.',
};

/** Una vez que el servidor dice que no hay clave de IA, se usa el dictado del navegador en esta sesión. */
let serverUnavailable = false;
/** Qué motor hay en el servidor (se pregunta una vez). */
let engine: Promise<{ available: boolean; compressed: boolean }> | null = null;
const getEngine = () =>
  (engine ??= fetch('/api/ai/transcribe')
    .then((r) => (r.ok ? r.json() : { available: false, compressed: false }))
    .catch(() => ({ available: true, compressed: false })));

export function Dictate({ onText, disabled }: { onText: (said: string) => void; disabled?: boolean }) {
  const [mode, setMode] = useState<'idle' | 'recording' | 'finishing' | 'browser'>('idle');
  const [seconds, setSeconds] = useState(0);
  const [pending, setPending] = useState(0);
  const [level, setLevel] = useState(0);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recorder | null>(null);
  const speech = useRef<Recognition | null>(null);
  const timer = useRef<number | null>(null);
  /** Los tramos se transcriben en orden, uno tras otro, y cada uno recibe lo anterior como contexto. */
  const chain = useRef<Promise<void>>(Promise.resolve());
  const said = useRef('');
  const textCb = useRef(onText);
  textCb.current = onText;

  useEffect(
    () => () => {
      rec.current?.cancel();
      speech.current?.stop();
      if (timer.current) window.clearInterval(timer.current);
    },
    [],
  );

  const canRecord = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  const Speech = BrowserSpeech();

  const startBrowser = () => {
    if (!Speech) {
      setError('Este navegador no permite dictar. Usa el micrófono del teclado de tu celular o tablet.');
      return;
    }
    const r = new Speech();
    r.lang = 'es-CO';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let partial = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) textCb.current(res[0].transcript);
        else partial += res[0].transcript;
      }
      setInterim(partial);
    };
    r.onerror = (e) => {
      if (e.error !== 'aborted') setError(SPEECH_ERRORS[e.error] ?? `No se pudo dictar (${e.error}).`);
    };
    r.onend = () => {
      setMode('idle');
      setInterim('');
    };
    speech.current = r;
    try {
      r.start();
      setMode('browser');
    } catch {
      setError('No se pudo iniciar el dictado.');
    }
  };

  /** Manda un tramo a transcribir (en cola, para conservar el orden). */
  const send = (audio: Blob) => {
    setPending((n) => n + 1);
    chain.current = chain.current.then(async () => {
      try {
        const res = await fetch(`/api/ai/transcribe?prev=${encodeURIComponent(said.current.slice(-300))}`, { method: 'POST', headers: { 'Content-Type': audio.type || 'audio/wav' }, body: audio });
        const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
        if (res.status === 503) {
          serverUnavailable = true;
          setError(`${body.error ?? 'La transcripción con IA no está disponible.'} Vuelve a tocar «Dictar» para usar el dictado del navegador.`);
          return;
        }
        if (!res.ok) throw new Error(body.error ?? `Error ${res.status}`);
        const t = body.text?.trim();
        if (t) {
          said.current = `${said.current} ${t}`.trim();
          textCb.current(t);
        }
      } catch (err) {
        setError(`No se pudo transcribir un tramo: ${(err as Error).message}`);
      } finally {
        setPending((n) => n - 1);
      }
    });
  };

  const start = async () => {
    setError(null);
    if (serverUnavailable || !canRecord) return startBrowser();
    const info = await getEngine();
    if (!info.available) {
      serverUnavailable = true;
      return startBrowser();
    }
    said.current = '';
    try {
      rec.current = await startRecording(info.compressed, send, setLevel);
    } catch {
      setError('No se pudo usar el micrófono: permítelo para este sitio en el navegador.');
      return;
    }
    setSeconds(0);
    setMode('recording');
    timer.current = window.setInterval(() => {
      setSeconds((s) => {
        if (s + 1 >= MAX_SECONDS) void finish();
        return s + 1;
      });
    }, 1000);
  };

  const finish = async () => {
    if (timer.current) window.clearInterval(timer.current);
    timer.current = null;
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setMode('finishing');
    const last = await r.stop();
    if (last) send(last);
    await chain.current;
    setLevel(0);
    setMode('idle');
  };

  const active = mode === 'recording' || mode === 'browser';
  const mmss = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return (
    <span className="dictate">
      <button
        type="button"
        className={`btn btn--outline btn--xs${active ? ' is-recording' : ''}`}
        disabled={disabled || mode === 'finishing'}
        onClick={() => (mode === 'recording' ? void finish() : mode === 'browser' ? speech.current?.stop() : void start())}
        title={active ? 'Terminar' : 'Dictar en vez de escribir'}
      >
        {mode === 'finishing' ? 'Terminando…' : active ? '■ Terminar' : '🎙 Dictar'}
      </button>
      {mode === 'recording' && (
        <small className="dictate__live">
          <span className="dictate__level" style={{ ['--lvl' as string]: Math.min(1, level * 12).toFixed(2) }} aria-hidden="true" />● {mmss} · el texto aparece en cada pausa
          {pending > 0 ? ' · transcribiendo…' : ''}
        </small>
      )}
      {mode === 'finishing' && <small className="dictate__live">Transcribiendo lo último…</small>}
      {mode === 'browser' && <small className="dictate__live">{interim || 'Te escucho…'}</small>}
      {error && <small className="dictate__error">{error}</small>}
    </span>
  );
}
