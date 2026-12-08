"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/senales", label: "Señales" },
  { href: "/senales/favoritos", label: "Favoritos" },
];

function isActive(href: string, pathname: string): boolean {
  if (href === "/senales") {
    return pathname === "/senales" || (pathname.startsWith("/senales/") && !pathname.startsWith("/senales/favoritos"));
  }
  return pathname.startsWith(href);
}

/**
 * Barra lateral de la sección de señales: la lista del banco publicado y los
 * favoritos de la persona. En móvil no hay costado: los links pasan a una fila
 * arriba del contenido.
 */
export function SenalesSidebar() {
  const pathname = usePathname();

  return (
    <aside className="flex w-52 shrink-0 flex-col gap-4 max-md:w-full">
      <nav className="flex flex-col border border-hairline bg-surface-1 max-md:flex-row">
        {LINKS.map((link) => {
          const active = isActive(link.href, pathname);
          return (
            <Link
              key={link.href}
              href={link.href}
              prefetch={false}
              aria-current={active ? "page" : undefined}
              className={`label-mono border-b border-hairline px-3 py-2.5 text-xs transition-colors duration-150 last:border-b-0 max-md:flex-1 max-md:border-b-0 max-md:border-r max-md:text-center max-md:last:border-r-0 ${
                active ? "bg-ink text-brand-white" : "text-ink-subtle hover:bg-surface-2 hover:text-ink"
              }`}
            >
              {link.label}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}
