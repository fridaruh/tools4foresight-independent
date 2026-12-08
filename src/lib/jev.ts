/**
 * Cliente de Jev (TypeSafe AI): el curador automático de señales.
 *
 * Jev no es un modelo de chat: recibe un `state` y preguntas tipadas (choice,
 * score) y devuelve respuestas con probabilidades, sin prosa. El "por qué" de cada
 * decisión son las escalas de la rúbrica, no un texto.
 * API: https://docs.typesafe.ai/api · fetch directo, SIN SDK (decisión previa: el
 * SDK rompió tipos de pregunta entre versiones menores).
 *
 * Portado de x-likes-curator/src/lib/jev.ts con dos cambios de fondo:
 *   1. La rúbrica es UNIVERSAL de foresight (señales de cambio para cualquier
 *      organización), no el criterio de una persona ni de una audiencia fija.
 *   2. El enfoque de la organización (`organizations.focus`, lo escribe la platform
 *      admin) viaja DENTRO del `state`. Sin enfoque, solo rige la rúbrica.
 *
 * Las instrucciones van en inglés (el idioma más fuerte de Jev); el state lleva el
 * texto tal cual, en el idioma en que venga (el análisis está en español).
 *
 * Keys GLOBALES de plataforma (no BYOK): `TYPESAFE_API_KEY`, `TYPESAFE_MODEL`
 * (default jev-1.13.0, fijado para que el criterio no cambie solo) y `TYPESAFE_URL`.
 *
 * Este módulo NO toca la base ni registra telemetría: devuelve cada intento HTTP en
 * `calls` y quien llama (src/lib/curation.ts) los registra fuera de toda
 * transacción (CLAUDE.md #2). `fetch`, `sleep` y el entorno son inyectables para
 * probar sin red (scripts/qa-curation.ts, tests/jev.test.ts).
 */
import { clipText } from "@/lib/signal-text";

const DEFAULT_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_JEV_MODEL = "jev-1.13.0";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
/** Peor caso de una evaluación: 3 timeouts + esperas de 1 s y 2 s. Lo usan los jobs como margen. */
export const JEV_MAX_DURATION_MS = MAX_ATTEMPTS * REQUEST_TIMEOUT_MS + 3_000;

export type JevConfig = { apiKey: string; model: string; url: string };

export function jevConfig(env: Record<string, string | undefined> = process.env): JevConfig | null {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    model: env.TYPESAFE_MODEL?.trim() || DEFAULT_JEV_MODEL,
    url: env.TYPESAFE_URL?.trim() || DEFAULT_URL,
  };
}

// ---------------------------------------------------------------------------
// Rúbrica
// ---------------------------------------------------------------------------

/** Qué es el state y para quién se decide. Común a todas las preguntas. */
const CONTEXT =
  "The state is one candidate signal for an organization's strategic foresight signal bank: a link someone saved " +
  "(source, title, description, an excerpt of the article, an optional note from whoever saved it) plus an analysis " +
  "written in Spanish (category, PESTEL dimensions, TL;DR, impact, why it matters). A signal is a piece of evidence " +
  "that the future may unfold differently from today: an emerging technology, behavior, practice, policy, business " +
  "model, market or capital move, scientific result, or social or environmental shift. The bank's readers use it to " +
  "anticipate change, build scenarios and inform strategy. When the state includes `organizationFocus`, it describes " +
  "the domains and questions this organization cares about most; when it is absent, judge by the general foresight " +
  "criteria alone.";

const SCALE_INSTRUCTIONS = `${CONTEXT} Rate the signal on this dimension.`;

