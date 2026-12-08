import { describe, expect, it } from "vitest";
import { bandOf, buildTimeline } from "@/lib/horizon-timeline";

const at = (y: number, m: number, d: number, h: number) => new Date(y, m, d, h).toISOString();

describe("bandOf", () => {
  it("muerto es fósil aunque tenga horizonte", () => {
    expect(bandOf({ status: "dead", horizon: "H1" })).toBe("dead");
    expect(bandOf({ status: "alive", horizon: null })).toBe("none");
    expect(bandOf({ status: "alive", horizon: "H3" })).toBe("H3");
  });
});

describe("buildTimeline", () => {
  it("un punto por día (la última corrida) y los cambios que sobreviven al día", () => {
    const { series, times, transitions, bands } = buildTimeline([
      {
        id: "a",
        name: "Tema A",
        series: [
          { at: at(2026, 10, 1, 9), horizon: "H3", status: "alive" },
          // vaivén dentro del día 2: cuenta solo cómo terminó
          { at: at(2026, 10, 2, 9), horizon: "H1", status: "alive" },
          { at: at(2026, 10, 2, 18), horizon: "H2", status: "alive" },
          { at: at(2026, 10, 3, 9), horizon: "H2", status: "dead" },
        ],
      },
      { id: "b", name: "Tema B", series: [{ at: at(2026, 10, 2, 20), horizon: "H2", status: "alive" }] },
      { id: "c", name: "Sin historia", series: [] },
    ]);

    expect(times).toHaveLength(3);
    // El día 2 lo representa su última corrida (la de B, 20h).
    expect(times[1]).toBe(new Date(at(2026, 10, 2, 20)).getTime());
    expect(series.map((s) => s.id)).toEqual(["a", "b"]);
    const a = series[0];
    expect(a.points.map((p) => p.band)).toEqual(["H3", "H2", "dead"]);
    expect(a.changes).toBe(2);
    expect(transitions.map((t) => `${t.from}>${t.to}`)).toEqual(["H2>dead", "H3>H2"]);
    expect(bands).toEqual(["H2", "H3", "dead"]);
  });

  it("sin corridas no hay eje", () => {
    expect(buildTimeline([]).times).toEqual([]);
  });
});
