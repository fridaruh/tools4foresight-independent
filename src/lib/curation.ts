/**
 * Curaduría: quién decide si una señal se publica o se descarta.
 *
 * Decisión de producto: LA IA DECIDE SIEMPRE. No hay curaduría humana obligatoria:
 * al terminar el análisis de una señal (categoría + impacto + "por qué importa"),
 * Jev (src/lib/jev.ts) la evalúa con la rúbrica universal de foresight + el enfoque
 * de la organización, y:
 *
 *   - `publish` con confianza >= CONFIDENCE_THRESHOLD  -> se PUBLICA;
 *   - cualquier otra cosa (discard, o publish con poca confianza) -> se DESCARTA
 *     (`enrichDiscarded = true`, `discardedAt = now`). Descartada NO es borrada: el
 *     org_admin la ve en /enrich?descartados=1 y la puede publicar a mano.
 *
 * Reglas duras:
 *   - Lo manual gana: con `curationSource = 'manual'` Jev nunca vuelve a mirar la
 *     señal. Una señal ya curada por Jev tampoco se reevalúa (`curationSource` no
 *     nulo = decidida).
 *   - Sin TYPESAFE_API_KEY la señal queda PENDIENTE (ni se publica ni se descarta) y
 *     se loguea: nunca se descarta por un error de configuración. Lo mismo si Jev
 *     falla (red, 5xx, respuesta rara): queda pendiente y la próxima corrida reintenta.
 *   - La llamada a Jev corre FUERA de toda transacción (CLAUDE.md #2); la lectura y
 *     la escritura abren cada una su `withOwner` corto. La escritura es condicional
 *     (`curationSource IS NULL AND publishStatus = 'pending' AND NOT enrichDiscarded`):
 *     si un org_admin decidió a mano mientras Jev pensaba, gana el humano.
 *   - Telemetría: un `usage_events` por intento HTTP (reintentos incluidos), con
 *     signal_id y job_run_id, registrado fuera de la transacción.
 *   - Publicar marca `user_quotas.graph_dirty_at` (igual que el PATCH manual).
 */
import { prisma } from "@/lib/prisma";
import { withOwner } from "@/lib/tenant-db";
import { recordProviderCalls } from "@/lib/telemetry";
import { isPublishable } from "@/lib/publish";
import {
  buildJevState,
  CONFIDENCE_THRESHOLD,
  decide,
  defaultJevClient,
  type JevClient,
  type JevConfig,
  type JevResult,
  type JevSignalInput,
} from "@/lib/jev";

export type CurationSource = "jev" | "manual";

/** Columnas que necesita la curaduría (state de Jev + estado editorial). */
export const CURATION_SELECT = {
  id: true,
  url: true,
  domain: true,
  title: true,
  description: true,
  notes: true,
  bodyText: true,
  category: true,
  pestel: true,
  tldr: true,
  impact: true,
  whyMatters: true,
  publishStatus: true,
  enrichDiscarded: true,
  curationSource: true,
} as const;

export type CurationItem = JevSignalInput & {
  id: string;
  publishStatus: string;
  enrichDiscarded: boolean;
  curationSource: string | null;
};

/**
 * `where` de las señales que esperan decisión: pendientes, no descartadas, nadie
 * decidió todavía, y con el análisis mínimo para publicarse (isPublishable).
 */
export function curationCandidateWhere(ownerId: string) {
  return {
    ownerId,
    publishStatus: "pending",
    enrichDiscarded: false,
    curationSource: null,
    category: { not: null },
    impact: { not: null },
    whyMatters: { not: null },
  };
}

export function isCurationCandidate(item: Pick<CurationItem, "publishStatus" | "enrichDiscarded" | "curationSource" | "category" | "impact" | "whyMatters">): boolean {
  return (
    item.publishStatus === "pending" &&
    !item.enrichDiscarded &&
    item.curationSource === null &&
    isPublishable(item)
  );
}

/**
 * El enfoque de la organización. `organizations` no tiene RLS (ver organizations.ts):
 * prisma global con el id de la org en el where.
 */
export async function getOrgFocus(orgId: string): Promise<string | null> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { focus: true } });
  return org?.focus?.trim() || null;
}

export type CurationOutcome =
  | { status: "published" | "discarded"; result: JevResult }
  | {
      status: "skipped";
      reason: "missing_key" | "not_found" | "not_candidate" | "decided_meanwhile";
    }
  | { status: "error"; error: string; permanent: boolean };

export type CurationDeps = {
  jev?: JevClient;
  /** Para no releer el enfoque en cada señal del job. `undefined` = leerlo. */
  focus?: string | null;
  jobRunId?: string | null;
  threshold?: number;
};

/** Cura UNA señal por id: la lee, y si espera decisión, le pregunta a Jev. */
export async function curateSignal(ownerId: string, signalId: string, deps: CurationDeps = {}): Promise<CurationOutcome> {
  const item = await withOwner(ownerId, (tx) =>
    tx.signal.findFirst({ where: { id: signalId, ownerId }, select: CURATION_SELECT }),
  );
  if (!item) return { status: "skipped", reason: "not_found" };
  if (!isCurationCandidate(item)) return { status: "skipped", reason: "not_candidate" };

  const client = deps.jev ?? defaultJevClient;
  const config = client.config();
  if (!config) {
    logMissingKey(ownerId, signalId);
    return { status: "skipped", reason: "missing_key" };
  }
  const focus = deps.focus !== undefined ? deps.focus : await getOrgFocus(ownerId);
  return curateLoaded(ownerId, item, { client, config, focus, jobRunId: deps.jobRunId, threshold: deps.threshold });
}