const VERDICT = {
  type: "choice",
  instructions:
    `${CONTEXT} Decide whether this signal belongs in the bank. Weigh, in order of importance: ` +
    "(1, counts double) change potential: does it point to a plausible shift in how things could work in the next 2 to " +
    "15 years, rather than describing the present as usual; (2) novelty: an early or weak signal beats a trend everyone " +
    "already knows; (3) evidence: a primary source (official announcement, research, data, filing, docs) beats " +
    "commentary or a headline with no source; (4) breadth of impact: effects that cross political, economic, social, " +
    "technological, environmental or legal dimensions, including second-order effects; (5) when an organization focus " +
    "is given, plausible bearing on that focus. Foresight values peripheral vision: a strong signal from an adjacent " +
    "field that could reach the focus belongs; an item with no plausible bearing on it does not.",
  criteria: {
    publish:
      "Credible evidence of an emerging change: a new technology, capability, product, practice, behavior, policy, " +
      "regulation, business model, market or capital move, scientific finding, or social, demographic or environmental " +
      "shift that could reshape how organizations, markets or societies work; data or research that reveals a trend, " +
      "a driver or a tension; an early or weak signal with a plausible path to impact.",
    discard:
      "Personal content, jokes, memes, entertainment or celebrity news with no broader implication, event or webinar " +
      "announcements, promotions and sales pitches, routine news that restates the obvious, opinion with no evidence or " +
      "new insight, pages too thin or broken to judge (empty pages, paywalls, error pages), and, when an organization " +
      "focus is given, items with no plausible bearing on it.",
  },
} as const;

const SCALES = {
  change: {
    type: "score",
    instructions: `${SCALE_INSTRUCTIONS} How strongly does it point to a change in how the future could unfold?`,
    criteria: [
      "Describes the present as usual; no change implied",
      "Faint or speculative hint of change",
      "Plausible change in a narrow area",
      "Clear evidence of a change that is gaining traction",
      "Strong evidence of a shift that could reshape a field, market or society",
    ],
  },
  novelty: {
    type: "score",
    instructions: `${SCALE_INSTRUCTIONS} How early is it?`,
    criteria: [
      "Old news or common knowledge",
      "Widely covered already",
      "Recent but known among specialists",
      "Early: few people are discussing it",
      "Weak signal: a new shift that is barely visible yet",
    ],
  },
  evidence: {
    type: "score",
    instructions: `${SCALE_INSTRUCTIONS} How close is it to a primary source, and how credible is it?`,
    criteria: [
      "Rumor, engagement bait or unverifiable claim",
      "Headline or opinion with no source",
      "Secondary reporting",
      "Credible reporting that cites primary sources",
      "Primary source: official announcement, research, data, filing or docs",
    ],
  },
  impact: {
    type: "score",
    instructions:
      `${SCALE_INSTRUCTIONS} How broad are its potential effects across political, economic, social, ` +
      "technological, environmental or legal dimensions, including second-order effects?",
    criteria: [
      "No meaningful effect",
      "Minor, local effect",
      "Moderate effect within one sector",
      "Significant effect across sectors or dimensions",
      "Broad, systemic effect on markets, institutions or society",
    ],
  },
  focusFit: {
    type: "score",
    instructions: `${SCALE_INSTRUCTIONS} How relevant is it to the organization focus given in the state?`,
    criteria: [
      "No plausible bearing on the focus",
      "Distant: would need several unlikely steps to matter",
      "Adjacent field that could plausibly reach the focus",
      "Directly about an area within the focus",
      "Central to the focus: it changes what the organization should anticipate",
    ],
  },
} as const;

export type JevScaleKey = keyof typeof SCALES;
/** Niveles por escala: las respuestas de score van de 0 a LEVELS-1. */
const LEVELS = 5;

/**
 * Las preguntas que van a Jev. `focusFit` solo se pregunta si la organización tiene
 * enfoque: sin enfoque la respuesta sería ruido y movería el puntaje.
 */
export function buildJevQuestions(hasFocus: boolean) {
  const { focusFit, ...general } = SCALES;
  return { verdict: VERDICT, ...general, ...(hasFocus ? { focusFit } : {}) };
}

/** Exportado para el reporte y los tests: el texto completo de la rúbrica. */
export const JEV_RUBRIC = { context: CONTEXT, verdict: VERDICT, scales: SCALES } as const;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Lo que se lee de una señal para armar el state. */
export type JevSignalInput = {
  url: string;
  domain: string;
  title: string | null;
  description: string | null;
  notes: string | null;
  bodyText: string | null;
  category: string | null;
  pestel: string[];
  tldr: string | null;
  impact: string | null;
  whyMatters: string | null;
};

