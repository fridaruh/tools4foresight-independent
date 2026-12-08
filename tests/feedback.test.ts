import { describe, expect, it } from "vitest";
import { MAX_FEEDBACK_CHARS, formatFeedbackEmail, parseFeedbackBody } from "@/lib/feedback";

describe("parseFeedbackBody", () => {
  it("recorta el mensaje y acepta una ruta interna", () => {
    const r = parseFeedbackBody({ message: "  hola  ", path: "/senales" });
    expect(r).toEqual({ ok: true, value: { message: "hola", path: "/senales" } });
  });
  it("rechaza vacío, no-string y demasiado largo", () => {
    expect(parseFeedbackBody({ message: "   " }).ok).toBe(false);
    expect(parseFeedbackBody({ message: 3 }).ok).toBe(false);
    expect(parseFeedbackBody(null).ok).toBe(false);
    expect(parseFeedbackBody({ message: "x".repeat(MAX_FEEDBACK_CHARS + 1) }).ok).toBe(false);
    expect(parseFeedbackBody({ message: "x".repeat(MAX_FEEDBACK_CHARS) }).ok).toBe(true);
  });
  it("descarta rutas que no empiezan con /", () => {
    const r = parseFeedbackBody({ message: "a", path: "https://evil.com" });
    expect(r.ok && r.value.path).toBe(null);
  });
});

describe("formatFeedbackEmail", () => {
  it("incluye persona, organización, rol y página", () => {
    const { subject, body } = formatFeedbackEmail(
      { message: "falta algo", path: "/enrich" },
      { personName: "Ana", personEmail: "a@x.com", orgName: "Acme", orgRole: "member", path: "/enrich" },
    );
    expect(subject).toBe("Comentario de Ana · Acme");
    expect(body).toContain("Ana <a@x.com>");
    expect(body).toContain("Acme (member)");
    expect(body).toContain("/enrich");
    expect(body).toContain("falta algo");
  });
  it("tolera persona sin nombre y sin organización", () => {
    const { subject, body } = formatFeedbackEmail(
      { message: "m", path: null },
      { personName: "", personEmail: "a@x.com", orgName: null, orgRole: null, path: null },
    );
    expect(subject).toBe("Comentario de a@x.com");
    expect(body).toContain("sin organización");
  });
});
