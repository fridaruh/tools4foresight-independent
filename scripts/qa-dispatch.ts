/**
 * QA del dispatcher y del runner (Fase 3, tareas 3.1b y 3.11).
 *
 *   npm run qa:dispatch
 *
 * Qué se puede probar sin `next dev` arriba: la parte pura. El fan-out de
 * `dispatch()` hace HTTP contra `/api/jobs/<job>/run`, así que no entra aquí;
 * lo que sí entra es todo lo que decide A QUIÉN se despacha, que es donde un
 * error cruza datos entre tenants.
 *
 * Se crean dos tenants (organizaciones, cada una con su org_admin), A y B. Desde
 * la Fase 3 no hay ingesta ni "conexión" que exigir: un tenant califica para las
 * etapas del pipeline solo por tener el pipeline prendido.
 *
 * Y se comprueba:
 *   1. `listEligibleTenants("analyze")` trae a A y a B; `JOB_NAMES` ya no tiene
 *      `ingest`.
 *   2. `listEligibleTenants("graph")` no trae a A hasta que se le pone
 *      `graphDirtyAt` — el debounce de PLAN 3.10.
 *   3. `pipelineEnabled = false` lo saca de todas, y las únicas razones de salto
 *      que reporta `listTenants` son `pipeline_disabled` y `graph_not_dirty`.
 *   4. `runJob("fetch", A)` deja un `job_run` con status ok y processed 0
 *      (el tenant no tiene items).
 *   5. `claimCooldown` deja pasar una vez y bloquea la segunda.
 *   6. Lo que el dispatcher enumera son ids de ORGANIZACIÓN, nunca de persona:
 *      el `?owner=` del fan-out tiene que ser un `organizations.id`.
 *
 * Al final borra las dos organizaciones (cascade: su banco) y sus personas.
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { withOwner } from "../src/lib/tenant-db";
import { listEligibleTenants, listTenants } from "../src/lib/jobs/dispatcher";
import { claimCooldown, runJob } from "../src/lib/jobs/runner";
import { JOB_NAMES } from "../src/lib/jobs/types";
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
  const fx = new QaFixtures("dispatch");

  try {
    const orgA = await fx.createOrg("a");
    const orgB = await fx.createOrg("b");
    const a = orgA.orgId;
    const b = orgB.orgId;

    // --- 1. sin ingesta: todo tenant con pipeline prendido califica ---
    check(
      "JOB_NAMES ya no tiene `ingest`",
      !(JOB_NAMES as readonly string[]).includes("ingest"),
      JOB_NAMES.join(", "),
    );
    const analyze = await listEligibleTenants("analyze");
    check("analyze incluye a A y a B (no hay conexión que exigir)", analyze.includes(a) && analyze.includes(b));

    // --- 2. graph: solo los marcados como sucios ---
    const graphBefore = await listEligibleTenants("graph");
    check(
      "graph no incluye a nadie mientras graphDirtyAt sea null",
      !graphBefore.includes(a) && !graphBefore.includes(b),
      `trajo ${graphBefore.length} tenant(s)`,
    );

    await withOwner(a, (tx) =>
      tx.userQuota.updateMany({ where: { ownerId: a }, data: { graphDirtyAt: new Date() } }),
    );

    const graphAfter = await listEligibleTenants("graph");
    check("graph incluye al tenant tras marcar graphDirtyAt", graphAfter.includes(a));
    check("graph sigue sin incluir al tenant que no está sucio", !graphAfter.includes(b));

    // --- 4. pipelineEnabled = false lo saca de todo ---
    await withOwner(a, (tx) =>
      tx.userQuota.updateMany({ where: { ownerId: a }, data: { pipelineEnabled: false } }),
    );
    const disabled = await Promise.all([
      listEligibleTenants("fetch"),
      listEligibleTenants("analyze"),
      listEligibleTenants("graph"),
    ]);
    check(
      "pipelineEnabled=false saca al tenant de fetch, analyze y graph",
      disabled.every((list) => !list.includes(a)),
    );
    const selection = await listTenants("graph");
    const reasons = new Set(selection.skipped.map((sk) => sk.reason as string));
    const unexpected = [...reasons].filter((r) => r !== "pipeline_disabled" && r !== "graph_not_dirty");
    check(
      "las únicas razones de salto son pipeline_disabled y graph_not_dirty",
      unexpected.length === 0,
      unexpected.join(", "),
    );
    check(
      "A sale como pipeline_disabled",
      selection.skipped.some((sk) => sk.ownerId === a && sk.reason === "pipeline_disabled"),
    );
    await withOwner(a, (tx) =>
      tx.userQuota.updateMany({ where: { ownerId: a }, data: { pipelineEnabled: true } }),
    );

    // --- 5. runJob deja la corrida registrada ---
    const run = await runJob("fetch", a, { trigger: "manual", budgetMs: 20_000 });
    check("runJob('fetch') devuelve ok", run.ok === true, run.error ?? "");
    check("runJob('fetch') sin items procesa 0", run.processed === 0, `procesó ${run.processed}`);

    const jobRun = await withOwner(a, (tx) =>
      tx.jobRun.findFirst({ where: { ownerId: a, id: run.runId } }),
    );
    check("quedó la fila en job_runs", jobRun !== null);
    check("job_runs.status = ok", jobRun?.status === "ok", `es ${jobRun?.status}`);
    check("job_runs.job = fetch", jobRun?.job === "fetch", `es ${jobRun?.job}`);
    check("job_runs.finishedAt quedó puesto", jobRun?.finishedAt !== null);

    const foreign = await withOwner(b, (tx) => tx.jobRun.findMany({ where: { ownerId: b } }));
    check("el JobRun de A no aparece en el tenant B", foreign.length === 0, `B ve ${foreign.length}`);

    // --- 6. cooldown de las acciones manuales ---
    const first = await claimCooldown(a, "lastManualSyncAt", 30 * 60 * 1000);
    const second = await claimCooldown(a, "lastManualSyncAt", 30 * 60 * 1000);
    check("el primer claim del cooldown pasa", first.ok === true);
    check("el segundo claim del cooldown se bloquea", second.ok === false);

    // --- 7. el dispatcher habla en ids de organización ---
    const all = await Promise.all([
      listEligibleTenants("fetch"),
      listEligibleTenants("analyze"),
      listEligibleTenants("graph"),
    ]);
    const flat = all.flat();
    check(
      "ninguna lista del dispatcher trae el id de una PERSONA (solo organizaciones)",
      !flat.includes(orgA.adminUserId) && !flat.includes(orgB.adminUserId),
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
