import { claudeChat, impactProvider } from "@/lib/claude";
import { ollamaChat, withOneRetry } from "@/lib/ollama";
import type { TelemetryBase } from "@/lib/telemetry";
import { TARGET_WORDS } from "@/lib/analysis-prompts";
import { BODY_LIMITS, signalTextLines, type SignalTextInput } from "@/lib/signal-text";

/**
 * Genera prosa, no una etiqueta: son varias llamadas por item (tldr, impacto,
 * "por que importa") en vez de un lote como en categorize.ts. Un lote de 20
 * respuestas de 150 palabras se trunca a media respuesta y se pierde entero; item
 * por item, lo que falla es un item.
 */
export const ANALYSIS_TIMEOUT_MS = 90_000;

export type AnalysisInput = SignalTextInput;

/**
 * El texto que ve el modelo: de dónde viene la señal (dominio, URL), la metadata
 * del artículo, la nota de quien la guardó y un extracto del cuerpo, cuando existen.
 * Límites más holgados que en los lotes de clasificación: aquí se escribe prosa sobre
 * UNA señal. El cuerpo varía por prompt (`BODY_LIMITS`): el TL;DR lo lee entero, el
 * impacto la mitad, y "por qué importa" —que ya recibe el impacto— solo un ancla.
 */
function renderSource(item: AnalysisInput, body: number): string {
  return signalTextLines(item, { title: 300, description: 600, notes: 1500, body }).join("\n");
}

// Los system prompts efectivos (default + override del tenant) los resuelve el
// caller UNA vez por corrida con getAnalysisSystemPrompts(tx, ownerId) — ver
// src/lib/analysis-prompts.ts y src/lib/jobs/analyze.ts (PLAN 3.6) — y los pasa aquí
// por parámetro. Estas funciones no tocan la DB ni saben de tenants: solo hablan con
// Ollama.

/** TL;DR de ~100 palabras sobre lo que trata el material. Primera columna de la tabla. */
export async function generateTldr(
  item: AnalysisInput,
  systemPrompt: string,
  telemetry?: TelemetryBase,
): Promise<string> {
  const content = await withOneRetry(() =>
    ollamaChat({
      system: systemPrompt,
      user: `${renderSource(item, BODY_LIMITS.tldr)}

Escribe el TL;DR de qué trata. Máximo 100 palabras.`,
      temperature: 0.2,
      timeoutMs: ANALYSIS_TIMEOUT_MS,
      telemetry: telemetry && { ...telemetry, operation: "analyze" },
    }),
  );
  return content.trim();
}

/**
 * La pregunta es de Frida, literal: es el criterio con el que quiere leer sus señales, no
 * una parafrasis nuestra. Si se reescribe, cambia el corpus de respuestas ya generadas.
 */
export async function generateImpact(
  item: AnalysisInput,
  systemPrompt: string,
  telemetry?: TelemetryBase,
): Promise<string> {
  const user = `${renderSource(item, BODY_LIMITS.impact)}

¿Esto qué impacto tiene al desarrollo de la Inteligencia Artificial, la manera en la que se mueve la política de los países, el poder geopolítico o la manera en la que interactuamos los seres humanos con otros o nos autopercibimos? Responde en ${TARGET_WORDS} palabras.`;
  const ctx = telemetry && { ...telemetry, operation: "impact" as const };
  // IMPACT_PROVIDER=claude (con ANTHROPIC_API_KEY) usa Claude; si no, Ollama.
  const content = await withOneRetry(() =>
    impactProvider() === "claude"
      ? claudeChat({ system: systemPrompt, user, timeoutMs: ANALYSIS_TIMEOUT_MS, telemetry: ctx })
      : ollamaChat({
          system: systemPrompt,
          user,
          temperature: 0.2,
          timeoutMs: ANALYSIS_TIMEOUT_MS,
          telemetry: ctx,
        }),
  );
  return content.trim();
}

export async function generateWhyMatters(
  item: AnalysisInput,
  impact: string,
  systemPrompt: string,
  telemetry?: TelemetryBase,
): Promise<string> {
  const content = await withOneRetry(() =>
    ollamaChat({
      system: systemPrompt,
      user: `Señal:
${renderSource(item, BODY_LIMITS.whyMatters)}

Análisis de impacto que ya escribiste:
${impact}

¿Por qué importa?`,
      temperature: 0.2,
      timeoutMs: ANALYSIS_TIMEOUT_MS,
      telemetry: telemetry && { ...telemetry, operation: "analyze" },
    }),
  );
  return content.trim();
}
