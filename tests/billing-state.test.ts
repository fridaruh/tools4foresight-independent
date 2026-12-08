import { describe, expect, it } from "vitest";
import {
  mapStripeStatus,
  orgBillingState,
  snapshotFromSubscription,
  type OrgBillingInput,
} from "@/lib/billing/state";

const NOW = new Date("2026-12-08T12:00:00Z");
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const org = (o: Partial<OrgBillingInput>): OrgBillingInput => ({
  billing: "manual",
  billingStatus: "manual_active",
  stripeSubscriptionId: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  paidUntil: null,
  ...o,
});

describe("orgBillingState: manual", () => {
  it("sin fecha: al corriente, sin aviso", () => {
    const v = orgBillingState(org({}), NOW);
    expect(v).toMatchObject({ mode: "manual", state: "manual_active", allowsAccess: true, severity: "ok", warning: null });
  });
  it("fecha lejana: ok", () => {
    expect(orgBillingState(org({ paidUntil: day(60) }), NOW).severity).toBe("ok");
  });
  it("vence en <= 7 días: aviso", () => {
    const v = orgBillingState(org({ paidUntil: day(3) }), NOW);
    expect(v.state).toBe("manual_active");
    expect(v.severity).toBe("warn");
    expect(v.warning).toContain("vence");
  });
  it("fecha pasada aunque la columna diga manual_active: vencida", () => {
    const v = orgBillingState(org({ paidUntil: day(-1) }), NOW);
    expect(v).toMatchObject({ state: "manual_expired", allowsAccess: false, severity: "danger" });
  });
  it("marcada vencida a mano, aunque la fecha sea futura", () => {
    expect(orgBillingState(org({ billingStatus: "manual_expired", paidUntil: day(30) }), NOW).state).toBe("manual_expired");
  });
});

describe("orgBillingState: stripe", () => {
  const s = (o: Partial<OrgBillingInput>) =>
    org({ billing: "stripe", billingStatus: "active", stripeSubscriptionId: "sub_1", currentPeriodEnd: day(20), ...o });

  it("active", () => {
    expect(orgBillingState(s({}), NOW)).toMatchObject({ mode: "stripe", state: "active", allowsAccess: true, severity: "ok" });
  });
  it("active con cancelación programada: aviso", () => {
    const v = orgBillingState(s({ cancelAtPeriodEnd: true }), NOW);
    expect(v.severity).toBe("warn");
    expect(v.warning).toContain("Cancelación programada");
  });
  it("trialing: avisa cuando faltan <= 7 días", () => {
    expect(orgBillingState(s({ billingStatus: "trialing", currentPeriodEnd: day(30) }), NOW).severity).toBe("ok");
    expect(orgBillingState(s({ billingStatus: "trialing", currentPeriodEnd: day(2) }), NOW).severity).toBe("warn");
  });
  it("past_due: peligro pero con gracia de acceso", () => {
    expect(orgBillingState(s({ billingStatus: "past_due" }), NOW)).toMatchObject({
      state: "past_due",
      severity: "danger",
      allowsAccess: true,
    });
  });
  it("canceled: sin acceso y necesita suscripción", () => {
    expect(orgBillingState(s({ billingStatus: "canceled" }), NOW)).toMatchObject({
      state: "canceled",
      allowsAccess: false,
      needsSubscription: true,
    });
  });
  it("modo stripe sin suscripción (o con estado manual heredado): necesita contratar", () => {
    expect(orgBillingState(s({ stripeSubscriptionId: null }), NOW).needsSubscription).toBe(true);
    expect(orgBillingState(s({ billingStatus: "manual_active" }), NOW)).toMatchObject({ state: "canceled", needsSubscription: true });
  });
});

describe("mapStripeStatus / snapshotFromSubscription", () => {
  it.each([
    ["active", "active"],
    ["trialing", "trialing"],
    ["past_due", "past_due"],
    ["unpaid", "past_due"],
    ["incomplete", "past_due"],
    ["canceled", "canceled"],
    ["incomplete_expired", "canceled"],
    ["paused", "canceled"],
    ["algo_nuevo", "canceled"],
  ])("%s -> %s", (from, to) => expect(mapStripeStatus(from)).toBe(to));

  it("toma el fin de periodo máximo de los items", () => {
    const snap = snapshotFromSubscription({
      id: "sub_1",
      status: "active",
      customer: { id: "cus_1" },
      cancel_at_period_end: true,
      items: { data: [{ current_period_end: 1_800_000_000 }, { current_period_end: 1_900_000_000 }] },
    });
    expect(snap).toMatchObject({ customerId: "cus_1", subscriptionId: "sub_1", billingStatus: "active", cancelAtPeriodEnd: true });
    expect(snap.currentPeriodEnd?.getTime()).toBe(1_900_000_000_000);
  });
});
