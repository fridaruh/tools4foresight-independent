"use client";

import { useEffect, useRef, useState } from "react";
import { CATEGORY_NAMES } from "@/config/categories";
import { signalTitle, type BoardItem } from "@/lib/board-item";
import { addedAtTooltip, formatDate, formatLongDate, truncate } from "@/lib/format";
import { AddLinksPanel } from "@/components/AddLinksPanel";
import { PestelSelect } from "@/components/PestelSelect";
import { TagsInput } from "@/components/TagsInput";
import { SignalModal } from "@/components/SignalModal";
import { isPublishable, type PublishStatus } from "@/lib/publish";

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

const PUBLISH_LABEL: Record<PublishStatus, string> = {
  pending: "Pendiente",
  published: "Publicada",
};

/**
 * Etiqueta de estado de la fila, con quién decidió. En descartados se lee "Descartada
 * por IA · 62 %" o "Descartada a mano"; en la cola activa, "Publicada por IA" cuando
 * fue Jev quien la publicó.
 */
function statusLabel(row: EnrichRow, discardedView: boolean): string {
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
const POLL_INTERVAL_MS = 5_000;
const POLL_MAX_MS = 6 * 60_000;

/** Lo que devuelve `GET /api/signals/[id]` (el registro de Prisma serializado). */
type SignalJson = BoardItem & {
  pestel: string[];
  tags: string[];
  publishStatus: string;
  enrichDiscarded: boolean;
  curationSource: string | null;
  discardedAt: string | null;
  curationDetail: { confidence?: number } | null;
};

function boardItemFromJson(json: SignalJson): BoardItem {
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
type Draft = {
  category: string;
  pestel: string[];
  tags: string[];
  customFields: Record<string, string>;
};

function toDraft(row: EnrichRow): Draft {
  return {
    category: row.category ?? "",
    pestel: [...row.pestel],
    tags: [...row.tags],
    customFields: { ...row.customFields },
  };
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value) => b.includes(value));
}

function isDirty(row: EnrichRow, draft: Draft): boolean {
  if (draft.category !== (row.category ?? "")) return true;
  if (!sameSet(draft.pestel, row.pestel)) return true;
  if (!sameSet(draft.tags, row.tags)) return true;
  const keys = new Set([...Object.keys(row.customFields), ...Object.keys(draft.customFields)]);
  for (const key of keys) {
    if ((draft.customFields[key] ?? "") !== (row.customFields[key] ?? "")) return true;
  }
  return false;
}

/**
 * Celda de texto generado por el modelo (Impacto y "¿Por qué importa?").
 *
 * Se lee como texto y entra en edicion con doble click, no con un click: un click
 * suelto sobre la fila abre el popup de la señal, y en una tabla de 50 filas es facil
 * rozar una celda sin querer.
 */
function ProseCell({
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
      <div
        onDoubleClick={startEditing}
        title="Doble click para editar"
        className="max-h-32 cursor-text overflow-y-auto rounded-md px-1 py-0.5 text-sm leading-relaxed text-ink hover:bg-surface-1"
      >
        {value ? (
          <p className="whitespace-pre-wrap">{value}</p>
        ) : (
          <span className="text-ink-tertiary">{placeholder}</span>
        )}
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

/**
 * Fecha que se muestra en la fila: la de publicación del artículo
 * (`articlePublishedAt`, extraída de la página) cuando se pudo recuperar, y solo
 * si no, la de cuándo entró al banco — que es una fecha del catálogo, no del
 * contenido, y el tooltip lo aclara.
 */
function ItemDate({ item }: { item: BoardItem }) {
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

/** Fila recien creada desde el formulario de enlaces, antes de procesarla. */
function blankRow(item: BoardItem): EnrichRow {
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
  function applySignal(
    id: string,
    next: {
      item: BoardItem;
      tldr: string | null;
      impact: string | null;
      whyMatters: string | null;
      pestel?: string[];
      publishStatus?: string;
      enrichDiscarded?: boolean;
      curationSource?: string | null;
      curationConfidence?: number | null;
    },
  ) {
    const pestel = next.pestel ?? saved[id]?.pestel ?? [];
    setSaved((prev) => {
      if (!prev[id]) return prev;
      const source = next.curationSource === "jev" || next.curationSource === "manual" ? next.curationSource : null;
      return {
        ...prev,
        [id]: {
          ...prev[id],
          item: next.item,
          category: next.item.category,
          categorySource: next.item.categorySource,
          tldr: next.tldr,
          impact: next.impact,
          whyMatters: next.whyMatters,
          pestel,
          publishStatus: next.publishStatus === "published" ? "published" : "pending",
          curationSource: next.curationSource === undefined ? prev[id].curationSource : source,
          curationConfidence: next.curationConfidence ?? prev[id].curationConfidence,
        },
      };
    });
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
      if (json.curationSource !== null || json.enrichDiscarded || Date.now() - since > POLL_MAX_MS) unwatch(id);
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

  return (
    <div className="flex flex-col gap-4">
      {/* Alta de enlaces (uno, lista, CSV). Vive aqui y no en la pantalla de catálogo
          porque lo que se quiere ver enseguida es su fila enriquecida. */}
      {!discardedView && <AddLinksPanel onSingleAdded={onSingleAdded} />}

      {!discardedView && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <button
            type="button"
            onClick={publishSelected}
            disabled={bulkPublishing || Object.values(checked).every((v) => !v)}
            className="label-mono border border-hairline bg-surface-1 px-3 py-1.5 text-ink transition-colors duration-150 hover:border-ink disabled:opacity-40"
          >
            {bulkPublishing ? "Publicando…" : "Publicar seleccionados"}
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

      {/* Movil: las mismas filas como fichas apiladas. La tabla exige ~1400px de
          columnas y en un telefono solo se alcanzaba a ver el checkbox y el TL;DR;
          editar prosa scrolleando horizontal era inusable. Misma logica y mismos
          handlers: solo cambia el acomodo. */}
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
                <div className="grid grid-cols-3 gap-2">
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
                  <div>
                    <p className="label-mono mb-1 text-[10px] text-ink-tertiary">Etiquetas</p>
                    <TagsInput value={draft.tags} onChange={(tags) => edit(id, { tags })} />
                  </div>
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
                    className="rounded-md px-2 py-1.5 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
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
                      className="rounded-md px-2 py-1.5 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
                    >
                      Publicar
                    </button>
                  )}
                  {current.publishStatus !== "pending" && (
                    <button
                      type="button"
                      onClick={() => setPublishStatus(id, "pending")}
                      disabled={saving[id]}
                      className="rounded-md px-2 py-1.5 text-[11px] text-ink-tertiary transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-40"
                    >
                      Revertir
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => save(id)}
                    disabled={!dirty || saving[id]}
                    className="label-mono border border-hairline bg-surface-1 px-3 py-1.5 text-ink transition-colors duration-150 hover:border-ink disabled:opacity-40"
                  >
                    {saving[id] ? "Guardando…" : "Guardar"}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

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
