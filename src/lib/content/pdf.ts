/**
 * PDF con `unpdf` (build serverless de pdf.js: sin canvas ni workers nativos).
 * El texto de pdf.js llega en líneas; se reagrupan en párrafos con una heurística simple.
 */
import { extractText, getDocumentProxy, getMeta } from "unpdf";
import { normalizeParagraphs, normalizeWs } from "./text";

export function looksLikePdf(body: Uint8Array): boolean {
  // %PDF- puede ir precedido de basura (hasta 1024 bytes según la spec).
  const head = new TextDecoder("latin1").decode(body.subarray(0, 1024));
  return head.includes("%PDF-");
}

const SENTENCE_END = /[.!?…:;"”)]$/;

export function linesToParagraphs(raw: string): string {
  const paragraphs: string[] = [];
  let cur = "";
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = normalizeWs(lineRaw);
    if (!line) {
      if (cur) paragraphs.push(cur);
      cur = "";
      continue;
    }
    cur = cur ? `${cur} ${line}` : line;
    if (SENTENCE_END.test(line) && cur.length >= 400) {
      paragraphs.push(cur);
      cur = "";
    }
  }
  if (cur) paragraphs.push(cur);
  return normalizeParagraphs(paragraphs);
}

// La fecha de creación del PDF no es la de publicación: no se usa.
export type PdfExtraction = { title: string | null; text: string };

export async function extractPdf(bytes: Uint8Array): Promise<PdfExtraction> {
  // pdf.js transfiere el buffer al parsear: se le da una copia.
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    let title: string | null = null;
    try {
      const meta = await getMeta(pdf);
      const info = meta.info as unknown as Record<string, unknown>;
      if (typeof info?.Title === "string" && normalizeWs(info.Title)) title = normalizeWs(info.Title);
    } catch {
      /* sin metadatos */
    }
    const body = linesToParagraphs(text);
    if (!title) {
      const first = body.split("\n\n")[0]?.trim() ?? "";
      title = first ? (first.length > 140 ? first.slice(0, 140).trimEnd() : first) : null;
    }
    return { title, text: body };
  } finally {
    await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
  }
}
