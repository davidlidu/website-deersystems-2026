import { useEffect, useRef, useState } from 'react';

/**
 * Dictar en vez de escribir: usa el reconocimiento de voz del navegador (Web Speech API), gratis y sin pasar por
 * Partners. Funciona en Chrome, Edge y Safari (Mac, iPhone y iPad). Lo dictado se agrega al texto al terminar cada
 * frase; mientras hablas, se ve lo que va entendiendo.
 */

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

const SpeechRecognition = (): (new () => Recognition) | null => {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

/** Junta lo que ya estaba escrito con lo dictado. */
export const appendDictation = (current: string, said: string) => {
  const t = said.trim();
  if (!t) return current;
  const sentence = t.charAt(0).toUpperCase() + t.slice(1);
  const base = current.trimEnd();
  return base ? `${base}${/[.!?:]$/.test(base) ? '' : '.'} ${sentence}` : sentence;
};

const ERRORS: Record<string, string> = {
  'not-allowed': 'Permite el micrófono para este sitio en el navegador y vuelve a intentarlo.',
  'service-not-allowed': 'Permite el micrófono para este sitio en el navegador y vuelve a intentarlo.',
  'no-speech': 'No se escuchó nada. Vuelve a intentarlo.',
  'audio-capture': 'No se encontró un micrófono.',
  network: 'El dictado necesita conexión a internet.',
};

export function Dictate({ onText, disabled }: { onText: (said: string) => void; disabled?: boolean }) {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const Ctor = SpeechRecognition();

  useEffect(() => () => rec.current?.stop(), []);

  if (!Ctor) {
    return (
      <span className="dictate dictate--off" title="Este navegador no permite dictar aquí. Usa Chrome o Safari, o el micrófono del teclado de tu celular o tablet.">
        🎙 Dictado no disponible en este navegador
      </span>
    );
  }

  const start = () => {
    setError(null);
    const r = new Ctor();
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
      if (e.error !== 'aborted') setError(ERRORS[e.error] ?? `No se pudo dictar (${e.error}).`);
    };
    r.onend = () => {
      setListening(false);
      setInterim('');
    };
    rec.current = r;
    try {
      r.start();
      setListening(true);
    } catch {
      setError('No se pudo iniciar el dictado.');
    }
  };

  return (
    <span className="dictate">
      <button
        type="button"
        className={`btn btn--outline btn--xs${listening ? ' is-recording' : ''}`}
        disabled={disabled}
        onClick={() => (listening ? rec.current?.stop() : start())}
        title={listening ? 'Terminar el dictado' : 'Dictar en vez de escribir'}
      >
        {listening ? '■ Detener' : '🎙 Dictar'}
      </button>
      {listening && <small className="dictate__live">{interim || 'Te escucho…'}</small>}
      {error && <small className="dictate__error">{error}</small>}
    </span>
  );
}
