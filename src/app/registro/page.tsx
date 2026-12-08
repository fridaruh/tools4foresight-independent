import Link from "next/link";
import { redirect } from "next/navigation";
import { RegisterForm } from "@/components/PasswordAuthForms";
import { getEffectiveRole } from "@/lib/require-user";
import { prefillEmail, safeInternalPath } from "@/lib/safe-redirect";

export const metadata = { robots: { index: false, follow: false } };

// Registro con email + contraseña. Crea solo a la PERSONA: el banco es de una
// organización, y se entra a una por invitación (o porque la plataforma la crea).
// Si viene de una invitación, `from` la trae de vuelta a /invitacion/<token>.
export default async function RegistroPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; email?: string }>;
}) {
  const { from, email } = await searchParams;
  const redirectTo = safeInternalPath(from);
  const defaultEmail = prefillEmail(email);
  const carry = new URLSearchParams();
  if (redirectTo !== "/") carry.set("from", redirectTo);
  if (defaultEmail) carry.set("email", defaultEmail);
  const loginHref = carry.toString() ? `/login?${carry.toString()}` : "/login";
  const fromInvitation = redirectTo.startsWith("/invitacion/");

  const role = await getEffectiveRole();
  if (role !== null) redirect(redirectTo);

  return (
    <div
      data-section="login"
      className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-8 px-6 py-8"
    >
      <header>
        <h1 className="section-title text-ink">Crear cuenta</h1>
        <p className="text-sm text-ink-subtle">
          {fromInvitation
            ? "Tu nombre, email y una contraseña. Después aceptas la invitación."
            : "Tu nombre, email y una contraseña."}
        </p>
      </header>

      <RegisterForm redirectTo={redirectTo} defaultEmail={defaultEmail} />

      <p className="text-sm text-ink-subtle">
        ¿Ya tienes cuenta?{" "}
        <Link href={loginHref} className="underline underline-offset-2 hover:text-ink">
          Entra aquí
        </Link>
        .
      </p>
    </div>
  );
}
