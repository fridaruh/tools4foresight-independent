import { withOwner, type TenantTx } from "@/lib/tenant-db";
import { fetchSignalContent, type ContentRetriever } from "@/lib/signal-content";
import { categorizeBatch } from "@/lib/categorize";
import { pestelClassifyBatch } from "@/lib/pestel-classify";
import { generateImpact, generateTldr, generateWhyMatters, type AnalysisInput } from "@/lib/analyze";
import { getAnalysisSystemPrompts } from "@/lib/analysis-prompts";
import { toBoardItem } from "@/lib/board-item";
import type { SignalTextInput } from "@/lib/signal-text";
import { curateSignal, type CurationOutcome } from "@/lib/curation";
import type { JevClient } from "@/lib/jev";

/**
 * Corre la cadena completa sobre UNA señal de UN tenant: fetch de contenido →
 * categorización → PESTEL → TL;DR → impacto → "por qué importa".
 *
 * Es la versión síncrona de lo que los jobs hacen por lotes, y existe para el
 * enlace recién agregado: quien acaba de pegar una URL espera ver la fila llena,
 * no esperar al cron. Cada etapa es independiente — si la categorización falla
 * (Ollama caído, sin API key), el item se queda con `category = null` y los jobs
 * normales lo levantan después, igual que a cualquier otro.
 *
 * Respeta las mismas reglas que los jobs: no pisa nada marcado como 'manual' y
 * no regenera lo que ya tiene valor.
 *
 * Sobre las transacciones: NO se envuelve todo en un solo `withOwner`. Entre
 * etapa y etapa hay llamadas de red de hasta 90 s cada una; una transacción
 * abierta ese tiempo contra el pooler de Neon se come una conexión del pool por
 * item (PLAN §7.4). Cada escritura abre la suya, corta, y el `ownerId` viaja en
 * el `where` de todas.
 *
 * Contenido: si la señal sigue `pending`, pasa por la librería de contenido
 * (src/lib/content) igual que en el job. Si la cadena completa falla, la señal se
 * BORRA en silencio y no se gasta ninguna llamada al modelo: se devuelve
 * `{ ok: false, deleted: true }` para que la UI quite la fila sin mensaje.
 *
 * Curaduría: al final, si la señal quedó analizada (categoría + impacto + "por qué
 * importa") y nadie decidió todavía, Jev la publica o la descarta (src/lib/curation.ts).
 * Sin TYPESAFE_API_KEY o si Jev falla, queda pendiente y el resultado viaja en
 * `curation`; lo levanta el siguiente `analyze`/`curate`.
 *
 * `deps.retriever` y `deps.jev` existen para probar sin red
 * (scripts/qa-content-pipeline.ts, scripts/qa-curation.ts).
 */
