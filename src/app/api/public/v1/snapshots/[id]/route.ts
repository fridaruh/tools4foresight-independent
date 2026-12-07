/**
 * GET /api/public/v1/snapshots/{id} — una corrida del grafo del tenant, con el
 * estado de sus temas en ese momento.
 *
 * Caché `static` (3600s) e INMUTABLE: un snapshot es una foto del pasado, nunca
 * cambia una vez tomada. Es el único endpoint de la API pública que puede
 * cachearse una hora entera sin riesgo de servir un dato viejo como si fuera
 * fresco — lo viejo es exactamente lo que se pidió.
 *
 * `includeMembers=true` añade la membresía señal→tema de esa corrida (para un
 * `member`, solo las señales que hoy están publicadas — ver el handler) — puede ser
 * de miles de filas, así que el endpoint ENTERO va con el bucket de rate limit
 * reducido (`expensive: true`): la decisión de rate limit se toma antes de mirar
 * los query params, así que no hay forma de aplicarla solo cuando se pide el modo
 * caro.
 *
 * Un id que no exista EN EL BANCO DE QUIEN PREGUNTA responde 404, nunca 403: un
 * 403 confirmaría que el snapshot existe en el banco de OTRO tenant, la misma
 * fuga que la lista negra de `ownerId` en public-dto.ts existe para evitar. El
 * `findFirst({ where: { id, ownerId } })` de abajo hace que "no existe" y "es de
 * otro tenant" sean indistinguibles desde afuera.
 */
import type { NextRequest } from "next/server";
import { withOwner } from "@/lib/tenant-db";
import { PublicApiError } from "@/lib/public-api-auth";
import { handleOptions, ok, withPublicApi, type PublicAuthContext } from "@/lib/public-api-response";
import { seesUnpublishedSignals } from "@/lib/public-visibility";
import {
  SNAPSHOT_MEMBER_SELECT,
  SNAPSHOT_SUMMARY_SELECT,
  SNAPSHOT_THEME_ROW_SELECT,
  toSnapshotMember,
  toSnapshotSummary,
  toSnapshotThemeRow,
} from "@/lib/public-dto";

export const runtime = "nodejs";

const NOT_FOUND = "No existe un snapshot con ese id en tu banco.";

// Cap duro: pedir la membresía completa de una corrida grande no puede tumbar la
// respuesta. Si se corta, `meta.truncated` lo dice — nunca en silencio.
const MEMBERS_CAP = 5000;

async function handler(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
  { ownerId, orgRole }: PublicAuthContext,
) {
  // Next 16: `params` es una Promise.
  const { id } = await ctx.params;

  const rawInclude = request.nextUrl.searchParams.get("includeMembers");
  if (rawInclude !== null && rawInclude !== "" && rawInclude !== "true" && rawInclude !== "false") {
    throw new PublicApiError(
      "invalid_parameter",
      'El parámetro "includeMembers" debe ser true o false.',
      400,
      "includeMembers",
    );
  }
  const includeMembers = rawInclude === "true";

  // Todo en la misma `withOwner`: lectura pura, sin LLM/HTTP de por medio
  // (CLAUDE.md §2). El `tx` es un cliente pelado, así que `ownerId` se repite a
  // mano en cada `where` como segunda barrera además de RLS (igual que
  // `public-horizons.ts`).
  const result = await withOwner(ownerId, async (tx) => {
    const snapshot = await tx.graphSnapshot.findFirst({
      where: { id, ownerId },
      select: SNAPSHOT_SUMMARY_SELECT,
    });
    if (!snapshot) return null;

    const themes = await tx.graphSnapshotCluster.findMany({
      where: { snapshotId: id, ownerId },
      select: SNAPSHOT_THEME_ROW_SELECT,
      orderBy: [{ vitality: "desc" }, { clusterId: "desc" }],
    });

    if (!includeMembers) {
      return { snapshot, themes, members: undefined, truncated: false };
    }

    // Visibilidad por rol (public-visibility.ts). `graph_snapshot_members` no
    // tiene relación Prisma con `liked_items` (es una foto: guarda el id aunque
    // la señal ya no exista), así que para un `member` el cruce va en SQL: solo
    // miembros cuya señal existe HOY y está publicada. La corrida del grafo solo
    // mete publicadas, pero una señal pudo volver a `pending` después, y su id
    // aquí le confirmaría a un member que existe. El filtro va en la consulta y
    // no después, para que `MEMBERS_CAP`/`truncated` cuenten lo que se devuelve.
    // Raw SQL dentro de `withOwner` y con `owner_id` en ambas tablas (CLAUDE.md §1).
    const rows = seesUnpublishedSignals({ orgRole })
      ? await tx.graphSnapshotMember.findMany({
          where: { snapshotId: id, ownerId },
          select: SNAPSHOT_MEMBER_SELECT,
          orderBy: [{ vitality: "desc" }, { itemId: "desc" }],
          take: MEMBERS_CAP + 1,
        })
      : await tx.$queryRaw<{ itemId: string; clusterId: string | null; vitality: number }[]>`
          SELECT m.item_id AS "itemId", m.cluster_id AS "clusterId", m.vitality AS "vitality"
          FROM graph_snapshot_members m
          JOIN liked_items li ON li.id = m.item_id AND li.owner_id = ${ownerId}
          WHERE m.snapshot_id = ${id}
            AND m.owner_id = ${ownerId}
            AND li.publish_status = 'published'
          ORDER BY m.vitality DESC, m.item_id DESC
          LIMIT ${MEMBERS_CAP + 1}
        `;
    const truncated = rows.length > MEMBERS_CAP;
    const members = (truncated ? rows.slice(0, MEMBERS_CAP) : rows).map(toSnapshotMember);

    return { snapshot, themes, members, truncated };
  });

  if (!result) {
    throw new PublicApiError("not_found", NOT_FOUND, 404);
  }

  const { snapshot, themes, members, truncated } = result;

  return ok(
    {
      ...toSnapshotSummary(snapshot),
      themes: themes.map(toSnapshotThemeRow),
      ...(members ? { members } : {}),
    },
    {
      cache: "static",
      request,
      meta: {
        count: themes.length,
        hasMore: false,
        nextCursor: null,
        ...(truncated ? { truncated: true } : {}),
      },
    },
  );
}

export const GET = withPublicApi(handler, { expensive: true });

export function OPTIONS(request: Request) {
  return handleOptions(request);
}
