/**
 * Invitaciones a una organización: por correo y por enlace.
 *
 *   - Por correo (`kind=email`): para UNA dirección, rol elegible (member por
 *     defecto, org_admin opcional), un solo uso, 7 días. Aceptar exige sesión con
 *     ESE email.
 *   - Por enlace (`kind=link`): reutilizable hasta `maxUses` (null = sin tope) o
 *     `expiresAt` (14 días por defecto), revocable. Quien lo use entra SIEMPRE como
 *     `member`.
 *
 * Quién invita: org_admin a su organización; platform_admin a cualquiera
 * (`assertCanManageInvitations`, src/lib/invitations-core.ts).
 *
 * Una organización por persona: si quien acepta ya tiene membresía en otra, se
 * rechaza (`already_in_other_organization`) y no se crea la segunda.
 *
 * SIN RLS — `invitations` (igual que organizations/memberships/api_keys, ver
 * CLAUDE.md §1): aceptar es el query que DESCUBRE a qué organización entra una
 * persona que todavía no tiene ninguna. Compensación: todo acceso usa el `prisma`
 * global y lleva `orgId` en el `where`, salvo la lectura por `tokenHash` (el hash ES
 * la credencial). Nada aquí toca tablas de tenant, así que no hace falta
 * `withOwner` ni `withPlatformBypass`.
 *
 * Regla 2 de CLAUDE.md: el correo se manda FUERA de toda transacción.
 */
import { prisma } from "@/lib/prisma";
import { normalizeOrgRole, type OrgRole } from "@/lib/organizations";
import { invitationEmail } from "@/lib/email/templates";
import { sendEmail, type SendEmailResult } from "@/lib/email/send";
import {
  EMAIL_INVITE_TTL_DAYS,
  InvitationError,
  addDays,
  assertCanManageInvitations,
  generateInvitationToken,
  hashInvitationToken,
  invitationStatus,
  invitationUrl,
  isWellFormedToken,
  parseInviteEmail,
  parseInviteRole,
  parseLinkMaxUses,
  parseLinkTtlDays,
  statusError,
  type InvitationKind,
  type InvitationStatus,
  type InviteActor,
} from "@/lib/invitations-core";

export * from "@/lib/invitations-core";

export type InvitationDTO = {
  id: string;
  kind: InvitationKind;
  email: string | null;
  role: OrgRole;
  maxUses: number | null;
  uses: number;
  status: InvitationStatus;
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
  acceptedAt: string | null;
  createdBy: { name: string; email: string } | null;
};

type InvitationRow = {
  id: string;
  kind: string;
  email: string | null;
  role: string;
  maxUses: number | null;
  uses: number;
  expiresAt: Date;
  createdAt: Date;
  revokedAt: Date | null;
  acceptedAt: Date | null;
  createdBy?: { name: string; email: string } | null;
};

function toDTO(row: InvitationRow, now = new Date()): InvitationDTO {
  return {
    id: row.id,
    kind: row.kind === "email" ? "email" : "link",
    email: row.email,
    role: normalizeOrgRole(row.role),
    maxUses: row.maxUses,
    uses: row.uses,
    status: invitationStatus(row, now),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    createdBy: row.createdBy ?? null,
  };
}

async function requireOrg(orgId: string): Promise<{ id: string; name: string }> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, name: true },
  });
  if (!org) throw new InvitationError("organization_not_found", "La organización no existe.");
  return org;
}

// --- Crear ------------------------------------------------------------------------

export type CreateEmailInvitationResult = {
  invitation: InvitationDTO;
  email: SendEmailResult;
  /**
   * Solo si el correo NO salió: el enlace para que quien invita lo pase a mano.
   * Sigue exigiendo sesión con el email invitado, así que no da acceso a nadie más.
   */
  fallbackUrl: string | null;
};

/**
 * Invitación por correo. Revoca las pendientes previas a la misma dirección en la
 * misma org (la nueva es la que vale) y manda el correo fuera de la transacción.
 */
