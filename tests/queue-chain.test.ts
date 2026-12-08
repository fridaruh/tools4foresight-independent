// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withOwner: vi.fn(),
  orgFind: vi.fn(),
  consume: vi.fn(),
  schedule: vi.fn(),
}));
vi.mock("@/lib/tenant-db", () => ({ withOwner: mocks.withOwner }));
vi.mock("@/lib/prisma", () => ({ prisma: { organization: { findUnique: mocks.orgFind } } }));
vi.mock("@/lib/rate-limit", () => ({ consumeRateLimit: mocks.consume }));
vi.mock("@/lib/process-queue", () => ({
  pendingClaimableWhere: () => ({ fetchStatus: "pending" }),
  scheduleProcessing: mocks.schedule,
}));
vi.mock("@/lib/jobs/dispatcher", () => ({ resolveBaseUrl: () => "https://app.test" }));

import { MAX_CHAIN_DEPTH, shouldChain, triggerChain } from "@/lib/queue-chain";
import { POST } from "@/app/api/internal/process-queue/route";

describe("shouldChain", () => {
  const report = (processed: number, left: number) => ({
    processed: Array(processed).fill("p"),
    leftPending: Array(left).fill("l"),
  });
  it("solo con progreso y pendientes", () => {
    expect(shouldChain(report(3, 2), 0)).toBe(true);
    expect(shouldChain(report(0, 2), 0)).toBe(false);
    expect(shouldChain(report(3, 0), 0)).toBe(false);
  });
  it("respeta la profundidad máxima", () => {
    expect(shouldChain(report(3, 2), MAX_CHAIN_DEPTH - 1)).toBe(true);
    expect(shouldChain(report(3, 2), MAX_CHAIN_DEPTH)).toBe(false);
  });
});

describe("triggerChain", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("POST con Bearer y body { orgId, depth }", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
    const ok = await triggerChain("org1", 3, { fetchImpl: fetchImpl as unknown as typeof fetch, secret: "s3" });
    expect(ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://app.test/api/internal/process-queue");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer s3");
    expect(JSON.parse(init.body as string)).toEqual({ orgId: "org1", depth: 3 });
  });
  it("sin secreto no llama; con error de red o HTTP no lanza", async () => {
    const fetchImpl = vi.fn();
    expect(await triggerChain("o", 1, { fetchImpl, secret: "" })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    const boom = vi.fn(async () => Promise.reject(new Error("net")));
    expect(await triggerChain("o", 1, { fetchImpl: boom as unknown as typeof fetch, secret: "s" })).toBe(false);
    const bad = vi.fn(async () => new Response("", { status: 500 }));
    expect(await triggerChain("o", 1, { fetchImpl: bad as unknown as typeof fetch, secret: "s" })).toBe(false);
  });
});

describe("POST /api/internal/process-queue", () => {
  const call = (body: unknown, auth?: string) =>
    POST(
      new Request("https://app.test/api/internal/process-queue", {
        method: "POST",
        headers: { ...(auth ? { authorization: auth } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
      }) as never,
    );

  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "topsecret");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.orgFind.mockResolvedValue({ id: "org1" });
    mocks.consume.mockResolvedValue({ limited: false, count: 1 });
    mocks.withOwner.mockImplementation(async (_o: string, fn: (tx: unknown) => unknown) =>
      fn({ signal: { findMany: async () => [{ id: "a" }, { id: "b" }] } }),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Object.values(mocks).forEach((m) => m.mockReset());
  });

  it("401 sin secreto o con secreto equivocado, sin tocar nada", async () => {
    expect((await call({ orgId: "org1", depth: 1 })).status).toBe(401);
    expect((await call({ orgId: "org1", depth: 1 }, "Bearer nope")).status).toBe(401);
    expect(mocks.schedule).not.toHaveBeenCalled();
    expect(mocks.orgFind).not.toHaveBeenCalled();
  });
  it("400 con body inválido; 404 si la org no existe", async () => {
    expect((await call({ depth: 1 }, "Bearer topsecret")).status).toBe(400);
    expect((await call({ orgId: "org1", depth: 0 }, "Bearer topsecret")).status).toBe(400);
    mocks.orgFind.mockResolvedValue(null);
    expect((await call({ orgId: "x", depth: 1 }, "Bearer topsecret")).status).toBe(404);
  });
  it("429 si se pasa la profundidad o el tope por hora", async () => {
    expect((await call({ orgId: "org1", depth: MAX_CHAIN_DEPTH + 1 }, "Bearer topsecret")).status).toBe(429);
    mocks.consume.mockResolvedValue({ limited: true, count: 999 });
    expect((await call({ orgId: "org1", depth: 1 }, "Bearer topsecret")).status).toBe(429);
    expect(mocks.schedule).not.toHaveBeenCalled();
  });
  it("202 y agenda las pendientes con la profundidad recibida", async () => {
    const res = await call({ orgId: "org1", depth: 4 }, "Bearer topsecret");
    expect(res.status).toBe(202);
    expect(mocks.schedule).toHaveBeenCalledWith("org1", ["a", "b"], expect.objectContaining({ chainDepth: 4 }));
  });
  it("202 sin agendar si no hay pendientes", async () => {
    mocks.withOwner.mockImplementation(async (_o: string, fn: (tx: unknown) => unknown) =>
      fn({ signal: { findMany: async () => [] } }),
    );
    expect((await call({ orgId: "org1", depth: 1 }, "Bearer topsecret")).status).toBe(202);
    expect(mocks.schedule).not.toHaveBeenCalled();
  });
});
