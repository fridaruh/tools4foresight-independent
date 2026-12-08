export type Via = "direct" | "wayback" | "jina";

export type AttemptStatus =
  | "ok"
  | "blocked"
  | "paywall"
  | "insufficient"
  | "not_found"
  | "timeout"
  | "error"
  | "no_snapshot"
  | "skipped";

export type Attempt = {
  via: Via;
  status: AttemptStatus;
  httpStatus?: number;
  /** Caracteres de texto limpio extraídos (antes de recortar). */
  chars?: number;
  latencyMs: number;
  detail?: string;
  /** Tokens que Jina reportó haber cobrado (solo via "jina"). */
  tokens?: number;
};

export type ContentResult =
  | {
      ok: true;
      via: Via;
      finalUrl: string;
      title: string | null;
      description: string | null;
      imageUrl: string | null;
      articlePublishedAt: Date | null;
      /** Limpio, recortado a ~8000 caracteres en límite de párrafo. */
      bodyText: string;
      contentType: "html" | "pdf";
      attempts: Attempt[];
    }
  | { ok: false; reason: string; attempts: Attempt[] };

export type RetrieveOptions = { signal?: AbortSignal; budgetMs?: number };

/** Umbral de texto limpio por debajo del cual la página "no sirve". */
export const MIN_CHARS = 800;
/** Máximo de texto que se devuelve. */
export const MAX_BODY_CHARS = 8000;
