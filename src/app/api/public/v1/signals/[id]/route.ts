/**
 * #4 `GET /api/public/v1/signals/{id}` — ficha completa de una señal del banco.
 *
 * Un id que no existe EN EL BANCO DE QUIEN PREGUNTA devuelve 404, nunca 403.
 * Dos razones. Una es por rol: para un `member` una señal `pending` no existe
 * (public-visibility.ts), y un 403 confirmaría que hay material sin publicar
 * detrás del id. La otra es entre tenants: un 403
 * confirmaría que el id SÍ existe, solo que en el banco de OTRO tenant —y eso es
 * exactamente el tipo de fuga entre bancos que `ownerId` en la lista negra de
 * public-dto.ts existe para evitar. El 404 no distingue "no existe" de "es de
 * otro tenant", y esa indistinción es la garantía.
 */
import type { NextRequest } from "next/server";
import { withOwner } from "@/lib/tenant-db";
import { PublicApiError } from "@/lib/public-api-auth";
import { handleOptions, ok, withPublicApi, type PublicAuthContext } from "@/lib/public-api-response";
import { linkVisibilityWhere, withSignalVisibility } from "@/lib/public-visibility";
import { SIGNAL_DETAIL_SELECT, toSignalDetail } from "@/lib/public-dto";

export const runtime = "nodejs";

const NOT_FOUND = "No existe una señal con ese id en tu banco.";

async function handler(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
  { ownerId, orgRole }: PublicAuthContext,
) {
  // Next 16: `params` es una Promise.
  const { id } = await ctx.params;

  // Búsqueda de la señal y conteo de vecinos en la misma transacción: es lectura
  // pura (sin LLM/HTTP de por medio, CLAUDE.md §2) y el segundo query depende de
  // que el primero haya confirmado que la señal es de este tenant.
  const result = await withOwner(ownerId, async (tx) => {
    // Visibilidad por rol: para un `member` una señal `pending` no existe, así
    // que cae en el mismo 404 que un id inexistente o de otro tenant.
    const item = await tx.likedItem.findFirst({
      where: withSignalVisibility({ orgRole }, { id }),
      select: SIGNAL_DETAIL_SELECT,
    });
    if (!item) return null;

    // Vecinos: aristas de `semantic_links` con un extremo en esta señal. RLS
    // acota ambos extremos al tenant; `linkVisibilityWhere` acota además ambos
    // extremos a lo que el rol puede ver. No basta con "el job de grafo solo
    // enlaza publicadas": una señal que volvió a `pending` conserva sus aristas
    // hasta la siguiente corrida, y un member no debe contarla. Mismo criterio
    // que `/signals/{id}/neighbors`, para que el conteo cuadre con la lista.
    const neighborCount = await tx.semanticLink.count({
      where: { AND: [{ OR: [{ itemAId: id }, { itemBId: id }] }, linkVisibilityWhere({ orgRole })] },
    });

    return { item, neighborCount };
  });

  if (!result) {
    throw new PublicApiError("not_found", NOT_FOUND, 404);
  }

  return ok(toSignalDetail(result.item, result.neighborCount), { cache: "short", request });
}

export const GET = withPublicApi(handler);

export function OPTIONS(request: Request) {
  return handleOptions(request);
}
