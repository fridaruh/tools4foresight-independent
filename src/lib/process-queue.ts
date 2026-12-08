import { after } from "next/server";
import { withOwner } from "@/lib/tenant-db";
import { processSingleItem } from "@/lib/jobs/process-item";
import { shouldChain, triggerChain } from "@/lib/queue-chain";

/**
 * Cola de procesamiento inmediato de señales recién agregadas.
 *
 * Decisión de producto: una señal nueva se procesa EN EL MOMENTO (recuperar
 * contenido -> analizar -> decisión), no al día siguiente por cron. Las rutas de alta
 * responden de inmediato y llaman `scheduleProcessing`, que usa `after()` de Next
 * para seguir trabajando con la función viva tras enviar la respuesta (`after` corre
 * hasta el `maxDuration` de la ruta).
 *
 * Qué garantiza:
 *   - Concurrencia limitada: `concurrency` señales a la vez y como mucho `perHost`
 *     hacia el mismo host (no martillar un sitio con un CSV de 200 URLs suyas).
 *   - Presupuesto: no se ARRANCA una señal con menos de `minStartMs` de presupuesto
 *     restante. Lo que no alcanza queda `pending` y lo recoge el cron (red de
 *     seguridad, vercel.json). Una señal en vuelo al agotarse la función puede quedar
 *     a medias: cada etapa de `processSingleItem` es independiente e idempotente
 *     (escribe con `where campo: null`), así que el cron la completa.
 *   - Sin doble proceso: cada señal se RECLAMA con un UPDATE atómico antes de
 *     procesarla (`claimSignal`); si otra corrida la tiene, se salta.
 *
 * Regla CLAUDE.md #2: la cola nunca abre una transacción alrededor del trabajo; cada
 * acceso a datos es un `withOwner` corto. `processSingleItem` ya sigue la misma regla.
 */

export const QUEUE_DEFAULTS = {
  /** Señales en vuelo a la vez. Cada una encadena red + hasta 4 llamadas al modelo. */
  concurrency: 3,
  /** Máximo en vuelo hacia el mismo host (< concurrency para que el tope sí actúe). */
  perHost: 2,
  /** Presupuesto total desde el inicio de la request: 270 s bajo un maxDuration de 300. */
  budgetMs: 270_000,
  /** No se arranca una señal con menos que esto: la cadena típica tarda 30-60 s. */
  minStartMs: 45_000,
  /** Vigencia del claim. Mayor que el peor caso de una cadena, menor que un ciclo de cron. */
  leaseMs: 6 * 60_000,
} as const;

export type QueueItem = { id: string; host: string };

export type QueueReport = {
  /** Señales que esta corrida reclamó y terminó de procesar (con o sin errores de etapa). */
  processed: string[];
  /** Otra corrida las tenía reclamadas o ya no estaban pendientes: no se tocaron. */
  skipped: string[];
  /** `processSingleItem` lanzó una excepción. */
  failed: string[];
  /** No alcanzó el presupuesto: siguen `pending` para el cron. */
  leftPending: string[];
};

export type QueueOptions = {
  concurrency?: number;
  perHost?: number;
  budgetMs?: number;
  minStartMs?: number;
  leaseMs?: number;
  /** Instante de arranque de la request (Date.now()). Por defecto, "ahora". */
  startedAt?: number;
};

export type QueueDeps = {
  /** Procesa una señal. Por defecto `processSingleItem(orgId, id)`. */
  process: (id: string) => Promise<unknown>;
  /** Reclama la señal de forma atómica. true = es nuestra. */
  claim: (id: string) => Promise<boolean>;
  /** Suelta el claim (si la señal sigue pending). Nunca debe lanzar. */
  release: (id: string) => Promise<void>;
  now?: () => number;
};

/**
 * Claim atómico sin migración: un solo `UPDATE ... WHERE` que marca `fetched_at`
 * (que solo se escribe al terminar el fetch, o sea NULL mientras la señal está
 * `pending`) como "lease" de 6 min. Solo gana quien lo ve en NULL o vencido y la
 * señal sigue `pending`; Postgres serializa los UPDATE concurrentes sobre la fila.
 * Si `count === 1` la señal es nuestra.
 *
 * Alcance: protege el tramo en que la señal está `pending` (fetch -> escritura de
 * `fetched_at` real, que sobrescribe el lease). Es suficiente para after() contra
 * after()/process-route; contra el cron exige que el job de fetch respete el lease
 * (ver `pendingClaimableWhere`).
 */
