/**
 * Parte PURA de las invitaciones (sin base, sin Next): tokens, estado, quién
 * puede invitar y los errores. La usa src/lib/invitations.ts y la prueban los
 * tests de vitest (tests/invitations.test.ts) sin Postgres.
 */
import { createHash, randomBytes } from "node:crypto";
import type { OrgRole } from "@/lib/organizations";

export type InvitationKind = "email" | "link";

/** Invitación por correo: 7 días, un solo uso. */
export const EMAIL_INVITE_TTL_DAYS = 7;
/** Enlace: expiración configurable, 14 días por defecto, hasta 90. */
export const LINK_INVITE_DEFAULT_TTL_DAYS = 14;
export const LINK_INVITE_MAX_TTL_DAYS = 90;
/** Enlace: tope de usos por defecto; `null` = sin tope (manda la expiración). */
export const LINK_INVITE_DEFAULT_MAX_USES = 20;
export const LINK_INVITE_MAX_USES = 500;

export { INVITATION_PATH, invitationUrl, isWellFormedToken, parseInvitationInput } from "@/lib/invitation-link";

const DAY_MS = 24 * 60 * 60 * 1000;

// --- Tokens ---------------------------------------------------------------------

/** 32 bytes aleatorios -> 43 caracteres base64url. */
const TOKEN_BYTES = 32;

/**
 * Token nuevo: el texto plano (viaja UNA vez: en el correo o en la respuesta que
 * crea el enlace) y su SHA-256, que es lo único que se guarda.
 */
export function generateInvitationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, tokenHash: hashInvitationToken(token) };
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// --- Estado ---------------------------------------------------------------------

export type InvitationStatus = "pending" | "accepted" | "exhausted" | "expired" | "revoked";

export type InvitationStateFields = {
  kind: string;
  uses: number;
  maxUses: number | null;
  expiresAt: Date;
  revokedAt: Date | null;
  acceptedAt: Date | null;
};

/** Revocada gana a todo; después usada/agotada; después expirada. */
export function invitationStatus(inv: InvitationStateFields, now: Date = new Date()): InvitationStatus {
  if (inv.revokedAt) return "revoked";
  if (inv.kind === "email" && inv.acceptedAt) return "accepted";
  if (inv.maxUses !== null && inv.uses >= inv.maxUses) {
    return inv.kind === "email" ? "accepted" : "exhausted";
  }
  if (inv.expiresAt.getTime() <= now.getTime()) return "expired";
  return "pending";
}

export function addDays(now: Date, days: number): Date {
  return new Date(now.getTime() + days * DAY_MS);
}

// --- Errores --------------------------------------------------------------------

export type InvitationErrorCode =
  | "invalid_token"
  | "not_found"
  | "expired"
  | "revoked"
  | "already_used"
  | "exhausted"
  | "wrong_email"
  | "email_not_verified"
  | "already_member"
  | "already_in_other_organization"
  | "multiple_organizations"
  | "forbidden"
  | "organization_not_found"
  | "invalid_email"
  | "invalid_role"
  | "invalid_max_uses"
  | "invalid_expiry"
  | "rate_limited"
  | "not_claimable"
  | "account_exists"
  | "invalid_name"
  | "invalid_password";

const STATUS_BY_CODE: Record<InvitationErrorCode, number> = {
  invalid_token: 400,
  not_found: 404,
  expired: 410,
  revoked: 410,
  already_used: 410,
  exhausted: 410,
  wrong_email: 403,
  email_not_verified: 403,
  already_member: 409,
  already_in_other_organization: 409,
  multiple_organizations: 409,
  forbidden: 403,
  organization_not_found: 404,
  invalid_email: 400,
  invalid_role: 400,
  invalid_max_uses: 400,
  invalid_expiry: 400,
  rate_limited: 429,
  not_claimable: 400,
  account_exists: 409,
  invalid_name: 400,
  invalid_password: 400,
};

export class InvitationError extends Error {
  readonly status: number;
  constructor(
    readonly code: InvitationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InvitationError";
    this.status = STATUS_BY_CODE[code];
  }
}

/** El mensaje que ve la persona cuando la invitación ya no sirve. */
export function statusError(status: Exclude<InvitationStatus, "pending">): InvitationError {
  switch (status) {
    case "revoked":
      return new InvitationError("revoked", "Esta invitación fue revocada. Pide una nueva a quien te invitó.");
    case "expired":
      return new InvitationError("expired", "Esta invitación expiró. Pide una nueva a quien te invitó.");
    case "accepted":
      return new InvitationError("already_used", "Esta invitación ya se usó.");
    case "exhausted":
      return new InvitationError("exhausted", "Este enlace ya llegó a su máximo de usos. Pide uno nuevo.");
  }
}

