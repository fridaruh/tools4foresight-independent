/**
 * QA del pipeline por tenant (criterio de aceptación de la Fase 3, tareas 3.3-3.7).
 *
 *   npm run qa:jobs
 *
 * Crea dos tenants (organizaciones A y B, con `createOrganization`, que siembra
 * cuota y catálogo), les mete 3 señales a cada uno
 * (fetchStatus not_applicable, sin categoría) y levanta un servidor HTTP local que
 * imita /api/chat de Ollama: responde con una clasificación válida ("Otros"/"AI
 * News", que sí existen en el catálogo sembrado) cuando la llamada trae `format`
 * (categorización) y con un texto fijo cuando es prosa (tldr/impacto/por qué
 * importa).
 *
 * Corre `runCategorize` solo para A (budget 60s) y comprueba que A quedó
 * categorizado y B no se tocó — el aislamiento por tenant es el punto de la prueba,
 * no solo que el job funcione. Después corre `runAnalyze` solo para A y comprueba
 * tldr/impacto/por qué importa llenos, y que se registraron los UsageEvent de
 * `ollama_call`.
 *
 * Al final borra las dos organizaciones (cascade: su banco) y sus personas, y
 * apaga el servidor mock.
 */
import "dotenv/config";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { withOwner } from "../src/lib/tenant-db";
import { runCategorize } from "../src/lib/jobs/categorize";
import { runAnalyze } from "../src/lib/jobs/analyze";
import type { JobContext } from "../src/lib/jobs/types";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// --- Mock de Ollama -----------------------------------------------------------

type OllamaChatBody = {
  format?: unknown;
  messages?: Array<{ role: string; content: string }>;
};

/**
 * Imita lo mínimo de /api/chat que usan categorize.ts y analyze.ts: cuando la
 * llamada trae `format` (categorización, JSON schema) devuelve un arreglo con una
 * categoría por índice pedido; si no, es una llamada de prosa (tldr/impacto/por qué
 * importa) y devuelve un texto fijo.
 */
function startMockOllama(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = (raw ? JSON.parse(raw) : {}) as OllamaChatBody;
          const userMessage = body.messages?.find((m) => m.role === "user")?.content ?? "";

          let content: string;
          if (body.format) {
            const indices = [...userMessage.matchAll(/index:\s*(\d+)/g)].map((m) => Number(m[1]));
            const categoryNames = ["Otros", "AI News"];
            const results = indices.map((index, i) => ({
              index,
              category: categoryNames[i % categoryNames.length],
              confidence: 0.9,
              reasoning: "qa mock",
              isNewCategory: false,
            }));
            content = JSON.stringify(results);
          } else {
            content = "Texto de prueba generado por el mock de Ollama para QA.";
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: { content } }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

// --- Fixtures -------------------------------------------------------------------

async function makeSignals(ownerId: string, label: string, count: number): Promise<void> {
  await withOwner(ownerId, async (tx) => {
    for (let i = 0; i < count; i++) {
      // Contenido ya "leído" (fetchStatus success): los jobs de categorizar y
      // analizar tienen texto con qué trabajar sin pasar por el fetch real.
      await tx.signal.create({
        data: {
          ownerId,
          url: `https://example.test/qa-jobs/${label}/${i}/${randomUUID()}`,
          domain: "example.test",
          source: "single",
          title: `Señal de prueba ${i} de ${label}`,
          description: `Anuncian un modelo nuevo de IA con benchmarks mejores (${label}, ${i}).`,
          fetchStatus: "success",
          fetchedAt: new Date(),
        },
      });
    }
  });
}

function makeCtx(ownerId: string, budgetMs: number): JobContext {
  return {
    ownerId,
    budgetMs,
    startedAt: Date.now(),
    runId: randomUUID(),
    trigger: "manual",
  };
}

// --- Main -------------------------------------------------------------------

async function main() {
  const mock = await startMockOllama();
  process.env.OLLAMA_API_KEY = "qa-mock-key";
  process.env.OLLAMA_HOST = `http://127.0.0.1:${mock.port}`;

  const fx = new QaFixtures("jobs");

  try {
    const orgA = (await fx.createOrg("a")).orgId;
    const orgB = (await fx.createOrg("b")).orgId;

    await makeSignals(orgA, "a", 3);
    await makeSignals(orgB, "b", 3);

    // --- runCategorize solo para A ---
    const categorizeResult = await runCategorize(makeCtx(orgA, 60_000));
    check("runCategorize(A) devuelve ok", categorizeResult.ok === true, JSON.stringify(categorizeResult));
    check(
      "runCategorize(A) no se detuvo por presupuesto",
      categorizeResult.stoppedOnBudget === false,
      JSON.stringify(categorizeResult),
    );

    const categorizedA = await withOwner(orgA, (tx) =>
      tx.signal.count({ where: { ownerId: orgA, category: { not: null } } }),
    );
    check("los 3 items de A quedaron categorizados", categorizedA === 3, `quedaron ${categorizedA}`);

    const categorizedB = await withOwner(orgB, (tx) =>
      tx.signal.count({ where: { ownerId: orgB, category: { not: null } } }),
    );
    check(
      "runCategorize(A) no tocó a B: sus 3 items siguen sin categoría",
      categorizedB === 0,
      `B quedó con ${categorizedB} categorizados`,
    );

    // --- runAnalyze solo para A ---
    // Budget cómodamente por encima del margen interno (ANALYSIS_TIMEOUT_MS =
    // 90_000 en src/lib/analyze.ts): con menos, budgetExceeded() corta antes de
    // arrancar el primer item.
    const analyzeResult = await runAnalyze(makeCtx(orgA, 120_000));
    check("runAnalyze(A) devuelve ok", analyzeResult.ok === true, JSON.stringify(analyzeResult));
    check(
      "runAnalyze(A) no se detuvo por presupuesto ni por cuota",
      analyzeResult.stoppedOnBudget === false && analyzeResult.stoppedOnQuota !== true,
      JSON.stringify(analyzeResult),
    );

    const analyzedA = await withOwner(orgA, (tx) =>
      tx.signal.findMany({
        where: { ownerId: orgA },
        select: { tldr: true, impact: true, whyMatters: true },
      }),
    );
    check(
      "los 3 items de A tienen tldr/impact/whyMatters llenos",
      analyzedA.length === 3 && analyzedA.every((i) => i.tldr && i.impact && i.whyMatters),
      JSON.stringify(analyzedA),
    );

    const analyzedB = await withOwner(orgB, (tx) =>
      tx.signal.findMany({
        where: { ownerId: orgB },
        select: { tldr: true, impact: true, whyMatters: true },
      }),
    );
    check(
      "runAnalyze(A) no tocó a B: sus 3 items siguen sin análisis",
      analyzedB.length === 3 && analyzedB.every((i) => !i.tldr && !i.impact && !i.whyMatters),
      JSON.stringify(analyzedB),
    );

    const ollamaEvents = await withOwner(orgA, (tx) =>
      tx.usageEvent.findMany({ where: { ownerId: orgA, kind: "ollama_call" } }),
    );
    check(
      "se registraron al menos 3 UsageEvent de kind=ollama_call para A",
      ollamaEvents.length >= 3,
      `hay ${ollamaEvents.length}`,
    );
  } finally {
    await fx.cleanup();
    await mock.close();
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
