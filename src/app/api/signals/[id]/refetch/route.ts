import { NextRequest, NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { fetchSignalContent } from "@/lib/signal-content";
import { withOwner } from "@/lib/tenant-db";

// La cadena completa (directo 10 s → Wayback 15 s → Jina 20 s) puede tardar 45 s.
export const maxDuration = 60;

/**
 * Reintento manual del fetch de contenido sobre una señal PROPIA.
 *
 * El job automatico no reintenta indefinidamente los que fallan, asi que este es
 * el escape para los links que fallaron por algo temporal (rate limit, sitio
 * caido). Como el PATCH: si el id es de otro tenant, 404.
 *
 * La lectura y las escrituras van en transacciones separadas a proposito: el
 * fetch de red que va en medio puede tardar segundos y no tiene por que tener
 * una transaccion abierta esperandolo (PLAN §7.4).
 *
 * Usa la misma librería y la misma regla que el job (src/lib/signal-content.ts).
 * El borrado silencioso solo aplica a señales que siguen `pending`; una señal ya
 * procesada (las `failed` históricas que muestra /conexion) NUNCA se borra desde
 * aquí: si vuelve a fallar se queda como estaba y se responde 502.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const ownerId = user.orgId;
  const { id } = await params;

  const item = await withOwner(ownerId, (tx) =>
    tx.signal.findFirst({
      where: { id, ownerId },
      select: { id: true, url: true },
    }),
  );

  if (!item) return NextResponse.json({ error: "No encontrado" }, { status: 404 });

  const outcome = await fetchSignalContent(ownerId, item);

  if (outcome.decision === "success") {
    const updated = await withOwner(ownerId, (tx) => tx.signal.findFirst({ where: { id, ownerId } }));
    return NextResponse.json({ ok: true, item: updated });
  }
  if (outcome.decision === "delete" && outcome.deleted) {
    return NextResponse.json({ ok: false, deleted: true });
  }
  return NextResponse.json({ ok: false, error: outcome.reason }, { status: 502 });
}
