import { InvalidLinkError, normalizeLinkUrl } from "@/lib/signal-input";

/**
 * Parseo de la carga de enlaces por lista pegada y por CSV. Es PURO (sin red, sin
 * base): la ruta `POST /api/signals/batch` lo corre en el servidor y es la autoridad;
 * el navegador lo importa solo para la vista previa ("N filas válidas") antes de
 * enviar, con exactamente las mismas reglas.
 *
 * Lista pegada: una URL por línea, sin más estructura (las URLs pueden traer comas).
 * CSV: parser real (RFC 4180): comillas, comas/separadores y saltos de línea dentro
 * de comillas, `""` como comilla escapada, BOM al inicio. Separador `,`, `;` (Excel
 * en español) o tabulador, detectado en la primera línea.
 *
 * Columnas del CSV (por nombre de encabezado, sin importar mayúsculas ni orden):
 *   url   | enlace | link        obligatoria
 *   nota  | notas | note | notes opcional
 *   fecha | date | fecha_guardado... (ver DATE_HEADERS)  opcional: cuándo la
 *         organización vio/guardó la señal -> `addedAt`
 * Sin encabezado (la primera fila ya es una URL) la primera columna es la URL y lo
 * demás se ignora.
 */
export const MAX_CSV_ROWS = 1000;
/** Tope de la nota por fila; más largo se reporta como fila inválida. */
export const MAX_NOTE_LENGTH = 2000;
/** Años anteriores a este se consideran un error de captura (0024, 1900…). */
export const MIN_ADDED_YEAR = 1990;

export class CsvTooLargeError extends Error {}
/** El archivo no se puede interpretar (p. ej. trae encabezado pero no la columna url). */
export class CsvFormatError extends Error {}

export type ParsedRow = {
  /** Número de línea (1-based, de la línea donde empieza la fila en el texto). */
  line: number;
  /** URL normalizada. */
  url: string;
  notes: string | null;
  /** Fecha en que la organización vio la señal; null = "ahora" (la pone el servidor). */
  addedAt: Date | null;
};

export type InvalidRow = { line: number; raw: string; reason: string };

export type ParseResult = {
  /** Filas válidas, SIN repetidas dentro del propio lote (la primera gana), en orden. */
  rows: ParsedRow[];
  invalid: InvalidRow[];
  /** Filas válidas cuya URL ya había aparecido antes en el mismo lote. */
  repeatedInBatch: number;
};

export type LinkSource = "list" | "csv";

// --- Fechas -----------------------------------------------------------------

/** Tolerancia de reloj para fechas con hora (ISO) en el "futuro". */
const CLOCK_SKEW_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (year < MIN_ADDED_YEAR || month < 1 || month > 12 || day < 1) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/**
 * Interpreta la columna `fecha`. Acepta:
 *   - YYYY-MM-DD
 *   - DD/MM/YYYY (día primero, como se escribe en español; también D/M/YYYY)
 *   - ISO 8601 con hora (2026-03-01T10:30:00Z, con o sin zona/milisegundos)
 * Una fecha sin hora se guarda a las 12:00 UTC de ese día, para que se vea el mismo
 * día calendario en cualquier zona horaria de América y Europa. Vacía -> `null`
 * (= ahora). Inválida o futura -> `InvalidLinkError` con el motivo.
 *
 * Futuro: una fecha sin hora se rechaza si es posterior al final de MAÑANA en UTC (un día de
 * holgura por la zona horaria de quien la escribió); una con hora, si pasa de ahora
 * más 5 minutos. Lo que cae dentro de la holgura se acota a `now`.
 */
export function parseAddedAt(raw: string, now: Date = new Date()): Date | null {
  const text = raw.trim();
  if (!text) return null;

  let parsed: Date;
  let dateOnly = false;

  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validCalendarDate(y, mo, d)) throw new InvalidLinkError(`Fecha inválida: «${text}».`);
    parsed = new Date(Date.UTC(y, mo - 1, d, 12));
    dateOnly = true;
  } else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text))) {
    const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validCalendarDate(y, mo, d)) throw new InvalidLinkError(`Fecha inválida: «${text}».`);
    parsed = new Date(Date.UTC(y, mo - 1, d, 12));
    dateOnly = true;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(text)) {
    parsed = new Date(text.replace(" ", "T"));
    if (Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() < MIN_ADDED_YEAR) {
      throw new InvalidLinkError(`Fecha inválida: «${text}».`);
    }
  } else {
    throw new InvalidLinkError(`Fecha no reconocida: «${text}». Usa AAAA-MM-DD, DD/MM/AAAA o ISO.`);
  }

  const endOfTomorrowUtc = Math.floor(now.getTime() / DAY_MS) * DAY_MS + 2 * DAY_MS - 1;
  const limit = dateOnly ? endOfTomorrowUtc : now.getTime() + CLOCK_SKEW_MS;
  if (parsed.getTime() > limit) throw new InvalidLinkError(`La fecha «${text}» es futura.`);
  return parsed.getTime() > now.getTime() ? now : parsed;
}

// --- Tokenizador CSV ---------------------------------------------------------

type CsvRecord = { line: number; cells: string[] };

/** `,`, `;` o tab: el que más aparece FUERA de comillas en la primera línea. */
function detectDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "\n" || ch === "\r")) break;
    else if (!inQuotes && ch in counts) counts[ch] += 1;
  }
  let best = ",";
  for (const candidate of [";", "\t"]) if (counts[candidate] > counts[best]) best = candidate;
  return best;
}

