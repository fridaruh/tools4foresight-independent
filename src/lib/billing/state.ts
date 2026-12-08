/**
 * Modelo de estados de facturación de una organización. Funciones PURAS (sin base,
 * sin Stripe): lo que lee la página, el panel de plataforma y, cuando se decida,
 * el gate de acceso.
 *
 * Estados persistidos (`organizations.billing_status`):
 *   Modo stripe -> active | trialing | past_due | canceled   (los escribe el webhook)
 *   Modo manual -> manual_active | manual_expired            (los marca la platform admin)
 *
 * `orgBillingState()` NO devuelve la columna tal cual: la reconcilia con el modo y
 * las fechas, porque la columna puede estar desfasada (p. ej. una org que pasó de
 * manual a stripe conserva `manual_active`; un `manual_active` con `paid_until` en
 * el pasado ya venció aunque nadie lo haya marcado).
 *
 * HOY NADA BLOQUEA ACCESO. `allowsAccess` es el helper listo para usarse de gate
 * (decisión pendiente de Frida); `past_due` cuenta como acceso (periodo de gracia).
 */

export type OrgBillingMode = "stripe" | "manual";

export const BILLING_STATES = [
  "active",
  "trialing",
  "past_due",
  "canceled",
  "manual_active",
  "manual_expired",
] as const;
export type BillingState = (typeof BILLING_STATES)[number];

export function isBillingState(value: unknown): value is BillingState {
  return typeof value === "string" && (BILLING_STATES as readonly string[]).includes(value);
}

/** Lo mínimo de `organizations` que hace falta para leer el estado. */
export type OrgBillingInput = {
  billing: string;
  billingStatus: string;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  paidUntil: Date | null;
};

export type BillingSeverity = "ok" | "warn" | "danger";

export type OrgBillingView = {
  mode: OrgBillingMode;
  state: BillingState;
  /** Gate futuro: ¿debería poder usar el banco? Hoy no se usa para bloquear. */
  allowsAccess: boolean;
  severity: BillingSeverity;
  /** Fecha relevante: fin de prueba/periodo (stripe) o "pagado hasta" (manual). */
  until: Date | null;
  cancelAtPeriodEnd: boolean;
  /** Stripe sin suscripción todavía (nunca contrató o ya la cerró). */
  needsSubscription: boolean;
  /** Aviso en español para mostrar; null si todo está bien. */
  warning: string | null;
};

/** Días antes del vencimiento a partir de los cuales se avisa. */
export const EXPIRY_WARNING_DAYS = 7;

const DAY_MS = 86_400_000;

/** Estado de Stripe (`Subscription.status`) -> estado nuestro. */
export function mapStripeStatus(status: string): BillingState {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
    case "incomplete": // el primer cobro todavía no entra: hay que actuar, como un pago pendiente
      return "past_due";
    case "canceled":
    case "incomplete_expired":
    case "paused":
    default:
      return "canceled";
  }
}

function fmt(date: Date): string {
  return new Intl.DateTimeFormat("es-MX", { day: "numeric", month: "long", year: "numeric" }).format(date);
}

function daysLeft(until: Date, now: Date): number {
  return Math.ceil((until.getTime() - now.getTime()) / DAY_MS);
}

