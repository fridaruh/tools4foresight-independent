import type { Prisma } from "@/generated/prisma/client";

/**
 * Cómo entra una señal al banco: alguien de la organización pega un enlace.
 *
 * La identidad de la señal es su URL normalizada dentro de la organización
 * (`@@unique([ownerId, url])` en `signals`): agregar dos veces el mismo enlace no
 * duplica la fila, choca con el unique. Todo lo demás (título, descripción, fecha
 * del artículo, texto) lo llena después el job de fetch; aquí solo se guarda lo que
 * se sabe en el momento de agregarla.
 *
 * `source` dice por qué camino entró:
 *   single -> un enlace suelto (formulario de la mesa de enriquecimiento)
 *   list   -> una lista de enlaces pegada de una vez
 *   csv    -> una fila de un CSV
 */
export const SIGNAL_SOURCES = ["single", "list", "csv"] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

export class InvalidLinkError extends Error {}

/**
 * Parámetros de rastreo que no cambian lo que el enlace muestra: `utm_*` (campañas)
 * y los identificadores de clic de Facebook, Google y Mailchimp. Se quitan para que
 * el mismo artículo compartido por dos canales cuente como UNA señal (la identidad es
 * la URL normalizada). Cualquier otro parámetro (`?id=42`, `?page=2`) se conserva
 * porque puede ser lo que distingue una página de otra.
 */
const TRACKING_PARAMS = /^(utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid)$/i;

/**
 * Normaliza lo que se pegó en el input: añade https:// si falta, host en minúsculas
 * (lo hace `new URL`), sin fragmento (`#sección`) y sin parámetros de rastreo. La
 * barra final del path NO se toca: `/a` y `/a/` pueden ser páginas distintas.
 * Las URLs que ya están en el banco no se re-normalizan; la regla rige hacia adelante.
 *
 * Normaliza lo que se pegó en el input. Acepta "ejemplo.com/nota" sin esquema porque
 * es como se copia un link de la barra del navegador en Safari.
 */
export function normalizeLinkUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new InvalidLinkError("Falta el enlace.");

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new InvalidLinkError("Ese texto no es una URL válida.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidLinkError("Solo se aceptan enlaces http o https.");
  }
  if (!url.hostname.includes(".")) {
    throw new InvalidLinkError("Ese texto no es una URL válida.");
  }

  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

/**
 * Host de la URL en minúsculas y sin `www.` (theverge.com). Mismo criterio que la
 * migración `20261208020000_signals` usó para derivar `domain` de los datos viejos.
 */
export function domainOf(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
}

export type SignalInputOptions = {
  source: SignalSource;
  /** Persona que la agrega (la de la sesión). Solo atribución. */
  addedByUserId?: string | null;
  notes?: string | null;
  /** Fecha exacta de entrada; por omisión, ahora (default de la base). */
  addedAt?: Date;
};

/**
 * Fila nueva de `signals` para una URL YA normalizada (`normalizeLinkUrl`).
 * `fetchStatus: "pending"` la deja en la cola del job de fetch.
 */
export function signalInput(
  url: string,
  ownerId: string,
  options: SignalInputOptions,
): Prisma.SignalUncheckedCreateInput {
  const notes = options.notes?.trim();
  return {
    ownerId,
    url,
    domain: domainOf(url),
    source: options.source,
    addedByUserId: options.addedByUserId ?? null,
    notes: notes ? notes : null,
    ...(options.addedAt ? { addedAt: options.addedAt } : {}),
    fetchStatus: "pending",
  };
}
