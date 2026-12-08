"use client";

import { useState } from "react";
import type { BoardItem } from "@/lib/board-item";
import { FavoriteButton } from "@/components/FavoriteButton";
import { SenalCard } from "@/components/SenalCard";

/**
 * La rejilla de /senales. Es dueña del set de favoritos de la persona para que
 * los corazones queden en sincronía sin recargar la página.
 */
export function SenalesGrid({
  items,
  initialFavoriteIds,
}: {
  items: BoardItem[];
  initialFavoriteIds: string[];
}) {
  const [favorites, setFavorites] = useState(() => new Set(initialFavoriteIds));

  function setFavorite(id: string, favorited: boolean) {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (favorited) next.add(id);
      else next.delete(id);
      return next;
    });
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
              favorited={favorites.has(item.id)}
              onChange={(favorited) => setFavorite(item.id, favorited)}
            />
          }
        />
      ))}
    </div>
  );
}
