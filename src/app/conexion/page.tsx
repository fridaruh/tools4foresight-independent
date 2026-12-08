import Link from "next/link";
import { formatLongDate, truncate } from "@/lib/format";
import { RetryFetchButton } from "@/components/RetryFetchButton";
import { RunJobButton } from "@/components/RunJobButton";
import { PipelineToggle } from "@/components/PipelineToggle";
import { AnalysisPromptsEditor } from "@/components/AnalysisPromptsEditor";
import { getPromptOverrides, PROMPT_DEFAULTS } from "@/lib/analysis-prompts";
import { requireOrgAdminPage } from "@/lib/require-user";
import { withOwner } from "@/lib/tenant-db";

export const dynamic = "force-dynamic";

const JOB_LABELS: Record<string, string> = {
  // Corridas históricas: la ingesta de X ya no existe (Fase 3), pero sus filas
  // en job_runs se conservan.
  ingest: "Ingesta (histórico)",
  fetch: "Lectura de links",
  categorize: "Categorización",
  analyze: "Análisis",
  embed: "Embeddings",
  graph: "Grafo",
  tags: "Etiquetas",
};

const RUN_STATUS_LABELS: Record<string, string> = {
  queued: "en cola",
  running: "corriendo",
  ok: "ok",
  error: "error",
  budget: "cortado por tiempo",
};

