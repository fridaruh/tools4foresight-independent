// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

// Sin base: withOwner corre el callback contra un tx falso que registra lo que se le pide.
const txCalls = vi.hoisted(() => [] as Array<{ op: string; args: unknown }>);
const withOwnerMock = vi.hoisted(() => vi.fn());
const recordMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tenant-db", () => ({ withOwner: withOwnerMock }));
vi.mock("@/lib/telemetry", () => ({ recordProviderCalls: recordMock }));

import type { Attempt, ContentResult } from "@/lib/content";
import {
  decideFetch,
  fetchAttemptsToCalls,
  fetchSignalContent,
  successData,
  type ContentRetriever,
} from "@/lib/signal-content";

const fakeTx = {
  signal: {
    updateMany: async (args: unknown) => (txCalls.push({ op: "update", args }), { count: 1 }),
    deleteMany: async (args: unknown) => (txCalls.push({ op: "delete", args }), { count: 1 }),
  },
};

beforeEach(() => {
  txCalls.length = 0;
  withOwnerMock.mockReset();
  withOwnerMock.mockImplementation((_owner: string, fn: (tx: typeof fakeTx) => unknown) => fn(fakeTx));
  recordMock.mockReset();
  recordMock.mockResolvedValue(undefined);
});

const success = (over: Partial<Extract<ContentResult, { ok: true }>> = {}): Extract<ContentResult, { ok: true }> => ({
  ok: true,
  via: "direct",
  finalUrl: "https://a.example/x",
  title: "T",
  description: "D",
  imageUrl: "https://a.example/i.png",
  articlePublishedAt: new Date("2026-01-02T00:00:00Z"),
  bodyText: "cuerpo",
  contentType: "html",
  attempts: [{ via: "direct", status: "ok", latencyMs: 10 }],
  ...over,
});

const fail = (attempts: Attempt[], reason = "all_failed"): ContentResult => ({ ok: false, reason, attempts });
const ran: Attempt[] = [
  { via: "direct", status: "blocked", latencyMs: 1 },
  { via: "wayback", status: "no_snapshot", latencyMs: 1 },
  { via: "jina", status: "not_found", latencyMs: 1, tokens: 7 },
];

describe("decideFetch", () => {
  it("ok → success", () => expect(decideFetch(success())).toBe("success"));
  it("la cadena completa falló → delete", () => expect(decideFetch(fail(ran))).toBe("delete"));
  it("URL rechazada (sin intentos) → delete", () => expect(decideFetch(fail([], "url_rejected: private_ip"))).toBe("delete"));
  it("presupuesto agotado → retry", () =>
    expect(decideFetch(fail([ran[0], { via: "wayback", status: "skipped", latencyMs: 0, detail: "budget_exhausted" }, { via: "jina", status: "skipped", latencyMs: 0, detail: "budget_exhausted" }]))).toBe("retry"));
  it("abortada → retry", () => expect(decideFetch(fail([ran[0]], "aborted"))).toBe("retry"));
  it("sin JINA_API_KEY → failed (no se borra)", () =>
    expect(decideFetch(fail([ran[0], ran[1], { via: "jina", status: "skipped", latencyMs: 0, detail: "sin JINA_API_KEY" }]))).toBe("failed"));
  it("timeout del último eslabón con el presupuesto agotado → retry; sin agotar → delete", () => {
    const r = fail([ran[0], ran[1], { via: "jina", status: "timeout", latencyMs: 5000 }]);
    expect(decideFetch(r, { budgetCapped: true })).toBe("retry");
    expect(decideFetch(r)).toBe("delete");
  });
});

describe("fetchAttemptsToCalls", () => {
  it("un evento por intento que corrió; jina con tokens, direct/wayback sin tokens; skipped fuera", () => {
    const calls = fetchAttemptsToCalls(
      [...ran, { via: "jina", status: "skipped", latencyMs: 0, detail: "sin JINA_API_KEY" }],
      { ownerId: "o", signalId: "s", jobRunId: "r" },
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ provider: "fetch", model: "direct", operation: "fetch", tokensIn: null, status: "error", signalId: "s", jobRunId: "r" });
    expect(calls[1]).toMatchObject({ provider: "fetch", model: "wayback" });
    expect(calls[2]).toMatchObject({ provider: "jina", model: "reader", tokensIn: 7 });
    expect(fetchAttemptsToCalls([{ via: "direct", status: "ok", latencyMs: 3 }], { ownerId: "o", signalId: "s" })[0]).toMatchObject({ status: "ok", jobRunId: null, latencyMs: 3 });
  });
});

describe("successData", () => {
  it("no pisa con null lo que la librería no encontró", () => {
    const d = successData(success({ title: null, imageUrl: null, articlePublishedAt: null }));
    expect(d).not.toHaveProperty("title");
    expect(d).not.toHaveProperty("imageUrl");
    expect(d).not.toHaveProperty("articlePublishedAt");
    expect(d).toMatchObject({ description: "D", bodyText: "cuerpo", fetchStatus: "success" });
  });
});

describe("fetchSignalContent", () => {
  const sig = { id: "s1", url: "https://a.example/x" };

  it("éxito: registra telemetría y escribe en withOwner", async () => {
    const retriever: ContentRetriever = vi.fn(async () => success());
    const out = await fetchSignalContent("o", sig, { retriever, budgetMs: 40_000, jobRunId: "r" });
    expect(out.decision).toBe("success");
    expect(retriever).toHaveBeenCalledWith(sig.url, { budgetMs: 40_000 });
    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(recordMock.mock.calls[0][0][0]).toMatchObject({ ownerId: "o", signalId: "s1", jobRunId: "r" });
    expect(withOwnerMock.mock.calls[0][0]).toBe("o");
    expect(txCalls).toEqual([{ op: "update", args: expect.objectContaining({ where: { id: "s1", ownerId: "o" } }) }]);
  });

  it("irrecuperable: borra con guard de owner y pending", async () => {
    const out = await fetchSignalContent("o", sig, { retriever: async () => fail(ran) });
    expect(out).toMatchObject({ decision: "delete", deleted: true });
    expect(txCalls).toEqual([{ op: "delete", args: { where: { id: "s1", ownerId: "o", fetchStatus: "pending" } } }]);
  });

  it("presupuesto agotado: no escribe nada", async () => {
    const out = await fetchSignalContent("o", sig, {
      retriever: async () => fail([{ via: "direct", status: "skipped", latencyMs: 0, detail: "budget_exhausted" }]),
    });
    expect(out.decision).toBe("retry");
    expect(txCalls).toEqual([]);
  });
});
