/**
 * QA de facturación por organización.
 *
 *   npm run qa:billing
 *
 *   1. Webhook: sin STRIPE_WEBHOOK_SECRET -> 503; sin cabecera de firma -> 400; firma
 *      inválida -> 400.
 *   2. Evento firmado válido: se aplica a la org (estado, customer, fin de periodo).
 *   3. Idempotencia: el MISMO evento enviado dos veces se procesa una sola vez (una
 *      fila en stripe_events; el segundo POST responde `duplicate` y no toca la org).
 *   4. Mapeo de estados Stripe -> estados nuestros, vía el webhook (past_due, canceled,
 *      trialing), y que un evento más viejo que el último aplicado no lo pisa.
 *   5. Sin llaves de Stripe: checkout y portal responden 503.
 *   6. Guards (estático): checkout/portal exigen org_admin (requireOrgAdminApi => un
 *      member recibe 403 `not_org_admin`), el admin exige platform_admin, la página
 *      exige requireOrgAdminPage, y el webhook queda fuera del proxy.
 *   7. Modo manual: parseManualBillingPatch y setManualBilling (y rechaza orgs en stripe).
 *
 * Crea personas y organizaciones de prueba y las borra al final.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Stripe from "stripe";
import { prisma } from "../src/lib/prisma";
import { withPlatformBypass } from "../src/lib/tenant-db";
import { createOrganization } from "../src/lib/organizations";
import { POST as webhook } from "../src/app/api/billing/webhook/route";
import { POST as checkout } from "../src/app/api/billing/checkout/route";
import { POST as portal } from "../src/app/api/billing/portal/route";
import {
  BillingError,
  parseManualBillingPatch,
  setManualBilling,
} from "../src/lib/billing/service";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const SECRET = "whsec_qa_billing_test_secret";
const T0 = Math.floor(Date.now() / 1000);

function subEvent(opts: {
  id: string;
  type: string;
  customer: string;
  subId: string;
  status: string;
  periodEnd: number;
  created: number;
  cancelAtPeriodEnd?: boolean;
}): string {
  return JSON.stringify({
    id: opts.id,
    object: "event",
    api_version: "2025-01-01",
    created: opts.created,
    type: opts.type,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: {
      object: {
        id: opts.subId,
        object: "subscription",
        status: opts.status,
        customer: opts.customer,
        cancel_at_period_end: opts.cancelAtPeriodEnd ?? false,
        metadata: {},
        items: { object: "list", data: [{ id: "si_1", object: "subscription_item", current_period_end: opts.periodEnd }] },
      },
    },
  });
}

function post(body: string, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/billing/webhook", { method: "POST", body, headers });
}

function signed(body: string): Record<string, string> {
  return { "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET }) };
}

const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

async function main() {
  const personIds: string[] = [];
  const orgIds: string[] = [];
  const eventIds: string[] = [];
  const saved = {
    secret: process.env.STRIPE_SECRET_KEY,
    price: process.env.STRIPE_PRICE_ID,
    wh: process.env.STRIPE_WEBHOOK_SECRET,
  };

  async function makeOrg(label: string, billing: "stripe" | "manual") {
    const id = randomUUID();
    await withPlatformBypass((tx) =>
      tx.user.create({ data: { id, name: `QA ${label}`, email: `qa-billing-${label}-${id}@tools4foresight.test` } }),
    );
    personIds.push(id);
    const org = await createOrganization({ name: `QA Billing ${label}`, adminUserId: id, billing });
    orgIds.push(org.orgId);
    return org.orgId;
  }
  const orgRow = (id: string) => prisma.organization.findUniqueOrThrow({ where: { id } });
  const eventCount = (id: string) => prisma.stripeEvent.count({ where: { id } });

  try {
    const orgA = await makeOrg("a", "stripe");
    const orgManual = await makeOrg("m", "manual");
    const cus = `cus_qa_${randomUUID().slice(0, 12)}`;
    await prisma.organization.update({ where: { id: orgA }, data: { stripeCustomerId: cus } });
    const sub = `sub_qa_${randomUUID().slice(0, 12)}`;
    const end1 = T0 + 30 * 86400;

    // 1. Webhook sin configurar / sin firma / firma inválida
    delete process.env.STRIPE_WEBHOOK_SECRET;
    let res: Response = await webhook(post("{}"));
    check("webhook sin STRIPE_WEBHOOK_SECRET -> 503", res.status === 503, `status=${res.status}`);

    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    res = await webhook(post("{}"));
    check("webhook sin cabecera de firma -> 400", res.status === 400, `status=${res.status}`);

    const evBad = `evt_qa_${randomUUID()}`;
    eventIds.push(evBad);
    const bodyBad = subEvent({ id: evBad, type: "customer.subscription.updated", customer: cus, subId: sub, status: "active", periodEnd: end1, created: T0 });
    res = await webhook(post(bodyBad, { "stripe-signature": "t=1,v1=deadbeef" }));
    check("webhook con firma inválida -> 400", res.status === 400, `status=${res.status}`);
    check("firma inválida no registra el evento", (await eventCount(evBad)) === 0);

    const tampered = Stripe.webhooks.generateTestHeaderString({ payload: bodyBad, secret: SECRET });
    res = await webhook(post(bodyBad.replace("active", "canceled"), { "stripe-signature": tampered }));
    check("cuerpo alterado tras firmar -> 400", res.status === 400, `status=${res.status}`);

    // 2. Evento válido se aplica
    const ev1 = `evt_qa_${randomUUID()}`;
    eventIds.push(ev1);
    const body1 = subEvent({ id: ev1, type: "customer.subscription.created", customer: cus, subId: sub, status: "active", periodEnd: end1, created: T0 });
    res = await webhook(post(body1, signed(body1)));
    let json = (await res.json()) as { result?: string };
    let row = await orgRow(orgA);
    check("evento firmado -> 200 applied", res.status === 200 && json.result === "applied", `${res.status} ${json.result}`);
    check(
      "org queda active con suscripción y fin de periodo",
      row.billingStatus === "active" && row.stripeSubscriptionId === sub && row.currentPeriodEnd?.getTime() === end1 * 1000,
      `${row.billingStatus} ${row.stripeSubscriptionId}`,
    );

    // 3. Idempotencia: mismo evento dos veces
    await prisma.organization.update({ where: { id: orgA }, data: { billingStatus: "past_due" } }); // centinela
    res = await webhook(post(body1, signed(body1)));
    json = (await res.json()) as { result?: string };
    row = await orgRow(orgA);
    check("evento repetido -> 200 duplicate", res.status === 200 && json.result === "duplicate", `${res.status} ${json.result}`);
    check("evento repetido NO se vuelve a aplicar", row.billingStatus === "past_due", row.billingStatus);
    check("stripe_events tiene una sola fila del evento", (await eventCount(ev1)) === 1);

    // 4. Mapeo de estados + orden
    const states: Array<[string, string]> = [
      ["past_due", "past_due"],
      ["unpaid", "past_due"],
      ["trialing", "trialing"],
      ["canceled", "canceled"],
    ];
    let t = T0 + 10;
    for (const [stripeStatus, expected] of states) {
      const id = `evt_qa_${randomUUID()}`;
      eventIds.push(id);
      const type = stripeStatus === "canceled" ? "customer.subscription.deleted" : "customer.subscription.updated";
      const body = subEvent({ id, type, customer: cus, subId: sub, status: stripeStatus, periodEnd: end1, created: t++ });
      await webhook(post(body, signed(body)));
      row = await orgRow(orgA);
      check(`stripe ${stripeStatus} -> ${expected}`, row.billingStatus === expected, row.billingStatus);
    }
    const idOld = `evt_qa_${randomUUID()}`;
    eventIds.push(idOld);
    const bodyOld = subEvent({ id: idOld, type: "customer.subscription.updated", customer: cus, subId: sub, status: "active", periodEnd: end1, created: T0 - 1000 });
    res = await webhook(post(bodyOld, signed(bodyOld)));
    row = await orgRow(orgA);
    check("evento más viejo que el último aplicado no lo pisa", row.billingStatus === "canceled", row.billingStatus);

    const idCancel = `evt_qa_${randomUUID()}`;
    eventIds.push(idCancel);
    const bodyCancel = subEvent({ id: idCancel, type: "customer.subscription.updated", customer: cus, subId: sub, status: "active", periodEnd: end1, created: t++, cancelAtPeriodEnd: true });
    await webhook(post(bodyCancel, signed(bodyCancel)));
    row = await orgRow(orgA);
    check("cancel_at_period_end se guarda", row.cancelAtPeriodEnd === true && row.billingStatus === "active");

    const idUnknown = `evt_qa_${randomUUID()}`;
    eventIds.push(idUnknown);
    const bodyUnknown = subEvent({ id: idUnknown, type: "customer.subscription.updated", customer: "cus_nadie", subId: "sub_x", status: "active", periodEnd: end1, created: t++ });
    res = await webhook(post(bodyUnknown, signed(bodyUnknown)));
    check("customer desconocido -> 200 sin error", res.status === 200, `status=${res.status}`);

    // 5. Sin llaves: 503
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_PRICE_ID;
    res = await checkout(new Request("http://localhost/api/billing/checkout", { method: "POST" }));
    check("checkout sin llaves -> 503", res.status === 503, `status=${res.status}`);
    res = await portal(new Request("http://localhost/api/billing/portal", { method: "POST" }));
    check("portal sin llaves -> 503", res.status === 503, `status=${res.status}`);

    // 6. Guards (estático: dependen de la sesión de Next)
    check("checkout exige requireOrgAdminApi (member -> 403)", readSrc("src/app/api/billing/checkout/route.ts").includes("requireOrgAdminApi()"));
    check("portal exige requireOrgAdminApi (member -> 403)", readSrc("src/app/api/billing/portal/route.ts").includes("requireOrgAdminApi()"));
    check("billing/admin exige requirePlatformAdminApi", readSrc("src/app/api/billing/admin/[orgId]/route.ts").split("requirePlatformAdminApi()").length === 3);
    check("página /suscripcion exige requireOrgAdminPage", readSrc("src/app/suscripcion/page.tsx").includes("requireOrgAdminPage()"));
    check("webhook queda fuera del proxy", readSrc("src/proxy.ts").includes("api/billing/webhook|"));
    const guardSrc = readSrc("src/lib/require-user.ts");
    check(
      "requireOrgAdminApi responde 403 not_org_admin a un member",
      /orgRole !== "org_admin"[\s\S]{0,120}forbidden\([^)]*"not_org_admin"\)/.test(guardSrc),
    );

    // 7. Modo manual
    check("parseManualBillingPatch acepta estado y fecha", (() => {
      const p = parseManualBillingPatch({ status: "manual_active", paidUntil: "2027-01-31T00:00:00.000Z" });
      return p.status === "manual_active" && p.paidUntil?.toISOString() === "2027-01-31T00:00:00.000Z";
    })());
    for (const bad of [{ status: "active" }, { status: "manual_active", paidUntil: "nope" }, null]) {
      try {
        parseManualBillingPatch(bad);
        check(`parseManualBillingPatch rechaza ${JSON.stringify(bad)}`, false, "no lanzó");
      } catch (e) {
        check(`parseManualBillingPatch rechaza ${JSON.stringify(bad)}`, e instanceof BillingError && e.status === 400);
      }
    }
    const until = new Date(Date.now() + 40 * 86400_000);
    const view = await setManualBilling(orgManual, { status: "manual_active", paidUntil: until });
    row = await orgRow(orgManual);
    check("setManualBilling guarda estado y fecha", view.state === "manual_active" && row.paidUntil?.getTime() === until.getTime());
    const expired = await setManualBilling(orgManual, { status: "manual_expired", paidUntil: null });
    check("setManualBilling marca vencida", expired.state === "manual_expired" && (await orgRow(orgManual)).billingStatus === "manual_expired");
    try {
      await setManualBilling(orgA, { status: "manual_active", paidUntil: null });
      check("setManualBilling rechaza orgs en modo stripe", false, "no lanzó");
    } catch (e) {
      check("setManualBilling rechaza orgs en modo stripe", e instanceof BillingError && e.status === 409);
    }
    try {
      await setManualBilling(randomUUID(), { status: "manual_active", paidUntil: null });
      check("setManualBilling: org inexistente -> 404", false, "no lanzó");
    } catch (e) {
      check("setManualBilling: org inexistente -> 404", e instanceof BillingError && e.status === 404);
    }
  } finally {
    if (saved.secret !== undefined) process.env.STRIPE_SECRET_KEY = saved.secret;
    if (saved.price !== undefined) process.env.STRIPE_PRICE_ID = saved.price;
    if (saved.wh !== undefined) process.env.STRIPE_WEBHOOK_SECRET = saved.wh;
    await prisma.stripeEvent.deleteMany({ where: { id: { in: eventIds } } });
    await withPlatformBypass((tx) => tx.organization.deleteMany({ where: { id: { in: orgIds } } }));
    await withPlatformBypass((tx) => tx.user.deleteMany({ where: { id: { in: personIds } } }));
    console.log("\n[cleanup] organizaciones, personas y eventos de prueba borrados");
  }

  console.log(failures === 0 ? "\nTODO OK" : `\n${failures} fallo(s)`);
  await prisma.$disconnect();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
