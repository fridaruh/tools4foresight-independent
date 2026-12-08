import { NextResponse } from "next/server";
import { requireOrgAdminApi } from "@/lib/require-user";
import { appBaseUrl, getStripe, isStripeConfigured } from "@/lib/billing/stripe";
import { getOrgBilling } from "@/lib/billing/service";

/**
 * Stripe Customer Portal de la organización: tarjeta, facturas, cancelar. Solo
 * org_admin. Lo que permite el portal se configura en el dashboard de Stripe
 * (Settings -> Billing -> Customer portal); aquí solo se abre la sesión.
 */
export async function POST(request: Request) {
  if (!isStripeConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Los pagos todavía no están habilitados. Contacta a la plataforma.", code: "billing_unavailable" },
      { status: 503 },
    );
  }
  const user = await requireOrgAdminApi();
  if (user instanceof NextResponse) return user;

  const org = await getOrgBilling(user.orgId);
  if (!org?.stripeCustomerId) {
    return NextResponse.json({ ok: false, error: "Todavía no hay una suscripción que administrar" }, { status: 404 });
  }
  try {
    const session = await getStripe().billingPortal.sessions.create({
      customer: org.stripeCustomerId,
      return_url: `${appBaseUrl(request)}/suscripcion`,
      locale: "es",
    });
    return NextResponse.json({ ok: true, url: session.url });
  } catch (error) {
    console.error("billing/portal:", error);
    return NextResponse.json({ ok: false, error: "No se pudo abrir el portal. Intenta de nuevo." }, { status: 502 });
  }
}
