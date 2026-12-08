import Stripe from "stripe";

/**
 * Cliente de Stripe. Llaves GLOBALES de la plataforma (env de Vercel), como el
 * resto de proveedores (CLAUDE.md §4): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
 * STRIPE_PRICE_ID. Si faltan, la app degrada: los endpoints responden 503 y la
 * página de suscripción dice que contacten a la plataforma.
 *
 * Se instancia al usar, no al cargar el módulo: `next build` evalúa las páginas y
 * en build time la llave puede no existir.
 */
let cached: { key: string; client: Stripe } | null = null;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY no está configurado");
  if (!cached || cached.key !== key) cached = { key, client: new Stripe(key) };
  return cached.client;
}

/** Checkout y portal necesitan la llave y el precio. */
export function isCheckoutConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID);
}

/** El portal solo necesita la llave. */
export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export function appBaseUrl(request?: Request): string {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
  if (request) return new URL(request.url).origin;
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return "http://localhost:3000";
}