export async function createEmailInvitation(input: {
  actor: InviteActor;
  orgId: string;
  email: unknown;
  role: unknown;
  baseUrl: string;
}): Promise<CreateEmailInvitationResult> {
  assertCanManageInvitations(input.actor, input.orgId);
  const email = parseInviteEmail(input.email);
  const role = parseInviteRole(input.role);
  const org = await requireOrg(input.orgId);

  const alreadyMember = await prisma.membership.findFirst({
    where: { orgId: org.id, user: { email: { equals: email, mode: "insensitive" } } },
    select: { id: true },
  });
  if (alreadyMember) {
    throw new InvitationError("already_member", "Esa persona ya es miembro de esta organización.");
  }

  const now = new Date();
  const { token, tokenHash } = generateInvitationToken();
  const row = await prisma.$transaction(async (tx) => {
    await tx.invitation.updateMany({
      where: { orgId: org.id, kind: "email", email, revokedAt: null, acceptedAt: null },
      data: { revokedAt: now },
    });
    return tx.invitation.create({
      data: {
        orgId: org.id,
        kind: "email",
        email,
        role,
        tokenHash,
        maxUses: 1,
        expiresAt: addDays(now, EMAIL_INVITE_TTL_DAYS),
        createdByUserId: input.actor.userId,
      },
      include: { createdBy: { select: { name: true, email: true } } },
    });
  });

  const url = invitationUrl(input.baseUrl, token);
  const inviter = row.createdBy?.name ?? null;
  const rendered = invitationEmail({
    url,
    orgName: org.name,
    inviterName: inviter,
    role,
    email,
    expiresInDays: EMAIL_INVITE_TTL_DAYS,
  });
  const sent = await sendEmail({ to: email, ...rendered });

  return { invitation: toDTO(row, now), email: sent, fallbackUrl: sent.sent ? null : url };
}

/** Enlace reutilizable. El `url` (con el token en claro) se devuelve UNA vez. */
export async function createLinkInvitation(input: {
  actor: InviteActor;
  orgId: string;
  maxUses: unknown;
  expiresInDays: unknown;
  baseUrl: string;
}): Promise<{ invitation: InvitationDTO; url: string }> {
  assertCanManageInvitations(input.actor, input.orgId);
  const maxUses = parseLinkMaxUses(input.maxUses);
  const days = parseLinkTtlDays(input.expiresInDays);
  const org = await requireOrg(input.orgId);

  const now = new Date();
  const { token, tokenHash } = generateInvitationToken();
  const row = await prisma.invitation.create({
    data: {
      orgId: org.id,
      kind: "link",
      email: null,
      role: "member",
      tokenHash,
      maxUses,
      expiresAt: addDays(now, days),
      createdByUserId: input.actor.userId,
    },
    include: { createdBy: { select: { name: true, email: true } } },
  });
  return { invitation: toDTO(row, now), url: invitationUrl(input.baseUrl, token) };
}

// --- Listar / revocar ---------------------------------------------------------------

/** Las invitaciones de la org, más recientes primero (las 100 últimas). */
export async function listInvitations(actor: InviteActor, orgId: string): Promise<InvitationDTO[]> {
  assertCanManageInvitations(actor, orgId);
  const rows = await prisma.invitation.findMany({
    where: { orgId },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      kind: true,
      email: true,
      role: true,
      maxUses: true,
      uses: true,
      expiresAt: true,
      createdAt: true,
      revokedAt: true,
      acceptedAt: true,
      createdBy: { select: { name: true, email: true } },
    },
  });
  const now = new Date();
  return rows.map((r) => toDTO(r, now));
}

