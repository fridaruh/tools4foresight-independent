"use client";

import { useMemo, useRef, useState } from "react";
import type { HorizonteCluster } from "@/components/HorizontesBoard";
import { BAND_LABEL, BAND_SHORT, buildTimeline, type Band, type TimelineSeries } from "@/lib/horizon-timeline";

/* Serie temporal del HORIZONTE de cada tema (portada de x-likes-curator).
   ==========================================
   La pregunta que contesta: "los horizontes se mueven mucho" — cuánto, cuáles y
   cuándo. El eje Y son bandas (H1, H2, H3, sin horizonte, fósil); la lógica de
   series, días y cambios vive en src/lib/horizon-timeline.ts (con tests).
   La línea va en diagonal entre corrida y corrida: el tramo inclinado no dice
   que el tema pasara por un horizonte intermedio, dice que el cambio ocurrió en
   algún momento entre esas dos corridas. El fósil es una banda más: un tema
   muerto puede resucitar y la línea sube de vuelta. Nada se borra. */

/* Paleta categórica validada (8 tonos, orden fijo — nunca se cicla). Pasa los
   umbrales de separación para daltonismo sobre fondo claro; tres de los tonos
   quedan por debajo de 3:1 de contraste, y por eso cada línea de color lleva
   SIEMPRE su nombre escrito al final y aparece en la tabla de cambios de abajo:
   el color nunca es el único portador de identidad. */
const SERIES_COLORS = [
  "#2a78d6",
  "#eb6834",
  "#1baf7a",
  "#eda100",
  "#e87ba4",
  "#008300",
  "#4a3aa7",
  "#e34948",
] as const;

const MAX_SERIES = SERIES_COLORS.length;

const CONTEXT_STROKE = "#dcdcd7";
const CONTEXT_STROKE_HOVER = "#8a8a85";

// Radio vertical, en unidades del viewBox, dentro del que una línea se considera
// "la que estoy señalando". Es un poco más que el separador entre dos líneas
// empalmadas, para que un empalme salga completo y no a medias.
const HOVER_RADIUS = 9;

// Sistema de coordenadas interno. El SVG se escala con `w-full h-auto`, así que
// estas unidades son proporciones, no píxeles.
const VB_W = 1000;
const PAD_L = 152;
const PAD_R = 196;
const PAD_T = 14;
const PAD_B = 34;
const BAND_H = 62;

type Series = TimelineSeries & { jitter: number };

/** Desplazamiento vertical estable dentro de la banda, derivado del id del tema.
 *  Sin esto, N temas en H1 se dibujan exactamente encima y parecen una sola
 *  línea. Derivarlo del id (y no de la posición en la lista) es lo que hace que
 *  filtrar no mueva las líneas que sobreviven al filtro. */
function jitterOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (((h >>> 0) % 997) / 997 - 0.5) * BAND_H * 0.52;
}

function fmtDay(t: number): string {
  return new Date(t).toLocaleDateString("es-MX", { day: "numeric", month: "short" });
}

function fmtTime(t: number): string {
  return new Date(t).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
}

