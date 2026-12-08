import { withOwner } from "@/lib/tenant-db";
import { signalInput } from "@/lib/signal-input";
import type { InvalidRow, LinkSource, ParseResult } from "@/lib/csv-links";

export type IntakeSummary = {
  /** Señales nuevas creadas. */
  created: number;
  /** URLs que ya estaban en el banco de la organización o venían repetidas en el lote. */
  duplicates: number;
  invalid: InvalidRow[];
  /**
   * Ids de las filas que quedaron en la base para las URLs nuevas del lote. Es para
   * `scheduleProcessing`: la ruta NO lo devuelve al cliente. Si otra carga simultánea
   * insertó una de esas URLs primero, su id entra aquí también; el claim de la cola
   * evita procesarla dos veces.
   */
  createdIds: string[];
};

/**
 * Inserta un lote ya parseado (`parseLinks`) en el banco de la organización.
 *
 * Duplicados: la identidad es (owner_id, url normalizada). Se consultan las que ya
 * existen para el resumen, y `skipDuplicates` (ON CONFLICT DO NOTHING) cubre la
 * carrera con otra carga simultánea: `created` sale de lo que la base realmente
 * insertó, no de la cuenta previa. Es una sola transacción corta (sin red ni LLM).
 * El contenido NO se recupera aquí: las filas quedan `fetchStatus: "pending"` y la
 * ruta las agenda en la cola de procesamiento inmediato (src/lib/process-queue.ts);
 * el cron las recoge si la cola no alcanza.
 *
 * `addedAt`: el de la fila si la trajo (CSV); si no, UN mismo instante para todo
 * el lote (entraron juntas, y así el orden por `addedAt` es estable).
 */
export async function importSignals(opts: {
  orgId: string;
  userId: string;
  source: LinkSource;
  parsed: ParseResult;
}): Promise<IntakeSummary> {
  const { orgId, userId, source, parsed } = opts;
  const total = parsed.rows.length;
  const repeated = parsed.repeatedInBatch;
  if (total === 0) return { created: 0, duplicates: repeated, invalid: parsed.invalid, createdIds: [] };

  const batchAt = new Date();
  const { count: created, ids: createdIds } = await withOwner(
    orgId,
    async (tx) => {
      const existing = await tx.signal.findMany({
        where: { ownerId: orgId, url: { in: parsed.rows.map((row) => row.url) } },
        select: { url: true },
      });
      const existingUrls = new Set(existing.map((row) => row.url));
      const fresh = parsed.rows.filter((row) => !existingUrls.has(row.url));
      if (fresh.length === 0) return { count: 0, ids: [] as string[] };

      const result = await tx.signal.createMany({
        data: fresh.map((row) =>
          signalInput(row.url, orgId, {
            source,
            addedByUserId: userId,
            notes: row.notes,
            addedAt: row.addedAt ?? batchAt,
          }),
        ),
        skipDuplicates: true,
      });
      const rows = await tx.signal.findMany({
        where: { ownerId: orgId, url: { in: fresh.map((row) => row.url) } },
        select: { id: true },
        orderBy: [{ addedAt: "desc" }, { id: "asc" }],
      });
      return { count: result.count, ids: rows.map((row) => row.id) };
    },
    { timeoutMs: 30_000 },
  );

  return { created, duplicates: total - created + repeated, invalid: parsed.invalid, createdIds };
}
