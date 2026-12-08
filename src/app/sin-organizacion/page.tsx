import { redirect } from "next/navigation";
import { LogoutButton } from "@/components/LogoutButton";
import { JoinWithInviteForm } from "@/components/InvitationAcceptForms";
import { getSessionContext } from "@/lib/require-user";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

/**
 * Destino de una persona con sesión pero sin (una única) organización. Solo
 * exige identidad: es justo la página a la que los guards de banco mandan a
 * quien no tiene a dónde entrar, así que NO puede pedir organización.
 */
export default async function SinOrganizacionPage({
  searchParams,
}: {
  searchParams: Promise<{ motivo?: string }>;
}) {
  const ctx = await getSessionContext();
  if (!ctx) redirect("/login");
  // Si ya tiene exactamente una organización, no hay nada que esperar aquí.
  if (ctx.membership.kind === "one") redirect("/");

  const { motivo } = await searchParams;
  const varias = motivo === "varias" || ctx.membership.kind === "many";

  return (
    <div
      data-section="sin-organizacion"
      className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-6 py-8"
    >
      <header>
        <h1 className="section-title text-ink">
          {varias ? "Varias organizaciones" : "Sin organización"}
        </h1>
        <p className="mt-1 text-sm text-ink-subtle">{ctx.identity.email}</p>
      </header>

      <div className="focus-frame flex flex-col gap-3 bg-surface-1 p-5">
        {varias ? (
          <>
            <p className="text-sm text-ink">
              Tu cuenta pertenece a más de una organización y todavía no podemos elegir por ti a cuál
              entrar.
            </p>
            <p className="text-sm text-ink-subtle">
              Escribe a soporte para que dejen tu cuenta en una sola organización.
            </p>
          </>
        ) : (
          <>
            <p className="text-sm text-ink">Tu cuenta aún no pertenece a ninguna organización.</p>
            <p className="text-sm text-ink-subtle">
              Para ver un banco de señales necesitas una invitación de su organización. Si te
              mandaron un enlace, pégalo aquí; si te invitaron por correo, abre el enlace del
              correo con esta misma cuenta ({ctx.identity.email}).
            </p>
          </>
        )}
      </div>

      {!varias && (
        <div className="flex flex-col gap-3">
          <JoinWithInviteForm />
        </div>
      )}

      <div>
        <LogoutButton />
      </div>
    </div>
  );
}
