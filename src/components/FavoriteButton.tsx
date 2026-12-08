"use client";

import { useState } from "react";

/**
 * Corazón de guardar/quitar de favoritos (por persona, /api/favoritos). El padre
 * es dueño del estado (`favorited`) para que la lista, el detalle y la página de
 * favoritos muestren lo mismo sin recargar; este botón solo pega a la API y avisa
 * con `onChange`. Optimista: pinta primero y revierte si la API falla.
 */
export function FavoriteButton({
  signalId,
  favorited,
  onChange,
  className = "",
}: {
  signalId: string;
  favorited: boolean;
  onChange: (favorited: boolean) => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function toggle(event: React.MouseEvent) {
    // Dentro de una tarjeta-enlace el corazón no debe navegar.
    event.stopPropagation();
    event.preventDefault();
    if (busy) return;

    const next = !favorited;
    setBusy(true);
    setFailed(false);
    onChange(next);
    try {
      const res = await fetch("/api/favoritos", {
        method: next ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signalId }),
      });
      if (!res.ok) {
        onChange(!next);
        setFailed(true);
      }
    } catch {
      onChange(!next);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const label = favorited ? "Quitar de favoritos" : "Guardar en favoritos";

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={busy}
      aria-pressed={favorited}
      aria-label={label}
      title={failed ? "No se pudo guardar el cambio. Intenta de nuevo." : label}
      className={`flex h-8 w-8 items-center justify-center border transition-colors duration-150 ${
        favorited
          ? "border-brand-orange bg-brand-orange text-brand-white"
          : "border-hairline bg-canvas/90 text-ink-subtle hover:border-ink hover:text-ink"
      } ${className}`}
    >
      <svg
        viewBox="0 0 16 16"
        className="h-4 w-4"
        fill={favorited ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={1.5}
        aria-hidden
      >
        <path d="M8 13.5C5.5 11.6 2 9 2 5.9 2 4.2 3.3 3 4.9 3c1.2 0 2.3.7 3.1 1.8C8.8 3.7 9.9 3 11.1 3 12.7 3 14 4.2 14 5.9c0 3.1-3.5 5.7-6 7.6Z" />
      </svg>
    </button>
  );
}
