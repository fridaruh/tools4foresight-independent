/**
 * QA del pipeline de contenido (librería src/lib/content integrada a los jobs).
 *
 *   npm run qa:content
 *
 * SIN red hacia afuera: `retrieveContent` se reemplaza por un mock (inyectado con
 * `makeRunFetch(retriever)` y `processSingleItem(..., { retriever })`) y Ollama por
 * un servidor HTTP local, igual que en qa:jobs. Sí usa la base (DATABASE_URL), como
 * todo `npm run qa`.
 *
 * Dos organizaciones A y B. Comprueba:
 *   1. Señal con contenido → title/description/imageUrl/articlePublishedAt/bodyText
 *      llenos y fetchStatus success.
 *   2. Señal irrecuperable (la cadena entera falló) → BORRADA: no aparece ni con
 *      withOwner(A) ni con el bypass de plataforma.
 *   3. Telemetría: un usage_event por intento que salió a la red, con signal_id y
 *      job_run_id, provider fetch/jina y operation fetch; los `skipped` no se
 *      registran; los eventos de la señal borrada sobreviven.
 *   4. Presupuesto agotado → la señal se queda `pending` (no se borra).
 *      Sin JINA_API_KEY (Jina skipped) → `failed`, no se borra.
 *   5. Señales ya procesadas (success sin bodyText, como las 749 de prod) no se tocan.
 *   6. Aislamiento: el job de A no lee ni toca las señales de B (misma URL que la
 *      irrecuperable de A), y B no ve la telemetría de A. processSingleItem(B, id de A)
 *      → "No encontrado".
 *   7. processSingleItem: irrecuperable → { ok:false, deleted:true } sin ninguna
 *      llamada al modelo; con contenido → el prompt del TL;DR lleva el bodyText.
 */
import "dotenv/config";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { withOwner, withPlatformBypass } from "../src/lib/tenant-db";
import { makeRunFetch } from "../src/lib/jobs/fetch-content";
import { processSingleItem } from "../src/lib/jobs/process-item";
import type { JobContext } from "../src/lib/jobs/types";
import type { Attempt, ContentResult } from "../src/lib/content";
import type { ContentRetriever } from "../src/lib/signal-content";
import { QaFixtures } from "./qa-helpers/orgs";
import { createJevClient } from "../src/lib/jev";

// Sin Jev: este QA es del contenido; la curaduría tiene el suyo (qa:curation). Un
// cliente sin key deja las señales pendientes y no sale a la red aunque el .env la tenga.
const noJev = createJevClient({ env: {} });

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// --- Mock de retrieveContent ----------------------------------------------------

const BODY = `Primer párrafo del artículo de prueba sobre regulación de IA en la Unión Europea.\n\n${"Detalle del artículo. ".repeat(60)}MARCA-QA-CUERPO`;

const ok = (url: string): ContentResult => ({
  ok: true,
  via: "jina",
  finalUrl: url,
  title: "Título recuperado",
  description: "Descripción recuperada",
  imageUrl: "https://img.example.test/a.png",
  articlePublishedAt: new Date("2026-11-30T10:00:00Z"),
  bodyText: BODY,
  contentType: "html",
  attempts: [
    { via: "direct", status: "blocked", httpStatus: 403, latencyMs: 120 },
    { via: "wayback", status: "no_snapshot", httpStatus: 200, latencyMs: 300 },
    { via: "jina", status: "ok", httpStatus: 200, latencyMs: 900, tokens: 1234, chars: BODY.length },
  ],
});

const allFailed: Attempt[] = [
  { via: "direct", status: "not_found", httpStatus: 404, latencyMs: 80 },
  { via: "wayback", status: "no_snapshot", httpStatus: 200, latencyMs: 200 },
  { via: "jina", status: "not_found", httpStatus: 200, latencyMs: 700, tokens: 15 },
];

function makeRetriever(): { retriever: ContentRetriever; calls: string[] } {
  const calls: string[] = [];
  const retriever: ContentRetriever = async (url) => {
    calls.push(url);
    if (url.includes("/ok/")) return ok(url);
    if (url.includes("/dead/")) return { ok: false, reason: "all_failed (último: jina=not_found)", attempts: allFailed };
    if (url.includes("/slow/")) {
      return {
        ok: false,
        reason: "all_failed (último: wayback=timeout)",
        attempts: [
          { via: "direct", status: "timeout", latencyMs: 10_000 },
          { via: "wayback", status: "timeout", latencyMs: 15_000 },
          { via: "jina", status: "skipped", latencyMs: 0, detail: "budget_exhausted" },
        ],
      };
    }
    if (url.includes("/nokey/")) {
      return {
        ok: false,
        reason: "all_failed (último: wayback=no_snapshot)",
        attempts: [
          { via: "direct", status: "blocked", httpStatus: 403, latencyMs: 50 },
          { via: "wayback", status: "no_snapshot", latencyMs: 60 },
          { via: "jina", status: "skipped", latencyMs: 0, detail: "sin JINA_API_KEY" },
        ],
      };
    }
    throw new Error(`mock: URL inesperada ${url}`);
  };
  return { retriever, calls };
}

