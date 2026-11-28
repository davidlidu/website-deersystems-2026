import { unzipSync, strFromU8 } from 'fflate';
import type { AiFile } from '../ai.ts';

/**
 * Los adjuntos de un correo, listos para la IA: los PDF y las imágenes se mandan tal cual (el modelo los lee), y de
 * Word, Excel, PowerPoint y los archivos de texto se saca el texto aquí. Lo que no se puede leer queda anotado.
 */

export interface AttachmentInfo {
  name: string;
  mimeType: string;
  size: number;
}

export interface ForAi {
  texts: { name: string; text: string }[];
  files: AiFile[];
  read: string[];
  skipped: { name: string; reason: string }[];
}

const MAX_ATTACHMENTS = 8;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_FILES_TOTAL = 18 * 1024 * 1024;
const MAX_TEXT = 20_000;
const IMAGE = /^image\/(png|jpe?g|webp|gif)$/;

const ext = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';

const xmlText = (xml: string) =>
  xml
    .replace(/<\/(w:p|a:p|row)>/g, '\n')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Texto de un .docx, .pptx o .xlsx (son ZIP con XML adentro). */
export function officeText(name: string, data: Uint8Array): string {
  const kind = ext(name);
  const files = unzipSync(data, {
    filter: (f) =>
      (kind === 'docx' && /^word\/(document|header\d*|footer\d*)\.xml$/.test(f.name)) ||
      (kind === 'pptx' && /^ppt\/slides\/slide\d+\.xml$/.test(f.name)) ||
      (kind === 'xlsx' && (f.name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name))),
  });
  if (kind === 'docx') return xmlText(strFromU8(files['word/document.xml'] ?? new Uint8Array()));
  if (kind === 'pptx') {
    return Object.keys(files)
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1]))
      .map((k, i) => `Diapositiva ${i + 1}:\n${xmlText(strFromU8(files[k]))}`)
      .join('\n\n');
  }
  // Excel: cada fila en una línea, con las celdas separadas por « | ».
  const shared = [...strFromU8(files['xl/sharedStrings.xml'] ?? new Uint8Array()).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1]));
  return Object.keys(files)
    .filter((k) => k.startsWith('xl/worksheets/'))
    .sort()
    .map((k, i) => {
      const rows = [...strFromU8(files[k]).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
        [...row[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
          .map((c) => {
            const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1] ?? xmlText(/<is>([\s\S]*?)<\/is>/.exec(c[2] ?? '')?.[1] ?? '');
            return /t="s"/.test(c[1]) ? (shared[Number(v)] ?? '') : xmlText(v);
          })
          .filter(Boolean)
          .join(' | '),
      );
      return `Hoja ${i + 1}:\n${rows.filter(Boolean).join('\n')}`;
    })
    .join('\n\n');
}

const htmlText = (h: string) => xmlText(h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n'));

/** Prepara los adjuntos para la IA. `download` baja cada uno (se llama solo para los que se pueden leer). */
export async function attachmentsForAi(list: AttachmentInfo[], download: (i: number) => Promise<Buffer>): Promise<ForAi> {
  const out: ForAi = { texts: [], files: [], read: [], skipped: [] };
  let filesBytes = 0;
  for (const [i, a] of list.entries()) {
    const kind = ext(a.name);
    // Logos e íconos de la firma del correo: no aportan nada.
    if (IMAGE.test(a.mimeType) && a.size > 0 && a.size < 15_000) continue;
    if (out.read.length >= MAX_ATTACHMENTS) {
      out.skipped.push({ name: a.name, reason: 'demasiados adjuntos' });
      continue;
    }
    const asFile = a.mimeType === 'application/pdf' || kind === 'pdf' || IMAGE.test(a.mimeType);
    const asOffice = ['docx', 'xlsx', 'pptx'].includes(kind);
    const asText = /^text\//.test(a.mimeType) || ['txt', 'csv', 'md', 'json', 'html', 'htm'].includes(kind);
    if (!asFile && !asOffice && !asText) {
      out.skipped.push({ name: a.name, reason: ['doc', 'xls', 'ppt'].includes(kind) ? 'formato antiguo de Office: guárdalo como .docx/.xlsx' : 'formato que la IA no lee' });
      continue;
    }
    if (a.size > MAX_FILE || (asFile && filesBytes + a.size > MAX_FILES_TOTAL)) {
      out.skipped.push({ name: a.name, reason: 'muy pesado' });
      continue;
    }
    try {
      const data = await download(i);
      if (asFile) {
        filesBytes += data.length;
        out.files.push({ name: a.name, mimeType: kind === 'pdf' ? 'application/pdf' : a.mimeType, data });
      } else {
        const raw = asOffice ? officeText(a.name, data) : /html?$/.test(kind) || a.mimeType === 'text/html' ? htmlText(data.toString('utf8')) : data.toString('utf8');
        const text = raw.trim().slice(0, MAX_TEXT);
        if (!text) {
          out.skipped.push({ name: a.name, reason: 'no tiene texto' });
          continue;
        }
        out.texts.push({ name: a.name, text });
      }
      out.read.push(a.name);
    } catch (err) {
      out.skipped.push({ name: a.name, reason: `no se pudo leer (${(err as Error).message.slice(0, 80)})` });
    }
  }
  return out;
}
