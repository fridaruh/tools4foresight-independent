/**
 * QA de los reportes de consumo (Fase 2): src/lib/telemetry-report.ts.
 *
 *   npm run qa:telemetry-report
 *
 * Inserta `usage_events` conocidos (con withOwner) en dos organizaciones, en enero
 * de 2027 (mes sin datos reales; las tarifas de pricing.ts rigen desde 2026-12-07),
 * y verifica totales, costo por proveedor/operación, señales procesadas/publicadas/
 * descartadas (por discarded_at), costo por señal publicada, top 10, tendencia 30d, eventos sin
 * tarifa, umbral y que una organización no contamine a otra.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { withOwner } from "../src/lib/tenant-db";
import { getOrgMonth, getPlatformMonth, parseMonth } from "../src/lib/telemetry-report";
import { ORG_MONTHLY_COST_ALERT_USD } from "../src/lib/telemetry-config";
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

const MONTH = "2027-01";
const at = (d: string, h = 12) => new Date(`${d}T${String(h).padStart(2, "0")}:00:00.000Z`);

type Ev = {
  provider: string;
  model: string;
  operation: string;
  signalId?: string;
  createdAt: Date;
  tokensIn?: number;
  tokensOut?: number;
  cacheReadTokens?: number;
  status?: string;
};

async function insert(orgId: string, evs: Ev[]) {
  await withOwner(orgId, (tx) =>
    tx.usageEvent.createMany({
      data: evs.map((e) => ({
        ownerId: orgId,
        kind: "qa_telemetry",
        units: 1,
        provider: e.provider,
        model: e.model,
        operation: e.operation,
        signalId: e.signalId ?? null,
        createdAt: e.createdAt,
        tokensIn: e.tokensIn ?? null,
        tokensOut: e.tokensOut ?? null,
        cacheReadTokens: e.cacheReadTokens ?? null,
        status: e.status ?? "ok",
      })),
    }),
  );
}

async function item(orgId: string, over: { published?: Date; discarded?: boolean; discardedAt?: Date | null }) {
  const id = randomUUID();
  await withOwner(orgId, (tx) =>
    tx.signal.create({
      data: {
        id,
        ownerId: orgId,
        url: `https://qa.example.com/x/${id}`,
        domain: "qa.example.com",
        source: "single",
        title: `Título QA ${id.slice(0, 6)}`,
        addedAt: at("2027-01-01"),
        publishStatus: over.published ? "published" : "pending",
        publishedAt: over.published ?? null,
        enrichDiscarded: over.discarded ?? false,
        discardedAt: over.discardedAt ?? null,
      },
    }),
  );
  return id;
}

async function main() {
  const fx = new QaFixtures("telemetry");
  try {
    const a = await fx.createOrg("a");
    const b = await fx.createOrg("b");

    const s1 = await item(a.orgId, { published: at("2027-01-08") });
    const s2 = await item(a.orgId, { discarded: true, discardedAt: at("2027-01-07") });
    // Descartadas que NO cuentan en enero: una de febrero, una sin fecha (descarte
    // anterior a la migración `_curation`) y una con fecha en enero pero ya
    // restaurada (enrich_discarded = false). Ninguna tiene eventos.
    await item(a.orgId, { discarded: true, discardedAt: at("2027-02-03") });
    await item(a.orgId, { discarded: true, discardedAt: null });
    await item(a.orgId, { discarded: false, discardedAt: at("2027-01-09") });
    // Descartada en enero SIN eventos de consumo: cuenta igual (ya no depende de "procesadas").
    await item(a.orgId, { discarded: true, discardedAt: at("2027-01-31", 23) });
    const s3 = randomUUID(); // señal borrada: eventos sin fila
    const s4 = await item(b.orgId, { published: at("2027-01-16") });

    await insert(a.orgId, [
      // 100k in * 5 + 20k out * 25 + 200k cache read * 0.5 (por millón) = 0.5 + 0.5 + 0.1
      { provider: "anthropic", model: "claude-opus-5", operation: "analyze", signalId: s1, createdAt: at("2027-01-05"), tokensIn: 100_000, tokensOut: 20_000, cacheReadTokens: 200_000 },
      // 1M in * 0.07 + 1M out * 0.3
      { provider: "ollama", model: "gpt-oss:20b", operation: "categorize", signalId: s1, createdAt: at("2027-01-06"), tokensIn: 1_000_000, tokensOut: 1_000_000 },
      { provider: "openai", model: "text-embedding-3-small", operation: "embed", signalId: s2, createdAt: at("2027-01-06"), tokensIn: 1_000_000 },
      { provider: "anthropic", model: "claude-opus-5", operation: "analyze", signalId: s3, createdAt: at("2027-01-10"), status: "error" },
      // modelo sin tarifa: no entra al costo, va a "sin tarifa"
      { provider: "ollama", model: "qa-modelo-sin-tarifa", operation: "other", createdAt: at("2027-01-10"), tokensIn: 500, tokensOut: 100 },
      // fuera del mes (31 dic): entra a la tendencia de 30 días, NO a los totales del mes
      { provider: "ollama", model: "gpt-oss:20b", operation: "categorize", signalId: s1, createdAt: at("2026-12-31", 23), tokensIn: 1_000_000 },
    ]);
    await insert(b.orgId, [
      // 3M out * 25 por millón = 75 > umbral
      { provider: "anthropic", model: "claude-opus-5", operation: "pestel", signalId: s4, createdAt: at("2027-01-15"), tokensOut: 3_000_000 },
    ]);

    const now = at("2027-01-20");
    const ra = await getOrgMonth(a.orgId, MONTH, now);
    const rb = await getOrgMonth(b.orgId, MONTH, now);

    // --- Totales y desgloses (org A)
    check("A: costo del mes = 1.49", near(ra.costUsd, 1.49), String(ra.costUsd));
    check("A: llamadas 5 y errores 1 (el evento de diciembre no cuenta)", ra.calls === 5 && ra.errors === 1, `${ra.calls}/${ra.errors}`);
    check("A: tokens in/out del mes", ra.tokensIn === 2_100_500 && ra.tokensOut === 1_020_100, `${ra.tokensIn}/${ra.tokensOut}`);
    check("A: caché leída 200k", ra.cacheReadTokens === 200_000);
    const prov = Object.fromEntries(ra.byProvider.map((p) => [p.provider, p.cost]));
    check("A: por proveedor anthropic 1.10 / ollama 0.37 / openai 0.02", near(prov.anthropic, 1.1) && near(prov.ollama, 0.37) && near(prov.openai, 0.02), JSON.stringify(prov));
    const ops = Object.fromEntries(ra.byOperation.map((p) => [p.operation, p.cost]));
    check("A: por operación analyze 1.10 / categorize 0.37 / embed 0.02 / other 0", near(ops.analyze, 1.1) && near(ops.categorize, 0.37) && near(ops.embed, 0.02) && near(ops.other, 0), JSON.stringify(ops));
    check("A: el mayor proveedor va primero", ra.byProvider[0].provider === "anthropic");

    // --- Sin tarifa
    check("A: evento sin tarifa aparte (1 llamada, 500/100 tokens)", ra.untariffed.calls === 1 && ra.untariffed.tokensIn === 500 && ra.untariffed.tokensOut === 100 && ra.untariffed.by[0]?.model === "qa-modelo-sin-tarifa", JSON.stringify(ra.untariffed));

    // --- Señales
    check("A: señales procesadas = 3 (distinct signal_id del mes)", ra.signalsProcessed === 3, String(ra.signalsProcessed));
    check("A: publicadas en el mes = 1", ra.signalsPublished === 1, String(ra.signalsPublished));
    check("A: descartadas en enero = 2 (por discarded_at; no cuentan feb, sin fecha ni restauradas)", ra.signalsDiscarded === 2, String(ra.signalsDiscarded));
    check("A: procesadas sin publicar = 2 (s1 sí está publicada)", ra.signalsNotPublished === 2, String(ra.signalsNotPublished));
    check("A: costo por señal publicada = 1.49 / 1", near(ra.costPerPublishedUsd, 1.49), String(ra.costPerPublishedUsd));

    // --- Top 10
    check("A: top ordenado por costo (s1 1.47, s2 0.02, s3 0)", ra.topSignals.map((s) => s.signalId).join() === [s1, s2, s3].join() && near(ra.topSignals[0].costUsd, 1.47), JSON.stringify(ra.topSignals.map((s) => [s.signalId.slice(0, 4), s.costUsd])));
    check("A: s1 trae título y dominio; s3 marcada como borrada", !ra.topSignals[0].deleted && !!ra.topSignals[0].title && ra.topSignals[0].domain === "qa.example.com" && ra.topSignals[2].deleted && ra.topSignals[2].title === null);
    check("A: s1 cuenta 2 llamadas", ra.topSignals[0].calls === 2);

    // --- Tendencia
    check("A: tendencia de 30 días sin huecos", ra.trend.length === 30 && ra.trend[29].day === "2027-01-20" && ra.trend[0].day === "2026-12-22");
    const tr = Object.fromEntries(ra.trend.map((t) => [t.day, t.costUsd]));
    check("A: tendencia por día (01-05 1.10, 01-06 0.39, 12-31 0.07)", near(tr["2027-01-05"], 1.1) && near(tr["2027-01-06"], 0.39) && near(tr["2026-12-31"], 0.07), JSON.stringify(tr));

    // --- Umbral
    check("umbral: A (1.49) no supera", ra.overAlert === false);
    check(`umbral: B (75) supera ${ORG_MONTHLY_COST_ALERT_USD}`, near(rb.costUsd, 75) && rb.overAlert === true, String(rb.costUsd));

    // --- Aislamiento
    check("B no contamina a A: B solo ve lo suyo", rb.calls === 1 && rb.signalsProcessed === 1 && rb.topSignals.length === 1 && rb.topSignals[0].signalId === s4 && rb.byProvider.length === 1);
    check("B: costo por publicada = 75", near(rb.costPerPublishedUsd, 75));
    check("A no ve la señal de B", !ra.topSignals.some((s) => s.signalId === s4));
    const empty = await getOrgMonth(a.orgId, "2027-02", now);
    check("mes sin eventos: costo 0 y costo por publicada null", empty.costUsd === 0 && empty.costPerPublishedUsd === null && empty.topSignals.length === 0);
    check("febrero: 1 descartada (por discarded_at, aunque no haya eventos)", empty.signalsDiscarded === 1, String(empty.signalsDiscarded));
    check("B: 0 descartadas (no ve las de A)", rb.signalsDiscarded === 0, String(rb.signalsDiscarded));

    // --- Plataforma
    const pm = await getPlatformMonth(MONTH);
    const oa = pm.orgs.find((o) => o.orgId === a.orgId);
    const ob = pm.orgs.find((o) => o.orgId === b.orgId);
    check("plataforma: ranking incluye A y B con su costo", !!oa && !!ob && near(oa.costUsd, 1.49) && near(ob.costUsd, 75));
    check("plataforma: B antes que A", pm.orgs.findIndex((o) => o.orgId === b.orgId) < pm.orgs.findIndex((o) => o.orgId === a.orgId));
    check("plataforma: overAlert solo en B", ob?.overAlert === true && oa?.overAlert === false);
    check("plataforma: señales procesadas por org", oa?.signalsProcessed === 3 && ob?.signalsProcessed === 1);
    check("plataforma: tokens por org", oa?.tokensIn === 2_100_500 && ob?.tokensOut === 3_000_000);
    check("plataforma: total >= 76.49 y sin tarifa incluye el modelo QA", pm.totalCostUsd >= 76.49 - 1e-9 && pm.untariffed.by.some((e) => e.model === "qa-modelo-sin-tarifa"));
    const pAnth = pm.byProvider.find((p) => p.provider === "anthropic");
    check("plataforma: proveedor anthropic >= 76.10", !!pAnth && pAnth.cost >= 76.1 - 1e-9);

    // --- Validación de mes
    let threw = false;
    try {
      parseMonth("2027-13");
    } catch {
      threw = true;
    }
    check("parseMonth rechaza meses inválidos", threw);
  } finally {
    await fx.cleanup();
  }
  console.log(failures === 0 ? "\nTodo verde" : `\n${failures} fallo(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