/** El aviso de "falta la key": una línea por señal, en el log de la función. */
export function logMissingKey(ownerId: string, signalId?: string) {
  console.warn(
    `[curation] sin TYPESAFE_API_KEY: ${signalId ? `la señal ${signalId}` : "las señales"} de ${ownerId} quedan pendientes (no se publican ni se descartan)`,
  );
}

/**
 * Cura una señal ya leída (el job lee el lote de una vez). Supone que es candidata;
 * la escritura condicional vuelve a comprobarlo contra la base.
 */
export async function curateLoaded(
  ownerId: string,
  item: CurationItem,
  opts: { client: JevClient; config: JevConfig; focus: string | null; jobRunId?: string | null; threshold?: number },
): Promise<CurationOutcome> {
  const state = buildJevState(item, opts.focus);
  // Fuera de toda transacción: hasta ~48 s con reintentos.
  const outcome = await opts.client.evaluate(opts.config, state);

  await recordProviderCalls(
    outcome.calls.map((call) => ({
      ownerId,
      provider: "typesafe" as const,
      model: call.model,
      operation: "jev" as const,
      signalId: item.id,
      jobRunId: opts.jobRunId ?? null,
      tokensIn: call.tokensIn,
      tokensOut: call.tokensOut,
      latencyMs: call.latencyMs,
      status: call.status,
    })),
  );

  if (!outcome.ok) {
    console.error(`[curation] Jev falló para ${item.id} (${ownerId}); queda pendiente: ${outcome.error}`);
    return { status: "error", error: outcome.error, permanent: outcome.permanent };
  }

  const threshold = opts.threshold ?? CONFIDENCE_THRESHOLD;
  const action = decide(outcome.result, threshold);
  const now = new Date();
  const detail = {
    choice: outcome.result.choice,
    confidence: outcome.result.confidence,
    score: outcome.result.score,
    scores: outcome.result.scores,
    model: outcome.result.model,
    threshold,
    focused: opts.focus !== null,
  };

  const written = await withOwner(ownerId, async (tx) => {
    const res = await tx.signal.updateMany({
      where: { id: item.id, ...curationCandidateWhere(ownerId) },
      data:
        action === "publish"
          ? {
              publishStatus: "published",
              publishedAt: now,
              curationSource: "jev",
              curatedAt: now,
              curationDetail: detail,
            }
          : {
              enrichDiscarded: true,
              discardedAt: now,
              curationSource: "jev",
              curatedAt: now,
              curationDetail: detail,
            },
    });
    // Publicar cambia el grafo: solo se ensucia la marca (PLAN §3.10), lo recalcula el cron.
    if (res.count > 0 && action === "publish") {
      await tx.userQuota.updateMany({ where: { ownerId }, data: { graphDirtyAt: now } });
    }
    return res.count;
  });

  if (written === 0) return { status: "skipped", reason: "decided_meanwhile" };
  return { status: action === "publish" ? "published" : "discarded", result: outcome.result };
}

// ---------------------------------------------------------------------------
// Decisiones manuales (PATCH /api/signals/[id])
// ---------------------------------------------------------------------------

export type ManualCurationInput = {
  publishStatus?: "pending" | "published";
  enrichDiscarded?: boolean;
};

export type ManualCurationPatch =
  | { ok: true; data: Record<string, unknown>; graphDirty: boolean; touched: boolean }
  | { ok: false; error: string };

/**
 * Lo que escribe una decisión del org_admin. Toda decisión a mano marca
 * `curationSource = 'manual'` (Jev no vuelve a tocar la señal):
 *
 *   publicar            -> published, sale de descartados (enrichDiscarded=false, discardedAt=null)
 *   revertir (pending)  -> pendiente, sigue donde estaba
 *   descartar           -> enrichDiscarded=true, discardedAt=now y, si estaba publicada,
 *                          se DESPUBLICA (descartada = no publicada, igual que con Jev)
 *   restaurar           -> sale de descartados y queda pendiente (no se publica sola)
 *
 * Publicar y descartar en la misma llamada es contradictorio: error.
 */
export function manualCurationPatch(
  input: ManualCurationInput,
  current: { publishStatus: string },
  now = new Date(),
): ManualCurationPatch {
  const publishes = input.publishStatus === "published";
  const discards = input.enrichDiscarded === true;
  if (publishes && discards) {
    return { ok: false, error: "No se puede publicar y descartar a la vez." };
  }
  const touched = input.publishStatus !== undefined || input.enrichDiscarded !== undefined;
  if (!touched) return { ok: true, data: {}, graphDirty: false, touched: false };

  const data: Record<string, unknown> = { curationSource: "manual", curatedAt: now };
  let graphDirty = false;

  if (input.publishStatus !== undefined) {
    data.publishStatus = input.publishStatus;
    data.publishedAt = publishes ? now : null;
    graphDirty = true;
  }
  if (publishes) {
    data.enrichDiscarded = false;
    data.discardedAt = null;
  }
  if (discards) {
    data.enrichDiscarded = true;
    data.discardedAt = now;
    if (current.publishStatus === "published") {
      data.publishStatus = "pending";
      data.publishedAt = null;
      graphDirty = true;
    }
  }
  if (input.enrichDiscarded === false) {
    data.enrichDiscarded = false;
    data.discardedAt = null;
  }
  return { ok: true, data, graphDirty, touched: true };
}

/** `curation_detail` -> lo que muestra la UI. Tolerante a JSON viejo o raro. */
export function curationSummary(detail: unknown): { confidence: number | null; score: number | null; choice: string | null } {
  if (!detail || typeof detail !== "object") return { confidence: null, score: null, choice: null };
  const d = detail as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    confidence: num(d.confidence),
    score: num(d.score),
    choice: typeof d.choice === "string" ? d.choice : null,
  };
}
