import Link from "next/link";
import { redirect } from "next/navigation";
import { safeInternalPath } from "@/lib/safe-redirect";

export const dynamic = "force-dynamic";
export const metadata = { title: "Verificar correo", robots: { index: false, follow: false } };

const ERROR_LABEL: Record<string, string> = {
  TOKEN_EXPIRED: "Ese enlace expiró (dura 24 horas).",
  INVALID_TOKEN: "Ese enlace no es válido o ya se usó.",
  USER_NOT_FOUND: "No encontramos esa cuenta.",
};

/**
 * Destino del enlace del correo de verificación (/api/auth/verify-email). Sin
 * `error`, better-auth ya marcó el correo y abrió sesión: se sigue a `from`
 * (validado; p. ej. /invitacion/<token>). Con `error`, se explica y se manda a
 * /login, donde el intento sin verificar ofrece reenviar.
 */
export default async function VerificarCorreoPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; from?: string }>;
}) {
  const { error, from } = await searchParams;
  const target = safeInternalPath(from);
  if (!error) redirect(target);

  const loginHref = target === "/" ? "/login" : `/login?from=${encodeURIComponent(target)}`;
  return (
    <div data-section="login" className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-6 py-8">
      <header>
        <h1 className="section-title text-ink">Verificar correo</h1>
      </header>
      <p className="text-sm text-danger">{ERROR_LABEL[error] ?? "No se pudo verificar el correo."}</p>
      <p className="text-sm text-ink-subtle">
        Entra con tu email y contraseña: te ofrecemos mandar un enlace nuevo.{" "}
        <Link href={loginHref} className="underline underline-offset-2 hover:text-ink">
          Ir a entrar
        </Link>
        .
      </p>
    </div>
  );
}