// --- Mock de Ollama (mismo contrato que qa:jobs) --------------------------------

type OllamaChatBody = { format?: unknown; messages?: Array<{ role: string; content: string }> };

function startMockOllama(): Promise<{ port: number; prompts: string[]; close: () => Promise<void> }> {
  const prompts: string[] = [];
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = (raw ? JSON.parse(raw) : {}) as OllamaChatBody;
        const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
        prompts.push(user);
        let content: string;
        if (body.format) {
          const indices = [...user.matchAll(/index:\s*(\d+)/g)].map((m) => Number(m[1]));
          content = JSON.stringify(
            indices.map((index) => ({
              index, category: "Otros", confidence: 0.9, reasoning: "qa", isNewCategory: false,
              pestel: ["technological"],
            })),
          );
        } else {
          content = "Texto de prueba del mock de Ollama.";
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: { content } }));
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ port, prompts, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

// --- Fixtures -------------------------------------------------------------------

async function makeSignal(
  ownerId: string,
  path: string,
  extra: { fetchStatus?: string; title?: string } = {},
): Promise<{ id: string; url: string }> {
  const url = `https://qa-content.example.test/${path}/${randomUUID()}`;
  return withOwner(ownerId, (tx) =>
    tx.signal.create({
      data: {
        ownerId,
        url,
        domain: "qa-content.example.test",
        source: "single",
        fetchStatus: extra.fetchStatus ?? "pending",
        title: extra.title ?? null,
      },
      select: { id: true, url: true },
    }),
  );
}

function makeCtx(ownerId: string, budgetMs = 50_000): JobContext {
  return { ownerId, budgetMs, startedAt: Date.now(), runId: randomUUID(), trigger: "manual" };
}

// --- Main -----------------------------------------------------------------------

