// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// curation.ts importa prisma/tenant-db/telemetry; aquí solo se prueban funciones puras.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/tenant-db", () => ({ withOwner: vi.fn() }));
vi.mock("@/lib/telemetry", () => ({ recordProviderCalls: vi.fn() }));

import {
  buildJevQuestions,
  buildJevState,
  callJev,
  CONFIDENCE_THRESHOLD,
  decide,
  DEFAULT_JEV_MODEL,
  jevConfig,
  STATE_LIMITS,
  totalScore,
  type JevSignalInput,
} from "@/lib/jev";
import { curationSummary, isCurationCandidate, manualCurationPatch } from "@/lib/curation";

const signal: JevSignalInput = {
  url: "https://example.com/a",
  domain: "example.com",
  title: "  Un título  ",
  description: null,
  notes: "",
  bodyText: "palabra ".repeat(2000),
  category: "Trabajo",
  pestel: ["social", "economic"],
  tldr: "Resumen",
  impact: "Impacto",
  whyMatters: "Importa",
};

describe("buildJevState", () => {
  it("mete el enfoque de la organización cuando existe", () => {
    const state = buildJevState(signal, "Futuro del trabajo");
    expect(state.organizationFocus).toBe("Futuro del trabajo");
  });

  it("sin enfoque (null, vacío o solo espacios) no hay organizationFocus", () => {
    for (const focus of [null, undefined, "", "   "]) {
      expect(buildJevState(signal, focus)).not.toHaveProperty("organizationFocus");
    }
  });

  it("omite los campos vacíos y recorta los largos", () => {
    const state = buildJevState(signal, null);
    expect(state).not.toHaveProperty("description");
    expect(state).not.toHaveProperty("noteFromCurator");
    expect(state.title).toBe("Un título");
    expect(String(state.articleExcerpt).length).toBeLessThanOrEqual(STATE_LIMITS.articleExcerpt + 1);
    expect(state).toMatchObject({
      source: "example.com",
      url: "https://example.com/a",
      category: "Trabajo",
      pestel: ["social", "economic"],
      tldr: "Resumen",
      impact: "Impacto",
      whyItMatters: "Importa",
    });
  });
});

describe("preguntas", () => {
  it("focusFit solo si hay enfoque", () => {
    expect(buildJevQuestions(true)).toHaveProperty("focusFit");
    expect(buildJevQuestions(false)).not.toHaveProperty("focusFit");
    expect(Object.keys(buildJevQuestions(false))).toEqual(["verdict", "change", "novelty", "evidence", "impact"]);
  });
});

describe("decide", () => {
  it("publica solo con publish y confianza >= umbral", () => {
    expect(decide({ choice: "publish", confidence: CONFIDENCE_THRESHOLD })).toBe("publish");
    expect(decide({ choice: "publish", confidence: 0.95 })).toBe("publish");
  });
  it("todo lo demás se descarta", () => {
    expect(decide({ choice: "publish", confidence: CONFIDENCE_THRESHOLD - 0.01 })).toBe("discard");
    expect(decide({ choice: "discard", confidence: 0.99 })).toBe("discard");
    expect(decide({ choice: "discard", confidence: 0.1 })).toBe("discard");
  });
  it("respeta un umbral explícito", () => {
    expect(decide({ choice: "publish", confidence: 0.6 }, 0.5)).toBe("publish");
  });
});

describe("totalScore", () => {
  it("todo al máximo = 10, todo en 0 = 0", () => {
    expect(totalScore({ change: 4, novelty: 4, evidence: 4, impact: 4 })).toBe(10);
    expect(totalScore({ change: 0, novelty: 0, evidence: 0, impact: 0, focusFit: 0 })).toBe(0);
  });
  it("change pesa doble", () => {
    // (2*4 + 0 + 0 + 0) / 5 * 2.5 = 4
    expect(totalScore({ change: 4, novelty: 0, evidence: 0, impact: 0 })).toBe(4);
  });
});

describe("jevConfig", () => {
  it("sin key = null; modelo fijado por defecto", () => {
    expect(jevConfig({})).toBeNull();
    expect(jevConfig({ TYPESAFE_API_KEY: " " })).toBeNull();
    expect(jevConfig({ TYPESAFE_API_KEY: "k" })?.model).toBe(DEFAULT_JEV_MODEL);
    expect(jevConfig({ TYPESAFE_API_KEY: "k", TYPESAFE_MODEL: "jev-latest" })?.model).toBe("jev-latest");
  });
});

