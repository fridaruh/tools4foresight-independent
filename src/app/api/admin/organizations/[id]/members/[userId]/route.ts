import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import { parseOrgRole, removeMember, setMemberRole } from "@/lib/admin-service";
import { adminErrorResponse } from "../../../../_errors";

type Ctx = { params: Promise<{ id: string; userId: string }> };

/**
 * `PATCH /api/admin/organizations/[id]/members/[userId]`: cambia el rol.
 * Body: { role: "org_admin"|"member" }. 200 { ok }.
 * Errores: 400, 404 `membership_not_found`, 409 `last_org_admin`.
 */
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;

  const { id, userId } = await params;
  const body = (await request.json().catch(() => null)) as { role?: unknown } | null;
  try {
    await setMemberRole(id, userId, parseOrgRole(body?.role));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return adminErrorResponse(error);
  }
}

/**
 * `DELETE /api/admin/organizations/[id]/members/[userId]`: quita al miembro.
 * 200 { ok }. Errores: 404 `membership_not_found`, 409 `last_org_admin`.
 */
export async function DELETE(_request: NextRequest, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;

  const { id, userId } = await params;
  try {
    await removeMember(id, userId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return adminErrorResponse(error);
  }
}
