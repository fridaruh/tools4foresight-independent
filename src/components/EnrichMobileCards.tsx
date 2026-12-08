"use client";

import { PestelSelect } from "@/components/PestelSelect";
import { ProseCell } from "@/components/ProseCell";
import { TagsInput } from "@/components/TagsInput";
import { ItemDate } from "@/components/EnrichItemDate";
import { signalTitle } from "@/lib/board-item";
import { truncate } from "@/lib/format";
import { isPublishable } from "@/lib/publish";
import { isDirty, statusLabel, type EnrichViewProps } from "@/components/enrich-table-types";

/** Móvil (< md): las filas como fichas apiladas. Misma lógica que la tabla de escritorio. */
export function EnrichMobileCards(props: EnrichViewProps) {
  const {
    order, saved, drafts, discardedView, checked, setChecked, setSelectedId,
    processing, fields, options, edit, editCustom, saveProse, toggleDiscard,
    setPublishStatus, save, saving, flash,
  } = props;
  return (
    <>
      <div className={order.length === 0 ? "hidden" : "flex flex-col gap-4 md:hidden"}>
        {order.map((id) => {
          const current = saved[id];
          const draft = drafts[id];
          const dirty = isDirty(current, draft);
          const item = current.item;

          return (
            <article key={id} className="border border-hairline bg-surface-1">
              <div className="flex items-start gap-3 border-b border-hairline px-3 py-2.5">
                {!discardedView && (
                  <input
                    type="checkbox"
                    checked={!!checked[id]}
                    onChange={(event) =>
                      setChecked((prev) => ({ ...prev, [id]: event.target.checked }))
                    }
                    aria-label="Seleccionar fila"
                    className="mt-1"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => setSelectedId(id)}
                    className="text-left text-sm text-ink hover:underline"
                  >
                    {truncate(signalTitle(item), 120)}
                  </button>
                  <p className="mt-0.5 text-xs text-ink-tertiary">
                    {item.domain} · <ItemDate item={item} />
                  </p>
                  {processing[id] && (
                    <p className="mt-1 text-xs text-ink-subtle">
                      Leyendo el enlace, analizando y decidiendo si se publica… (tarda un par de minutos)
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-3 px-3 py-3">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <p className="label-mono mb-1 text-[10px] text-ink-tertiary">Categoría</p>
                    <select
                      value={draft.category}
                      onChange={(event) => edit(id, { category: event.target.value })}
                      className="w-full rounded-md border border-hairline bg-canvas px-2 py-1 text-sm text-ink outline-none focus:border-hairline-strong"
                    >
                      <option value="">Sin categorizar</option>
                      {options.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                    {current.categorySource === "manual" && (
                      <p className="mt-0.5 text-[10px] text-ink-tertiary">editada a mano</p>
                    )}
                  </div>
                  <div>
                    <p className="label-mono mb-1 text-[10px] text-ink-tertiary">PESTEL</p>
                    <PestelSelect
                      selected={draft.pestel}
                      onChange={(pestel) => edit(id, { pestel })}
                    />
                  </div>
                </div>

                <div>
                  <p className="label-mono mb-1 text-[10px] text-ink-tertiary">Etiquetas</p>
                  <TagsInput value={draft.tags} onChange={(tags) => edit(id, { tags })} />
                </div>

                <div>
                  <p className="label-mono mb-1 text-[10px] text-ink-tertiary">TL;DR</p>
                  <ProseCell
                    value={current.tldr}
                    placeholder="Sin generar"
                    onSave={(value) => saveProse(id, "tldr", value)}
                  />
                </div>
                <div>
                  <p className="label-mono mb-1 text-[10px] text-ink-tertiary">¿Por qué importa?</p>
                  <ProseCell
                    value={current.whyMatters}
                    placeholder="Sin generar"
                    onSave={(value) => saveProse(id, "whyMatters", value)}
                  />
                </div>
                <div>
                  <p className="label-mono mb-1 text-[10px] text-ink-tertiary">Impacto</p>
                  <ProseCell
                    value={current.impact}
                    placeholder="Sin generar"
                    onSave={(value) => saveProse(id, "impact", value)}
                  />
                </div>

                {fields.map((field) => (
                  <div key={field}>
                    <p className="label-mono mb-1 text-[10px] text-ink-tertiary">{field}</p>
                    <input
                      value={draft.customFields[field] ?? ""}
                      onChange={(event) => editCustom(id, field, event.target.value)}
                      className="w-full rounded-md border border-hairline bg-canvas px-2 py-1 text-sm text-ink outline-none focus:border-hairline-strong"
                    />
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-3 py-2.5">
                <span className="label-mono text-[10px] text-ink-tertiary">
                  {statusLabel(current, discardedView)}
                </span>
                {flash[id] && <span className="text-[10px] text-ink-tertiary">{flash[id]}</span>}
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => toggleDiscard(id)}
                    disabled={saving[id]}
                    className="rounded-md px-2.5 py-2 text-xs text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
                  >
                    {discardedView ? "Restaurar" : "Descartar"}
                  </button>
                  {current.publishStatus !== "published" && (
                    <button
                      type="button"
                      onClick={() => setPublishStatus(id, "published")}
                      disabled={
                        saving[id] ||
                        !isPublishable({
                          category: current.category,
                          impact: current.impact,
                          whyMatters: current.whyMatters,
                        })
                      }
                      className="rounded-md px-2.5 py-2 text-xs text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
                    >
                      Publicar
                    </button>
                  )}
                  {current.publishStatus !== "pending" && (
                    <button
                      type="button"
                      onClick={() => setPublishStatus(id, "pending")}
                      disabled={saving[id]}
                      className="rounded-md px-2.5 py-2 text-xs text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
                    >
                      Revertir
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => save(id)}
                    disabled={!dirty || saving[id]}
                    className="label-mono border border-hairline bg-surface-1 px-3 py-2 text-ink transition-colors duration-150 hover:border-ink disabled:opacity-40"
                  >
                    {saving[id] ? "Guardando…" : "Guardar"}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
