"use client";

import { useState } from "react";

/**
 * Recuperación de contraseña (better-auth emailAndPassword, ver src/lib/auth.ts):
 *   /recuperar   -> RequestResetForm  -> POST /api/auth/request-password-reset
 *   correo       -> /api/auth/reset-password/:token -> /restablecer?token=…
 *   /restablecer -> ResetPasswordForm -> POST /api/auth/reset-password
 */

const MIN_LENGTH = 8;
const INPUT_CLASS =
  "border border-hairline bg-surface-1 px-3 py-2 text-sm text-ink outline-none focus-visible:border-ink";
const BUTTON_CLASS =
  "label-mono border border-ink bg-ink px-3 py-2 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:opacity-60";

/** Misma respuesta exista o no la cuenta (no es un oráculo de emails registrados). */
export function RequestResetForm({ defaultEmail = "" }: { defaultEmail?: string }) {
  const [email, setEmail] = useState(defaultEmail);
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStatus("sending");
    setError(null);
    try {
      const res = await fetch("/api/auth/request-password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), redirectTo: "/restablecer" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message ?? "No se pudo mandar el enlace.");
      }
      setStatus("sent");
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo mandar el enlace.");
      setStatus("idle");
    }
  }

  if (status === "sent") {
    return (
      <p className="text-sm text-ink">
        Si hay una cuenta con {email}, te llegó un enlace para elegir una contraseña nueva. Vale una hora.
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <label className="flex flex-col gap-1">
        <span className="label-mono text-ink-tertiary">Email</span>
        <input
          type="email"
          required
          autoFocus
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={INPUT_CLASS}
        />
      </label>
      <button type="submit" disabled={status === "sending"} className={BUTTON_CLASS}>
        {status === "sending" ? "Enviando…" : "Mandarme el enlace"}
      </button>
      {error && <p className="text-xs text-danger">{error}</p>}
    </form>
  );
}

/** /restablecer?token=…: la contraseña nueva. Al terminar, al login con aviso. */
export function ResetPasswordForm({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (password.length < MIN_LENGTH) return setError(`La contraseña necesita al menos ${MIN_LENGTH} caracteres.`);
    if (password !== confirm) return setError("Las dos contraseñas no coinciden.");
    setSaving(true);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword: password, token }),
      });
      if (res.status === 429) throw new Error("Demasiados intentos. Espera unos minutos.");
      if (!res.ok) throw new Error("El enlace ya se usó o expiró. Pide uno nuevo.");
      window.location.assign("/login?restablecida=1");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Algo falló, intenta de nuevo.");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <label className="flex flex-col gap-1">
        <span className="label-mono text-ink-tertiary">Contraseña nueva</span>
        <input
          type="password"
          required
          minLength={MIN_LENGTH}
          autoFocus
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={INPUT_CLASS}
        />
        <span className="text-[11px] text-ink-tertiary">Mínimo {MIN_LENGTH} caracteres.</span>
      </label>
      <label className="flex flex-col gap-1">
        <span className="label-mono text-ink-tertiary">Repítela</span>
        <input
          type="password"
          required
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className={INPUT_CLASS}
        />
      </label>
      <button type="submit" disabled={saving} className={BUTTON_CLASS}>
        {saving ? "Guardando…" : "Guardar contraseña"}
      </button>
      {error && <p className="text-xs text-danger">{error}</p>}
    </form>
  );
}
