/**
 * El texto de una señal tal como lo ven los modelos (categoría, PESTEL, etiquetas,
 * análisis). Los embeddings NO pasan por aquí (ver src/lib/embeddings.ts): su texto
 * es título + TL;DR + "por qué importa" y cambiarlo invalidaría todos los hashes.
 *
 * Una señal es un enlace: lo que hay para leer es la metadata del artículo (título,
 * descripción), el texto principal que extrajo la librería de contenido
 * (`bodyText`, ~8k caracteres), de dónde viene (dominio, URL) y, si la hay, la nota
 * que dejó quien la guardó. Todo eso es material de TERCEROS o de la curadora; los
 * prompts lo presentan como dato a analizar.
 *
 * Los mismos campos se leen en todos los jobs, así que el `select` vive aquí.
 */
export type SignalTextInput = {
  id: string;
  url: string;
  domain: string;
  title: string | null;
  description: string | null;
  notes: string | null;
  /** Texto principal del artículo. NULL en señales viejas (anteriores a la librería). */
  bodyText: string | null;
};

/** Columnas de `signals` que necesita `SignalTextInput`. */
export const SIGNAL_TEXT_SELECT = {
  id: true,
  url: true,
  domain: true,
  title: true,
  description: true,
  notes: true,
  bodyText: true,
} as const;

export type SignalTextLimits = {
  title?: number;
  description?: number;
  notes?: number;
  /**
   * Caracteres del cuerpo del artículo. 0 (por omisión) = no se incluye: cada
   * prompt decide cuánto necesita, porque en los lotes de 20 el cuerpo se multiplica.
   */
  body?: number;
};

const DEFAULT_LIMITS: Required<SignalTextLimits> = { title: 200, description: 400, notes: 500, body: 0 };

/**
 * Cuánto cuerpo del artículo ve cada prompt (justificación junto a cada valor): los
 * lotes (20 señales por llamada, 90 s de timeout) reciben un extracto corto —600 ×
 * 20 ya son ~12k caracteres extra por llamada—; los prompts de prosa sobre UNA señal,
 * más.
 */
export const BODY_LIMITS = {
  /** Lote de 20: el tema lo dan título + descripción; el extracto desambigua. */
  categorize: 600,
  /** Lote de 20: mismo caso que categoría. */
  pestel: 600,
  /** Lote de 20: las etiquetas nombran actores, lugares y tecnologías concretas. */
  tags: 1000,
  /** UNA señal: resumir exige leer el artículo; ~8k chars ≈ 2k tokens. */
  tldr: 8000,
  /** UNA señal: análisis de implicaciones; la tesis está en la primera mitad. */
  impact: 4000,
  /** UNA señal, y ya recibe el impacto como contexto: el cuerpo solo ancla. */
  whyMatters: 2000,
} as const;

/** Colapsa espacios y recorta en límite de palabra, marcando el corte con "…". */
export function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (max <= 0) return "";
  if (flat.length <= max) return flat;
  const window = flat.slice(0, max);
  const space = window.lastIndexOf(" ");
  return `${(space >= max * 0.6 ? window.slice(0, space) : window).trimEnd()}…`;
}

/**
 * Líneas `clave: valor` para meter en un prompt. Las que no tienen valor se omiten;
 * dominio y URL van siempre (es lo único que seguro tiene una señal recién
 * agregada, y la URL —el slug— suele decir de qué trata).
 *
 * El cuerpo va en UNA línea (espacios colapsados): en los lotes los items se
 * separan con una línea en blanco, y los párrafos del artículo romperían esa frontera.
 */
export function signalTextLines(item: SignalTextInput, limits: SignalTextLimits = {}): string[] {
  const max = { ...DEFAULT_LIMITS, ...limits };
  const lines = [`fuente: ${item.domain}`, `enlace: ${item.url.slice(0, 300)}`];
  if (item.title?.trim()) lines.push(`titulo: ${item.title.trim().slice(0, max.title)}`);
  if (item.description?.trim()) {
    lines.push(`descripcion: ${item.description.trim().slice(0, max.description)}`);
  }
  if (item.notes?.trim()) {
    lines.push(`nota de quien la guardo: ${item.notes.trim().slice(0, max.notes)}`);
  }
  if (max.body > 0 && item.bodyText?.trim()) {
    lines.push(`texto del articulo (extracto): ${clipText(item.bodyText, max.body)}`);
  }
  return lines;
}
