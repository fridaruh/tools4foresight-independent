"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { BoardItem } from "@/lib/board-item";
import { CsvFormatError, CsvTooLargeError, parseLinks, type InvalidRow, type LinkSource } from "@/lib/csv-links";

type Tab = "single" | LinkSource;

const TABS: { id: Tab; label: string }[] = [
  { id: "single", label: "Uno" },
  { id: "list", label: "Lista" },
  { id: "csv", label: "CSV" },
];

const PRIMARY_BUTTON =
  "label-mono border border-ink bg-ink px-3 py-2 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:opacity-50";
const FIELD =
  "min-w-0 rounded-md border border-hairline bg-canvas px-3 py-1.5 text-sm text-ink outline-none placeholder:text-ink-tertiary focus:border-hairline-strong";

type Summary = { created: number; duplicates: number; invalid: InvalidRow[]; processing?: number };

/**
 * Bloque "Agregar enlaces" de /enrich (solo `org_admin`; la página ya exige el rol y
 * el servidor lo vuelve a exigir). Tres formas: uno (con nota opcional), lista
 * pegada y CSV. La vista previa usa el MISMO parser que el servidor, pero es solo
 * informativa: el servidor reparsea el texto y es el que decide.
 *
 * El resumen dice lo que se sabe al momento de agregar (nuevas / ya estaban /
 * inválidas). Las nuevas se procesan en segundo plano al instante (contenido,
 * análisis y decisión): la tabla se va llenando sola al refrescar, y lo que no
 * alcance se completa en la siguiente pasada automática (≤ 30 min).
 */
