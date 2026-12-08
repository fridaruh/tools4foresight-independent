import { describe, expect, it } from "vitest";
import { access } from "node:fs/promises";
import path from "node:path";
import { DOCS_DIR, DOCS_NAV, flattenNav, parseFrontmatter, resolveDocHref } from "@/lib/docs";

describe("docs", () => {
  it("todas las páginas de la navegación existen y no hay slugs repetidos", async () => {
    const slugs = flattenNav(DOCS_NAV);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) await access(path.join(DOCS_DIR, `${slug}.mdx`));
  });
  it("parseFrontmatter lee pares de una línea y devuelve el cuerpo", () => {
    const { data, body } = parseFrontmatter('---\ntitle: "Hola"\napi: "GET /x"\n---\nTexto');
    expect(data).toMatchObject({ title: "Hola", api: "GET /x" });
    expect(body).toBe("Texto");
  });
  it("resolveDocHref reescribe solo páginas que existen", () => {
    const slugs = new Set(["index", "claves", "api/senales"]);
    expect(resolveDocHref("/claves", slugs)).toBe("/conexion/docs/claves");
    expect(resolveDocHref("/api/senales#sort", slugs)).toBe("/conexion/docs/api/senales#sort");
    expect(resolveDocHref("/", slugs)).toBe("/conexion/docs");
    expect(resolveDocHref("/perfil", slugs)).toBe("/perfil");
    expect(resolveDocHref("https://x.com", slugs)).toBe("https://x.com");
  });
});
