import { NextRequest, NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { parseOrgRole, removeMember, setMemberRole } from "@/lib/admin-service";
import { teamErrorResponse } from "@/lib/team";

type Ctx = { params: Promise<{ userId: string }> };

/**
 * `PATCH /api/equipo/members/[userId]` (org_admin): cambia el rol dentro de SU
 * organización. Body { role }. 409 `last_org_admin` si la dejaría sin org_admin.
 */
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;
  const { userId } = await params;
  const body = (await request.json().catch(() => null)) as { role?: unknown } | null;
  try {
    await setMemberRole(user.orgId, userId, parseOrgRole(body?.role));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

/** `DELETE /api/equipo/members/[userId]` (org_admin): quita a alguien de SU organización. */
export async function DELETE(_request: NextRequest, { params }: Ctx) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;
  const { userId } = await params;
  try {
    await removeMember(user.orgId, userId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
