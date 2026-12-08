import type { Metadata } from "next";
import Link from "next/link";
import { cache } from "react";
import { notFound } from "next/navigation";
import { requireUserPage } from "@/lib/require-user";
import { loadSenalDetail } from "@/lib/senales";
import { isFavorite } from "@/lib/favorites";
import { HORIZON_LABELS } from "@/lib/horizons";
import { formatLongDate, sourceLabel } from "@/lib/format";
import { signalTitle } from "@/lib/board-item";
import { pestelDimension } from "@/config/pestel";
import { CategoryBadge } from "@/components/CategoryBadge";
import { FavoriteToggle } from "@/components/FavoriteToggle";
import { PreviewThumb } from "@/components/PreviewThumb";

export const dynamic = "force-dynamic";

const NOINDEX = { index: false, follow: false } as const;

const STRENGTH_LABEL = { fuerte: "relación fuerte", media: "relación media", debil: "relación débil" } as const;

/**
 * Una sola lectura por request aunque la pidan `generateMetadata` y la página.
 * `null` = no existe, es de otra organización o no está publicada: los tres dan
 * el mismo 404, para todos los roles (/senales solo muestra lo publicado).
 */
const load = cache(async (orgId: string, id: string) => loadSenalDetail(orgId, id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const user = await requireUserPage();
  const detail = await load(user.orgId, id);
  if (!detail) return { robots: NOINDEX };
  return { title: signalTitle(detail.signal), robots: NOINDEX };
}

export default async function SenalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUserPage();
  const detail = await load(user.orgId, id);
  if (!detail) notFound();

  const { signal, cluster, horizon, neighbors } = detail;
  const favorited = await isFavorite({ orgId: user.orgId, userId: user.userId }, signal.id);
  const hasTitle = Boolean(signal.title?.trim());

  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <Link href="/senales" className="label-mono text-xs text-ink-subtle hover:text-ink">
        ← Señales
      </Link>

      <header className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CategoryBadge category={signal.category} />
            {horizon && (
              <span className="label-mono border border-ink px-1.5 py-0.5 text-[10px] text-ink" title={HORIZON_LABELS[horizon].long}>
                {HORIZON_LABELS[horizon].short}
              </span>
            )}
            {signal.pestel.map((key) => {
              const dim = pestelDimension(key);
              return dim ? (
                <span key={key} className="label-mono border border-hairline px-1.5 py-0.5 text-[10px] text-ink-muted">
                  {dim.letter} · {dim.label}
                </span>
              ) : null;
            })}
          </div>
          <h1 className={`section-title text-ink ${hasTitle ? "" : "break-all"}`}>{signalTitle(signal)}</h1>
          <p className="text-xs text-ink-tertiary">
            {signal.domain} · Entró al banco el {formatLongDate(signal.addedAt)} ({sourceLabel(signal.source)})
          </p>
        </div>
        <div className="shrink-0">
          <FavoriteToggle signalId={signal.id} initialFavorited={favorited} />
        </div>
      </header>

      {signal.imageUrl && <PreviewThumb src={signal.imageUrl} className="max-h-80 w-full border border-hairline" />}

      <a
        href={signal.url}
        target="_blank"
        rel="noopener noreferrer"
        className="label-mono inline-flex w-fit items-center border border-ink px-3 py-2 text-xs text-ink transition-colors duration-150 hover:border-brand-orange hover:bg-brand-orange hover:text-brand-white"
      >
        Leer el original ↗
      </a>

      {signal.notes && (
        <Section title="Nota">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{signal.notes}</p>
        </Section>
      )}

      {signal.tldr && (
        <Section title="TL;DR">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{signal.tldr}</p>
        </Section>
      )}

      {signal.whyMatters && (
        <Section title="¿Por qué importa?">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{signal.whyMatters}</p>
        </Section>
      )}

      {signal.impact && (
        <Section title="Impacto">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{signal.impact}</p>
        </Section>
      )}

      {!signal.tldr && !signal.whyMatters && !signal.impact && signal.description && (
        <Section title="Descripción">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink-subtle">{signal.description}</p>
        </Section>
      )}

      {signal.tags.length > 0 && (
        <Section title="Etiquetas">
          <ul className="flex flex-wrap gap-1.5">
            {signal.tags.map((tag) => (
              <li key={tag} className="border border-hairline px-2 py-0.5 text-xs text-ink-subtle">
                {tag}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {cluster && (
        <Section title="Tema">
          <p className="text-sm text-ink">
            {cluster.name}
            {cluster.status !== "alive" && <span className="text-ink-tertiary"> · fósil</span>}
          </p>
          <Link href="/horizontes" className="mt-1 inline-block text-xs text-ink-subtle underline-offset-2 hover:text-ink hover:underline">
            Ver horizontes →
          </Link>
        </Section>
      )}

      {neighbors.length > 0 && (
        <Section title="Señales cercanas">
          <ul className="flex flex-col divide-y divide-hairline border border-hairline">
            {neighbors.map((n) => (
              <li key={n.id}>
                <Link
                  href={`/senales/${n.id}`}
                  prefetch={false}
                  className="flex items-baseline justify-between gap-3 px-3 py-2.5 transition-colors duration-150 hover:bg-surface-2"
                >
                  <span className="min-w-0">
                    <span className="line-clamp-2 text-sm text-ink">{signalTitle(n)}</span>
                    <span className="text-xs text-ink-tertiary">{n.domain}</span>
                  </span>
                  <span className="label-mono shrink-0 text-[10px] text-ink-tertiary">{STRENGTH_LABEL[n.strength]}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </article>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <p className="label-mono mb-1 text-ink-tertiary">{title}</p>
      {children}
    </section>
  );
}
