import { NextRequest, NextResponse } from "next/server";
import { requireIdentityApi } from "@/lib/require-user";
import { acceptInvitation, InvitationError } from "@/lib/invitations";
import { isRateLimited, rateLimitHeaders } from "@/lib/rate-limit";
import { teamErrorResponse } from "@/lib/team";

const ACCEPT_LIMIT = { windowMs: 10 * 60 * 1000, max: 10 };

/**
 * `POST /api/invitations/accept` { token }: la persona de la sesión entra a la
 * organización de la invitación. Solo exige IDENTIDAD (quien acepta todavía no
 * tiene organización). 200 { ok, orgId, orgName, role }.
 * Errores: 400 invalid_token, 404 not_found, 410 expired|revoked|already_used|exhausted,
 * 403 wrong_email, 409 already_member|already_in_other_organization, 429.
 */
export async function POST(request: NextRequest) {
  const identity = await requireIdentityApi();
  if (identity instanceof NextResponse) return identity;

  if (await isRateLimited(`invite-accept:${identity.userId}`, ACCEPT_LIMIT)) {
    return NextResponse.json(
      { ok: false, error: "Demasiados intentos. Espera unos minutos.", code: "rate_limited" },
      { status: 429, headers: rateLimitHeaders(ACCEPT_LIMIT) },
    );
  }

  const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token : "";
  try {
    const accepted = await acceptInvitation({ token, userId: identity.userId });
    return NextResponse.json({ ok: true, ...accepted });
  } catch (error) {
    if (error instanceof InvitationError) return teamErrorResponse(error);
    throw error;
  }
}
