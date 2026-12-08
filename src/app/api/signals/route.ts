import { NextRequest, NextResponse } from "next/server";
import { withOwner } from "@/lib/tenant-db";
import { buildWhere, filtersFromSearchParams } from "@/lib/signals-query";
import { toBoardItem } from "@/lib/board-item";
import { InvalidLinkError, normalizeLinkUrl, signalInput } from "@/lib/signal-input";
import { requireUserApi, requireOrgAdminApi } from "@/lib/require-user";
import { scheduleProcessing } from "@/lib/process-queue";

// Tope del procesamiento en segundo plano (`after()`): ver process-queue.ts.
export const maxDuration = 300;

const DEFAULT_LIMIT = 60;

/** Violación del unique (owner_id, url): Prisma la reporta como P2002. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

export async function GET(request: NextRequest) {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;

  const searchParams = request.nextUrl.searchParams;
  const filters = filtersFromSearchParams(searchParams);
  const limit = Math.min(Number(searchParams.get("limit")) || DEFAULT_LIMIT, 100);
  const offset = Math.max(Number(searchParams.get("offset")) || 0, 0);

  // El alcance lo pone el ownerId (la organización). Un `member` solo ve lo
  // publicado (regla de seguridad); el `org_admin` ve todo y `scope=published` es
  // solo un filtro opcional de la UI.
  const where = buildWhere(filters);
  where.ownerId = user.orgId;
  if (user.orgRole === "member" || searchParams.get("scope") === "published") {
    where.publishStatus = "published";
  }

  // Paginacion por offset y no por cursor: el orden es por `addedAt`, que tiene
  // empates (un CSV entra entero en el mismo instante), y un cursor sobre un campo
  // no unico se salta filas. `id` desempata para que el orden sea estable.
  const [items, total] = await withOwner(user.orgId, (tx) =>
    Promise.all([
      tx.signal.findMany({
        where,
        orderBy: [{ addedAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      }),
      tx.signal.count({ where }),
    ]),
  );

  return NextResponse.json({
    // Misma forma que la primera pagina renderizada en el servidor (ver BoardItem):
    // el cliente no tiene que distinguir de donde vino cada item.
    items: items.map(toBoardItem),
    total,
    nextOffset: offset + items.length < total ? offset + items.length : null,
  });
}

/**
 * Agregar un enlace suelto (`source: "single"`). Crea la fila y responde; el fetch
 * de contenido, el analisis y la decision se corren despues de responder
 * (`scheduleProcessing`, `after()`), porque juntos tardan mas de lo que un formulario
 * debe quedarse esperando. `POST /api/signals/[id]/process` sigue existiendo para
 * reprocesar a mano (idempotente).
 *
 * `notes` es opcional: la nota libre de quien lo agrega.
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const { url: rawUrl, notes } = (await request.json()) as { url?: string; notes?: string };

  let url: string;
  try {
    url = normalizeLinkUrl(rawUrl ?? "");
  } catch (error) {
    if (error instanceof InvalidLinkError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  // La identidad de la señal es (owner_id, url): si ya está, se devuelve la que
  // existe con 409. El findFirst cubre el caso normal; el unique de la base cubre
  // la carrera (dos requests con el mismo enlace a la vez).
  const result = await withOwner(user.orgId, async (tx) => {
    const existing = await tx.signal.findFirst({
      where: { ownerId: user.orgId, url },
      include: { customFields: true },
    });
    if (existing) return { status: 409 as const, item: existing };

    const item = await tx.signal.create({
      data: signalInput(url, user.orgId, {
        source: "single",
        addedByUserId: user.userId,
        notes: typeof notes === "string" ? notes : null,
      }),
      include: { customFields: true },
    });
    return { status: 201 as const, item };
  }).catch(async (error: unknown) => {
    if (!isUniqueViolation(error)) throw error;
    const item = await withOwner(user.orgId, (tx) =>
      tx.signal.findFirstOrThrow({ where: { ownerId: user.orgId, url }, include: { customFields: true } }),
    );
    return { status: 409 as const, item };
  });

  if (result.status === 409) {
    return NextResponse.json(
      { error: "Ese enlace ya está en el catálogo.", item: toBoardItem(result.item) },
      { status: 409 },
    );
  }
  scheduleProcessing(user.orgId, [result.item.id], { startedAt });
  return NextResponse.json({ item: toBoardItem(result.item) }, { status: 201 });
}
