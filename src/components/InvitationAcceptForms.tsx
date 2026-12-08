"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { parseInvitationInput } from "@/lib/invitation-link";

const BUTTON_CLASS =
  "label-mono border border-ink bg-ink px-3 py-2 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:opacity-60";

/** /invitacion/[token] con sesión: el botón que acepta. */
export function AcceptInvitationButton({ token, orgName }: { token: string; orgName: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/invitations/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) throw new Error(data.error ?? "No se pudo aceptar la invitación.");
      // Navegación dura: los guards re-evalúan la membresía nueva.
      window.location.assign("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo aceptar la invitación.");
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <button type="button" onClick={accept} disabled={busy} className={BUTTON_CLASS}>
        {busy ? "Entrando…" : `Unirme a ${orgName}`}
      </button>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

/** /sin-organizacion: pegar un enlace de invitación (o el token) y abrirlo. */
export function JoinWithInviteForm() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const token = parseInvitationInput(value);
    if (!token) {
      setError("Eso no parece un enlace de invitación. Cópialo completo del correo o de quien te lo pasó.");
      return;
    }
    setError(null);
    router.push(`/invitacion/${token}`);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1">
        <span className="label-mono text-ink-tertiary">Enlace de invitación</span>
        <input
          type="text"
          required
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://…/invitacion/…"
          className="border border-hairline bg-surface-1 px-3 py-2 text-sm text-ink outline-none focus-visible:border-ink"
        />
      </label>
      <button type="submit" className={BUTTON_CLASS}>
        Abrir invitación
      </button>
      {error && <p className="text-xs text-danger">{error}</p>}
    </form>
  );
}
