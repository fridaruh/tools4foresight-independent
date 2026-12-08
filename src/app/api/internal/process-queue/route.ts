import { NextRequest, NextResponse } from "next/server";
import { isCronRequest } from "@/lib/cron-auth";
import { withOwner } from "@/lib/tenant-db";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { pendingClaimableWhere, scheduleProcessing } from "@/lib/process-queue";
import { CHAIN_BATCH_SIZE, CHAIN_WINDOW_MS, MAX_CHAIN_DEPTH, MAX_LINKS_PER_HOUR } from "@/lib/queue-chain";

// Tope del procesamiento en segundo plano (`after()`): ver process-queue.ts.
export const maxDuration = 300;

/**
 * Un eslabón de la cadena de la cola (ver src/lib/queue-chain.ts). Solo con
 * `Authorization: Bearer <CRON_SECRET>`: no acepta sesión de usuario. Está fuera del
 * matcher de src/proxy.ts (sin cookie) y se protege aquí.
 *
 * Body: `{ orgId, depth }`. Toma las señales pendientes y reclamables de la
 * organización (más antiguas primero, hasta CHAIN_BATCH_SIZE), responde 202 y las
 * procesa con `scheduleProcessing`, que a su vez se reencadena si quedan.
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  if (!isCronRequest(request)) {
    return NextResponse.json({ ok: false, error: "No autorizado" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { orgId?: unknown; depth?: unknown } | null;
  const orgId = typeof body?.orgId === "string" ? body.orgId : "";
  const depth = Number(body?.depth);
  if (!orgId || !Number.isInteger(depth) || depth < 1) {
    return NextResponse.json({ ok: false, error: "Body inválido: { orgId, depth >= 1 }" }, { status: 400 });
  }
  if (depth > MAX_CHAIN_DEPTH) {
    console.warn(`[queue-chain] org=${orgId} profundidad ${depth} > ${MAX_CHAIN_DEPTH}: cadena cortada`);
    return NextResponse.json({ ok: false, error: "Profundidad máxima de la cadena" }, { status: 429 });
  }

  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) return NextResponse.json({ ok: false, error: "Organización no existe" }, { status: 404 });

  const limit = await consumeRateLimit(`queue-chain:${orgId}`, { windowMs: CHAIN_WINDOW_MS, max: MAX_LINKS_PER_HOUR });
  if (limit.limited) {
    console.warn(`[queue-chain] org=${orgId} superó ${MAX_LINKS_PER_HOUR} eslabones/hora: cadena cortada`);
    return NextResponse.json({ ok: false, error: "Tope de eslabones por hora" }, { status: 429 });
  }

  const rows = await withOwner(orgId, (tx) =>
    tx.signal.findMany({
      where: { ownerId: orgId, ...pendingClaimableWhere() },
      orderBy: [{ addedAt: "asc" }, { id: "asc" }],
      take: CHAIN_BATCH_SIZE,
      select: { id: true },
    }),
  );
  if (rows.length === 0) return NextResponse.json({ ok: true, queued: 0 }, { status: 202 });

  console.log(`[queue-chain] org=${orgId} eslabón ${depth} (${limit.count}/${MAX_LINKS_PER_HOUR} en la hora): ${rows.length} señales`);
  scheduleProcessing(orgId, rows.map((row) => row.id), { startedAt, chainDepth: depth });
  return NextResponse.json({ ok: true, queued: rows.length, depth }, { status: 202 });
}
