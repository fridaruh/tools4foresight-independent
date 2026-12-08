// De dónde vienen las señales: ranking de dominios y reparto por vía de entrada.
// Lógica pura para que la página de categorías (y cualquier otra) solo pase filas.

import { sourceLabel } from "@/lib/format";

export type SourceRow = {
  /** 'single' | 'list' | 'csv' */
  source: string;
  /** Host ya normalizado al guardar la señal (sin `www.`). */
  domain: string;
};

export type SourceCount = { name: string; count: number; share: number };

export type SourcesSummary = {
  total: number;
  domains: SourceCount[];
  /** Cómo entraron las señales (enlace suelto, lista, CSV), con su etiqueta legible. */
  channels: SourceCount[];
};

export const SOURCES_TOP_N = 15;

// Alias del mismo sitio que conviene contar juntos. `domain` ya viene sin
// `www.`; aquí se pliegan además los subdominios móviles y los acortadores
// propios de un sitio.
const HOST_ALIASES: Record<string, string> = {
  "youtu.be": "youtube.com",
  "gist.github.com": "github.com",
};

export function normalizeDomain(domain: string | null | undefined): string | null {
  if (!domain) return null;
  const host = domain.toLowerCase().replace(/^www\./, "").replace(/^m\./, "").replace(/^amp\./, "");
  if (!host) return null;
  return HOST_ALIASES[host] ?? host;
}

function rank(counter: Map<string, number>, total: number, topN: number): SourceCount[] {
  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([name, count]) => ({ name, count, share: total > 0 ? count / total : 0 }));
}

export function summarizeSources(rows: SourceRow[], topN = SOURCES_TOP_N): SourcesSummary {
  const domains = new Map<string, number>();
  const channels = new Map<string, number>();

  for (const row of rows) {
    const domain = normalizeDomain(row.domain);
    if (domain) domains.set(domain, (domains.get(domain) ?? 0) + 1);
    const channel = sourceLabel(row.source);
    channels.set(channel, (channels.get(channel) ?? 0) + 1);
  }

  return {
    total: rows.length,
    domains: rank(domains, rows.length, topN),
    channels: rank(channels, rows.length, topN),
  };
}
