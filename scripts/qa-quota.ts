/**
 * QA de cuotas (criterio de aceptación de la Fase 2, tarea 2.4).
 *
 *   npm run qa:quota
 *
 * Crea una organización de prueba (el tenant; su cuota es por organización, no
 * por persona), le fija analyzeItemsPerDay=2 y comprueba que
 * `reserveQuota` es atómica y respeta el límite: dos reservas pasan, la
 * tercera no. Después fuerza `windowResetAt` al pasado y confirma que el
 * reset diario deja cupo de nuevo. Por último comprueba que `recordUsage`
 * escribe el `UsageEvent` con `ownerId` = la org. Al final borra la org y su
 * admin de prueba.
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { withOwner, withPlatformBypass } from "../src/lib/tenant-db";
import { reserveQuota, recordUsage } from "../src/lib/quota";
import { resolveMembership } from "../src/lib/organizations";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  const fx = new QaFixtures("quota");

  try {
    // createOrganization siembra el UserQuota default (analyzeItemsPerDay=150 de fábrica,
    // pero lo fijamos explícito abajo para que el test no dependa de ese default).
    const { orgId: ownerId, adminUserId } = await fx.createOrg("quota");

    await withPlatformBypass((tx) =>
      tx.userQuota.update({ where: { ownerId }, data: { analyzeItemsPerDay: 2 } }),
    );

    const r1 = await withOwner(ownerId, (tx) => reserveQuota(tx, ownerId, "analyze_items", 1));
    const r2 = await withOwner(ownerId, (tx) => reserveQuota(tx, ownerId, "analyze_items", 1));
    const r3 = await withOwner(ownerId, (tx) => reserveQuota(tx, ownerId, "analyze_items", 1));

    check("reserva 1/2 devuelve true", r1 === true, `devolvió ${r1}`);
    check("reserva 2/2 devuelve true", r2 === true, `devolvió ${r2}`);
    check("reserva 3 (sin cupo) devuelve false", r3 === false, `devolvió ${r3}`);

    const usedBeforeReset = await withOwner(ownerId, (tx) =>
      tx.userQuota.findUnique({ where: { ownerId }, select: { analyzeUsedToday: true } }),
    );
    check(
      "el contador quedó en 2 tras las dos reservas exitosas",
      usedBeforeReset?.analyzeUsedToday === 2,
      `es ${usedBeforeReset?.analyzeUsedToday}`,
    );

    // Forzamos la ventana al pasado: la siguiente reserva debe resetear los
    // contadores y volver a tener cupo, en vez de seguir acumulando sobre el 2.
    await withPlatformBypass((tx) =>
      tx.userQuota.update({
        where: { ownerId },
        data: { windowResetAt: new Date(Date.now() - 1000) },
      }),
    );

    const r4 = await withOwner(ownerId, (tx) => reserveQuota(tx, ownerId, "analyze_items", 1));
    check("tras vencer la ventana, la 4ª reserva devuelve true", r4 === true, `devolvió ${r4}`);

    const quotaAfterReset = await withOwner(ownerId, (tx) =>
      tx.userQuota.findUnique({ where: { ownerId } }),
    );
    check(
      "el reset dejó analyze_used_today en 1 (solo la reserva que se acaba de hacer)",
      quotaAfterReset?.analyzeUsedToday === 1,
      `es ${quotaAfterReset?.analyzeUsedToday}`,
    );
    check(
      "windowResetAt quedó en el futuro tras el reset",
      (quotaAfterReset?.windowResetAt.getTime() ?? 0) > Date.now(),
    );

    await withOwner(ownerId, (tx) => recordUsage(tx, ownerId, "fetch", 1));
    const events = await withOwner(ownerId, (tx) => tx.usageEvent.findMany({ where: { ownerId } }));
    check("recordUsage insertó un UsageEvent", events.length === 1, `hay ${events.length}`);
    check("el UsageEvent quedó con kind=fetch y units=1", events[0]?.kind === "fetch" && events[0]?.units === 1);
    check(
      "el UsageEvent es de la organización, no de la persona",
      events[0]?.ownerId === ownerId && ownerId !== adminUserId,
      `ownerId=${events[0]?.ownerId}`,
    );

    // La cuota es UNA por organización: dos personas de la misma org gastan del
    // mismo cupo. El miembro resuelve su tenant como lo haría una request
    // (resolveMembership) y reserva con ESE ownerId: el contador de la org sube.
    const memberId = await fx.createUser("quota-member");
    await fx.addMember(ownerId, memberId);
    const resolved = await resolveMembership(memberId);
    const memberOwner = resolved.kind === "one" ? resolved.orgId : "";
    check("el miembro resuelve la misma org que la admin", memberOwner === ownerId, JSON.stringify(resolved));
    const before = await withOwner(ownerId, (tx) =>
      tx.userQuota.findUnique({ where: { ownerId }, select: { analyzeUsedToday: true } }),
    );
    if (memberOwner) {
      await withOwner(memberOwner, (tx) => reserveQuota(tx, memberOwner, "analyze_items", 1));
    }
    const after = await withOwner(ownerId, (tx) =>
      tx.userQuota.findUnique({ where: { ownerId }, select: { analyzeUsedToday: true } }),
    );
    check(
      "la reserva del miembro gasta el mismo cupo de la org",
      (after?.analyzeUsedToday ?? -1) === (before?.analyzeUsedToday ?? -99) + 1,
      `antes ${before?.analyzeUsedToday}, después ${after?.analyzeUsedToday}`,
    );
  } finally {
    await fx.cleanup();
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
