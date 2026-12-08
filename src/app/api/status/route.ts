import { NextResponse } from "next/server";
import { requireUserApi } from "@/lib/require-user";
import { withOwner } from "@/lib/tenant-db";

/**
 * `GET /api/status` — el estado del tenant de la sesión, en una sola llamada
 * (PLAN §3.13, §4.2): cuotas, pipeline, conteo de señales y últimas corridas.
 *
 * Antes esto leía `findFirst()` sin owner: con una sola cuenta daba igual, con N
 * tenants devolvía el estado de un desconocido. Ahora todo va por
 * `withOwner(orgId)`.
 *
 * Desde la Fase 3 ya no hay nada de X (conexión, cursor de ingesta, créditos):
 * las señales entran porque alguien de la organización pega enlaces.
 */
export async function GET() {
  const user = await requireUserApi();
  if (user instanceof NextResponse) return user;

  const ownerId = user.orgId;

  const tenant = await withOwner(ownerId, async (tx) => {
    const [quota, signalsCount, jobRuns] = await Promise.all([
      tx.userQuota.findFirst({ where: { ownerId } }),
      tx.signal.count({
        where: { ownerId, ...(user.orgRole === "member" ? { publishStatus: "published" } : {}) },
      }),
      tx.jobRun.findMany({
        where: { ownerId },
        orderBy: { createdAt: "desc" },
        take: 6,
        select: {
          id: true,
          job: true,
          status: true,
          startedAt: true,
          finishedAt: true,
          processed: true,
          remaining: true,
          error: true,
        },
      }),
    ]);
    return { quota, signalsCount, jobRuns };
  });

  return NextResponse.json({
    quota: tenant.quota
      ? {
          analyzeItems: {
            used: tenant.quota.analyzeUsedToday,
            limit: tenant.quota.analyzeItemsPerDay,
          },
          windowResetAt: tenant.quota.windowResetAt,
        }
      : null,

    pipelineEnabled: tenant.quota?.pipelineEnabled ?? false,
    graphDirtyAt: tenant.quota?.graphDirtyAt ?? null,
    lastManualSyncAt: tenant.quota?.lastManualSyncAt ?? null,
    lastGraphRefreshAt: tenant.quota?.lastGraphRefreshAt ?? null,

    signalsCount: tenant.signalsCount,
    jobRuns: tenant.jobRuns,
  });
}
