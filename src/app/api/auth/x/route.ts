import { NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { withOwner } from "@/lib/tenant-db";

/**
 * DELETE /api/auth/x
 *
 * Desconecta la cuenta de X del usuario. Borra el token de autenticación pero
 * NO borra los liked_items ya ingestados (para que no pierda el trabajo hecho).
 */
export async function DELETE() {
  const userOrResponse = await requireOrgAdminApi();
  if (userOrResponse instanceof NextResponse) {
    return userOrResponse;
  }

  // El valor de `userId` en las tablas legado de X es el id de la organización.
  const { orgId } = userOrResponse;

  try {
    await withOwner(orgId, async (tx) => {
      await tx.xAuthToken.deleteMany({
        where: { userId: orgId },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: (error as Error).message },
      { status: 500 },
    );
  }
}
