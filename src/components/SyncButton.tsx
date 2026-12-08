"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function SyncButton() {
  const router = useRouter();
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function handleSync() {
    setSyncing(true);
    setResult(null);
    try {
      const res = await fetch("/api/sync", { method: "POST" });
      // `/api/sync` corre las etapas del pipeline (fetch, categorize, analyze) y ya devuelve el
      // resumen armado (una linea con lo que avanzo cada una). El 429 del cooldown
      // de 30 min llega por el mismo camino, en `error`.
      const data = (await res.json()) as { summary?: string; error?: string };
      setResult(data.summary ?? data.error ?? "Ya estabas al día");
      router.refresh();
    } catch {
      setResult("No se pudo conectar con el servidor");
    } finally {
      setSyncing(false);
      // El resumen es de varias etapas y da que leer: se deja 8 s en pantalla.
      setTimeout(() => setResult(null), 8000);
    }
  }

  return (
    <div className="flex min-w-0 items-center gap-2">
      {/* En movil el resumen no cabe entero junto al logo: se trunca con title para
          poder leerlo completo en hover/long-press. */}
      {result && (
        <span title={result} className="label-mono min-w-0 truncate text-ink-subtle max-md:max-w-[40vw]">
          {result}
        </span>
      )}
      <button
        type="button"
        onClick={handleSync}
        disabled={syncing}
        title="Leer links, categorizar y analizar"
        aria-label="Leer links, categorizar y analizar"
        className="flex h-9 w-9 items-center justify-center border border-ink bg-ink text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:opacity-60"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`h-4 w-4 ${syncing ? "animate-spin" : ""}`}
        >
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
          <path d="M3 21v-5h5" />
        </svg>
      </button>
    </div>
  );
}
