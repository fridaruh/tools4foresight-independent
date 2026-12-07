import Link from "next/link";
import type { PlatformMonthReport } from "@/lib/telemetry-report";
import { PROVIDER_LABELS, formatInt, formatUsd, monthLabel, recentMonths } from "@/lib/telemetry-format";
import { RankedBars } from "@/components/ConsumoCharts";

/** Selector de mes (GET, sin JS): reutilizado por /admin y por la vista de organización. */
export function MonthPicker({ month, current, action, hidden }: { month: string; current: string; action: string; hidden?: Record<string, string> }) {
  return (
    <form action={action} method="get" className="flex items-center gap-2">
      {Object.entries(hidden ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <label className="label-mono text-ink-tertiary" htmlFor="mes">Mes</label>
      <select id="mes" name="mes" defaultValue={month} className="border border-hairline bg-surface-1 px-2 py-1 text-sm text-ink">
        {recentMonths(current).map((m) => (
          <option key={m} value={m}>{monthLabel(m)}</option>
        ))}
      </select>
      <button type="submit" className="label-mono border border-hairline px-2 py-1 text-ink-subtle hover:border-ink hover:text-ink">
        Ver
      </button>
    </form>
  );
}

export function UntariffedNote({ u }: { u: PlatformMonthReport["untariffed"] }) {
  if (u.calls === 0) return null;
  return (
    <div className="border border-hairline-tertiary bg-surface-1 p-3 text-sm text-ink">
      <p className="label-mono text-ink-tertiary">status: sin tarifa</p>
      <p className="mt-1">
        {formatInt(u.calls)} llamadas ({formatInt(u.tokensIn)} tokens in / {formatInt(u.tokensOut)} out) no están en el
        costo porque no hay tarifa para su modelo:{" "}
        {u.by.map((e) => `${PROVIDER_LABELS[e.provider] ?? e.provider} / ${e.model}`).join(", ")}.
      </p>
    </div>
  );
}

export function AdminConsumoSection({ report, current }: { report: PlatformMonthReport; current: string }) {
  return (
    <section className="flex flex-col gap-4" id="consumo">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="section-heading text-ink">Consumo</h2>
          <p className="text-sm text-ink-subtle">
            Costo de tokens que paga la plataforma, por organización. Umbral visual: {formatUsd(report.alertUsd)} al mes
            (no bloquea nada).
          </p>
        </div>
        <MonthPicker month={report.month} current={current} action="/admin" />
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Costo de {monthLabel(report.month)}</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{formatUsd(report.totalCostUsd)}</p>
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Llamadas</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{formatInt(report.totalCalls)}</p>
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Errores</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{formatInt(report.totalErrors)}</p>
        </div>
      </div>

      <UntariffedNote u={report.untariffed} />

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="border border-hairline bg-surface-1 p-4">
          <h3 className="section-heading text-ink">Organizaciones por costo</h3>
          {report.orgs.length === 0 ? (
            <p className="mt-2 text-sm text-ink-subtle">Sin consumo registrado este mes.</p>
          ) : (
            <table className="mt-3 w-full text-left text-sm">
              <thead>
                <tr className="label-mono text-ink-tertiary">
                  <th className="py-1 font-normal">Organización</th>
                  <th className="py-1 text-right font-normal">Costo</th>
                  <th className="py-1 text-right font-normal">Tokens in / out</th>
                  <th className="py-1 text-right font-normal">Señales</th>
                </tr>
              </thead>
              <tbody>
                {report.orgs.map((o) => (
                  <tr key={o.orgId} className="border-t border-hairline">
                    <td className="py-2">
                      <Link
                        href={`/admin/consumo/${o.orgId}?mes=${report.month}`}
                        className={`hover:underline ${o.overAlert ? "text-danger" : "text-ink"}`}
                      >
                        {o.name}
                      </Link>
                      {o.overAlert && <span className="label-mono ml-2 text-danger">supera umbral</span>}
                    </td>
                    <td className={`py-2 text-right tabular-nums ${o.overAlert ? "text-danger" : "text-ink"}`}>{formatUsd(o.costUsd)}</td>
                    <td className="py-2 text-right tabular-nums text-ink-subtle">
                      {formatInt(o.tokensIn)} / {formatInt(o.tokensOut)}
                    </td>
                    <td className="py-2 text-right tabular-nums text-ink-subtle">{formatInt(o.signalsProcessed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <h3 className="section-heading mb-3 text-ink">Por proveedor</h3>
          <RankedBars
            rows={report.byProvider.map((p) => ({
              label: PROVIDER_LABELS[p.provider] ?? p.provider,
              value: p.cost,
              detail: `${formatInt(p.calls)} llamadas`,
            }))}
          />
        </div>
      </div>
    </section>
  );
}
