"use client";

import { useCallback, useEffect, useState } from "react";

type BillingDTO = {
  mode: "stripe" | "manual";
  state: string;
  severity: "ok" | "warn" | "danger";
  until: string | null;
  cancelAtPeriodEnd: boolean;
  warning: string | null;
};

const LABEL: Record<string, string> = {
  active: "Activa",
  trialing: "Prueba gratis",
  past_due: "Pago pendiente",
  canceled: "Cancelada / sin suscripción",
  manual_active: "Manual · al corriente",
  manual_expired: "Manual · vencida",
};

const inputClass = "border border-hairline bg-surface-1 px-2 py-1 text-sm text-ink focus-visible:outline-none";

/**
 * Facturación de UNA organización en /admin (solo platform_admin). Se autocontiene:
 * carga su estado de GET /api/billing/admin/[orgId]. En modo manual deja marcar el
 * estado y "pagado hasta"; en modo stripe es solo lectura (lo escribe el webhook).
 */
export function AdminOrgBilling({ orgId }: { orgId: string }) {
  const [data, setData] = useState<BillingDTO | null>(null);
  const [status, setStatus] = useState<"manual_active" | "manual_expired">("manual_active");
  const [paidUntil, setPaidUntil] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  const apply = useCallback((b: BillingDTO) => {
    setData(b);
    setStatus(b.state === "manual_expired" ? "manual_expired" : "manual_active");
    setPaidUntil(b.until ? b.until.slice(0, 10) : "");
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/billing/admin/${orgId}`)
      .then((r) => r.json())
      .then((j: { ok?: boolean; billing?: BillingDTO; error?: string }) => {
        if (cancelled) return;
        if (j.ok && j.billing) apply(j.billing);
        else setMessage({ text: j.error ?? "No se pudo cargar la facturación", ok: false });
      })
      .catch(() => !cancelled && setMessage({ text: "No se pudo cargar la facturación", ok: false }));
    return () => {
      cancelled = true;
    };
  }, [orgId, apply]);

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/billing/admin/${orgId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, paidUntil: paidUntil ? `${paidUntil}T23:59:59.000Z` : null }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; billing?: BillingDTO; error?: string };
      if (!res.ok || !j.billing) throw new Error(j.error ?? "No se pudo guardar");
      apply(j.billing);
      setMessage({ text: "Guardado", ok: true });
    } catch (e) {
      setMessage({ text: (e as Error).message, ok: false });
    } finally {
      setSaving(false);
    }
  }

  if (!data) return <p className="label-mono text-ink-tertiary">{message?.text ?? "Cargando facturación…"}</p>;

  const flag =
    data.severity === "danger" ? "text-danger" : data.severity === "warn" ? "text-brand-orange" : "text-ink-subtle";

  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="label-mono text-ink-tertiary">
        Facturación · {data.mode === "stripe" ? "Stripe" : "manual"}
      </p>
      <p className={flag}>
        {LABEL[data.state] ?? data.state}
        {data.until ? ` · hasta ${data.until.slice(0, 10)}` : ""}
        {data.warning ? ` — ${data.warning}` : ""}
      </p>
      {data.mode === "manual" && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="label-mono text-ink-tertiary">Estado</span>
            <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className={inputClass}>
              <option value="manual_active">Al corriente</option>
              <option value="manual_expired">Vencida</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="label-mono text-ink-tertiary">Pagado hasta</span>
            <input type="date" value={paidUntil} onChange={(e) => setPaidUntil(e.target.value)} className={inputClass} />
          </label>
          <button
            type="button"
            onClick={save}
            disabled={saving}
            className="label-mono border border-ink bg-ink px-3 py-1.5 text-brand-white hover:border-brand-orange hover:bg-brand-orange disabled:opacity-50"
          >
            {saving ? "Guardando…" : "Guardar"}
          </button>
        </div>
      )}
      {message && <p className={message.ok ? "text-ink-subtle" : "text-danger"}>{message.text}</p>}
    </div>
  );
}
