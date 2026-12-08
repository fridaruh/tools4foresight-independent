// Job de curaduría: Jev decide publicar o descartar las señales analizadas que
// todavía no tienen decisión (ver src/lib/curation.ts para las reglas).
//
// Corre por dos caminos:
//   - como etapa propia (`/api/jobs/curate`), red de seguridad diaria;
//   - encadenado al final de `analyze` (registry.ts) con lo que sobre de su
//     presupuesto, para que las señales que entran por los crons de cada 30 min
//     terminen igual que las que pasan por la cola inmediata (process-item.ts).
//
// Transacciones: lectura del lote en un withOwner corto; cada llamada a Jev fuera
// de toda transacción; cada escritura en su propio withOwner (curateLoaded).
import { budgetExceeded, type JobContext, type JobFn, type JobResult } from "@/lib/jobs/types";
import { withOwner } from "@/lib/tenant-db";
import { defaultJevClient, JEV_MAX_DURATION_MS, type JevClient } from "@/lib/jev";
import {
  CURATION_SELECT,
  curateLoaded,
  curationCandidateWhere,
  getOrgFocus,
  logMissingKey,
} from "@/lib/curation";

/** Señales por corrida. Jev es barato y rápido (~1-2 s); 200 caben de sobra en 240 s con 4 en vuelo. */
export const CURATE_BATCH = 200;
const CONCURRENCY = 4;

export function makeRunCurate(client: JevClient = defaultJevClient): JobFn {
  return async (ctx: JobContext): Promise<JobResult> => {
    const { ownerId } = ctx;

    const [candidates, total] = await withOwner(ownerId, (tx) =>
      Promise.all([
        tx.signal.findMany({
          where: curationCandidateWhere(ownerId),
          orderBy: [{ addedAt: "desc" }, { id: "desc" }],
          take: CURATE_BATCH,
          select: CURATION_SELECT,
        }),
        tx.signal.count({ where: curationCandidateWhere(ownerId) }),
      ]),
    );

    if (candidates.length === 0) {
      return { ok: true, processed: 0, remaining: 0, stoppedOnBudget: false };
    }

    const config = client.config();
    if (!config) {
      // Sin key NO es un error de la corrida (no debe disparar la alerta de fallas
      // consecutivas): las señales quedan pendientes y se loguea.
      logMissingKey(ownerId);
      return {
        ok: true,
        processed: 0,
        remaining: total,
        stoppedOnBudget: false,
        details: { skipped: "Falta TYPESAFE_API_KEY: las señales quedan pendientes" },
      };
    }

    const focus = await getOrgFocus(ownerId);

    let published = 0;
    let discarded = 0;
    let attempted = 0;
    let stoppedOnBudget = false;
    let permanentError = false;
    const errors: string[] = [];

    for (let i = 0; i < candidates.length; i += CONCURRENCY) {
      if (budgetExceeded(ctx, JEV_MAX_DURATION_MS)) {
        stoppedOnBudget = true;
        break;
      }
      // Una key mala va a fallar igual en todas: no tiene caso seguir gastando la corrida.
      if (permanentError) break;

      const wave = candidates.slice(i, i + CONCURRENCY);
      attempted += wave.length;
      const outcomes = await Promise.all(
        wave.map((item) =>
          curateLoaded(ownerId, item, { client, config, focus, jobRunId: ctx.runId }).catch((error: unknown) => ({
            status: "error" as const,
            error: error instanceof Error ? error.message : String(error),
            permanent: false,
          })),
        ),
      );
      for (const o of outcomes) {
        if (o.status === "published") published += 1;
        else if (o.status === "discarded") discarded += 1;
        else if (o.status === "error") {
          errors.push(o.error);
          if (o.permanent) permanentError = true;
        }
      }
    }

    const decided = published + discarded;
    return {
      // Falla solo si no se decidió nada y hubo errores.
      ok: decided > 0 || errors.length === 0,
      processed: attempted,
      remaining: Math.max(0, total - decided),
      stoppedOnBudget,
      ...(decided === 0 && errors.length > 0 ? { error: errors[0] } : {}),
      details: {
        published,
        discarded,
        failed: errors.length,
        focused: focus !== null,
        ...(errors.length > 0 ? { errors: errors.slice(0, 5) } : {}),
      },
    };
  };
}

export const runCurate: JobFn = makeRunCurate();
