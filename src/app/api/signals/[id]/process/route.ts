import { NextRequest, NextResponse } from "next/server";
import { processSingleItem } from "@/lib/jobs/process-item";
import { requireOrgAdminApi } from "@/lib/require-user";
import { acquireForManual, releaseSignal } from "@/lib/process-queue";

// Varias llamadas al modelo en cadena (categoria, PESTEL, TL;DR, impacto, por
// que importa) con 90 s de timeout cada una. El default de 10 s no alcanza ni
// para la primera.
export const maxDuration = 300;

/**
 * Corre la cadena completa sobre un solo item PROPIO. Lo usa el formulario de
 * enlaces manuales de la pantalla de enriquecimiento, y sirve tambien para
 * reprocesar a mano un item que quedo a medias.
 *
 * El owner sale de la sesion, nunca del body: `processSingleItem` filtra por
 * `(id, ownerId)` y devuelve "No encontrado" si el item es de otro tenant.
 *
 * Si la señal seguía `pending` y su contenido no se pudo recuperar por ningún
 * camino (directo, Wayback, Jina), se borra y la respuesta es `{ ok: false,
 * deleted: true }` con 200.
 */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const { id } = await params;
  // Si la cola de procesamiento inmediato (after() del alta) ya la tiene, no se
  // duplican las llamadas al modelo: se responde "en curso" y la fila se llena sola.
  const hold = await acquireForManual(user.orgId, id);
  if (hold === "busy") return NextResponse.json({ ok: true, inProgress: true });

  let result;
  try {
    result = await processSingleItem(user.orgId, id);
  } finally {
    if (hold === "claimed") await releaseSignal(user.orgId, id);
  }

  // Señal irrecuperable: la cadena de contenido falló entera y se borró en silencio
  // (decisión de producto). 200 con `deleted: true`: la UI quita la fila sin mensaje.
  if (!result.ok && result.deleted) return NextResponse.json(result);
  if (!result.ok) return NextResponse.json(result, { status: 404 });
  return NextResponse.json(result);
}