export type JevState = Record<string, string | string[]>;

/** Límites de cada campo del state (caracteres). El cuerpo solo ancla: el análisis ya lo resume. */
export const STATE_LIMITS = {
  focus: 2000,
  title: 300,
  description: 600,
  notes: 600,
  articleExcerpt: 2500,
  analysis: 1500,
} as const;

/**
 * Arma el state de Jev. Los campos vacíos se omiten (Jev no tiene que adivinar qué
 * significa un null). `organizationFocus` va solo si la org lo tiene.
 */
export function buildJevState(signal: JevSignalInput, focus: string | null | undefined): JevState {
  const state: JevState = {};
  const put = (key: string, value: string | null | undefined, max: number) => {
    const clean = value?.trim();
    if (clean) state[key] = clipText(clean, max);
  };

  put("organizationFocus", focus, STATE_LIMITS.focus);
  state.source = signal.domain;
  state.url = signal.url.slice(0, 500);
  put("title", signal.title, STATE_LIMITS.title);
  put("description", signal.description, STATE_LIMITS.description);
  put("noteFromCurator", signal.notes, STATE_LIMITS.notes);
  put("articleExcerpt", signal.bodyText, STATE_LIMITS.articleExcerpt);
  put("category", signal.category, 200);
  if (signal.pestel.length > 0) state.pestel = [...signal.pestel];
  put("tldr", signal.tldr, STATE_LIMITS.analysis);
  put("impact", signal.impact, STATE_LIMITS.analysis);
  put("whyItMatters", signal.whyMatters, STATE_LIMITS.analysis);
  return state;
}

// ---------------------------------------------------------------------------
// Resultado y regla de decisión
// ---------------------------------------------------------------------------

export type JevResult = {
  choice: "publish" | "discard";
  confidence: number;
  /** Escalas preguntadas, cada una de 0 a 4. `focusFit` solo si hubo enfoque. */
  scores: Partial<Record<JevScaleKey, number>>;
  /** Puntaje 0-10 (ver `totalScore`). Diagnóstico: NO decide. */
  score: number;
  model: string;
};

/**
 * Puntaje 0-10: (2×change + novelty + evidence + impact [+ focusFit]) / pesos.
 * Solo es diagnóstico para la UI; la decisión es el veredicto + su confianza.
 */