export default async function ConexionPage() {
  const user = await requireOrgAdminPage();
  // El tenant es la organización: ownerId = orgId.
  const ownerId = user.orgId;

  const { quota, jobRuns, byFetchStatus, failed, total, promptOverrides } = await withOwner(
    ownerId,
    async (tx) => {
      const [quota, jobRuns, byFetchStatus, failed, total, promptOverrides] = await Promise.all([
        tx.userQuota.findFirst({ where: { ownerId } }),
        tx.jobRun.findMany({
          where: { ownerId },
          orderBy: { createdAt: "desc" },
          take: 10,
        }),
        tx.signal.groupBy({ by: ["fetchStatus"], where: { ownerId }, _count: { _all: true } }),
        tx.signal.findMany({
          where: { ownerId, fetchStatus: "failed" },
          orderBy: { addedAt: "desc" },
          take: 25,
          select: { id: true, title: true, url: true, domain: true },
        }),
        tx.signal.count({ where: { ownerId } }),
        getPromptOverrides(tx, ownerId),
      ]);
      return { quota, jobRuns, byFetchStatus, failed, total, promptOverrides };
    },
  );

  const counts = Object.fromEntries(byFetchStatus.map((row) => [row.fetchStatus, row._count._all]));

  return (
    <div
      data-section="conexion"
      className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-8 sm:px-10"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="section-title text-ink">Sistema</h1>
          <p className="text-sm text-ink-subtle">
            Carga de enlaces, tus cuotas del día y el historial de corridas.
          </p>
        </div>
        <Link
          href="/metodologia"
          className="nav-label border border-ink bg-ink px-3 py-1.5 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange"
        >
          Metodología →
        </Link>
      </header>

      <section className="flex flex-col gap-2 border border-hairline bg-surface-1 p-4">
        <h2 className="section-heading text-ink">Conecta tu banco a un agente</h2>
        <p className="text-sm text-ink-subtle">
          Lee el banco de tu organización desde Claude Desktop, Claude Code u otro cliente MCP, o
          desde tu propio código con la API pública. Las claves se crean en tu perfil.
        </p>
        <div className="flex flex-wrap gap-3 text-sm">
          <Link href="/conexion/docs" className="font-medium text-ink underline underline-offset-2 hover:text-brand-orange">
            Ver la documentación →
          </Link>
          <Link href="/perfil" className="text-ink-subtle underline underline-offset-2 hover:text-ink">
            Crear una API key
          </Link>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Cuotas del día</h2>
        {quota ? (
          <>
            <ul className="grid gap-2 sm:grid-cols-3">
              <li className="border border-hairline bg-surface-1 p-3">
                <p className="label-mono text-ink-tertiary">Señales en el banco</p>
                <p className="text-sm text-ink tabular-nums">{total}</p>
              </li>
              <li className="border border-hairline bg-surface-1 p-3">
                <p className="label-mono text-ink-tertiary">Análisis</p>
                <p className="text-sm text-ink tabular-nums">
                  {quota.analyzeUsedToday} / {quota.analyzeItemsPerDay}
                </p>
              </li>
            </ul>
            <p className="text-xs text-ink-tertiary">
              Se reinicia el {formatLongDate(quota.windowResetAt)}.
            </p>
            <PipelineToggle initialEnabled={quota.pipelineEnabled} />
          </>
        ) : (
          <p className="text-sm text-ink-subtle">Todavía no hay cuota asignada a tu cuenta.</p>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Correr los jobs a mano</h2>
        <p className="text-sm text-ink-subtle">
          Todo esto corre solo por cron todos los días; los botones son para no esperar.
        </p>
        <div className="flex flex-wrap gap-3">
          <RunJobButton path="/api/sync" label="Correr mi pipeline" />
          <RunJobButton path="/api/jobs/graph/now" label="Recalcular grafo" />
          <RunJobButton path="/api/jobs/tags/run" label="Generar etiquetas" />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Prompts del análisis</h2>
        <p className="text-sm text-ink-subtle">
          Los system prompts con los que el modelo escribe el «TL;DR», el «Impacto» y el «¿Por qué importa?».
          Edítalos y guarda: la siguiente generación (cron o botón) los usa tal cual. Lo ya
          generado no se reescribe. «Restaurar el original» vuelve al prompt con el que arrancó
          el sistema.
        </p>
        <AnalysisPromptsEditor
          tldr={{ value: promptOverrides.tldr, default: PROMPT_DEFAULTS.tldr }}
          impact={{ value: promptOverrides.impact, default: PROMPT_DEFAULTS.impact }}
          whyMatters={{ value: promptOverrides.why_matters, default: PROMPT_DEFAULTS.why_matters }}
        />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Extracción de contenido</h2>
        <ul className="flex flex-wrap gap-2 text-xs">
          {/* `not_applicable` solo existe en señales migradas de la ingesta de X
              (un like sin enlace externo): se muestra si queda alguna. */}
          {(["success", "pending", "failed", ...(counts.not_applicable ? ["not_applicable"] : [])] as const).map((status) => (
            <li
              key={status}
              className="label-mono border border-hairline bg-surface-1 px-3 py-1 text-ink-subtle"
            >
              {status}: <span className="tabular-nums text-ink">{counts[status] ?? 0}</span>
            </li>
          ))}
        </ul>

        {failed.length > 0 && (
          <>
            <p className="text-sm text-ink-subtle">
              Estos links fallaron (paywall, bloqueo de bots, sitio caído). El job automático no los
              reintenta solo:
            </p>
            <ul className="flex flex-col gap-2">
              {failed.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center gap-3 border border-hairline bg-surface-1 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-ink">{truncate(item.title ?? item.url, 100)}</p>
                    <p className="truncate text-xs text-ink-tertiary">
                      {item.domain} · {item.url}
                    </p>
                  </div>
                  <RetryFetchButton id={item.id} />
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Últimas corridas</h2>
        {jobRuns.length === 0 ? (
          <p className="text-sm text-ink-subtle">Todavía no corrió ningún job para tu cuenta.</p>
        ) : (
          <div className="overflow-x-auto border border-hairline">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead>
                <tr className="label-mono border-b border-hairline text-ink-tertiary">
                  <th className="px-3 py-2">Job</th>
                  <th className="px-3 py-2">Estado</th>
                  <th className="px-3 py-2">Procesado</th>
                  <th className="px-3 py-2">Restante</th>
                  <th className="px-3 py-2">Fecha</th>
                  <th className="px-3 py-2">Error</th>
                </tr>
              </thead>
              <tbody>
                {jobRuns.map((run) => (
                  <tr key={run.id} className="border-b border-hairline last:border-b-0">
                    <td className="px-3 py-2 text-ink">{JOB_LABELS[run.job] ?? run.job}</td>
                    <td className="px-3 py-2 text-ink-subtle">
                      {RUN_STATUS_LABELS[run.status] ?? run.status}
                    </td>
                    <td className="px-3 py-2 tabular-nums text-ink-subtle">{run.processed}</td>
                    <td className="px-3 py-2 tabular-nums text-ink-subtle">{run.remaining}</td>
                    <td className="px-3 py-2 text-ink-subtle">
                      {formatLongDate(run.startedAt ?? run.createdAt)}
                    </td>
                    <td className="max-w-[200px] truncate px-3 py-2 text-xs text-danger">
                      {run.error ? truncate(run.error, 80) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
