import { resolveBaseUrl } from "@/lib/jobs/dispatcher";

/**
 * Reencadenado de la cola de procesamiento.
 *
 * El plan Hobby de Vercel solo permite crons diarios, y una corrida de la cola
 * (`scheduleProcessing`, ~270 s) procesa ~20-30 señales. Para que un CSV grande no
 * dependa del cron, cuando una corrida termina con señales sin arrancar por
 * presupuesto se llama a sí misma: `POST /api/internal/process-queue` con
 * `{ orgId, depth }`; esa ruta toma las siguientes pendientes de la organización y
 * repite hasta vaciar la cola.
 *
 * Salvaguardas (un bug aquí = un bucle de invocaciones facturables):
 *   1. Solo se encadena si la corrida PROCESÓ al menos una señal (`processed > 0`) y
 *      quedaron señales sin arrancar por presupuesto (`leftPending > 0`). Si todo
 *      falla o todo está reclamado por otra corrida, la cadena se corta.
 *   2. Profundidad máxima `MAX_CHAIN_DEPTH` (viaja en el body; cada eslabón suma 1).
 *   3. Tope por organización y hora `MAX_LINKS_PER_HOUR` (contador en `rate_limits`,
 *      lo aplica la ruta; sobrevive a la profundidad, que un bug podría reiniciar).
 *   4. La ruta exige `CRON_SECRET`: sin el secreto no hay forma de arrancar cadenas.
 */

/** Eslabones consecutivos máximos. ~25 señales por eslabón: 1000 filas ~ 40. */
export const MAX_CHAIN_DEPTH = 60;
/** Eslabones por organización y hora (ventana de `rate_limits`). */
export const MAX_LINKS_PER_HOUR = 90;
export const CHAIN_WINDOW_MS = 60 * 60 * 1000;
/** Señales que toma cada eslabón de la base. Más que la capacidad (~25): el presupuesto corta. */
export const CHAIN_BATCH_SIZE = 40;
/** Espera máxima a que la siguiente función acepte la llamada (la ruta responde 202 de inmediato). */
const TRIGGER_TIMEOUT_MS = 15_000;

/** ¿Debe esta corrida encadenar otra? Puro: el reloj y la red no intervienen. */
export function shouldChain(
  report: { processed: readonly string[]; leftPending: readonly string[] },
  depth: number,
): boolean {
  return report.processed.length > 0 && report.leftPending.length > 0 && depth < MAX_CHAIN_DEPTH;
}

export type TriggerDeps = {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  secret?: string;
};

/**
 * Dispara el siguiente eslabón. Espera solo a que la llamada SALGA y sea aceptada
 * (la ruta responde 202 antes de procesar), con timeout; nunca lanza.
 * `depth` es la profundidad del eslabón NUEVO.
 */
export async function triggerChain(orgId: string, depth: number, deps: TriggerDeps = {}): Promise<boolean> {
  const secret = deps.secret ?? process.env.CRON_SECRET;
  if (!secret) {
    console.error(`[queue-chain] org=${orgId} sin CRON_SECRET: no se encadena (el cron diario recogerá lo pendiente)`);
    return false;
  }
  try {
    const baseUrl = deps.baseUrl ?? resolveBaseUrl();
    const response = await (deps.fetchImpl ?? fetch)(`${baseUrl}/api/internal/process-queue`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ orgId, depth }),
      signal: AbortSignal.timeout(TRIGGER_TIMEOUT_MS),
    });
    await response.text().catch(() => "");
    if (!response.ok) {
      console.error(`[queue-chain] org=${orgId} depth=${depth} -> HTTP ${response.status}; el cron diario recogerá lo pendiente`);
      return false;
    }
    console.log(`[queue-chain] org=${orgId} eslabón ${depth} lanzado`);
    return true;
  } catch (error) {
    console.error(`[queue-chain] org=${orgId} depth=${depth} falló al lanzar:`, error);
    return false;
  }
}
