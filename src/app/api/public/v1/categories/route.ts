/**
 * `GET /api/public/v1/categories` — catálogo de categorías del tenant, con su
 * conteo de señales.
 *
 * `LikedItem.category` es un String libre, NO una foreign key: el modelo puede
 * proponer una categoría que todavía no está en el catálogo curado. Eso es una
 * feature (así se descubren categorías nuevas), no un bug — por eso salen aquí
 * marcadas con `inCatalog: false` en vez de omitirse.
 *
 * Los conteos (y las categorías propuestas) salen de lo que el ROL ve
 * (public-visibility.ts): un `member` solo cuenta señales publicadas.
 *
 * --- Diferencia con el origen -------------------------------------------------
 * El origen (single-tenant) tenía su propia `getCategoriesOverview` en
 * `category-service.ts`, con un parámetro `publishedOnly: boolean` que aquí
 * llamaba con `true` (solo contaba señales publicadas). Este repo ya tenía su
 * PROPIA `category-service.ts` de antes (PLAN 4.3, CRUD de `/categorias`), con
 * una firma distinta: `getCategoriesOverview(tx, ownerId)`, sin ese parámetro —
 * siempre cuenta el catálogo completo del tenant. Con roles dentro de la
 * organización esa firma ya no alcanza (un member no ve pendientes), así que el
 * cálculo se hace aquí con la visibilidad del rol, ver el handler.
 * -------------------------------------------------------------------------------
 */
import type { NextRequest } from "next/server";
import { handleOptions, ok, withPublicApi, type PublicAuthContext } from "@/lib/public-api-response";
import { withOwner } from "@/lib/tenant-db";
import { withSignalVisibility } from "@/lib/public-visibility";
import { toCategory, type CategoryDTO } from "@/lib/public-dto";

export const runtime = "nodejs";

async function handler(
  request: NextRequest,
  _ctx: unknown,
  { ownerId, orgRole }: PublicAuthContext,
) {
  // Mismo cálculo que `getCategoriesOverview` (category-service.ts) —catálogo
  // ordenado + conteo agrupado por `category`—, pero con el conteo acotado a lo
  // que el ROL ve (public-visibility.ts). No se reutiliza esa función porque
  // cuenta el banco entero sin parámetro de visibilidad, y es de la UI interna:
  // un member no debe ver en `signalCount` las pendientes, ni descubrir por
  // `proposed` una categoría que solo existe en señales pendientes.
  const { catalog, grouped } = await withOwner(ownerId, async (tx) => {
    const [catalog, grouped] = await Promise.all([
      tx.category.findMany({
        where: { ownerId },
        orderBy: { position: "asc" },
        select: { name: true, description: true, examples: true, position: true, isFallback: true },
      }),
      tx.likedItem.groupBy({
        by: ["category"],
        where: withSignalVisibility({ orgRole }, { ownerId }),
        _count: { _all: true },
      }),
    ]);
    return { catalog, grouped };
  });

  const countByName = new Map<string | null, number>(grouped.map((row) => [row.category, row._count._all]));
  const knownNames = new Set(catalog.map((c) => c.name));

  const fromCatalog: CategoryDTO[] = catalog.map((category) => ({
    name: category.name,
    description: category.description,
    examples: category.examples,
    position: category.position,
    isFallback: category.isFallback,
    signalCount: countByName.get(category.name) ?? 0,
    inCatalog: true,
  }));

  // Propuestas por el modelo: no hay fila de catálogo detrás, así que no tienen
  // descripción ni ejemplos. `position: -1` las deja fuera del orden curado.
  const proposed: CategoryDTO[] = grouped
    .filter((row): row is typeof row & { category: string } => row.category !== null)
    .filter((row) => !knownNames.has(row.category))
    .map((row) => ({ name: row.category, count: row._count._all }))
    .sort((a, b) => b.count - a.count)
    .map((row) => ({
      name: row.name,
      description: "",
      examples: [],
      position: -1,
      isFallback: false,
      signalCount: row.count,
      inCatalog: false,
    }));

  const data = [...fromCatalog, ...proposed].map(toCategory);

  return ok(data, {
    cache: "static",
    request,
    meta: { count: data.length, total: data.length, hasMore: false, nextCursor: null },
  });
}

export const GET = withPublicApi(handler);

export function OPTIONS(request: Request) {
  return handleOptions(request);
}
