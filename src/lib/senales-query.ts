/**
 * Filtros, orden y paginación del explorador /senales. Lógica pura (sin Prisma en
 * runtime): la usan la página (servidor), la barra de filtros (cliente) y los tests.
 *
 * /senales es el explorador del banco PUBLICADO para todas las personas de la
 * organización, sin importar el rol: `member`, `org_admin` y `platform_admin` ven
 * aquí lo mismo (lo pendiente/descartado vive en /enrich). Por eso la visibilidad
 * es la de `member` (public-visibility.ts) para todos, y va SIEMPRE en el `where`.
 *
 * Igual que signals-query.ts, estos `where` NO aíslan tenants: el aislamiento entre
 * organizaciones lo dan `withOwner(orgId)` + RLS, y el caller agrega `ownerId`.
 */
import type { Prisma } from "@/generated/prisma/client";
import { buildWhere, UNCATEGORIZED } from "@/lib/signals-query";
import { signalVisibilityWhere } from "@/lib/public-visibility";
import { HORIZONS, isHorizon, type HorizonKey } from "@/lib/horizons";
import { normalizePestel } from "@/config/pestel";

export { UNCATEGORIZED };

/** Visibilidad de /senales: solo publicadas, para todos los roles. */
export const SENALES_VISIBILITY: Prisma.SignalWhereInput = signalVisibilityWhere({ orgRole: "member" });

export const SENALES_PAGE_SIZE = 60;
/** Tope de página: más allá no hay uso real y un `skip` enorme es caro. */
export const SENALES_MAX_PAGE = 500;

export const SENALES_SORTS = ["addedAt", "vitality"] as const;
export type SenalesSort = (typeof SENALES_SORTS)[number];

export const SENALES_SORT_LABELS: Record<SenalesSort, string> = {
  addedAt: "Más recientes",
  vitality: "Más vitales",
};

/** H1/H2/H3, o `none`: señales sin tema, en un tema muerto o sin horizonte. */
export const HORIZON_FILTERS = [...HORIZONS, "none"] as const;
export type HorizonFilter = (typeof HORIZON_FILTERS)[number];

export const HORIZON_FILTER_LABELS: Record<HorizonFilter, string> = {
  H1: "H1",
  H2: "H2",
  H3: "H3",
  none: "Sin horizonte",
};

export type SenalesFilters = {
  /** Vacío = todas. Admite `UNCATEGORIZED`. */
  categories: string[];
  /** Vacío = todas las dimensiones (claves de config/pestel.ts). */
  pestel: string[];
  /** Vacío = todos los horizontes. */
  horizons: HorizonFilter[];
  /** Texto libre sobre título, dominio, URL y nota. */
  search: string;
  sort: SenalesSort;
  /** 1-based. */
  page: number;
};

export const DEFAULT_SENALES_FILTERS: SenalesFilters = {
  categories: [],
  pestel: [],
  horizons: [],
  search: "",
  sort: "addedAt",
  page: 1,
};

function isSort(value: string | null): value is SenalesSort {
  return value !== null && (SENALES_SORTS as readonly string[]).includes(value);
}

function splitList(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

function parsePage(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return 1;
  return Math.min(n, SENALES_MAX_PAGE);
}

/** URL -> filtros. Todo valor desconocido se descarta (nunca llega al `where`). */
export function parseSenalesParams(params: URLSearchParams): SenalesFilters {
  const sort = params.get("sort");
  const wantedHorizons = new Set(splitList(params.get("horizon")));
  return {
    categories: splitList(params.get("categories")),
    pestel: normalizePestel(splitList(params.get("pestel"))),
    // En el orden canónico (H1, H2, H3, none), sin importar el de la URL.
    horizons: HORIZON_FILTERS.filter((h) => wantedHorizons.has(h)),
    search: (params.get("q") ?? "").trim().slice(0, 200),
    sort: isSort(sort) ? sort : DEFAULT_SENALES_FILTERS.sort,
    page: parsePage(params.get("page")),
  };
}

/** Filtros -> URL. Omite los valores por defecto para que la URL quede corta. */
export function senalesFiltersToParams(filters: SenalesFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.categories.length > 0) params.set("categories", filters.categories.join(","));
  if (filters.pestel.length > 0) params.set("pestel", filters.pestel.join(","));
  if (filters.horizons.length > 0) params.set("horizon", filters.horizons.join(","));
  if (filters.search.trim()) params.set("q", filters.search.trim());
  if (filters.sort !== DEFAULT_SENALES_FILTERS.sort) params.set("sort", filters.sort);
  if (filters.page > 1) params.set("page", String(filters.page));
  return params;
}

