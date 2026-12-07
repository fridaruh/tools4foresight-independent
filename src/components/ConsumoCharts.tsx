import { formatUsd } from "@/lib/telemetry-format";

/**
 * Gráficas de consumo en SVG puro (server components, sin dependencias).
 * Una sola serie por gráfica: un tono (tinta), sin leyenda; el rojo `danger` es
 * estado (umbral), no categoría, y siempre lleva texto. Cada mark tiene <title>
 * (tooltip nativo) y cada gráfica una tabla equivalente en <details>.
 */

export function RankedBars({
  rows,
  emptyText = "Sin datos este mes.",
}: {
  rows: Array<{ label: string; value: number; detail?: string; alert?: boolean }>;
  emptyText?: string;
}) {
  if (rows.length === 0) return <p className="text-sm text-ink-subtle">{emptyText}</p>;
  const max = Math.max(...rows.map((r) => r.value), 0) || 1;
  return (
    <ul className="flex flex-col gap-2">
      {rows.map((r) => (
        <li key={r.label} className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3" title={`${r.label}: ${formatUsd(r.value)}${r.detail ? ` · ${r.detail}` : ""}`}>
          <span className="truncate text-sm text-ink">{r.label}</span>
          <span className="h-2 bg-surface-2" aria-hidden>
            <span
              className={`block h-2 ${r.alert ? "bg-danger" : "bg-ink"}`}
              style={{ width: `${Math.max((r.value / max) * 100, r.value > 0 ? 1 : 0)}%` }}
            />
          </span>
          <span className={`text-sm tabular-nums ${r.alert ? "text-danger" : "text-ink"}`}>{formatUsd(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

export function DailyCostChart({ data }: { data: Array<{ day: string; costUsd: number }> }) {
  const W = 720;
  const H = 180;
  const padL = 52;
  const padR = 8;
  const padT = 8;
  const padB = 22;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const max = Math.max(...data.map((d) => d.costUsd), 0);
  const top = max > 0 ? max : 1;
  const slot = innerW / Math.max(data.length, 1);
  const barW = Math.max(slot - 2, 1);
  const ticks = [0, 0.5, 1].map((f) => f * top);
  const fmtDay = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
  const labelIdx = [0, Math.floor((data.length - 1) / 2), data.length - 1];

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Costo diario de los últimos 30 días" className="w-full">
        {ticks.map((t) => {
          const y = padT + innerH - (t / top) * innerH;
          return (
            <g key={t}>
              <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="var(--color-hairline)" strokeWidth={1} />
              <text x={padL - 6} y={y + 3} textAnchor="end" fontSize={10} fill="var(--color-ink-subtle)">
                {formatUsd(t)}
              </text>
            </g>
          );
        })}
        {data.map((d, i) => {
          const h = (d.costUsd / top) * innerH;
          const x = padL + i * slot + 1;
          return (
            <g key={d.day}>
              <title>{`${fmtDay(d.day)}: ${formatUsd(d.costUsd)}`}</title>
              <rect x={padL + i * slot} y={padT} width={slot} height={innerH} fill="transparent" />
              {d.costUsd > 0 && <rect x={x} y={padT + innerH - h} width={barW} height={Math.max(h, 1)} fill="var(--color-ink)" />}
            </g>
          );
        })}
        {labelIdx.map((i) => (
          <text key={i} x={padL + i * slot + slot / 2} y={H - 6} textAnchor="middle" fontSize={10} fill="var(--color-ink-subtle)">
            {fmtDay(data[i].day)}
          </text>
        ))}
      </svg>
      <details className="mt-2">
        <summary className="label-mono cursor-pointer text-ink-tertiary">Ver como tabla</summary>
        <table className="mt-2 w-full text-left text-xs">
          <tbody>
            {data.map((d) => (
              <tr key={d.day} className="border-t border-hairline">
                <td className="py-1 text-ink-subtle">{d.day}</td>
                <td className="py-1 text-right tabular-nums text-ink">{formatUsd(d.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
