import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    beta = { messages: { create } };
  },
}));
const record = vi.fn(async (...args: [Array<Record<string, unknown>>]) => void args);
vi.mock("@/lib/telemetry", () => ({ recordProviderCall: record, recordProviderCalls: record }));
const ollamaChat = vi.fn(async () => "  desde ollama  ");
vi.mock("@/lib/ollama", async (orig) => ({
  ...(await orig<typeof import("@/lib/ollama")>()),
  ollamaChat,
}));

const { generateImpact } = await import("@/lib/analyze");

const item = {
  id: "s1",
  url: "https://example.com/a",
  domain: "example.com",
  title: "Titulo",
  description: null,
  notes: null,
  bodyText: "x".repeat(6000),
};
const tel = { ownerId: "o1", signalId: "s1", jobRunId: "j1" };
const usage = (o = {}) => ({
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 400,
  cache_creation_input_tokens: 0,
  iterations: null,
  ...o,
});
const reply = (o = {}) => ({
  model: "claude-opus-5-5",
  stop_reason: "end_turn",
  content: [{ type: "text", text: " impacto " }],
  usage: usage(),
  ...o,
});

const saved = { ...process.env };
beforeEach(() => {
  create.mockReset();
  record.mockClear();
  ollamaChat.mockClear();
  delete process.env.IMPACT_PROVIDER;
  delete process.env.IMPACT_CLAUDE_MODEL;
  delete process.env.IMPACT_CLAUDE_FALLBACK_MODEL;
  delete process.env.ANTHROPIC_API_KEY;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  process.env = { ...saved };
});

describe("generateImpact: switch de proveedor", () => {
  it("por defecto usa Ollama", async () => {
    process.env.ANTHROPIC_API_KEY = "k";
    expect(await generateImpact(item, "SYS", tel)).toBe("desde ollama");
    expect(create).not.toHaveBeenCalled();
  });

  it("claude sin key cae a Ollama y no falla", async () => {
    process.env.IMPACT_PROVIDER = "claude";
    expect(await generateImpact(item, "SYS", tel)).toBe("desde ollama");
    expect(create).not.toHaveBeenCalled();
  });

  it("claude con key usa Claude, con modelo por defecto y fallback", async () => {
    process.env.IMPACT_PROVIDER = "claude";
    process.env.ANTHROPIC_API_KEY = "k";
    create.mockResolvedValue(reply());
    expect(await generateImpact(item, "SYS", tel)).toBe("impacto");
    expect(ollamaChat).not.toHaveBeenCalled();
    const [params, opts] = create.mock.calls[0];
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.fallbacks).toEqual([{ model: "claude-opus-4-8" }]);
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(params.temperature).toBeUndefined();
    expect(opts.timeout).toBe(90_000);
  });

  it("IMPACT_CLAUDE_MODEL manda; si coincide con el fallback no lo envía", async () => {
    process.env.IMPACT_PROVIDER = "claude";
    process.env.ANTHROPIC_API_KEY = "k";
    process.env.IMPACT_CLAUDE_MODEL = "claude-opus-4-8";
    create.mockResolvedValue(reply({ model: "claude-opus-4-8" }));
    await generateImpact(item, "SYS", tel);
    const [params] = create.mock.calls[0];
    expect(params.model).toBe("claude-opus-4-8");
    expect(params.fallbacks).toBeUndefined();
  });
});

describe("generateImpact con Claude: caché y prompt", () => {
  beforeEach(() => {
    process.env.IMPACT_PROVIDER = "claude";
    process.env.ANTHROPIC_API_KEY = "k";
  });

  it("el system prompt lleva cache_control y lo variable va en el mensaje de usuario", async () => {
    create.mockResolvedValue(reply());
    await generateImpact(item, "SYS", tel);
    const [params] = create.mock.calls[0];
    expect(params.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    const user = params.messages[0].content as string;
    expect(user).toContain("fuente: example.com");
    expect(user).not.toContain("SYS");
    // cuerpo recortado a BODY_LIMITS.impact (4000) + "…"
    expect(user.match(/x+/)![0].length).toBeLessThanOrEqual(4000);
  });

  it("registra los tokens de caché", async () => {
    create.mockResolvedValue(reply({ usage: usage({ cache_creation_input_tokens: 300, cache_read_input_tokens: 0 }) }));
    await generateImpact(item, "SYS", tel);
    expect(record.mock.calls[0][0][0]).toMatchObject({ cacheReadTokens: 0, cacheWriteTokens: 300 });
  });
});

describe("generateImpact con Claude: telemetría", () => {
  beforeEach(() => {
    process.env.IMPACT_PROVIDER = "claude";
    process.env.ANTHROPIC_API_KEY = "k";
  });

  it("sin iterations: una fila con el usage de nivel superior", async () => {
    create.mockResolvedValue(reply());
    await generateImpact(item, "SYS", tel);
    expect(record).toHaveBeenCalledTimes(1);
    const rows = record.mock.calls[0][0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ownerId: "o1",
      provider: "anthropic",
      model: "claude-opus-5-5",
      operation: "impact",
      signalId: "s1",
      jobRunId: "j1",
      tokensIn: 100,
      tokensOut: 50,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      status: "ok",
    });
    expect(rows[0].latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("con iterations (fallback): una fila por iteración con su modelo y tokens", async () => {
    create.mockResolvedValue(
      reply({
        model: "claude-opus-4-8",
        usage: usage({
          input_tokens: 999,
          iterations: [
            { type: "message", model: "claude-opus-5-5", input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 },
            { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 7 },
          ],
        }),
      }),
    );
    await generateImpact(item, "SYS", tel);
    const rows = record.mock.calls[0][0];
    expect(rows.map((r) => r.model)).toEqual(["claude-opus-5-5", "claude-opus-4-8"]);
    expect(rows[0]).toMatchObject({ tokensIn: 10, tokensOut: 1, cacheReadTokens: 5, status: "ok" });
    expect(rows[1]).toMatchObject({ tokensIn: 20, tokensOut: 30, cacheWriteTokens: 7, signalId: "s1" });
  });

  it("rechazo: se factura (status error) y no se reintenta", async () => {
    create.mockResolvedValue(reply({ stop_reason: "refusal", content: [] }));
    await expect(generateImpact(item, "SYS", tel)).rejects.toThrow(/declin/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0][0]).toMatchObject({ status: "error", tokensIn: 100 });
  });

  it("error de transporte: una fila de error sin tokens y un reintento", async () => {
    create.mockRejectedValue(Object.assign(new Error("boom"), { status: 529 }));
    await expect(generateImpact(item, "SYS", tel)).rejects.toThrow(/boom/);
    expect(create).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0][0][0]).toMatchObject({ status: "error", tokensIn: null });
  });

  it("sin telemetry no registra nada", async () => {
    create.mockResolvedValue(reply());
    await generateImpact(item, "SYS");
    expect(record).not.toHaveBeenCalled();
  });
});
