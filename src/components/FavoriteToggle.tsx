"use client";

import { useState } from "react";
import { FavoriteButton } from "@/components/FavoriteButton";

/**
 * FavoriteButton con estado propio, para páginas server-rendered (el detalle de
 * una señal) donde no hay una lista que sea dueña del set de favoritos.
 */
export function FavoriteToggle({
  signalId,
  initialFavorited,
}: {
  signalId: string;
  initialFavorited: boolean;
}) {
  const [favorited, setFavorited] = useState(initialFavorited);
  return <FavoriteButton signalId={signalId} favorited={favorited} onChange={setFavorited} />;
}
