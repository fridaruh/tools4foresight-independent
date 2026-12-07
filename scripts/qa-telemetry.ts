/**
 * QA de telemetría (Fase 2).
 *
 *   npm run qa:telemetry
 *
 * Dos organizaciones. Registra eventos con `recordProviderCall` para A y verifica:
 * RLS (B no los ve), campos persistidos (incluido status 'error' y `kind` legado),
 * costo calculado por proveedor (cuenta manual), vigencia de tarifas por fecha, y
 * que `recordProviderCall` no lanza con un owner inexistente.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { withOwner } from "../src/lib/tenant-db";
import { recordProviderCall, recordProviderCalls, type ProviderCall } from "../src/lib/telemetry";
import { costUsd, priceFor, PRICES, type Price } from "../src/lib/pricing";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-9;

async function main() {
  const fx = new QaFixtures("telemetry");
  try {
    const { orgId: a } = await fx.createOrg("a");
    const { orgId: b } = await fx.createOrg("b");
    const signalId = randomUUID();
    const jobRunId = randomUUID();

    const base = { ownerId: a, latencyMs: 120, status: "ok" as const };
    const calls: ProviderCall[] = [
      { ...base, provider: "ollama", model: "gpt-oss:120b", operation: "analyze", signalId, jobRunId, tokensIn: 1000, tokensOut: 500 },
      { ...base, provider: "ollama", model: "gpt-oss:20b", operation: "tags", tokensIn: 2_000_000, tokensOut: 1_000_000 },
      { ...base, provider: "openai", model: "text-embedding-3-small", operation: "embed", tokensIn: 5_000_000, tokensOut: 0, units: 64 },
      { ...base, provider: "anthropic", model: "claude-opus-5", operation: "other", tokensIn: 1_000_000, tokensOut: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 },
      { ...base, provider: "typesafe", model: "jev-1.13.0", operation: "jev", tokensIn: 1_000_000, tokensOut: 0 },
    ];
    await recordProviderCalls(calls);
    await recordProviderCall({ ...base, provider: "ollama", model: "gpt-oss:120b", operation: "categorize", latencyMs: 9000, status: "error" });

    const rowsA = await withOwner(a, (tx) => tx.usageEvent.findMany({ where: { ownerId: a } }));
    check("se persistieron las 6 filas de A", rowsA.length === 6, `hay ${rowsA.length}`);

    const analyze = rowsA.find((r) => r.operation === "analyze");
    check(
      "campos persistidos (provider, model, signalId, jobRunId, tokens, latencia, status)",
      analyze?.provider === "ollama" &&
        analyze.model === "gpt-oss:120b" &&
        analyze.signalId === signalId &&
        analyze.jobRunId === jobRunId &&
        analyze.tokensIn === 1000 &&
        analyze.tokensOut === 500 &&
        analyze.latencyMs === 120 &&
        analyze.status === "ok" &&
        analyze.units === 1,
    );
    check("kind legado ollama_call", analyze?.kind === "ollama_call");
    const embed = rowsA.find((r) => r.operation === "embed");
    check("embed: kind openai_embed y units = lote", embed?.kind === "openai_embed" && embed.units === 64);
    const err = rowsA.find((r) => r.status === "error");
    check("status error persistido", err?.operation === "categorize" && err.latencyMs === 9000);
    const opus = rowsA.find((r) => r.provider === "anthropic");
    check("cache tokens persistidos", opus?.cacheReadTokens === 1_000_000 && opus.cacheWriteTokens === 1_000_000);

    const rowsB = await withOwner(b, (tx) => tx.usageEvent.findMany({ where: { signalId } }));
    check("RLS: B no ve los eventos de A", rowsB.length === 0, `B vio ${rowsB.length}`);
    const crossB = await withOwner(b, (tx) => tx.usageEvent.findMany({ where: { ownerId: a } }));
    check("RLS: B no ve filas pidiendo el ownerId de A", crossB.length === 0);

    // Costo: cuenta manual por proveedor.
    const costs = new Map(rowsA.filter((r) => r.status === "ok").map((r) => [r.provider + ":" + r.model, costUsd(r)]));
    check("costo ollama 120b = 1000*0.15/1e6 + 500*0.60/1e6", near(costs.get("ollama:gpt-oss:120b") ?? null, 0.00015 + 0.0003));
    check("costo ollama 20b = 2*0.07 + 1*0.30", near(costs.get("ollama:gpt-oss:20b") ?? null, 0.44));
    check("costo openai = 5*0.02", near(costs.get("openai:text-embedding-3-small") ?? null, 0.1));
    check("costo anthropic = 5+25+0.5+6.25", near(costs.get("anthropic:claude-opus-5") ?? null, 36.75));
    check("costo typesafe = 0.042", near(costs.get("typesafe:jev-1.13.0") ?? null, 0.042));
    check("modelo sin tarifa -> null", costUsd({ ...rowsA[0], model: "no-existe" }) === null);

    // Vigencia por fecha, con una tarifa ficticia futura.
    const future: Price = { ...PRICES[0], effectiveFrom: "2099-01-01", inputPerMTok: 99 };
    const table = [...PRICES, future];
    check("priceFor antes de la tarifa futura usa la vigente", priceFor("ollama", "gpt-oss:120b", new Date("2098-12-31T00:00:00Z"), table)?.inputPerMTok === 0.15);
    check("priceFor desde effectiveFrom usa la nueva", priceFor("ollama", "gpt-oss:120b", new Date("2099-01-01T00:00:00Z"), table)?.inputPerMTok === 99);
    check("priceFor antes de la primera tarifa -> null", priceFor("ollama", "gpt-oss:120b", new Date("2026-12-06T00:00:00Z")) === null);

    // Nunca lanza con owner inexistente (FK) ni con owner vacío.
    let threw = false;
    try {
      await recordProviderCall({ ...base, ownerId: randomUUID(), provider: "ollama", model: "gpt-oss:120b", operation: "other" });
      await recordProviderCall({ ...base, ownerId: "", provider: "ollama", model: "gpt-oss:120b", operation: "other" });
    } catch {
      threw = true;
    }
    check("recordProviderCall no lanza con owner inexistente", !threw);
  } finally {
    await fx.cleanup();
    await prisma.$disconnect();
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) fallaron.`);
    process.exit(1);
  }
  console.log("\nTodos los checks pasaron.");
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
