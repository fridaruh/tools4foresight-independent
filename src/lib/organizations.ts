/**
 * Organizaciones: el tenant.
 *
 * Desde la Fase 1 el banco de señales es de una ORGANIZACIÓN y las personas
 * entran a él por su `Membership` (rol `org_admin` | `member`). `organizations.id`
 * es el `owner_id` de todas las tablas de tenant y lo que se le pasa a
 * `withOwner()` / `tenantClient()`. Este módulo es el único que resuelve
 * persona -> organización.
 *
 * POR QUÉ TABLAS PRISMA PROPIAS Y NO EL PLUGIN `organization` DE BETTER-AUTH
 * (revisado contra better-auth 1.6.26 en node_modules):
 *   - El plugin decide el tenant por `session.activeOrganizationId`, un valor
 *     mutable por sesión que el propio cliente cambia con `organization.setActive`.
 *     Una "organización activa" mal resuelta (o cambiada desde otra pestaña) es
 *     exactamente el modo de falla que no podemos tener: mezclaría bancos. Aquí el
 *     tenant sale de la membresía en la base, en cada request, y si es ambiguo la
 *     resolución falla en vez de elegir (ver `resolveMembership`).
 *   - El plugin expone endpoints propios (crear org, invitar, cambiar roles,
 *     borrar org) que habría que cerrar uno por uno: en este producto las orgs las
 *     crea solo la platform admin y `owner_id` tiene que ser el id de la org bajo
 *     NUESTRAS reglas de RLS (withPlatformBypass para sembrar el banco en la misma
 *     transacción). Con tablas propias no hay superficie que no hayamos escrito.
 *   - Invitaciones (a futuro, por correo y por enlace con token): el plugin trae
 *     las de correo, pero su "enlace" es el id de la invitación, no un token
 *     revocable con hash como el de `api_keys`. Lo vamos a escribir igual; mejor
 *     una tabla `invitations` propia junto a estas dos que mezclar modelos.
 *   - Coste: perdemos el cliente de React del plugin. Es poca cosa frente a tener
 *     dos fuentes de verdad sobre "a qué banco pertenece esta request".
 *
 * SIN RLS — `organizations` y `memberships` (ver tenant-db.ts y CLAUDE.md §1):
 *   `resolveMembership()` es EL query que descubre el tenant de una sesión o de
 *   una API key; corre antes de que exista un `app.owner_id` que fijar. Con RLS
 *   devolvería cero filas siempre. Compensación: todo acceso a estas tablas usa el
 *   `prisma` global y lleva `userId` / `orgId` (o `id` de la org) en el `where`,
 *   sin excepción. La única lectura amplia permitida es el listado de
 *   organizaciones del panel de plataforma (platform_admin).
 */
import { prisma } from "@/lib/prisma";
import { withPlatformBypass } from "@/lib/tenant-db";
import { seedTenantTx } from "@/lib/seed-tenant";

/** Rol de una persona DENTRO de su organización. */
export type OrgRole = "org_admin" | "member";

/** Cómo se cobra a la organización. */
export type OrgBilling = "stripe" | "manual";

/** Mínimo privilegio: cualquier valor desconocido en la base se trata como `member`. */
export function normalizeOrgRole(raw: unknown): OrgRole {
  return raw === "org_admin" ? "org_admin" : "member";
}

/**
 * Resultado de resolver la membresía de una persona.
 *
 *   none -> la persona no pertenece a ninguna organización: NO tiene banco.
 *           (Un registro nuevo queda así hasta que la platform admin la agregue.)
 *   one  -> el caso normal: `orgId` es el ownerId de todo.
 *   many -> pertenece a más de una. HOY no está soportado (no hay selector de org)
 *           y la resolución NO elige una — elegir por fecha, por id o "la última
 *           usada" es la clase de heurística que mezcla bancos sin que nadie lo
 *           note. Los guards lo convierten en un error explícito (409 / página de
 *           aviso). Cuando exista el selector, este es el punto a cambiar.
 */
export type MembershipResolution =
  | { kind: "none" }
  | { kind: "one"; orgId: string; orgRole: OrgRole }
  | { kind: "many"; orgIds: string[] };

/**
 * Resuelve persona -> organización. Usa el `prisma` global (sin RLS en
 * `memberships`, ver cabecera) con el `userId` en el `where`.
 *
 * Lee hasta 2 filas: basta para distinguir "una" de "más de una" sin traerse
 * todas. El `orderBy` es solo para que `orgIds` en el caso `many` sea estable.
 */
export async function resolveMembership(userId: string): Promise<MembershipResolution> {
  if (!userId) return { kind: "none" };

  const rows = await prisma.membership.findMany({
    where: { userId },
    select: { orgId: true, role: true },
    orderBy: [{ createdAt: "asc" }, { orgId: "asc" }],
    take: 2,
  });

  if (rows.length === 0) return { kind: "none" };
  if (rows.length > 1) return { kind: "many", orgIds: rows.map((r) => r.orgId) };
  return { kind: "one", orgId: rows[0].orgId, orgRole: normalizeOrgRole(rows[0].role) };
}

