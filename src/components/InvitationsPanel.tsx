"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Invitaciones de una organización: invitar por correo, crear enlace, listar y
 * revocar. Sirve a /equipo (org_admin, `apiBase=/api/equipo/invitations`) y a
 * /admin (platform_admin, `apiBase=/api/admin/organizations/<id>/invitations`):
 * mismas respuestas en los dos.
 */

type Role = "org_admin" | "member";
type Status = "pending" | "accepted" | "exhausted" | "expired" | "revoked";

type InvitationDTO = {
  id: string;
  kind: "email" | "link";
  email: string | null;
  role: Role;
  maxUses: number | null;
  uses: number;
  status: Status;
  expiresAt: string;
  createdAt: string;
  createdBy: { name: string; email: string } | null;
};

const inputClass =
  "w-full border border-hairline bg-surface-1 px-2 py-1 text-sm text-ink focus-visible:outline-none focus-visible:border-ink";
const primaryButton =
  "label-mono border border-ink bg-ink px-3 py-1.5 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:cursor-default disabled:opacity-40";
const ghostButton =
  "label-mono border border-hairline px-2 py-1 text-ink-subtle transition-colors duration-150 hover:border-ink hover:text-ink disabled:cursor-default disabled:opacity-40";

const STATUS_LABEL: Record<Status, string> = {
  pending: "vigente",
  accepted: "aceptada",
  exhausted: "agotado",
  expired: "expirada",
  revoked: "revocada",
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "numeric" });
}

async function call<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
  if (!res.ok || data.ok === false) throw new Error(data.error ?? "No se pudo completar la acción");
  return data;
}