export function orgBillingState(org: OrgBillingInput, now: Date = new Date()): OrgBillingView {
  const base = { cancelAtPeriodEnd: org.cancelAtPeriodEnd, needsSubscription: false };

  if (org.billing !== "stripe") {
    const until = org.paidUntil;
    const expired = org.billingStatus === "manual_expired" || (until !== null && until.getTime() < now.getTime());
    if (expired) {
      return {
        ...base,
        cancelAtPeriodEnd: false,
        mode: "manual",
        state: "manual_expired",
        allowsAccess: false,
        severity: "danger",
        until,
        warning: until
          ? `La facturación de esta organización venció el ${fmt(until)}. Contacta a la plataforma.`
          : "La facturación de esta organización está vencida. Contacta a la plataforma.",
      };
    }
    const soon = until !== null && daysLeft(until, now) <= EXPIRY_WARNING_DAYS;
    return {
      ...base,
      cancelAtPeriodEnd: false,
      mode: "manual",
      state: "manual_active",
      allowsAccess: true,
      severity: soon ? "warn" : "ok",
      until,
      warning: soon && until ? `La facturación vence el ${fmt(until)}. Contacta a la plataforma para renovar.` : null,
    };
  }

  // Modo stripe sin suscripción: nunca contrató, o el estado guardado es de otro modo.
  const stripeState = isBillingState(org.billingStatus) && !org.billingStatus.startsWith("manual_")
    ? (org.billingStatus as BillingState)
    : null;
  if (!org.stripeSubscriptionId || stripeState === null) {
    return {
      ...base,
      mode: "stripe",
      state: "canceled",
      allowsAccess: false,
      severity: "warn",
      until: null,
      needsSubscription: true,
      warning: "La organización todavía no tiene una suscripción activa.",
    };
  }

  const until = org.currentPeriodEnd;
  switch (stripeState) {
    case "past_due":
      return {
        ...base,
        mode: "stripe",
        state: "past_due",
        allowsAccess: true,
        severity: "danger",
        until,
        warning: "El último cobro no se pudo procesar. Actualiza la tarjeta desde «Administrar suscripción».",
      };
    case "canceled":
      return {
        ...base,
        mode: "stripe",
        state: "canceled",
        allowsAccess: false,
        severity: "danger",
        until,
        needsSubscription: true,
        warning: until ? `La suscripción terminó el ${fmt(until)}.` : "La suscripción está cancelada.",
      };
    case "trialing": {
      const soon = until !== null && daysLeft(until, now) <= EXPIRY_WARNING_DAYS;
      return {
        ...base,
        mode: "stripe",
        state: "trialing",
        allowsAccess: true,
        severity: soon || org.cancelAtPeriodEnd ? "warn" : "ok",
        until,
        warning: soon && until ? `La prueba termina el ${fmt(until)}. Agrega un método de pago para seguir.` : null,
      };
    }
    default: {
      // active
      const warn = org.cancelAtPeriodEnd;
      return {
        ...base,
        mode: "stripe",
        state: "active",
        allowsAccess: true,
        severity: warn ? "warn" : "ok",
        until,
        warning: warn && until ? `Cancelación programada: el acceso termina el ${fmt(until)}.` : null,
      };
    }
  }
}

/** Etiqueta corta en español de un estado. */
export const BILLING_STATE_LABEL: Record<BillingState, string> = {
  active: "Activa",
  trialing: "Prueba gratis",
  past_due: "Pago pendiente",
  canceled: "Cancelada",
  manual_active: "Facturación manual · al corriente",
  manual_expired: "Facturación manual · vencida",
};

// --- Suscripción de Stripe -> columnas ----------------------------------------

/** Forma mínima de `Stripe.Subscription` que usamos (facilita probar sin el SDK). */
export type SubscriptionLike = {
  id: string;
  status: string;
  customer: string | { id: string };
  cancel_at_period_end: boolean;
  metadata?: Record<string, string> | null;
  items: { data: Array<{ current_period_end?: number | null }> };
};

export type SubscriptionSnapshot = {
  customerId: string;
  subscriptionId: string;
  billingStatus: BillingState;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
};

export function snapshotFromSubscription(sub: SubscriptionLike): SubscriptionSnapshot {
  // En las API recientes el fin del periodo vive en cada item, no en la suscripción.
  const ends = sub.items.data
    .map((i) => i.current_period_end)
    .filter((n): n is number => typeof n === "number");
  return {
    customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    subscriptionId: sub.id,
    billingStatus: mapStripeStatus(sub.status),
    currentPeriodEnd: ends.length ? new Date(Math.max(...ends) * 1000) : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
  };
}