describe("callJev", () => {
  const config = { apiKey: "k", model: DEFAULT_JEV_MODEL, url: "https://jev.test" };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("parsea veredicto, escalas y usage", async () => {
    const fetch = vi.fn(async () =>
      ok({
        model: "jev-1.13.0",
        answers: { verdict: { choice: "publish", confidence: 0.8 }, change: { score: 4 }, novelty: { score: 2 } },
        usage: { input_tokens: 900, output_tokens: 2 },
      }),
    ) as unknown as typeof globalThis.fetch;
    const out = await callJev(config, { source: "x" }, { fetch, sleep: async () => {} });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result).toMatchObject({ choice: "publish", confidence: 0.8, model: "jev-1.13.0" });
    expect(out.result.scores).toEqual({ change: 4, novelty: 2 });
    expect(out.calls).toEqual([{ model: "jev-1.13.0", tokensIn: 900, tokensOut: 2, latencyMs: expect.any(Number), status: "ok" }]);
  });

  it("reintenta 503 y registra cada intento", async () => {
    let n = 0;
    const fetch = vi.fn(async () =>
      ++n === 1 ? new Response("busy", { status: 503 }) : ok({ answers: { verdict: { choice: "discard", confidence: 0.9 } } }),
    ) as unknown as typeof globalThis.fetch;
    const out = await callJev(config, {}, { fetch, sleep: async () => {} });
    expect(out.ok).toBe(true);
    expect(out.calls.map((c) => c.status)).toEqual(["error", "ok"]);
    // Sin `model` en la respuesta, se usa el configurado.
    expect(out.calls[1].model).toBe(DEFAULT_JEV_MODEL);
  });

  it("4xx es permanente y no reintenta", async () => {
    const fetch = vi.fn(async () => new Response("bad key", { status: 401 })) as unknown as typeof globalThis.fetch;
    const out = await callJev(config, {}, { fetch, sleep: async () => {} });
    expect(out).toMatchObject({ ok: false, permanent: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("veredicto raro: error no permanente, la llamada cuenta como error", async () => {
    const fetch = vi.fn(async () => ok({ answers: { verdict: { choice: "maybe" } } })) as unknown as typeof globalThis.fetch;
    const out = await callJev(config, {}, { fetch, sleep: async () => {} });
    expect(out).toMatchObject({ ok: false, permanent: false });
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].status).toBe("error");
  });
});

describe("curación manual", () => {
  const now = new Date("2026-12-08T00:00:00Z");

  it("publicar saca de descartados y marca manual", () => {
    const p = manualCurationPatch({ publishStatus: "published" }, { publishStatus: "pending" }, now);
    expect(p).toMatchObject({
      ok: true,
      graphDirty: true,
      data: { publishStatus: "published", publishedAt: now, enrichDiscarded: false, discardedAt: null, curationSource: "manual" },
    });
  });

  it("descartar una publicada la despublica", () => {
    const p = manualCurationPatch({ enrichDiscarded: true }, { publishStatus: "published" }, now);
    expect(p).toMatchObject({
      ok: true,
      graphDirty: true,
      data: { enrichDiscarded: true, discardedAt: now, publishStatus: "pending", publishedAt: null, curationSource: "manual" },
    });
  });

  it("descartar una pendiente no ensucia el grafo", () => {
    const p = manualCurationPatch({ enrichDiscarded: true }, { publishStatus: "pending" }, now);
    expect(p).toMatchObject({ ok: true, graphDirty: false });
    if (p.ok) expect(p.data).not.toHaveProperty("publishStatus");
  });

  it("restaurar limpia discardedAt", () => {
    const p = manualCurationPatch({ enrichDiscarded: false }, { publishStatus: "pending" }, now);
    expect(p).toMatchObject({ ok: true, data: { enrichDiscarded: false, discardedAt: null, curationSource: "manual" } });
  });

  it("publicar y descartar a la vez es error; sin cambios no toca nada", () => {
    expect(manualCurationPatch({ publishStatus: "published", enrichDiscarded: true }, { publishStatus: "pending" }).ok).toBe(false);
    expect(manualCurationPatch({}, { publishStatus: "pending" })).toEqual({ ok: true, data: {}, graphDirty: false, touched: false });
  });
});

describe("candidatas", () => {
  const base = { publishStatus: "pending", enrichDiscarded: false, curationSource: null, category: "c", impact: "i", whyMatters: "w" };
  it("solo pendientes, no descartadas, sin decisión y analizadas", () => {
    expect(isCurationCandidate(base)).toBe(true);
    expect(isCurationCandidate({ ...base, curationSource: "manual" })).toBe(false);
    expect(isCurationCandidate({ ...base, curationSource: "jev" })).toBe(false);
    expect(isCurationCandidate({ ...base, enrichDiscarded: true })).toBe(false);
    expect(isCurationCandidate({ ...base, publishStatus: "published" })).toBe(false);
    expect(isCurationCandidate({ ...base, impact: null })).toBe(false);
  });
  it("curationSummary tolera JSON raro", () => {
    expect(curationSummary(null)).toEqual({ confidence: null, score: null, choice: null });
    expect(curationSummary({ confidence: 0.6, score: 7, choice: "discard" })).toEqual({ confidence: 0.6, score: 7, choice: "discard" });
  });
});
