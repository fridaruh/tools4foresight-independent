/**
 * Visibilidad de señales por ROL dentro de la organización (API pública y MCP).
 *
 * ═══ LA REGLA, EN UN SOLO SITIO ══════════════════════════════════════════════
 *   - `org_admin` ve el banco entero de su organización; `publishStatus` le llega
 *     como dato de curaduría (published = revisada, pending = en la bandeja).
 *   - `member` ve SOLO señales `published`. Una `pending` no existe para él: no
 *     sale en listas, no cuenta en ningún agregado, `/signals/{id}` responde 404
 *     (el mismo 404 que un id inexistente o de otro tenant: nada que distinga "no
 *     existe" de "existe pero no es para ti"), y no aparece como vecina, como
 *     miembro de un tema ni como nodo del grafo.
 *
 * Todo endpoint que devuelva o cuente señales (`liked_items`) compone su `where`
 * con `signalVisibilityWhere(viewer)` o, si la señal va por una relación
 * (`semantic_links.itemA/itemB`), con `signalRelationVisibility(viewer)`. La regla
 * no se reescribe a mano en ningún route handler: si cambia (p. ej. un rol nuevo),
 * cambia aquí.
 *
 * ═══ ESTE ARCHIVO TAMPOCO AÍSLA TENANTS ══════════════════════════════════════
 * Igual que public-query.ts: estos `where` NO llevan `ownerId`. El aislamiento
 * entre organizaciones lo dan `withOwner()` + RLS. Esto es una regla DENTRO del
 * banco de una organización (quién de sus personas ve qué), no entre bancos.
 *
 * Mínimo privilegio: cualquier rol que no sea exactamente `org_admin` se trata
 * como `member` (mismo criterio que `normalizeOrgRole` en organizations.ts).
 *
 * Por qué no basta con "temas/grafo ya se construyen sobre publicadas": es cierto
 * para la corrida del grafo (src/lib/jobs/graph.ts lee solo `published`), pero una
 * señal puede volver a `pending` desde /enrich DESPUÉS de esa corrida y conservar
 * hasta la siguiente su `clusterId`, sus `semantic_links`, su lugar en
 * `lastMemberIds` y en `graph_snapshot_members`. Por eso el filtro se aplica
 * también en esas vías y no solo en `/signals`.
 */
import type { Prisma } from "@/generated/prisma/client";
import type { OrgRole } from "@/lib/organizations";

/** Lo mínimo que hace falta saber de quien pregunta para decidir qué ve. */
export type SignalViewer = { orgRole: OrgRole };

/** `true` solo para `org_admin`. Todo lo demás (incluido un valor inesperado) es `member`. */
export function seesUnpublishedSignals(viewer: SignalViewer): boolean {
  return viewer.orgRole === "org_admin";
}

const PUBLISHED_ONLY: Prisma.LikedItemWhereInput = { publishStatus: "published" };

/**
 * Cláusula de visibilidad sobre `liked_items`. `{}` (sin restricción) para
 * `org_admin`; `{ publishStatus: "published" }` para `member`. Pensada para ir
 * dentro de un `AND` junto al resto del `where` — ver `withSignalVisibility`.
 *
 * Devuelve siempre un objeto nuevo: nadie puede mutar la constante compartida.
 */
export function signalVisibilityWhere(viewer: SignalViewer): Prisma.LikedItemWhereInput {
  return seesUnpublishedSignals(viewer) ? {} : { ...PUBLISHED_ONLY };
}

/** `where` existente + la regla de visibilidad, combinados con `AND` (nunca fusionando claves). */
export function withSignalVisibility(
  viewer: SignalViewer,
  where: Prisma.LikedItemWhereInput,
): Prisma.LikedItemWhereInput {
  return seesUnpublishedSignals(viewer) ? where : { AND: [where, { ...PUBLISHED_ONLY }] };
}

/**
 * La misma regla para un extremo de relación (`semanticLink.itemA` / `itemB`).
 * `undefined` para `org_admin`: así el caller hace
 * `...(vis ? { itemB: vis } : {})` y para el admin no se agrega ningún JOIN.
 */
export function signalRelationVisibility(viewer: SignalViewer): Prisma.LikedItemWhereInput | undefined {
  return seesUnpublishedSignals(viewer) ? undefined : { ...PUBLISHED_ONLY };
}

/**
 * `where` de `semantic_links` cuyos DOS extremos son visibles. Para contar o listar
 * aristas sin filtrar señales ocultas por el otro lado.
 */
export function linkVisibilityWhere(viewer: SignalViewer): Prisma.SemanticLinkWhereInput {
  const vis = signalRelationVisibility(viewer);
  return vis ? { itemA: vis, itemB: { ...vis } } : {};
}
