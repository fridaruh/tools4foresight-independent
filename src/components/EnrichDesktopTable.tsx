"use client";

import { PestelSelect } from "@/components/PestelSelect";
import { ProseCell } from "@/components/ProseCell";
import { TagsInput } from "@/components/TagsInput";
import { ItemDate } from "@/components/EnrichItemDate";
import { signalTitle } from "@/lib/board-item";
import { truncate } from "@/lib/format";
import { isPublishable } from "@/lib/publish";
import { isDirty, statusLabel, type EnrichViewProps } from "@/components/enrich-table-types";

/** Escritorio (>= md): la tabla editable tipo hoja de cálculo. */
export function EnrichDesktopTable(props: EnrichViewProps) {
  const {
    order, saved, drafts, discardedView, checked, setChecked, setSelectedId,
    processing, fields, options, edit, editCustom, saveProse, toggleDiscard,
    setPublishStatus, save, saving, flash,
  } = props;
  return (
      <div
        hidden={order.length === 0}
        className="overflow-x-auto rounded-xl border border-hairline max-md:hidden"
      >
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="label-mono border-b border-ink bg-surface-1 text-left text-ink-subtle">
              {!discardedView && (
                <th className="w-8 px-3 py-2 font-medium">
                  <input
                    type="checkbox"
                    checked={order.length > 0 && order.every((id) => checked[id])}
                    onChange={(event) => {
                      const value = event.target.checked;
                      setChecked(Object.fromEntries(order.map((id) => [id, value])));
                    }}
                    aria-label="Seleccionar todos"
                  />
                </th>
              )}
              <th className="min-w-64 px-3 py-2 font-medium">TL;DR</th>
              <th className="min-w-36 px-3 py-2 font-medium">Item</th>
              <th className="w-44 px-3 py-2 font-medium">Categoría</th>
              <th className="w-40 px-3 py-2 font-medium">PESTEL</th>
              <th className="w-48 px-3 py-2 font-medium">Etiquetas</th>
              <th className="min-w-64 px-3 py-2 font-medium">¿Por qué importa?</th>
              <th className="min-w-64 px-3 py-2 font-medium">Impacto</th>
              {fields.map((field) => (
                <th key={field} className="min-w-40 px-3 py-2 font-medium">
                  {field}
                </th>
              ))}
              <th className="w-40 px-3 py-2 font-medium">&nbsp;</th>
            </tr>
          </thead>
          <tbody>
            {order.map((id) => {
              const current = saved[id];
              const draft = drafts[id];
              const dirty = isDirty(current, draft);
              const item = current.item;

              return (
                <tr key={id} className="border-b border-hairline align-top last:border-b-0">
                  {!discardedView && (
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={!!checked[id]}
                        onChange={(event) =>
                          setChecked((prev) => ({ ...prev, [id]: event.target.checked }))
                        }
                        aria-label="Seleccionar fila"
                      />
                    </td>
                  )}
                  <td className="px-3 py-2">
                    <ProseCell
                      value={current.tldr}
                      placeholder="Sin generar"
                      onSave={(value) => saveProse(id, "tldr", value)}
                    />
                  </td>

                  <td className="px-3 py-2">
                    {/* Click en el item abre el popup, para recordar que decia sin
                        salir de la tabla ni perder lo que se este editando. */}
                    <button
                      type="button"
                      onClick={() => setSelectedId(id)}
                      className="text-left text-ink hover:underline"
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
                  </td>

                  <td className="px-3 py-2">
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
                  </td>

                  <td className="px-3 py-2">
                    <PestelSelect
                      selected={draft.pestel}
                      onChange={(pestel) => edit(id, { pestel })}
                    />
                  </td>

                  <td className="px-3 py-2">
                    <TagsInput value={draft.tags} onChange={(tags) => edit(id, { tags })} />
                  </td>

                  <td className="px-3 py-2">
                    <ProseCell
                      value={current.whyMatters}
                      placeholder="Sin generar"
                      onSave={(value) => saveProse(id, "whyMatters", value)}
                    />
                  </td>

                  <td className="px-3 py-2">
                    <ProseCell
                      value={current.impact}
                      placeholder="Sin generar"
                      onSave={(value) => saveProse(id, "impact", value)}
                    />
                  </td>

                  {fields.map((field) => (
                    <td key={field} className="px-3 py-2">
                      <input
                        value={draft.customFields[field] ?? ""}
                        onChange={(event) => editCustom(id, field, event.target.value)}
                        className="w-full rounded-md border border-hairline bg-canvas px-2 py-1 text-sm text-ink outline-none focus:border-hairline-strong"
                      />
                    </td>
                  ))}

                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => save(id)}
                      disabled={!dirty || saving[id]}
                      className="label-mono w-full border border-hairline bg-surface-1 px-2 py-1.5 text-ink transition-colors duration-150 hover:border-ink disabled:opacity-40"
                    >
                      {saving[id] ? "Guardando…" : "Guardar"}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleDiscard(id)}
                      disabled={saving[id]}
                      title={
                        discardedView
                          ? "Devolver este item a la tabla de enriquecimiento"
                          : "Descartarla: deja de estar publicada y pasa a «Ver descartados», de donde se puede volver a publicar."
                      }
                      className="mt-1 w-full rounded-md px-2 py-1 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-1 hover:text-ink disabled:opacity-40"
                    >
                      {discardedView ? "Restaurar" : "Descartar"}
                    </button>

                    <p className="label-mono mt-2 text-center text-[10px] text-ink-tertiary">
                      {statusLabel(current, discardedView)}
                    </p>
                    <div className="mt-1 flex gap-1">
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
                          title="Publicar para los miembros"
                          className="flex-1 rounded-md px-2 py-1 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-1 hover:text-ink disabled:opacity-40"
                        >
                          Publicar
                        </button>
                      )}
                      {current.publishStatus !== "pending" && (
                        <button
                          type="button"
                          onClick={() => setPublishStatus(id, "pending")}
                          disabled={saving[id]}
                          title="Volver a pendiente de revisión"
                          className="flex-1 rounded-md px-2 py-1 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-1 hover:text-ink disabled:opacity-40"
                        >
                          Revertir
                        </button>
                      )}
                    </div>

                    {flash[id] && (
                      <p className="mt-1 text-center text-[10px] text-ink-tertiary">{flash[id]}</p>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
  );
}
