// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

import { assertSafeUrl, BlockedUrlError, isPrivateIp } from "@/lib/content/ssrf";
import { safeFetch, FetchError, MAX_HTML_BYTES, MAX_PDF_BYTES } from "@/lib/content/http";
import { retrieveContent } from "@/lib/content";
import { mockFetch, html } from "./helpers";

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

describe("isPrivateIp", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fd00::1", "fc12::1",
    "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "ff02::1",
  ])("bloquea %s", (ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.63.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
    "permite %s",
    (ip) => expect(isPrivateIp(ip)).toBe(false),
  );
});

describe("assertSafeUrl", () => {
  it.each(["file:///etc/passwd", "ftp://example.com/x", "gopher://x", "javascript:alert(1)", "data:text/html,hola"])(
    "rechaza esquema %s",
    async (u) => expect(assertSafeUrl(u)).rejects.toBeInstanceOf(BlockedUrlError),
  );
  it.each([
    "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[fd00::1]/",
    "http://localhost:3000/", "http://foo.internal/", "http://2130706433/", "http://0x7f.0.0.1/",
  ])("rechaza %s", async (u) => expect(assertSafeUrl(u)).rejects.toBeInstanceOf(BlockedUrlError));

  it("rechaza un dominio que resuelve a IP privada (aunque sea una sola)", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34" }, { address: "10.0.0.5" }]);
    await expect(assertSafeUrl("https://evil.example.com/")).rejects.toThrow("private_ip");
  });
  it("rechaza credenciales en la URL y DNS fallido", async () => {
    await expect(assertSafeUrl("https://user:pw@example.com/")).rejects.toThrow("credentials_in_url");
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(assertSafeUrl("https://nope.example.com/")).rejects.toThrow("dns_failed");
  });
  it("acepta una URL pública", async () => {
    expect((await assertSafeUrl("https://example.com/a")).hostname).toBe("example.com");
  });
});

describe("safeFetch", () => {
  it("rechaza un redirect hacia una IP privada y no la pide", async () => {
    const { calls } = mockFetch((url) =>
      url === "https://example.com/a" ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }) : undefined,
    );
    await expect(safeFetch("https://example.com/a", { timeoutMs: 1000 })).rejects.toBeInstanceOf(BlockedUrlError);
    expect(calls.map((c) => c.url)).toEqual(["https://example.com/a"]);
  });
  it("rechaza un redirect cuyo host resuelve a IP privada", async () => {
    lookupMock.mockImplementation(async (h: string) => [{ address: h === "internal.example.com" ? "10.0.0.9" : "93.184.216.34" }]);
    mockFetch((url) => (url.includes("example.com/a") && !url.includes("internal") ? new Response(null, { status: 301, headers: { location: "https://internal.example.com/x" } }) : undefined));
    await expect(safeFetch("https://example.com/a", { timeoutMs: 1000 })).rejects.toThrow("private_ip");
  });
  it("sigue redirects relativos y falla pasados 5", async () => {
    let n = 0;
    mockFetch(() => new Response(null, { status: 302, headers: { location: `/r${++n}` } }));
    await expect(safeFetch("https://example.com/a", { timeoutMs: 1000 })).rejects.toMatchObject({ kind: "redirects" });
    expect(n).toBe(6); // petición inicial + 5 redirects, el sexto ya no se sigue
  });
  it("corta el stream HTML a 2 MB", async () => {
    mockFetch(() => html("a".repeat(MAX_HTML_BYTES + 500_000)));
    const res = await safeFetch("https://example.com/big", { timeoutMs: 5000 });
    expect(res.truncated).toBe(true);
    expect(res.body.byteLength).toBe(MAX_HTML_BYTES);
  });
  it("PDF: permite hasta 15 MB y rechaza content-length mayor", async () => {
    mockFetch(() => new Response("x", { headers: { "content-type": "application/pdf", "content-length": String(MAX_PDF_BYTES + 1) } }));
    await expect(safeFetch("https://example.com/a.pdf", { timeoutMs: 1000 })).rejects.toMatchObject({ kind: "too_large" });
    mockFetch(() => new Response("p".repeat(MAX_HTML_BYTES + 10), { headers: { "content-type": "application/pdf" } }));
    const ok = await safeFetch("https://example.com/a.pdf", { timeoutMs: 1000 });
    expect(ok.truncated).toBe(false);
  });
  it("timeout -> FetchError timeout", async () => {
    mockFetch((_u, init) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError")))));
    const err = await safeFetch("https://example.com/slow", { timeoutMs: 20 }).catch((e) => e);
    expect(err).toBeInstanceOf(FetchError);
    expect(err.kind).toBe("timeout");
  });
});

describe("retrieveContent + SSRF", () => {
  it.each(["file:///etc/passwd", "http://127.0.0.1/admin", "http://169.254.169.254/"])("rechaza %s sin tocar la red", async (u) => {
    const { fn } = mockFetch(() => html("nope"));
    const r = await retrieveContent(u);
    expect(r.ok).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    if (!r.ok) expect(r.reason).toMatch(/^url_rejected/);
  });
});
