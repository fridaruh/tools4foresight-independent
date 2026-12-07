import Link from "next/link";
import { requirePlatformAdminPage } from "@/lib/require-user";
import { currentMonth, getOrgMonth } from "@/lib/telemetry-report";
import {
  OPERATION_LABELS,
  PROVIDER_LABELS,
  formatInt,
  formatUsd,
  monthLabel,
} from "@/lib/telemetry-format";
import { MonthPicker, UntariffedNote } from "@/components/AdminConsumoSection";
import { DailyCostChart, RankedBars } from "@/components/ConsumoCharts";

export const dynamic = "force-dynamic";

function Kpi({ label, value, sub, alert }: { label: string; value: string; sub?: string; alert?: boolean }) {
  return (
    <div className={`border bg-surface-1 p-4 ${alert ? "border-danger" : "border-hairline"}`}>
      <p className="label-mono text-ink-tertiary">{label}</p>
      <p className={`mt-1 text-2xl font-medium tabular-nums ${alert ? "text-danger" : "text-ink"}`}>{value}</p>
      {sub && <p className="mt-0.5 text-xs text-ink-subtle">{sub}</p>}
    </div>
  );
}

/** `/admin/consumo/[orgId]?mes=YYYY-MM`: consumo de UNA organización. Solo platform_admin. */
export default async function OrgConsumoPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{ mes?: string }>;
}) {
  await requirePlatformAdminPage();
  const { orgId } = await params;
  const { mes } = await searchParams;
  const current = currentMonth();
  const month = mes && /^\d{4}-(0[1-9]|1[0-2])$/.test(mes) ? mes : current;
  const r = await getOrgMonth(orgId, month);

  return (
    <div data-section="admin" className="mx-auto flex w-full max-w-[100rem] flex-1 flex-col gap-6 px-6 py-8 sm:px-10">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link href={`/admin?mes=${month}#consumo`} className="label-mono text-ink-tertiary hover:text-ink">
            ← Admin / Consumo
          </Link>
          <h1 className="section-title text-ink">{r.orgName ?? "Organización"}</h1>
          <p className="text-sm text-ink-subtle">Consumo de {monthLabel(month)}.</p>
        </div>
        <MonthPicker month={month} current={current} action={`/admin/consumo/${orgId}`} />
      </header>

      {r.overAlert && (
        <div className="border border-danger bg-surface-1 p-3 text-sm text-danger">
          <p className="label-mono">status: supera umbral</p>
          <p className="mt-1">
            {formatUsd(r.costUsd)} este mes, por encima del umbral visual de {formatUsd(r.alertUsd)}.
          </p>
        </div>
      )}

      <UntariffedNote u={r.untariffed} />

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Costo del mes" value={formatUsd(r.costUsd)} alert={r.overAlert} />
        <Kpi
          label="Costo por señal publicada"
          value={formatUsd(r.costPerPublishedUsd)}
          sub={r.signalsPublished > 0 ? `${formatInt(r.signalsPublished)} publicadas en el mes` : "sin publicadas en el mes"}
        />
        <Kpi
          label="Señales procesadas"
          value={formatInt(r.signalsProcessed)}
          sub={`${formatInt(r.signalsPublished)} publicadas · ${formatInt(r.signalsDiscarded)} descartadas · ${formatInt(r.signalsNotPublished)} sin publicar`}
        />
        <Kpi label="Llamadas / errores" value={`${formatInt(r.calls)} / ${formatInt(r.errors)}`} />
        <Kpi label="Tokens in" value={formatInt(r.tokensIn)} sub={`caché: ${formatInt(r.cacheReadTokens)} leídos · ${formatInt(r.cacheWriteTokens)} escritos`} />
        <Kpi label="Tokens out" value={formatInt(r.tokensOut)} />
      </section>

      <section className="grid gap-6 lg:grid-cols-2">
        <div className="border border-hairline bg-surface-1 p-4">
          <h2 className="section-heading mb-3 text-ink">Por proveedor</h2>
          <RankedBars
            rows={r.byProvider.map((p) => ({
              label: PROVIDER_LABELS[p.provider] ?? p.provider,
              value: p.cost,
              detail: `${formatInt(p.calls)} llamadas`,
            }))}
          />
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <h2 className="section-heading mb-3 text-ink">Por operación</h2>
          <RankedBars
            rows={r.byOperation.map((p) => ({
              label: OPERATION_LABELS[p.operation] ?? p.operation,
              value: p.cost,
              detail: `${formatInt(p.calls)} llamadas`,
            }))}
          />
        </div>
      </section>

      <section className="border border-hairline bg-surface-1 p-4">
        <h2 className="section-heading mb-3 text-ink">Costo diario, últimos 30 días</h2>
        <DailyCostChart data={r.trend} />
      </section>

      <section className="border border-hairline bg-surface-1 p-4">
        <h2 className="section-heading mb-3 text-ink">10 señales más caras del mes</h2>
        {r.topSignals.length === 0 ? (
          <p className="text-sm text-ink-subtle">Sin eventos con señal asociada este mes.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="label-mono text-ink-tertiary">
                <th className="py-1 font-normal">Señal</th>
                <th className="py-1 text-right font-normal">Llamadas</th>
                <th className="py-1 text-right font-normal">Costo</th>
              </tr>
            </thead>
            <tbody>
              {r.topSignals.map((s) => (
                <tr key={s.signalId} className="border-t border-hairline">
                  <td className="py-2 text-ink">
                    {s.deleted ? <span className="text-ink-subtle">señal borrada</span> : s.title}
                    {s.domain && <span className="label-mono ml-2 text-ink-tertiary">{s.domain}</span>}
                  </td>
                  <td className="py-2 text-right tabular-nums text-ink-subtle">{formatInt(s.calls)}</td>
                  <td className="py-2 text-right tabular-nums text-ink">{formatUsd(s.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
