/**
 * Guards de sesión y rol.
 *
 * Modelo (Fase 1 "Organizaciones"): el banco de señales es de una ORGANIZACIÓN, no
 * de una persona. Una persona con sesión entra al banco de la organización a la
 * que pertenece (`memberships`), y todo lo que lea o escriba pasa por
 * `withOwner(user.orgId, …)` / `tenantClient(user.orgId)`. **El ownerId de todo
 * es `orgId`, NUNCA `userId`.** `userId` es solo la identidad de la persona (para
 * sus sesiones, sus API keys, su perfil, y a futuro sus favoritos).
 *
 * Tres ejes distintos, que no se mezclan:
 *   - ¿Hay sesión?            -> `SessionIdentity` (persona, sin banco todavía).
 *   - ¿Pertenece a una org?   -> `SessionUser` (persona + `orgId` + `orgRole`).
 *   - Rol dentro de la org    -> `orgRole`: `org_admin` (administra la org) |
 *                                `member` (usa el banco). Ambos ven el banco
 *                                completo; el rol solo gobierna la administración.
 *   - Rol de plataforma       -> `role`: `platform_admin` es Frida operando la
 *                                plataforma (panel /admin, crear orgs, cuotas,
 *                                flags). NO da acceso al banco de nadie; para eso
 *                                está `withPlatformBypass` y es explícito.
 *
 * Persona sin organización: un registro nuevo no crea banco (las orgs las crea la
 * platform admin). Los guards `requireUser*` / `requireOrgAdmin*` la rechazan:
 * API -> 403 `no_organization`; página -> redirect a `NO_ORGANIZATION_PATH`.
 *
 * Persona con MÁS de una organización: el modelo lo permite a futuro, pero hoy no
 * hay selector y la resolución NO elige una (ver `resolveMembership` en
 * src/lib/organizations.ts). Los guards fallan de forma explícita y determinista:
 * API -> 409 `multiple_organizations`; página -> redirect a
 * `NO_ORGANIZATION_PATH?motivo=varias`.
 */
import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { resolveMembership, type MembershipResolution, type OrgRole } from "@/lib/organizations";

export type { OrgRole } from "@/lib/organizations";

/** Rol GLOBAL de plataforma (columna `users.role`). */
export type Role = "user" | "platform_admin" | null;

/** La persona de la sesión, sin resolver su organización. */
export type SessionIdentity = {
  /** Identidad de la PERSONA. No es un ownerId: no se pasa a `withOwner`. */
  userId: string;
  /** Rol de plataforma. */
  role: Exclude<Role, null>;
  email: string;
  name: string;
  /** Si la persona probó que el inbox es suyo (magic link, verificación, recuperación). */
  emailVerified: boolean;
};

/** Persona con sesión Y con su organización resuelta. Es lo que usan las rutas del banco. */
export type SessionUser = SessionIdentity & {
  /** El `ownerId` de todo lo que se lea o escriba del banco: `withOwner(orgId, …)`. */
  orgId: string;
  /** Rol de la persona dentro de `orgId`. */
  orgRole: OrgRole;
};

/** A dónde se manda a una persona con sesión pero sin (una única) organización. */
export const NO_ORGANIZATION_PATH = "/sin-organizacion";

function normalizeRole(raw: unknown): Exclude<Role, null> {
  return raw === "platform_admin" ? "platform_admin" : "user";
}

/** La persona de la sesión de better-auth, o null. No consulta `memberships`. */
export async function getSessionIdentity(): Promise<SessionIdentity | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  return {
    userId: session.user.id,
    role: normalizeRole(session.user.role),
    email: session.user.email,
    name: session.user.name,
    emailVerified: session.user.emailVerified === true,
  };
}

/** Sesión + resolución de membresía, para quien necesite distinguir los tres casos. */
export async function getSessionContext(): Promise<{
  identity: SessionIdentity;
  membership: MembershipResolution;
} | null> {
  const identity = await getSessionIdentity();
  if (!identity) return null;
  return { identity, membership: await resolveMembership(identity.userId) };
}

/**
 * La persona con su organización, o null si no hay sesión, si no pertenece a
 * ninguna organización o si pertenece a más de una. Para distinguir esos casos
 * usa `getSessionContext()` o los guards.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const ctx = await getSessionContext();
  if (!ctx || ctx.membership.kind !== "one") return null;
  return { ...ctx.identity, orgId: ctx.membership.orgId, orgRole: ctx.membership.orgRole };
}

/** Rol de plataforma de la request actual; null si no hay sesión. */
export async function getEffectiveRole(): Promise<Role> {
  return (await getSessionIdentity())?.role ?? null;
}

// --- Respuestas de error compartidas ----------------------------------------

function unauthorized(): NextResponse {
  return NextResponse.json({ ok: false, error: "No autorizado" }, { status: 401 });
}

