"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LogoutButton } from "@/components/LogoutButton";
import { UserMenu } from "@/components/UserMenu";
import { GuideHelpButton } from "@/components/onboarding/guide-widget";
import { FeedbackDock } from "@/components/FeedbackDock";

// `section` empata con los bloques [data-section] de globals.css. El numero se
// muestra junto a la etiqueta: la nav es el indice del documento.
const ADMIN_ORG_SECTIONS = [
  { href: "/", label: "Catálogo", index: "01", section: "catalogo" },
  { href: "/enrich", label: "Análisis", index: "02", section: "enrich" },
  // /senales: el banco PUBLICADO tal como lo ven todas las personas de la org,
  // con favoritos por persona. Para la admin es la vista de lectora.
  { href: "/senales", label: "Señales", index: "03", section: "senales" },
  // El grafo recorre lo que sigue (decision de Frida, 2026-08-19).
  { href: "/grafo", label: "Grafo", index: "04", section: "grafo" },
  { href: "/horizontes", label: "Horizontes", index: "05", section: "horizontes" },
  { href: "/categorias", label: "Categorías", index: "06", section: "categorias" },
  { href: "/conexion", label: "Sistema", index: "07", section: "conexion" },
];

// `member` es lector: solo las vistas de lectura del banco publicado. Nada de
// análisis (/enrich) ni Sistema (/conexion).
const MEMBER_SECTIONS = [
  { href: "/", label: "Inicio", index: "01", section: "catalogo" },
  { href: "/senales", label: "Señales", index: "02", section: "senales" },
  { href: "/grafo", label: "Grafo", index: "03", section: "grafo" },
  { href: "/horizontes", label: "Horizontes", index: "04", section: "horizontes" },
  { href: "/categorias", label: "Categorías", index: "05", section: "categorias" },
  { href: "/metodologia", label: "Metodología", index: "06", section: "metodologia" },
];

// Solo platform_admin (Frida): panel de operación de la plataforma (PLAN Fase 5).
// No es una seccion de tenant, asi que va aparte de SECTIONS y se agrega al final
// solo para ese rol.
const ADMIN_SECTION = { href: "/admin", label: "Admin", index: "08", section: "admin" };

// Documentación de conexión (API/MCP): para cualquier persona con organización,
// member incluido. Va como enlace discreto a la derecha, no como sección numerada.
const DOCS_HREF = "/conexion/docs";

export function TopNav({
  role,
  orgRole,
  orgName,
  user,
}: {
  role: "user" | "platform_admin" | null;
  /** Rol dentro de la organización; null si hay sesión pero no (una) organización. */
  orgRole: "org_admin" | "member" | null;
  orgName: string | null;
  /** Usuario de la sesión de better-auth. */
  user: { name: string; email: string } | null;
}) {
  const pathname = usePathname();
  // Sin sesion (p.ej. en /login) no hay nada que navegar todavia: solo el logo.
  // Las secciones dependen del rol en la organización. Sin organización no hay
  // banco que navegar. La platform_admin suma el panel /admin.
  const base =
    orgRole === "org_admin" ? ADMIN_ORG_SECTIONS : orgRole === "member" ? MEMBER_SECTIONS : [];
  const sections = role === "platform_admin" ? [...base, ADMIN_SECTION] : base;

  return (
    <header
      // Ancla de scripts/onboarding-screenshots.ts: la captura tour-nav.png
      // recorta exactamente este nodo. No quitarlo al refactorizar el layout.
      data-onboarding="nav"
      className="sticky top-0 z-30 border-b border-ink bg-canvas/90 backdrop-blur"
    >
      {/* En movil la nav baja a una segunda fila de ancho completo (order-last) y
          scrollea horizontal si las secciones no caben; de md hacia arriba vuelve a
          ser la fila unica de siempre. */}
      {/* En md la fila unica va justa (logo + 4 secciones + sync + salir): gaps y
          paddings compactos hasta lg, donde ya sobra el espacio. */}
      <div className="mx-auto flex w-full max-w-[100rem] flex-wrap items-center gap-x-4 px-4 sm:px-6 md:flex-nowrap md:gap-5 md:px-6 lg:gap-8 lg:px-10">
        {/* El lockup completo, no un recorte: la nav es el unico lugar de la app con
            espacio horizontal suficiente para que se lea entero. */}
        <Link href="/" aria-label="AI The New Sexy — inicio" className="shrink-0 py-3 md:py-4">
          <Image src="/logo-aitns.png" alt="AI The New Sexy" width={488} height={176} priority className="h-9 w-auto sm:h-12" />
        </Link>

        {/* En movil la nav baja a una segunda fila como reticula de 2 columnas: todas
            las secciones visibles a la vez, sin scroll escondido (una franja que
            scrollea deja "04 Sistema" invisible en un iPhone y nada indica que exista).
            En md+ vuelve a ser la fila unica de siempre. */}
        <nav className="flex items-center self-stretch max-md:order-last max-md:grid max-md:w-full max-md:grid-cols-2 max-md:border-t max-md:border-hairline">
          {sections.map((section, index) => {
            const active =
              section.href === "/" ? pathname === "/" : pathname.startsWith(section.href);
            return (
              <Link
                key={section.href}
                href={section.href}
                data-section={section.section}
                aria-current={active ? "page" : undefined}
                className={`nav-label flex items-center gap-1.5 self-stretch whitespace-nowrap border-l border-hairline px-3 py-3 transition-colors duration-150 last:border-r max-md:border-l-0 max-md:last:border-r-0 ${
                  index % 2 === 1 ? "max-md:border-l" : ""
                } ${index >= 2 ? "max-md:border-t" : ""} md:px-4 md:py-4 ${
                  active ? "nav-label-active" : "text-ink-subtle hover:text-ink"
                }`}
              >
                <span className={active ? "text-brand-orange" : "text-ink-tertiary"}>
                  {section.index}
                </span>
                {section.label}
              </Link>
            );
          })}
        </nav>

        {role !== null ? (
          <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-4">
            {orgRole !== null && (
              <Link
                href={DOCS_HREF}
                aria-current={pathname.startsWith(DOCS_HREF) ? "page" : undefined}
                className={`nav-label whitespace-nowrap transition-colors duration-150 ${
                  pathname.startsWith(DOCS_HREF) ? "text-ink" : "text-ink-subtle hover:text-ink"
                }`}
              >
                Docs
              </Link>
            )}
            {/* Reabre la guía de configuración. Se pinta solo si el onboarding
                está montado (o sea, con sesión): ver src/components/onboarding. */}
            <GuideHelpButton />
            {user ? <UserMenu user={user} orgRole={orgRole} orgName={orgName} /> : <LogoutButton />}
            {/* Feedback global para toda persona con sesión (pestaña fija abajo a la izquierda). */}
            <FeedbackDock />
          </div>
        ) : pathname === "/login" ? null : (
          // Puerta de entrada para miembros desde la landing: sin esto el unico
          // camino a /login era el CTA de venta "Quiero acceso al banco".
          <Link
            href="/login"
            className="nav-label ml-auto border border-ink px-4 py-2 text-ink transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange hover:text-brand-white"
          >
            Entrar
          </Link>
        )}
      </div>
    </header>
  );
}
