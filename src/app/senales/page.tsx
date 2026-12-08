import Link from "next/link";
import { requireUserPage } from "@/lib/require-user";
import { withOwner } from "@/lib/tenant-db";
import { toBoardItem } from "@/lib/board-item";
import { listFavoriteIds } from "@/lib/favorites";
import { loadSenalesPage } from "@/lib/senales";
import {
  SENALES_VISIBILITY,
  hasActiveFilters,
  parseSenalesParams,
  senalesFiltersToParams,
  totalPages,
  type SenalesFilters,
} from "@/lib/senales-query";
import { SenalesFilterBar, type SenalesCategoryOption } from "@/components/SenalesFilterBar";
import { SenalesGrid } from "@/components/SenalesGrid";

export const dynamic = "force-dynamic";
export const metadata = { title: "Señales", robots: { index: false, follow: false } };

/**
 * Explorador del banco PUBLICADO de la organización, para todas sus personas
 * (member, org_admin y platform_admin ven lo mismo: lo pendiente/descartado vive
 * en /enrich). El tenant es la organización: todo va por `withOwner(user.orgId)`.
 */
export default async function SenalesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUserPage();

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.set(key, value);
  }
  const filters = parseSenalesParams(params);

  const [page, categoryRows, favoriteIds] = await Promise.all([
    loadSenalesPage(user.orgId, filters),
    // Conteo por categoría de lo publicado (no del banco entero): las opciones del
    // filtro no deben delatar cuántas pendientes hay.
    withOwner(user.orgId, (tx) =>
      tx.signal.groupBy({
        by: ["category"],
        where: { ownerId: user.orgId, ...SENALES_VISIBILITY },
        _count: { _all: true },
      }),
    ),
    listFavoriteIds({ orgId: user.orgId, userId: user.userId }),
  ]);

  const categories: SenalesCategoryOption[] = categoryRows
    .filter((row) => row.category !== null)
    .map((row) => ({ name: row.category as string, count: row._count._all }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const uncategorized = categoryRows.find((row) => row.category === null)?._count._all ?? 0;
  const pages = totalPages(page.total);

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="section-title text-ink">Señales</h1>
        <p className="text-sm text-ink-subtle">
          {page.allTotal} {page.allTotal === 1 ? "señal publicada" : "señales publicadas"} en el banco de tu organización
        </p>
      </header>

      {page.allTotal === 0 ? (
        <div className="focus-frame flex flex-col items-center gap-3 bg-surface-1 px-6 py-20 text-center">
          <p className="section-heading text-ink">Todavía no hay señales publicadas</p>
          <p className="max-w-sm text-sm text-ink-subtle">
            El banco de tu organización se llena conforme se publican señales.
          </p>
        </div>
      ) : (
        <>
          <SenalesFilterBar
            filters={filters}
            categories={categories}
            uncategorized={uncategorized}
            resultCount={page.total}
          />

          {page.items.length === 0 ? (
            <div className="flex flex-col items-center gap-2 border border-dashed border-hairline-strong py-16 text-center">
              <p className="text-sm font-medium text-ink">
                {hasActiveFilters(filters) ? "Ninguna señal coincide con estos filtros" : "No hay señales en esta página"}
              </p>
              <p className="text-sm text-ink-subtle">Prueba quitando algún filtro.</p>
            </div>
          ) : (
            <SenalesGrid items={page.items.map(toBoardItem)} initialFavoriteIds={favoriteIds} />
          )}

          {pages > 1 && <Pagination filters={filters} pages={pages} />}
        </>
      )}
    </div>
  );
}

function Pagination({ filters, pages }: { filters: SenalesFilters; pages: number }) {
  const href = (page: number) => {
    const query = senalesFiltersToParams({ ...filters, page }).toString();
    return query ? `/senales?${query}` : "/senales";
  };
  const linkClass =
    "label-mono border border-hairline px-3 py-1.5 text-xs text-ink transition-colors duration-150 hover:border-ink";

  return (
    <nav aria-label="Paginación" className="flex items-center justify-center gap-3">
      {filters.page > 1 ? (
        <Link href={href(filters.page - 1)} className={linkClass}>
          ← Anterior
        </Link>
      ) : (
        <span className={`${linkClass} opacity-40`}>← Anterior</span>
      )}
      <span className="text-xs text-ink-subtle">
        Página {Math.min(filters.page, pages)} de {pages}
      </span>
      {filters.page < pages ? (
        <Link href={href(filters.page + 1)} className={linkClass}>
          Siguiente →
        </Link>
      ) : (
        <span className={`${linkClass} opacity-40`}>Siguiente →</span>
      )}
    </nav>
  );
}
