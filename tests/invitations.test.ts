import { describe, expect, it } from "vitest";
import {
  assertCanManageInvitations,
  canManageInvitations,
  generateInvitationToken,
  hashInvitationToken,
  invitationStatus,
  invitationUrl,
  InvitationError,
  isWellFormedToken,
  parseInvitationInput,
  parseInviteEmail,
  parseInviteRole,
  parseLinkMaxUses,
  parseLinkTtlDays,
  LINK_INVITE_DEFAULT_MAX_USES,
  LINK_INVITE_DEFAULT_TTL_DAYS,
  type InviteActor,
} from "@/lib/invitations-core";

describe("tokens", () => {
  it("32 bytes en base64url (43 chars), hash sha256 hex y distintos cada vez", () => {
    const a = generateInvitationToken();
    const b = generateInvitationToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.tokenHash).toBe(hashInvitationToken(a.token));
    expect(a.token).not.toBe(b.token);
    expect(a.tokenHash).not.toContain(a.token);
  });

  it("parsea el enlace completo o el token solo; rechaza lo demás", () => {
    const { token } = generateInvitationToken();
    const url = invitationUrl("https://app.test/", token);
    expect(url).toBe(`https://app.test/invitacion/${token}`);
    expect(parseInvitationInput(url)).toBe(token);
    expect(parseInvitationInput(`  ${url}?utm=x  `)).toBe(token);
    expect(parseInvitationInput(token)).toBe(token);
    expect(parseInvitationInput("https://app.test/invitacion/corto")).toBeNull();
    expect(parseInvitationInput("hola")).toBeNull();
    expect(parseInvitationInput("")).toBeNull();
    expect(isWellFormedToken("a".repeat(44))).toBe(false);
  });
});

describe("estado", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const future = new Date("2026-12-10T12:00:00Z");
  const past = new Date("2026-12-01T12:00:00Z");
  const base = { kind: "link", uses: 0, maxUses: 5, expiresAt: future, revokedAt: null, acceptedAt: null };

  it("pendiente, expirada, revocada, agotada, aceptada", () => {
    expect(invitationStatus(base, now)).toBe("pending");
    expect(invitationStatus({ ...base, expiresAt: past }, now)).toBe("expired");
    expect(invitationStatus({ ...base, revokedAt: past, expiresAt: past }, now)).toBe("revoked");
    expect(invitationStatus({ ...base, uses: 5 }, now)).toBe("exhausted");
    expect(invitationStatus({ ...base, maxUses: null, uses: 999 }, now)).toBe("pending");
    expect(invitationStatus({ ...base, kind: "email", maxUses: 1, uses: 1, acceptedAt: past }, now)).toBe("accepted");
  });
});

describe("quién puede invitar", () => {
  const orgA = "org-a";
  const orgB = "org-b";
  const orgAdmin: InviteActor = { userId: "u1", platformRole: "user", orgId: orgA, orgRole: "org_admin" };
  const member: InviteActor = { userId: "u2", platformRole: "user", orgId: orgA, orgRole: "member" };
  const platform: InviteActor = { userId: "u3", platformRole: "platform_admin", orgId: null, orgRole: null };
  const noOrg: InviteActor = { userId: "u4", platformRole: "user", orgId: null, orgRole: null };

  it("org_admin solo a su org; member nunca; platform_admin a cualquiera", () => {
    expect(canManageInvitations(orgAdmin, orgA)).toBe(true);
    expect(canManageInvitations(orgAdmin, orgB)).toBe(false);
    expect(canManageInvitations(member, orgA)).toBe(false);
    expect(canManageInvitations(noOrg, orgA)).toBe(false);
    expect(canManageInvitations(platform, orgA)).toBe(true);
    expect(canManageInvitations(platform, orgB)).toBe(true);
    expect(canManageInvitations(platform, "")).toBe(false);
    expect(() => assertCanManageInvitations(member, orgA)).toThrow(InvitationError);
  });
});

describe("validación", () => {
  it("email, rol, usos y vigencia", () => {
    expect(parseInviteEmail("  Ana@Ejemplo.COM ")).toBe("ana@ejemplo.com");
    expect(() => parseInviteEmail("no-es-email")).toThrow(InvitationError);
    expect(parseInviteRole(undefined)).toBe("member");
    expect(parseInviteRole("org_admin")).toBe("org_admin");
    expect(() => parseInviteRole("platform_admin")).toThrow(InvitationError);
    expect(parseLinkMaxUses(undefined)).toBe(LINK_INVITE_DEFAULT_MAX_USES);
    expect(parseLinkMaxUses(null)).toBeNull();
    expect(parseLinkMaxUses("3")).toBe(3);
    expect(() => parseLinkMaxUses(0)).toThrow(InvitationError);
    expect(() => parseLinkMaxUses(1.5)).toThrow(InvitationError);
    expect(parseLinkTtlDays(undefined)).toBe(LINK_INVITE_DEFAULT_TTL_DAYS);
    expect(() => parseLinkTtlDays(91)).toThrow(InvitationError);
  });

  it("los errores llevan status HTTP", () => {
    try {
      parseInviteEmail("");
    } catch (error) {
      expect((error as InvitationError).status).toBe(400);
      expect((error as InvitationError).code).toBe("invalid_email");
    }
  });
});
