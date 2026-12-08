import { describe, expect, it } from "vitest";
import {
  POLL_MAX_MS,
  blankRow,
  isDirty,
  mergeSignalUpdate,
  sameSet,
  shouldStopWatching,
  statusLabel,
  toDraft,
  type EnrichRow,
} from "@/components/enrich-table-types";
import type { BoardItem } from "@/lib/board-item";

const item = {
  id: "s1",
  source: "single",
  url: "https://a.com/x",
  domain: "a.com",
  title: "T",
  category: null,
  categorySource: "auto",
} as unknown as BoardItem;

function row(patch: Partial<EnrichRow> = {}): EnrichRow {
  return { ...blankRow(item), ...patch };
}

describe("statusLabel", () => {
  it("descartadas: por IA con porcentaje, a mano, o sin dato", () => {
    expect(statusLabel(row({ curationSource: "jev", curationConfidence: 0.624 }), true)).toBe(
      "Descartada por IA · 62 %",
    );
    expect(statusLabel(row({ curationSource: "jev", curationConfidence: null }), true)).toBe("Descartada por IA");
    expect(statusLabel(row({ curationSource: "manual" }), true)).toBe("Descartada a mano");
    expect(statusLabel(row(), true)).toBe("Descartada");
  });
  it("cola activa: Publicada por IA solo si la publicó Jev", () => {
    expect(statusLabel(row({ publishStatus: "published", curationSource: "jev" }), false)).toBe("Publicada por IA");
    expect(statusLabel(row({ publishStatus: "published", curationSource: "manual" }), false)).toBe("Publicada");
    expect(statusLabel(row(), false)).toBe("Pendiente");
  });
});

describe("isDirty / sameSet", () => {
  it("sameSet ignora el orden", () => {
    expect(sameSet(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameSet(["a"], ["a", "b"])).toBe(false);
  });
  it("un draft recién creado no está sucio y cada campo lo ensucia", () => {
    const r = row({ category: "X", pestel: ["social"], tags: ["t"], customFields: { k: "v" } });
    const d = toDraft(r);
    expect(isDirty(r, d)).toBe(false);
    expect(isDirty(r, { ...d, category: "Y" })).toBe(true);
    expect(isDirty(r, { ...d, pestel: [] })).toBe(true);
    expect(isDirty(r, { ...d, tags: ["t", "u"] })).toBe(true);
    expect(isDirty(r, { ...d, customFields: { k: "w" } })).toBe(true);
    expect(isDirty(r, { ...d, customFields: { k: "v", z: "" } })).toBe(false);
  });
});

describe("mergeSignalUpdate", () => {
  it("aplica lo que dice el servidor y conserva la fuente si no viene", () => {
    const base = row({ curationSource: "manual", curationConfidence: 0.5, pestel: ["legal"] });
    const merged = mergeSignalUpdate(base, {
      item: { ...item, category: "Tecnología", categorySource: "auto" } as BoardItem,
      tldr: "t",
      impact: "i",
      whyMatters: "w",
      publishStatus: "published",
    });
    expect(merged.publishStatus).toBe("published");
    expect(merged.category).toBe("Tecnología");
    expect(merged.curationSource).toBe("manual");
    expect(merged.curationConfidence).toBe(0.5);
    expect(merged.pestel).toEqual(["legal"]);
  });
  it("registra la decisión de la IA", () => {
    const merged = mergeSignalUpdate(row(), {
      item,
      tldr: null,
      impact: null,
      whyMatters: null,
      pestel: ["social"],
      publishStatus: "pending",
      curationSource: "jev",
      curationConfidence: 0.81,
    });
    expect(merged.curationSource).toBe("jev");
    expect(merged.curationConfidence).toBe(0.81);
    expect(merged.pestel).toEqual(["social"]);
  });
});

describe("shouldStopWatching", () => {
  it("sigue consultando mientras no haya decisión ni se acabe el tiempo", () => {
    expect(shouldStopWatching({ curationSource: null, enrichDiscarded: false }, 0, 1000)).toBe(false);
  });
  it("se detiene con decisión, descarte o tiempo agotado", () => {
    expect(shouldStopWatching({ curationSource: "jev", enrichDiscarded: false }, 0, 1000)).toBe(true);
    expect(shouldStopWatching({ curationSource: null, enrichDiscarded: true }, 0, 1000)).toBe(true);
    expect(shouldStopWatching({ curationSource: null, enrichDiscarded: false }, 0, POLL_MAX_MS + 1)).toBe(true);
  });
});