/** Revoca. Idempotente; 404 si la invitación no es de esa org. */
export async function revokeInvitation(actor: InviteActor, orgId: string, invitationId: string): Promise<void> {
  assertCanManageInvitations(actor, orgId);
  const existing = await prisma.invitation.findFirst({
    where: { id: invitationId, orgId },
    select: { id: true },
  });
  if (!existing) throw new InvitationError("not_found", "Esa invitación no existe en esta organización.");
  await prisma.invitation.updateMany({
    where: { id: invitationId, orgId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

// --- Ver (página pública /invitacion/[token]) --------------------------------------

export type InvitationPreview =
  | { found: false }
  | {
      found: true;
      orgId: string;
      orgName: string;
      kind: InvitationKind;
      email: string | null;
      role: OrgRole;
      status: InvitationStatus;
      expiresAt: Date;
    };

/** Lectura por hash del token: solo quien tiene el token llega aquí. */
export async function getInvitationPreview(token: string): Promise<InvitationPreview> {
  if (!isWellFormedToken(token)) return { found: false };
  const row = await prisma.invitation.findUnique({
    where: { tokenHash: hashInvitationToken(token) },
    select: {
      orgId: true,
      kind: true,
      email: true,
      role: true,
      maxUses: true,
      uses: true,
      expiresAt: true,
      revokedAt: true,
      acceptedAt: true,
      organization: { select: { name: true } },
    },
  });
  if (!row) return { found: false };
  return {
    found: true,
    orgId: row.orgId,
    orgName: row.organization.name,
    kind: row.kind === "email" ? "email" : "link",
    email: row.email,
    role: row.kind === "link" ? "member" : normalizeOrgRole(row.role),
    status: invitationStatus(row),
    expiresAt: row.expiresAt,
  };
}

// --- Aceptar ------------------------------------------------------------------------

export type AcceptedInvitation = { orgId: string; orgName: string; role: OrgRole };

/**
 * Acepta una invitación con la sesión de `userId`. Todo en UNA transacción corta:
 *   1. lee la invitación por hash y valida estado (revocada/expirada/usada/agotada);
 *   2. el correo de la cuenta debe estar verificado; kind=email: el email de la cuenta tiene que ser el invitado;
 *   3. bloquea la fila de la persona (`SELECT … FOR UPDATE`) para que dos
 *      aceptaciones simultáneas no le den dos organizaciones;
 *   4. una org por persona: si ya tiene membresía -> error claro;
 *   5. consume un uso con un UPDATE condicionado (atómico frente a otros que
 *      acepten el mismo enlace a la vez) y crea la membresía.
 */
export async function acceptInvitation(input: { token: string; userId: string }): Promise<AcceptedInvitation> {
  const token = input.token?.trim() ?? "";
  if (!isWellFormedToken(token)) {
    throw new InvitationError("invalid_token", "Ese enlace de invitación no es válido.");
  }
  if (!input.userId) throw new InvitationError("forbidden", "Necesitas iniciar sesión.");
  const tokenHash = hashInvitationToken(token);

  return prisma.$transaction(async (tx) => {
    const inv = await tx.invitation.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        orgId: true,
        kind: true,
        email: true,
        role: true,
        maxUses: true,
        uses: true,
        expiresAt: true,
        revokedAt: true,
        acceptedAt: true,
        organization: { select: { name: true } },
      },
    });
    if (!inv) throw new InvitationError("not_found", "Esa invitación no existe.");

    const now = new Date();
    const status = invitationStatus(inv, now);
    if (status !== "pending") throw statusError(status);

    // Bloquea a la persona hasta el final de la transacción.
    const users = await tx.$queryRaw<Array<{ id: string; email: string; email_verified: boolean }>>`
      SELECT id, email, email_verified FROM users WHERE id = ${input.userId} FOR UPDATE
    `;
    const user = users[0];
    if (!user) throw new InvitationError("forbidden", "Necesitas iniciar sesión.");

    // Aceptar da acceso a un banco: el correo de la cuenta tiene que ser de quien
    // la usa. Una cuenta con contraseña sin verificar puede ser de quien tecleó un
    // correo ajeno. Aplica a invitaciones por correo y por enlace.
    if (!user.email_verified) {
      throw new InvitationError(
        "email_not_verified",
        `Verifica tu correo (${user.email}) antes de aceptar: te mandamos un enlace al registrarte.`,
      );
    }

    if (inv.kind === "email" && (inv.email ?? "").toLowerCase() !== user.email.trim().toLowerCase()) {
      throw new InvitationError(
        "wrong_email",
        `Esta invitación es para ${inv.email}. Entraste como ${user.email}: cierra sesión y entra con el correo invitado.`,
      );
    }

    const memberships = await tx.membership.findMany({
      where: { userId: user.id },
      select: { orgId: true },
      take: 2,
    });
    if (memberships.some((m) => m.orgId === inv.orgId)) {
      throw new InvitationError("already_member", `Ya perteneces a ${inv.organization.name}.`);
    }
    if (memberships.length > 0) {
      throw new InvitationError(
        "already_in_other_organization",
        "Ya perteneces a otra organización. Hoy cada persona pertenece a una sola: sal de la tuya (o pide que te quiten) antes de aceptar.",
      );
    }

    // Consumir un uso: condicionado para que nadie se pase del tope en paralelo.
    const consumed = await tx.$executeRaw`
      UPDATE invitations
         SET uses = uses + 1,
             accepted_at = CASE WHEN kind = 'email' THEN ${now} ELSE accepted_at END,
             accepted_by_user_id = CASE WHEN kind = 'email' THEN ${user.id} ELSE accepted_by_user_id END,
             updated_at = ${now}
       WHERE id = ${inv.id}
         AND org_id = ${inv.orgId}
         AND revoked_at IS NULL
         AND expires_at > ${now}
         AND (max_uses IS NULL OR uses < max_uses)
         AND (kind <> 'email' OR accepted_at IS NULL)
    `;
    if (consumed !== 1) {
      throw inv.kind === "email" ? statusError("accepted") : statusError("exhausted");
    }

    const role: OrgRole = inv.kind === "link" ? "member" : normalizeOrgRole(inv.role);
    await tx.membership.create({ data: { userId: user.id, orgId: inv.orgId, role } });
    return { orgId: inv.orgId, orgName: inv.organization.name, role };
  });
}

// --- Base URL -------------------------------------------------------------------------

/** Dominio estable (`NEXT_PUBLIC_APP_URL`) o el origen de la request. */
export function appBaseUrl(request: Request): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(request.url).origin;
}
