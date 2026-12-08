// @vitest-environment node
import { describe, expect, it } from "vitest";
import { evaluateHtml } from "@/lib/content/html";
import { extractPdf, linesToParagraphs } from "@/lib/content/pdf";
import { trimToParagraphBoundary } from "@/lib/content/text";
import { MAX_BODY_CHARS } from "@/lib/content";
import { articleHtml, buildPdf, cloudflareHtml, paragraph, paywallHtml, pdfLines, spaHtml } from "./fixtures";

describe("evaluateHtml (Readability sobre linkedom)", () => {
  it("artículo normal: texto limpio sin cromo y metadatos", () => {
    const ev = evaluateHtml(articleHtml(), "https://diario.example.com/nota");
    expect(ev.status).toBe("ok");
    expect(ev.title).toBe("Camiones autónomos llegan al norte");
    expect(ev.description).toBe("Una mirada a las flotas sin conductor.");
    expect(ev.imageUrl).toBe("https://diario.example.com/img/camion.jpg");
    expect(ev.articlePublishedAt?.toISOString()).toBe("2026-03-04T10:00:00.000Z");
    expect(ev.text).toContain("flotas autónomas");
    expect(ev.text).not.toMatch(/boletín|derechos reservados|Inicio/);
    expect(ev.text.split("\n\n").length).toBeGreaterThanOrEqual(6); // conserva párrafos
  });
  it("fecha desde JSON-LD y <time>", () => {
    const ld = evaluateHtml(articleHtml('<script type="application/ld+json">{"datePublished":"2025-01-02"}</script>').replace(/<meta property="article:published_time"[^>]*>/, ""), "https://x.com/");
    expect(ld.articlePublishedAt?.getUTCFullYear()).toBe(2025);
  });
  it("paywall con JSON-LD y texto corto", () => {
    expect(evaluateHtml(paywallHtml, "https://x.com/").status).toBe("paywall");
  });
  it("isAccessibleForFree:false con texto largo NO descarta", () => {
    const long = articleHtml('<script type="application/ld+json">{"isAccessibleForFree":false}</script>').replace("</article>", `${"<p>" + paragraph(1) + "</p>".repeat(1)}${"<p>" + paragraph(2) + "</p>".repeat(1)}${"<p>" + paragraph(3) + "</p>"}</article>`);
    expect(evaluateHtml(long, "https://x.com/").status).toBe("ok");
  });
  it("página de Cloudflare -> blocked", () => {
    const ev = evaluateHtml(cloudflareHtml, "https://x.com/");
    expect(ev.status).toBe("blocked");
  });
  it("captcha en página corta -> blocked", () => {
    expect(evaluateHtml('<html><head><title>Hola</title></head><body><div class="g-recaptcha"></div><p>Verify you are human</p></body></html>', "https://x.com/").status).toBe("blocked");
  });
  it("SPA vacía -> insufficient", () => {
    expect(evaluateHtml(spaHtml, "https://x.com/").status).toBe("insufficient");
  });
  it("texto justo bajo 800 -> insufficient", () => {
    const ev = evaluateHtml(`<html><body><article><p>${"palabra ".repeat(80)}</p></article></body></html>`, "https://x.com/");
    expect(ev.status).toBe("insufficient");
  });
});

describe("PDF", () => {
  it("extrae texto y título de la metadata", async () => {
    const r = await extractPdf(buildPdf(pdfLines(), "Informe de prospectiva 2026"));
    expect(r.title).toBe("Informe de prospectiva 2026");
    expect(r.text.length).toBeGreaterThan(800);
    expect(r.text).toContain("flotas autonomas");
  });
  it("sin metadata: título = primera línea", async () => {
    const r = await extractPdf(buildPdf(["Titulo del documento", ...pdfLines(3)]));
    expect(r.title).toMatch(/^Titulo del documento/);
  });
  it("linesToParagraphs une líneas partidas", () => {
    expect(linesToParagraphs("una frase\npartida en dos")).toBe("una frase partida en dos");
  });
});

describe("trimToParagraphBoundary", () => {
  it("no toca textos cortos", () => expect(trimToParagraphBoundary("hola")).toBe("hola"));
  it("recorta a <= 8000 en límite de párrafo", () => {
    const text = Array.from({ length: 40 }, (_, i) => paragraph(i)).join("\n\n");
    expect(text.length).toBeGreaterThan(MAX_BODY_CHARS);
    const out = trimToParagraphBoundary(text);
    expect(out.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(out.length).toBeGreaterThan(MAX_BODY_CHARS * 0.5);
    expect(text.startsWith(out)).toBe(true);
    expect(text.slice(out.length, out.length + 2)).toBe("\n\n"); // cortó justo en un salto de párrafo
  });
  it("un párrafo gigante se corta en oración/palabra", () => {
    const out = trimToParagraphBoundary("Una oración larga. ".repeat(1000));
    expect(out.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(out.endsWith(".")).toBe(true);
  });
});
