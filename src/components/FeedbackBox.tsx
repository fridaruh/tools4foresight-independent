"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";

/**
 * El recuadro de feedback de la barra lateral de /senales. Cerrado es una
 * tarjetita con la invitación (como el "¿Has encontrado un error?" de la
 * referencia que pasó Frida); al click se despliega el textarea ahí mismo.
 */
export function FeedbackBox() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!message.trim()) return;
    setStatus("sending");
    setError("");
    try {
      const res = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, path: pathname }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? "No se pudo enviar");
      }
      setStatus("sent");
      setMessage("");
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "No se pudo enviar");
    }
  }

  if (status === "sent") {
    return (
      <div className="border border-hairline bg-surface-1 p-3">
        <p className="label-mono text-[10px] text-brand-orange">Feedback</p>
        <p className="mt-1.5 text-xs leading-relaxed text-ink">
          ¡Gracias! Tu comentario le llegó al equipo.
        </p>
        <button
          type="button"
          onClick={() => {
            setStatus("idle");
            setOpen(false);
          }}
          className="mt-2 text-[11px] font-medium text-ink-subtle underline-offset-2 hover:text-ink hover:underline"
        >
          Mandar otro
        </button>
      </div>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group w-full border border-hairline bg-surface-1 p-3 text-left transition-colors duration-150 hover:border-ink"
      >
        <p className="label-mono text-[10px] text-ink-tertiary transition-colors duration-150 group-hover:text-brand-orange">
          Feedback
        </p>
        <p className="mt-1.5 text-xs leading-relaxed text-ink-subtle">
          ¿Encontraste un error o falta algo?{" "}
          <span className="font-medium text-ink underline underline-offset-2">Hazlo saber</span>
        </p>
      </button>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border border-hairline bg-surface-1 p-3">
      <label className="flex flex-col gap-1">
        <span className="label-mono text-[10px] text-ink-tertiary">Feedback</span>
        <textarea
          autoFocus
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          rows={4}
          maxLength={2000}
          placeholder="¿Qué falta, qué sobra, qué está roto?"
          className="resize-y border border-hairline bg-canvas px-2 py-1.5 text-xs leading-relaxed text-ink outline-none focus-visible:border-ink"
        />
      </label>
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={status === "sending" || !message.trim()}
          className="label-mono border border-ink bg-ink px-3 py-1.5 text-[10px] text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:opacity-40"
        >
          {status === "sending" ? "Enviando…" : "Enviar"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-[11px] text-ink-subtle hover:text-ink"
        >
          Cancelar
        </button>
      </div>
      {status === "error" && <p className="text-[11px] text-danger">{error}</p>}
    </form>
  );
}
