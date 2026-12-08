/** Formato de la vista de consumo: USD con 2-4 decimales según magnitud, meses en español. */

export function formatUsd(v: number | null): string {
  if (v === null) return "—";
  const abs = Math.abs(v);
  const digits = abs === 0 ? 2 : abs >= 1 ? 2 : abs >= 0.01 ? 3 : 4;
  return `$${v.toLocaleString("es-MX", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatInt(v: number): string {
  return Math.round(v).toLocaleString("es-MX");
}

const MONTHS = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

export function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

/** Los últimos `count` meses (el actual primero), "YYYY-MM". */
export function recentMonths(current: string, count = 12): string[] {
  const [y, m] = current.split("-").map(Number);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export const PROVIDER_LABELS: Record<string, string> = {
  ollama: "Ollama",
  openai: "OpenAI",
  anthropic: "Anthropic",
  typesafe: "Typesafe",
  x: "X API (histórico)",
  fetch: "Fetch de contenido",
  jina: "Jina Reader",
};

export const OPERATION_LABELS: Record<string, string> = {
  categorize: "Categorizar",
  pestel: "PESTEL",
  analyze: "Análisis",
  impact: "Impacto",
  tags: "Etiquetas",
  embed: "Embeddings",
  cluster_naming: "Nombrar clusters",
  horizon: "Horizontes",
  jev: "JEV",
  fetch: "Recuperar contenido",
  other: "Otros",
};
