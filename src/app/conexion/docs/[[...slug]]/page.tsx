import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireIdentityPage } from "@/lib/require-user";
import { DOCS_BASE, DOCS_NAV, flattenNav, getDocTitles, readDoc } from "@/lib/docs";
import { MdxContent } from "@/components/docs/MdxContent";
import { FeedbackBox } from "@/components/FeedbackBox";
import "../docs.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Conecta tu banco · tools4foresight",
  robots: { index: false, follow: false },
};

type Props = { params: Promise<{ slug?: string[] }> };

function hrefFor(slug: string): string {
  return slug === "index" ? DOCS_BASE : `${DOCS_BASE}/${slug}`;
}

export default async function DocsPage({ params }: Props) {
  // Cualquier persona con sesión: un member también genera claves en /perfil.
  await requireIdentityPage();

  const { slug: parts } = await params;
  const slug = parts?.join("/") || "index";

  const order = flattenNav(DOCS_NAV);
  if (!order.includes(slug)) notFound();

  const [titles, { data, body }] = await Promise.all([getDocTitles(order), readDoc(slug)]);
  const position = order.indexOf(slug);
  const prev = order[position - 1];
  const next = order[position + 1];
  const [method, endpoint] = data.api?.split(" ") ?? [];

  return (
    <div
      data-section="conexion"
      className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-8 sm:px-10 lg:flex-row"
    >
      <nav aria-label="Documentación" className="docs-nav lg:w-60 lg:shrink-0">
        <p className="label-mono text-ink">Conecta tu banco</p>
        {DOCS_NAV.map((group) => (
          <div key={group.group} className="flex flex-col gap-1">
            <p className="label-mono text-ink-tertiary">{group.group}</p>
            <ul className="flex flex-col">
              {group.pages.map((page) => (
                <li key={page}>
                  <Link
                    href={hrefFor(page)}
                    aria-current={page === slug ? "page" : undefined}
                    className="docs-nav-link"
                  >
                    {titles[page]}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <FeedbackBox />
      </nav>

      <article className="min-w-0 flex-1">
        <header className="mb-6 flex flex-col gap-2">
          <h1 className="section-title text-ink">{data.title}</h1>
          {data.description ? <p className="text-ink-subtle">{data.description}</p> : null}
          {method ? (
            <p className="docs-endpoint">
              <span className="label-mono">{method}</span>
              <code className="break-all">{endpoint}</code>
            </p>
          ) : null}
        </header>

        <div className="docs-prose">
          <MdxContent source={body} slugs={new Set(order)} />
        </div>

        <footer className="mt-12 flex justify-between gap-4 border-t border-hairline pt-6">
          {prev ? (
            <Link href={hrefFor(prev)} className="label-mono text-ink-subtle hover:text-ink">
              ← {titles[prev]}
            </Link>
          ) : (
            <span />
          )}
          {next ? (
            <Link href={hrefFor(next)} className="label-mono text-right text-ink-subtle hover:text-ink">
              {titles[next]} →
            </Link>
          ) : null}
        </footer>
      </article>
    </div>
  );
}