async function main() {
  const ollama = await startMockOllama();
  process.env.OLLAMA_API_KEY = "qa-mock-key";
  process.env.OLLAMA_HOST = `http://127.0.0.1:${ollama.port}`;

  const fx = new QaFixtures("content");
  try {
    const a = (await fx.createOrg("a")).orgId;
    const b = (await fx.createOrg("b")).orgId;

    const good = await makeSignal(a, "ok");
    const dead = await makeSignal(a, "dead");
    const slow = await makeSignal(a, "slow");
    const nokey = await makeSignal(a, "nokey");
    // Como las 749 de prod: ya procesada, sin bodyText. El job no debe ni pedirla.
    const legacy = await makeSignal(a, "ok", { fetchStatus: "success", title: "Título viejo" });
    // B tiene una señal pendiente irrecuperable: el job de A no debe tocarla.
    const deadB = await makeSignal(b, "dead");

    const { retriever, calls } = makeRetriever();
    const ctx = makeCtx(a);
    const result = await makeRunFetch(retriever)(ctx);

    check("runFetch(A) ok", result.ok === true, JSON.stringify(result));
    check(
      "el job solo pidió las 4 pendientes de A (ni la ya procesada ni la de B)",
      calls.length === 4 && !calls.includes(legacy.url) && !calls.includes(deadB.url),
      JSON.stringify(calls),
    );
    check(
      "details: 1 success, 1 deleted, 1 failed, 1 retryLater",
      JSON.stringify(result.details) ===
        JSON.stringify({ success: 1, deleted: 1, failed: 1, retryLater: 1, notStarted: 0 }),
      JSON.stringify(result.details),
    );

    // 1. Contenido guardado.
    const g = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: good.id, ownerId: a } }));
    check(
      "señal con contenido: title/description/imageUrl/articlePublishedAt llenos",
      g?.title === "Título recuperado" &&
        g.description === "Descripción recuperada" &&
        g.imageUrl === "https://img.example.test/a.png" &&
        g.articlePublishedAt?.toISOString() === "2026-11-30T10:00:00.000Z",
      JSON.stringify(g && { title: g.title, description: g.description }),
    );
    check("señal con contenido: bodyText guardado completo", g?.bodyText === BODY);
    check("señal con contenido: fetchStatus success y fetchedAt", g?.fetchStatus === "success" && g.fetchedAt !== null);
    check("la URL (identidad) no cambió", g?.url === good.url);

    // 2. Irrecuperable → borrada.
    const deadSeen = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: dead.id, ownerId: a } }));
    check("irrecuperable: no aparece con withOwner(A)", deadSeen === null);
    const deadBypass = await withPlatformBypass((tx) => tx.signal.count({ where: { id: dead.id } }));
    check("irrecuperable: borrado real (tampoco aparece con bypass de plataforma)", deadBypass === 0);
    const listA = await withOwner(a, (tx) => tx.signal.findMany({ where: { ownerId: a }, select: { id: true } }));
    check("irrecuperable: no aparece en el listado de A", !listA.some((s) => s.id === dead.id));

    // 3. Telemetría.
    const events = await withOwner(a, (tx) =>
      tx.usageEvent.findMany({ where: { ownerId: a, operation: "fetch" }, orderBy: { createdAt: "asc" } }),
    );
    const forGood = events.filter((e) => e.signalId === good.id);
    check("telemetría: 3 eventos para la señal con contenido (uno por intento)", forGood.length === 3, `hay ${forGood.length}`);
    const jina = forGood.find((e) => e.provider === "jina");
    check(
      "telemetría: jina → provider jina, model reader, tokensIn, status ok, jobRunId",
      jina?.model === "reader" && jina.tokensIn === 1234 && jina.status === "ok" && jina.jobRunId === ctx.runId && jina.latencyMs === 900,
      JSON.stringify(jina),
    );
    const direct = forGood.find((e) => e.provider === "fetch" && e.model === "direct");
    check(
      "telemetría: direct → provider fetch, model direct, sin tokens, status error",
      direct?.tokensIn === null && direct.status === "error" && direct.latencyMs === 120,
      JSON.stringify(direct),
    );
    check("telemetría: wayback registrado", forGood.some((e) => e.provider === "fetch" && e.model === "wayback"));
    check(
      "telemetría: los eventos de la señal BORRADA sobreviven (signal_id sin FK)",
      events.filter((e) => e.signalId === dead.id).length === 3,
    );
    check(
      "telemetría: los intentos skipped no se registran",
      events.filter((e) => e.signalId === slow.id).length === 2 && events.filter((e) => e.signalId === nokey.id).length === 2,
    );

    // 4. Presupuesto / sin key.
    const s = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: slow.id, ownerId: a } }));
    check("presupuesto agotado: la señal sigue pending (no se borra)", s?.fetchStatus === "pending");
    const n = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: nokey.id, ownerId: a } }));
    check("sin JINA_API_KEY: failed, no se borra", n?.fetchStatus === "failed");

    // 5. Legado intacto.
    const l = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: legacy.id, ownerId: a } }));
    check("señal ya procesada: intacta (sin bodyText, título viejo)", l?.bodyText === null && l.title === "Título viejo");

    // 6. Aislamiento.
    const bSignal = await withOwner(b, (tx) => tx.signal.findFirst({ where: { id: deadB.id, ownerId: b } }));
    check("aislamiento: la señal de B sigue ahí y pending", bSignal?.fetchStatus === "pending");
    const bEvents = await withOwner(b, (tx) => tx.usageEvent.count({ where: { operation: "fetch" } }));
    check("aislamiento: B no ve (ni tiene) eventos de fetch", bEvents === 0, `B ve ${bEvents}`);
    const bSeesA = await withOwner(b, (tx) => tx.signal.count({ where: { id: good.id } }));
    check("aislamiento: B no ve la señal de A", bSeesA === 0);
    const crossProcess = await processSingleItem(b, good.id, { retriever, jev: noJev });
    check("aislamiento: processSingleItem(B, id de A) → No encontrado", crossProcess.ok === false && !crossProcess.deleted);

    // 7. processSingleItem.
    const dead2 = await makeSignal(a, "dead");
    const promptsBefore = ollama.prompts.length;
    const r1 = await processSingleItem(a, dead2.id, { retriever, jev: noJev });
    check("processSingleItem irrecuperable → { ok:false, deleted:true }", r1.ok === false && r1.deleted === true, JSON.stringify(r1));
    check("processSingleItem irrecuperable: ninguna llamada al modelo", ollama.prompts.length === promptsBefore);
    const dead2Seen = await withOwner(a, (tx) => tx.signal.count({ where: { id: dead2.id } }));
    check("processSingleItem irrecuperable: borrada", dead2Seen === 0);

    const good2 = await makeSignal(a, "ok");
    const r2 = await processSingleItem(a, good2.id, { retriever, jev: noJev });
    check("processSingleItem con contenido → ok", r2.ok === true, JSON.stringify(r2).slice(0, 300));
    const tldrPrompt = ollama.prompts.find((p) => p.includes("Escribe el TL;DR") && p.includes(good2.url));
    check("el prompt del TL;DR incluye el bodyText (hasta el final, 8k)", !!tldrPrompt?.includes("MARCA-QA-CUERPO"));
    const catPrompt = ollama.prompts.find((p) => p.startsWith("Clasifica estos 1 items") && p.includes(good2.url));
    check(
      "el prompt de categoría incluye un extracto recortado del cuerpo",
      !!catPrompt?.includes("texto del articulo (extracto): Primer párrafo") && !catPrompt.includes("MARCA-QA-CUERPO"),
    );
    const g2 = await withOwner(a, (tx) => tx.signal.findFirst({ where: { id: good2.id, ownerId: a } }));
    check("processSingleItem con contenido: bodyText y fetchStatus success", g2?.bodyText === BODY && g2.fetchStatus === "success");
  } finally {
    await fx.cleanup();
    await ollama.close();
    await prisma.$disconnect();
  }

  console.log(failures === 0 ? "\nqa:content OK" : `\nqa:content: ${failures} fallo(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
