/**
 * Equipo de una organización (/equipo, para org_admin): miembros, y el puente
 * entre la sesión y las invitaciones (actor, rate limit, errores HTTP).
 *
 * `memberships`/`users` no tienen RLS: todo acceso usa el `prisma` global con el
 * `orgId` en el `where` (CLAUDE.md §1).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { normalizeOrgRole, type OrgRole } from "@/lib/organizations";
import { InvitationError, type InviteActor } from "@/lib/invitations-core";
import { AdminServiceError } from "@/lib/admin-service";
import { consumeRateLimit } from "@/lib/rate-limit";
import type { SessionIdentity, SessionUser } from "@/lib/require-user";

export type TeamMember = {
  userId: string;
  name: string;
  email: string;
  role: OrgRole;
  joinedAt: string;
};

export async function listOrgMembers(orgId: string): Promise<TeamMember[]> {
  const rows = await prisma.membership.findMany({
    where: { orgId },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
    select: { role: true, createdAt: true, user: { select: { id: true, name: true, email: true } } },
  });
  return rows.map((m) => ({
    userId: m.user.id,
    name: m.user.name,
    email: m.user.email,
    role: normalizeOrgRole(m.role),
    joinedAt: m.createdAt.toISOString(),
  }));
}

/** Actor de una sesión con organización (org_admin o member). */
export function actorFromSessionUser(user: SessionUser): InviteActor {
  return { userId: user.userId, platformRole: user.role, orgId: user.orgId, orgRole: user.orgRole };
}

/** Actor de la platform admin desde /admin (no necesita organización propia). */
export function actorFromPlatformAdmin(identity: SessionIdentity): InviteActor {
  return { userId: identity.userId, platformRole: identity.role, orgId: null, orgRole: null };
}

/** Correos/enlaces de invitación: 20 por hora por persona y 100 al día por organización. */
export const INVITE_SEND_LIMITS = {
  perUser: { windowMs: 60 * 60 * 1000, max: 20 },
  perOrg: { windowMs: 24 * 60 * 60 * 1000, max: 100 },
} as const;

export async function assertInviteRateLimit(userId: string, orgId: string): Promise<void> {
  const byUser = await consumeRateLimit(`invite-send-user:${userId}`, INVITE_SEND_LIMITS.perUser);
  const byOrg = await consumeRateLimit(`invite-send-org:${orgId}`, INVITE_SEND_LIMITS.perOrg);
  if (byUser.limited || byOrg.limited) {
    throw new InvitationError("rate_limited", "Demasiadas invitaciones seguidas. Espera un rato y vuelve a intentarlo.");
  }
}

/** InvitationError / AdminServiceError -> `{ ok:false, error, code }`; lo demás se relanza. */
export function teamErrorResponse(error: unknown): NextResponse {
  if (error instanceof InvitationError || error instanceof AdminServiceError) {
    return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
  }
  throw error;
}
