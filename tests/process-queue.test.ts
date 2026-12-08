// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// Sin Next ni base: la cola es un núcleo puro (`runQueue`) y `scheduleProcessing`
// recibe el scheduler inyectado en lugar de `after`.
const withOwnerMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tenant-db", () => ({ withOwner: withOwnerMock }));
vi.mock("@/lib/jobs/process-item", () => ({ processSingleItem: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));

import { MAX_CHAIN_DEPTH } from "@/lib/queue-chain";
import { pendingClaimableWhere, runQueue, scheduleProcessing, type QueueDeps } from "@/lib/process-queue";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function items(n: number, host = (i: number) => `h${i}.test`) {
  return Array.from({ length: n }, (_, i) => ({ id: `s${i}`, host: host(i) }));
}

function deps(over: Partial<QueueDeps> = {}): QueueDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    process: async (id) => {
      calls.push(id);
      await tick();
    },
    claim: async () => true,
    release: async () => {},
    ...over,
  };
}

describe("runQueue", () => {
  it("procesa todos los ids agendados", async () => {
    const d = deps();
    const report = await runQueue(items(7), d);
    expect(d.calls.sort()).toEqual(items(7).map((i) => i.id).sort());
    expect(report.processed).toHaveLength(7);
    expect(report.leftPending).toEqual([]);
  });

  it("respeta la concurrencia global", async () => {
    let active = 0;
    let max = 0;
    const d = deps({
      process: async () => {
        active += 1;
        max = Math.max(max, active);
        await tick();
        active -= 1;
      },
    });
    await runQueue(items(10), d, { concurrency: 3 });
    expect(max).toBe(3);
  });

  it("respeta el tope por host aunque haya cupo global", async () => {
    const perHostActive = new Map<string, number>();
    let maxSameHost = 0;
    const hostById = new Map(items(8, () => "mismo.test").map((i) => [i.id, i.host]));
    const d = deps({
      process: async (id) => {
        const h = hostById.get(id)!;
        perHostActive.set(h, (perHostActive.get(h) ?? 0) + 1);
        maxSameHost = Math.max(maxSameHost, perHostActive.get(h)!);
        await tick();
        perHostActive.set(h, perHostActive.get(h)! - 1);
      },
    });
    const report = await runQueue(items(8, () => "mismo.test"), d, { concurrency: 4, perHost: 2 });
    expect(maxSameHost).toBe(2);
    expect(report.processed).toHaveLength(8); // esperar cupo no pierde señales
  });

  it("un host al tope no bloquea a otros hosts", async () => {
    const order: string[] = [];
    const list = [
      { id: "a1", host: "a" },
      { id: "a2", host: "a" },
      { id: "b1", host: "b" },
    ];
    const d = deps({
      process: async (id) => {
        order.push(id);
        await tick();
      },
    });
    await runQueue(list, d, { concurrency: 2, perHost: 1 });
    expect(order.slice(0, 2).sort()).toEqual(["a1", "b1"]); // b1 pasa por delante de a2
  });

  it("presupuesto agotado: lo que no se arrancó queda pending", async () => {
    let clock = 0;
    const d = deps({
      now: () => clock,
      process: async () => {
        clock += 100; // cada señal "tarda" 100 ms de reloj
      },
    });
    // budget 250, minStart 100: arranca mientras queden >= 100 ms (t=0,100 -> sí; t=200 -> 50 restantes, no)
    const report = await runQueue(items(5), d, { concurrency: 1, budgetMs: 250, minStartMs: 100, startedAt: 0 });
    expect(report.processed).toEqual(["s0", "s1"]);
    expect(report.leftPending).toEqual(["s2", "s3", "s4"]);
  });

  it("presupuesto ya agotado al empezar: no procesa nada", async () => {
    const d = deps({ now: () => 1_000 });
    const report = await runQueue(items(3), d, { budgetMs: 500, startedAt: 0 });
    expect(d.calls).toEqual([]);
    expect(report.leftPending).toHaveLength(3);
  });

  it("claim: si otra corrida la tiene, no se procesa dos veces", async () => {
    const claimed = new Set<string>(["s1"]); // otra corrida ya reclamó s1
    const claim = async (id: string) => {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    };
    const a = deps({ claim });
    const b = deps({ claim });
    // Dos corridas concurrentes (after + cron/process) sobre las mismas señales.
    const [ra, rb] = await Promise.all([runQueue(items(4), a), runQueue(items(4), b)]);
    const all = [...a.calls, ...b.calls];
    expect(all.sort()).toEqual(["s0", "s2", "s3"]); // cada una exactamente una vez; s1 ninguna
    expect(ra.skipped.length + rb.skipped.length).toBeGreaterThan(0);
  });

  it("una señal que lanza no tumba a las demás y suelta su claim", async () => {
    const released: string[] = [];
    const d = deps({
      process: async (id) => {
        if (id === "s1") throw new Error("boom");
      },
      release: async (id) => {
        released.push(id);
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const report = await runQueue(items(3), d);
    expect(report.failed).toEqual(["s1"]);
    expect(report.processed.sort()).toEqual(["s0", "s2"]);
    expect(released.sort()).toEqual(["s0", "s1", "s2"]);
  });
});

describe("scheduleProcessing", () => {
  it("sin ids no agenda nada", () => {
    const schedule = vi.fn();
    scheduleProcessing("org", [], { schedule });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("agenda UNA tarea con todos los ids (sin duplicados) y las corre con las deps dadas", async () => {
    withOwnerMock.mockImplementation(async (_org: string, fn: (tx: unknown) => unknown) =>
      fn({
        signal: {
          findMany: async () => [
            { id: "x", domain: "a.test" },
            { id: "y", domain: "b.test" },
          ],
        },
      }),
    );
    const tasks: Array<() => Promise<void>> = [];
    const processed: string[] = [];
    scheduleProcessing("org", ["x", "y", "x"], {
      schedule: (task) => tasks.push(task),
      deps: { process: async (id) => void processed.push(id), claim: async () => true, release: async () => {} },
    });
    expect(tasks).toHaveLength(1);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await tasks[0]();
    expect(processed.sort()).toEqual(["x", "y"]);
  });

  it("si la lectura falla, la tarea no lanza (queda pending para el cron)", async () => {
    withOwnerMock.mockRejectedValue(new Error("db caída"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tasks: Array<() => Promise<void>> = [];
    scheduleProcessing("org", ["x"], { schedule: (task) => tasks.push(task) });
    await expect(tasks[0]()).resolves.toBeUndefined();
  });
});

describe("scheduleProcessing: reencadenado", () => {
  /** 5 señales, concurrencia 1, presupuesto para ~2: el resto queda sin arrancar. */
  async function run(over: { fail?: boolean; depth?: number; ids?: string[] } = {}) {
    const ids = over.ids ?? ["a", "b", "c", "d", "e"];
    withOwnerMock.mockImplementation(async (_org: string, fn: (tx: unknown) => unknown) =>
      fn({ signal: { findMany: async () => ids.map((id) => ({ id, domain: `${id}.test` })) } }),
    );
    let clock = 0;
    const chain = vi.fn(async () => {});
    const tasks: Array<() => Promise<void>> = [];
    scheduleProcessing("org", ids, {
      schedule: (task) => tasks.push(task),
      chain,
      chainDepth: over.depth ?? 0,
      concurrency: 1,
      budgetMs: 100,
      minStartMs: 40,
      startedAt: 0,
      deps: {
        now: () => clock,
        process: async () => {
          clock += 30;
          if (over.fail) throw new Error("boom");
        },
        claim: async () => true,
        release: async () => {},
      },
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await tasks[0]();
    return chain;
  }

  it("reencadena con depth+1 si quedaron pendientes y hubo progreso", async () => {
    const chain = await run();
    expect(chain).toHaveBeenCalledExactlyOnceWith("org", 1);
  });

  it("no reencadena si todo cupo en el presupuesto", async () => {
    const chain = await run({ ids: ["a", "b"] });
    expect(chain).not.toHaveBeenCalled();
  });

  it("no reencadena si no se procesó ninguna señal (todo falla)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const chain = await run({ fail: true });
    expect(chain).not.toHaveBeenCalled();
  });

  it("no reencadena al llegar a la profundidad máxima", async () => {
    const chain = await run({ depth: MAX_CHAIN_DEPTH });
    expect(chain).not.toHaveBeenCalled();
    const ok = await run({ depth: MAX_CHAIN_DEPTH - 1 });
    expect(ok).toHaveBeenCalledWith("org", MAX_CHAIN_DEPTH);
  });
});

describe("pendingClaimableWhere", () => {
  it("solo pending, con fetchedAt nulo o vencido", () => {
    const where = pendingClaimableWhere(1_000_000, 60_000);
    expect(where.fetchStatus).toBe("pending");
    expect(where.OR).toEqual([{ fetchedAt: null }, { fetchedAt: { lt: new Date(940_000) } }]);
  });
});
