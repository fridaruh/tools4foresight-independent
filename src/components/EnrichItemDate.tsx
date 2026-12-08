import type { BoardItem } from "@/lib/board-item";
import { addedAtTooltip, formatDate, formatLongDate } from "@/lib/format";

/**
 * Fecha que se muestra en la fila: la de publicación del artículo
 * (`articlePublishedAt`, extraída de la página) cuando se pudo recuperar, y solo
 * si no, la de cuándo entró al banco — que es una fecha del catálogo, no del
 * contenido, y el tooltip lo aclara.
 */
export function ItemDate({ item }: { item: BoardItem }) {
  if (item.articlePublishedAt) {
    return (
      <span title={`Fecha de publicación del artículo: ${formatLongDate(item.articlePublishedAt)}.`}>
        {formatDate(item.articlePublishedAt)}
      </span>
    );
  }
  return (
    <span
      title={`${addedAtTooltip(item.addedAt, item.source)} No se pudo recuperar la fecha de publicación del artículo; esta es la fecha en que entró al banco.`}
    >
      + {formatDate(item.addedAt)}
    </span>
  );
}
