"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Role = "org_admin" | "member";

export type TeamMemberDTO = { userId: string; name: string; email: string; role: Role };

const ghostButton =
  "label-mono border border-hairline px-2 py-1 text-ink-subtle transition-colors duration-150 hover:border-ink hover:text-ink disabled:cursor-default disabled:opacity-40";

/**
 * /equipo: miembros de MI organización (org_admin). Cambiar rol y quitar van a
 * /api/equipo/members/[userId]; la API rechaza dejar la org sin org_admin.
 */
export function TeamMembers({ members, currentUserId }: { members: TeamMemberDTO[]; currentUserId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  async function run(url: string, method: string, body: unknown, okText: string, after?: () => void) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) throw new Error(data.error ?? "No se pudo completar la acción");
      setMessage({ text: okText, ok: true });
      if (after) after();
      else router.refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col divide-y divide-hairline border border-hairline">
        {members.map((m) => {
          const isMe = m.userId === currentUserId;
          return (
            <li key={m.userId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <span className="text-ink">
                {m.name}
                {isMe && <span className="text-ink-tertiary"> (tú)</span>}
              </span>
              <span className="text-xs text-ink-tertiary">{m.email}</span>
              <div className="ml-auto flex items-center gap-2">
                <select
                  aria-label={`Rol de ${m.email}`}
                  value={m.role}
                  disabled={busy}
                  onChange={(e) => {
                    const role = e.target.value as Role;
                    if (isMe && role === "member" && !window.confirm("Vas a dejar de administrar la organización. ¿Seguir?")) {
                      return;
                    }
                    void run(
                      `/api/equipo/members/${m.userId}`,
                      "PATCH",
                      { role },
                      "Rol actualizado",
                      // Si te quitaste la administración, /equipo ya no es tuyo.
                      isMe && role === "member" ? () => window.location.assign("/") : undefined,
                    );
                  }}
                  className="border border-hairline bg-surface-1 px-1 py-0.5 text-xs text-ink"
                >
                  <option value="member">member</option>
                  <option value="org_admin">org_admin</option>
                </select>
                <button
                  type="button"
                  disabled={busy}
                  className={ghostButton}
                  onClick={() => {
                    const prompt = isMe
                      ? "¿Salir de la organización? Perderás el acceso a su banco."
                      : `¿Quitar a ${m.email} de la organización?`;
                    if (!window.confirm(prompt)) return;
                    void run(
                      `/api/equipo/members/${m.userId}`,
                      "DELETE",
                      undefined,
                      isMe ? "Saliste de la organización" : "Miembro quitado",
                      isMe ? () => window.location.assign("/sin-organizacion") : undefined,
                    );
                  }}
                >
                  {isMe ? "Salir" : "Quitar"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {message && <p className={`text-xs ${message.ok ? "text-ink-subtle" : "text-danger"}`}>{message.text}</p>}
    </div>
  );
}
