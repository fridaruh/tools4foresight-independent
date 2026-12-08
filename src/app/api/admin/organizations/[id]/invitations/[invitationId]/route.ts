import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import { revokeInvitation } from "@/lib/invitations";
import { actorFromPlatformAdmin, teamErrorResponse } from "@/lib/team";

/** `DELETE /api/admin/organizations/[id]/invitations/[invitationId]` (platform_admin): revoca. */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; invitationId: string }> },
) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;
  const { id, invitationId } = await params;
  try {
    await revokeInvitation(actorFromPlatformAdmin(admin), id, invitationId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