export async function claimSignal(orgId: string, id: string, leaseMs: number = QUEUE_DEFAULTS.leaseMs): Promise<boolean> {
  const now = Date.now();
  const { count } = await withOwner(orgId, (tx) =>
    tx.signal.updateMany({
      where: { id, ownerId: orgId, ...pendingClaimableWhere(now, leaseMs) },
      data: { fetchedAt: new Date(now) },
    }),
  );
  return count === 1;
}

/** `where` de "pendiente y sin claim vigente". Reutilizable por el job de fetch. */
export function pendingClaimableWhere(now: number = Date.now(), leaseMs: number = QUEUE_DEFAULTS.leaseMs) {
  return {
    fetchStatus: "pending",
    OR: [{ fetchedAt: null }, { fetchedAt: { lt: new Date(now - leaseMs) } }],
  };
}

/**
 * Para el reproceso manual (`POST /api/signals/[id]/process`): "claimed" = la señal
 * estaba pending y ahora es nuestra (hay que soltarla al terminar); "busy" = la tiene
 * la cola u otra corrida (no procesar, evita duplicar llamadas al modelo); "free" = no
 * está pending (ya procesada: reproceso manual legítimo, sin claim que tomar).
 */
export async function acquireForManual(orgId: string, id: string): Promise<"claimed" | "busy" | "free"> {
  if (await claimSignal(orgId, id)) return "claimed";
  const held = await withOwner(orgId, (tx) =>
    tx.signal.count({
      where: { id, ownerId: orgId, fetchStatus: "pending", fetchedAt: { gte: new Date(Date.now() - QUEUE_DEFAULTS.leaseMs) } },
    }),
  );
  return held > 0 ? "busy" : "free";
}

/** Suelta el lease si la señal sigue pending (p. ej. `retry`); si ya terminó, no toca nada. */
export async function releaseSignal(orgId: string, id: string): Promise<void> {
  try {
    await withOwner(orgId, (tx) =>
      tx.signal.updateMany({ where: { id, ownerId: orgId, fetchStatus: "pending" }, data: { fetchedAt: null } }),
    );
  } catch (error) {
    console.error(`[process-queue] no se pudo soltar el claim de ${id}:`, error);
  }
}

/**
 * Núcleo puro de la cola (sin Next ni base: todo entra por `deps`). Procesa `items`
 * en orden con `concurrency` y `perHost`, y deja de arrancar señales cuando el
 * presupuesto restante baja de `minStartMs`.
 */
