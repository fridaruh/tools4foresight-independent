/**
 * Lecturas del explorador /senales (servidor). Toda lectura va dentro de
 * `withOwner(orgId)` y lleva `ownerId` en el `where` (CLAUDE.md §1), y toda señal
 * —la pedida y sus vecinas— pasa por `SENALES_VISIBILITY` (solo publicadas).
 */
import { withOwner } from "@/lib/tenant-db";
import {
  SENALES_PAGE_SIZE,
  SENALES_VISIBILITY,
  buildSenalesWhere,
  senalesOrderBy,
  senalesSkip,
  signalHorizon,
  type SenalesFilters,
} from "@/lib/senales-query";
import { scoreStrength } from "@/lib/public-dto";
import type { HorizonKey } from "@/lib/horizons";
import type { Signal } from "@/generated/prisma/client";

/** Cuántas vecinas semánticas se muestran en el detalle. */
const NEIGHBORS_LIMIT = 8;

export type SenalesPage = {
  items: Signal[];
  /** Total que cumple los filtros. */
  total: number;
  /** Total publicado del banco (sin filtros). */
  allTotal: number;
};

export async function loadSenalesPage(orgId: string, filters: SenalesFilters): Promise<SenalesPage> {
  const where = { AND: [buildSenalesWhere(filters), { ownerId: orgId }] };
  return withOwner(orgId, async (tx) => {
    const [items, total, allTotal] = await Promise.all([
      tx.signal.findMany({
        where,
        orderBy: senalesOrderBy(filters.sort),
        skip: senalesSkip(filters.page),
        take: SENALES_PAGE_SIZE,
      }),
      tx.signal.count({ where }),
      tx.signal.count({ where: { ownerId: orgId, ...SENALES_VISIBILITY } }),
    ]);
    return { items, total, allTotal };
  });
}

export type SenalNeighbor = {
  id: string;
  title: string | null;
  url: string;
  domain: string;
  /** Nunca el porcentaje: a una persona se le muestra fuerte/media/débil. */
  strength: "fuerte" | "media" | "debil";
};

export type SenalDetail = {
  signal: Signal;
  cluster: { id: string; name: string; status: string; horizon: string | null } | null;
  horizon: HorizonKey | null;
  neighbors: SenalNeighbor[];
};

/**
 * Una señal del banco de `orgId`, o `null` si no existe, es de otra organización
 * o no está publicada — el mismo `null` para los tres casos (el caller responde
 * 404 y no confirma nada). Aplica a todos los roles: /senales solo muestra lo
 * publicado.
 */
export async function loadSenalDetail(orgId: string, id: string): Promise<SenalDetail | null> {
  return withOwner(orgId, async (tx) => {
    const signal = await tx.signal.findFirst({
      where: { ownerId: orgId, id, ...SENALES_VISIBILITY },
      include: { cluster: { select: { id: true, name: true, status: true, horizon: true } } },
    });
    if (!signal) return null;

    // El par en semantic_links va en cualquier orden: se buscan los dos lados y se
    // normaliza "el otro extremo". El otro extremo también tiene que estar
    // publicado: una señal que volvió a `pending` conserva sus aristas hasta la
    // siguiente corrida del grafo.
    const links = await tx.semanticLink.findMany({
      where: {
        ownerId: orgId,
        OR: [
          { itemAId: id, itemB: { ...SENALES_VISIBILITY } },
          { itemBId: id, itemA: { ...SENALES_VISIBILITY } },
        ],
      },
      orderBy: [{ score: "desc" }, { id: "asc" }],
      take: NEIGHBORS_LIMIT,
      select: {
        score: true,
        itemAId: true,
        itemA: { select: { id: true, title: true, url: true, domain: true } },
        itemB: { select: { id: true, title: true, url: true, domain: true } },
      },
    });

    const { cluster, ...rest } = signal;
    return {
      signal: rest as Signal,
      cluster,
      horizon: signalHorizon(cluster),
      neighbors: links.map((link) => {
        const other = link.itemAId === id ? link.itemB : link.itemA;
        return { ...other, strength: scoreStrength(link.score) };
      }),
    };
  });
}
