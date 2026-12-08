import { requireOrgAdminPage } from "@/lib/require-user";
import { getOrgBilling } from "@/lib/billing/service";
import { isCheckoutConfigured, isStripeConfigured } from "@/lib/billing/stripe";
import { BILLING_STATE_LABEL, orgBillingState } from "@/lib/billing/state";
import { formatLongDate } from "@/lib/format";
import { BillingRedirectButton } from "./BillingActions";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

/**
 * Suscripción de la ORGANIZACIÓN. Solo org_admin (los members no la ven:
 * `requireOrgAdminPage` los manda a "/"). Solo muestra estado y avisos: no corta
 * el acceso a nada (el gate, cuando se decida, es `orgBillingState().allowsAccess`).
 */
export default async function SuscripcionPage({
  searchParams,
}: {
  searchParams: Promise<{ checkout?: string }>;
}) {
  const user = await requireOrgAdminPage();
  const { checkout } = await searchParams;
  const org = await getOrgBilling(user.orgId);
  if (!org) return null;

  const view = orgBillingState(org);
  const tone =
    view.severity === "danger"
      ? "border-danger text-danger"
      : view.severity === "warn"
        ? "border-brand-orange text-brand-orange"
        : "border-hairline text-ink-subtle";

  return (
    <div data-section="suscripcion" className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-6 py-8">
      <header>
        <h1 className="section-title text-ink">Suscripción</h1>
        <p className="text-sm text-ink-subtle">
          Plan de «{org.name}». Incluye el uso de IA de toda la organización.
        </p>
      </header>

      {checkout === "ok" && (
        <p className="label-mono border border-hairline bg-surface-1 px-3 py-2 text-ink-subtle">
          Gracias. Stripe confirma el pago en unos segundos; recarga la página si el estado aún no cambia.
        </p>
      )}
      {checkout === "cancel" && view.needsSubscription && (
        <p className="label-mono border border-hairline bg-surface-1 px-3 py-2 text-ink-subtle">
          No se completó el pago. Puedes intentarlo de nuevo cuando quieras.
        </p>
      )}

      <section className="flex flex-col gap-4 rounded-xl border border-hairline bg-surface-1 p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="label-mono text-ink-tertiary">Estado</p>
          <p className="label-mono text-brand-orange">{BILLING_STATE_LABEL[view.state]}</p>
        </div>

        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="label-mono text-ink-tertiary">Facturación</dt>
            <dd className="text-ink">{view.mode === "stripe" ? "Tarjeta (Stripe)" : "Manual, por fuera de la app"}</dd>
          </div>
          {view.until && (
            <div>
              <dt className="label-mono text-ink-tertiary">
                {view.mode === "manual"
                  ? "Pagado hasta"
                  : view.state === "trialing"
                    ? "La prueba termina"
                    : view.cancelAtPeriodEnd || view.state === "canceled"
                      ? "Acceso hasta"
                      : "Próximo cobro"}
              </dt>
              <dd className="text-ink">{formatLongDate(view.until)}</dd>
            </div>
          )}
        </dl>

        {view.warning && <p className={`border-l-2 pl-3 text-sm ${tone}`}>{view.warning}</p>}

        {view.mode === "manual" ? (
          <p className="text-xs text-ink-subtle">
            Esta organización se factura directamente con la plataforma. Para renovar o cambiar el plan, escríbele.
          </p>
        ) : !isStripeConfigured() || (view.needsSubscription && !isCheckoutConfigured()) ? (
          <p className="text-sm text-ink-subtle">
            Los pagos todavía no están habilitados. Contacta a la plataforma para contratar o administrar tu suscripción.
          </p>
        ) : view.needsSubscription ? (
          <div>
            <BillingRedirectButton endpoint="/api/billing/checkout" label="Contratar suscripción →" />
          </div>
        ) : (
          <div>
            <BillingRedirectButton endpoint="/api/billing/portal" label="Administrar suscripción →" />
          </div>
        )}
        {view.mode === "stripe" && view.needsSubscription && org.stripeCustomerId && isStripeConfigured() && (
          <div>
            <BillingRedirectButton endpoint="/api/billing/portal" label="Ver facturas anteriores" />
          </div>
        )}
      </section>
    </div>
  );
}
