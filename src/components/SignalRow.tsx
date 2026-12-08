import { signalTitle, type BoardItem } from "@/lib/board-item";
import { addedAtTooltip, formatDate, truncate } from "@/lib/format";
import { CategoryBadge } from "@/components/CategoryBadge";

export function SignalRow({ item, onOpen }: { item: BoardItem; onOpen: () => void }) {
  const title = truncate(signalTitle(item), 160);
  const thumb = item.imageUrl;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full items-center gap-4 rounded-lg border border-transparent px-3 py-3 text-left transition-colors duration-150 hover:border-hairline hover:bg-surface-1"
    >
      {thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumb} alt="" className="h-12 w-12 shrink-0 rounded-md object-cover" loading="lazy" />
      ) : (
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-surface-2 text-ink-tertiary">
          <span className="label-mono text-[9px]">s/i</span>
        </div>
      )}

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-ink">{title}</p>
        <p className="truncate text-xs text-ink-subtle">{item.domain}</p>
      </div>

      <CategoryBadge category={item.category} />
      {/* En movil la fecha aplasta el titulo; el dato completo sigue en el popup. */}
      <span
        className="hidden w-28 shrink-0 text-right text-xs text-ink-tertiary sm:block"
        title={addedAtTooltip(item.addedAt, item.source)}
      >
        {formatDate(item.addedAt)}
      </span>
    </button>
  );
}
