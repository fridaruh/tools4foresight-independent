import { requireUserPage } from "@/lib/require-user";
import { toBoardItem } from "@/lib/board-item";
import { listFavoriteSignals } from "@/lib/favorites";
import { FavoritesBoard } from "@/components/FavoritesBoard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Favoritos", robots: { index: false, follow: false } };

/**
 * Los favoritos de la PERSONA de la sesión dentro del banco de su organización.
 * `listFavoriteSignals` filtra por orgId Y userId: nadie ve los de otra persona.
 */
export default async function FavoritosPage() {
  const user = await requireUserPage();
  const signals = await listFavoriteSignals({ orgId: user.orgId, userId: user.userId });
  const items = signals.map(toBoardItem);

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="section-title text-ink">Favoritos</h1>
        <p className="text-sm text-ink-subtle">
          {items.length} {items.length === 1 ? "señal guardada" : "señales guardadas"} · solo tú ves esta lista
        </p>
      </header>

      <FavoritesBoard initialItems={items} />
    </div>
  );
}
