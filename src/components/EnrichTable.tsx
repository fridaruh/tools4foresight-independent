"use client";

import { useEffect, useRef, useState } from "react";
import { CATEGORY_NAMES } from "@/config/categories";
import type { BoardItem } from "@/lib/board-item";
import { AddLinksPanel } from "@/components/AddLinksPanel";
import { SignalModal } from "@/components/SignalModal";
import { EnrichMobileCards } from "@/components/EnrichMobileCards";
import { EnrichDesktopTable } from "@/components/EnrichDesktopTable";
import {
  POLL_INTERVAL_MS,
  blankRow,
  boardItemFromJson,
  mergeSignalUpdate,
  shouldStopWatching,
  toDraft,
  type Draft,
  type EnrichRow,
  type SignalJson,
  type SignalUpdate,
} from "@/components/enrich-table-types";
import type { PublishStatus } from "@/lib/publish";

export type { EnrichRow } from "@/components/enrich-table-types";

export function EnrichTable({
  rows,
  columns,
  categories,
  discardedView = false,
  initialPublishFilter = "pending",
}: {
  rows: EnrichRow[];
  columns: string[];
  categories: string[];
  /** La pantalla esta mostrando los descartados: el boton devuelve en vez de sacar. */
  discardedView?: boolean;
  /** Estado editorial que esta filtrando la vista actual (ver estadoHref en la pagina). */
  initialPublishFilter?: PublishStatus;
}) {
  // El orden se lleva aparte de `saved` porque la tabla ya no es solo lo que vino del
  // servidor: un enlace agregado a mano entra hasta arriba y un descarte saca la fila
  // sin recargar la pagina.
  const [order, setOrder] = useState<string[]>(rows.map((r) => r.id));
  const [saved, setSaved] = useState<Record<string, EnrichRow>>(
    Object.fromEntries(rows.map((r) => [r.id, r])),
  );
  const [drafts, setDrafts] = useState<Record<string, Draft>>(
    Object.fromEntries(rows.map((r) => [r.id, toDraft(r)])),
  );
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [flash, setFlash] = useState<Record<string, string>>({});
  const [processing, setProcessing] = useState<Record<string, boolean>>({});
  const fields = columns;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [bulkPublishing, setBulkPublishing] = useState(false);

  // Guardado explicito por fila (decision de Frida, PLAN seccion 6): editar no
  // persiste nada hasta que se presiona Guardar. Impacto y "por que importa" son la
  // excepcion: se guardan por celda, con sus propios botones.
  function edit(id: string, patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }

  function editCustom(id: string, fieldKey: string, value: string) {
    setDrafts((prev) => ({
      ...prev,
      [id]: { ...prev[id], customFields: { ...prev[id].customFields, [fieldKey]: value } },
    }));
  }

  async function patchRow(id: string, body: Record<string, unknown>): Promise<boolean> {
    const res = await fetch(`/api/signals/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  }

  async function save(id: string) {
    const draft = drafts[id];
    setSaving((prev) => ({ ...prev, [id]: true }));
    try {
      const ok = await patchRow(id, {
        category: draft.category || null,
        pestel: draft.pestel,
        tags: draft.tags,
        customFields: draft.customFields,
      });
      if (!ok) throw new Error("save failed");

      setSaved((prev) => ({
        ...prev,
        [id]: {
          ...prev[id],
          category: draft.category || null,
          categorySource: "manual",
          pestel: [...draft.pestel],
          tags: [...draft.tags],
          customFields: { ...draft.customFields },
        },
      }));
      setFlash((prev) => ({ ...prev, [id]: "Guardado" }));
    } catch {
      setFlash((prev) => ({ ...prev, [id]: "No se pudo guardar" }));
    } finally {
      setSaving((prev) => ({ ...prev, [id]: false }));
      setTimeout(() => setFlash((prev) => ({ ...prev, [id]: "" })), 2500);
    }
  }

  /** Guarda una sola celda de prosa y refleja el valor nuevo sin recargar la tabla. */
  async function saveProse(
    id: string,
    field: "tldr" | "impact" | "whyMatters",
    value: string | null,
  ): Promise<boolean> {
    const ok = await patchRow(id, { [field]: value });
    if (ok) setSaved((prev) => ({ ...prev, [id]: { ...prev[id], [field]: value } }));
    return ok;
  }

  /**
   * Saca la fila de esta tabla (o la devuelve, en la vista de descartados). El item no
   * se borra: sigue en el catalogo con todo lo que ya tenia. Es tambien el boton para
   * "no relevante" — un solo botón, una sola lista de excluidos (unificado a pedido
   * de Frida, 2026-08-09; antes "no relevante" era un estado aparte).
   */
  async function toggleDiscard(id: string) {
    setSaving((prev) => ({ ...prev, [id]: true }));
    const ok = await patchRow(id, { enrichDiscarded: !discardedView });
    setSaving((prev) => ({ ...prev, [id]: false }));

    if (!ok) {
      setFlash((prev) => ({ ...prev, [id]: "No se pudo" }));
      setTimeout(() => setFlash((prev) => ({ ...prev, [id]: "" })), 2500);
      return;
    }
    // Se quita de la lista en vez de recargar: recargar perderia lo que haya editado
    // sin guardar en las demas filas.
    setOrder((prev) => prev.filter((rowId) => rowId !== id));
  }

  /**
   * Cambia el estado editorial de una fila (Fase 2: pendiente / publicada / no
   * relevante). La vista actual es un filtro por estado en el servidor, asi que un
   * cambio que saca al item del estado que se esta viendo lo quita de la lista, igual
   * que al descartar.
   */
  async function setPublishStatus(id: string, next: PublishStatus) {
    setSaving((prev) => ({ ...prev, [id]: true }));
    const res = await fetch(`/api/signals/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publishStatus: next }),
    });
    setSaving((prev) => ({ ...prev, [id]: false }));

    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setFlash((prev) => ({ ...prev, [id]: data?.error ?? "No se pudo" }));
      setTimeout(() => setFlash((prev) => ({ ...prev, [id]: "" })), 4000);
      return;
    }

    setSaved((prev) => ({
      ...prev,
      [id]: { ...prev[id], publishStatus: next, curationSource: "manual" },
    }));
    // En la vista de descartados, publicar la saca de descartados (el servidor limpia
    // la marca): la fila se va. Revertir ahí no la mueve de vista.
    if (discardedView ? next === "published" : next !== initialPublishFilter) {
      setOrder((prev) => prev.filter((rowId) => rowId !== id));
    }
  }

  /** Publica todo lo seleccionado que ya cumple la regla de publicabilidad. */
  async function publishSelected() {
    const ids = Object.entries(checked)
      .filter(([, isChecked]) => isChecked)
      .map(([id]) => id);
    if (ids.length === 0) return;

    setBulkPublishing(true);
    try {
      const results = await Promise.all(ids.map((id) => setPublishStatus(id, "published")));
      void results;
    } finally {
      setChecked({});
      setBulkPublishing(false);
    }
  }

  /**
   * Refleja en la fila lo que dice el servidor de una señal recién agregada (polling). Si la IA la descartó y no estamos en la vista de
   * descartados, la fila avisa y se va: sigue recuperable en «Ver descartados».
   */
  function applySignal(id: string, next: SignalUpdate & { enrichDiscarded?: boolean }) {
    const pestel = next.pestel ?? saved[id]?.pestel ?? [];
    setSaved((prev) => (prev[id] ? { ...prev, [id]: mergeSignalUpdate(prev[id], next) } : prev));
    // El draft de categoria y PESTEL tambien, o los controles seguirian mostrando
    // el valor viejo y el boton Guardar aparecería sucio sin que nadie tocara nada.
    setDrafts((prev) =>
      prev[id] ? { ...prev, [id]: { ...prev[id], category: next.item.category ?? "", pestel: [...pestel] } } : prev,
    );

    if (next.enrichDiscarded && !discardedView) {
      setFlash((prev) => ({ ...prev, [id]: "La IA la descartó: está en «Ver descartados»" }));
      setTimeout(() => {
        setOrder((prev) => prev.filter((rowId) => rowId !== id));
        setFlash((prev) => ({ ...prev, [id]: "" }));
      }, 5000);
    }
  }

  // --- Polling de filas recién agregadas ------------------------------------------
  // El alta (POST /api/signals) ya agenda el procesamiento con after(); la fila
  // aparece vacía y se consulta cada 5 s hasta que la IA decide (o pasan 6 min: sin
  // TYPESAFE_API_KEY la decisión no llega y la fila queda pendiente).
  const watching = useRef<Map<string, number>>(new Map());
  const inFlight = useRef<Set<string>>(new Set());
  const [watchCount, setWatchCount] = useState(0);

  function watch(id: string) {
    watching.current.set(id, Date.now());
    setWatchCount(watching.current.size);
    setProcessing((prev) => ({ ...prev, [id]: true }));
  }

  function unwatch(id: string) {
    watching.current.delete(id);
    setWatchCount(watching.current.size);
    setProcessing((prev) => ({ ...prev, [id]: false }));
  }

  async function pollRow(id: string, since: number) {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    try {
      const res = await fetch(`/api/signals/${id}`);
      if (res.status === 404) {
        // Irrecuperable: la cola la borró en silencio (decisión de producto).
        unwatch(id);
        setOrder((prev) => prev.filter((rowId) => rowId !== id));
        return;
      }
      if (!res.ok) return;
      const { item: json } = (await res.json()) as { item: SignalJson };
      applySignal(id, {
        item: boardItemFromJson(json),
        tldr: json.tldr,
        impact: json.impact,
        whyMatters: json.whyMatters,
        pestel: json.pestel,
        publishStatus: json.publishStatus,
        enrichDiscarded: json.enrichDiscarded,
        curationSource: json.curationSource,
        curationConfidence: json.curationDetail?.confidence ?? null,
      });
      if (shouldStopWatching(json, since, Date.now())) unwatch(id);
    } catch {
      // Red caída: el siguiente tick reintenta.
    } finally {
      inFlight.current.delete(id);
    }
  }

  // El intervalo llama siempre a la versión más reciente de pollRow (cierra sobre
  // `saved`), sin reiniciarse en cada render.
  const pollRef = useRef(pollRow);
  useEffect(() => {
    pollRef.current = pollRow;
  });
  useEffect(() => {
    if (watchCount === 0) return;
    const timer = setInterval(() => {
      for (const [id, since] of watching.current) void pollRef.current(id, since);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [watchCount]);

  /**
   * "Uno" del panel de alta: la fila aparece vacía de inmediato y se llena sola. El
   * procesamiento ya lo agendó POST /api/signals (after()); aquí solo se consulta.
   */
  function onSingleAdded(item: BoardItem) {
    const row = blankRow(item);
    setSaved((prev) => ({ ...prev, [row.id]: row }));
    setDrafts((prev) => ({ ...prev, [row.id]: toDraft(row) }));
    setOrder((prev) => [row.id, ...prev]);
    watch(row.id);
  }

  const options = [...new Set([...CATEGORY_NAMES, ...categories])];

  const selectedCount = Object.values(checked).filter(Boolean).length;
  const allChecked = order.length > 0 && order.every((id) => checked[id]);

  const viewProps = {
    order, saved, drafts, discardedView, checked, setChecked, setSelectedId,
    processing, fields, options, edit, editCustom, saveProse, toggleDiscard,
    setPublishStatus, save, saving, flash,
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Alta de enlaces (uno, lista, CSV). Vive aqui y no en la pantalla de catálogo
          porque lo que se quiere ver enseguida es su fila enriquecida. */}
      {!discardedView && <AddLinksPanel onSingleAdded={onSingleAdded} />}

      {!discardedView && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {/* En móvil no hay encabezado de tabla con su checkbox: el «seleccionar todas» vive aquí. */}
          <label className="label-mono flex items-center gap-2 text-ink-subtle md:hidden">
            <input
              type="checkbox"
              checked={allChecked}
              onChange={(event) => {
                const value = event.target.checked;
                setChecked(Object.fromEntries(order.map((id) => [id, value])));
              }}
              aria-label="Seleccionar todas"
            />
            Todas
          </label>
          <button
            type="button"
            onClick={publishSelected}
            disabled={bulkPublishing || selectedCount === 0}
            className="label-mono border border-hairline bg-surface-1 px-3 py-2 text-ink transition-colors duration-150 hover:border-ink disabled:opacity-40 md:py-1.5"
          >
            {bulkPublishing ? "Publicando…" : `Publicar seleccionados${selectedCount ? ` (${selectedCount})` : ""}`}
          </button>
          <span className="text-xs text-ink-tertiary">
            Solo publica las que ya tienen categoría, impacto y «por qué importa».
          </span>
        </div>
      )}

      {order.length === 0 && (
        <p className="rounded-xl border border-dashed border-hairline-strong py-16 text-center text-sm text-ink-subtle">
          No hay items en esta página.
        </p>
      )}

      <EnrichMobileCards {...viewProps} />
      <EnrichDesktopTable {...viewProps} />

      {selectedId && saved[selectedId] && (
        <SignalModal
          item={saved[selectedId].item}
          tldr={saved[selectedId].tldr}
          impact={saved[selectedId].impact}
          whyMatters={saved[selectedId].whyMatters}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}