export function InvitationsPanel({ apiBase }: { apiBase: string }) {
  const [invitations, setInvitations] = useState<InvitationDTO[] | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [maxUses, setMaxUses] = useState("20");
  const [days, setDays] = useState("14");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  /** Enlace recién creado: se muestra UNA vez (solo se guarda su hash). */
  const [freshUrl, setFreshUrl] = useState<{ url: string; label: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await call<{ invitations: InvitationDTO[] }>(apiBase, "GET");
      setInvitations(data.invitations);
    } catch (error) {
      setMessage({ text: (error as Error).message, ok: false });
    }
  }, [apiBase]);

  useEffect(() => {
    // Carga inicial del listado (fetch a la API propia, no hay estado derivable en render).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      await load();
    } catch (error) {
      setMessage({ text: (error as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  }

  function inviteByEmail(event: React.FormEvent) {
    event.preventDefault();
    void run(async () => {
      const data = await call<{ emailSent: boolean; fallbackUrl: string | null }>(apiBase, "POST", {
        kind: "email",
        email,
        role,
      });
      setFreshUrl(null);
      if (data.emailSent) {
        setMessage({ text: `Invitación enviada a ${email}.`, ok: true });
      } else {
        setMessage({
          text: "La invitación quedó creada pero el correo no salió. Pásale este enlace a mano (solo sirve con su email):",
          ok: false,
        });
        if (data.fallbackUrl) setFreshUrl({ url: data.fallbackUrl, label: `Invitación para ${email}` });
      }
      setEmail("");
      setRole("member");
    });
  }

  function createLink(event: React.FormEvent) {
    event.preventDefault();
    void run(async () => {
      const data = await call<{ url: string }>(apiBase, "POST", {
        kind: "link",
        maxUses: maxUses.trim() === "" ? null : Number(maxUses),
        expiresInDays: Number(days),
      });
      setCopied(false);
      setFreshUrl({ url: data.url, label: "Enlace de invitación (entra como member)" });
      setMessage({ text: "Enlace creado. Cópialo ahora: no se vuelve a mostrar.", ok: true });
    });
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const visible = (invitations ?? []).filter((i) => showInactive || i.status === "pending");
  const inactiveCount = (invitations ?? []).filter((i) => i.status !== "pending").length;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <form onSubmit={inviteByEmail} className="flex flex-col gap-2">
          <p className="label-mono text-ink-tertiary">Invitar por correo</p>
          <div className="flex flex-wrap items-end gap-2">
            <input
              type="email"
              required
              aria-label="Email a invitar"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="persona@ejemplo.com"
              className={inputClass + " min-w-[200px] flex-1"}
            />
            <select
              aria-label="Rol de la persona invitada"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className={inputClass + " !w-auto"}
            >
              <option value="member">member</option>
              <option value="org_admin">org_admin</option>
            </select>
            <button type="submit" disabled={busy || !email.trim()} className={primaryButton}>
              Invitar
            </button>
          </div>
          <p className="text-xs text-ink-tertiary">
            Le llega un enlace de un solo uso que vale 7 días; tiene que entrar con ese mismo correo.
          </p>
        </form>

        <form onSubmit={createLink} className="flex flex-col gap-2">
          <p className="label-mono text-ink-tertiary">Crear enlace de invitación</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-ink-tertiary">Usos máx. (vacío = sin tope)</span>
              <input
                type="number"
                min={1}
                max={500}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                className={inputClass + " !w-28"}
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-ink-tertiary">Vigencia (días)</span>
              <input
                type="number"
                min={1}
                max={90}
                required
                value={days}
                onChange={(e) => setDays(e.target.value)}
                className={inputClass + " !w-24"}
              />
            </label>
            <button type="submit" disabled={busy} className={primaryButton}>
              Crear enlace
            </button>
          </div>
          <p className="text-xs text-ink-tertiary">
            Cualquiera con el enlace entra como member. Revócalo cuando ya no lo necesites.
          </p>
        </form>
      </div>

      {message && <p className={`text-xs ${message.ok ? "text-ink-subtle" : "text-danger"}`}>{message.text}</p>}

      {freshUrl && (
        <div className="flex flex-col gap-1 border border-ink bg-surface-1 p-3">
          <p className="label-mono text-ink-tertiary">{freshUrl.label}</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all text-xs text-ink">{freshUrl.url}</code>
            <button type="button" className={ghostButton} onClick={() => void copy(freshUrl.url)}>
              {copied ? "Copiado" : "Copiar"}
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <p className="label-mono text-ink-tertiary">Invitaciones</p>
          {inactiveCount > 0 && (
            <button type="button" className={ghostButton} onClick={() => setShowInactive((v) => !v)}>
              {showInactive ? "Solo vigentes" : `Ver todas (${inactiveCount} inactivas)`}
            </button>
          )}
        </div>
        {invitations === null ? (
          <p className="text-xs text-ink-tertiary">Cargando…</p>
        ) : visible.length === 0 ? (
          <p className="text-xs text-ink-tertiary">No hay invitaciones vigentes.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-hairline border border-hairline">
            {visible.map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span className="label-mono text-ink-tertiary">{inv.kind === "email" ? "correo" : "enlace"}</span>
                <span className="text-ink">
                  {inv.kind === "email"
                    ? inv.email
                    : `${inv.uses}${inv.maxUses !== null ? ` / ${inv.maxUses}` : ""} usos`}
                </span>
                <span className="text-xs text-ink-tertiary">{inv.role}</span>
                <span className="text-xs text-ink-tertiary">
                  {STATUS_LABEL[inv.status]}
                  {inv.status === "pending" ? ` · vence ${formatDate(inv.expiresAt)}` : ""}
                </span>
                {inv.createdBy && (
                  <span className="text-xs text-ink-tertiary">por {inv.createdBy.name || inv.createdBy.email}</span>
                )}
                {inv.status === "pending" && (
                  <button
                    type="button"
                    disabled={busy}
                    className={ghostButton + " ml-auto"}
                    onClick={() => {
                      if (!window.confirm("¿Revocar esta invitación? El enlace deja de servir.")) return;
                      void run(async () => {
                        await call(`${apiBase}/${inv.id}`, "DELETE");
                        setMessage({ text: "Invitación revocada.", ok: true });
                      });
                    }}
                  >
                    Revocar
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