/** CSV -> registros de celdas. Descarta registros totalmente vacíos. */
export function tokenizeCsv(input: string): CsvRecord[] {
  const text = input.replace(/^﻿/, "");
  const delimiter = detectDelimiter(text);
  const records: CsvRecord[] = [];

  let cells: string[] = [];
  let cell = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;

  const endCell = () => {
    cells.push(cell);
    cell = "";
  };
  const endRecord = () => {
    endCell();
    if (cells.some((c) => c.trim() !== "")) records.push({ line: recordLine, cells });
    cells = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === "") {
      cell = "";
      inQuotes = true;
    } else if (ch === delimiter) {
      endCell();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRecord();
      line += 1;
      recordLine = line;
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || cells.length > 0) endRecord();
  return records;
}

// --- Encabezados y filas -----------------------------------------------------

const URL_HEADERS = ["url", "enlace", "link", "liga"];
const NOTE_HEADERS = ["nota", "notas", "note", "notes", "comentario", "comentarios"];
const DATE_HEADERS = ["fecha", "date", "fecha_guardado", "fecha guardado", "added_at", "addedat"];

function headerKind(cell: string): "url" | "notes" | "date" | null {
  const key = cell.trim().toLowerCase();
  if (URL_HEADERS.includes(key)) return "url";
  if (NOTE_HEADERS.includes(key)) return "notes";
  if (DATE_HEADERS.includes(key)) return "date";
  return null;
}

function looksLikeUrl(cell: string): boolean {
  try {
    normalizeLinkUrl(cell);
    return true;
  } catch {
    return false;
  }
}

function checkNote(raw: string | undefined): string | null {
  const note = raw?.trim() ?? "";
  if (!note) return null;
  if (note.length > MAX_NOTE_LENGTH) {
    throw new InvalidLinkError(`La nota pasa de ${MAX_NOTE_LENGTH} caracteres.`);
  }
  return note;
}

function reasonOf(error: unknown): string {
  return error instanceof InvalidLinkError ? error.message : "Error desconocido.";
}

class Collector {
  readonly rows: ParsedRow[] = [];
  readonly invalid: InvalidRow[] = [];
  repeatedInBatch = 0;
  private readonly seen = new Set<string>();

  add(line: number, rawUrl: string, build: () => { notes: string | null; addedAt: Date | null }) {
    try {
      const url = normalizeLinkUrl(rawUrl);
      const { notes, addedAt } = build();
      if (this.seen.has(url)) {
        this.repeatedInBatch += 1;
        return;
      }
      this.seen.add(url);
      this.rows.push({ line, url, notes, addedAt });
    } catch (error) {
      this.invalid.push({ line, raw: rawUrl.trim(), reason: reasonOf(error) });
    }
  }

  result(): ParseResult {
    return { rows: this.rows, invalid: this.invalid, repeatedInBatch: this.repeatedInBatch };
  }
}

function assertWithinLimit(count: number) {
  if (count > MAX_CSV_ROWS) {
    throw new CsvTooLargeError(`Trae ${count} filas; el máximo por carga es ${MAX_CSV_ROWS}.`);
  }
}

/** Lista pegada: una URL por línea; las líneas vacías se ignoran. */
export function parseLinkList(text: string): ParseResult {
  const lines = text
    .replace(/^﻿/, "")
    .split(/\r\n|\r|\n/)
    .map((raw, index) => ({ line: index + 1, raw: raw.trim() }))
    .filter((entry) => entry.raw !== "");
  assertWithinLimit(lines.length);

  const collector = new Collector();
  for (const { line, raw } of lines) {
    collector.add(line, raw, () => ({ notes: null, addedAt: null }));
  }
  return collector.result();
}

export function parseCsvLinks(text: string, now: Date = new Date()): ParseResult {
  const records = tokenizeCsv(text);
  if (records.length === 0) return { rows: [], invalid: [], repeatedInBatch: 0 };

  const kinds = records[0].cells.map(headerKind);
  // Es encabezado si alguna celda es un nombre de columna conocido Y la primera
  // celda no es ya una URL (una fila de datos "https://x.com,nota" no es encabezado).
  const hasHeader = kinds.some((kind) => kind !== null) && !looksLikeUrl(records[0].cells[0] ?? "");

  let urlIdx = 0;
  let noteIdx = -1;
  let dateIdx = -1;
  let dataRecords = records;
  if (hasHeader) {
    urlIdx = kinds.indexOf("url");
    if (urlIdx === -1) {
      throw new CsvFormatError("El encabezado no tiene la columna «url» (o «enlace»).");
    }
    noteIdx = kinds.indexOf("notes");
    dateIdx = kinds.indexOf("date");
    dataRecords = records.slice(1);
  }
  assertWithinLimit(dataRecords.length);

  const collector = new Collector();
  for (const record of dataRecords) {
    const rawUrl = record.cells[urlIdx] ?? "";
    collector.add(record.line, rawUrl, () => ({
      notes: noteIdx >= 0 ? checkNote(record.cells[noteIdx]) : null,
      addedAt: dateIdx >= 0 ? parseAddedAt(record.cells[dateIdx] ?? "", now) : null,
    }));
  }
  return collector.result();
}

/** Despacha según el origen; lo que usan la ruta y la vista previa. */
export function parseLinks(source: LinkSource, text: string, now: Date = new Date()): ParseResult {
  return source === "csv" ? parseCsvLinks(text, now) : parseLinkList(text);
}