export function totalScore(scores: Partial<Record<JevScaleKey, number>>): number {
  const weights: Record<JevScaleKey, number> = { change: 2, novelty: 1, evidence: 1, impact: 1, focusFit: 1 };
  let sum = 0;
  let weight = 0;
  for (const [key, w] of Object.entries(weights) as Array<[JevScaleKey, number]>) {
    const value = scores[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    sum += w * value;
    weight += w;
  }
  if (weight === 0) return 0;
  return Math.round((sum / weight) * (10 / (LEVELS - 1)) * 10) / 10;
}

/**
 * Por debajo de esta confianza la señal se DESCARTA (recuperable desde /enrich),
 * sea cual sea el veredicto. Mismo valor que en x-likes-curator, donde ahí la dejaba
 * pendiente; aquí la IA decide siempre.
 */
export const CONFIDENCE_THRESHOLD = 0.7;

/**
 * La regla: se publica solo si Jev dice `publish` con confianza >= umbral. Todo lo
 * demás (discard, o publish con poca confianza) se descarta.
 */
export function decide(result: Pick<JevResult, "choice" | "confidence">, threshold = CONFIDENCE_THRESHOLD): "publish" | "discard" {
  return result.choice === "publish" && result.confidence >= threshold ? "publish" : "discard";
}

// ---------------------------------------------------------------------------
// Llamada HTTP
// ---------------------------------------------------------------------------

/** Un intento HTTP, para telemetría (`recordProviderCalls`). */
export type JevCall = {
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number;
  status: "ok" | "error";
};

export type JevOutcome =
  | { ok: true; result: JevResult; calls: JevCall[] }
  | {
      ok: false;
      /** `permanent`: no tiene caso reintentar (key mala, payload inválido): el job deja de llamar. */
      permanent: boolean;
      error: string;
      calls: JevCall[];
    };

export type JevDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type JevResponseBody = {
  model?: string;
  answers?: Record<string, { choice?: string; confidence?: number; score?: number }>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

/**
 * Una evaluación con la rúbrica completa. Reintenta 429, 5xx y fallas de red (hasta
 * 3 intentos, esperas de 1 s y 2 s). Nunca lanza: los errores vuelven en el outcome,
 * y `calls` trae TODOS los intentos que salieron a la red, también los fallidos.
 */
export async function callJev(
  config: JevConfig,
  state: JevState,
  deps: JevDeps = {},
): Promise<JevOutcome> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? realSleep;
  const questions = buildJevQuestions(typeof state.organizationFocus === "string");
  const calls: JevCall[] = [];
  let lastError = "Jev no respondió";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(1000 * 2 ** (attempt - 2)); // 1 s, 2 s

    const started = Date.now();
    let response: Response;
    try {
      response = await doFetch(config.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: config.model, state, questions }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      calls.push(errorCall(config.model, started));
      lastError = `Jev no respondió: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      calls.push(errorCall(config.model, started));
      lastError = `Jev respondió ${response.status}: ${text.slice(0, 300)}`;
      // 429 (rate limit) y 5xx/529 (saturado) se reintentan; el resto de 4xx fallaría igual.
      if (response.status === 429 || response.status >= 500) continue;
      return { ok: false, permanent: true, error: lastError, calls };
    }

    let body: JevResponseBody;
    try {
      body = (await response.json()) as JevResponseBody;
    } catch {
      calls.push(errorCall(config.model, started));
      lastError = "Jev devolvió un cuerpo que no es JSON";
      continue;
    }

    const model = body.model ?? config.model;
    const verdict = body.answers?.verdict;
    const valid = verdict?.choice === "publish" || verdict?.choice === "discard";
    calls.push({
      model,
      tokensIn: numberOrNull(body.usage?.input_tokens),
      tokensOut: numberOrNull(body.usage?.output_tokens),
      latencyMs: Date.now() - started,
      // La llamada se cobró, pero si el veredicto no sirve cuenta como error.
      status: valid ? "ok" : "error",
    });
    if (!valid) {
      // No se reintenta: la misma pregunta daría la misma respuesta rara. La señal
      // queda pendiente y la próxima corrida lo vuelve a intentar.
      return {
        ok: false,
        permanent: false,
        error: `Jev devolvió un veredicto inesperado: ${JSON.stringify(verdict).slice(0, 200)}`,
        calls,
      };
    }

    const scores: Partial<Record<JevScaleKey, number>> = {};
    for (const key of Object.keys(questions)) {
      if (key === "verdict") continue;
      const value = Number(body.answers?.[key]?.score);
      if (Number.isFinite(value)) scores[key as JevScaleKey] = value;
    }
    return {
      ok: true,
      result: {
        choice: verdict!.choice as "publish" | "discard",
        confidence: typeof verdict!.confidence === "number" ? verdict!.confidence : 0,
        scores,
        score: totalScore(scores),
        model,
      },
      calls,
    };
  }

  return { ok: false, permanent: false, error: lastError, calls };
}

function errorCall(model: string, started: number): JevCall {
  return { model, tokensIn: null, tokensOut: null, latencyMs: Date.now() - started, status: "error" };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Cliente inyectable
// ---------------------------------------------------------------------------

/**
 * Lo que usan curation.ts y los jobs. `config()` null = falta la key: la señal queda
 * pendiente (nunca se descarta por un error de configuración).
 */
export type JevClient = {
  config(): JevConfig | null;
  evaluate(config: JevConfig, state: JevState): Promise<JevOutcome>;
};

export function createJevClient(
  opts: { env?: Record<string, string | undefined>; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): JevClient {
  return {
    config: () => jevConfig(opts.env ?? process.env),
    evaluate: (config, state) => callJev(config, state, { fetch: opts.fetch, sleep: opts.sleep }),
  };
}

export const defaultJevClient: JevClient = createJevClient();
