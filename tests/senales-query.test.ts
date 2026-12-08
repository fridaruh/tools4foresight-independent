import { describe, expect, it } from "vitest";
import {
  DEFAULT_SENALES_FILTERS,
  SENALES_MAX_PAGE,
  SENALES_PAGE_SIZE,
  buildSenalesWhere,
  hasActiveFilters,
  parseSenalesParams,
  senalesFiltersToParams,
  senalesOrderBy,
  senalesSkip,
  signalHorizon,
  totalPages,
} from "@/lib/senales-query";

const parse = (q: string) => parseSenalesParams(new URLSearchParams(q));

describe("parseSenalesParams", () => {
  it("sin parámetros da los filtros por defecto", () => {
    expect(parse("")).toEqual(DEFAULT_SENALES_FILTERS);
  });

  it("descarta valores desconocidos y deduplica", () => {
    const f = parse("horizon=H3,foo,H1,H1&pestel=legal,xx,political&sort=nope&page=-3");
    expect(f.horizons).toEqual(["H1", "H3"]);
    expect(f.pestel).toEqual(["political", "legal"]);
    expect(f.sort).toBe("addedAt");
    expect(f.page).toBe(1);
  });

  it("acepta sort=vitality, horizonte none y acota la página", () => {
    const f = parse(`sort=vitality&horizon=none&page=${SENALES_MAX_PAGE + 10}&q=  ia  `);
    expect(f.sort).toBe("vitality");
    expect(f.horizons).toEqual(["none"]);
    expect(f.page).toBe(SENALES_MAX_PAGE);
    expect(f.search).toBe("ia");
  });

  it("ida y vuelta por la URL conserva los filtros", () => {
    const f = parse("categories=AI News,Otros&pestel=social&horizon=H2,none&q=agentes&sort=vitality&page=3");
    expect(parseSenalesParams(senalesFiltersToParams(f))).toEqual(f);
  });

  it("la URL omite los valores por defecto", () => {
    expect(senalesFiltersToParams(DEFAULT_SENALES_FILTERS).toString()).toBe("");
  });
});

describe("buildSenalesWhere", () => {
  it("siempre exige publicada, aun sin filtros", () => {
    const where = buildSenalesWhere(DEFAULT_SENALES_FILTERS);
    expect(where.AND).toContainEqual({ publishStatus: "published" });
  });

  it("ningún filtro pisa la visibilidad (todo va en AND)", () => {
    const where = buildSenalesWhere({
      ...DEFAULT_SENALES_FILTERS,
      categories: ["AI News"],
      search: "x",
      horizons: ["H1", "none"],
    });
    const parts = where.AND as object[];
    expect(parts).toContainEqual({ publishStatus: "published" });
    expect(Object.keys(where)).toEqual(["AND"]);
    const horizon = parts.find((p) => JSON.stringify(p).includes("horizon")) as { OR: object[] };
    expect(horizon.OR).toContainEqual({ cluster: { is: { status: "alive", horizon: { in: ["H1"] } } } });
    expect(horizon.OR).toContainEqual({ clusterId: null });
  });

  it("no incluye ownerId (lo pone el caller dentro de withOwner)", () => {
    expect(JSON.stringify(buildSenalesWhere(DEFAULT_SENALES_FILTERS))).not.toContain("ownerId");
  });
});

describe("orden y paginación", () => {
  it("addedAt desempata por id", () => {
    expect(senalesOrderBy("addedAt")).toEqual([{ addedAt: "desc" }, { id: "desc" }]);
  });
  it("vitalidad deja los null al final", () => {
    expect(senalesOrderBy("vitality")[0]).toEqual({ vitality: { sort: "desc", nulls: "last" } });
  });
  it("skip y páginas", () => {
    expect(senalesSkip(1)).toBe(0);
    expect(senalesSkip(3)).toBe(2 * SENALES_PAGE_SIZE);
    expect(totalPages(0)).toBe(1);
    expect(totalPages(SENALES_PAGE_SIZE + 1)).toBe(2);
  });
});

describe("signalHorizon / hasActiveFilters", () => {
  it("solo temas vivos con horizonte válido", () => {
    expect(signalHorizon(null)).toBeNull();
    expect(signalHorizon({ status: "dead", horizon: "H1" })).toBeNull();
    expect(signalHorizon({ status: "alive", horizon: "H4" })).toBeNull();
    expect(signalHorizon({ status: "alive", horizon: "H2" })).toBe("H2");
  });
  it("el orden no cuenta como filtro", () => {
    expect(hasActiveFilters({ ...DEFAULT_SENALES_FILTERS, sort: "vitality" })).toBe(false);
    expect(hasActiveFilters({ ...DEFAULT_SENALES_FILTERS, horizons: ["H3"] })).toBe(true);
  });
});
