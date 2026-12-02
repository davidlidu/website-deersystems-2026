import { useEffect, useRef, useState } from 'react';

/**
 * Dictar en vez de escribir. Graba el audio en el navegador (WAV) y Partners lo transcribe con Gemini (fracciones de
 * centavo por minuto): funciona igual en Chrome, Safari, iPhone, iPad y en la app instalada. Si la transcripción con
 * IA no está disponible (sin clave de Gemini), usa el reconocimiento de voz del navegador (Web Speech API).
 */

const MAX_SECONDS = 180;
const RATE = 16_000;

/** Junta lo que ya estaba escrito con lo dictado. */
export const appendDictation = (current: string, said: string) => {
  const t = said.trim();
  if (!t) return current;
  const sentence = t.charAt(0).toUpperCase() + t.slice(1);
  const base = current.trimEnd();
  return base ? `${base}${/[.!?:]$/.test(base) ? '' : '.'} ${sentence}` : sentence;
};

// ───────── Grabación en WAV (16 kHz, mono, 16 bits) ─────────

interface Recorder {
  stop(): Promise<Blob>;
  cancel(): void;
}

async function startRecording(): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor está obsoleto pero funciona en todos los navegadores (también Safari en iOS).
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  source.connect(node);
  node.connect(ctx.destination);
  const close = () => {
    node.disconnect();
    source.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  return {
    cancel: close,
    async stop() {
      close();
      return wav(chunks, ctx.sampleRate);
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
  network: 'El dictado del navegador no se pudo conectar. Guarda la clave de Gemini en Configuración → IA para dictar con IA.',
};

/** Una vez que el servidor dice que no hay clave de Gemini, se usa el dictado del navegador en esta sesión. */
let serverUnavailable = false;

export function Dictate({ onText, disabled }: { onText: (said: string) => void; disabled?: boolean }) {
  const [mode, setMode] = useState<'idle' | 'recording' | 'transcribing' | 'browser'>('idle');
  const [seconds, setSeconds] = useState(0);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recorder | null>(null);
  const speech = useRef<Recognition | null>(null);
  const timer = useRef<number | null>(null);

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
        if (res.isFinal) onText(res[0].transcript);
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

  const start = async () => {
    setError(null);
    if (serverUnavailable || !canRecord) return startBrowser();
    try {
      rec.current = await startRecording();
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
    setMode('transcribing');
    try {
      const audio = await r.stop();
      const res = await fetch('/api/ai/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio });
      const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      if (res.status === 503) {
        // Sin clave de Gemini: de aquí en adelante, el dictado del navegador.
        serverUnavailable = true;
        setMode('idle');
        setError(`${body.error ?? 'La transcripción con IA no está disponible.'} Vuelve a tocar «Dictar» para usar el dictado del navegador.`);
        return;
      }
      if (!res.ok) throw new Error(body.error ?? `Error ${res.status}`);
      if (body.text?.trim()) onText(body.text);
      else setError('No se entendió el audio. Vuelve a intentarlo más cerca del micrófono.');
      setMode('idle');
    } catch (err) {
      setMode('idle');
      setError(`No se pudo transcribir: ${(err as Error).message}`);
    }
  };

  const busy = mode === 'transcribing';
  const active = mode === 'recording' || mode === 'browser';
  const mmss = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

  return (
    <span className="dictate">
      <button
        type="button"
        className={`btn btn--outline btn--xs${active ? ' is-recording' : ''}`}
        disabled={disabled || busy}
        onClick={() => (mode === 'recording' ? void finish() : mode === 'browser' ? speech.current?.stop() : void start())}
        title={active ? 'Terminar y transcribir' : 'Dictar en vez de escribir'}
      >
        {busy ? 'Transcribiendo…' : active ? '■ Terminar' : '🎙 Dictar'}
      </button>
      {mode === 'recording' && <small className="dictate__live">● Grabando {mmss} · habla y toca «Terminar» al acabar</small>}
      {mode === 'browser' && <small className="dictate__live">{interim || 'Te escucho…'}</small>}
      {error && <small className="dictate__error">{error}</small>}
    </span>
  );
}
