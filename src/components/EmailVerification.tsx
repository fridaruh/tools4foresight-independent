"use client";

import { useState } from "react";
import { verifyEmailCallback } from "@/lib/safe-redirect";

/**
 * Verificación de correo del registro con contraseña (ver src/lib/auth.ts):
 * el reenvío es POST /api/auth/send-verification-email (con freno por IP y email
 * en src/app/api/auth/[...all]/route.ts); responde igual exista o no la cuenta.
 */

const BUTTON_CLASS =
  "label-mono border border-ink px-3 py-2 text-ink transition-colors duration-150 hover:border-brand-orange hover:text-brand-orange disabled:opacity-60";

export function ResendVerification({ email, from = "/" }: { email: string; from?: string }) {
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function resend() {
    setStatus("sending");
    setError(null);
    try {
      const res = await fetch("/api/auth/send-verification-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, callbackURL: verifyEmailCallback(from) }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(
          res.status === 429
            ? "Demasiados intentos. Espera unos minutos y vuelve a intentarlo."
            : (body?.message ?? "No se pudo reenviar el correo."),
        );
      }
      setStatus("sent");
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo reenviar el correo.");
      setStatus("idle");
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <button type="button" onClick={resend} disabled={status === "sending"} className={BUTTON_CLASS}>
          {status === "sending" ? "Enviando…" : status === "sent" ? "Reenviar otra vez" : "Reenviar correo de verificación"}
        </button>
      </div>
      {status === "sent" && (
        <p className="text-xs text-ink-subtle">Listo: si la cuenta existe y falta verificarla, te llegó un correo nuevo.</p>
      )}
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

/** Pantalla "Revisa tu correo" tras registrarse. */
export function CheckYourInbox({ email, from }: { email: string; from: string }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-ink">
        Te mandamos un enlace a <strong>{email}</strong>. Ábrelo para confirmar que el correo es tuyo; vale 24 horas y
        te deja dentro al instante.
      </p>
      <p className="text-xs text-ink-subtle">
        Si no llega, revisa spam. Si ya tenías cuenta con ese correo no se manda otro: entra con tu contraseña o
        recupérala.
      </p>
      <ResendVerification email={email} from={from} />
    </div>
  );
}
