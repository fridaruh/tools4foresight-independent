/**
 * `GET /api/public/v1/pestel` — las seis dimensiones PESTEL con su conteo de
 * señales, dentro del banco de quien hace la llamada.
 *
 * Cada señal lleva HASTA DOS dimensiones, así que la suma de `signalCount` puede
 * superar el total de señales del banco. No es un error de conteo: es que una
 * señal sobre regulación de IA cuenta a la vez en Legal y en Tecnológico.
 *
 * Se cuenta lo que el ROL puede ver (public-visibility.ts): el banco completo
 * para un `org_admin`, solo las publicadas para un `member` — igual que
 * `horizonCounts` (public-horizons.ts) y `/categories`, para que los tres
 * endpoints de agregados cuadren entre sí y con `/signals`.
 */
import type { NextRequest } from "next/server";
import { handleOptions, ok, withPublicApi, type PublicAuthContext } from "@/lib/public-api-response";
import { withSignalVisibility } from "@/lib/public-visibility";
import { withOwner } from "@/lib/tenant-db";
import { PESTEL_DIMENSIONS } from "@/config/pestel";
import { toPestel } from "@/lib/public-dto";

export const runtime = "nodejs";

async function handler(
  request: NextRequest,
  _ctx: unknown,
  { ownerId, orgRole }: PublicAuthContext,
) {
  // `pestel` es un String[] de Postgres: `has` traduce a `= ANY(...)`, así que
  // son seis conteos baratos en la base en vez de traer todas las filas y contar
  // en memoria. `ownerId` va en el `where` de cada uno (CLAUDE.md §1) aunque RLS
  // ya lo garantice dentro de `withOwner`: es la barrera de aplicación escrita a
  // mano, porque aquí el cliente es un `tx` pelado (mismo patrón que
  // public-horizons.ts).
  const counts = await withOwner(ownerId, (tx) =>
    Promise.all(
      PESTEL_DIMENSIONS.map((dimension) =>
        tx.likedItem.count({
          where: withSignalVisibility({ orgRole }, { ownerId, pestel: { has: dimension.key } }),
        }),
      ),
    ),
  );

  const data = PESTEL_DIMENSIONS.map((dimension, index) => toPestel(dimension, counts[index] ?? 0));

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
