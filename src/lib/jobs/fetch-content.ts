// Job de fetch de contenido: recupera el contenido de cada señal `pending` de UN
// tenant con la librería src/lib/content (directo con UA de navegador → Wayback →
// Jina → falla) y guarda título, descripción, imagen, fecha del artículo y el texto
// principal (`bodyText`, ~8k caracteres).
//
// Si la cadena completa falla, la señal se BORRA en silencio (decisión de producto;
// la regla exacta está en `decideFetch`, src/lib/signal-content.ts). Las señales ya
// procesadas (fetchStatus success/failed) NO se tocan: este job solo mira `pending`.
//
// Patrón obligatorio (CLAUDE.md #2): leer el lote en un `withOwner` corto, hacer las
// llamadas de red FUERA de cualquier transacción (la cadena de una URL puede tardar
// hasta 45 s), y escribir cada resultado en otro `withOwner` corto.
import { withOwner } from "@/lib/tenant-db";
import { budgetExceeded, remainingMs, type JobFn, type JobResult } from "@/lib/jobs/types";
import { pendingClaimableWhere } from "@/lib/process-queue";
import { defaultRetriever, fetchSignalContent, type ContentRetriever, type SignalFetchOutcome } from "@/lib/signal-content";

/**
 * Señales por corrida. Con el cron cada 30 min (48 corridas/día), 60 por corrida son
 * ~2.900/día: un CSV de 1.000 filas se vacía en ~9 h (con 15 tardaba más de un día).
 * Las 60 arrancan a la vez salvo el tope por host (3), y la cadena de una URL dura
 * como mucho ~45 s: con el presupuesto de fetch en runner.ts (150 s) caben ~3 tandas
 * del mismo host, y quedan 150 s de margen sobre los 300 de la función. Lo que no
 * alcanza a arrancar queda `pending` (not_started) para la corrida siguiente.
 */
const MAX_ITEMS_PER_RUN = 60;

/** Máximo de fetches en vuelo al mismo host a la vez: no golpear un mismo dominio. */
const MAX_CONCURRENT_PER_HOST = 3;

/** Lo que se reserva al final de la corrida para escribir y contar lo pendiente. */
const WRITE_MARGIN_MS = 5_000;

/**
 * No se arranca una URL con menos de esto: alcanza al menos para el fetch directo
 * (timeout 10 s). Con menos, mejor dejarla `pending` para la próxima corrida que
 * empezar una cadena que solo va a llegar a "budget_exhausted".
 */
const MIN_START_MS = 10_000;

type PendingItem = { id: string; url: string };

type ItemOutcome = { id: string; outcome: SignalFetchOutcome | { decision: "not_started" } };

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

/**
 * Corre `run` sobre todos los items a la vez, pero nunca deja más de
 * `MAX_CONCURRENT_PER_HOST` en vuelo hacia el mismo host. Dominios distintos no se
 * bloquean entre sí.
 */
async function withHostLimit<T>(items: PendingItem[], run: (item: PendingItem) => Promise<T>): Promise<T[]> {
  const active = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();

  function acquire(host: string): Promise<void> {
    const count = active.get(host) ?? 0;
    if (count < MAX_CONCURRENT_PER_HOST) {
      active.set(host, count + 1);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const queue = waiting.get(host) ?? [];
      queue.push(resolve);
      waiting.set(host, queue);
    });
  }

  function release(host: string): void {
    const queue = waiting.get(host);
    if (queue && queue.length > 0) {
      const next = queue.shift();
      next?.(); // el que espera hereda el cupo, no se decrementa `active`
      return;
    }
    active.set(host, Math.max(0, (active.get(host) ?? 1) - 1));
  }

  return Promise.all(
    items.map(async (item) => {
      const host = hostOf(item.url);
      await acquire(host);
      try {
        return await run(item);
      } finally {
        release(host);
      }
    }),
  );
}

/** Fábrica con el recuperador inyectable: el QA (scripts/qa-content-pipeline.ts) corre sin red. */
export function makeRunFetch(retriever: ContentRetriever = defaultRetriever): JobFn {
  return async (ctx) => {
    const pending = await withOwner(ctx.ownerId, (tx) =>
      tx.signal.findMany({
        // Pendientes SIN claim vigente de la cola inmediata (process-queue.ts): las que
        // la cola tiene en vuelo no se procesan dos veces.
        where: { ownerId: ctx.ownerId, ...pendingClaimableWhere() },
        orderBy: [{ addedAt: "desc" }, { id: "asc" }],
        select: { id: true, url: true },
        take: MAX_ITEMS_PER_RUN,
      }),
    );

    if (pending.length === 0) {
      return { ok: true, processed: 0, remaining: 0, stoppedOnBudget: false };
    }

    if (budgetExceeded(ctx, WRITE_MARGIN_MS + MIN_START_MS)) {
      return { ok: true, processed: 0, remaining: pending.length, stoppedOnBudget: true };
    }

    const outcomes: ItemOutcome[] = await withHostLimit(pending, async (item) => {
      // El presupuesto se mide cuando la URL consigue cupo, no al arrancar la corrida:
      // las que esperaron a su host reciben lo que queda.
      const budgetMs = remainingMs(ctx) - WRITE_MARGIN_MS;
      if (budgetMs < MIN_START_MS) return { id: item.id, outcome: { decision: "not_started" as const } };
      const outcome = await fetchSignalContent(ctx.ownerId, item, { retriever, budgetMs, jobRunId: ctx.runId });
      return { id: item.id, outcome };
    });

    const count = (d: string) => outcomes.filter((o) => o.outcome.decision === d).length;
    const notStarted = count("not_started");
    const retried = count("retry");

    const remaining = await withOwner(ctx.ownerId, (tx) =>
      tx.signal.count({ where: { ownerId: ctx.ownerId, fetchStatus: "pending" } }),
    );

    const result: JobResult = {
      ok: true,
      processed: outcomes.length - notStarted,
      remaining,
      stoppedOnBudget: notStarted > 0 || retried > 0,
      details: {
        success: count("success"),
        deleted: count("delete"),
        failed: count("failed"),
        retryLater: retried,
        notStarted,
      },
    };
    return result;
  };
}

export const runFetch: JobFn = makeRunFetch();
