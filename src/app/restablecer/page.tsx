import Link from "next/link";
import { ResetPasswordForm } from "@/components/PasswordRecoveryForms";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Nueva contraseña",
  robots: { index: false, follow: false },
  // El token va en la URL: que no viaje en el Referer.
  referrer: "no-referrer" as const,
};

// Destino del enlace del correo: better-auth valida el token en
// /api/auth/reset-password/:token y redirige aquí con ?token= o ?error=INVALID_TOKEN.
export default async function RestablecerPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const { token, error } = await searchParams;
  const valid = typeof token === "string" && token.length > 0 && !error;

  return (
    <div data-section="login" className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-8 px-6 py-8">
      <header>
        <h1 className="section-title text-ink">Nueva contraseña</h1>
        {valid && <p className="text-sm text-ink-subtle">Elige la contraseña con la que vas a entrar.</p>}
      </header>
      {valid ? (
        <ResetPasswordForm token={token} />
      ) : (
        <p className="text-sm text-danger">
          Ese enlace ya se usó o expiró.{" "}
          <Link href="/recuperar" className="underline underline-offset-2">
            Pide uno nuevo
          </Link>
          .
        </p>
      )}
    </div>
  );
}
