import { signalTitle, type BoardItem } from "@/lib/board-item";
import { addedAtTooltip, formatDate, truncate } from "@/lib/format";
import { CategoryBadge } from "@/components/CategoryBadge";

/** Cuánto de la URL se muestra como título mientras el artículo no se ha leído. */
const URL_PREVIEW_CHARS = 100;

export function SignalCard({
  item,
  onOpen,
  favoriteButton,
}: {
  item: BoardItem;
  onOpen: () => void;
  /** Corazón de favoritos, esquina superior derecha. Nadie lo pasa hoy — punto
      de extensión sin caller activo. Va como hermano absoluto del boton de la
      tarjeta (un boton no puede anidar otro boton). */
  favoriteButton?: React.ReactNode;
}) {
  const image = item.imageUrl;
  // Sin título todavía (el fetch no ha corrido o falló): la tarjeta muestra la
  // URL, en tipografía de cuerpo para que no se lea como un titular.
  const isUntitled = !item.title?.trim();
  const title = truncate(signalTitle(item), URL_PREVIEW_CHARS);

  return (
    <div className="relative flex">
      {favoriteButton && <div className="absolute right-2 top-2 z-10">{favoriteButton}</div>}
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full flex-col overflow-hidden border border-hairline bg-surface-1 text-left transition-colors duration-150 hover:border-ink"
    >
      {image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={image}
          alt=""
          className="h-40 w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          loading="lazy"
        />
      ) : (
        <div className="flex h-40 w-full items-center justify-center bg-surface-2 text-ink-tertiary">
          <span className="label-mono">sin imagen</span>
        </div>
      )}

      <div className="flex flex-1 flex-col gap-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <CategoryBadge category={item.category} />
          <span
            className="shrink-0 text-xs text-ink-tertiary"
            title={addedAtTooltip(item.addedAt, item.source)}
          >
            {formatDate(item.addedAt)}
          </span>
        </div>

        <h3
          className={`leading-snug text-ink line-clamp-3 ${
            isUntitled ? "break-all text-sm font-normal" : "text-[15px] font-medium line-clamp-2"
          }`}
        >
          {title}
        </h3>

        {item.description && (
          <p className="text-sm leading-relaxed text-ink-subtle line-clamp-2">
            {truncate(item.description, 160)}
          </p>
        )}

        <div className="mt-auto flex items-center gap-1.5 pt-2 text-xs text-ink-tertiary">
          <span>{item.domain}</span>
          {item.notes && <span className="text-ink-subtle">· con nota</span>}
          {item.fetchStatus === "failed" && (
            <span className="text-danger" title="No se pudo extraer el contenido de este link">
              · fetch fallido
            </span>
          )}
        </div>
      </div>
    </button>
    </div>
  );
}
