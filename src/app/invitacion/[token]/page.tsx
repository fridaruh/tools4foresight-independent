import Link from "next/link";
import { LogoutButton } from "@/components/LogoutButton";
import { AcceptInvitationButton, ClaimInvitationForm } from "@/components/InvitationAcceptForms";
import { ResendVerification } from "@/components/EmailVerification";
import { getInvitationPreview, statusError } from "@/lib/invitations";
import { getSessionContext } from "@/lib/require-user";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Invitación",
  robots: { index: false, follow: false },
  // El token va en el path: que no viaje en el Referer a ningún lado.
  referrer: "no-referrer" as const,
};

/**
 * /invitacion/[token]: pública (fuera del matcher del proxy) para que quien no
 * tiene cuenta vea a qué la invitan y pueda entrar o registrarse; `from` la trae
 * de vuelta aquí. Aceptar (POST /api/invitations/accept) sí exige sesión.
 */
export default async function InvitacionPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [preview, ctx] = await Promise.all([getInvitationPreview(token), getSessionContext()]);
  const here = `/invitacion/${token}`;

  let body: React.ReactNode;
  let title = "Invitación";

  if (!preview.found) {
    body = <p className="text-sm text-danger">Ese enlace de invitación no existe. Revisa que lo copiaste completo.</p>;
  } else if (preview.status !== "pending") {
    body = <p className="text-sm text-danger">{statusError(preview.status).message}</p>;
  } else {
    title = `Únete a ${preview.orgName}`;
    const roleText = preview.role === "org_admin" ? "como org_admin" : "como miembro";
    const intro = (
      <p className="text-sm text-ink">
        Te invitaron a <strong>{preview.orgName}</strong> en tools4foresight, {roleText}.
        {preview.kind === "email" && preview.email && <> La invitación es para {preview.email}.</>}
      </p>
    );

    if (!ctx && preview.kind === "email" && preview.email) {
      // Invitación por correo: se crea la cuenta aquí mismo, sin correo de
      // verificación (el enlace es de un uso y está atado a este email).
      const loginHref = `/login?from=${encodeURIComponent(here)}&email=${encodeURIComponent(preview.email)}`;
      body = (
        <>
          {intro}
          <p className="text-sm text-ink-subtle">Elige tu nombre y una contraseña para entrar.</p>
          <ClaimInvitationForm token={token} email={preview.email} orgName={preview.orgName} />
          <p className="text-sm text-ink-subtle">
            ¿Ya tienes cuenta con este correo?{" "}
            <Link href={loginHref} className="underline underline-offset-2 hover:text-ink">
              Entra aquí
            </Link>
            .
          </p>
        </>
      );
    } else if (!ctx) {
      const emailQuery = preview.kind === "email" && preview.email ? `&email=${encodeURIComponent(preview.email)}` : "";
      const from = `from=${encodeURIComponent(here)}${emailQuery}`;
      body = (
        <>
          {intro}
          <p className="text-sm text-ink-subtle">
            Entra o crea tu cuenta{preview.kind === "email" ? " con ese correo" : ""} y vuelves aquí para aceptar.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link
              href={`/registro?${from}`}
              className="label-mono border border-ink bg-ink px-3 py-2 text-brand-white transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange"
            >
              Crear cuenta
            </Link>
            <Link
              href={`/login?${from}`}
              className="label-mono border border-hairline px-3 py-2 text-ink-subtle transition-colors duration-150 hover:border-ink hover:text-ink"
            >
              Ya tengo cuenta
            </Link>
          </div>
        </>
      );
    } else if (ctx.membership.kind === "one" && ctx.membership.orgId === preview.orgId) {
      body = (
        <>
          <p className="text-sm text-ink">Ya perteneces a {preview.orgName}.</p>
          <Link href="/" className="label-mono text-ink-subtle hover:text-ink">
            Ir al banco →
          </Link>
        </>
      );
    } else if (ctx.membership.kind !== "none") {
      body = (
        <>
          {intro}
          <p className="text-sm text-danger">
            Ya perteneces a otra organización. Hoy cada persona pertenece a una sola: para aceptar tendrías que salir
            primero de la tuya.
          </p>
        </>
      );
    } else if (!ctx.identity.emailVerified) {
      body = (
        <>
          {intro}
          <p className="text-sm text-danger">
            Antes de aceptar tienes que verificar tu correo ({ctx.identity.email}). Pide un enlace nuevo:
            llega en un minuto.
          </p>
          <ResendVerification email={ctx.identity.email} from={here} />
        </>
      );
    } else if (
      preview.kind === "email" &&
      preview.email &&
      preview.email.toLowerCase() !== ctx.identity.email.toLowerCase()
    ) {
      body = (
        <>
          {intro}
          <p className="text-sm text-danger">
            Entraste como {ctx.identity.email}. Cierra sesión y entra con {preview.email} para aceptar.
          </p>
          <div>
            <LogoutButton redirectTo={`/login?from=${encodeURIComponent(here)}&email=${encodeURIComponent(preview.email)}`} />
          </div>
        </>
      );
    } else {
      body = (
        <>
          {intro}
          <p className="text-sm text-ink-subtle">Vas a entrar como {ctx.identity.email}.</p>
          <AcceptInvitationButton token={token} orgName={preview.orgName} />
        </>
      );
    }
  }

  return (
    <div data-section="invitacion" className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-6 py-8">
      <header>
        <h1 className="section-title text-ink">{title}</h1>
      </header>
      <div className="focus-frame flex flex-col gap-4 bg-surface-1 p-5">{body}</div>
    </div>
  );
}