export async function processSingleItem(
  ownerId: string,
  id: string,
  deps: { retriever?: ContentRetriever; jev?: JevClient } = {},
) {
  const item = await withOwner(ownerId, (tx) =>
    tx.signal.findFirst({
      where: { id, ownerId },
      select: {
        id: true,
        url: true,
        domain: true,
        title: true,
        description: true,
        notes: true,
        bodyText: true,
        fetchStatus: true,
        category: true,
        categorySource: true,
        pestel: true,
        pestelSource: true,
        tldr: true,
        tldrSource: true,
        impact: true,
        impactSource: true,
        whyMatters: true,
        whyMattersSource: true,
      },
    }),
  );

  // No encontrado y "de otro tenant" son la misma respuesta a propósito: un 404
  // distinto de un 403 le diría al curioso que el item existe.
  if (!item) return { ok: false as const, deleted: false as const, error: "No encontrado" };

  // Lo que ven los modelos. Se actualiza con el contenido si el fetch de abajo lo trae.
  const text: SignalTextInput = {
    id: item.id,
    url: item.url,
    domain: item.domain,
    title: item.title,
    description: item.description,
    notes: item.notes,
    bodyText: item.bodyText,
  };

  const errors: string[] = [];

  // 1. Contenido del enlace, ANTES de leer catálogo y prompts: una señal irrecuperable
  //    se borra y no tiene caso seguir. `retrieveContent` corre fuera de toda
  //    transacción; la escritura (o el borrado) abre su propia tx corta.
  if (item.fetchStatus === "pending") {
    const fetched = await fetchSignalContent(ownerId, { id, url: item.url }, { retriever: deps.retriever });
    if (fetched.decision === "success") {
      const c = fetched.content;
      text.title = c.title ?? text.title;
      text.description = c.description ?? text.description;
      text.bodyText = c.bodyText;
    } else if (fetched.decision === "delete") {
      // Silencioso a propósito (decisión de producto): sin mensaje de error, la fila
      // simplemente desaparece. Si `deleted` es false, otro camino la cambió en medio;
      // se sigue como si nada con lo que haya.
      if (fetched.deleted) return { ok: false as const, deleted: true as const };
    } else {
      // `retry` (no debería pasar sin presupuesto) o `failed` (falta JINA_API_KEY): la
      // señal se queda y se analiza con lo que hay (dominio, slug, nota).
      errors.push(`No se pudo leer el contenido del enlace: ${fetched.reason}`);
    }
  }

  // El catálogo de categorías y los system prompts son DEL TENANT y se leen una
  // sola vez, igual que en los jobs por lotes: son la misma consulta para las
  // cuatro llamadas al modelo que vienen abajo.
  const { categories, prompts } = await withOwner(ownerId, async (tx) => ({
    categories: await tx.category.findMany({
      where: { ownerId },
      orderBy: { position: "asc" },
    }),
    prompts: await getAnalysisSystemPrompts(tx, ownerId),
  }));

  /** Azúcar: cada escritura es su propia transacción de tenant, corta. */
  const write = <T>(fn: (tx: TenantTx) => Promise<T>) => withOwner(ownerId, fn);

  // 2. Categoria. Un "lote" de uno solo: reusa el mismo prompt y el mismo parseo que
  //    el job por lotes, sin duplicar el manejo de respuestas raras del modelo.
  if (item.category === null && item.categorySource !== "manual") {
    try {
      const [result] = await categorizeBatch([text], categories, { ownerId, signalId: id });
      if (result) {
        await write((tx) =>
          tx.signal.updateMany({
            where: { id, ownerId, category: null, categorySource: { not: "manual" } },
            data: {
              category: result.category,
              categorySource: "auto",
              categoryConfidence: result.confidence,
              categoryReasoning: result.reasoning,
              categorizedAt: new Date(),
            },
          }),
        );
      }
    } catch (error) {
      errors.push(`No se pudo categorizar: ${message(error)}`);
    }
  }

  // 2b. PESTEL. A diferencia del job de fondo (que solo toca señales de las ultimas 2
  //     semanas), este boton es un pedido explicito sobre esta señal puntual, asi que
  //     no aplica esa ventana — solo respeta lo editado a mano, igual que categoria.
  if (item.pestel.length === 0 && item.pestelSource !== "manual") {
    try {
      const [result] = await pestelClassifyBatch([text], { ownerId, signalId: id });
      if (result) {
        await write((tx) =>
          tx.signal.updateMany({
            where: { id, ownerId, pestel: { equals: [] }, pestelSource: { not: "manual" } },
            data: { pestel: result.pestel, pestelSource: "auto" },
          }),
        );
      }
    } catch (error) {
      errors.push(`No se pudo clasificar PESTEL: ${message(error)}`);
    }
  }

  // 3. TL;DR, impacto y "por que importa", en ese orden: el tercero usa el segundo
  //    como contexto (ver lib/analyze.ts).
  const source: AnalysisInput = text;

  try {
    let tldr = item.tldr;

    if (tldr === null && item.tldrSource !== "manual") {
      tldr = await generateTldr(source, prompts.tldr, { ownerId, signalId: id });
      await write((tx) =>
        tx.signal.updateMany({
          where: { id, ownerId, tldr: null, tldrSource: { not: "manual" } },
          data: { tldr, tldrSource: "auto", tldrGeneratedAt: new Date() },
        }),
      );
    }

    let impact = item.impact;

    if (impact === null && item.impactSource !== "manual") {
      impact = await generateImpact(source, prompts.impact, { ownerId, signalId: id });
      await write((tx) =>
        tx.signal.updateMany({
          where: { id, ownerId, impact: null, impactSource: { not: "manual" } },
          data: { impact, impactSource: "auto", impactGeneratedAt: new Date() },
        }),
      );
    }

    let whyMatters = item.whyMatters;

    if (impact !== null && whyMatters === null && item.whyMattersSource !== "manual") {
      whyMatters = await generateWhyMatters(source, impact, prompts.whyMatters, { ownerId, signalId: id });
      await write((tx) =>
        tx.signal.updateMany({
          where: { id, ownerId, whyMatters: null, whyMattersSource: { not: "manual" } },
          data: { whyMatters, whyMattersSource: "auto", whyMattersGeneratedAt: new Date() },
        }),
      );
    }
  } catch (error) {
    errors.push(`No se pudo generar el análisis: ${message(error)}`);
  }

  // 4. Curaduría. Nunca lanza hacia afuera: un fallo deja la señal pendiente.
  let curation: CurationOutcome;
  try {
    curation = await curateSignal(ownerId, id, { jev: deps.jev });
  } catch (error) {
    curation = { status: "error", error: message(error), permanent: false };
  }
  if (curation.status === "error") errors.push(`No se pudo curar: ${curation.error}`);

  const updated = await withOwner(ownerId, (tx) =>
    tx.signal.findFirstOrThrow({ where: { id, ownerId } }),
  );

  return {
    // La corrida "sirvio" mientras el item exista. Los errores de cada etapa se
    // devuelven igual, para poder mostrarlos en la fila sin tumbarla.
    ok: true as const,
    // Misma forma que consume la tabla; impacto y "por que importa" van aparte porque
    // no son parte de BoardItem (la pantalla 1 no los muestra).
    item: toBoardItem(updated),
    tldr: updated.tldr,
    impact: updated.impact,
    whyMatters: updated.whyMatters,
    pestel: updated.pestel,
    publishStatus: updated.publishStatus,
    enrichDiscarded: updated.enrichDiscarded,
    curationSource: updated.curationSource,
    curation: curation.status,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
