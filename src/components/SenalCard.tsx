import Link from "next/link";
import { signalTitle, type BoardItem } from "@/lib/board-item";
import { addedAtTooltip, formatDate, truncate } from "@/lib/format";
import { CategoryBadge } from "@/components/CategoryBadge";
import { PreviewThumb } from "@/components/PreviewThumb";

/** Cuánto de la URL se muestra como título mientras el artículo no se ha leído. */
const URL_PREVIEW_CHARS = 100;

/**
 * Tarjeta de una señal publicada en /senales: enlaza al detalle (/senales/[id]).
 * El corazón va como hermano absoluto del enlace (un botón no puede ir dentro de
 * un <a>).
 */
export function SenalCard({ item, favoriteButton }: { item: BoardItem; favoriteButton?: React.ReactNode }) {
  const isUntitled = !item.title?.trim();
  const title = truncate(signalTitle(item), URL_PREVIEW_CHARS);

  return (
    <div className="relative flex">
      {favoriteButton && <div className="absolute right-2 top-2 z-10">{favoriteButton}</div>}
      <Link
        href={`/senales/${item.id}`}
        prefetch={false}
        className="group flex w-full flex-col overflow-hidden border border-hairline bg-surface-1 text-left transition-colors duration-150 hover:border-ink"
      >
        <PreviewThumb src={item.imageUrl} className="h-40 w-full" />

        <div className="flex flex-1 flex-col gap-2 p-4">
          <div className="flex items-center justify-between gap-2">
            <CategoryBadge category={item.category} />
            <span className="shrink-0 text-xs text-ink-tertiary" title={addedAtTooltip(item.addedAt, item.source)}>
              {formatDate(item.addedAt)}
            </span>
          </div>

          <h3
            className={`leading-snug text-ink ${
              isUntitled ? "line-clamp-3 break-all text-sm font-normal" : "line-clamp-2 text-[15px] font-medium"
            }`}
          >
            {title}
          </h3>

          {(item.tldr || item.description) && (
            <p className="line-clamp-3 text-sm leading-relaxed text-ink-subtle">
              {truncate((item.tldr || item.description) ?? "", 200)}
            </p>
          )}

          <div className="mt-auto flex items-center gap-1.5 pt-2 text-xs text-ink-tertiary">
            <span>{item.domain}</span>
            {item.notes && <span className="text-ink-subtle">· con nota</span>}
          </div>
        </div>
      </Link>
    </div>
  );
}
