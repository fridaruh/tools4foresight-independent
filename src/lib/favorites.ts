/**
 * Favoritos por PERSONA dentro del banco de su organización (`signal_favorites`).
 *
 * Dos aislamientos distintos, y este archivo es responsable del segundo:
 *   1. Entre organizaciones: `withOwner(orgId)` + RLS (`tenant_isolation`) y la FK
 *      compuesta (owner_id, signal_id) -> signals(owner_id, id). Igual que el resto
 *      del banco.
 *   2. Entre personas de la MISMA organización: RLS no lo da (la política compara
 *      solo owner_id). Lo da la aplicación: TODO query de aquí lleva `ownerId` Y
 *      `userId` en el `where`, sin excepción. `userId` sale siempre de la sesión
 *      (`requireUserApi()` / `requireUserPage()`), nunca del body ni de la URL.
 *
 * Solo se guardan señales PUBLICADAS: /senales es el explorador de lo publicado
 * para todos los roles (lo pendiente/descartado vive en /enrich), así que una
 * pendiente no es guardable aunque quien pregunte sea `org_admin`. Si una señal
 * guardada se despublica después, el favorito se conserva pero no se lista
 * (`listFavoriteSignals` filtra por publicada) hasta que vuelva a publicarse.
 *
 * Nada aquí llama a un LLM ni a la red: transacciones cortas (CLAUDE.md §2).
 */
import { withOwner } from "@/lib/tenant-db";
import { SENALES_VISIBILITY } from "@/lib/senales-query";
import type { Signal } from "@/generated/prisma/client";

/** Tope de la lista de favoritos: si alguien guarda más, ganan los más nuevos. */
export const MAX_FAVORITES = 300;

export type FavoriteKey = {
  /** organización = ownerId (de `user.orgId`). */
  orgId: string;
  /** persona de la sesión (de `user.userId`). */
  userId: string;
};

function assertKey({ orgId, userId }: FavoriteKey): void {
  if (!orgId || !userId) throw new Error("favorites: falta orgId o userId — nunca un query de favoritos sin los dos");
}

/**
 * Guarda `signalId` en los favoritos de la persona. Idempotente (doble click, dos
 * pestañas). `false` si la señal no existe en el banco de la org o no está
 * publicada: el caller responde 404 (mismo 404 para "no existe" y "no es para ti").
 */
export async function addFavorite(key: FavoriteKey, signalId: string): Promise<boolean> {
  assertKey(key);
  return withOwner(key.orgId, async (tx) => {
    const signal = await tx.signal.findFirst({
      where: { ownerId: key.orgId, id: signalId, ...SENALES_VISIBILITY },
      select: { id: true },
    });
    if (!signal) return false;
    await tx.signalFavorite.createMany({
      data: [{ ownerId: key.orgId, userId: key.userId, signalId }],
      skipDuplicates: true,
    });
    return true;
  });
}

/** Quita `signalId` de los favoritos de la persona. Idempotente. */
export async function removeFavorite(key: FavoriteKey, signalId: string): Promise<void> {
  assertKey(key);
  await withOwner(key.orgId, (tx) =>
    tx.signalFavorite.deleteMany({ where: { ownerId: key.orgId, userId: key.userId, signalId } }),
  );
}

/** Ids de todas las señales (publicadas) que la persona tiene guardadas. */
export async function listFavoriteIds(key: FavoriteKey): Promise<string[]> {
  assertKey(key);
  const rows = await withOwner(key.orgId, (tx) =>
    tx.signalFavorite.findMany({
      where: { ownerId: key.orgId, userId: key.userId, signal: SENALES_VISIBILITY },
      select: { signalId: true },
    }),
  );
  return rows.map((r) => r.signalId);
}

/** ¿La persona tiene guardada esta señal? */
export async function isFavorite(key: FavoriteKey, signalId: string): Promise<boolean> {
  assertKey(key);
  const n = await withOwner(key.orgId, (tx) =>
    tx.signalFavorite.count({ where: { ownerId: key.orgId, userId: key.userId, signalId } }),
  );
  return n > 0;
}

/** Las señales guardadas por la persona, las guardadas más recientemente primero. */
export async function listFavoriteSignals(key: FavoriteKey): Promise<Signal[]> {
  assertKey(key);
  const rows = await withOwner(key.orgId, (tx) =>
    tx.signalFavorite.findMany({
      where: { ownerId: key.orgId, userId: key.userId, signal: SENALES_VISIBILITY },
      orderBy: { createdAt: "desc" },
      take: MAX_FAVORITES,
      include: { signal: true },
    }),
  );
  return rows.map((r) => r.signal);
}