export function hasActiveFilters(filters: SenalesFilters): boolean {
  return (
    filters.categories.length > 0 ||
    filters.pestel.length > 0 ||
    filters.horizons.length > 0 ||
    filters.search.trim() !== ""
  );
}

/**
 * El horizonte de una señal es el de su tema, si el tema está VIVO. Una señal sin
 * tema, en un tema muerto (fósil) o en un tema todavía sin horizonte no tiene.
 */
export function signalHorizon(
  cluster: { status: string; horizon: string | null } | null | undefined,
): HorizonKey | null {
  if (!cluster || cluster.status !== "alive") return null;
  return isHorizon(cluster.horizon) ? cluster.horizon : null;
}

function horizonClause(horizons: HorizonFilter[]): Prisma.SignalWhereInput | null {
  if (horizons.length === 0) return null;
  const named = horizons.filter((h): h is HorizonKey => h !== "none");
  const clauses: Prisma.SignalWhereInput[] = [];
  if (named.length > 0) {
    clauses.push({ cluster: { is: { status: "alive", horizon: { in: named } } } });
  }
  if (horizons.includes("none")) {
    // Espejo exacto de `signalHorizon(...) === null`.
    clauses.push({ clusterId: null });
    clauses.push({ cluster: { is: { status: { not: "alive" } } } });
    clauses.push({ cluster: { is: { horizon: null } } });
    clauses.push({ cluster: { is: { horizon: { notIn: [...HORIZONS] } } } });
  }
  return { OR: clauses };
}

/**
 * `where` del explorador: filtros de la persona + SIEMPRE solo publicadas. Las
 * piezas se combinan con `AND` (nunca fusionando claves), así ningún filtro pisa
 * a la regla de visibilidad. Sin `ownerId`: lo agrega el caller dentro de
 * `withOwner`.
 */
export function buildSenalesWhere(filters: SenalesFilters): Prisma.SignalWhereInput {
  const parts: Prisma.SignalWhereInput[] = [
    buildWhere({
      range: "all",
      categories: filters.categories,
      pestel: filters.pestel,
      search: filters.search,
    }),
  ];
  const horizon = horizonClause(filters.horizons);
  if (horizon) parts.push(horizon);
  parts.push({ ...SENALES_VISIBILITY });
  return { AND: parts };
}

/**
 * Orden. `id` desempata siempre: `addedAt` tiene empates (un CSV entra entero en el
 * mismo instante) y sin desempate la paginación por offset repetiría o saltaría filas.
 * En vitalidad, las señales sin calcular (`null`) van al final.
 */
export function senalesOrderBy(sort: SenalesSort): Prisma.SignalOrderByWithRelationInput[] {
  if (sort === "vitality") {
    return [{ vitality: { sort: "desc", nulls: "last" } }, { addedAt: "desc" }, { id: "desc" }];
  }
  return [{ addedAt: "desc" }, { id: "desc" }];
}

export function senalesSkip(page: number): number {
  return (Math.min(Math.max(1, Math.trunc(page)), SENALES_MAX_PAGE) - 1) * SENALES_PAGE_SIZE;
}

export function totalPages(total: number): number {
  return Math.max(1, Math.min(SENALES_MAX_PAGE, Math.ceil(total / SENALES_PAGE_SIZE)));
}
