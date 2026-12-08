import type { Signal } from "@/generated/prisma/client";

/**
 * Forma de una señal tal como la consumen los componentes de cliente.
 *
 * No se pasa el registro de Prisma tal cual: `categoryConfidence` es un `Decimal`
 * (una clase, no un objeto plano) y React no lo puede serializar de un Server
 * Component a un Client Component. Ademas las señales que llegan por `fetch` traen
 * las fechas como string ISO, asi que aqui se usa ese mismo formato en las dos
 * rutas y los componentes no tienen que adivinar cual les toco.
 *
 * `bodyText` no viaja: es el texto entero del artículo y ningún componente lo pinta.
 */
export type BoardItem = {
  id: string;
  /** 'single' | 'list' | 'csv' — ver el comentario de `source` en schema.prisma. */
  source: string;
  url: string;
  domain: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  /** Fecha del artículo (metadata). No es la de publicación en el banco. */
  articlePublishedAt: string | null;
  /** Cuándo entró al banco. Exacta. */
  addedAt: string;
  notes: string | null;
  fetchedAt: string | null;
  fetchStatus: string;
  category: string | null;
  categorySource: string;
  categoryReasoning: string | null;
  // Textos de analisis, para el preview del catalogo. El popup los muestra; las
  // tarjetas y filas no, asi que la lista no se encarece visualmente.
  tldr: string | null;
  impact: string | null;
  whyMatters: string | null;
};

/** Título para mostrar: el del artículo o, si todavía no se leyó, la URL. */
export function signalTitle(item: Pick<BoardItem, "title" | "url">): string {
  return item.title?.trim() || item.url;
}

export function toBoardItem(item: Signal): BoardItem {
  return {
    id: item.id,
    source: item.source,
    url: item.url,
    domain: item.domain,
    title: item.title,
    description: item.description,
    imageUrl: item.imageUrl,
    articlePublishedAt: item.articlePublishedAt?.toISOString() ?? null,
    addedAt: item.addedAt.toISOString(),
    notes: item.notes,
    fetchedAt: item.fetchedAt?.toISOString() ?? null,
    fetchStatus: item.fetchStatus,
    category: item.category,
    categorySource: item.categorySource,
    categoryReasoning: item.categoryReasoning,
    tldr: item.tldr,
    impact: item.impact,
    whyMatters: item.whyMatters,
  };
}
