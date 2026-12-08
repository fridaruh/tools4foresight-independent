/**
 * Backfill OPCIONAL y MANUAL del texto del artículo (`body_text`) en señales que ya
 * pasaron por el fetch viejo (fetch_status = 'success', body_text NULL), como las
 * ~749 de producción que se migraron de liked_items. NO está en `npm run qa` ni en
 * ningún cron: se corre a mano, por organización, cuando se decida.
 *
 *   npx tsx scripts/backfill-body-text.ts --owner <orgId>                # dry-run: solo cuenta
 *   npx tsx scripts/backfill-body-text.ts --owner <orgId> --apply --limit 100
 *
 * Qué hace (con --apply):
 *   - recupera el contenido con la misma librería que el pipeline (directo → Wayback →
 *     Jina), de a CONCURRENCY URLs, cada una FUERA de transacción (CLAUDE.md #2);
 *   - registra la telemetría de cada intento (operation 'fetch'), igual que el job;
 *   - escribe SOLO `body_text` (y title/description/imagen/fecha si estaban vacíos),
 *     en un `withOwner` corto por señal.
 *
 * Qué NO hace, a propósito:
 *   - NO borra nada: la regla de borrado silencioso es para señales nuevas. Una señal
 *     vieja ya está curada y analizada; si su enlace murió, se queda como está.
 *   - NO re-analiza. Las columnas tldr/impact/why_matters/category/pestel/tags quedan
 *     igual y el embedding no cambia (su texto no incluye el cuerpo). Si después se
 *     quiere que el análisis use el cuerpo, hay que poner en NULL los campos `auto`
 *     que se quieran regenerar (nunca los `*_source = 'manual'`) y dejar que los
 *     jobs los recojan: analyze solo mira las 600 más recientes y PESTEL las últimas
 *     2 semanas, y cada señal re-analizada son ~3 llamadas al modelo (cuota diaria
 *     `analyze_items`). Decisión aparte; este script no la toma.
 *
 * Costo: Jina cobra por tokens de la respuesta (provider 'jina' en /admin/consumo).
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { withOwner } from "../src/lib/tenant-db";
import { retrieveContent } from "../src/lib/content";
import { fetchAttemptsToCalls } from "../src/lib/signal-content";
import { recordProviderCalls } from "../src/lib/telemetry";

const CONCURRENCY = 4;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const ownerId = arg("owner");
  const apply = process.argv.includes("--apply");
  const limit = Number(arg("limit") ?? "50");
  if (!ownerId) {
    console.error("uso: npx tsx scripts/backfill-body-text.ts --owner <orgId> [--apply] [--limit N]");
    process.exit(1);
  }

  const where = { ownerId, fetchStatus: "success", bodyText: null };
  const total = await withOwner(ownerId, (tx) => tx.signal.count({ where }));
  console.log(`${total} señales de ${ownerId} con fetch 'success' y sin body_text.`);
  if (!apply) {
    console.log("dry-run: nada escrito. Agrega --apply (y --limit) para correrlo.");
    return;
  }

  const batch = await withOwner(ownerId, (tx) =>
    tx.signal.findMany({
      where,
      orderBy: { addedAt: "desc" },
      take: limit,
      select: { id: true, url: true, title: true, description: true, imageUrl: true, articlePublishedAt: true },
    }),
  );

  let filled = 0;
  let missed = 0;
  for (let i = 0; i < batch.length; i += CONCURRENCY) {
    await Promise.all(
      batch.slice(i, i + CONCURRENCY).map(async (s) => {
        const r = await retrieveContent(s.url);
        await recordProviderCalls(fetchAttemptsToCalls(r.attempts, { ownerId, signalId: s.id }));
        if (!r.ok) {
          missed += 1;
          console.log(`  sin contenido (se deja igual): ${s.url} — ${r.reason}`);
          return;
        }
        await withOwner(ownerId, (tx) =>
          tx.signal.updateMany({
            where: { id: s.id, ownerId, bodyText: null },
            data: {
              bodyText: r.bodyText,
              ...(!s.title && r.title ? { title: r.title } : {}),
              ...(!s.description && r.description ? { description: r.description } : {}),
              ...(!s.imageUrl && r.imageUrl ? { imageUrl: r.imageUrl } : {}),
              ...(!s.articlePublishedAt && r.articlePublishedAt ? { articlePublishedAt: r.articlePublishedAt } : {}),
            },
          }),
        );
        filled += 1;
      }),
    );
  }
  console.log(`listo: ${filled} con body_text, ${missed} sin contenido recuperable (intactas).`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
