/**
 * Recuperación de contenido: fetch directo (UA de navegador) -> Wayback -> Jina Reader -> falla.
 *
 * Librería pura: NO toca la base de datos ni registra telemetría. Devuelve `attempts` para
 * que el integrador registre cada intento (Jina como provider "jina"). Borrar la señal si
 * todo falla también lo decide el integrador.
 */
import { BlockedUrlError, assertSafeUrl } from "./ssrf";
import { fetchDirect, fetchJina, fetchWayback, TIMEOUTS, type StepOutcome } from "./sources";
import type { Attempt, ContentResult, RetrieveOptions, Via } from "./types";

export type { Attempt, AttemptStatus, ContentResult, RetrieveOptions, Via } from "./types";
export { MAX_BODY_CHARS, MIN_CHARS } from "./types";

const CHAIN: Array<{ via: Via; run: (url: string, timeoutMs: number, signal?: AbortSignal) => Promise<StepOutcome> }> = [
  { via: "direct", run: fetchDirect },
  { via: "wayback", run: fetchWayback },
  { via: "jina", run: fetchJina },
];

export async function retrieveContent(url: string, opts: RetrieveOptions = {}): Promise<ContentResult> {
  const attempts: Attempt[] = [];
  const started = Date.now();
  const deadline = opts.budgetMs != null ? started + opts.budgetMs : Infinity;

  // La URL de entrada se valida una vez más allá de cada salto: Wayback y Jina no deben
  // recibir URLs internas (y un esquema como file: no llega a ningún eslabón).
  try {
    await assertSafeUrl(url);
  } catch (err) {
    return { ok: false, reason: `url_rejected: ${err instanceof BlockedUrlError ? err.message : "invalid"}`, attempts };
  }

  for (const step of CHAIN) {
    if (opts.signal?.aborted) return { ok: false, reason: "aborted", attempts };
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      attempts.push({ via: step.via, status: "skipped", latencyMs: 0, detail: "budget_exhausted" });
      continue;
    }
    const outcome = await step.run(url, Math.min(TIMEOUTS[step.via], remaining), opts.signal);
    attempts.push(outcome.attempt);
    if (outcome.content) return { ...outcome.content, attempts };
    if (opts.signal?.aborted) return { ok: false, reason: "aborted", attempts };
  }
  const last = [...attempts].reverse().find((a) => a.status !== "skipped");
  return { ok: false, reason: last ? `all_failed (último: ${last.via}=${last.status})` : "no_attempts_ran", attempts };
}
