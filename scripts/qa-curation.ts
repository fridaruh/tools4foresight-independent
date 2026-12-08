/**
 * QA de la curaduría automática con Jev (src/lib/jev.ts + src/lib/curation.ts +
 * src/lib/jobs/curate.ts + la etapa final de processSingleItem).
 *
 *   npm run qa:curation
 *
 * SIN red hacia afuera: Jev se reemplaza por un `fetch` falso inyectado en
 * `createJevClient({ env, fetch, sleep })`, así que se ejercita el cliente real
 * (armado del body, reintentos, parseo, usage) sin salir a TypeSafe. Sí usa la base
 * (DATABASE_URL), como todo `npm run qa`.
 *
 * Dos organizaciones: A con enfoque, B sin enfoque. Comprueba:
 *   1. publish con confianza >= umbral → publicada, curationSource 'jev', graph_dirty_at.
 *   2. publish bajo el umbral y discard → descartadas (enrich_discarded, discarded_at, 'jev').
 *   3. 503 y luego OK → publicada; 2 eventos de telemetría (error + ok).
 *   4. telemetría: provider typesafe, operation jev, modelo de la respuesta, tokens
 *      de `usage`, signal_id y job_run_id.
 *   5. decisión manual: no se evalúa (ni en el job ni tras una carrera con el humano).
 *   6. sin analizar (sin impacto) → no se evalúa.
 *   7. el enfoque de A llega al state (organizationFocus + pregunta focusFit); B no lo lleva.
 *   8. sin TYPESAFE_API_KEY → queda pendiente (job y curateSignal), sin llamadas.
 *   9. una segunda corrida no reevalúa lo ya decidido.
 *  10. aislamiento: correr A no toca señales de B; B no ve la telemetría de A.
 *  11. processSingleItem con Jev inyectado publica una señal ya analizada.
 *  12. manualCurationPatch: publicar saca de descartados; descartar despublica.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { withOwner } from "../src/lib/tenant-db";
import { createJevClient, CONFIDENCE_THRESHOLD, type JevState } from "../src/lib/jev";
import { curateLoaded, curateSignal, CURATION_SELECT, manualCurationPatch } from "../src/lib/curation";
import { makeRunCurate } from "../src/lib/jobs/curate";
import { processSingleItem } from "../src/lib/jobs/process-item";
import type { JobContext } from "../src/lib/jobs/types";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const FOCUS = "Futuro del trabajo y la educación en América Latina";
const MODEL_FROM_RESPONSE = "jev-1.13.0";

// --- Jev falso -------------------------------------------------------------------

type JevRequest = { model: string; state: JevState; questions: Record<string, unknown> };

/**
 * Responde según una marca en el título de la señal:
 *   QA-PUBLISH  → publish 0.92      QA-LOWCONF → publish 0.50 (bajo el umbral)
 *   QA-DISCARD  → discard 0.95      QA-RETRY   → 503 la primera vez, luego publish 0.80
 */
