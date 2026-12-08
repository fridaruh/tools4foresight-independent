/**
 * Impacto con Claude (portado de x-likes-curator/src/lib/impact.ts), detrás de un
 * switch apagado por defecto: `IMPACT_PROVIDER=ollama|claude` (default `ollama`).
 *
 * Key GLOBAL de plataforma (`ANTHROPIC_API_KEY` en Vercel), sin BYOK: la suscripción
 * incluye los tokens y su costo se mide en `usage_events` (CLAUDE.md #4). Con
 * `claude` y sin key, `impactProvider()` loguea y devuelve `ollama`: una señal nunca
 * falla por configuración.
 *
 * Modelo: `IMPACT_CLAUDE_MODEL`, por defecto `claude-opus-5-5` (el Opus vigente, más
 * barato que `claude-opus-5` que usaba el curator: $4/$20 vs $5/$25 por MTok). Si los
 * clasificadores de seguridad declinan, el API reintenta server-side en
 * `IMPACT_CLAUDE_FALLBACK_MODEL` (default `claude-opus-4-8`) dentro de la misma llamada.
 *
 * Prompt caching: el system prompt (fijo entre señales) lleva el breakpoint
 * `cache_control`; lo variable va en el mensaje de usuario, después del prefijo. Ojo:
 * un prefijo menor al mínimo cacheable del modelo no se cachea (silencioso); si el
 * prompt crece desde la pantalla de Sistema, empieza a cachear solo.
 *
 * Telemetría: una fila por intento FACTURADO, fuera de transacciones (CLAUDE.md #2).
 */
import Anthropic from "@anthropic-ai/sdk";
import { PermanentOllamaError } from "@/lib/ollama";
import { recordProviderCalls, type ProviderCall, type TelemetryContext } from "@/lib/telemetry";

export const DEFAULT_IMPACT_CLAUDE_MODEL = "claude-opus-5-5";
export const DEFAULT_IMPACT_CLAUDE_FALLBACK_MODEL = "claude-opus-4-8";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export type ImpactProvider = "ollama" | "claude";

let warnedNoKey = false;

/** Qué proveedor genera el impacto. Nunca lanza: sin key, cae a Ollama. */
export function impactProvider(): ImpactProvider {
  if (process.env.IMPACT_PROVIDER?.trim().toLowerCase() !== "claude") return "ollama";
  if (!process.env.ANTHROPIC_API_KEY) {
    if (!warnedNoKey) {
      warnedNoKey = true;
      console.warn(
        "[impact] IMPACT_PROVIDER=claude pero falta ANTHROPIC_API_KEY: se usa Ollama.",
      );
    }
    return "ollama";
  }
  return "claude";
}

export function claudeImpactModel(): string {
  return process.env.IMPACT_CLAUDE_MODEL?.trim() || DEFAULT_IMPACT_CLAUDE_MODEL;
}

function fallbackModel(): string {
  return process.env.IMPACT_CLAUDE_FALLBACK_MODEL?.trim() || DEFAULT_IMPACT_CLAUDE_FALLBACK_MODEL;
}

let cached: { key: string; client: Anthropic } | null = null;

function getClient(apiKey: string): Anthropic {
  // maxRetries 0: el reintento (uno) lo decide withOneRetry; los del SDK se comerían el
  // presupuesto de la corrida y facturarían dos veces un timeout.
  if (!cached || cached.key !== apiKey) cached = { key: apiKey, client: new Anthropic({ apiKey, maxRetries: 0 }) };
  return cached.client;
}

type UsageLike = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  model?: string | null;
};

/**
 * Filas de telemetría de una respuesta. Con `usage.iterations` (fallback server-side)
 * una por iteración con SU modelo y tokens; sin ellas, una con el `usage` de nivel
 * superior y el modelo de la respuesta. La latencia total se anota en la primera fila.
 */
export function claudeUsageCalls(
  response: { model?: string | null; usage?: (UsageLike & { iterations?: UsageLike[] | null }) | null },
  requestedModel: string,
  base: Pick<ProviderCall, "ownerId" | "operation" | "signalId" | "jobRunId">,
  latencyMs: number,
  status: "ok" | "error",
): ProviderCall[] {
  const usage = response.usage;
  const responseModel = response.model || requestedModel;
  const entries: UsageLike[] =
    usage?.iterations && usage.iterations.length > 0 ? usage.iterations : [{ ...(usage ?? {}) }];
  return entries.map((u, i) => ({
    ...base,
    provider: "anthropic",
    model: u.model || (usage?.iterations?.length ? requestedModel : responseModel),
    tokensIn: u.input_tokens ?? null,
    tokensOut: u.output_tokens ?? null,
    cacheReadTokens: u.cache_read_input_tokens ?? null,
    cacheWriteTokens: u.cache_creation_input_tokens ?? null,
    latencyMs: i === 0 ? latencyMs : 0,
    status,
  }));
}

export type ClaudeChatOptions = {
  system: string;
  user: string;
  timeoutMs: number;
  telemetry?: TelemetryContext;
};

/**
 * Una llamada a Claude; devuelve el texto. NO llamar dentro de `withOwner`: el registro
 * de telemetría abre su propia transacción corta, después de la respuesta.
 */
export async function claudeChat({ system, user, timeoutMs, telemetry }: ClaudeChatOptions): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new PermanentOllamaError("Falta ANTHROPIC_API_KEY.");

  const model = claudeImpactModel();
  const fallback = fallbackModel();
  const startedAt = Date.now();
  let calls: ProviderCall[] | null = null;
  const base = telemetry && {
    ownerId: telemetry.ownerId,
    operation: telemetry.operation,
    signalId: telemetry.signalId ?? null,
    jobRunId: telemetry.jobRunId ?? null,
  };

  try {
    const response = await getClient(apiKey).beta.messages.create(
      {
        model,
        max_tokens: 16000,
        // Opus 5.5 siempre piensa; el esfuerzo es la única palanca (default `medium`).
        output_config: { effort: "medium" },
        ...(fallback !== model
          ? { betas: [FALLBACK_BETA], fallbacks: [{ model: fallback }] }
          : {}),
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
      },
      // Mismo tope por llamada que el resto del análisis (presupuesto del job).
      { timeout: timeoutMs },
    );

    const refused = response.stop_reason === "refusal";
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    const ok = !refused && text !== "";
    if (base) calls = claudeUsageCalls(response, model, base, Date.now() - startedAt, ok ? "ok" : "error");

    // Rechazo: determinista, reintentar facturaría lo mismo otra vez.
    if (refused) throw new PermanentOllamaError("Claude declinó generar el impacto de este item");
    if (!text) throw new Error("Respuesta vacía del modelo de impacto");
    return text;
  } catch (error) {
    if (error instanceof PermanentOllamaError) throw error;
    // Error de transporte / HTTP: no hay usage que facturar, pero el intento se anota.
    if (base && !calls) {
      calls = claudeUsageCalls({ model, usage: null }, model, base, Date.now() - startedAt, "error");
    }
    const e = error as { status?: number; name?: string; message?: string };
    const message = `Anthropic: ${e.message ?? String(error)}`;
    if (e.name === "APIConnectionTimeoutError" || e.name === "TimeoutError") {
      throw Object.assign(new Error(message), { name: "TimeoutError" });
    }
    // 4xx (salvo 429): key mala, modelo inexistente, payload inválido — fallan igual.
    if (typeof e.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 429) {
      throw new PermanentOllamaError(message);
    }
    throw error;
  } finally {
    if (calls) await recordProviderCalls(calls); // fuera de transacción; nunca lanza
  }
}
