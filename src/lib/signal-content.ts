/**
 * Integración de la librería de contenido (src/lib/content) con el pipeline de señales.
 *
 * La librería es pura (no toca la base ni registra nada). Aquí vive lo que el
 * pipeline decide con su resultado, compartido por el job de fetch
 * (jobs/fetch-content.ts), la cadena síncrona (jobs/process-item.ts) y el reintento
 * manual (api/signals/[id]/refetch):
 *
 *   - qué hacer con la señal (`decideFetch`): guardar, BORRAR, dejar en la cola o
 *     marcar como fallida;
 *   - la escritura (`applyFetchSuccess`, `deleteUnrecoverable`), cada una en su
 *     `withOwner` corto — la llamada de red ya terminó (CLAUDE.md #2);
 *   - la telemetría de cada intento (`fetchAttemptsToCalls`).
 */
import { retrieveContent, type Attempt, type ContentResult, type RetrieveOptions } from "@/lib/content";
import { withOwner } from "@/lib/tenant-db";
import { recordProviderCalls, type ProviderCall } from "@/lib/telemetry";

/** Firma de `retrieveContent`; inyectable para probar sin red (scripts/qa-content-pipeline.ts). */
export type ContentRetriever = (url: string, opts?: RetrieveOptions) => Promise<ContentResult>;

export const defaultRetriever: ContentRetriever = retrieveContent;

export type ContentSuccess = Extract<ContentResult, { ok: true }>;

/**
 * Qué hacer con una señal después de `retrieveContent`:
 *
 *   - `success`: hay contenido → se guarda y `fetchStatus = success`.
 *   - `delete`: la cadena COMPLETA corrió y nada sirvió (o la URL es irrecuperable:
 *     esquema/host prohibido, DNS que no resuelve) → la señal se BORRA en silencio
 *     (decisión de producto).
 *   - `retry`: la cadena NO llegó a correr completa por razones nuestras (presupuesto
 *     de la corrida agotado, abortada, o el último eslabón murió por el timeout
 *     recortado al presupuesto) → se queda `pending` y la próxima corrida la
 *     vuelve a intentar. Borrarla sería castigar a la señal por nuestro reloj.
 *   - `failed`: corrieron directo y Wayback, pero Jina se saltó por falta de
 *     JINA_API_KEY (configuración, típicamente en local) → `fetchStatus = failed`, sin
 *     borrar: no hay que perder señales por un .env incompleto. Se reintenta a mano.
 */
export type FetchDecision = "success" | "delete" | "retry" | "failed";

export function decideFetch(result: ContentResult, opts: { budgetCapped?: boolean } = {}): FetchDecision {
  if (result.ok) return "success";
  if (result.reason === "aborted") return "retry";
  if (result.attempts.some((a) => a.status === "skipped" && a.detail === "budget_exhausted")) return "retry";
  // El último eslabón se cortó por timeout y la llamada se comió TODO el presupuesto
  // que le dimos: el timeout fue el nuestro (recortado), no el del sitio.
  const lastRan = [...result.attempts].reverse().find((a) => a.status !== "skipped");
  if (opts.budgetCapped && lastRan?.status === "timeout") return "retry";
  if (result.attempts.some((a) => a.via === "jina" && a.status === "skipped")) return "failed";
  return "delete";
}

/**
 * Un `ProviderCall` por intento que DE VERDAD salió a la red. Los `skipped` (sin key,
 * sin presupuesto) no se registran: no hubo llamada, y contarlos inflaría el número
 * de llamadas del panel de consumo.
 *
 *   jina            → provider "jina",  model "reader",            tokensIn = tokens cobrados
 *   direct/wayback  → provider "fetch", model "direct"/"wayback",  sin tokens
 */
export function fetchAttemptsToCalls(
  attempts: Attempt[],
  ctx: { ownerId: string; signalId: string; jobRunId?: string | null },
): ProviderCall[] {
  return attempts
    .filter((a) => a.status !== "skipped")
    .map((a) => ({
      ownerId: ctx.ownerId,
      provider: a.via === "jina" ? ("jina" as const) : ("fetch" as const),
      model: a.via === "jina" ? "reader" : a.via,
      operation: "fetch" as const,
      signalId: ctx.signalId,
      jobRunId: ctx.jobRunId ?? null,
      tokensIn: a.via === "jina" ? (a.tokens ?? null) : null,
      tokensOut: null,
      latencyMs: a.latencyMs,
      status: a.status === "ok" ? ("ok" as const) : ("error" as const),
    }));
}