function makeFakeJev() {
  const requests: JevRequest[] = [];
  const retried = new Set<string>();
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as JevRequest;
    requests.push(body);
    const title = String(body.state.title ?? "");
    const answer = (choice: string, confidence: number) =>
      new Response(
        JSON.stringify({
          model: MODEL_FROM_RESPONSE,
          answers: {
            verdict: { choice, confidence },
            change: { score: 3 },
            novelty: { score: 2 },
            evidence: { score: 4 },
            impact: { score: 3 },
            ...(body.questions.focusFit ? { focusFit: { score: 4 } } : {}),
          },
          usage: { input_tokens: 1000, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    if (title.includes("QA-RETRY") && !retried.has(title)) {
      retried.add(title);
      return new Response("saturado", { status: 503 });
    }
    if (title.includes("QA-PUBLISH") || title.includes("QA-RETRY")) return answer("publish", 0.92);
    if (title.includes("QA-LOWCONF")) return answer("publish", 0.5);
    if (title.includes("QA-DISCARD")) return answer("discard", 0.95);
    return answer("discard", 0.99);
  }) as typeof fetch;
  const client = createJevClient({
    env: { TYPESAFE_API_KEY: "qa-key" },
    fetch: fakeFetch,
    sleep: async () => {},
  });
  const titles = () => requests.map((r) => String(r.state.title ?? ""));
  return { client, requests, titles };
}

function makeCtx(ownerId: string, budgetMs = 120_000): JobContext {
  return { ownerId, budgetMs, startedAt: Date.now(), runId: randomUUID(), trigger: "manual" };
}

type Over = {
  title: string;
  analyzed?: boolean;
  curationSource?: "jev" | "manual" | null;
  publishStatus?: "pending" | "published";
};

/** Señal ya analizada (categoría + impacto + por qué importa + tldr + PESTEL) salvo `analyzed: false`. */
async function signal(orgId: string, over: Over) {
  const id = randomUUID();
  const analyzed = over.analyzed ?? true;
  await withOwner(orgId, (tx) =>
    tx.signal.create({
      data: {
        id,
        ownerId: orgId,
        url: `https://qa.example.com/curation/${id}`,
        domain: "qa.example.com",
        source: "single",
        title: `${over.title} ${id.slice(0, 6)}`,
        description: "Descripción QA",
        bodyText: "Cuerpo del artículo de prueba. ".repeat(20),
        fetchStatus: "success",
        category: "Tecnología",
        pestel: ["technological"],
        tldr: "TL;DR QA",
        impact: analyzed ? "Impacto QA" : null,
        whyMatters: analyzed ? "Por qué importa QA" : null,
        publishStatus: over.publishStatus ?? "pending",
        curationSource: over.curationSource ?? null,
      },
    }),
  );
  return id;
}

async function read(orgId: string, id: string) {
  return withOwner(orgId, (tx) =>
    tx.signal.findFirst({
      where: { id, ownerId: orgId },
      select: {
        publishStatus: true,
        publishedAt: true,
        enrichDiscarded: true,
        discardedAt: true,
        curationSource: true,
        curatedAt: true,
        curationDetail: true,
      },
    }),
  );
}

async function events(orgId: string, signalId: string) {
  return withOwner(orgId, (tx) =>
    tx.usageEvent.findMany({ where: { ownerId: orgId, signalId }, orderBy: { createdAt: "asc" } }),
  );
}

async function main() {
  const fx = new QaFixtures("curation");
  try {
    const a = (await fx.createOrg("a", { focus: FOCUS })).orgId;
    const b = (await fx.createOrg("b")).orgId;
    const jev = makeFakeJev();

    const pub = await signal(a, { title: "QA-PUBLISH" });
    const low = await signal(a, { title: "QA-LOWCONF" });
    const disc = await signal(a, { title: "QA-DISCARD" });
    const retry = await signal(a, { title: "QA-RETRY" });
    const manual = await signal(a, { title: "QA-PUBLISH-MANUAL", curationSource: "manual" });
    const raw = await signal(a, { title: "QA-PUBLISH-SINANALISIS", analyzed: false });
    const bPub = await signal(b, { title: "QA-PUBLISH-B" });

    await withOwner(a, (tx) => tx.userQuota.updateMany({ where: { ownerId: a }, data: { graphDirtyAt: null } }));

    // --- 8a. Sin key: el job no llama a nadie y todo queda pendiente.
    const noKey = createJevClient({ env: {} });
    const noKeyRun = await makeRunCurate(noKey)(makeCtx(a));
    check("sin key: job ok, 0 procesadas, remaining > 0", noKeyRun.ok && noKeyRun.processed === 0 && noKeyRun.remaining >= 4, JSON.stringify(noKeyRun));
    const noKeyOne = await curateSignal(a, pub, { jev: noKey });
    check("sin key: curateSignal → skipped missing_key", noKeyOne.status === "skipped" && noKeyOne.reason === "missing_key", JSON.stringify(noKeyOne));
    const pubBefore = await read(a, pub);
    check("sin key: la señal sigue pendiente y sin decisión", pubBefore?.publishStatus === "pending" && !pubBefore.enrichDiscarded && pubBefore.curationSource === null);
    check("sin key: ninguna llamada a Jev", jev.requests.length === 0);

    // --- 1-7. Corrida de A.
    const ctxA = makeCtx(a);
    const runA = await makeRunCurate(jev.client)(ctxA);
    check("job A ok", runA.ok === true, JSON.stringify(runA));
    check("job A: 4 decididas (2 publicadas, 2 descartadas)", runA.details?.published === 2 && runA.details?.discarded === 2, JSON.stringify(runA.details));

    const p = await read(a, pub);
    check("publish ≥ umbral → publicada por jev", p?.publishStatus === "published" && !!p.publishedAt && p.curationSource === "jev" && !!p.curatedAt && !p.enrichDiscarded && p.discardedAt === null, JSON.stringify(p));
    const pd = p?.curationDetail as Record<string, unknown> | null;
    check("curation_detail guarda choice/confianza/modelo/umbral", pd?.choice === "publish" && pd?.confidence === 0.92 && pd?.model === MODEL_FROM_RESPONSE && pd?.threshold === CONFIDENCE_THRESHOLD, JSON.stringify(pd));
    const quotaA = await withOwner(a, (tx) => tx.userQuota.findUnique({ where: { ownerId: a }, select: { graphDirtyAt: true } }));
    check("publicar marca graph_dirty_at", !!quotaA?.graphDirtyAt);

    for (const [name, id] of [["publish bajo el umbral", low], ["discard", disc]] as const) {
      const r = await read(a, id);
      check(`${name} → descartada por jev con discarded_at`, r?.publishStatus === "pending" && r.enrichDiscarded === true && !!r.discardedAt && r.curationSource === "jev", JSON.stringify(r));
    }
    const rr = await read(a, retry);
    check("503 y reintento → publicada", rr?.publishStatus === "published" && rr.curationSource === "jev");

    const m = await read(a, manual);
    check("decisión manual: no se evalúa ni se toca", m?.publishStatus === "pending" && m.curationSource === "manual" && !jev.titles().some((t) => t.includes("QA-PUBLISH-MANUAL")));
    const r0 = await read(a, raw);
    check("sin analizar: no se evalúa", r0?.curationSource === null && !jev.titles().some((t) => t.includes("SINANALISIS")));

    // --- 7. Enfoque en el state.
    const aRequests = jev.requests.filter((r) => !String(r.state.title).includes("-B"));
    check("enfoque de A en el state", aRequests.length > 0 && aRequests.every((r) => r.state.organizationFocus === FOCUS), JSON.stringify(aRequests[0]?.state).slice(0, 300));
    check("con enfoque se pregunta focusFit", aRequests.every((r) => "focusFit" in r.questions));
    check("el state lleva el análisis (tldr, impact, whyItMatters) y el modelo fijado", aRequests.every((r) => r.state.impact === "Impacto QA" && r.state.whyItMatters === "Por qué importa QA" && r.model === "jev-1.13.0"));

    // --- 4. Telemetría.
    const evPub = await events(a, pub);
    const e = evPub[0];
    check("telemetría: 1 evento para la publicada", evPub.length === 1, String(evPub.length));
    check(
      "telemetría: typesafe/jev/modelo/tokens/signal_id/job_run_id",
      !!e && e.provider === "typesafe" && e.operation === "jev" && e.model === MODEL_FROM_RESPONSE && e.tokensIn === 1000 && e.tokensOut === 3 && e.signalId === pub && e.jobRunId === ctxA.runId && e.status === "ok",
      JSON.stringify(e),
    );
    const evRetry = await events(a, retry);
    check("telemetría: el reintento deja 2 eventos (error + ok)", evRetry.length === 2 && evRetry.filter((x) => x.status === "error").length === 1 && evRetry.filter((x) => x.status === "ok").length === 1, JSON.stringify(evRetry.map((x) => x.status)));

    // --- 10. Aislamiento.
    const bBefore = await read(b, bPub);
    check("aislamiento: correr A no toca señales de B", bBefore?.publishStatus === "pending" && bBefore.curationSource === null);
    const bSeesA = await events(b, pub);
    check("aislamiento: B no ve la telemetría de A", bSeesA.length === 0);
    const crossOne = await curateSignal(b, pub, { jev: jev.client });
    check("aislamiento: curateSignal(B, id de A) → not_found", crossOne.status === "skipped" && crossOne.reason === "not_found");

    const runB = await makeRunCurate(jev.client)(makeCtx(b));
    const bAfter = await read(b, bPub);
    check("job B publica lo suyo", runB.ok && bAfter?.publishStatus === "published" && bAfter.curationSource === "jev", JSON.stringify(runB));
    const bReq = jev.requests.find((r) => String(r.state.title).includes("QA-PUBLISH-B"));
    check("B sin enfoque: sin organizationFocus ni focusFit", !!bReq && !("organizationFocus" in bReq.state) && !("focusFit" in bReq.questions));

    // --- 9. Segunda corrida: nada que reevaluar.
    const before = jev.requests.length;
    const again = await makeRunCurate(jev.client)(makeCtx(a));
    check("segunda corrida: 0 llamadas, 0 procesadas", jev.requests.length === before && again.processed === 0, JSON.stringify(again));

    // --- 5b. Carrera: el humano decide mientras Jev piensa → gana el humano.
    const race = await signal(a, { title: "QA-PUBLISH-RACE" });
    const loaded = await withOwner(a, (tx) => tx.signal.findFirstOrThrow({ where: { id: race, ownerId: a }, select: CURATION_SELECT }));
    const patch = manualCurationPatch({ enrichDiscarded: true }, { publishStatus: "pending" });
    if (patch.ok) await withOwner(a, (tx) => tx.signal.updateMany({ where: { id: race, ownerId: a }, data: patch.data }));
    const config = jev.client.config()!;
    const raced = await curateLoaded(a, loaded, { client: jev.client, config, focus: FOCUS });
    const rc = await read(a, race);
    check("carrera: Jev no pisa la decisión manual", raced.status === "skipped" && rc?.curationSource === "manual" && rc.enrichDiscarded && rc.publishStatus === "pending", JSON.stringify({ raced, rc }));

    // --- 12. Decisiones manuales.
    const lowPatch = manualCurationPatch({ publishStatus: "published" }, { publishStatus: "pending" });
    if (lowPatch.ok) await withOwner(a, (tx) => tx.signal.updateMany({ where: { id: low, ownerId: a }, data: lowPatch.data }));
    const lowAfter = await read(a, low);
    check("manual: publicar una descartada la saca de descartados", lowAfter?.publishStatus === "published" && !lowAfter.enrichDiscarded && lowAfter.discardedAt === null && lowAfter.curationSource === "manual");
    const unpub = manualCurationPatch({ enrichDiscarded: true }, { publishStatus: "published" });
    check("manual: descartar una publicada la despublica y ensucia el grafo", unpub.ok && unpub.data.publishStatus === "pending" && unpub.data.publishedAt === null && unpub.graphDirty);
    check("manual: publicar y descartar a la vez → error", !manualCurationPatch({ publishStatus: "published", enrichDiscarded: true }, { publishStatus: "pending" }).ok);

    // --- 11. processSingleItem con Jev inyectado (todo lo demás ya está hecho: sin LLM).
    const viaItem = await signal(a, { title: "QA-PUBLISH-PROCESS" });
    const processed = await processSingleItem(a, viaItem, { jev: jev.client });
    check("processSingleItem: Jev decide al final", processed.ok === true && "curation" in processed && processed.curation === "published", JSON.stringify(processed).slice(0, 300));
    const noKeyItem = await signal(a, { title: "QA-PUBLISH-PROCESS-NOKEY" });
    const processedNoKey = await processSingleItem(a, noKeyItem, { jev: noKey });
    const nk = await read(a, noKeyItem);
    check("processSingleItem sin key: queda pendiente, sin error", processedNoKey.ok === true && "curation" in processedNoKey && processedNoKey.curation === "skipped" && nk?.publishStatus === "pending" && !nk.enrichDiscarded && nk.curationSource === null && !("errors" in processedNoKey));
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
