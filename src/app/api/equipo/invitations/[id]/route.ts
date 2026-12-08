import { NextRequest, NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { revokeInvitation } from "@/lib/invitations";
import { actorFromSessionUser, teamErrorResponse } from "@/lib/team";

/** `DELETE /api/equipo/invitations/[id]`: revoca una invitación de MI organización. */
export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;
  const { id } = await params;
  try {
    await revokeInvitation(actorFromSessionUser(user), user.orgId, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
