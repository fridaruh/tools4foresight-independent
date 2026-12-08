// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

import { retrieveContent } from "@/lib/content";
import { articleHtml, buildPdf, cloudflareHtml, paragraph, pdfLines, spaHtml } from "./fixtures";
import { html, json, mockFetch } from "./helpers";

const URL_ = "https://diario.example.com/nota";
const WB_API = "https://archive.org/wayback/available";
const WB_SNAP = "https://web.archive.org/web/20250101000000id_/";
const JINA = "https://r.jina.ai/";

const direct = (res: Response) => (u: string) => (u === URL_ ? res : undefined);
const wbApi = (res: Response) => (u: string) => (u.startsWith(WB_API) ? res : undefined);
const wbSnap = (res: Response) => (u: string) => (u.startsWith("https://web.archive.org/web/") ? res : undefined);
const jina = (res: Response) => (u: string) => (u.startsWith(JINA) ? res : undefined);
const snapshotAvailable = () => json({ archived_snapshots: { closest: { status: "200", available: true, timestamp: "20250101000000", url: "http://web.archive.org/web/20250101000000/x" } } });
const jinaOk = (content = paragraph(0) + "\n\n" + paragraph(1), extra = {}) =>
  json({ code: 200, status: 20000, data: { title: "Título Jina", description: "d", url: URL_, content, usage: { tokens: 1234 }, ...extra } });

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  vi.stubEnv("JINA_API_KEY", "jina_test_key");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("retrieveContent: cadena", () => {
  it("directo OK: no toca Wayback ni Jina", async () => {
    const { calls } = mockFetch(direct(html(articleHtml())));
    const r = await retrieveContent(URL_);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.via).toBe("direct");
    expect(r.contentType).toBe("html");
    expect(r.title).toBe("Camiones autónomos llegan al norte");
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]).toMatchObject({ via: "direct", status: "ok", httpStatus: 200 });
    expect(r.attempts[0].chars).toBeGreaterThan(800);
    expect(calls).toHaveLength(1);
    expect(String((calls[0].init?.headers as Record<string, string>)["User-Agent"])).toMatch(/Chrome\//);
  });

  it("directo 403 -> Wayback OK, en orden y con UA identificado", async () => {
    const { calls } = mockFetch(direct(html("denied", 403)), wbApi(snapshotAvailable()), wbSnap(html(articleHtml())));
    const r = await retrieveContent(URL_);
    expect(r.ok && r.via).toBe("wayback");
    expect(r.ok && r.finalUrl).toBe(URL_);
    expect(r.attempts.map((a) => [a.via, a.status])).toEqual([["direct", "blocked"], ["wayback", "ok"]]);
    expect(calls[1].url).toBe(`${WB_API}?url=${encodeURIComponent(URL_)}`);
    expect(calls[2].url).toBe(`${WB_SNAP}${URL_}`);
    expect((calls[1].init?.headers as Record<string, string>)["User-Agent"]).toBe("tools4foresight-bot/1.0 (+https://individual.tools4foresight.com)");
  });

  it("404 directo igual intenta Wayback", async () => {
    mockFetch(direct(html("gone", 404)), wbApi(snapshotAvailable()), wbSnap(html(articleHtml())));
    const r = await retrieveContent(URL_);
    expect(r.ok && r.via).toBe("wayback");
    expect(r.attempts[0]).toMatchObject({ status: "not_found", httpStatus: 404 });
  });

  it.each([
    [401, "blocked"], [402, "paywall"], [403, "blocked"], [429, "blocked"], [410, "not_found"], [500, "error"], [503, "error"],
  ])("HTTP %i directo -> %s", async (code, status) => {
    mockFetch(direct(html("x", code)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk()));
    const r = await retrieveContent(URL_);
    expect(r.attempts[0]).toMatchObject({ via: "direct", status, httpStatus: code });
  });

  it("Cloudflare (HTML y header cf-mitigated) -> blocked y sigue", async () => {
    mockFetch(direct(html(cloudflareHtml, 200)), wbApi(snapshotAvailable()), wbSnap(html(articleHtml())));
    expect((await retrieveContent(URL_)).attempts[0].status).toBe("blocked");
    mockFetch(direct(html(articleHtml(), 403, { "cf-mitigated": "challenge" })), wbApi(snapshotAvailable()), wbSnap(html(articleHtml())));
    expect((await retrieveContent(URL_)).attempts[0]).toMatchObject({ status: "blocked", detail: "cf-mitigated: challenge" });
  });

  it("SPA vacía -> insufficient, luego Jina", async () => {
    mockFetch(direct(html(spaHtml)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk()));
    const r = await retrieveContent(URL_);
    expect(r.attempts.map((a) => a.status)).toEqual(["insufficient", "no_snapshot", "ok"]);
    expect(r.ok && r.via).toBe("jina");
  });

  it("todo falla -> ok:false con los tres intentos", async () => {
    mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })), jina(json({ code: 402, name: "InsufficientBalanceError" }, 402)));
    const r = await retrieveContent(URL_);
    expect(r.ok).toBe(false);
    expect(r.attempts.map((a) => [a.via, a.status])).toEqual([["direct", "blocked"], ["wayback", "no_snapshot"], ["jina", "paywall"]]);
    if (!r.ok) expect(r.reason).toContain("all_failed");
  });

  it("PDF directo", async () => {
    mockFetch(direct(new Response(buildPdf(pdfLines(), "Informe X"), { headers: { "content-type": "application/pdf" } })));
    const r = await retrieveContent("https://diario.example.com/nota");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.contentType).toBe("pdf");
      expect(r.title).toBe("Informe X");
      expect(r.bodyText.length).toBeGreaterThan(800);
    }
  });

  it("PDF de Wayback (snapshot con id_)", async () => {
    mockFetch(direct(html("x", 404)), wbApi(snapshotAvailable()), wbSnap(new Response(buildPdf(pdfLines()), { headers: { "content-type": "application/pdf" } })));
    const r = await retrieveContent(URL_);
    expect(r.ok && r.via).toBe("wayback");
    expect(r.ok && r.contentType).toBe("pdf");
  });

  it("recorta bodyText a <= 8000 en párrafo", async () => {
    mockFetch(direct(html(articleHtml().replace("</article>", `${Array.from({ length: 30 }, (_, i) => `<p>${paragraph(i)}</p>`).join("")}</article>`))));
    const r = await retrieveContent(URL_);
    expect(r.ok && r.bodyText.length).toBeLessThanOrEqual(8000);
    expect(r.ok && r.bodyText.length).toBeGreaterThan(4000);
  });
});

