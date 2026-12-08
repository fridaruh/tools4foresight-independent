import Link from "next/link";
import { redirect } from "next/navigation";
import { MagicLinkForm } from "@/components/MagicLinkForm";
import { PasswordLoginForm } from "@/components/PasswordAuthForms";
import { getEffectiveRole } from "@/lib/require-user";
import { prefillEmail, safeInternalPath } from "@/lib/safe-redirect";

// Adonde redirige el verify del magic link cuando el token no sirve (ver
// errorCallbackURL en MagicLinkForm). Sin esto el error caia en "/" y la landing
// lo ignoraba: parecia que el login "no hacia nada".
const MAGIC_ERROR_LABEL: Record<string, string> = {
  INVALID_TOKEN: "Ese enlace ya se usó o expiró (dura 10 minutos). Pide uno nuevo.",
  EXPIRED_TOKEN: "Ese enlace ya expiró (dura 10 minutos). Pide uno nuevo.",
  failed_to_create_session: "No se pudo crear la sesión. Intenta de nuevo.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; from?: string; email?: string; restablecida?: string }>;
}) {
  const { error, from, email, restablecida } = await searchParams;
  // "/" por default, o de vuelta a donde el proxy interrumpió (`from`): p. ej. una
  // invitación (/invitacion/<token>).
  const redirectTo = safeInternalPath(from);
  const defaultEmail = prefillEmail(email);

  // Con sesión activa no hay nada que pedir aquí. (El proxy no cubre /login, así
  // que el redirect vive en la propia página.)
  const role = await getEffectiveRole();
  if (role !== null) redirect(redirectTo);

  const magicError = error ? MAGIC_ERROR_LABEL[error] : undefined;
  const carry = new URLSearchParams();
  if (redirectTo !== "/") carry.set("from", redirectTo);
  if (defaultEmail) carry.set("email", defaultEmail);
  const carryQuery = carry.toString() ? `?${carry.toString()}` : "";

  return (
    <div
      data-section="login"
      className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-8 px-6 py-8"
    >
      <header>
        <h1 className="section-title text-ink">Acceso</h1>
        <p className="text-sm text-ink-subtle">Entra con tu email y contraseña.</p>
      </header>

      {restablecida === "1" && (
        <p className="text-sm text-ink">Contraseña guardada. Entra con la nueva.</p>
      )}
      {magicError && <p className="text-sm text-danger">{magicError}</p>}

      <div className="flex flex-col gap-2">
        <PasswordLoginForm redirectTo={redirectTo} defaultEmail={defaultEmail} />
        <Link
          href={defaultEmail ? `/recuperar?email=${encodeURIComponent(defaultEmail)}` : "/recuperar"}
          className="self-start text-xs text-ink-subtle underline underline-offset-2 hover:text-ink"
        >
          ¿Olvidaste tu contraseña?
        </Link>
      </div>

      <p className="text-sm text-ink-subtle">
        ¿No tienes cuenta?{" "}
        <Link href={`/registro${carryQuery}`} className="underline underline-offset-2 hover:text-ink">
          Regístrate aquí
        </Link>
        .
      </p>

      {/* El magic link sigue disponible para quien ya entraba así (o no quiere
          contraseña): si el email no tiene cuenta, verificar el link la crea. */}
      <details className="text-sm text-ink-subtle">
        <summary className="label-mono cursor-pointer text-ink-tertiary">
          Prefiero un enlace por email (sin contraseña)
        </summary>
        <div className="mt-3">
          <MagicLinkForm redirectTo={redirectTo} />
        </div>
      </details>
    </div>
  );
}