export function AddLinksPanel({
  onSingleAdded,
}: {
  /** Fila recién creada con "Uno": la tabla la muestra y dispara su procesamiento. */
  onSingleAdded: (item: BoardItem) => void;
}) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("single");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<Summary | null>(null);

  const preview = useMemo(() => {
    if (tab === "single" || !text.trim()) return null;
    try {
      const parsed = parseLinks(tab, text);
      return { valid: parsed.rows.length, invalid: parsed.invalid.length, repeated: parsed.repeatedInBatch, error: "" };
    } catch (e) {
      if (e instanceof CsvTooLargeError || e instanceof CsvFormatError) {
        return { valid: 0, invalid: 0, repeated: 0, error: e.message };
      }
      return { valid: 0, invalid: 0, repeated: 0, error: "No se pudo leer el contenido." };
    }
  }, [tab, text]);

  function switchTab(next: Tab) {
    setTab(next);
    setText("");
    setFileName("");
    setError("");
    setSummary(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function addOne() {
    const clean = url.trim();
    if (!clean) return;
    setBusy(true);
    setError("");
    setSummary(null);
    try {
      const res = await fetch("/api/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: clean, notes: note.trim() || undefined }),
      });
      const data = (await res.json()) as { item?: BoardItem; error?: string };
      if (!res.ok || !data.item) {
        setError(data.error ?? "No se pudo agregar el enlace.");
        return;
      }
      onSingleAdded(data.item);
      setUrl("");
      setNote("");
    } catch {
      setError("No se pudo agregar el enlace.");
    } finally {
      setBusy(false);
    }
  }

  async function sendBatch() {
    if (tab === "single" || !text.trim()) return;
    setBusy(true);
    setError("");
    setSummary(null);
    try {
      const res = await fetch("/api/signals/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: tab, text }),
      });
      const data = (await res.json()) as Summary & { error?: string };
      if (!res.ok || data.error) {
        setError(data.error ?? "No se pudo procesar el contenido.");
        return;
      }
      setSummary(data);
      setText("");
      setFileName("");
      if (fileRef.current) fileRef.current.value = "";
      router.refresh();
    } catch {
      setError("No se pudo conectar con el servidor.");
    } finally {
      setBusy(false);
    }
  }

  async function onFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError("");
    setSummary(null);
    if (file.size > 1_000_000) {
      setError("El archivo es demasiado grande (máximo 1 MB).");
      return;
    }
    setFileName(file.name);
    setText(await file.text());
  }

  return (
    <section className="flex flex-col gap-3 border border-hairline bg-surface-1 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="label-mono text-ink-tertiary">Agregar enlaces</h2>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="label-mono border border-hairline bg-canvas px-3 py-1.5 text-ink hover:border-ink"
        >
          {open ? "Cerrar" : "+ Agregar enlaces"}
        </button>
      </div>

      {open && (
        <>
          <div className="label-mono flex self-start border border-hairline">
            {TABS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                onClick={() => switchTab(id)}
                className={`px-3 py-1.5 ${
                  tab === id ? "bg-ink text-brand-white" : "text-ink-subtle hover:bg-canvas hover:text-ink"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === "single" && (
            <div className="flex flex-col gap-2">
              <input
                type="url"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (error) setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void addOne();
                }}
                placeholder="Pega un enlace"
                className={FIELD}
              />
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Nota (opcional)"
                maxLength={2000}
                className={FIELD}
              />
              <button
                type="button"
                onClick={() => void addOne()}
                disabled={busy || !url.trim()}
                className={`${PRIMARY_BUTTON} self-start`}
              >
                {busy ? "Agregando…" : "Agregar enlace"}
              </button>
            </div>
          )}

          {tab === "list" && (
            <p className="text-xs text-ink-tertiary">
              Un enlace por línea. Máximo 1000 por carga.
            </p>
          )}
          {tab === "csv" && (
            <p className="text-xs text-ink-tertiary">
              Columnas: <span className="font-mono">url</span> (obligatoria), <span className="font-mono">nota</span> y{" "}
              <span className="font-mono">fecha</span> (opcionales; cuándo la guardó tu organización: AAAA-MM-DD,
              DD/MM/AAAA o ISO; vacía = hoy). Separador coma o punto y coma. Acepta encabezados en inglés (
              <span className="font-mono">url, note, date</span>) o sin encabezado, solo URLs. Máximo 1000 filas.
            </p>
          )}

          {tab !== "single" && (
            <div className="flex flex-col gap-2">
              {tab === "csv" && (
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".csv,text/csv,text/plain"
                    onChange={(e) => void onFile(e)}
                    className="text-sm text-ink-subtle file:mr-3 file:border file:border-hairline file:bg-canvas file:px-3 file:py-2 file:text-sm file:text-ink"
                  />
                  {fileName && <span className="text-xs text-ink-tertiary">{fileName}</span>}
                </div>
              )}
              <textarea
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setFileName("");
                  setSummary(null);
                  if (error) setError("");
                }}
                rows={tab === "list" ? 8 : 6}
                placeholder={
                  tab === "list"
                    ? "https://ejemplo.com/articulo-1\nhttps://ejemplo.com/articulo-2"
                    : tab === "csv"
                      ? "…o pega aquí el contenido del CSV\nurl,nota,fecha\nhttps://ejemplo.com/a,\"Útil para H2\",2026-03-01"
                      : ""
                }
                className={`${FIELD} font-mono text-xs`}
              />
              {preview && (
                <p className={`text-xs ${preview.error ? "text-danger" : "text-ink-subtle"}`}>
                  {preview.error ||
                    `${preview.valid} fila${preview.valid === 1 ? "" : "s"} válida${preview.valid === 1 ? "" : "s"}` +
                      (preview.invalid > 0 ? ` · ${preview.invalid} inválida${preview.invalid === 1 ? "" : "s"}` : "") +
                      (preview.repeated > 0 ? ` · ${preview.repeated} repetida${preview.repeated === 1 ? "" : "s"} en el lote` : "")}
                </p>
              )}
              <button
                type="button"
                onClick={() => void sendBatch()}
                disabled={busy || !preview || !!preview.error || preview.valid === 0}
                className={`${PRIMARY_BUTTON} self-start`}
              >
                {busy ? "Agregando…" : preview && preview.valid > 0 ? `Agregar ${preview.valid}` : "Agregar"}
              </button>
            </div>
          )}

          {error && <p className="text-xs text-danger">{error}</p>}

          {summary && (
            <div className="text-xs text-ink-subtle">
              <p>
                {summary.created} nueva{summary.created === 1 ? "" : "s"}, {summary.duplicates} ya estaban,{" "}
                {summary.invalid.length} inválida{summary.invalid.length === 1 ? "" : "s"}.
                {summary.created > 0 &&
                  " Se están procesando ahora; las verás llenarse en la tabla (si son muchas, el resto se completa en los próximos minutos)."}
              </p>
              {summary.invalid.length > 0 && (
                <ul className="mt-1 flex flex-col gap-1">
                  {summary.invalid.slice(0, 20).map((item) => (
                    <li key={`${item.line}-${item.raw}`}>
                      línea {item.line}: {item.raw || "(vacía)"} — {item.reason}
                    </li>
                  ))}
                  {summary.invalid.length > 20 && <li>y {summary.invalid.length - 20} más…</li>}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
