import { PublicApiError } from "@/lib/public-api-auth";
import type { TenantTx } from "@/lib/tenant-db";
import { seesUnpublishedSignals, signalVisibilityWhere, type SignalViewer } from "@/lib/public-visibility";

// Cursor keyset compuesto `(addedAt, id)`. `addedAt` es exacta pero no única —un
// CSV entra entero en el mismo instante—, así que un cursor de un solo campo se
// saltaría filas al paginar. El id desempata y hace el orden total y estable.
//
// El formato (`v1|<fecha ISO>|<id>`) no cambió con la Fase 3: para las señales
// migradas `addedAt` = el viejo `likedAt`, así que un cursor emitido antes sigue
// apuntando al mismo sitio.
const CURSOR_VERSION = "v1";

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

export type CursorRow = { addedAt: Date; id: string };

/** Cursor opaco en base64url: `v1|<addedAt ISO>|<id>`. No es (ni debe leerse como) un id de Prisma. */
export function encodeCursor(row: CursorRow): string {
  const raw = `${CURSOR_VERSION}|${row.addedAt.toISOString()}|${row.id}`;
  return Buffer.from(raw, "utf8").toString("base64url");
}

/**
 * `Buffer.from(x, "base64url")` no lanza con basura — decodifica lo que
 * puede y descarta el resto en silencio (verificado: no hay try/catch que
 * valga la pena acá). Lo que sí garantiza que un cursor corrupto no pase es
 * validar la forma resultante: exactamente 3 partes, versión conocida, id no
 * vacío y fecha ISO parseable.
 */
export function decodeCursor(rawCursor: string): CursorRow {
  const decoded = Buffer.from(rawCursor, "base64url").toString("utf8");
  const parts = decoded.split("|");

  if (parts.length !== 3) {
    throw new PublicApiError("invalid_parameter", "El cursor está corrupto.", 400, "cursor");
  }

  const [version, isoDate, id] = parts as [string, string, string];
  if (version !== CURSOR_VERSION) {
    throw new PublicApiError("invalid_parameter", `Versión de cursor desconocida: "${version}".`, 400, "cursor");
  }
  if (!id) {
    throw new PublicApiError("invalid_parameter", "El cursor está corrupto.", 400, "cursor");
  }

  const addedAt = new Date(isoDate);
  if (Number.isNaN(addedAt.getTime())) {
    throw new PublicApiError("invalid_parameter", "El cursor está corrupto.", 400, "cursor");
  }

  return { addedAt, id };
}

/**
 * `raw` es el query param `?limit=` tal cual. Sin valor o vacío -> `fallback`
 * (un cliente que no manda `limit` no debe explotar). Cualquier otro valor
 * inválido —no entero, <= 0, o por encima de `max`— es un **400**, no un
 * recorte silencioso: el contrato lo exige así para que un
 * cliente mal calibrado se entere de que no recibió lo que pidió, en vez de
 * creer que la página corta es todo lo que hay.
 *
 * `max` y `fallback` son parámetros porque cada endpoint tiene los suyos:
 * señales 25/100, vecinos 10/50, grafo 500/2000, historial 100/500.
 */
export function parseLimit(
  raw: string | null,
  options: { max?: number; fallback?: number; param?: string } = {},
): number {
  const { max = MAX_LIMIT, fallback = DEFAULT_LIMIT, param = "limit" } = options;
  if (raw === null || raw.trim() === "") return fallback;

  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > max) {
    throw new PublicApiError(
      "invalid_parameter",
      `El parámetro "${param}" debe ser un entero entre 1 y ${max}.`,
      400,
      param,
    );
  }
  return n;
}

/**
 * Cursor por id para las listas que NO ordenan por `addedAt` (temas,
 * snapshots). Prisma solo necesita el id de la fila de referencia: traduce ese
 * id a los valores de las columnas del `orderBy` y compara contra el par
 * completo, así que el cursor no tiene que cargar el valor de ordenamiento.
 *
 * Va con un prefijo distinto (`v1i`) a propósito: si alguien pega un cursor de
 * señales en `/themes` recibe un 400 claro en vez de una página silenciosamente
 * equivocada.
 */
const ID_CURSOR_VERSION = "v1i";

export function encodeIdCursor(id: string): string {
  return Buffer.from(`${ID_CURSOR_VERSION}|${id}`, "utf8").toString("base64url");
}

export function decodeIdCursor(rawCursor: string): string {
  const parts = Buffer.from(rawCursor, "base64url").toString("utf8").split("|");
  if (parts.length !== 2 || parts[0] !== ID_CURSOR_VERSION || !parts[1]) {
    throw new PublicApiError("invalid_parameter", "El cursor está corrupto.", 400, "cursor");
  }
  return parts[1];
}

/**
 * Prisma resuelve `cursor: { id }` leyendo la fila de referencia SIN el `where` de
 * la consulta (solo RLS la acota al tenant). Con un id de una señal `pending`, un
 * `member` obtendría una página no vacía si y solo si esa señal existe: un oráculo
 * pequeño pero real sobre material que para él no existe. Por eso, para quien no
 * ve pendientes, el cursor tiene que apuntar a una señal VISIBLE; si no, es el
 * mismo 400 que un cursor corrupto (no se distingue "no existe" de "no es para ti").
 *
 * Para `org_admin` no hace nada: ve el banco entero y su comportamiento con
 * cursores no cambia.
 *
 * Corre dentro de la `withOwner` del handler (recibe su `tx`).
 */
export async function assertCursorRowVisible(
  tx: TenantTx,
  cursorId: string,
  viewer: SignalViewer,
): Promise<void> {
  if (seesUnpublishedSignals(viewer)) return;
  const row = await tx.signal.findFirst({
    where: { AND: [{ id: cursorId }, signalVisibilityWhere(viewer)] },
    select: { id: true },
  });
  if (!row) {
    throw new PublicApiError("invalid_parameter", "El cursor está corrupto.", 400, "cursor");
  }
}