export async function runQueue(items: QueueItem[], deps: QueueDeps, options: QueueOptions = {}): Promise<QueueReport> {
  const concurrency = Math.max(1, options.concurrency ?? QUEUE_DEFAULTS.concurrency);
  const perHost = Math.max(1, options.perHost ?? QUEUE_DEFAULTS.perHost);
  const budgetMs = options.budgetMs ?? QUEUE_DEFAULTS.budgetMs;
  const minStartMs = options.minStartMs ?? QUEUE_DEFAULTS.minStartMs;
  const now = deps.now ?? Date.now;
  const deadline = (options.startedAt ?? now()) + budgetMs;

  const report: QueueReport = { processed: [], skipped: [], failed: [], leftPending: [] };
  const queue = [...items];
  const activeByHost = new Map<string, number>();
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };

  /** Siguiente señal cuyo host tiene cupo; null si no hay ninguna elegible ahora. */
  function takeNext(): QueueItem | null {
    const index = queue.findIndex((item) => (activeByHost.get(item.host) ?? 0) < perHost);
    return index === -1 ? null : queue.splice(index, 1)[0];
  }

  async function worker(): Promise<void> {
    for (;;) {
      if (queue.length === 0) return;
      if (deadline - now() < minStartMs) return; // el resto queda pending
      const item = takeNext();
      if (!item) {
        // Todos los hosts de lo que queda están al tope: esperar a que alguien termine.
        await new Promise<void>((resolve) => waiters.push(resolve));
        continue;
      }
      activeByHost.set(item.host, (activeByHost.get(item.host) ?? 0) + 1);
      try {
        // El claim va DENTRO del cupo: una señal ajena no gasta cupo más que un instante.
        let mine = false;
        try {
          mine = await deps.claim(item.id);
        } catch (error) {
          console.error(`[process-queue] claim de ${item.id} falló:`, error);
          report.failed.push(item.id);
          continue;
        }
        if (!mine) {
          report.skipped.push(item.id);
          continue;
        }
        try {
          await deps.process(item.id);
          report.processed.push(item.id);
        } catch (error) {
          console.error(`[process-queue] procesar ${item.id} falló:`, error);
          report.failed.push(item.id);
        } finally {
          await deps.release(item.id);
        }
      } finally {
        activeByHost.set(item.host, Math.max(0, (activeByHost.get(item.host) ?? 1) - 1));
        notify();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  report.leftPending = queue.map((item) => item.id);
  return report;
}

function hostOf(domain: string | null | undefined): string {
  return domain && domain.length > 0 ? domain : "unknown-host";
}

/**
 * Agenda el procesamiento de `signalIds` (señales de `orgId` recién creadas) para
 * después de enviar la respuesta. Llamar desde un route handler; la ruta tiene que
 * declarar `export const maxDuration` (ver las rutas de alta: 300 s).
 *
 * No espera ni lanza: lo que falle se loguea y la señal queda `pending` para el cron.
 * `opts.startedAt` es el `Date.now()` del inicio de la request, para que el
 * presupuesto cuente el tiempo que la ruta ya gastó (p. ej. el INSERT de un CSV).
 * `opts.schedule` existe para probar sin Next (por defecto, `after`).
 */
export function scheduleProcessing(
  orgId: string,
  signalIds: string[],
  opts: QueueOptions & {
    schedule?: (task: () => Promise<void>) => void;
    deps?: Partial<QueueDeps>;
    /** Profundidad de este eslabón (0 = la request de alta). Ver queue-chain.ts. */
    chainDepth?: number;
    /** Lanza el siguiente eslabón (`depth` = el del nuevo). Por defecto, HTTP a la ruta interna. */
    chain?: (orgId: string, depth: number) => Promise<unknown>;
  } = {},
): void {
  const ids = [...new Set(signalIds)];
  if (ids.length === 0) return;

  const { schedule = after, deps, chainDepth = 0, chain = triggerChain, ...queueOptions } = opts;
  const startedAt = queueOptions.startedAt ?? Date.now();
  const leaseMs = queueOptions.leaseMs ?? QUEUE_DEFAULTS.leaseMs;

  schedule(async () => {
    try {
      // Una lectura corta para conocer el host de cada señal (tope por host).
      const rows = await withOwner(orgId, (tx) =>
        tx.signal.findMany({ where: { ownerId: orgId, id: { in: ids } }, select: { id: true, domain: true } }),
      );
      const domainById = new Map(rows.map((row) => [row.id, row.domain]));
      const items = ids.filter((id) => domainById.has(id)).map((id) => ({ id, host: hostOf(domainById.get(id)) }));

      const report = await runQueue(
        items,
        {
          process: (id) => processSingleItem(orgId, id),
          claim: (id) => claimSignal(orgId, id, leaseMs),
          release: (id) => releaseSignal(orgId, id),
          ...deps,
        },
        { ...queueOptions, startedAt },
      );
      console.log(
        `[process-queue] org=${orgId} procesadas=${report.processed.length} saltadas=${report.skipped.length} ` +
          `fallidas=${report.failed.length} pendientes=${report.leftPending.length} profundidad=${chainDepth}`,
      );
      // Quedaron señales sin arrancar por presupuesto y hubo progreso: reencadenar
      // (el plan Hobby no permite crons frecuentes). Dentro del mismo `after`, antes de terminar.
      if (shouldChain(report, chainDepth)) {
        await chain(orgId, chainDepth + 1);
      } else if (report.leftPending.length > 0) {
        console.log(
          `[process-queue] org=${orgId} no se reencadena (procesadas=${report.processed.length}, profundidad=${chainDepth}); ` +
            "lo pendiente lo recoge el cron diario",
        );
      }
    } catch (error) {
      console.error(`[process-queue] org=${orgId} falló:`, error);
    }
  });
}
