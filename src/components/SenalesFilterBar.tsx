"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  DEFAULT_SENALES_FILTERS,
  HORIZON_FILTERS,
  HORIZON_FILTER_LABELS,
  SENALES_SORTS,
  SENALES_SORT_LABELS,
  UNCATEGORIZED,
  hasActiveFilters,
  senalesFiltersToParams,
  type HorizonFilter,
  type SenalesFilters,
  type SenalesSort,
} from "@/lib/senales-query";
import { PESTEL_DIMENSIONS } from "@/config/pestel";

const SEARCH_DEBOUNCE_MS = 350;

export type SenalesCategoryOption = { name: string; count: number };

/**
 * Filtros de /senales. La fuente de verdad es la URL: cada cambio hace
 * `router.replace` y la página (Server Component) vuelve a leer el banco con los
 * filtros nuevos. Cambiar un filtro vuelve siempre a la página 1.
 */
export function SenalesFilterBar({
  filters,
  categories,
  uncategorized,
  resultCount,
}: {
  filters: SenalesFilters;
  categories: SenalesCategoryOption[];
  uncategorized: number;
  resultCount: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [search, setSearch] = useState(filters.search);
  const lastPushedSearch = useRef(filters.search);

  // Lo que la persona ve en pantalla: los filtros de la URL + el texto que
  // todavía no salió por el debounce (así un clic en un filtro no lo pierde).
  const current: SenalesFilters = { ...filters, search };

  function apply(next: SenalesFilters) {
    lastPushedSearch.current = next.search;
    const query = senalesFiltersToParams({ ...next, page: 1 }).toString();
    startTransition(() => {
      router.replace(query ? `/senales?${query}` : "/senales", { scroll: false });
    });
  }

  // La búsqueda va con debounce: no una navegación por tecla.
  useEffect(() => {
    if (search === lastPushedSearch.current) return;
    const timer = setTimeout(() => {
      apply({ ...filters, search });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // `filters` cambia con cada navegación; solo interesa reaccionar al texto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  function toggle<T extends string>(list: T[], value: T): T[] {
    return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  }

  const chip = (active: boolean) =>
    `label-mono border px-2 py-1 text-[10px] transition-colors duration-150 ${
      active ? "border-ink bg-ink text-brand-white" : "border-hairline text-ink-subtle hover:border-ink hover:text-ink"
    }`;

  return (
    <div className="flex flex-col gap-3 border border-hairline bg-surface-1 p-3" aria-busy={pending}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Buscar en título, dominio, enlace o nota…"
          aria-label="Buscar señales"
          className="min-w-48 flex-1 border border-hairline bg-canvas px-3 py-1.5 text-sm text-ink outline-none transition-colors duration-150 placeholder:text-ink-tertiary focus:border-ink"
        />
        <label className="flex items-center gap-2 text-xs text-ink-subtle">
          Orden
          <select
            value={filters.sort}
            onChange={(event) => apply({ ...current, sort: event.target.value as SenalesSort })}
            className="border border-hairline bg-canvas px-2 py-1.5 text-xs text-ink outline-none focus:border-ink"
          >
            {SENALES_SORTS.map((sort) => (
              <option key={sort} value={sort}>
                {SENALES_SORT_LABELS[sort]}
              </option>
            ))}
          </select>
        </label>
        {hasActiveFilters(current) && (
          <button
            type="button"
            onClick={() => {
              setSearch("");
              apply({ ...DEFAULT_SENALES_FILTERS, sort: filters.sort });
            }}
            className="text-xs text-ink-subtle underline-offset-2 hover:text-ink hover:underline"
          >
            Limpiar
          </button>
        )}
      </div>

      <FilterRow label="Horizonte">
        {HORIZON_FILTERS.map((h: HorizonFilter) => (
          <button
            key={h}
            type="button"
            aria-pressed={filters.horizons.includes(h)}
            onClick={() => apply({ ...current, horizons: HORIZON_FILTERS.filter((x) => toggle(filters.horizons, h).includes(x)) })}
            className={chip(filters.horizons.includes(h))}
          >
            {HORIZON_FILTER_LABELS[h]}
          </button>
        ))}
      </FilterRow>

      <FilterRow label="PESTEL">
        {PESTEL_DIMENSIONS.map((dim) => (
          <button
            key={dim.key}
            type="button"
            aria-pressed={filters.pestel.includes(dim.key)}
            onClick={() =>
              apply({
                ...current,
                pestel: PESTEL_DIMENSIONS.map((d) => d.key).filter((k) => toggle(filters.pestel, dim.key).includes(k)),
              })
            }
            className={chip(filters.pestel.includes(dim.key))}
          >
            {dim.letter} · {dim.label}
          </button>
        ))}
      </FilterRow>

      {(categories.length > 0 || uncategorized > 0) && (
        <FilterRow label="Categoría">
          {categories.map((option) => (
            <button
              key={option.name}
              type="button"
              aria-pressed={filters.categories.includes(option.name)}
              onClick={() => apply({ ...current, categories: toggle(filters.categories, option.name) })}
              className={chip(filters.categories.includes(option.name))}
            >
              {option.name} <span className="opacity-60">{option.count}</span>
            </button>
          ))}
          {uncategorized > 0 && (
            <button
              type="button"
              aria-pressed={filters.categories.includes(UNCATEGORIZED)}
              onClick={() => apply({ ...current, categories: toggle(filters.categories, UNCATEGORIZED) })}
              className={chip(filters.categories.includes(UNCATEGORIZED))}
            >
              Sin categoría <span className="opacity-60">{uncategorized}</span>
            </button>
          )}
        </FilterRow>
      )}

      <p className="text-xs text-ink-tertiary">
        {pending ? "Filtrando…" : `${resultCount} ${resultCount === 1 ? "resultado" : "resultados"}`}
      </p>
    </div>
  );
}

function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="label-mono w-20 shrink-0 text-[10px] text-ink-tertiary">{label}</span>
      {children}
    </div>
  );
}
