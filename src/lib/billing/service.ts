/**
 * Escritura/lectura de facturación sobre `organizations` y `stripe_events`.
 *
 * Ambas tablas son de plataforma SIN RLS (CLAUDE.md §1), así que se usa el `prisma`
 * global y TODO acceso lleva el `id` de la organización en el `where` (o el
 * `stripeCustomerId`, que es único y es la credencial con la que Stripe nos
 * identifica la org). Nunca dentro de una transacción con una llamada HTTP: lo que
 * haya que traer de Stripe se trae ANTES (CLAUDE.md §2).
 */
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import {
  orgBillingState,
  snapshotFromSubscription,
  type BillingState,
  type OrgBillingInput,
  type OrgBillingView,
  type SubscriptionLike,
} from "@/lib/billing/state";

const BILLING_SELECT = {
  id: true,
  name: true,
  billing: true,
  billingStatus: true,
  stripeCustomerId: true,
  stripeSubscriptionId: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  paidUntil: true,
} as const;

export type OrgBillingRecord = OrgBillingInput & {
  id: string;
  name: string;
  stripeCustomerId: string | null;
};

export async function getOrgBilling(orgId: string): Promise<OrgBillingRecord | null> {
  return prisma.organization.findUnique({ where: { id: orgId }, select: BILLING_SELECT });
}

export async function getOrgBillingView(orgId: string, now = new Date()): Promise<OrgBillingView | null> {
  const org = await getOrgBilling(orgId);
  return org ? orgBillingState(org, now) : null;
}

/**
 * Customer de Stripe de la org, creándolo la primera vez. El alta de la columna es
 * condicional (`stripeCustomerId IS NULL`): si dos checkouts compiten, gana uno y el
 * otro usa el customer ganador (el sobrante queda huérfano en Stripe, sin costo).
 */
export async function ensureStripeCustomer(
  org: { id: string; name: string; stripeCustomerId: string | null },
  createCustomer: (meta: { orgId: string; name: string }) => Promise<string>,
): Promise<string> {
  if (org.stripeCustomerId) return org.stripeCustomerId;
  const created = await createCustomer({ orgId: org.id, name: org.name });
  const claimed = await prisma.organization.updateMany({
    where: { id: org.id, stripeCustomerId: null },
    data: { stripeCustomerId: created },
  });
  if (claimed.count === 1) return created;
  const fresh = await prisma.organization.findUniqueOrThrow({
    where: { id: org.id },
    select: { stripeCustomerId: true },
  });
  return fresh.stripeCustomerId ?? created;
}

// --- Webhook -----------------------------------------------------------------

export type ApplyResult = "applied" | "duplicate" | "ignored";

/** Lo que el webhook ya resolvió contra Stripe (fuera de la transacción). */
export type WebhookAction =
  | { kind: "subscription"; sub: SubscriptionLike; orgIdHint: string | null }
  | { kind: "none" };

/**
 * Registra el evento y aplica su efecto en UNA transacción: o quedan las dos cosas
 * o ninguna. La PK de `stripe_events` es el candado de idempotencia (un evento
 * repetido -> P2002 -> "duplicate", sin tocar la org); si el efecto falla, el insert
 * se revierte y Stripe puede reintentar.
 */
export async function recordAndApplyEvent(
  event: { id: string; type: string; created: number },
  action: WebhookAction,
): Promise<ApplyResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.stripeEvent.create({ data: { id: event.id, type: event.type } });
      if (action.kind === "none") return "ignored";

      const snap = snapshotFromSubscription(action.sub);
      const eventAt = new Date(event.created * 1000);
      const org =
        (await tx.organization.findUnique({
          where: { stripeCustomerId: snap.customerId },
          select: { id: true, stripeSubscriptionId: true, billingEventAt: true },
        })) ??
        (action.orgIdHint
          ? await tx.organization.findUnique({
              where: { id: action.orgIdHint },
              select: { id: true, stripeSubscriptionId: true, billingEventAt: true },
            })
          : null);
      if (!org) return "ignored"; // customer que no es de ninguna org (p. ej. hecho a mano)

      // Evento más viejo que el último aplicado: Stripe no garantiza orden.
      if (org.billingEventAt && org.billingEventAt.getTime() > eventAt.getTime()) return "ignored";
      // Evento de una suscripción vieja ya cancelada no pisa la vigente.
      if (org.stripeSubscriptionId && org.stripeSubscriptionId !== snap.subscriptionId && snap.billingStatus === "canceled") {
        return "ignored";
      }

      await tx.organization.update({
        where: { id: org.id },
        data: {
          stripeCustomerId: snap.customerId,
          stripeSubscriptionId: snap.subscriptionId,
          billingStatus: snap.billingStatus,
          currentPeriodEnd: snap.currentPeriodEnd,
          cancelAtPeriodEnd: snap.cancelAtPeriodEnd,
          billingEventAt: eventAt,
        },
      });
      return "applied";
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return "duplicate";
    throw error;
  }
}

// --- Modo manual (platform admin) -------------------------------------------------

export class BillingError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
  }
}

export type ManualBillingPatch = { status: "manual_active" | "manual_expired"; paidUntil: Date | null };

/** Valida el cuerpo de PATCH /api/billing/admin/[orgId]. */
export function parseManualBillingPatch(body: unknown): ManualBillingPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.status !== "manual_active" && b.status !== "manual_expired") {
    throw new BillingError("status debe ser 'manual_active' o 'manual_expired'", 400, "invalid_status");
  }
  let paidUntil: Date | null = null;
  if (b.paidUntil !== null && b.paidUntil !== undefined && b.paidUntil !== "") {
    if (typeof b.paidUntil !== "string") throw new BillingError("paidUntil inválido", 400, "invalid_paid_until");
    const d = new Date(b.paidUntil);
    if (Number.isNaN(d.getTime())) throw new BillingError("paidUntil inválido", 400, "invalid_paid_until");
    paidUntil = d;
  }
  return { status: b.status, paidUntil };
}

/** Marca el estado manual de una org. Solo aplica a orgs en modo manual. */
export async function setManualBilling(orgId: string, patch: ManualBillingPatch): Promise<OrgBillingView> {
  const org = await getOrgBilling(orgId);
  if (!org) throw new BillingError("Organización no encontrada", 404, "not_found");
  if (org.billing !== "manual") {
    throw new BillingError(
      "Esta organización se cobra con Stripe; el estado lo escribe el webhook. Cámbiala a modo manual primero.",
      409,
      "not_manual",
    );
  }
  const updated = await prisma.organization.update({
    where: { id: orgId },
    data: { billingStatus: patch.status satisfies BillingState, paidUntil: patch.paidUntil },
    select: BILLING_SELECT,
  });
  return orgBillingState(updated);
}