function forbidden(error = "No autorizado", code?: string): NextResponse {
  return NextResponse.json({ ok: false, error, ...(code ? { code } : {}) }, { status: 403 });
}

function membershipError(membership: Exclude<MembershipResolution, { kind: "one" }>): NextResponse {
  if (membership.kind === "none") {
    return forbidden("Tu cuenta todavía no pertenece a ninguna organización.", "no_organization");
  }
  return NextResponse.json(
    {
      ok: false,
      error: "Tu cuenta pertenece a más de una organización y eso todavía no está soportado.",
      code: "multiple_organizations",
    },
    { status: 409 },
  );
}

function membershipRedirect(membership: Exclude<MembershipResolution, { kind: "one" }>): never {
  redirect(membership.kind === "none" ? NO_ORGANIZATION_PATH : `${NO_ORGANIZATION_PATH}?motivo=varias`);
}

// --- Solo sesión (persona), sin exigir organización --------------------------
// Para lo que es de la PERSONA y no del banco: /perfil, sus API keys, la página
// NO_ORGANIZATION_PATH misma.

export async function requireIdentityPage(): Promise<SessionIdentity> {
  const identity = await getSessionIdentity();
  if (!identity) redirect("/login");
  return identity;
}

export async function requireIdentityApi(): Promise<SessionIdentity | NextResponse> {
  const identity = await getSessionIdentity();
  return identity ?? unauthorized();
}

// --- Cualquier miembro de una organización (el caso normal) ------------------

/** Para Server Components: /login sin sesión, NO_ORGANIZATION_PATH sin (una) org. */
export async function requireUserPage(): Promise<SessionUser> {
  const ctx = await getSessionContext();
  if (!ctx) redirect("/login");
  if (ctx.membership.kind !== "one") membershipRedirect(ctx.membership);
  return { ...ctx.identity, orgId: ctx.membership.orgId, orgRole: ctx.membership.orgRole };
}

/**
 * Para Route Handlers. Devuelve el usuario o una respuesta lista para regresar
 * (401 sin sesión, 403 `no_organization`, 409 `multiple_organizations`); el
 * caller distingue con `result instanceof NextResponse` (o `"orgId" in result`).
 */
export async function requireUserApi(): Promise<SessionUser | NextResponse> {
  const ctx = await getSessionContext();
  if (!ctx) return unauthorized();
  if (ctx.membership.kind !== "one") return membershipError(ctx.membership);
  return { ...ctx.identity, orgId: ctx.membership.orgId, orgRole: ctx.membership.orgRole };
}

// --- org_admin de su organización --------------------------------------------
// `platform_admin` NO pasa por aquí automáticamente: administrar una org es un
// rol dentro de esa org, no de la plataforma.

export async function requireOrgAdminPage(): Promise<SessionUser> {
  const user = await requireUserPage();
  if (user.orgRole !== "org_admin") redirect("/");
  return user;
}

export async function requireOrgAdminApi(): Promise<SessionUser | NextResponse> {
  const result = await requireUserApi();
  if (result instanceof NextResponse) return result;
  if (result.orgRole !== "org_admin") {
    return forbidden("Solo la administración de la organización puede hacer esto.", "not_org_admin");
  }
  return result;
}

// --- Operación de la plataforma (Frida) --------------------------------------
// No exigen organización: el panel de plataforma opera sobre todas (con
// `withPlatformBypass`), no sobre un banco propio.

export async function requirePlatformAdminPage(): Promise<SessionIdentity> {
  const identity = await getSessionIdentity();
  if (!identity) redirect("/login");
  if (identity.role !== "platform_admin") redirect("/");
  return identity;
}

export async function requirePlatformAdminApi(): Promise<SessionIdentity | NextResponse> {
  const identity = await getSessionIdentity();
  if (!identity) return unauthorized();
  if (identity.role !== "platform_admin") return forbidden();
  return identity;
}

// --- Alias del modelo viejo -------------------------------------------------
// Se conservan para no reescribir cada import de golpe. Significan "hay sesión y
// pertenece a una organización". Preferir requireUser* en código nuevo.

/** @deprecated usa `requireUserPage()` */
export async function requireAdminPage(): Promise<void> {
  await requireUserPage();
}

/** @deprecated usa `requireUserPage()` */
export async function requireSessionPage(): Promise<void> {
  await requireUserPage();
}

/**
 * @deprecated usa `requireUserApi()` — devuelve el usuario (con `orgId`), que es
 * lo que casi siempre hace falta después del guard.
 */
export async function requireAdminApi(): Promise<NextResponse | null> {
  const result = await requireUserApi();
  return result instanceof NextResponse ? result : null;
}

/** @deprecated usa `requireUserApi()` */
export async function requireSessionApi(): Promise<NextResponse | null> {
  return requireAdminApi();
}
