import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Documentación de conexión (API pública y MCP). Vive en docs/conexion como
 * páginas .mdx y la app las sirve en /conexion/docs a cualquier persona con
 * sesión (un `member` también genera claves, así que también las necesita).
 *
 * La navegación (`DOCS_NAV`) manda: una página que no esté en ella no se sirve,
 * lo que además impide que un slug arme una ruta fuera de la carpeta.
 */
export const DOCS_DIR = path.join(process.cwd(), "docs", "conexion");
export const DOCS_BASE = "/conexion/docs";

export type DocsGroup = { group: string; pages: string[] };

export const DOCS_NAV: DocsGroup[] = [
  { group: "Primeros pasos", pages: ["index", "claves", "visibilidad"] },
  { group: "Servidor MCP", pages: ["mcp"] },
  { group: "API pública", pages: ["api/introduccion", "api/senales", "api/recursos"] },
];

export type DocFrontmatter = {
  title: string;
  description?: string;
  sidebarTitle?: string;
  /** Cabecera de endpoint: "GET /api/public/v1/signals". */
  api?: string;
};

/** Los slugs en el orden de la navegación (sirve para anterior / siguiente). */
export function flattenNav(groups: DocsGroup[]): string[] {
  return groups.flatMap((group) => group.pages);
}

/** Frontmatter de pares `clave: "valor"` de una línea. No hace falta YAML completo. */
export function parseFrontmatter(source: string): { data: DocFrontmatter; body: string } {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { data: { title: "" }, body: source };
  const data: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z]\w*):\s*(.*)$/);
    if (!pair) continue;
    data[pair[1]] = pair[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { data: { ...data, title: data.title ?? "" }, body: source.slice(match[0].length) };
}

export async function readDoc(slug: string): Promise<{ data: DocFrontmatter; body: string }> {
  const raw = await readFile(path.join(DOCS_DIR, `${slug}.mdx`), "utf8");
  return parseFrontmatter(raw);
}

/** Títulos de todas las páginas de la navegación, para la barra lateral. */
export async function getDocTitles(slugs: string[]): Promise<Record<string, string>> {
  const entries = await Promise.all(
    slugs.map(async (slug) => {
      const { data } = await readDoc(slug);
      return [slug, data.sidebarTitle || data.title || slug] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Los enlaces internos de las páginas son absolutos a la raíz del sitio de docs
 * (`/claves`, `/api/senales#paginacion`). Dentro de la app se reescriben bajo
 * /conexion/docs, pero solo si apuntan a una página que existe: `/api/public/v1/...`
 * en el texto es una ruta de la API, no una página.
 */
export function resolveDocHref(href: string, slugs: ReadonlySet<string>): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  const [pathPart, hash = ""] = href.split("#");
  const slug = pathPart.replace(/^\/+|\/+$/g, "") || "index";
  if (!slugs.has(slug)) return href;
  const target = slug === "index" ? DOCS_BASE : `${DOCS_BASE}/${slug}`;
  return hash ? `${target}#${hash}` : target;
}
