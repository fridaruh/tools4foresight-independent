import { describe, expect, it } from "vitest";
import { BODY_LIMITS, clipText, signalTextLines, type SignalTextInput } from "@/lib/signal-text";

const base: SignalTextInput = {
  id: "1",
  url: "https://ejemplo.test/nota",
  domain: "ejemplo.test",
  title: "Título",
  description: null,
  notes: null,
  bodyText: "Primer párrafo.\n\nSegundo párrafo con más texto.",
};

describe("signalTextLines", () => {
  it("sin límite de cuerpo no incluye el bodyText (por omisión)", () => {
    expect(signalTextLines(base).join("\n")).not.toContain("Primer párrafo");
  });

  it("con límite incluye el cuerpo en UNA línea (no rompe la frontera entre items de un lote)", () => {
    const lines = signalTextLines(base, { body: 1000 });
    const body = lines.find((l) => l.startsWith("texto del articulo (extracto): "));
    expect(body).toBe("texto del articulo (extracto): Primer párrafo. Segundo párrafo con más texto.");
    expect(lines.join("\n")).not.toContain("\n\n");
  });

  it("omite el cuerpo si es null o vacío", () => {
    expect(signalTextLines({ ...base, bodyText: null }, { body: 500 }).some((l) => l.startsWith("texto"))).toBe(false);
    expect(signalTextLines({ ...base, bodyText: "  " }, { body: 500 }).some((l) => l.startsWith("texto"))).toBe(false);
  });

  it("los lotes reciben menos cuerpo que los prompts de una sola señal", () => {
    expect(BODY_LIMITS.categorize).toBeLessThan(BODY_LIMITS.tldr);
    expect(BODY_LIMITS.pestel).toBeLessThan(BODY_LIMITS.impact);
    expect(BODY_LIMITS.tldr).toBe(8000);
  });
});

describe("clipText", () => {
  it("no toca lo que cabe", () => expect(clipText("hola  mundo", 50)).toBe("hola mundo"));
  it("recorta en límite de palabra y marca el corte", () => {
    const out = clipText("uno dos tres cuatro cinco seis", 16);
    expect(out).toBe("uno dos tres…");
    expect(out.length).toBeLessThanOrEqual(17);
  });
  it("0 → vacío", () => expect(clipText("algo", 0)).toBe(""));
});