describe("Wayback", () => {
  it("429 en la API: se registra y NO se reintenta", async () => {
    const { calls } = mockFetch(direct(html("x", 403)), wbApi(new Response("slow down", { status: 429 })), jina(jinaOk()));
    const r = await retrieveContent(URL_);
    expect(r.attempts[1]).toMatchObject({ via: "wayback", status: "blocked", httpStatus: 429 });
    expect(calls.filter((c) => c.url.startsWith(WB_API))).toHaveLength(1);
    expect(r.ok && r.via).toBe("jina");
  });
  it("snapshot con status distinto de 200 -> no_snapshot", async () => {
    mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: { closest: { status: "302", timestamp: "20250101000000" } } })), jina(jinaOk()));
    expect((await retrieveContent(URL_)).attempts[1].status).toBe("no_snapshot");
  });
  it("snapshot que es una página insuficiente se marca insufficient", async () => {
    mockFetch(direct(html("x", 403)), wbApi(snapshotAvailable()), wbSnap(html(spaHtml)), jina(jinaOk()));
    expect((await retrieveContent(URL_)).attempts[1].status).toBe("insufficient");
  });
});

describe("Jina", () => {
  it("manda Bearer, pide JSON y reporta tokens", async () => {
    const { calls } = mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk()));
    const r = await retrieveContent(URL_);
    const call = calls.find((c) => c.url.startsWith(JINA))!;
    expect(call.url).toBe(`${JINA}${URL_}`);
    const h = call.init?.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer jina_test_key");
    expect(h.Accept).toBe("application/json");
    expect(h["X-Return-Format"]).toBe("text");
    expect(r.attempts[2]).toMatchObject({ via: "jina", status: "ok", tokens: 1234 });
    expect(r.ok && r.title).toBe("Título Jina");
  });
  it("sin key -> skipped y no llama a Jina", async () => {
    vi.stubEnv("JINA_API_KEY", "");
    const { calls } = mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })));
    const r = await retrieveContent(URL_);
    expect(r.ok).toBe(false);
    expect(r.attempts[2]).toMatchObject({ via: "jina", status: "skipped" });
    expect(calls.some((c) => c.url.startsWith(JINA))).toBe(false);
  });
  it("captcha en el contenido -> blocked", async () => {
    mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk("Just a moment... Verify you are human. Captcha required.")));
    expect((await retrieveContent(URL_)).attempts[2].status).toBe("blocked");
  });
  it("200 con 'Target URL returned error 403' -> blocked", async () => {
    mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk("Warning: Target URL returned error 403: Forbidden")));
    expect((await retrieveContent(URL_)).attempts[2]).toMatchObject({ status: "blocked" });
  });
  it("contenido corto -> insufficient (con tokens)", async () => {
    mockFetch(direct(html("x", 403)), wbApi(json({ archived_snapshots: {} })), jina(jinaOk("poco texto")));
    expect((await retrieveContent(URL_)).attempts[2]).toMatchObject({ status: "insufficient", tokens: 1234 });
  });
});

describe("opciones", () => {
  it("budgetMs agotado -> intentos restantes 'skipped'", async () => {
    mockFetch(direct(html("x", 403)));
    const r = await retrieveContent(URL_, { budgetMs: 0 });
    expect(r.attempts.map((a) => a.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(r.ok).toBe(false);
  });
  it("signal abortada corta la cadena", async () => {
    const ac = new AbortController();
    ac.abort();
    const { fn } = mockFetch(direct(html(articleHtml())));
    const r = await retrieveContent(URL_, { signal: ac.signal });
    expect(r).toMatchObject({ ok: false, reason: "aborted" });
    expect(fn).not.toHaveBeenCalled();
  });
  it("timeout del intento directo -> status timeout y sigue", async () => {
    mockFetch((u, init) => u === URL_ ? new Promise<Response>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("t", "TimeoutError")))) : undefined, wbApi(json({ archived_snapshots: {} })), jina(jinaOk()));
    const r = await retrieveContent(URL_, { budgetMs: 150 });
    expect(r.attempts[0].status).toBe("timeout");
  });
});
