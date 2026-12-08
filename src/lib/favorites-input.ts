/**
 * Validación del body de /api/favoritos. Pura (sin base) para poder testearla.
 * Solo se acepta `signalId`: la persona y la organización salen de la sesión.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FavoriteBody = { ok: true; signalId: string } | { ok: false; error: string };

export function parseFavoriteBody(body: unknown): FavoriteBody {
  if (!body || typeof body !== "object") return { ok: false, error: "Body JSON inválido" };
  const signalId = (body as { signalId?: unknown }).signalId;
  if (typeof signalId !== "string" || signalId.trim() === "") return { ok: false, error: "Falta signalId" };
  const id = signalId.trim();
  // Los ids de señal son UUID (schema.prisma: @default(uuid())). Rechazar lo demás
  // evita ir a la base con basura.
  if (!UUID_RE.test(id)) return { ok: false, error: "signalId inválido" };
  return { ok: true, signalId: id };
}
