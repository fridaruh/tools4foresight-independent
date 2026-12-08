import type { BoardItem } from "@/lib/board-item";
import type { Dispatch, SetStateAction } from "react";
import type { PublishStatus } from "@/lib/publish";

export type EnrichRow = {
  id: string;
  category: string | null;
  categorySource: string;
  pestel: string[];
  tags: string[];
  tldr: string | null;
  whyMatters: string | null;
  impact: string | null;
  publishStatus: PublishStatus;
  /** Quién tomó la última decisión de curaduría: la IA (Jev), una persona, o nadie aún. */
  curationSource: "jev" | "manual" | null;
  /** ISO. Cuándo se descartó (null si no está descartada o es un descarte viejo). */
  discardedAt: string | null;
  /** Confianza del veredicto de Jev (0-1), si la IA la evaluó. */
  curationConfidence: number | null;
  customFields: Record<string, string>;
  /** El item completo, para poder abrir el popup desde esta pantalla. */
  item: BoardItem;
};

export const PUBLISH_LABEL: Record<PublishStatus, string> = {
  pending: "Pendiente",
  published: "Publicada",
};

/**
 * Etiqueta de estado de la fila, con quién decidió. En descartados se lee "Descartada
 * por IA · 62 %" o "Descartada a mano"; en la cola activa, "Publicada por IA" cuando
 * fue Jev quien la publicó.
 */
export function statusLabel(row: EnrichRow, discardedView: boolean): string {
  if (discardedView) {
    if (row.curationSource === "jev") {
      const conf = row.curationConfidence !== null ? ` · ${Math.round(row.curationConfidence * 100)} %` : "";
      return `Descartada por IA${conf}`;
    }
    if (row.curationSource === "manual") return "Descartada a mano";
    return "Descartada";
  }
  if (row.publishStatus === "published" && row.curationSource === "jev") return "Publicada por IA";
  return PUBLISH_LABEL[row.publishStatus];
}

/** Cada cuánto y hasta cuándo se consulta una fila recién agregada mientras la cola la procesa. */
export const POLL_INTERVAL_MS = 5_000;
export const POLL_MAX_MS = 6 * 60_000;

/** Lo que devuelve `GET /api/signals/[id]` (el registro de Prisma serializado). */
export type SignalJson = BoardItem & {
  pestel: string[];
  tags: string[];
  publishStatus: string;
  enrichDiscarded: boolean;
  curationSource: string | null;
  discardedAt: string | null;
  curationDetail: { confidence?: number } | null;
};

export function boardItemFromJson(json: SignalJson): BoardItem {
  return {
    id: json.id,
    source: json.source,
    url: json.url,
    domain: json.domain,
    title: json.title,
    description: json.description,
    imageUrl: json.imageUrl,
    articlePublishedAt: json.articlePublishedAt,
    addedAt: json.addedAt,
    notes: json.notes,
    fetchedAt: json.fetchedAt,
    fetchStatus: json.fetchStatus,
    category: json.category,
    categorySource: json.categorySource,
    categoryReasoning: json.categoryReasoning,
    tldr: json.tldr,
    impact: json.impact,
    whyMatters: json.whyMatters,
  };
}

/** Lo que guarda el boton "Guardar" de la fila. La prosa se guarda por celda. */
export type Draft = {
  category: string;
  pestel: string[];
  tags: string[];
  customFields: Record<string, string>;
};

export function toDraft(row: EnrichRow): Draft {
  return {
    category: row.category ?? "",
    pestel: [...row.pestel],
    tags: [...row.tags],
    customFields: { ...row.customFields },
  };
}

export function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value) => b.includes(value));
}

export function isDirty(row: EnrichRow, draft: Draft): boolean {
  if (draft.category !== (row.category ?? "")) return true;
  if (!sameSet(draft.pestel, row.pestel)) return true;
  if (!sameSet(draft.tags, row.tags)) return true;
  const keys = new Set([...Object.keys(row.customFields), ...Object.keys(draft.customFields)]);
  for (const key of keys) {
    if ((draft.customFields[key] ?? "") !== (row.customFields[key] ?? "")) return true;
  }
  return false;
}

/** Fila recien creada desde el formulario de enlaces, antes de procesarla. */
export function blankRow(item: BoardItem): EnrichRow {
  return {
    id: item.id,
    category: item.category,
    categorySource: item.categorySource,
    pestel: [],
    tags: [],
    tldr: null,
    whyMatters: null,
    impact: null,
    publishStatus: "pending",
    curationSource: null,
    discardedAt: null,
    curationConfidence: null,
    customFields: {},
    item,
  };
}

/** Lo que cambia en una fila cuando el servidor reporta su estado nuevo (polling). */
export type SignalUpdate = {
  item: BoardItem;
  tldr: string | null;
  impact: string | null;
  whyMatters: string | null;
  pestel?: string[];
  publishStatus?: string;
  enrichDiscarded?: boolean;
  curationSource?: string | null;
  curationConfidence?: number | null;
};

/** Fila con lo que dice el servidor de una señal recién agregada que la cola ya procesó. */
export function mergeSignalUpdate(row: EnrichRow, next: SignalUpdate): EnrichRow {
  const source =
    next.curationSource === "jev" || next.curationSource === "manual" ? next.curationSource : null;
  return {
    ...row,
    item: next.item,
    category: next.item.category,
    categorySource: next.item.categorySource,
    tldr: next.tldr,
    impact: next.impact,
    whyMatters: next.whyMatters,
    pestel: next.pestel ?? row.pestel,
    publishStatus: next.publishStatus === "published" ? "published" : "pending",
    curationSource: next.curationSource === undefined ? row.curationSource : source,
    curationConfidence: next.curationConfidence ?? row.curationConfidence,
  };
}

/**
 * Cuándo deja de consultarse una fila recién agregada: ya hubo decisión de
 * curaduría (publicó o descartó la IA, o una persona), la descartaron, o pasaron
 * `POLL_MAX_MS` desde el alta.
 */
export function shouldStopWatching(
  json: { curationSource: string | null; enrichDiscarded: boolean },
  sinceMs: number,
  nowMs: number,
): boolean {
  return json.curationSource !== null || json.enrichDiscarded || nowMs - sinceMs > POLL_MAX_MS;
}

/** Props comunes de la vista móvil (tarjetas) y la de escritorio (tabla): misma lógica, otro acomodo. */
export type EnrichViewProps = {
  order: string[];
  saved: Record<string, EnrichRow>;
  drafts: Record<string, Draft>;
  discardedView: boolean;
  checked: Record<string, boolean>;
  setChecked: Dispatch<SetStateAction<Record<string, boolean>>>;
  setSelectedId: (id: string | null) => void;
  processing: Record<string, boolean>;
  fields: string[];
  options: string[];
  edit: (id: string, patch: Partial<Draft>) => void;
  editCustom: (id: string, fieldKey: string, value: string) => void;
  saveProse: (id: string, field: "tldr" | "impact" | "whyMatters", value: string | null) => Promise<boolean>;
  toggleDiscard: (id: string) => void | Promise<void>;
  setPublishStatus: (id: string, next: PublishStatus) => void | Promise<void>;
  save: (id: string) => void | Promise<void>;
  saving: Record<string, boolean>;
  flash: Record<string, string>;
};
