import { NextRequest, NextResponse } from "next/server";
import { claimInvitation } from "@/lib/invitation-claim";
import { hashInvitationToken, InvitationError } from "@/lib/invitations";
import { isRateLimited, rateLimitHeaders, requestIp } from "@/lib/rate-limit";
import { teamErrorResponse } from "@/lib/team";

const CLAIM_LIMIT = { windowMs: 10 * 60 * 1000, max: 10 };

/**
 * `POST /api/invitations/claim` { token, name, password }: crea la cuenta del
 * correo de una invitación `kind=email` pendiente (sin correo de verificación),
 * la une a la organización y abre sesión. Pública (fuera del matcher del proxy):
 * quien la usa todavía no tiene cuenta. Lógica y justificación en
 * src/lib/invitation-claim.ts.
 * 200 { ok, orgId, orgName, role }. Errores: 400 invalid_token|invalid_name|
 * invalid_password|not_claimable, 404 not_found, 409 account_exists|
 * already_in_other_organization, 410 expired|revoked|already_used, 429.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token.trim() : "";

  const ipLimited = await isRateLimited(`invite-claim-ip:${requestIp(request)}`, CLAIM_LIMIT);
  // La clave usa el hash, nunca el token en claro (el token es la credencial).
  const tokenLimited = token ? await isRateLimited(`invite-claim-token:${hashInvitationToken(token).slice(0, 32)}`, CLAIM_LIMIT) : false;
  if (ipLimited || tokenLimited) {
    return NextResponse.json(
      { ok: false, error: "Demasiados intentos. Espera unos minutos.", code: "rate_limited" },
      { status: 429, headers: rateLimitHeaders(CLAIM_LIMIT) },
    );
  }

  try {
    const accepted = await claimInvitation({ token, body });
    return NextResponse.json({ ok: true, ...accepted });
  } catch (error) {
    if (error instanceof InvitationError) return teamErrorResponse(error);
    throw error;
  }
}
