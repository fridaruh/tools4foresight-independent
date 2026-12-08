import { describe, expect, it } from "vitest";
import { parseFavoriteBody } from "@/lib/favorites-input";

describe("parseFavoriteBody", () => {
  it("acepta un UUID", () => {
    const id = "0b5f3c3e-1d2a-4c8e-9f00-123456789abc";
    expect(parseFavoriteBody({ signalId: ` ${id} ` })).toEqual({ ok: true, signalId: id });
  });
  it("rechaza body vacío, sin signalId o con basura", () => {
    expect(parseFavoriteBody(null).ok).toBe(false);
    expect(parseFavoriteBody({}).ok).toBe(false);
    expect(parseFavoriteBody({ signalId: 42 }).ok).toBe(false);
    expect(parseFavoriteBody({ signalId: "1; DROP TABLE" }).ok).toBe(false);
  });
  it("ignora userId/ownerId del body (salen de la sesión)", () => {
    const r = parseFavoriteBody({ signalId: "0b5f3c3e-1d2a-4c8e-9f00-123456789abc", userId: "otro", ownerId: "otra" });
    expect(r).toEqual({ ok: true, signalId: "0b5f3c3e-1d2a-4c8e-9f00-123456789abc" });
  });
});
