import { NextRequest, NextResponse } from "next/server";
import { normalizePestel } from "@/config/pestel";
import { requireUserApi, requireOrgAdminApi } from "@/lib/require-user";
import { isPublishable, isPublishStatus } from "@/lib/publish";
import { withOwner } from "@/lib/tenant-db";
import { manualCurationPatch } from "@/lib/curation";

type Body = {
  category?: string | null;
  pestel?: string[];
  tags?: string[];
  tldr?: string | null;
  impact?: string | null;
  whyMatters?: string | null;
  /** Nota libre del org_admin sobre la señal. `null` o "" la borra. */
  notes?: string | null;
  /**
   * Descartar (true) o restaurar (false). No borra. Descartar una publicada la
   * DESPUBLICA. Ver `manualCurationPatch` (src/lib/curation.ts).
   */
  enrichDiscarded?: boolean;
  /** pending | published — ver src/lib/publish.ts */
  publishStatus?: string;
  /** Valores de las columnas custom de la pantalla de enriquecimiento. */
  customFields?: Record<string, string>;
};

/**
 * Editar un item propio.
 *
 * Todo pasa por `withOwner(orgId)` y todo `where` lleva `ownerId`: un id de
 * otro tenant no se edita, se responde 404 (no 403 — un 403 confirmaría que el
 * item existe).
 *
 * Publicar/despublicar ya NO recalcula el grafo en un `after()` (PLAN §3.10):
 * eran 2 minutos de función por cada click y N clicks seguidos disparaban N
 * recálculos encimados del mismo tenant. Ahora solo se marca `graphDirtyAt` y
 * quien recalcula es el cron de grafo —que solo despacha tenants marcados— o el
 * botón "recalcular ahora" (`POST /api/jobs/graph/now`).
 *
 * Curaduría: publicar, revertir, descartar o restaurar a mano marca
 * `curationSource = 'manual'` y Jev ya no vuelve a evaluar la señal ("lo manual
 * gana"). Publicar saca la señal de descartados; descartar una publicada la
 * despublica. Las reglas viven en `manualCurationPatch`.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const ownerId = user.orgId;
  const { id } = await params;
  const body = (await request.json()) as Body;

  const data: Record<string, unknown> = {};

  if ("category" in body) {
    data.category = body.category;
    // Una edicion manual marca la fuente para que las corridas automaticas
    // futuras no la pisen.
    data.categorySource = "manual";
    data.categoryConfidence = null;
    data.categoryReasoning = null;
  }
  if ("pestel" in body) data.pestel = normalizePestel(body.pestel);
  if ("tags" in body) {
    data.tags = normalizeTags(body.tags);
    // Igual que category/pestel: editar a mano congela el valor para que el
    // job de etiquetas (Ollama, solo señales publicadas) no lo vuelva a pisar.
    data.tagsSource = "manual";
  }

  // Igual que con la categoria: tocar el texto lo marca como manual para que el job
  // de analisis no lo vuelva a pisar en la siguiente corrida.
  if ("tldr" in body) {
    data.tldr = body.tldr;
    data.tldrSource = "manual";
  }
  if ("impact" in body) {
    data.impact = body.impact;
    data.impactSource = "manual";
  }
  if ("whyMatters" in body) {
    data.whyMatters = body.whyMatters;
    data.whyMattersSource = "manual";
  }
  if ("notes" in body) {
    const notes = typeof body.notes === "string" ? body.notes.trim() : "";
    data.notes = notes ? notes : null;
  }
  const customEntries = Object.entries(body.customFields ?? {});
  const changesPublishStatus = "publishStatus" in body;
  const changesDiscard = typeof body.enrichDiscarded === "boolean";

  if (changesPublishStatus && !isPublishStatus(body.publishStatus)) {
    return NextResponse.json({ error: "publishStatus inválido" }, { status: 400 });
  }

  if (Object.keys(data).length === 0 && customEntries.length === 0 && !changesPublishStatus && !changesDiscard) {
    return NextResponse.json({ error: "Nada que actualizar" }, { status: 400 });
  }

  let graphDirty = false;

  const result = await withOwner(ownerId, async (tx) => {
    const current = await tx.signal.findFirst({
      where: { id, ownerId },
      select: { category: true, impact: true, whyMatters: true, publishStatus: true },
    });
    if (!current) return { status: 404 as const, error: "No encontrado" };

    const curation = manualCurationPatch(
      {
        publishStatus: changesPublishStatus ? (body.publishStatus as "pending" | "published") : undefined,
        enrichDiscarded: changesDiscard ? body.enrichDiscarded : undefined,
      },
      current,
    );
    if (!curation.ok) return { status: 400 as const, error: curation.error };

    if (body.publishStatus === "published") {
      // La regla se evalua contra el estado que va a quedar: si esta misma
      // llamada trae category/impact/whyMatters, cuentan; si no, se usa lo que
      // ya hay en la DB.
      const effective = {
        category: "category" in body ? body.category ?? null : current.category,
        impact: "impact" in body ? body.impact ?? null : current.impact,
        whyMatters: "whyMatters" in body ? body.whyMatters ?? null : current.whyMatters,
      };
      if (!isPublishable(effective)) {
        return {
          status: 400 as const,
          error: 'Falta categoría, impacto o "por qué importa" para poder publicar.',
        };
      }
    }
    // Estado editorial + curaduría manual (publishStatus, enrichDiscarded,
    // discardedAt, curationSource = 'manual').
    Object.assign(data, curation.data);
    graphDirty = curation.graphDirty;

    // El boton "Guardar" de la pantalla 2 manda toda la fila de una vez, asi que
    // los campos base y los custom se escriben en la misma transaccion: o queda
    // toda la fila o no queda nada.
    if (Object.keys(data).length > 0) {
      await tx.signal.updateMany({ where: { id, ownerId }, data });
    }
    for (const [fieldKey, fieldValue] of customEntries) {
      await tx.signalCustomField.upsert({
        where: { signalId_fieldKey: { signalId: id, fieldKey } },
        update: { fieldValue },
        create: { ownerId, signalId: id, fieldKey, fieldValue },
      });
    }

    // Debounce del grafo: publicar o despublicar solo ensucia la marca.
    if (graphDirty) {
      await tx.userQuota.updateMany({
        where: { ownerId },
        data: { graphDirtyAt: new Date() },
      });
    }

    const item = await tx.signal.findFirst({
      where: { id, ownerId },
      include: { customFields: true },
    });

    return { status: 200 as const, item };
  });

  if (result.status !== 200) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ item: result.item, graphDirty });
}

/**
 * Leer un item propio. Lleva guard igual que el PATCH: sin el, cualquiera con
 * el id de un item lo leia completo (PLAN §3.13).
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;

  const { id } = await params;
  const item = await withOwner(user.orgId, (tx) =>
    tx.signal.findFirst({
      where: {
        id,
        ownerId: user.orgId,
        // Un member solo ve señales publicadas; las demás responden 404.
        ...(user.orgRole === "member" ? { publishStatus: "published" } : {}),
      },
      include: { customFields: true },
    }),
  );

  if (!item) return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  return NextResponse.json({ item });
}

/**
 * Borrar un item propio. Las filas colgadas (custom fields, aristas del grafo,
 * membresías de snapshot) se van por `onDelete: Cascade` del schema.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const ownerId = user.orgId;
  const { id } = await params;

  const deleted = await withOwner(ownerId, async (tx) => {
    const removed = await tx.signal.deleteMany({ where: { id, ownerId } });
    if (removed.count === 0) return 0;
    // Borrar una señal publicada cambia el grafo tanto como despublicarla.
    await tx.userQuota.updateMany({
      where: { ownerId },
      data: { graphDirtyAt: new Date() },
    });
    return removed.count;
  });

  if (deleted === 0) return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

/** Trim, minúsculas, sin "#" y sin duplicados — mismo criterio que TagsInput. */
function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const tag = value.trim().toLowerCase().replace(/^#/, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}