function fmtStamp(t: number): string {
  return new Date(t).toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function HorizonTimeline({ clusters }: { clusters: HorizonteCluster[] }) {
  const [scope, setScope] = useState<"moved" | "all">("moved");
  const [axis, setAxis] = useState<"time" | "day">("day");
  const [query, setQuery] = useState("");
  const [hover, setHover] = useState<{ t: number; y: number } | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  // Slots de color: id de tema -> índice de color. Se asigna al entrar y se
  // conserva mientras el tema siga elegido, para que agregar o quitar un tema
  // no repinte a los demás.
  const [slots, setSlots] = useState<string[] | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // La unidad del eje es EL DIA, no la corrida: ver src/lib/horizon-timeline.ts.
  const { series, times, bands, transitions } = useMemo(() => {
    const built = buildTimeline(clusters);
    const series: Series[] = built.series.map((s) => ({ ...s, jitter: jitterOf(s.id) }));
    return { ...built, series };
  }, [clusters]);

  const movedCount = series.filter((s) => s.changes > 0).length;

  const defaultSlots = useMemo(
    () => series.filter((s) => s.changes > 0).slice(0, MAX_SERIES).map((s) => s.id),
    [series],
  );
  const active = slots ?? defaultSlots;
  const colorOf = (id: string): string | null => {
    const i = active.indexOf(id);
    return i === -1 ? null : SERIES_COLORS[i % SERIES_COLORS.length];
  };

  function toggle(id: string) {
    setSlots((prev) => {
      const cur = prev ?? defaultSlots;
      if (cur.includes(id)) return cur.filter((x) => x !== id);
      if (cur.length >= MAX_SERIES) {
        // Sin huecos libres: entra en lugar del más antiguo elegido, para que el
        // tope de 8 no se sienta como una puerta cerrada.
        return [...cur.slice(1), id];
      }
      return [...cur, id];
    });
  }

  if (times.length < 2) {
    return (
      <p className="rounded-xl border border-hairline bg-surface-1 px-4 py-8 text-center text-sm text-ink-subtle">
        Todavía no hay suficientes días con corridas del grafo para dibujar el movimiento: hacen falta al
        menos dos para que exista un antes y un después.
      </p>
    );
  }

  // --- Escalas ---------------------------------------------------------------
  const plotW = VB_W - PAD_L - PAD_R;
  const height = PAD_T + bands.length * BAND_H + PAD_B;
  const t0 = times[0];
  const t1 = times[times.length - 1];
  const dayIndex = new Map(times.map((t, i) => [t, i]));

  function x(t: number): number {
    if (axis === "day") {
      const i = dayIndex.get(t) ?? 0;
      return PAD_L + (times.length === 1 ? plotW / 2 : (i / (times.length - 1)) * plotW);
    }
    return PAD_L + (t1 === t0 ? plotW / 2 : ((t - t0) / (t1 - t0)) * plotW);
  }
  const bandY = (b: Band) => PAD_T + bands.indexOf(b) * BAND_H + BAND_H / 2;

  function pathOf(s: Series): string {
    return s.points
      .map((p, i) => {
        const px = x(p.t).toFixed(1);
        const py = (bandY(p.band) + s.jitter).toFixed(1);
        return `${i === 0 ? "M" : "L"}${px},${py}`;
      })
      .join(" ");
  }

  const shown = scope === "all" ? series : series.filter((s) => s.changes > 0 || active.includes(s.id));
  const filtered = query.trim()
    ? series.filter((s) => s.name.toLowerCase().includes(query.trim().toLowerCase()))
    : [];

  // Etiquetas directas al final de cada línea de color, separadas para que no se
  // encimen. Son obligatorias, no decorativas: son las que hacen que la identidad
  // de la línea no dependa solo del color.
  const labels = active
    .map((id) => {
      const s = series.find((x) => x.id === id);
      if (!s) return null;
      const last = s.points[s.points.length - 1];
      return { id, name: s.name, color: colorOf(id)!, y: bandY(last.band) + s.jitter, x: x(last.t), band: last.band };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null)
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) {
    if (labels[i].y - labels[i - 1].y < 15) labels[i].y = labels[i - 1].y + 15;
  }

  // La etiqueta flotante habla de la linea donde esta el cursor, no de las ocho
  // a la vez: una lista de ocho filas obliga a buscar en ella cual es la que se
  // esta señalando. Si en ese punto hay varias lineas empalmadas —que es justo
  // cuando hace falta una etiqueta— salen todas las empalmadas.
  const hoverPoints =
    hover === null
      ? []
      : shown
          .map((s) => {
            const at = [...s.points].reverse().find((p) => p.t <= hover.t);
            if (!at) return null;
            const y = bandY(at.band) + s.jitter;
            return { id: s.id, name: s.name, color: colorOf(s.id), band: at.band, dist: Math.abs(y - hover.y) };
          })
          .filter((v): v is NonNullable<typeof v> => v !== null && v.dist <= HOVER_RADIUS)
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 6);

  function onMove(event: React.MouseEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const scale = VB_W / rect.width;
    const vbX = (event.clientX - rect.left) * scale;
    const vbY = (event.clientY - rect.top) * scale;
    let best = times[0];
    for (const t of times) if (Math.abs(x(t) - vbX) < Math.abs(x(best) - vbX)) best = t;
    setHover({ t: best, y: vbY });
  }

  const dayTicks = spaceOut(times, x, 58);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <SegButton active={scope === "moved"} onClick={() => setScope("moved")}>
            Solo los que se movieron ({movedCount})
          </SegButton>
          <SegButton active={scope === "all"} onClick={() => setScope("all")}>
            Todos ({series.length})
          </SegButton>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <SegButton
            active={axis === "day"}
            onClick={() => setAxis("day")}
            title="Un día por paso, todos a la misma distancia"
          >
            Por día
          </SegButton>
          <SegButton
            active={axis === "time"}
            onClick={() => setAxis("time")}
            title="Los días colocados en el calendario real, con sus huecos"
          >
            Tiempo real
          </SegButton>
        </div>
      </div>

      <div className="relative rounded-xl border border-hairline bg-surface-1 p-2">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VB_W} ${height}`}
          className="block h-auto w-full"
          role="img"
          aria-label={`Horizonte de ${shown.length} temas día por día, del ${fmtDay(t0)} al ${fmtDay(t1)}. El detalle en texto está en la tabla de cambios que sigue.`}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        >
          {/* Bandas */}
          {bands.map((b, i) => (
            <g key={b}>
              {b === "dead" && (
                <rect x={PAD_L} y={PAD_T + i * BAND_H} width={plotW} height={BAND_H} fill="#f7f7f5" />
              )}
              <line
                x1={PAD_L}
                x2={PAD_L + plotW}
                y1={PAD_T + i * BAND_H}
                y2={PAD_T + i * BAND_H}
                stroke="#dcdcd7"
                strokeWidth={1}
              />
              <text x={PAD_L - 10} y={PAD_T + i * BAND_H + BAND_H / 2 + 4} textAnchor="end" fontSize={11} fill="#63635f">
                {BAND_LABEL[b]}
              </text>
            </g>
          ))}
          <line
            x1={PAD_L}
            x2={PAD_L + plotW}
            y1={PAD_T + bands.length * BAND_H}
            y2={PAD_T + bands.length * BAND_H}
            stroke="#dcdcd7"
            strokeWidth={1}
          />

          {/* Marcas de corrida en el eje */}
          {times.map((t) => (
            <line
              key={t}
              x1={x(t)}
              x2={x(t)}
              y1={PAD_T + bands.length * BAND_H}
              y2={PAD_T + bands.length * BAND_H + 4}
              stroke="#dcdcd7"
              strokeWidth={1}
            />
          ))}
          {dayTicks.map((t) => (
            <text
              key={`d${t}`}
              x={x(t)}
              y={PAD_T + bands.length * BAND_H + 20}
              textAnchor="middle"
              fontSize={10}
              fill="#8a8a85"
            >
              {fmtDay(t)}
            </text>
          ))}

          {/* Crosshair */}
          {hover !== null && (
            <line
              x1={x(hover.t)}
              x2={x(hover.t)}
              y1={PAD_T}
              y2={PAD_T + bands.length * BAND_H}
              stroke="#8a8a85"
              strokeWidth={1}
              strokeDasharray="2 3"
            />
          )}

          {/* Contexto: los temas no elegidos, en gris. Siguen ahí porque el punto
              de la gráfica es ver cuánto se mueve el mapa entero, no ocho temas. */}
          {shown
            .filter((s) => !active.includes(s.id))
            .map((s) => (
              <path
                key={s.id}
                d={pathOf(s)}
                fill="none"
                stroke={hoverId === s.id ? CONTEXT_STROKE_HOVER : CONTEXT_STROKE}
                strokeWidth={hoverId === s.id ? 2 : 1}
                strokeLinejoin="round"
                className="cursor-pointer"
                onMouseEnter={() => setHoverId(s.id)}
                onMouseLeave={() => setHoverId(null)}
                onClick={() => toggle(s.id)}
              >
                <title>{`${s.name} — clic para darle color`}</title>
              </path>
            ))}

          {/* Series con color */}
          {active.map((id) => {
            const s = series.find((x) => x.id === id);
            if (!s) return null;
            const color = colorOf(id)!;
            return (
              <g key={id}>
                <path
                  d={pathOf(s)}
                  fill="none"
                  stroke={color}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  className="cursor-pointer"
                  onClick={() => toggle(id)}
                />
                {s.points
                  .filter(
                    (p, i) =>
                      i === 0 || i === s.points.length - 1 || p.band !== s.points[i - 1].band,
                  )
                  .map((p) => (
                    <circle
                      key={p.t}
                      cx={x(p.t)}
                      cy={bandY(p.band) + s.jitter}
                      r={4}
                      fill={color}
                      stroke="#ffffff"
                      strokeWidth={2}
                    />
                  ))}
              </g>
            );
          })}

          {/* Etiquetas directas */}
          {labels.map((l) => (
            <g key={`l${l.id}`}>
              <line
                x1={l.x + 6}
                x2={PAD_L + plotW + 12}
                y1={bandY(l.band) + (series.find((s) => s.id === l.id)?.jitter ?? 0)}
                y2={l.y}
                stroke={l.color}
                strokeWidth={1}
                opacity={0.5}
              />
              <rect x={PAD_L + plotW + 14} y={l.y - 4} width={7} height={7} fill={l.color} />
              <text x={PAD_L + plotW + 25} y={l.y + 3} fontSize={11} fill="#3a3a38">
                {l.name.length > 26 ? `${l.name.slice(0, 25)}…` : l.name}
              </text>
            </g>
          ))}
        </svg>

        {hover !== null && hoverPoints.length > 0 && (
          <div
            className="pointer-events-none absolute z-10 w-60 rounded-md border border-hairline bg-surface-1 p-2 text-xs shadow-sm"
            style={{
              left: `${((x(hover.t) + 12) / VB_W) * 100}%`,
              top: `${(hover.y / height) * 100}%`,
              transform: `translateY(-50%)${x(hover.t) > VB_W * 0.6 ? " translateX(-108%)" : ""}`,
            }}
          >
            <p className="label-mono mb-1 text-[10px] text-ink-tertiary">
              {fmtDay(hover.t)} · última corrida {fmtTime(hover.t)}
            </p>
            {hoverPoints.map((p) => (
              <p key={p.id} className="flex items-center gap-1.5 text-ink-subtle">
                <span
                  aria-hidden
                  className="h-2 w-2 shrink-0"
                  style={{ backgroundColor: p.color ?? CONTEXT_STROKE_HOVER }}
                />
                <span className="truncate text-ink">{p.name}</span>
                <span className="ml-auto shrink-0 text-ink-tertiary">{BAND_SHORT[p.band]}</span>
              </p>
            ))}
          </div>
        )}
      </div>

      {/* Leyenda: presente siempre, y además es el control para elegir temas. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {active.map((id) => {
          const s = series.find((x) => x.id === id);
          if (!s) return null;
          return (
            <button
              key={id}
              type="button"
              onClick={() => toggle(id)}
              title="Quitar de la gráfica"
              className="inline-flex items-center gap-1.5 border border-hairline px-2 py-1 text-xs text-ink transition-colors duration-150 hover:border-ink"
            >
              <span aria-hidden className="h-2 w-2" style={{ backgroundColor: colorOf(id)! }} />
              <span className="max-w-[14rem] truncate">{s.name}</span>
              <span className="label-mono text-[10px] text-ink-tertiary">
                {s.changes} {s.changes === 1 ? "cambio" : "cambios"}
              </span>
              <span aria-hidden className="text-ink-tertiary">
                ×
              </span>
            </button>
          );
        })}
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Agregar tema…"
          className="rounded-md border border-hairline bg-canvas px-2 py-1 text-xs text-ink outline-none focus:border-hairline-strong"
        />
      </div>

      {filtered.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {filtered.slice(0, 12).map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                toggle(s.id);
                setQuery("");
              }}
              className="border border-hairline px-2 py-1 text-xs text-ink-subtle transition-colors duration-150 hover:border-ink hover:text-ink"
            >
              {active.includes(s.id) ? "− " : "+ "}
              {s.name}
            </button>
          ))}
        </div>
      )}

      <p className="text-xs text-ink-tertiary">
        Cada línea es un tema y cada punto, un día: el horizonte con el que lo dejó la última corrida de ese
        día. Si en un día hubo varias corridas y el tema fue y volvió, aquí se ve dónde acabó. El tramo
        inclinado entre dos puntos no significa que el tema pasara por un horizonte intermedio: significa que
        el cambio ocurrió entre esos dos días. Por defecto los días van a distancias iguales; «Tiempo real»
        los coloca en el calendario, con sus huecos. Dentro de cada banda las líneas van ligeramente separadas
        para que no se encimen — esa separación no significa nada. Con color, hasta {MAX_SERIES} temas a la
        vez; los demás quedan en gris y basta un clic para darles color.
      </p>

      {transitions.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="label-mono text-ink-tertiary">Cambios de horizonte</h3>
          <div className="overflow-x-auto rounded-xl border border-hairline">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="label-mono border-b border-ink bg-surface-1 text-left text-ink-subtle">
                  <th className="px-3 py-2 font-medium">Cuándo</th>
                  <th className="px-3 py-2 font-medium">Tema</th>
                  <th className="px-3 py-2 font-medium">De</th>
                  <th className="px-3 py-2 font-medium">A</th>
                </tr>
              </thead>
              <tbody>
                {transitions.slice(0, 15).map((t) => (
                  <tr key={`${t.id}-${t.t}`} className="border-b border-hairline last:border-b-0">
                    <td className="whitespace-nowrap px-3 py-2 text-ink-subtle">{fmtStamp(t.t)}</td>
                    <td className="px-3 py-2 text-ink">
                      <button
                        type="button"
                        onClick={() => toggle(t.id)}
                        className="text-left transition-colors duration-150 hover:text-brand-orange"
                        title="Mostrar u ocultar este tema en la gráfica"
                      >
                        {t.name}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-ink-subtle">{BAND_SHORT[t.from]}</td>
                    <td className="px-3 py-2 text-ink">{BAND_SHORT[t.to]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {transitions.length > 15 && (
            <p className="text-xs text-ink-tertiary">
              Se listan los 15 cambios más recientes de {transitions.length} en total.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function SegButton({
  active,
  onClick,
  children,
  title,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`label-mono border px-2 py-1 text-[10px] transition-colors duration-150 ${
        active ? "border-ink bg-ink text-brand-white" : "border-hairline text-ink-subtle hover:border-ink"
      }`}
    >
      {children}
    </button>
  );
}

/** Descarta las etiquetas que caerían encima de la anterior. La primera y la
 *  última siempre se conservan: son las que acotan el rango. */
function spaceOut(ticks: number[], x: (t: number) => number, minGap: number): number[] {
  if (ticks.length <= 2) return ticks;
  const last = ticks[ticks.length - 1];
  const out = [ticks[0]];
  for (const t of ticks.slice(1, -1)) {
    if (x(t) - x(out[out.length - 1]) >= minGap && x(last) - x(t) >= minGap) out.push(t);
  }
  out.push(last);
  return out;
}