// --- Quién puede invitar --------------------------------------------------------

/**
 * Quien actúa. `platformRole` es el rol GLOBAL; `orgId`/`orgRole` su membresía
 * (null si no tiene una única organización).
 */
export type InviteActor = {
  userId: string;
  platformRole: "user" | "platform_admin";
  orgId: string | null;
  orgRole: OrgRole | null;
};

/**
 * - platform_admin: a cualquier organización.
 * - org_admin: solo a la suya.
 * - member (o sin org): a ninguna.
 */
export function canManageInvitations(actor: InviteActor, targetOrgId: string): boolean {
  if (!targetOrgId) return false;
  if (actor.platformRole === "platform_admin") return true;
  return actor.orgRole === "org_admin" && actor.orgId === targetOrgId;
}

export function assertCanManageInvitations(actor: InviteActor, targetOrgId: string): void {
  if (!canManageInvitations(actor, targetOrgId)) {
    throw new InvitationError(
      "forbidden",
      "Solo la administración de esa organización puede invitar o revocar invitaciones.",
    );
  }
}

// --- Validación de entrada ------------------------------------------------------

export function parseInviteEmail(raw: unknown): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new InvitationError("invalid_email", "Escribe un email válido.");
  }
  return email;
}

export function parseInviteRole(raw: unknown): OrgRole {
  if (raw === undefined || raw === null || raw === "") return "member";
  if (raw === "member" || raw === "org_admin") return raw;
  throw new InvitationError("invalid_role", "El rol debe ser 'member' u 'org_admin'.");
}

/** `undefined` -> default; `null` -> sin tope; si no, entero 1..LINK_INVITE_MAX_USES. */
export function parseLinkMaxUses(raw: unknown): number | null {
  if (raw === undefined) return LINK_INVITE_DEFAULT_MAX_USES;
  if (raw === null || raw === "") return null;
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > LINK_INVITE_MAX_USES) {
    throw new InvitationError(
      "invalid_max_uses",
      `El tope de usos debe ser un entero entre 1 y ${LINK_INVITE_MAX_USES} (o vacío para sin tope).`,
    );
  }
  return n;
}

export function parseLinkTtlDays(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return LINK_INVITE_DEFAULT_TTL_DAYS;
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > LINK_INVITE_MAX_TTL_DAYS) {
    throw new InvitationError(
      "invalid_expiry",
      `La vigencia debe ser un entero de 1 a ${LINK_INVITE_MAX_TTL_DAYS} días.`,
    );
  }
  return n;
}

// --- Alta por invitación (sin correo de verificación) ----------------------------

/** Igual que `minPasswordLength` de src/lib/auth.ts. */
export const CLAIM_MIN_PASSWORD_LENGTH = 8;
/** Tope de better-auth (`maxPasswordLength` por defecto). */
export const CLAIM_MAX_PASSWORD_LENGTH = 128;
export const CLAIM_MAX_NAME_LENGTH = 100;

/** Valida `{ name, password }` del formulario de /invitacion/[token]. */
export function parseClaimInput(raw: unknown): { name: string; password: string } {
  const body = (raw && typeof raw === "object" ? raw : {}) as { name?: unknown; password?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > CLAIM_MAX_NAME_LENGTH) {
    throw new InvitationError("invalid_name", `Escribe tu nombre (máximo ${CLAIM_MAX_NAME_LENGTH} caracteres).`);
  }
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < CLAIM_MIN_PASSWORD_LENGTH || password.length > CLAIM_MAX_PASSWORD_LENGTH) {
    throw new InvitationError(
      "invalid_password",
      `La contraseña debe tener entre ${CLAIM_MIN_PASSWORD_LENGTH} y ${CLAIM_MAX_PASSWORD_LENGTH} caracteres.`,
    );
  }
  return { name, password };
}

/**
 * ¿Se puede crear la cuenta desde esta invitación sin correo de verificación?
 * Solo `kind=email` pendiente con email: el enlace es de un solo uso y está atado a
 * UNA dirección, así que tenerlo prueba que quien invitó se lo pasó a esa persona.
 * Un `kind=link` no está acotado a ningún correo: ahí no se puede dar por verificado.
 * Devuelve el email (en minúsculas) de la invitación.
 */
export function assertClaimable(inv: { kind: string; email: string | null; status: InvitationStatus }): string {
  if (inv.status !== "pending") throw statusError(inv.status);
  const email = (inv.email ?? "").trim().toLowerCase();
  if (inv.kind !== "email" || !email) {
    throw new InvitationError(
      "not_claimable",
      "Este enlace no permite crear la cuenta directamente: regístrate en /registro y vuelve aquí.",
    );
  }
  return email;
}
