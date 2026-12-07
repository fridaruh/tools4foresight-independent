import { requirePlatformAdminPage } from "@/lib/require-user";
import { withPlatformBypass } from "@/lib/tenant-db";
import { getAdminOverview } from "@/lib/admin-service";
import { isXCreditsDepleted } from "@/lib/platform-flags";
import { AdminTenantsTable, type AdminTenantDTO } from "@/components/AdminTenantsTable";
import { AdminXCreditsFlag } from "@/components/AdminXCreditsFlag";
import { AdminCreateOrganizationForm } from "@/components/AdminCreateOrganizationForm";
import { AdminConsumoSection } from "@/components/AdminConsumoSection";
import { currentMonth, getPlatformMonth } from "@/lib/telemetry-report";

export const dynamic = "force-dynamic";

/**
 * `/admin` (PLAN 5.1): panel de operación de la plataforma. Solo
 * `platform_admin` (Frida) — la guardia la pone `requirePlatformAdminPage`, no
 * el `ownerId` de nadie: esto es "operar la plataforma", no "ver mi banco".
 *
 * Todo sale de `withPlatformBypass`: es la única forma legítima de ver todos
 * los tenants a la vez (ver src/lib/tenant-db.ts).
 */
export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ mes?: string }>;
}) {
  await requirePlatformAdminPage();
  const { mes } = await searchParams;
  const current = currentMonth();
  const month = mes && /^\d{4}-(0[1-9]|1[0-2])$/.test(mes) ? mes : current;
  const consumo = await getPlatformMonth(month);

  const [{ totals, tenants }, xCreditsDepleted] = await Promise.all([
    withPlatformBypass((tx) => getAdminOverview(tx)),
    isXCreditsDepleted(),
  ]);

  const tenantDtos: AdminTenantDTO[] = tenants.map((t) => ({
    orgId: t.orgId,
    name: t.name,
    focus: t.focus,
    billing: t.billing,
    members: t.members,
    xConnected: t.xConnected,
    xUsername: t.xUsername,
    itemsTotal: t.itemsTotal,
    itemsPublished: t.itemsPublished,
    lastJobRun: t.lastJobRun ? { ...t.lastJobRun, at: t.lastJobRun.at.toISOString() } : null,
    pipelineEnabled: t.pipelineEnabled,
    quota: t.quota,
    usage30d: t.usage30d,
  }));

  return (
    <div
      data-section="admin"
      className="mx-auto flex w-full max-w-[100rem] flex-1 flex-col gap-8 px-6 py-8 sm:px-10"
    >
      <header>
        <h1 className="section-title text-ink">Admin</h1>
        <p className="text-sm text-ink-subtle">
          Operación de la plataforma: organizaciones, miembros, uso, cuotas y el flag global de créditos de X.
        </p>
      </header>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Organizaciones</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{totals.tenants}</p>
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Activos 7d</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{totals.active7d}</p>
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Páginas X hoy</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">{totals.xPagesToday}</p>
        </div>
        <div className="border border-hairline bg-surface-1 p-4">
          <p className="label-mono text-ink-tertiary">Tokens OpenAI 30d</p>
          <p className="mt-1 text-2xl font-medium tabular-nums text-ink">
            {totals.openaiTokens30d.toLocaleString("es-MX")}
          </p>
        </div>
      </section>

      <AdminXCreditsFlag initialDepleted={xCreditsDepleted} />

      <AdminConsumoSection report={consumo} current={current} />

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Nueva organización</h2>
        <p className="text-sm text-ink-subtle">
          Solo tú creas organizaciones. El primer org_admin tiene que haberse registrado ya y no
          pertenecer a otra organización.
        </p>
        <AdminCreateOrganizationForm />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Organizaciones</h2>
        <p className="text-sm text-ink-subtle">
          Uso de los últimos 30 días por tipo de evento (x_page, ollama_call, openai_embed). Edita
          la cuota y guarda: aplica en la próxima corrida del pipeline.
        </p>
        <AdminTenantsTable tenants={tenantDtos} />
      </section>
    </div>
  );
}
