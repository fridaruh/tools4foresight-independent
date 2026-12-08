import { NextRequest, NextResponse } from "next/server";
import { CsvFormatError, CsvTooLargeError, parseLinks } from "@/lib/csv-links";
import { importSignals } from "@/lib/signal-intake";
import { scheduleProcessing } from "@/lib/process-queue";
import { requireOrgAdminApi } from "@/lib/require-user";

/** ~1 000 filas con notas largas caben de sobra; más es un archivo equivocado. */
const MAX_TEXT_CHARS = 1_500_000;

// El INSERT de hasta 1000 filas es corto, pero esta función sigue viva después de
// responder: `scheduleProcessing` usa `after()` y este límite es el tope de todo el
// procesamiento en segundo plano (la cola se da 270 s; ver process-queue.ts).
export const maxDuration = 300;

/**
 * Alta de enlaces en lote por `org_admin`: lista pegada (`source: "list"`) o CSV
 * (`source: "csv"`).
 *
 * Contrato:
 *   POST { source: "list" | "csv", text: string }
 *   200  { created, duplicates, invalid: [{ line, raw, reason }], processing }
 *   400  { error }  (JSON inválido, source inválido, texto vacío o enorme, más de
 *                    1000 filas, CSV sin columna url)
 *   401/403/409 los de `requireOrgAdminApi`.
 *
 * Recibe el TEXTO CRUDO y lo parsea aquí: el servidor es la autoridad de qué es una
 * fila válida, qué fecha vale y cuándo dos URLs son la misma. Si aceptara `rows` ya
 * parseadas por el navegador, un cliente (o un bug) podría saltarse el tope, las
 * fechas futuras o la normalización que sostiene la deduplicación. El navegador
 * importa el mismo parser solo para la vista previa.
 *
 * Las filas nuevas se procesan EN EL MOMENTO, tras responder (`after()`): contenido ->
 * análisis -> decisión, 3 a la vez y dentro de ~270 s. Lo que no alcance queda
 * `fetchStatus: "pending"` y lo recoge el cron de respaldo cada 30 min.
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  let body: { source?: unknown; text?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "El cuerpo no es JSON válido." }, { status: 400 });
  }

  if (body.source !== "list" && body.source !== "csv") {
    return NextResponse.json({ error: "source debe ser «list» o «csv»." }, { status: 400 });
  }
  if (typeof body.text !== "string" || body.text.trim() === "") {
    return NextResponse.json({ error: "No hay enlaces que agregar." }, { status: 400 });
  }
  if (body.text.length > MAX_TEXT_CHARS) {
    return NextResponse.json({ error: "El contenido es demasiado grande." }, { status: 400 });
  }

  let parsed;
  try {
    parsed = parseLinks(body.source, body.text);
  } catch (error) {
    if (error instanceof CsvTooLargeError || error instanceof CsvFormatError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  const { createdIds, ...summary } = await importSignals({
    orgId: user.orgId,
    userId: user.userId,
    source: body.source,
    parsed,
  });
  scheduleProcessing(user.orgId, createdIds, { startedAt });
  // `processing`: cuántas quedan en proceso (la UI lo dice en el resumen).
  return NextResponse.json({ ...summary, processing: createdIds.length });
}
