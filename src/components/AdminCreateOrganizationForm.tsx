"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

const inputClass =
  "w-full border border-hairline bg-surface-1 px-2 py-1.5 text-sm text-ink focus-visible:outline-none";

/** Alta de una organización desde /admin (solo platform_admin; POST /api/admin/organizations). */
export function AdminCreateOrganizationForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [focus, setFocus] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [billing, setBilling] = useState<"manual" | "stripe">("manual");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/organizations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, focus: focus.trim() || null, adminEmail, billing }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) throw new Error(data.error ?? "No se pudo crear la organización");
      setMessage({ text: `Organización "${name.trim()}" creada`, ok: true });
      setName("");
      setFocus("");
      setAdminEmail("");
      setBilling("manual");
      router.refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, ok: false });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 border border-hairline bg-surface-1 p-4 md:grid-cols-2">
      <label className="flex flex-col gap-0.5">
        <span className="label-mono text-ink-tertiary">Nombre</span>
        <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="label-mono text-ink-tertiary">Email del primer org_admin</span>
        <input
          required
          type="email"
          value={adminEmail}
          onChange={(e) => setAdminEmail(e.target.value)}
          placeholder="Debe estar registrada ya"
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-0.5 md:col-span-2">
        <span className="label-mono text-ink-tertiary">Enfoque de la organización</span>
        <textarea
          rows={3}
          maxLength={4000}
          value={focus}
          onChange={(e) => setFocus(e.target.value)}
          placeholder="Texto libre: de qué trata esta organización y qué le interesa anticipar."
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="label-mono text-ink-tertiary">Billing</span>
        <select value={billing} onChange={(e) => setBilling(e.target.value as "manual" | "stripe")} className={inputClass}>
          <option value="manual">manual</option>
          <option value="stripe">stripe</option>
        </select>
      </label>
      <div className="flex items-end gap-3">
        <button
          type="submit"
          disabled={saving || !name.trim() || !adminEmail.trim()}
          className="label-mono border border-ink bg-ink px-3 py-1.5 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange disabled:cursor-default disabled:opacity-40"
        >
          {saving ? "Creando…" : "Crear organización"}
        </button>
        {message && <span className={`text-xs ${message.ok ? "text-ink-subtle" : "text-danger"}`}>{message.text}</span>}
      </div>
    </form>
  );
}
