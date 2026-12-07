import { describe, expect, it } from "vitest";
import { PRICES, costUsd, priceFor, type Price } from "@/lib/pricing";

const NOW = new Date("2026-12-08T12:00:00Z");
const ev = (o: Partial<Parameters<typeof costUsd>[0]>) => ({
  provider: "ollama",
  model: "gpt-oss:120b",
  tokensIn: null,
  tokensOut: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: NOW,
  ...o,
});

describe("priceFor", () => {
  it("encuentra la tarifa vigente", () => {
    expect(priceFor("ollama", "gpt-oss:120b", NOW)?.inputPerMTok).toBe(0.15);
  });
  it("no hay tarifa antes de effectiveFrom", () => {
    expect(priceFor("ollama", "gpt-oss:120b", new Date("2026-12-06T23:59:59Z"))).toBeNull();
  });
  it("rige desde el día exacto de effectiveFrom", () => {
    expect(priceFor("ollama", "gpt-oss:120b", new Date("2026-12-07T00:00:00Z"))).not.toBeNull();
  });
  it("elige la tarifa más reciente con effectiveFrom <= at", () => {
    const table: Price[] = [
      ...PRICES,
      { ...PRICES[0], effectiveFrom: "2027-03-01", inputPerMTok: 0.3 },
    ];
    expect(priceFor("ollama", "gpt-oss:120b", new Date("2027-02-28T00:00:00Z"), table)?.inputPerMTok).toBe(0.15);
    expect(priceFor("ollama", "gpt-oss:120b", new Date("2027-03-01T00:00:00Z"), table)?.inputPerMTok).toBe(0.3);
  });
  it("devuelve null para modelo o proveedor desconocido", () => {
    expect(priceFor("ollama", "otro-modelo", NOW)).toBeNull();
    expect(priceFor("x", "gpt-oss:120b", NOW)).toBeNull();
  });
});

describe("costUsd", () => {
  it("ollama gpt-oss:120b: in 0.15 / out 0.60 por MTok", () => {
    expect(costUsd(ev({ tokensIn: 1_000_000, tokensOut: 1_000_000 }))).toBeCloseTo(0.75, 10);
  });
  it("ollama gpt-oss:20b", () => {
    expect(costUsd(ev({ model: "gpt-oss:20b", tokensIn: 2_000_000, tokensOut: 1_000_000 }))).toBeCloseTo(0.44, 10);
  });
  it("openai embeddings: solo input", () => {
    expect(costUsd(ev({ provider: "openai", model: "text-embedding-3-small", tokensIn: 5_000_000, tokensOut: 0 }))).toBeCloseTo(0.1, 10);
  });
  it("anthropic incluye cache read y write", () => {
    const c = costUsd(
      ev({ provider: "anthropic", model: "claude-opus-5", tokensIn: 1_000_000, tokensOut: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }),
    );
    expect(c).toBeCloseTo(5 + 25 + 0.5 + 6.25, 10);
  });
  it("typesafe jev", () => {
    expect(costUsd(ev({ provider: "typesafe", model: "jev-1.13.0", tokensIn: 1_000_000 }))).toBeCloseTo(0.042, 10);
  });
  it("tokens nulos cuentan como 0", () => {
    expect(costUsd(ev({}))).toBe(0);
  });
  it("null sin tarifa o sin proveedor/modelo", () => {
    expect(costUsd(ev({ model: "gpt-oss:999b", tokensIn: 10 }))).toBeNull();
    expect(costUsd(ev({ provider: null }))).toBeNull();
    expect(costUsd(ev({ model: null }))).toBeNull();
    expect(costUsd(ev({ createdAt: new Date("2026-01-01T00:00:00Z"), tokensIn: 10 }))).toBeNull();
  });
});

describe("alias -cloud de Ollama", () => {
  it("gpt-oss:120b-cloud usa la tarifa de gpt-oss:120b", async () => {
    const { priceFor } = await import("@/lib/pricing");
    const at = new Date("2026-12-08T00:00:00Z");
    expect(priceFor("ollama", "gpt-oss:120b-cloud", at)).toEqual(priceFor("ollama", "gpt-oss:120b", at));
    expect(priceFor("ollama", "gpt-oss:120b-cloud", at)).not.toBeNull();
  });
});
