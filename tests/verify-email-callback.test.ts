import { describe, expect, it } from "vitest";
import { verifyEmailCallback } from "@/lib/safe-redirect";

describe("verifyEmailCallback", () => {
  it("sin from vuelve a /verificar-correo pelado", () => {
    expect(verifyEmailCallback(undefined)).toBe("/verificar-correo");
    expect(verifyEmailCallback("/")).toBe("/verificar-correo");
  });
  it("conserva una ruta interna (p. ej. la invitación) codificada", () => {
    expect(verifyEmailCallback("/invitacion/abc_-1")).toBe("/verificar-correo?from=%2Finvitacion%2Fabc_-1");
  });
  it("descarta destinos externos", () => {
    expect(verifyEmailCallback("//evil.com")).toBe("/verificar-correo");
    expect(verifyEmailCallback("https://evil.com")).toBe("/verificar-correo");
    expect(verifyEmailCallback("/\\evil.com")).toBe("/verificar-correo");
  });
});
