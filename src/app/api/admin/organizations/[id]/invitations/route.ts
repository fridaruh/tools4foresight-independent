import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import {
  appBaseUrl,
  createEmailInvitation,
  createLinkInvitation,
  listInvitations,
} from "@/lib/invitations";
import { actorFromPlatformAdmin, assertInviteRateLimit, teamErrorResponse } from "@/lib/team";

type Ctx = { params: Promise<{ id: string }> };

/** `GET /api/admin/organizations/[id]/invitations` (platform_admin). */
export async function GET(_request: NextRequest, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  try {
    const invitations = await listInvitations(actorFromPlatformAdmin(admin), id);
    return NextResponse.json({ ok: true, invitations });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

/**
 * `POST /api/admin/organizations/[id]/invitations` (platform_admin, a cualquier org).
 * Mismo body y respuesta que `POST /api/equipo/invitations`.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const actor = actorFromPlatformAdmin(admin);
  try {
    await assertInviteRateLimit(admin.userId, id);
    if (body.kind === "link") {
      const { invitation, url } = await createLinkInvitation({
        actor,
        orgId: id,
        maxUses: body.maxUses,
        expiresInDays: body.expiresInDays,
        baseUrl: appBaseUrl(request),
      });
      return NextResponse.json({ ok: true, invitation, url }, { status: 201 });
    }
    const result = await createEmailInvitation({
      actor,
      orgId: id,
      email: body.email,
      role: body.role,
      baseUrl: appBaseUrl(request),
    });
    return NextResponse.json(
      { ok: true, invitation: result.invitation, emailSent: result.email.sent, fallbackUrl: result.fallbackUrl },
      { status: 201 },
    );
  } catch (error) {
    return teamErrorResponse(error);
  }
}
