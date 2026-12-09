import { describe, expect, it } from "vitest";
import {
  assertClaimable,
  CLAIM_MAX_PASSWORD_LENGTH,
  InvitationError,
  parseClaimInput,
} from "@/lib/invitations-core";

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof InvitationError ? error.code : "other";
  }
}

describe("parseClaimInput", () => {
  it("acepta nombre y contraseña válidos y recorta el nombre", () => {
    expect(parseClaimInput({ name: "  Iker  ", password: "12345678" })).toEqual({ name: "Iker", password: "12345678" });
  });

  it("rechaza nombre vacío o demasiado largo", () => {
    expect(codeOf(() => parseClaimInput({ name: "   ", password: "12345678" }))).toBe("invalid_name");
    expect(codeOf(() => parseClaimInput({ name: "x".repeat(101), password: "12345678" }))).toBe("invalid_name");
    expect(codeOf(() => parseClaimInput(null))).toBe("invalid_name");
  });

  it("rechaza contraseña corta, larga o que no es texto", () => {
    expect(codeOf(() => parseClaimInput({ name: "A", password: "1234567" }))).toBe("invalid_password");
    expect(
      codeOf(() => parseClaimInput({ name: "A", password: "x".repeat(CLAIM_MAX_PASSWORD_LENGTH + 1) })),
    ).toBe("invalid_password");
    expect(codeOf(() => parseClaimInput({ name: "A", password: 12345678 }))).toBe("invalid_password");
  });

  it("ignora un email en el body: no forma parte de la entrada", () => {
    const parsed = parseClaimInput({ name: "A", password: "12345678", email: "otra@x.com" });
    expect(parsed).not.toHaveProperty("email");
  });
});

describe("assertClaimable", () => {
  it("invitación por correo pendiente: devuelve el email en minúsculas", () => {
    expect(assertClaimable({ kind: "email", email: " Iker@FikStudio.com ", status: "pending" })).toBe(
      "iker@fikstudio.com",
    );
  });

  it("un enlace (kind=link) no sirve para crear la cuenta sin verificar", () => {
    expect(codeOf(() => assertClaimable({ kind: "link", email: null, status: "pending" }))).toBe("not_claimable");
    expect(codeOf(() => assertClaimable({ kind: "email", email: null, status: "pending" }))).toBe("not_claimable");
  });

  it("estados no pendientes dan el error de estado", () => {
    expect(codeOf(() => assertClaimable({ kind: "email", email: "a@b.co", status: "expired" }))).toBe("expired");
    expect(codeOf(() => assertClaimable({ kind: "email", email: "a@b.co", status: "revoked" }))).toBe("revoked");
    expect(codeOf(() => assertClaimable({ kind: "email", email: "a@b.co", status: "accepted" }))).toBe("already_used");
  });

  it("los códigos nuevos tienen su status HTTP", () => {
    expect(new InvitationError("account_exists", "x").status).toBe(409);
    expect(new InvitationError("not_claimable", "x").status).toBe(400);
    expect(new InvitationError("invalid_password", "x").status).toBe(400);
  });
});
