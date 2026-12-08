import Link from "next/link";
import { redirect } from "next/navigation";
import { RequestResetForm } from "@/components/PasswordRecoveryForms";
import { getEffectiveRole } from "@/lib/require-user";

export const dynamic = "force-dynamic";
export const metadata = { title: "Recuperar contraseña", robots: { index: false, follow: false } };

// "¿Olvidaste tu contraseña?". También sirve a quien entró solo con magic link y
// nunca tuvo contraseña. Pública (fuera del matcher del proxy).
export default async function RecuperarPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string }>;
}) {
  if ((await getEffectiveRole()) !== null) redirect("/perfil");
  const { email } = await searchParams;

  return (
    <div data-section="login" className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-8 px-6 py-8">
      <header>
        <h1 className="section-title text-ink">Contraseña</h1>
        <p className="text-sm text-ink-subtle">
          ¿La olvidaste o nunca creaste una? Escribe tu correo y te mandamos un enlace para elegir una nueva.
        </p>
      </header>
      <RequestResetForm defaultEmail={typeof email === "string" ? email : ""} />
      <Link href="/login" className="label-mono text-ink-subtle hover:text-ink">
        ← Volver a entrar
      </Link>
    </div>
  );
}
