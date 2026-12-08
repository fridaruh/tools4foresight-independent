"use client";

import { useState } from "react";

/**
 * Celda de texto generado por el modelo (Impacto y "¿Por qué importa?").
 *
 * Se lee como texto y entra en edicion con doble click (o con el botón «Editar» en móvil), no con un click: un click
 * suelto sobre la fila abre el popup de la señal, y en una tabla de 50 filas es facil
 * rozar una celda sin querer.
 */
export function ProseCell({
  value,
  placeholder,
  onSave,
}: {
  value: string | null;
  placeholder: string;
  onSave: (next: string | null) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  function startEditing() {
    setDraft(value ?? "");
    setError(false);
    setEditing(true);
  }

  async function save() {
    setSaving(true);
    setError(false);
    const ok = await onSave(draft.trim() || null);
    setSaving(false);
    if (ok) setEditing(false);
    else setError(true);
  }

  if (!editing) {
    return (
      <div className="flex items-start gap-1">
        <div
          onDoubleClick={startEditing}
          title="Doble click para editar"
          className="max-h-32 min-w-0 flex-1 cursor-text overflow-y-auto rounded-md px-1 py-0.5 text-sm leading-relaxed text-ink hover:bg-surface-1"
        >
          {value ? (
            <p className="whitespace-pre-wrap">{value}</p>
          ) : (
            <span className="text-ink-tertiary">{placeholder}</span>
          )}
        </div>
        {/* En pantalla táctil no hay doble click fiable: un botón explícito. En
            escritorio se oculta (ahí sigue siendo doble click, sin ruido en la tabla). */}
        <button
          type="button"
          onClick={startEditing}
          aria-label="Editar"
          className="label-mono shrink-0 border border-hairline px-2 py-1 text-[10px] text-ink-subtle hover:border-ink hover:text-ink md:hidden"
        >
          Editar
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-1.5">
      <textarea
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setEditing(false);
        }}
        rows={6}
        className="flex-1 resize-y rounded-md border border-hairline bg-canvas px-2 py-1 text-sm leading-relaxed text-ink outline-none focus:border-hairline-strong"
      />
      {/* Los dos botoncitos a la derecha mientras se edita: guardar y cancelar. */}
      <div className="flex shrink-0 flex-col gap-1">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          aria-label="Guardar"
          title="Guardar"
          className="rounded-md border border-hairline bg-surface-1 p-1.5 text-ink transition-colors duration-150 hover:bg-surface-2 disabled:opacity-40"
        >
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.8}>
            <path d="m3 8.5 3.5 3.5L13 5" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          disabled={saving}
          aria-label="Cancelar"
          title="Cancelar"
          className="rounded-md border border-hairline bg-surface-1 p-1.5 text-ink-subtle transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
        >
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.8}>
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
        {error && <span className="text-[10px] text-danger">No se guardó</span>}
      </div>
    </div>
  );
}
