/**
 * QA del alta de enlaces por org_admin (uno / lista / CSV).
 *
 *   npm run qa:intake
 *
 * Corre contra la base real, sin servidor HTTP: el guard de rol depende de la sesión
 * de Next y no corre fuera de una request (mismo criterio que qa:admin), así que se
 * comprueba (a) estáticamente que las dos rutas llaman `requireOrgAdminApi`, y (b)
 * con `resolveMembership` que el `member` y el `org_admin` resuelven a roles distintos
 * — que es exactamente lo que ese guard compara. El resto ejercita `parseLinks` +
 * `importSignals`, que es lo que la ruta batch ejecuta tras el guard.
 *
 * Casos: las 3 vías crean con el `source` correcto y `addedByUserId`; el `addedAt`
 * del CSV se respeta (y sin fecha cae en "ahora"); duplicados contra el banco y
 * dentro del lote se cuentan sin error; inválidas se reportan; reimportar el mismo
 * lote da 0 nuevas; el mismo URL en dos organizaciones NO es duplicado; las señales de
 * A no se ven desde B.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withOwner } from "../src/lib/tenant-db";
import { resolveMembership } from "../src/lib/organizations";
import { parseLinks } from "../src/lib/csv-links";
import { importSignals } from "../src/lib/signal-intake";
import { signalInput } from "../src/lib/signal-input";
import { claimSignal, releaseSignal } from "../src/lib/process-queue";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  const fx = new QaFixtures("intake");
  try {
    const a = await fx.createOrg("a");
    const b = await fx.createOrg("b");
    const memberId = await fx.createUser("a-member");
    await fx.addMember(a.orgId, memberId, "member");

    // --- Rol -----------------------------------------------------------------
    for (const route of ["src/app/api/signals/route.ts", "src/app/api/signals/batch/route.ts"]) {
      const src = readFileSync(join(process.cwd(), route), "utf8");
      const post = src.slice(src.indexOf("export async function POST"));
      check(`${route}: POST llama requireOrgAdminApi`, post.includes("requireOrgAdminApi()"));
      check(`${route}: POST agenda scheduleProcessing y fija maxDuration 300`, post.includes("scheduleProcessing(") && /export const maxDuration = 300/.test(src));
    }
    const adminM = await resolveMembership(a.adminUserId);
    const memberM = await resolveMembership(memberId);
    check(
      "el guard distingue: admin -> org_admin, member -> member (=> 403 not_org_admin)",
      adminM.kind === "one" && adminM.orgRole === "org_admin" && memberM.kind === "one" && memberM.orgRole === "member",
      JSON.stringify({ adminM, memberM }),
    );

    // --- Una (misma ruta de datos que POST /api/signals) -----------------------
    const single = "https://qa-intake.test/single";
    await withOwner(a.orgId, (tx) =>
      tx.signal.create({
        data: signalInput(single, a.orgId, { source: "single", addedByUserId: a.adminUserId, notes: "  nota uno  " }),
      }),
    );
    const s1 = await withOwner(a.orgId, (tx) => tx.signal.findFirstOrThrow({ where: { ownerId: a.orgId, url: single } }));
    check("single: source, addedBy y nota", s1.source === "single" && s1.addedByUserId === a.adminUserId && s1.notes === "nota uno");

    // --- Lista -----------------------------------------------------------------
    const listText = [
      "qa-intake.test/l1",
      "https://QA-INTAKE.test/l2#frag",
      "qa-intake.test/l1?utm_source=tw", // repetida en el lote tras normalizar
      single, // ya está en el banco
      "esto no es url",
    ].join("\n");
    const listSummary = await importSignals({
      orgId: a.orgId,
      userId: a.adminUserId,
      source: "list",
      parsed: parseLinks("list", listText),
    });
    check(
      "lista: 2 nuevas, 2 ya estaban (1 en banco + 1 repetida), 1 inválida",
      listSummary.created === 2 && listSummary.duplicates === 2 && listSummary.invalid.length === 1,
      JSON.stringify(listSummary),
    );
    const l = await withOwner(a.orgId, (tx) =>
      tx.signal.findMany({ where: { ownerId: a.orgId, url: { startsWith: "https://qa-intake.test/l" } } }),
    );
    check("lista: source=list, addedBy, fetchStatus pending", l.length === 2 && l.every((r) => r.source === "list" && r.addedByUserId === a.adminUserId && r.fetchStatus === "pending"));
    check("lista: URL normalizada (sin fragmento ni utm)", l.some((r) => r.url === "https://qa-intake.test/l2") && l.some((r) => r.url === "https://qa-intake.test/l1"));

    // --- CSV con fechas --------------------------------------------------------
    const csv = [
      "url;nota;fecha",
      "https://qa-intake.test/c1;\"con, coma\";2026-01-15",
      "https://qa-intake.test/c2;;03/02/2025",
      "https://qa-intake.test/c3;sin fecha;",
      "https://qa-intake.test/c4;futura;2099-01-01",
      "https://qa-intake.test/c1;repetida;2026-01-16",
    ].join("\n");
    const before = Date.now();
    const csvSummary = await importSignals({ orgId: a.orgId, userId: a.adminUserId, source: "csv", parsed: parseLinks("csv", csv) });
    check(
      "csv: 3 nuevas, 1 ya estaba, 1 inválida (fecha futura)",
      csvSummary.created === 3 && csvSummary.duplicates === 1 && csvSummary.invalid.length === 1 && csvSummary.invalid[0].line === 5,
      JSON.stringify(csvSummary),
    );
    const c = Object.fromEntries(
      (await withOwner(a.orgId, (tx) => tx.signal.findMany({ where: { ownerId: a.orgId, source: "csv" } }))).map((r) => [r.url, r]),
    );
    check("csv: addedAt de la fila respetado (ISO)", c["https://qa-intake.test/c1"]?.addedAt.toISOString() === "2026-01-15T12:00:00.000Z");
    check("csv: DD/MM/YYYY respetado", c["https://qa-intake.test/c2"]?.addedAt.toISOString() === "2025-02-03T12:00:00.000Z");
    const c3 = c["https://qa-intake.test/c3"];
    check("csv: sin fecha -> ahora", !!c3 && c3.addedAt.getTime() >= before - 5_000 && c3.addedAt.getTime() <= Date.now() + 5_000);
    check("csv: nota con coma entre comillas y source=csv", c["https://qa-intake.test/c1"]?.notes === "con, coma" && c["https://qa-intake.test/c1"]?.source === "csv");
    check("csv: la inválida no se creó", !c["https://qa-intake.test/c4"]);

    // --- Reimportar el mismo lote ---------------------------------------------
    const again = await importSignals({ orgId: a.orgId, userId: a.adminUserId, source: "csv", parsed: parseLinks("csv", csv) });
    check("reimportar: 0 nuevas, 4 ya estaban", again.created === 0 && again.duplicates === 4, JSON.stringify(again));

    // --- Cola: claim atómico -----------------------------------------------------
    const claimTarget = (await withOwner(a.orgId, (tx) => tx.signal.findFirstOrThrow({ where: { ownerId: a.orgId, url: single } }))).id;
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimSignal(a.orgId, claimTarget)));
    check("claim: de 6 reclamos simultáneos gana exactamente 1", claims.filter(Boolean).length === 1, JSON.stringify(claims));
    check("claim: con el lease vigente un segundo reclamo falla", !(await claimSignal(a.orgId, claimTarget)));
    await releaseSignal(a.orgId, claimTarget);
    check("claim: tras soltarlo se puede reclamar de nuevo", await claimSignal(a.orgId, claimTarget));
    check("claim: lease vencido (mayor que leaseMs) se puede retomar", await claimSignal(a.orgId, claimTarget, -1));
    await withOwner(a.orgId, (tx) => tx.signal.updateMany({ where: { id: claimTarget }, data: { fetchStatus: "success" } }));
    await releaseSignal(a.orgId, claimTarget);
    check("claim: una señal que ya no está pending no se reclama", !(await claimSignal(a.orgId, claimTarget, -1)));
    check("claim: otra organización no puede reclamarla", !(await claimSignal(b.orgId, claimTarget, -1)));
    await withOwner(a.orgId, (tx) => tx.signal.updateMany({ where: { id: claimTarget }, data: { fetchStatus: "pending", fetchedAt: null } }));
    check("importSignals devuelve los ids de las nuevas", listSummary.createdIds.length === 2 && csvSummary.createdIds.length === 3 && again.createdIds.length === 0);

    // --- Aislamiento -----------------------------------------------------------
    const inB = await importSignals({ orgId: b.orgId, userId: b.adminUserId, source: "list", parsed: parseLinks("list", `${single}\nqa-intake.test/l1`) });
    check("mismo URL en otra org NO es duplicado", inB.created === 2 && inB.duplicates === 0, JSON.stringify(inB));
    const countA = await withOwner(a.orgId, (tx) => tx.signal.count());
    const countB = await withOwner(b.orgId, (tx) => tx.signal.count());
    check("cada org ve solo lo suyo (A=6, B=2)", countA === 6 && countB === 2, `A=${countA} B=${countB}`);
  } finally {
    await fx.cleanup();
  }
  console.log(failures === 0 ? "\nTodo verde." : `\n${failures} fallo(s).`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