/** Se lanza si la persona que sería org_admin ya pertenece a otra organización. */
export class AlreadyInOrganizationError extends Error {
  constructor(public readonly userId: string) {
    super("Esa persona ya pertenece a una organización. Hoy cada persona pertenece a una sola.");
    this.name = "AlreadyInOrganizationError";
  }
}

/** Se lanza si `adminUserId` no corresponde a ninguna persona registrada. */
export class UnknownUserError extends Error {
  constructor(public readonly userId: string) {
    super("No existe una persona con ese id.");
    this.name = "UnknownUserError";
  }
}

export type CreateOrganizationInput = {
  name: string;
  /** "Enfoque de la organización" (texto libre). Opcional. */
  focus?: string | null;
  /** La persona que queda como `org_admin`. Tiene que existir y no tener org. */
  adminUserId: string;
  /** Default `manual`. */
  billing?: OrgBilling;
};

export type CreatedOrganization = {
  orgId: string;
  name: string;
  focus: string | null;
  billing: OrgBilling;
};

/**
 * Crea una organización con su banco listo: org + membresía `org_admin` de
 * `adminUserId` + lo que antes hacía el registro (cuota y categorías default,
 * src/lib/seed-tenant.ts). Todo en UNA transacción: o queda completa o no queda.
 *
 * Solo para la platform admin (o scripts de operación). Corre con
 * `withPlatformBypass` porque todavía no hay tenant que fijar y las tablas del
 * banco tienen RLS; `organizations`/`memberships` no la tienen.
 *
 * Una persona pertenece a UNA organización por ahora: si `adminUserId` ya tiene
 * membresía, lanza `AlreadyInOrganizationError` en vez de crear una segunda (que
 * dejaría su sesión en el estado `many`). El chequeo no es serializable — dos
 * creaciones simultáneas para la misma persona podrían pasar las dos — pero es
 * una operación manual de una sola admin; si pasara, la sesión de esa persona
 * falla de forma explícita (no mezcla bancos) hasta que se borre una membresía.
 */
export async function createOrganization(
  input: CreateOrganizationInput,
): Promise<CreatedOrganization> {
  const name = input.name?.trim();
  if (!name) throw new Error("createOrganization: el nombre no puede ir vacío");
  if (!input.adminUserId) throw new Error("createOrganization: falta adminUserId");
  const focus = input.focus?.trim() || null;
  const billing: OrgBilling = input.billing ?? "manual";

  return withPlatformBypass(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: input.adminUserId },
      select: { id: true },
    });
    if (!user) throw new UnknownUserError(input.adminUserId);

    const existing = await tx.membership.findFirst({
      where: { userId: input.adminUserId },
      select: { id: true },
    });
    if (existing) throw new AlreadyInOrganizationError(input.adminUserId);

    const org = await tx.organization.create({
      data: { name, focus, billing },
      select: { id: true, name: true, focus: true, billing: true },
    });

    await tx.membership.create({
      data: { userId: input.adminUserId, orgId: org.id, role: "org_admin" },
    });

    await seedTenantTx(tx, org.id);

    return {
      orgId: org.id,
      name: org.name,
      focus: org.focus,
      billing: org.billing === "stripe" ? "stripe" : "manual",
    };
  });
}

/** Se lanza al borrar una cuenta que es el último `org_admin` de una organización con más miembros. */
export class LastOrgAdminError extends Error {
  constructor(public readonly orgId: string) {
    super("Eres la última persona administradora de tu organización. Nombra a otra antes de borrar tu cuenta.");
    this.name = "LastOrgAdminError";
  }
}

/**
 * Borra la cuenta de una persona (`DELETE /api/perfil`). Desde que el banco es de
 * la organización, borrar el `User` ya no cascada al banco, así que se decide por
 * cada membresía de la persona:
 *   - es el ÚNICO miembro de la org -> se borra la org (su banco cae por cascada);
 *   - es el último `org_admin` y quedan otros miembros -> `LastOrgAdminError`
 *     (no se borra nada: la org quedaría sin quien la administre);
 *   - en otro caso -> solo se borra el usuario (su membresía cae por cascada).
 * Todo en UNA transacción `withPlatformBypass` (las cascadas hacia tablas del
 * banco pasan por RLS). Todos los chequeos van antes del primer borrado.
 */
export async function deleteUserAccount(userId: string): Promise<{ deletedOrgIds: string[] }> {
  if (!userId) throw new Error("deleteUserAccount: falta userId");

  return withPlatformBypass(async (tx) => {
    const mine = await tx.membership.findMany({
      where: { userId },
      select: { orgId: true, role: true },
    });

    const deletedOrgIds: string[] = [];
    for (const m of mine) {
      const others = await tx.membership.findMany({
        where: { orgId: m.orgId, userId: { not: userId } },
        select: { role: true },
      });
      if (others.length === 0) {
        deletedOrgIds.push(m.orgId);
      } else if (normalizeOrgRole(m.role) === "org_admin" && !others.some((o) => o.role === "org_admin")) {
        throw new LastOrgAdminError(m.orgId);
      }
    }

    for (const orgId of deletedOrgIds) {
      await tx.organization.delete({ where: { id: orgId } });
    }
    await tx.user.delete({ where: { id: userId } });
    return { deletedOrgIds };
  });
}
