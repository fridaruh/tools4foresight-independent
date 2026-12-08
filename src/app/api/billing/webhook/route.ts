import { NextResponse } from "next/server";
import Stripe from "stripe";
import { getStripe } from "@/lib/billing/stripe";
import { recordAndApplyEvent, type WebhookAction } from "@/lib/billing/service";

/**
 * Webhook de Stripe. Fuera del matcher del proxy (Stripe no manda cookie; ver
 * src/proxy.ts) y autenticado SOLO por la firma del header.
 *
 * Cuerpo CRUDO (`request.text()`): la firma se calcula sobre los bytes exactos, no
 * sobre el JSON parseado (Next 16, route handlers: docs 03-api-reference/.../route.md
 * "Webhooks").
 *
 * Eventos a suscribir en Stripe:
 *   checkout.session.completed, customer.subscription.created,
 *   customer.subscription.updated, customer.subscription.deleted
 *
 * Idempotente: `stripe_events` guarda cada event id; uno repetido responde 200 sin
 * aplicar nada. Si aplicar falla -> 500 y Stripe reintenta (el id no queda guardado).
 */
export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "STRIPE_WEBHOOK_SECRET no configurado", code: "billing_unavailable" },
      { status: 503 },
    );
  }
  const signature = request.headers.get("stripe-signature");
  if (!signature) return NextResponse.json({ ok: false, error: "Falta firma" }, { status: 400 });

  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(await request.text(), signature, secret);
  } catch {
    return NextResponse.json({ ok: false, error: "Firma inválida" }, { status: 400 });
  }

  try {
    // Todo lo que haya que pedirle a Stripe se resuelve ANTES de abrir la transacción.
    let action: WebhookAction = { kind: "none" };
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        if (session.mode === "subscription" && session.subscription) {
          const id = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
          action = {
            kind: "subscription",
            sub: await getStripe().subscriptions.retrieve(id),
            orgIdHint: session.client_reference_id ?? session.metadata?.orgId ?? null,
          };
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const sub = event.data.object;
        action = { kind: "subscription", sub, orgIdHint: sub.metadata?.orgId ?? null };
        break;
      }
      default:
        break;
    }
    const result = await recordAndApplyEvent({ id: event.id, type: event.type, created: event.created }, action);
    return NextResponse.json({ ok: true, received: event.id, result });
  } catch (error) {
    console.error(`billing/webhook ${event.type} (${event.id}):`, error);
    return NextResponse.json({ ok: false, error: "Error interno" }, { status: 500 });
  }
}
