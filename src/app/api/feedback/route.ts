import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSessionContext } from "@/lib/require-user";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { FEEDBACK_RATE_LIMIT, parseFeedbackBody, sendFeedbackEmail } from "@/lib/feedback";

/**
 * Buzón de comentarios. Cualquier persona con sesión (no exige organización:
 * quien aún no tiene banco también puede escribir). No toca tablas de tenant ni
 * guarda nada: arma el contexto (persona, organización, página) y lo manda por
 * correo a la platform admin. Ver src/lib/feedback.ts.
 */
export async function POST(request: NextRequest) {
  const ctx = await getSessionContext();
  if (!ctx) {
    return NextResponse.json(
      { ok: false, error: "Necesitas una cuenta para mandar feedback" },
      { status: 401 },
    );
  }
  const { identity, membership } = ctx;

  const limit = await consumeRateLimit(`feedback:${identity.userId}`, FEEDBACK_RATE_LIMIT);
  if (limit.limited) {
    return NextResponse.json(
      { ok: false, error: "Mandaste varios comentarios seguidos. Intenta de nuevo en un rato." },
      { status: 429, headers: rateLimitHeaders(FEEDBACK_RATE_LIMIT) },
    );
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Cuerpo inválido" }, { status: 400 });
  }
  const parsed = parseFeedbackBody(raw);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  }

  // Organización (si hay una sola): `organizations` no es tabla de tenant, se
  // lee con el prisma global y el id de la org en el where.
  let orgName: string | null = null;
  let orgRole: string | null = null;
  if (membership.kind === "one") {
    const org = await prisma.organization.findUnique({
      where: { id: membership.orgId },
      select: { name: true },
    });
    orgName = org?.name ?? null;
    orgRole = membership.orgRole;
  }

  await sendFeedbackEmail(parsed.value, {
    personName: identity.name,
    personEmail: identity.email,
    orgName,
    orgRole,
    path: parsed.value.path,
  });
  // Sin Resend configurado el comentario solo queda en el log del servidor; la
  // persona no tiene por qué saberlo.
  return NextResponse.json({ ok: true });
}
