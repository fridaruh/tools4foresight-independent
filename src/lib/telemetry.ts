/**
 * Registrador de llamadas a proveedores externos (telemetría de costo por tenant).
 *
 * La plataforma paga los tokens (keys globales), así que cada llamada a Ollama /
 * OpenAI / Claude / Jev deja una fila en `usage_events` con proveedor, modelo,
 * operación, tokens, latencia y estado. El costo en USD NO se guarda: se calcula
 * al leer con `costUsd()` (src/lib/pricing.ts), para que corregir una tarifa
 * corrija también el histórico.
 *
 * Reglas (CLAUDE.md #1 y #2):
 *  - Cada registro abre SU PROPIA transacción corta `withOwner(ownerId)`; nunca se
 *    llama desde dentro de una transacción que envuelva la llamada al proveedor.
 *  - Nunca lanza: la telemetría no debe tumbar un job. Si falla, loguea y sigue.
 *  - `kind` se mantiene lleno por compatibilidad: `/api/jobs/alerts` y el panel
 *    viejo agrupan por `kind` (`ollama_call`, `openai_embed`, ...; `x_page` solo en
 *    filas históricas).
 */
import { withOwner } from "@/lib/tenant-db";

/**
 * `x` es un valor LEGADO: la ingesta de X ya no existe (Fase 3) y nada nuevo lo
 * registra, pero `usage_events` conserva sus filas históricas y el panel de consumo
 * y `pricing.ts` las siguen leyendo con este tipo.
 */
export type Provider = "ollama" | "openai" | "anthropic" | "typesafe" | "x" | "fetch" | "jina";

export type Operation =
  | "categorize"
  | "pestel"
  | "analyze"
  | "impact"
  | "tags"
  | "embed"
  | "cluster_naming"
  | "horizon"
  | "jev"
  /** Recuperación de contenido de una señal (src/lib/content): un evento por intento. */
  | "fetch"
  | "other";

export type ProviderCall = {
  ownerId: string;
  provider: Provider;
  model: string;
  operation: Operation;
  signalId?: string | null;
  jobRunId?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  latencyMs: number;
  status: "ok" | "error";
  /** Unidades de la llamada (tamaño del lote en embeddings). Por defecto 1. */
  units?: number;
};

/** Contexto que un caller pasa a `ollamaChat` para que registre la llamada. */
export type TelemetryContext = {
  ownerId: string;
  operation: Operation;
  signalId?: string | null;
  jobRunId?: string | null;
};

/** Contexto sin la operación: lo que pasa un caller; la capa que conoce la operación la completa. */
export type TelemetryBase = Omit<TelemetryContext, "operation">;

/** `kind` legado por proveedor; `/api/jobs/alerts` agrupa por este valor. */
function legacyKind(call: Pick<ProviderCall, "provider" | "operation">): string {
  if (call.provider === "openai" && call.operation === "embed") return "openai_embed";
  return `${call.provider}_call`;
}

function toRow(call: ProviderCall) {
  const int = (n: number | null | undefined) =>
    n === null || n === undefined || !Number.isFinite(n) ? null : Math.max(0, Math.round(n));
  return {
    ownerId: call.ownerId,
    kind: legacyKind(call),
    units: call.units ?? 1,
    provider: call.provider,
    model: call.model,
    operation: call.operation,
    signalId: call.signalId ?? null,
    jobRunId: call.jobRunId ?? null,
    tokensIn: int(call.tokensIn),
    tokensOut: int(call.tokensOut),
    cacheReadTokens: int(call.cacheReadTokens),
    cacheWriteTokens: int(call.cacheWriteTokens),
    latencyMs: int(call.latencyMs) ?? 0,
    status: call.status,
  };
}

/** Registra una llamada en su propia transacción corta. Nunca lanza. */
export async function recordProviderCall(call: ProviderCall): Promise<void> {
  await recordProviderCalls([call]);
}

/** Registra varias llamadas, una sola transacción por owner. Nunca lanza. */
export async function recordProviderCalls(calls: ProviderCall[]): Promise<void> {
  if (calls.length === 0) return;
  const byOwner = new Map<string, ProviderCall[]>();
  for (const call of calls) {
    const list = byOwner.get(call.ownerId) ?? [];
    list.push(call);
    byOwner.set(call.ownerId, list);
  }
  for (const [ownerId, group] of byOwner) {
    try {
      await withOwner(ownerId, (tx) => tx.usageEvent.createMany({ data: group.map(toRow) }));
    } catch (error) {
      console.error(
        `[telemetry] no se pudo registrar ${group.length} llamada(s) de ${ownerId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}
