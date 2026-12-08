import { NextRequest, NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import {
  appBaseUrl,
  createEmailInvitation,
  createLinkInvitation,
  listInvitations,
} from "@/lib/invitations";
import { actorFromSessionUser, assertInviteRateLimit, teamErrorResponse } from "@/lib/team";

/** `GET /api/equipo/invitations`: invitaciones de MI organización (org_admin). */
export async function GET() {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;
  try {
    const invitations = await listInvitations(actorFromSessionUser(user), user.orgId);
    return NextResponse.json({ ok: true, invitations });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

/**
 * `POST /api/equipo/invitations` (org_admin, siempre a SU organización):
 *   { kind: "email", email, role?: "member"|"org_admin" } -> 201 { invitation, emailSent, fallbackUrl }
 *   { kind: "link", maxUses?: number|null, expiresInDays?: number } -> 201 { invitation, url }
 * El `url` del enlace (token en claro) se devuelve UNA vez.
 */
export async function POST(request: NextRequest) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const actor = actorFromSessionUser(user);
  try {
    await assertInviteRateLimit(user.userId, user.orgId);
    if (body.kind === "link") {
      const { invitation, url } = await createLinkInvitation({
        actor,
        orgId: user.orgId,
        maxUses: body.maxUses,
        expiresInDays: body.expiresInDays,
        baseUrl: appBaseUrl(request),
      });
      return NextResponse.json({ ok: true, invitation, url }, { status: 201 });
    }
    const result = await createEmailInvitation({
      actor,
      orgId: user.orgId,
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
