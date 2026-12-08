import { CategoryBadge } from "@/components/CategoryBadge";
import { RunJobButton } from "@/components/RunJobButton";
import { CategoryEditor, type CategoryDTO } from "@/components/CategoryEditor";
import { getCategoriesOverview } from "@/lib/category-service";
import { requireUserPage } from "@/lib/require-user";
import { withOwner } from "@/lib/tenant-db";
import { SourcesBoard } from "@/components/SourcesBoard";
import { summarizeSources } from "@/lib/sources";

export const dynamic = "force-dynamic";

/**
 * `/categorias` (PLAN 4.3): el catálogo del tenant, editable, con distribución
 * y propuestas del modelo. Todo se carga aquí (server component) vía
 * `withOwner`; `CategoryEditor` recibe las props ya resueltas y cada mutación
 * termina en `router.refresh()`, que vuelve a correr este componente.
 */
export default async function CategoriasPage() {
  const user = await requireUserPage();

  const isAdmin = user.orgRole === "org_admin";
  // member es lector: solo cuenta y ve lo publicado.
  const visible = isAdmin ? {} : { publishStatus: "published" as const };
  const ownerId = user.orgId;

  const { categories, distribution, uncategorizedCount, proposed, lowConfidence, sources } = await withOwner(
    ownerId,
    async (tx) => {
      const overview = await getCategoriesOverview(tx, ownerId);
      const lowConfidence = await tx.signal.findMany({
        where: { ownerId, ...visible, categoryConfidence: { lt: 0.6 }, categorySource: "auto" },
        orderBy: { categoryConfidence: "asc" },
        take: 15,
        select: {
          id: true,
          category: true,
          categoryConfidence: true,
          categoryReasoning: true,
          title: true,
          url: true,
          domain: true,
        },
      });
      const sourceRows = await tx.signal.findMany({
        where: { ownerId, ...visible },
        select: { source: true, domain: true },
      });
      if (!isAdmin) {
        // getCategoriesOverview cuenta todo el banco; el lector solo ve lo publicado.
        const grouped = await tx.signal.groupBy({
          by: ["category"],
          where: { ownerId, publishStatus: "published" },
          _count: { _all: true },
        });
        const countByName = new Map(grouped.map((row) => [row.category, row._count._all]));
        overview.distribution = overview.categories.map((c) => ({
          id: c.id,
          name: c.name,
          count: countByName.get(c.name) ?? 0,
        }));
        overview.uncategorizedCount = countByName.get(null) ?? 0;
        overview.proposed = [];
      }
      return { ...overview, lowConfidence, sources: summarizeSources(sourceRows) };
    },
  );

  const categoryDtos: CategoryDTO[] = categories.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    examples: c.examples,
    position: c.position,
    isFallback: c.isFallback,
  }));

  const uncategorized = uncategorizedCount;

  return (
    <div
      data-section="categorias"
      className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-8 sm:px-10"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="section-title text-ink">Categorías</h1>
          <p className="text-sm text-ink-subtle">
            {isAdmin
              ? "Tu catálogo de categorías: cómo lo edites cambia con qué clasifica el modelo la próxima vez que corra."
              : "Las categorías con las que tu organización clasifica sus señales."}
          </p>
        </div>
        {isAdmin && uncategorized > 0 && (
          <RunJobButton path="/api/jobs/categorize/run" label="Categorizar pendientes" />
        )}
      </header>

      <SourcesBoard summary={sources} />

      <CategoryEditor
        categories={categoryDtos}
        distribution={distribution}
        proposed={proposed}
        uncategorized={uncategorized}
        canEdit={isAdmin}
      />


      {isAdmin && lowConfidence.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="section-heading text-ink">Clasificaciones dudosas</h2>
          <p className="text-sm text-ink-subtle">
            Las que el modelo asignó con menos confianza. Buen punto de partida para revisar o para
            ajustar la descripción/ejemplos de la categoría que le costó trabajo.
          </p>
          <ul className="flex flex-col gap-2">
            {lowConfidence.map((item) => (
              <li key={item.id} className="rounded-lg border border-hairline bg-surface-1 p-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 flex-1 break-words text-sm text-ink line-clamp-2">
                    {item.title?.trim() || item.url}
                  </p>
                  <CategoryBadge category={item.category} />
                </div>
                <p className="mt-1 text-xs text-ink-tertiary">
                  {item.domain} ·{" "}
                  {item.categoryConfidence !== null
                    ? `${Math.round(Number(item.categoryConfidence) * 100)}% de confianza`
                    : "sin confianza"}
                  {item.categoryReasoning ? ` · ${item.categoryReasoning}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
