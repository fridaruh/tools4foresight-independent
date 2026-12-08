/**
 * QA de favoritos por persona (`signal_favorites`) y del explorador /senales.
 *
 *   npm run qa:favorites
 *
 * Usa la base (DATABASE_URL, rol t4f_app sin BYPASSRLS) como todo `npm run qa`.
 * Fixtures con prefijo `qa-favorites-…`; al final borra las orgs (cascade) y las
 * personas.
 *
 * Monta:
 *   - org A: admin + member. Señales: p1, p2, p3 publicadas; pend pendiente.
 *   - org B: admin. Señal pb publicada.
 *
 * Comprueba:
 *   1. Guardar/quitar: idempotente; la persona ve solo SUS favoritos (aislamiento
 *      entre personas de la misma org); quitar el de una no toca el de la otra.
 *   2. Entre orgs: B no ve (ni cuenta, ni borra) favoritos de A; A no puede guardar
 *      una señal de B (addFavorite = false, y a mano la FK compuesta lo rechaza);
 *      un favorito con owner_id de B desde withOwner(A) lo rechaza RLS (WITH CHECK);
 *      sin contexto no se ve ninguna fila.
 *   3. Publicación: no se puede guardar una pendiente; el detalle de una pendiente
 *      es null (404) para cualquiera; una favorita que se despublica deja de
 *      listarse y vuelve al republicarse.
 *   4. Explorador: loadSenalesPage solo trae publicadas de la org; los vecinos del
 *      detalle excluyen pendientes y son de la misma org.
 *   5. Cascada: borrar una señal se lleva sus favoritos; borrar a una persona se
 *      lleva los suyos y no los de otra.
 *   6. Catálogo: RLS ENABLE+FORCE, tenant_isolation y platform_bypass TO
 *      t4f_platform, FK compuesta y FK a users con ON DELETE CASCADE.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { withOwner, withPlatformBypass } from "../src/lib/tenant-db";
import {
  addFavorite,
  isFavorite,
  listFavoriteIds,
  listFavoriteSignals,
  removeFavorite,
  type FavoriteKey,
} from "../src/lib/favorites";
import { loadSenalDetail, loadSenalesPage } from "../src/lib/senales";
import { DEFAULT_SENALES_FILTERS } from "../src/lib/senales-query";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function section(title: string) {
  console.log(`\n── ${title}`);
}

function errorText(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown; meta?: unknown } | null;
  return `${String(e?.code ?? "")} ${String(e?.message ?? "")} ${JSON.stringify(e?.meta ?? "")}`;
}

async function expectRejected(
  fn: () => Promise<unknown>,
  pattern: RegExp,
): Promise<{ ok: boolean; detail: string }> {
  try {
    await fn();
    return { ok: false, detail: "se aceptó" };
  } catch (error) {
    const text = errorText(error);
    return pattern.test(text) ? { ok: true, detail: "" } : { ok: false, detail: `falló por otra cosa: ${text}` };
  }
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

async function mkSignal(orgId: string, label: string, published: boolean): Promise<string> {
  const row = await withOwner(orgId, (tx) =>
    tx.signal.create({
      data: {
        ownerId: orgId,
        url: `https://example.test/qa-favorites/${label}/${randomUUID()}`,
        domain: "example.test",
        source: "single",
        title: `QA favoritos ${label}`,
        publishStatus: published ? "published" : "pending",
        publishedAt: published ? new Date() : null,
      },
      select: { id: true },
    }),
  );
  return row.id;
}

async function main() {
  const fx = new QaFixtures("favorites");
  try {
    const orgA = await fx.createOrg("a");
    const orgB = await fx.createOrg("b");
    const A = orgA.orgId;
    const B = orgB.orgId;
    const memberA = await fx.createUser("a-member");
    await fx.addMember(A, memberA, "member");

    // Que un cron real no despache jobs a estos bancos de prueba.
    for (const org of [A, B]) {
      await withOwner(org, (tx) => tx.userQuota.update({ where: { ownerId: org }, data: { pipelineEnabled: false } }));
    }

    const p1 = await mkSignal(A, "p1", true);
    const p2 = await mkSignal(A, "p2", true);
    const p3 = await mkSignal(A, "p3", true);
    const pend = await mkSignal(A, "pend", false);
    const pb = await mkSignal(B, "pb", true);

    const adminA: FavoriteKey = { orgId: A, userId: orgA.adminUserId };
    const memA: FavoriteKey = { orgId: A, userId: memberA };
    const adminB: FavoriteKey = { orgId: B, userId: orgB.adminUserId };

    // ── 1. Por persona ────────────────────────────────────────────────────────
    section("Favoritos por persona");
    check("admin A guarda p1", await addFavorite(adminA, p1));
    check("guardar p1 otra vez es idempotente", await addFavorite(adminA, p1));
    check("admin A guarda p2", await addFavorite(adminA, p2));
    check("member A guarda p1", await addFavorite(memA, p1));
    check("member A guarda p3", await addFavorite(memA, p3));

    const idsAdmin = await listFavoriteIds(adminA);
    const idsMember = await listFavoriteIds(memA);
    check("admin A ve exactamente {p1, p2}", sameSet(idsAdmin, [p1, p2]), JSON.stringify(idsAdmin));
    check("member A ve exactamente {p1, p3} (no los de la admin)", sameSet(idsMember, [p1, p3]), JSON.stringify(idsMember));
    check("isFavorite(member, p2) = false aunque la admin la tenga", !(await isFavorite(memA, p2)));

    const rows = await withOwner(A, (tx) => tx.signalFavorite.count({ where: { ownerId: A, signalId: p1 } }));
    check("p1 tiene 2 filas (una por persona), no se duplicó", rows === 2, `filas ${rows}`);

    await removeFavorite(memA, p1);
    check("member quita p1: ya no la ve", !(await isFavorite(memA, p1)));
    check("…y la admin la sigue teniendo", await isFavorite(adminA, p1));
    await removeFavorite(memA, p1);
    check("quitar dos veces no falla", !(await isFavorite(memA, p1)));

    const listed = await listFavoriteSignals(adminA);
    check(
      "listFavoriteSignals(admin A) devuelve sus señales, la más reciente primero",
      listed.length === 2 && listed[0].id === p2 && listed[1].id === p1,
      JSON.stringify(listed.map((s) => s.id)),
    );

    // ── 2. Entre organizaciones ──────────────────────────────────────────────
    section("Aislamiento entre organizaciones");
    check("admin A no puede guardar una señal de B (addFavorite = false)", !(await addFavorite(adminA, pb)));
    check("admin B no puede guardar una señal de A", !(await addFavorite(adminB, p1)));
    check("admin B no ve favoritos (lista vacía)", (await listFavoriteIds(adminB)).length === 0);

    const seenFromB = await withOwner(B, (tx) => tx.signalFavorite.count());
    check("withOwner(B) cuenta 0 favoritos (los de A no existen para B)", seenFromB === 0, `contó ${seenFromB}`);
    const rawFromB = await withOwner(B, (tx) =>
      tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM signal_favorites WHERE owner_id = ${A}`,
    );
    check("withOwner(B) raw SQL sobre owner A = 0", Number(rawFromB[0]?.n) === 0);
    const delFromB = await withOwner(B, (tx) => tx.$executeRaw`DELETE FROM signal_favorites WHERE owner_id = ${A}`);
    check("withOwner(B) DELETE de favoritos de A afecta 0 filas", delFromB === 0, `afectó ${delFromB}`);

    const noCtx = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM signal_favorites`;
    check("sin contexto (prisma directo) count(*) = 0 — RLS activo", Number(noCtx[0]?.n) === 0, `contó ${noCtx[0]?.n}`);

    const fk = await expectRejected(
      () => withOwner(A, (tx) => tx.signalFavorite.create({ data: { ownerId: A, userId: orgA.adminUserId, signalId: pb } })),
      /P2003|23503|foreign key/i,
    );
    check("a mano, withOwner(A) no puede crear un favorito hacia una señal de B (FK compuesta)", fk.ok, fk.detail);

    const rls = await expectRejected(
      () => withOwner(A, (tx) => tx.signalFavorite.create({ data: { ownerId: B, userId: orgA.adminUserId, signalId: pb } })),
      /row-level security|42501|policy/i,
    );
    check("withOwner(A) no puede insertar un favorito con owner_id de B (WITH CHECK)", rls.ok, rls.detail);

    const both = await withPlatformBypass((tx) => tx.signalFavorite.count({ where: { ownerId: { in: [A, B] } } }));
    check("withPlatformBypass ve los favoritos de A (3)", both === 3, `contó ${both}`);

    // ── 3. Publicación ───────────────────────────────────────────────────────
    section("Solo publicadas");
    check("no se puede guardar una pendiente (ni siendo admin)", !(await addFavorite(adminA, pend)));
    check("detalle de una pendiente = null (404) aunque sea de la org", (await loadSenalDetail(A, pend)) === null);
    check("detalle de una señal de B pedida desde A = null (404)", (await loadSenalDetail(A, pb)) === null);
    check("detalle de un id inexistente = null", (await loadSenalDetail(A, randomUUID())) === null);
    check("detalle de p1 desde A existe", (await loadSenalDetail(A, p1))?.signal.id === p1);

    await withOwner(A, (tx) => tx.signal.update({ where: { id: p2 }, data: { publishStatus: "pending" } }));
    check("una favorita despublicada deja de listarse", !(await listFavoriteIds(adminA)).includes(p2));
    await withOwner(A, (tx) => tx.signal.update({ where: { id: p2 }, data: { publishStatus: "published" } }));
    check("…y vuelve al republicarse (el favorito se conservó)", (await listFavoriteIds(adminA)).includes(p2));

    // ── 4. Explorador ────────────────────────────────────────────────────────
    section("Explorador /senales");
    const page = await loadSenalesPage(A, DEFAULT_SENALES_FILTERS);
    const pageIds = page.items.map((s) => s.id);
    check(
      "loadSenalesPage(A) trae exactamente las publicadas de A",
      sameSet(pageIds, [p1, p2, p3]) && page.total === 3 && page.allTotal === 3,
      JSON.stringify({ pageIds, total: page.total, allTotal: page.allTotal }),
    );
    const searched = await loadSenalesPage(A, { ...DEFAULT_SENALES_FILTERS, search: "favoritos p3" });
    check("la búsqueda filtra por título", searched.items.length === 1 && searched.items[0].id === p3);

    await withOwner(A, async (tx) => {
      await tx.semanticLink.create({ data: { ownerId: A, itemAId: p1, itemBId: p3, score: 0.8 } });
      await tx.semanticLink.create({ data: { ownerId: A, itemAId: pend, itemBId: p1, score: 0.9 } });
    });
    const detail = await loadSenalDetail(A, p1);
    const neighborIds = detail?.neighbors.map((n) => n.id) ?? [];
    check("los vecinos de p1 son solo publicados ([p3]; la pendiente no sale)", sameSet(neighborIds, [p3]), JSON.stringify(neighborIds));
    check("el vecino trae fuerza en palabras, no score", detail?.neighbors[0]?.strength === "fuerte" && !("score" in (detail?.neighbors[0] ?? {})));

    // ── 5. Cascada ───────────────────────────────────────────────────────────
    section("Cascada");
    await withOwner(A, (tx) => tx.signal.delete({ where: { id: p1 } }));
    const p1Rows = await withOwner(A, (tx) => tx.signalFavorite.count({ where: { ownerId: A, signalId: p1 } }));
    check("borrar p1 se lleva sus favoritos", p1Rows === 0, `quedan ${p1Rows}`);
    check("…y la admin conserva p2", sameSet(await listFavoriteIds(adminA), [p2]));

    await withPlatformBypass((tx) => tx.user.delete({ where: { id: memberA } }));
    const memRows = await withOwner(A, (tx) => tx.signalFavorite.count({ where: { ownerId: A, userId: memberA } }));
    check("borrar a la persona member se lleva sus favoritos", memRows === 0, `quedan ${memRows}`);
    check("…y no toca los de la admin", sameSet(await listFavoriteIds(adminA), [p2]));
    const p3Still = await withOwner(A, (tx) => tx.signal.count({ where: { ownerId: A, id: p3 } }));
    check("…ni la señal que había guardado (es de la org)", p3Still === 1);

    // ── 6. Catálogo ──────────────────────────────────────────────────────────
    section("Catálogo de la base");
    const rel = await prisma.$queryRaw<Array<{ rls: boolean; force: boolean }>>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
      WHERE oid = 'public.signal_favorites'::regclass`;
    check("signal_favorites tiene RLS ENABLE + FORCE", rel[0]?.rls === true && rel[0]?.force === true, JSON.stringify(rel));
    const pols = await prisma.$queryRaw<Array<{ policyname: string; roles: string; qual: string | null }>>`
      SELECT policyname, roles::text AS roles, qual FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'signal_favorites'`;
    check(
      "políticas: tenant_isolation (owner_id = app.owner_id) y platform_bypass TO t4f_platform",
      pols.some((p) => p.policyname === "tenant_isolation" && (p.qual ?? "").includes("app.owner_id")) &&
        pols.some((p) => p.policyname === "platform_bypass" && p.roles === "{t4f_platform}"),
      JSON.stringify(pols),
    );
    const fks = await prisma.$queryRaw<Array<{ name: string; ref: string; del: string }>>`
      SELECT conname::text AS name, confrelid::regclass::text AS ref, confdeltype::text AS del
      FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.signal_favorites'::regclass`;
    const want = [
      ["signal_favorites_owner_id_fkey", "organizations"],
      ["signal_favorites_user_id_fkey", "users"],
      ["signal_favorites_owner_id_signal_id_fkey", "signals"],
    ];
    check(
      "FKs: owner->organizations, user->users, (owner, signal)->signals, todas ON DELETE CASCADE",
      want.every(([name, ref]) => fks.some((f) => f.name === name && f.ref === ref && f.del === "c")),
      JSON.stringify(fks),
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
