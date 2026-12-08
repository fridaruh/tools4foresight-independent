/**
 * Serie temporal del HORIZONTE de cada tema (lógica pura de HorizonTimeline).
 *
 * El horizonte no es una magnitud, es un ESTADO categórico ordenado (H1 → H2 → H3,
 * "sin horizonte" y el fósil como estados extra), así que el eje Y son bandas. La
 * unidad del eje X es el DÍA (local): de cada día se conserva la última corrida del
 * grafo, y los cambios que se listan son los que sobrevivieron al cierre del día.
 *
 * Fuente: `graph_snapshot_clusters` (una fila por tema y corrida, con su `horizon`
 * y su `status` en esa corrida). No depende de fechas de señales.
 */

export const BAND_ORDER = ["H1", "H2", "H3", "none", "dead"] as const;
export type Band = (typeof BAND_ORDER)[number];

export const BAND_LABEL: Record<Band, string> = {
  H1: "H1 · ya está pasando",
  H2: "H2 · en transición",
  H3: "H3 · señal débil",
  none: "Sin horizonte",
  dead: "Fósil (muerto)",
};

export const BAND_SHORT: Record<Band, string> = {
  H1: "H1",
  H2: "H2",
  H3: "H3",
  none: "sin horizonte",
  dead: "fósil",
};

export type TimelinePoint = { t: number; band: Band };
export type TimelineSeries = { id: string; name: string; points: TimelinePoint[]; changes: number };
export type TimelineTransition = { id: string; name: string; from: Band; to: Band; t: number };

export type TimelineInput = {
  id: string;
  name: string;
  series: { at: string; horizon: string | null; status: string }[];
};

export function bandOf(p: { horizon: string | null; status: string }): Band {
  if (p.status !== "alive") return "dead";
  if (p.horizon === "H1" || p.horizon === "H2" || p.horizon === "H3") return p.horizon;
  return "none";
}

/** Día LOCAL, no UTC: agrupar por UTC le pondría a la última corrida de la noche
 *  la etiqueta del día siguiente. */
export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function buildTimeline(clusters: TimelineInput[]): {
  series: TimelineSeries[];
  times: number[];
  bands: Band[];
  transitions: TimelineTransition[];
} {
  const series: TimelineSeries[] = [];
  const used = new Set<Band>();
  const transitions: TimelineTransition[] = [];

  // Eje común: un instante por día, el de su última corrida, sacado de TODAS las
  // corridas para que todos los temas compartan la misma rejilla.
  const lastRunOfDay = new Map<string, number>();
  for (const c of clusters) {
    for (const p of c.series) {
      const t = new Date(p.at).getTime();
      if (!Number.isFinite(t)) continue;
      const key = dayKey(t);
      lastRunOfDay.set(key, Math.max(lastRunOfDay.get(key) ?? 0, t));
    }
  }
  const times = [...lastRunOfDay.values()].sort((a, b) => a - b);

  for (const c of clusters) {
    if (c.series.length === 0) continue;
    // Última lectura de cada día, colocada en el instante que representa ese día.
    const byDay = new Map<string, { at: number; point: TimelinePoint }>();
    for (const p of c.series) {
      const t = new Date(p.at).getTime();
      if (!Number.isFinite(t)) continue;
      const key = dayKey(t);
      const prev = byDay.get(key);
      if (!prev || t >= prev.at) byDay.set(key, { at: t, point: { t: lastRunOfDay.get(key)!, band: bandOf(p) } });
    }
    const points = [...byDay.values()].map((v) => v.point).sort((a, b) => a.t - b.t);
    if (points.length === 0) continue;

    let changes = 0;
    for (let i = 1; i < points.length; i++) {
      if (points[i].band !== points[i - 1].band) {
        changes++;
        transitions.push({ id: c.id, name: c.name, from: points[i - 1].band, to: points[i].band, t: points[i].t });
      }
    }
    for (const p of points) used.add(p.band);
    series.push({ id: c.id, name: c.name, points, changes });
  }

  series.sort((a, b) => b.changes - a.changes || a.name.localeCompare(b.name));
  transitions.sort((a, b) => b.t - a.t);
  return { series, times, bands: BAND_ORDER.filter((b) => used.has(b)), transitions };
}