/**
 * Columnas que escribe un fetch exitoso. Un campo que la librería no encontró (null)
 * NO pisa el valor que ya hubiera: las columnas de metadata no tienen `*Source`
 * (ningún camino de alta las llena a mano), pero un reintento no debe borrar lo que
 * un fetch anterior sí trajo. `url` no se toca aunque haya redirección: es la
 * identidad de la señal (unique por organización).
 */
export function successData(r: ContentSuccess, now = new Date()) {
  return {
    ...(r.title ? { title: r.title } : {}),
    ...(r.description ? { description: r.description } : {}),
    ...(r.imageUrl ? { imageUrl: r.imageUrl } : {}),
    ...(r.articlePublishedAt ? { articlePublishedAt: r.articlePublishedAt } : {}),
    bodyText: r.bodyText,
    fetchedAt: now,
    fetchStatus: "success",
  };
}

/** Escribe el contenido en su propia transacción corta. Devuelve si tocó la fila. */
export async function applyFetchSuccess(ownerId: string, id: string, r: ContentSuccess): Promise<boolean> {
  const { count } = await withOwner(ownerId, (tx) =>
    tx.signal.updateMany({ where: { id, ownerId }, data: successData(r) }),
  );
  return count > 0;
}

/**
 * Borrado REAL de una señal irrecuperable, en su propia transacción corta.
 *
 * El guard `fetchStatus: "pending"` hace que solo se borre lo que sigue en la cola:
 * si mientras corría la red alguien la reintentó con éxito (o es una señal vieja ya
 * procesada), no se toca. Sus filas dependientes (signal_custom_fields,
 * semantic_links) caen por cascada; `usage_events.signal_id` no tiene FK, así que la
 * telemetría de los intentos sobrevive.
 */
export async function deleteUnrecoverable(ownerId: string, id: string): Promise<boolean> {
  const { count } = await withOwner(ownerId, (tx) =>
    tx.signal.deleteMany({ where: { id, ownerId, fetchStatus: "pending" } }),
  );
  return count > 0;
}

/** `fetchStatus = failed` sin borrar (solo el caso de configuración, ver `decideFetch`). */
export async function markFetchFailed(ownerId: string, id: string): Promise<void> {
  await withOwner(ownerId, (tx) =>
    tx.signal.updateMany({
      where: { id, ownerId, fetchStatus: "pending" },
      data: { fetchedAt: new Date(), fetchStatus: "failed" },
    }),
  );
}

/** Margen bajo el cual se considera que la llamada se comió el presupuesto dado. */
const BUDGET_CAP_SLACK_MS = 1_000;

export type SignalFetchOutcome =
  | { decision: "success"; content: ContentSuccess; written: boolean }
  | { decision: "delete"; reason: string; deleted: boolean }
  | { decision: "retry" | "failed"; reason: string };

/**
 * El flujo completo sobre UNA señal, sin transacción abierta durante la red:
 *
 *   1. `retrieveContent` (fuera de toda tx, con `budgetMs` si lo hay);
 *   2. telemetría de cada intento (su propia tx corta, `recordProviderCalls`);
 *   3. la escritura según `decideFetch` (su propia tx corta).
 *
 * El caller decide si hay presupuesto para empezar; esta función no lanza por un
 * fallo de la red (la librería lo devuelve como `ok: false`).
 */
export async function fetchSignalContent(
  ownerId: string,
  signal: { id: string; url: string },
  opts: { retriever?: ContentRetriever; budgetMs?: number; jobRunId?: string | null } = {},
): Promise<SignalFetchOutcome> {
  const retriever = opts.retriever ?? defaultRetriever;
  const t0 = Date.now();
  const result = await retriever(signal.url, opts.budgetMs != null ? { budgetMs: opts.budgetMs } : {});
  const budgetCapped = opts.budgetMs != null && Date.now() - t0 >= opts.budgetMs - BUDGET_CAP_SLACK_MS;

  await recordProviderCalls(
    fetchAttemptsToCalls(result.attempts, { ownerId, signalId: signal.id, jobRunId: opts.jobRunId }),
  );

  const decision = decideFetch(result, { budgetCapped });
  if (result.ok) {
    return { decision: "success", content: result, written: await applyFetchSuccess(ownerId, signal.id, result) };
  }
  if (decision === "delete") {
    return { decision, reason: result.reason, deleted: await deleteUnrecoverable(ownerId, signal.id) };
  }
  if (decision === "failed") await markFetchFailed(ownerId, signal.id);
  return { decision: decision === "failed" ? "failed" : "retry", reason: result.reason };
}
