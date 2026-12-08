import { requireOrgAdminPage } from "@/lib/require-user";
import { prisma } from "@/lib/prisma";
import { listOrgMembers } from "@/lib/team";
import { TeamMembers } from "@/components/TeamMembers";
import { InvitationsPanel } from "@/components/InvitationsPanel";

export const dynamic = "force-dynamic";
export const metadata = { title: "Equipo", robots: { index: false, follow: false } };

/**
 * /equipo: la administración de MI organización (solo org_admin; un member va a
 * "/"). Miembros (rol, quitar) e invitaciones (correo, enlace, revocar).
 * `organizations`/`memberships` sin RLS: todo con `user.orgId` en el `where`.
 */
export default async function EquipoPage() {
  const user = await requireOrgAdminPage();
  const [org, members] = await Promise.all([
    prisma.organization.findUnique({ where: { id: user.orgId }, select: { name: true } }),
    listOrgMembers(user.orgId),
  ]);

  return (
    <div data-section="equipo" className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-8 sm:px-10">
      <header>
        <h1 className="section-title text-ink">Equipo</h1>
        <p className="text-sm text-ink-subtle">
          {org?.name ?? "Tu organización"} · {members.length} {members.length === 1 ? "persona" : "personas"}
        </p>
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Miembros</h2>
        <p className="text-sm text-ink-subtle">
          Todas ven el banco completo; org_admin además gestiona el equipo. La organización siempre necesita al
          menos un org_admin.
        </p>
        <TeamMembers
          members={members.map(({ userId, name, email, role }) => ({ userId, name, email, role }))}
          currentUserId={user.userId}
        />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="section-heading text-ink">Invitar</h2>
        <InvitationsPanel apiBase="/api/equipo/invitations" />
      </section>
    </div>
  );
}
