"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { InvitationsPanel } from "@/components/InvitationsPanel";
import { AdminOrgBilling } from "@/components/AdminOrgBilling";

export type AdminOrgMemberDTO = {
  userId: string;
  name: string;
  email: string;
  role: "org_admin" | "member";
};

type Billing = "stripe" | "manual";
type Role = "org_admin" | "member";

const inputClass =
  "w-full border border-hairline bg-surface-1 px-2 py-1 text-sm text-ink focus-visible:outline-none";
const primaryButton =
  "label-mono border border-ink bg-ink px-3 py-1.5 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:cursor-default disabled:opacity-40";
const ghostButton =
  "label-mono border border-hairline px-2 py-1 text-ink-subtle transition-colors duration-150 hover:border-ink hover:text-ink disabled:cursor-default disabled:opacity-40";

async function call(url: string, method: string, body?: unknown): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || data.ok === false) throw new Error(data.error ?? "No se pudo completar la acción");
}

/**
 * Edición de una organización existente desde /admin: enfoque, billing,
 * miembros (alta directa por email de una persona ya registrada, cambio de rol,
 * baja), invitaciones (correo / enlace, revocar) y el estado de facturación
 * (AdminOrgBilling, del módulo de billing).
 */
export function AdminOrgManager({
  orgId,
  focus,
  billing,
  members,
}: {
  orgId: string;
  focus: string | null;
  billing: Billing;
  members: AdminOrgMemberDTO[];
}) {
  const router = useRouter();
  const [focusValue, setFocusValue] = useState(focus ?? "");
  const [billingValue, setBillingValue] = useState<Billing>(billing);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  const dirty = focusValue.trim() !== (focus ?? "") || billingValue !== billing;

  async function run(action: () => Promise<void>, okText: string, after?: () => void) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ text: okText, ok: true });
      after?.();
      router.refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 border border-hairline bg-surface-1 p-3">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="label-mono text-ink-tertiary">Enfoque de la organización</span>
            <textarea
              rows={3}
              maxLength={4000}
              value={focusValue}
              onChange={(e) => setFocusValue(e.target.value)}
              className={inputClass}
            />
          </label>
          <div className="flex items-end gap-3">
            <label className="flex flex-col gap-0.5">
              <span className="label-mono text-ink-tertiary">Billing</span>
              <select
                value={billingValue}
                onChange={(e) => setBillingValue(e.target.value as Billing)}
                className={inputClass}
              >
                <option value="manual">manual</option>
                <option value="stripe">stripe</option>
              </select>
            </label>
            <button
              type="button"
              disabled={busy || !dirty}
              className={primaryButton}
              onClick={() =>
                run(
                  () =>
                    call(`/api/admin/organizations/${orgId}`, "PATCH", {
                      focus: focusValue.trim() || null,
                      billing: billingValue,
                    }),
                  "Organización guardada",
                )
              }
            >
              Guardar organización
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <p className="label-mono text-ink-tertiary">Miembros</p>
          <ul className="flex flex-col gap-1">
            {members.map((m) => (
              <li key={m.userId} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-ink">{m.name}</span>
                <span className="text-xs text-ink-tertiary">{m.email}</span>
                <select
                  aria-label={`Rol de ${m.email}`}
                  value={m.role}
                  disabled={busy}
                  onChange={(e) =>
                    run(
                      () =>
                        call(`/api/admin/organizations/${orgId}/members/${m.userId}`, "PATCH", {
                          role: e.target.value,
                        }),
                      "Rol actualizado",
                    )
                  }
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
                    if (!window.confirm(`¿Quitar a ${m.email} de la organización?`)) return;
                    void run(
                      () => call(`/api/admin/organizations/${orgId}/members/${m.userId}`, "DELETE"),
                      "Miembro quitado",
                    );
                  }}
                >
                  Quitar
                </button>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-0.5">
              <span className="label-mono text-ink-tertiary">Agregar ya registrada (email)</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="persona@ejemplo.com"
                className={inputClass}
              />
            </label>
            <select
              aria-label="Rol del nuevo miembro"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className={inputClass + " !w-auto"}
            >
              <option value="member">member</option>
              <option value="org_admin">org_admin</option>
            </select>
            <button
              type="button"
              disabled={busy || !email.trim()}
              className={primaryButton}
              onClick={() =>
                run(
                  () => call(`/api/admin/organizations/${orgId}/members`, "POST", { email, role }),
                  "Miembro agregado",
                  () => setEmail(""),
                )
              }
            >
              Agregar
            </button>
          </div>
          {message && (
            <p className={`text-xs ${message.ok ? "text-ink-subtle" : "text-danger"}`}>{message.text}</p>
          )}
        </div>
      </div>

      <div className="border-t border-hairline pt-3">
        <InvitationsPanel apiBase={`/api/admin/organizations/${orgId}/invitations`} />
      </div>

      <div className="border-t border-hairline pt-3">
        <AdminOrgBilling orgId={orgId} />
      </div>
    </div>
  );
}
