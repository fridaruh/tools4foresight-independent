/**
 * `GET /api/public/v1/meta` — resumen del banco de quien hace la llamada y
 * constantes del modelo.
 *
 * Es la primera llamada que debería hacer un agente que no conoce el corpus: le
 * dice cuánto hay, hasta cuándo llega, cuándo se recalculó el grafo por última vez
 * y con qué constantes se calculan vitalidad, muerte y aristas. Sin esto, un agente
 * razona sobre un mapa cuyo tamaño y actualidad desconoce.
 *
 * --- `signals` vs `publishedSignals` ------------------------------------------
 * El origen solo reportaba un conteo (`publishedSignals`, con `PUBLISHED_ONLY`)
 * porque esa era la única mitad del acervo visible por la API. Aquí depende del
 * ROL (public-visibility.ts). Para un `org_admin`, que ve el banco entero,
 * `counts.signals` es el total real del tenant y `counts.publishedSignals` es el
 * subconjunto que ya pasó la curación y entra al grafo/semantic-links. Un agente
 * que solo mire `signals` sabe cuánto material hay en total; uno que compare los
 * dos sabe cuánto de eso ya está "listo" — información que antes era binaria
 * (visible o no) y ahora es explícita. Para un `member`, que solo ve publicadas,
 * los dos números coinciden: no hay "pendientes" que contarle.
 *
 * `dateRange` (`earliestLikedAt`/`latestLikedAt`) se calcula sobre lo que el rol
 * ve (el banco completo para un org_admin, no solo lo publicado): responde "¿desde cuándo estoy guardando esto?",
 * una pregunta sobre el hábito de curación, no sobre el grafo.
 * ---------------------------------------------------------------------------------
 */
import type { NextRequest } from "next/server";
import { handleOptions, ok, withPublicApi, type PublicAuthContext } from "@/lib/public-api-response";
import { linkVisibilityWhere, withSignalVisibility } from "@/lib/public-visibility";
import { withOwner } from "@/lib/tenant-db";
import { toMeta } from "@/lib/public-dto";

export const runtime = "nodejs";

async function handler(
  request: NextRequest,
  _ctx: unknown,
  { ownerId, orgRole }: PublicAuthContext,
) {
  // Todo conteo o fecha que mire señales pasa por la visibilidad del rol: para un
  // `member` el banco SON las publicadas, así que `signals === publishedSignals`
  // y `dateRange`/`links` se calculan solo sobre ellas. Si no, `/meta` le diría
  // cuántas pendientes hay — información sobre material que para él no existe.
  const viewer = { orgRole };
  const visibleItems = withSignalVisibility(viewer, { ownerId });
  const result = await withOwner(ownerId, async (tx) => {
    const [
      signals,
      publishedSignals,
      themesAlive,
      themesDead,
      macroThemes,
      links,
      categories,
      snapshots,
      lastSnapshot,
      earliest,
      latest,
    ] = await Promise.all([
      tx.likedItem.count({ where: visibleItems }),
      tx.likedItem.count({ where: { ownerId, publishStatus: "published" } }),
      tx.semanticCluster.count({ where: { ownerId, status: "alive" } }),
      tx.semanticCluster.count({ where: { ownerId, status: "dead" } }),
      tx.macroCluster.count({ where: { ownerId } }),
      tx.semanticLink.count({ where: { AND: [{ ownerId }, linkVisibilityWhere(viewer)] } }),
      tx.category.count({ where: { ownerId } }),
      tx.graphSnapshot.count({ where: { ownerId } }),
      tx.graphSnapshot.findFirst({
        where: { ownerId },
        orderBy: { takenAt: "desc" },
        select: { takenAt: true },
      }),
      tx.likedItem.findFirst({
        where: visibleItems,
        orderBy: { likedAt: "asc" },
        select: { likedAt: true },
      }),
      tx.likedItem.findFirst({
        where: visibleItems,
        orderBy: { likedAt: "desc" },
        select: { likedAt: true },
      }),
    ]);

    return {
      signals,
      publishedSignals,
      themesAlive,
      themesDead,
      macroThemes,
      links,
      categories,
      snapshots,
      lastSnapshot,
      earliest,
      latest,
    };
  });

  return ok(
    toMeta({
      counts: {
        signals: result.signals,
        publishedSignals: result.publishedSignals,
        themesAlive: result.themesAlive,
        themesDead: result.themesDead,
        macroThemes: result.macroThemes,
        links: result.links,
        categories: result.categories,
        snapshots: result.snapshots,
      },
      lastGraphRunAt: result.lastSnapshot?.takenAt ?? null,
      dateRange: {
        earliestLikedAt: result.earliest?.likedAt ?? null,
        latestLikedAt: result.latest?.likedAt ?? null,
      },
    }),
    { cache: "short", request },
  );
}

export const GET = withPublicApi(handler);

export function OPTIONS(request: Request) {
  return handleOptions(request);
}
