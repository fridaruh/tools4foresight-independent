import { NextRequest, NextResponse } from "next/server";
import { requireUserApi } from "@/lib/require-user";
import { addFavorite, listFavoriteIds, removeFavorite } from "@/lib/favorites";
import { parseFavoriteBody } from "@/lib/favorites-input";

/**
 * Favoritos de la PERSONA de la sesión, dentro del banco de su organización.
 *
 * `orgId` y `userId` salen SIEMPRE de la sesión (`requireUserApi`), nunca del body:
 * el body solo trae `signalId`. Cualquier persona con organización puede guardar
 * (member incluido): es una preferencia suya, no una edición del banco.
 */

/** Los ids guardados por la persona (para pintar corazones). */
export async function GET() {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;
  const ids = await listFavoriteIds({ orgId: user.orgId, userId: user.userId });
  return NextResponse.json({ ok: true, ids });
}

export async function POST(request: NextRequest) {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;

  const parsed = parseFavoriteBody(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });

  // Solo señales publicadas de SU organización. Inexistente, ajena o pendiente:
  // el mismo 404 (no se confirma que el id exista).
  const saved = await addFavorite({ orgId: user.orgId, userId: user.userId }, parsed.signalId);
  if (!saved) return NextResponse.json({ ok: false, error: "Señal no encontrada" }, { status: 404 });
  return NextResponse.json({ ok: true, favorited: true });
}

export async function DELETE(request: NextRequest) {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;

  const parsed = parseFavoriteBody(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });

  await removeFavorite({ orgId: user.orgId, userId: user.userId }, parsed.signalId);
  return NextResponse.json({ ok: true, favorited: false });
}
