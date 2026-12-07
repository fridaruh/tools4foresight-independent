import type { Metadata } from "next";
import Script from "next/script";
import { IBM_Plex_Mono, Inter, Inter_Tight } from "next/font/google";
import "./globals.css";
import { TopNav } from "@/components/TopNav";
import { Onboarding, OnboardingProvider } from "@/components/onboarding";
import { getOnboardingFacts } from "@/lib/onboarding/facts";
import { getSessionContext } from "@/lib/require-user";
import { prisma } from "@/lib/prisma";

// Las tres voces del sistema (DESIGN.md §5). Una sola familia por funcion en toda la
// app: la variedad tipografica por pantalla que habia antes contradice el "sistematico
// y modular" de la marca.

// Cuerpo, tablas, prosa larga.
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
});

/**
 * Display: titulos y cifras grandes.
 *
 * La marca pide Suisse Intl, que es de licencia comercial y no esta en Google Fonts.
 * Inter Tight es la sustituta mas cercana disponible: misma familia neo-grotesca,
 * anchos mas cerrados que Inter, aguanta el peso Bold en tamaños grandes. Si Frida
 * compra la licencia de Suisse, se cambia aqui y en `--font-display`.
 */
const interTight = Inter_Tight({
  variable: "--font-inter-tight",
  subsets: ["latin"],
  weight: ["400", "500", "700"],
});

// Sistema: labels, metadata, navegacion, numeros, estados. Es la que le da a la
// interfaz el tono de documentacion tecnica.
const plexMono = IBM_Plex_Mono({
  variable: "--font-plex-mono",
  subsets: ["latin"],
  weight: ["400", "500"],
});

export const metadata: Metadata = {
  title: "Tools 4 Foresight — Señales, no ruido",
  description:
    "Banco curado de señales sobre IA, tecnología y cultura, con análisis de impacto — no solo el link.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Sesión de la PERSONA (identity) y, si la hay, su organización. Una persona
  // sin organización (o con varias) tiene sesión pero no banco: ve solo el
  // logo y la salida, y las páginas la mandan a /sin-organizacion.
  const ctx = await getSessionContext();
  const identity = ctx?.identity ?? null;
  const sessionUser =
    ctx && ctx.membership.kind === "one"
      ? { ...ctx.identity, orgId: ctx.membership.orgId, orgRole: ctx.membership.orgRole }
      : null;
  const role = identity?.role ?? null;
  const orgRole = sessionUser?.orgRole ?? null;

  // Nombre de la organización para la nav. `organizations` no tiene RLS: prisma
  // global y siempre con `id` en el where (CLAUDE.md §1).
  const orgName = sessionUser
    ? ((
        await prisma.organization
          .findUnique({ where: { id: sessionUser.orgId }, select: { name: true } })
          .catch(() => null)
      )?.name ?? null)
    : null;

  // El onboarding se superpone a la app: no tiene ruta propia ni gate en el
  // proxy, y sin sesión no se monta nada. Las "facts" son el estado real del
  // tenant (X conectada, key guardada, señales publicadas…), con las que la
  // guía verifica sus tareas en vez de creerle a un checkbox — ver
  // src/lib/onboarding/facts.ts.
  // La guía es de quien configura el banco (X, claves, análisis): solo org_admin.
  const showOnboarding = sessionUser?.orgRole === "org_admin";
  const facts = sessionUser && showOnboarding ? await getOnboardingFacts(sessionUser.orgId) : null;

  const nav = (
    <TopNav
      role={role}
      orgRole={orgRole}
      orgName={orgName}
      user={identity ? { name: identity.name, email: identity.email } : null}
    />
  );

  return (
    <html
      lang="es"
      className={`${inter.variable} ${interTight.variable} ${plexMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-canvas text-ink">
        <Script
          src="https://datafa.st/js/script.js"
          data-website-id="dfid_rzE4VOYg4sdJXuBPrTH6Q"
          data-domain="tools4foresight.com"
          strategy="afterInteractive"
        />
        {sessionUser && facts ? (
          // La clave de localStorage del onboarding es por PERSONA (userId), no por org.
          <OnboardingProvider userId={sessionUser.userId} facts={facts}>
            {nav}
            {children}
            <Onboarding />
          </OnboardingProvider>
        ) : (
          <>
            {nav}
            {children}
          </>
        )}
      </body>
    </html>
  );
}
