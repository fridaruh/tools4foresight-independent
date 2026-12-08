"use client";

import { useState } from "react";
import { FeedbackBox } from "@/components/FeedbackBox";

/**
 * Acceso global y discreto al recuadro de feedback (FeedbackBox) para toda persona
 * con sesión: una pestaña pequeña abajo a la izquierda (abajo a la derecha vive la
 * guía de onboarding). Cerrada no tapa nada; abierta muestra el FeedbackBox tal cual.
 */
export function FeedbackDock() {
  const [open, setOpen] = useState(false);

  return (
    <div className="fixed bottom-4 left-4 z-40 flex flex-col items-start gap-2 print:hidden">
      {open && (
        <div className="w-64 bg-canvas shadow-sm">
          <FeedbackBox />
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="label-mono border border-hairline bg-canvas/90 px-2.5 py-1.5 text-[10px] text-ink-subtle backdrop-blur transition-colors duration-150 hover:border-ink hover:text-ink"
      >
        {open ? "Cerrar" : "Feedback"}
      </button>
    </div>
  );
}
