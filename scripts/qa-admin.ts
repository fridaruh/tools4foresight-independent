/**
 * QA del panel de plataforma y de las alertas, modelo de ORGANIZACIONES.
 *
 *   npm run qa:admin
 *
 * Crea personas y organizaciones con `createOrganization` (A y B) con
 * `UsageEvent` de distintos `kind`, items y un `JobRun`. Comprueba:
 *
 *   1. `getAdminOverview` lista ORGANIZACIONES (no personas): items, publicados,
 *      miembros, billing, enfoque y uso 30d agregado por `ownerId`.
 *   2. `updateTenantQuota` por orgId cambia `xPagesPerDay` de verdad.
 *   3. Crear organización por email del primer org_admin: queda con membresía
 *      org_admin, billing y focus; email inexistente -> `user_not_found`; persona
 *      que ya tiene org -> `already_in_organization`.
 *   4. Editar focus/billing (`updateOrganization`); valores inválidos y orgs
 *      inexistentes se rechazan.
 *   5. Agregar miembro por email (una org por persona: la segunda se rechaza,
 *      en la misma org o en otra), cambiar rol, quitar; no se puede dejar la org
 *      sin org_admin.
 *   6. Guard: todas las routes de /api/admin llaman `requirePlatformAdminApi`
 *      (chequeo estático del código fuente: el guard depende de la sesión de
 *      Next y no corre fuera de una request).
 *   7. `sendAdminAlert` con `RESEND_API_KEY` vacío no lanza y deduplica 24 h.
 *
 * Al final borra organizaciones, personas y el flag de dedupe de prueba.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/lib/prisma";
import { withOwner, withPlatformBypass } from "../src/lib/tenant-db";
import { createOrganization } from "../src/lib/organizations";
import {
  addMember,
  createOrganizationByAdminEmail,
  getAdminOverview,
  parseOrganizationPatch,
  removeMember,
  setMemberRole,
  updateOrganization,
  updateTenantQuota,
  AdminServiceError,
} from "../src/lib/admin-service";
import { sendAdminAlert } from "../src/lib/alerts";

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function makeUser(label: string, role: "user" | "platform_admin" = "user") {
  const id = randomUUID();
  const email = `qa-admin-${label}-${id}@tools4foresight.test`;
  await withPlatformBypass((tx) =>
    tx.user.create({ data: { id, name: `QA ${label}`, email, role } }),
  );
  return { id, email };
}

async function expectAdminError(name: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(name, false, "no lanzó");
  } catch (error) {
    check(
      name,
      error instanceof AdminServiceError && error.code === code,
      error instanceof AdminServiceError ? `code=${error.code}` : String(error),
    );
  }
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const full = join(dir, f);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return f === "route.ts" ? [full] : [];
  });
}

async function main() {
  const admin = await makeUser("admin", "platform_admin");
  const personA = await makeUser("a");
  const personB = await makeUser("b");
  const personC = await makeUser("c"); // sin organización
  const personD = await makeUser("d"); // sin organización
  const testAlertKind = `qa_admin_${randomUUID()}`;
  const personIds: string[] = [admin.id, personA.id, personB.id, personC.id, personD.id];
  const orgIds: string[] = [];

  // Las organizaciones salen de createOrganization (siembra cuota + categorías).
  const orgA = await createOrganization({
    name: "QA Org A",
    focus: "Enfoque de A",
    adminUserId: personA.id,
    billing: "stripe",
  });
  const orgB = await createOrganization({ name: "QA Org B", adminUserId: personB.id });
  const userA = orgA.orgId; // ownerId = id de organización
  const userB = orgB.orgId;
  orgIds.push(userA, userB);

  try {
    // --- Fixtures de A: items + uso + JobRun ---
    await withOwner(userA, async (tx) => {
      await tx.likedItem.create({
        data: {
          ownerId: userA,
          tweetId: `qa-admin:a:pub:${randomUUID()}`,
          authorHandle: "qa_a",
          tweetText: "Señal publicada de A",
          tweetUrl: "https://example.test/a/1",
          likedAt: new Date(),
          publishStatus: "published",
        },
      });
      await tx.likedItem.create({
        data: {
          ownerId: userA,
          tweetId: `qa-admin:a:pending:${randomUUID()}`,
          authorHandle: "qa_a",
          tweetText: "Señal pendiente de A",
          tweetUrl: "https://example.test/a/2",
          likedAt: new Date(),
          publishStatus: "pending",
        },
      });
      await tx.usageEvent.create({ data: { ownerId: userA, kind: "x_page", units: 1 } });
      await tx.usageEvent.create({ data: { ownerId: userA, kind: "x_page", units: 1 } });
      await tx.usageEvent.create({ data: { ownerId: userA, kind: "ollama_call", units: 1 } });
      await tx.usageEvent.create({
        data: { ownerId: userA, kind: "openai_embed", units: 1, tokensIn: 250, tokensOut: 0 },
      });
      await tx.jobRun.create({
        data: {
          ownerId: userA,
          job: "categorize",
          status: "ok",
          startedAt: new Date(),
          finishedAt: new Date(),
          processed: 2,
        },
      });
    });

    // --- Fixtures de B: un item sin publicar, sin uso ---
    await withOwner(userB, (tx) =>
      tx.likedItem.create({
        data: {
          ownerId: userB,
          tweetId: `qa-admin:b:${randomUUID()}`,
          authorHandle: "qa_b",
          tweetText: "Señal de B",
          tweetUrl: "https://example.test/b/1",
          likedAt: new Date(),
        },
      }),
    );

    // --- 1. getAdminOverview ---
    const overview = await withPlatformBypass((tx) => getAdminOverview(tx));
    const rows = overview.tenants.filter((t) => t.orgId === userA || t.orgId === userB);
    check("getAdminOverview trae 2 organizaciones (A y B)", rows.length === 2, `trajo ${rows.length}`);

    const rowA = overview.tenants.find((t) => t.orgId === userA);
    const rowB = overview.tenants.find((t) => t.orgId === userB);

    check("A tiene 2 items totales", rowA?.itemsTotal === 2, `es ${rowA?.itemsTotal}`);
    check("A tiene 1 item publicado", rowA?.itemsPublished === 1, `es ${rowA?.itemsPublished}`);
    check("B tiene 1 item total, 0 publicados", rowB?.itemsTotal === 1 && rowB?.itemsPublished === 0);
    check(
      "el uso 30d de A: 2 x_page, 1 ollama_call",
      rowA?.usage30d.xPageCalls === 2 && rowA?.usage30d.ollamaCalls === 1,
      JSON.stringify(rowA?.usage30d),
    );
    check(
      "el uso 30d de A: openai_embed 250 in",
      rowA?.usage30d.openaiEmbed.tokensIn === 250,
      JSON.stringify(rowA?.usage30d.openaiEmbed),
    );
    check(
      "el uso 30d de B está en cero (sin UsageEvent)",
      rowB?.usage30d.xPageCalls === 0 && rowB?.usage30d.ollamaCalls === 0,
      JSON.stringify(rowB?.usage30d),
    );
    check(
      "el último JobRun de A es categorize/ok",
      rowA?.lastJobRun?.job === "categorize" && rowA?.lastJobRun?.status === "ok",
      JSON.stringify(rowA?.lastJobRun),
    );
    check(
      "A: billing stripe, enfoque y 1 miembro org_admin",
      rowA?.billing === "stripe" &&
        rowA?.focus === "Enfoque de A" &&
        rowA?.members.length === 1 &&
        rowA?.members[0].userId === personA.id &&
        rowA?.members[0].role === "org_admin",
      JSON.stringify(rowA?.members),
    );
    check("B: billing manual por defecto, sin enfoque", rowB?.billing === "manual" && rowB?.focus === null);
    check(
      "el overview no lista personas sin organización como filas",
      !overview.tenants.some((t) => personIds.includes(t.orgId)),
    );
    check("B no tiene JobRun", rowB?.lastJobRun === null, JSON.stringify(rowB?.lastJobRun));
    check(
      "los totales cuentan a A y B como tenants",
      overview.totals.tenants >= 2, // A + B, al menos
      `tenants=${overview.totals.tenants}`,
    );
    check(
      "active7d incluye a A (JobRun ok reciente)",
      overview.totals.active7d >= 1,
      `active7d=${overview.totals.active7d}`,
    );

    // --- 2. updateTenantQuota ---
    const before = await withPlatformBypass((tx) => tx.userQuota.findUnique({ where: { ownerId: userA } }));
    check("A arranca con xPagesPerDay default (2)", before?.xPagesPerDay === 2, `es ${before?.xPagesPerDay}`);

    const patched = await withPlatformBypass((tx) => updateTenantQuota(tx, userA, { xPagesPerDay: 9 }));
    check("updateTenantQuota devuelve xPagesPerDay=9", patched.xPagesPerDay === 9, `es ${patched.xPagesPerDay}`);

    const after = await withPlatformBypass((tx) => tx.userQuota.findUnique({ where: { ownerId: userA } }));
    check(
      "la cuota de A quedó en 9 en la DB",
      after?.xPagesPerDay === 9,
      `es ${after?.xPagesPerDay}`,
    );

    // --- 3. Crear organización por email del primer org_admin ---
    const created = await createOrganizationByAdminEmail({
      name: "QA Org C",
      focus: "Enfoque C",
      adminEmail: personC.email.toUpperCase(), // el email se resuelve sin distinguir mayúsculas
      billing: "manual",
    });
    orgIds.push(created.orgId);
    const mC = await prisma.membership.findFirst({ where: { orgId: created.orgId, userId: personC.id } });
    check("crear org: la persona queda org_admin", mC?.role === "org_admin", JSON.stringify(mC));
    check("crear org: billing y focus guardados", created.billing === "manual" && created.focus === "Enfoque C");

    await expectAdminError("crear org con email inexistente -> user_not_found", "user_not_found", () =>
      createOrganizationByAdminEmail({
        name: "QA Org X",
        focus: null,
        adminEmail: `nadie-${randomUUID()}@tools4foresight.test`,
        billing: "manual",
      }),
    );
    await expectAdminError("segunda org para quien ya tiene una -> already_in_organization", "already_in_organization", () =>
      createOrganizationByAdminEmail({ name: "QA Org Y", focus: null, adminEmail: personA.email, billing: "manual" }),
    );
    const orgsNamedY = await prisma.organization.count({ where: { name: "QA Org Y" } });
    check("la org rechazada no quedó creada", orgsNamedY === 0, `hay ${orgsNamedY}`);

    // --- 4. Editar focus / billing ---
    const edited = await updateOrganization(userB, { focus: "Nuevo enfoque", billing: "stripe" });
    check("updateOrganization devuelve focus y billing nuevos", edited.focus === "Nuevo enfoque" && edited.billing === "stripe");
    const orgBRow = await prisma.organization.findUnique({ where: { id: userB } });
    check("focus y billing quedaron en la DB", orgBRow?.focus === "Nuevo enfoque" && orgBRow?.billing === "stripe");
    const cleared = await updateOrganization(userB, { focus: null });
    check("focus null limpia el enfoque", cleared.focus === null);
    let badBilling = false;
    try {
      parseOrganizationPatch({ billing: "paypal" });
    } catch {
      badBilling = true;
    }
    check("billing inválido se rechaza", badBilling);
    await expectAdminError("editar org inexistente -> organization_not_found", "organization_not_found", () =>
      updateOrganization(randomUUID(), { focus: "x" }),
    );

    // --- 5. Miembros ---
    const added = await addMember(userB, personD.email, "member");
    check("addMember agrega a D como member", added.userId === personD.id && added.role === "member");
    await expectAdminError("agregar a D otra vez (misma org) -> already_in_organization", "already_in_organization", () =>
      addMember(userB, personD.email, "member"),
    );
    await expectAdminError("agregar a D en otra org -> already_in_organization", "already_in_organization", () =>
      addMember(userA, personD.email, "member"),
    );
    const dMemberships = await prisma.membership.count({ where: { userId: personD.id } });
    check("D sigue con exactamente 1 membresía", dMemberships === 1, `tiene ${dMemberships}`);
    await expectAdminError("agregar email inexistente -> user_not_found", "user_not_found", () =>
      addMember(userB, `nadie-${randomUUID()}@tools4foresight.test`, "member"),
    );
    await expectAdminError("agregar a org inexistente -> organization_not_found", "organization_not_found", () =>
      addMember(randomUUID(), personD.email, "member"),
    );

    await setMemberRole(userB, personD.id, "org_admin");
    const dRole = await prisma.membership.findFirst({ where: { orgId: userB, userId: personD.id } });
    check("setMemberRole sube a D a org_admin", dRole?.role === "org_admin");
    await setMemberRole(userB, personB.id, "member"); // quedan D como org_admin
    await expectAdminError("no se puede degradar al último org_admin", "last_org_admin", () =>
      setMemberRole(userB, personD.id, "member"),
    );
    await expectAdminError("no se puede quitar al último org_admin", "last_org_admin", () =>
      removeMember(userB, personD.id),
    );
    await removeMember(userB, personB.id);
    const bLeft = await prisma.membership.count({ where: { orgId: userB, userId: personB.id } });
    check("removeMember quita a B (miembro) de su org", bLeft === 0);
    await expectAdminError("quitar a quien no es miembro -> membership_not_found", "membership_not_found", () =>
      removeMember(userB, personB.id),
    );
    const overview2 = await withPlatformBypass((tx) => getAdminOverview(tx));
    const rowB2 = overview2.tenants.find((t) => t.orgId === userB);
    check(
      "el overview refleja los miembros actuales de la org",
      rowB2?.members.length === 1 && rowB2.members[0].userId === personD.id,
      JSON.stringify(rowB2?.members),
    );

    // --- 6. Guard de platform admin en TODAS las routes de /api/admin ---
    const apiAdminDir = join(process.cwd(), "src", "app", "api", "admin");
    const routes = routeFiles(apiAdminDir);
    const unguarded = routes.filter((f) => {
      const src = readFileSync(f, "utf8");
      // cada handler exportado tiene que llamar al guard de plataforma
      const handlers = (src.match(/export async function (GET|POST|PATCH|PUT|DELETE)\b/g) ?? []).length;
      const guards = (src.match(/await requirePlatformAdminApi\(\)/g) ?? []).length;
      return handlers === 0 || guards < handlers;
    });
    check(
      "todas las routes de /api/admin exigen requirePlatformAdminApi",
      routes.length >= 6 && unguarded.length === 0,
      `routes=${routes.length} sin guard: ${unguarded.join(", ")}`,
    );
    check(
      "las rutas de organizaciones existen",
      routes.some((f) => f.includes(join("organizations", "[id]", "members", "[userId]"))),
    );

    // --- 7. sendAdminAlert sin RESEND_API_KEY ---
    const savedResendKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;

    try {
      const first = await sendAdminAlert(testAlertKind, "QA alerta", "cuerpo de prueba");
      check(
        "sendAdminAlert sin RESEND_API_KEY no lanza y no manda de verdad",
        first.skipped === false && first.sent === false,
        JSON.stringify(first),
      );

      const flag = await withPlatformBypass((tx) =>
        tx.platformFlag.findUnique({ where: { key: `alert:${testAlertKind}:lastSentAt` } }),
      );
      check("dejó el flag de dedupe en platform_flags", flag !== null, JSON.stringify(flag));

      const second = await sendAdminAlert(testAlertKind, "QA alerta", "cuerpo de prueba 2");
      check(
        "la segunda llamada (<24h, mismo kind) devuelve { skipped: true }",
        second.skipped === true,
        JSON.stringify(second),
      );
    } finally {
      if (savedResendKey !== undefined) process.env.RESEND_API_KEY = savedResendKey;
    }
  } finally {
    // Orgs primero (cascada a membresías, cuota, items, uso), luego las personas.
    await withPlatformBypass((tx) => tx.organization.deleteMany({ where: { id: { in: orgIds } } }));
    await withPlatformBypass((tx) => tx.user.deleteMany({ where: { id: { in: personIds } } }));
    await withPlatformBypass((tx) =>
      tx.platformFlag.deleteMany({ where: { key: `alert:${testAlertKind}:lastSentAt` } }),
    );
    console.log("\n[cleanup] organizaciones, personas y flag de prueba borrados");
    await prisma.$disconnect();
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) fallaron.`);
    process.exit(1);
  }
  console.log("\nTodos los checks pasaron.");
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
