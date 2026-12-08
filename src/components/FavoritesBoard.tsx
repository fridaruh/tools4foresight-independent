"use client";

import { useState } from "react";
import type { BoardItem } from "@/lib/board-item";
import { FavoriteButton } from "@/components/FavoriteButton";
import { SenalCard } from "@/components/SenalCard";

/**
 * La página de favoritos: la lista guardada de la persona, sin filtros ni
 * paginación (los favoritos se cuentan en decenas, no en miles). Quitar el
 * corazón saca la tarjeta de la lista al momento.
 */
export function FavoritesBoard({ initialItems }: { initialItems: BoardItem[] }) {
  // Se ocultan en vez de borrarse de la lista: si la API falla, el botón revierte
  // (onChange(true)) y la tarjeta vuelve a su lugar.
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const items = initialItems.filter((item) => !removed.has(item.id));

  function setFavorite(id: string, favorited: boolean) {
    setRemoved((prev) => {
      const next = new Set(prev);
      if (favorited) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 border border-dashed border-hairline-strong py-16 text-center">
        <p className="text-sm font-medium text-ink">Todavía no guardas ninguna señal</p>
        <p className="text-sm text-ink-subtle">Usa el corazón de cualquier señal para guardarla aquí.</p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {items.map((item) => (
        <SenalCard
          key={item.id}
          item={item}
          favoriteButton={
            <FavoriteButton
              signalId={item.id}
              favorited
              onChange={(favorited) => setFavorite(item.id, favorited)}
            />
          }
        />
      ))}
    </div>
  );
}
