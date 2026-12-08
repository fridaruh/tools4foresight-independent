/**
 * Tarifas de proveedores (USD por millón de tokens) para estimar el costo por tenant.
 *
 * El costo NO se guarda en `usage_events`: se calcula al leer con `costUsd()`. Una
 * tarifa nueva se AGREGA con su `effectiveFrom` (no se edita la vieja) para que el
 * histórico siga valorándose con la tarifa que regía en su fecha.
 *
 * Tarifas consultadas el 2026-12-07.
 */
import type { Provider } from "@/lib/telemetry";

export type Price = {
  provider: Provider;
  model: string;
  /** YYYY-MM-DD (UTC): primer día en que rige. */
  effectiveFrom: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
  source: string;
};

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";

export const PRICES: Price[] = [
  // Precio de lista (decisión de producto: se usa lista aunque el plan tenga créditos).
  { provider: "ollama", model: "gpt-oss:120b", effectiveFrom: "2026-12-07", inputPerMTok: 0.15, outputPerMTok: 0.6, cacheReadPerMTok: 0.014, source: "https://ollama.com/pricing" },
  { provider: "ollama", model: "gpt-oss:20b", effectiveFrom: "2026-12-07", inputPerMTok: 0.07, outputPerMTok: 0.3, source: "https://ollama.com/pricing" },
  { provider: "openai", model: "text-embedding-3-small", effectiveFrom: "2026-12-07", inputPerMTok: 0.02, outputPerMTok: 0, source: "https://developers.openai.com/api/docs/models/text-embedding-3-small" },
  { provider: "anthropic", model: "claude-opus-5-5", effectiveFrom: "2026-12-07", inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-opus-5", effectiveFrom: "2026-12-07", inputPerMTok: 5, outputPerMTok: 25, cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.5, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-opus-4-8", effectiveFrom: "2026-12-07", inputPerMTok: 5, outputPerMTok: 25, cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.5, source: ANTHROPIC },
  // Homepage; no hay página de precios oficial.
  { provider: "typesafe", model: "jev-1.13.0", effectiveFrom: "2026-12-07", inputPerMTok: 0.042, outputPerMTok: 0, source: "https://typesafe.ai" },
  { provider: "typesafe", model: "jev-latest", effectiveFrom: "2026-12-07", inputPerMTok: 0.042, outputPerMTok: 0, source: "https://typesafe.ai" },
  // Fetch propio (directo con UA de navegador) y Wayback Machine: sin proveedor que
  // cobre. Tarifa 0 explícita para que no aparezcan como "sin tarifa" en /admin.
  { provider: "fetch", model: "direct", effectiveFrom: "2026-12-07", inputPerMTok: 0, outputPerMTok: 0, source: "fetch propio, sin costo de proveedor" },
  { provider: "fetch", model: "wayback", effectiveFrom: "2026-12-07", inputPerMTok: 0, outputPerMTok: 0, source: "https://archive.org/help/wayback_api.php (gratuito)" },
  // Jina Reader (provider "jina", model "reader"): SIN tarifa a propósito. Consultado el
  // 2026-12-07: jina.ai/reader y jina.ai/api-dashboard/pricing no publican USD por millón
  // de tokens (solo "se cobra por tokens de la respuesta" y un modelo de precios nuevo
  // desde 2025-05-06). Cuando haya una cifra oficial, agregarla aquí con su fuente.
];

/** La tarifa vigente más reciente con `effectiveFrom <= at`, o null si no hay. */
export function priceFor(
  provider: Provider,
  model: string,
  at: Date,
  table: Price[] = PRICES,
): Price | null {
  const day = at.toISOString().slice(0, 10);
  // Ollama Cloud acepta el mismo modelo como `gpt-oss:120b` y `gpt-oss:120b-cloud`;
  // es la misma tarifa, así que el alias no debe caer en "sin tarifa".
  const wanted = provider === "ollama" ? model.replace(/-cloud$/, "") : model;
  let best: Price | null = null;
  for (const p of table) {
    if (p.provider !== provider || p.model !== wanted || p.effectiveFrom > day) continue;
    if (!best || p.effectiveFrom > best.effectiveFrom) best = p;
  }
  return best;
}

/**
 * Costo estimado en USD de un evento, o null si no hay tarifa (proveedor/modelo
 * desconocido o fecha anterior a la primera tarifa). Los tokens nulos cuentan 0.
 */
export function costUsd(
  e: {
    provider: string | null;
    model: string | null;
    tokensIn: number | null;
    tokensOut: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    createdAt: Date;
  },
  table: Price[] = PRICES,
): number | null {
  if (!e.provider || !e.model) return null;
  const price = priceFor(e.provider as Provider, e.model, e.createdAt, table);
  if (!price) return null;
  const perTok = (n: number | null, perM: number | undefined) => ((n ?? 0) * (perM ?? 0)) / 1_000_000;
  return (
    perTok(e.tokensIn, price.inputPerMTok) +
    perTok(e.tokensOut, price.outputPerMTok) +
    perTok(e.cacheReadTokens, price.cacheReadPerMTok) +
    perTok(e.cacheWriteTokens, price.cacheWritePerMTok)
  );
}
