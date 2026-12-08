import { NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { appBaseUrl, getStripe, isCheckoutConfigured } from "@/lib/billing/stripe";
import { ensureStripeCustomer, getOrgBilling } from "@/lib/billing/service";
import { orgBillingState } from "@/lib/billing/state";

/**
 * Abre un Stripe Checkout (suscripción) para la ORGANIZACIÓN del org_admin. Solo
 * org_admin (los members no pagan). 503 si la plataforma aún no configuró Stripe.
 * El chequeo de configuración va antes que la sesión a propósito: es barato y
 * no revela nada (el proxy ya exige sesión).
 */
export async function POST(request: Request) {
  if (!isCheckoutConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Los pagos todavía no están habilitados. Contacta a la plataforma.", code: "billing_unavailable" },
      { status: 503 },
    );
  }
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const org = await getOrgBilling(user.orgId);
  if (!org) return NextResponse.json({ ok: false, error: "Organización no encontrada" }, { status: 404 });
  if (org.billing !== "stripe") {
    return NextResponse.json(
      { ok: false, error: "Tu organización se factura por fuera de la app. Contacta a la plataforma.", code: "billing_manual" },
      { status: 409 },
    );
  }
  const view = orgBillingState(org);
  if (!view.needsSubscription) {
    return NextResponse.json(
      { ok: false, error: "Tu organización ya tiene una suscripción. Adminístrala desde el portal.", code: "already_subscribed" },
      { status: 409 },
    );
  }

  try {
    const stripe = getStripe();
    const customer = await ensureStripeCustomer(org, async ({ orgId, name }) => {
      const c = await stripe.customers.create({ name, email: user.email, metadata: { orgId } });
      return c.id;
    });
    const base = appBaseUrl(request);
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: org.id,
      line_items: [{ price: process.env.STRIPE_PRICE_ID as string, quantity: 1 }],
      subscription_data: { metadata: { orgId: org.id } },
      metadata: { orgId: org.id },
      allow_promotion_codes: true,
      locale: "es",
      success_url: `${base}/suscripcion?checkout=ok`,
      cancel_url: `${base}/suscripcion?checkout=cancel`,
    });
    if (!session.url) return NextResponse.json({ ok: false, error: "Stripe no devolvió URL" }, { status: 502 });
    return NextResponse.json({ ok: true, url: session.url });
  } catch (error) {
    console.error("billing/checkout:", error);
    return NextResponse.json({ ok: false, error: "No se pudo abrir el pago. Intenta de nuevo." }, { status: 502 });
  }
}
