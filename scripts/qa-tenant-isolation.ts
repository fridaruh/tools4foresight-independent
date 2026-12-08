/**
 * QA de aislamiento por tenant (criterio de aceptación de la Fase 1, de la Fase 1
 * "Organizaciones", del endurecimiento y de la Fase 3 "señales").
 *
 *   npx tsx scripts/qa-tenant-isolation.ts
 *
 * EL TENANT ES LA ORGANIZACIÓN: `owner_id` es un `organizations.id`, y una
 * persona llega a su banco por su `Membership` (src/lib/organizations.ts). Este
 * script monta, con fixtures de prefijo `qa-tenant-…`:
 *
 *   - org A: su admin + una segunda persona `member`, y una fila en CADA tabla de
 *     tenant (las 15 de TENANT_MODEL_FIELD, incluida signal_favorites).
 *   - org B: su admin, y lo mismo.
 *   - org X: un banco completo que se borra a media corrida (cascade).
 *   - personas sueltas: una sin organización y una con dos membresías.
 *
 * Y comprueba, contra la base:
 *   1. RLS por tabla: con `withOwner(A)` no se ve ni se borra NADA de B en
 *      ninguna tabla de tenant (raw SQL y ORM), A sí ve lo suyo, y sin contexto
 *      todas devuelven cero filas.
 *   2. Las pruebas clásicas sobre `signals`: lectura/escritura cruzada,
 *      WITH CHECK, bypass de plataforma.
 *   3. Membresía: dos personas de la misma org resuelven el mismo orgId y ven el
 *      mismo banco; persona sin org -> `none`; persona con dos -> `many` (sin
 *      elegir ninguna); `createOrganization` rechaza una segunda membresía y a
 *      una persona inexistente; `seedTenant` exige que la org exista.
 *   4. Cobertura de RLS: las tablas sin política son EXACTAMENTE las declaradas,
 *      las que tienen política son EXACTAMENTE las de TENANT_MODEL_FIELD, cada
 *      política compara su columna de dueño contra `app.owner_id`, y cada columna
 *      de dueño tiene FK a `organizations(id)` ON DELETE CASCADE (y ninguna sigue
 *      apuntando a `users`).
 *   5. Integridad de la migración `20261207120000_organizations`: cero huérfanos
 *      (todo owner_id existe en `organizations`) y toda persona preexistente con
 *      datos tiene su org unipersonal (id = su id) con membresía `org_admin`.
 *   6. Cascade: borrar una org se lleva su banco entero y no toca otra; borrar una
 *      persona no borra ningún banco.
 *   7. Endurecimiento (migración `20261208000000_isolation_hardening`):
 *      a. FKs compuestas por dueño: desde withOwner(A), un semantic_link, un
 *         custom field, un signals.cluster_id, un macro_cluster_id o un
 *         snapshot member que apunte a una fila de B falla por FK (y el catálogo
 *         tiene exactamente las FKs compuestas esperadas, con SET NULL (col)).
 *      b. `set_config('app.bypass_rls','on',true)` desde t4f_app ya no deja ver
 *         nada ajeno; t4f_app no puede hacer SET ROLE a t4f_platform; ninguna
 *         política menciona bypass_rls y cada tabla de tenant tiene
 *         `platform_bypass TO t4f_platform`.
 *      c. withPlatformBypass corre como t4f_platform y ve los dos bancos en las 15
 *         tablas.
 *      d. Cero señales con enlace PDF en toda la base.
 *   8. Fase 3 (migración `20261208020000_signals`): X salió por completo y
 *      `liked_items` pasó a ser `signals`.
 *      a. No existen `x_auth_tokens`, `ingestion_cursor`, `liked_items` ni
 *         `liked_item_custom_fields`, ni índices/constraints con prefijo
 *         `liked_item…`; `user_quotas` no tiene columnas `x_*`; no queda el flag
 *         `x_credits_depleted` en `platform_flags`.
 *      b. `signals` y `signal_custom_fields` tienen RLS ENABLE + FORCE,
 *         `tenant_isolation` y `platform_bypass TO t4f_platform`.
 *      c. La identidad de la señal es (owner_id, url): existe
 *         `signals_owner_id_url_key`, la misma URL dos veces en una org choca por
 *         unique, y la misma URL en otra org entra sin problema.
 *      d. `signals.added_by_user_id` -> users(id) ON DELETE SET NULL.
 *
 * El check de "sin contexto" es la prueba de fuego: si devuelve filas, es que
 * DATABASE_URL apunta a un rol con BYPASSRLS (en Neon, `neondb_owner`) y la
 * barrera de Postgres no existe. Ver scripts/setup-app-role.ts.
 *
 * Al final borra las organizaciones de prueba (cascade: su banco y membresías) y
 * después las personas.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import {
  withOwner,
  withPlatformBypass,
  tenantClient,
  TENANT_MODEL_FIELD,
  type TenantModel,
  type TenantTx,
} from "../src/lib/tenant-db";
import { seedTenant } from "../src/lib/seed-tenant";
import {
  AlreadyInOrganizationError,
  UnknownUserError,
  createOrganization,
  resolveMembership,
} from "../src/lib/organizations";
import { CATEGORIES } from "../src/config/categories";
import { QaFixtures } from "./qa-helpers/orgs";

/**
 * Las tablas que NO llevan política de RLS, y que por lo tanto tienen que estar
 * declaradas aquí a mano. Es la misma lista del comentario de cabecera de
 * src/lib/tenant-db.ts, y `checkRlsCoverage` la compara contra la base: una tabla
 * nueva sin política que nadie declaró hace fallar el QA en vez de pasar
 * desapercibida.
 *
 *   - users/sessions/accounts/verifications: better-auth. `getSession()` corre
 *     ANTES de que exista un `app.owner_id` que fijar.
 *   - api_keys: mismo argumento con `Bearer` en vez de cookie. `resolveApiKey()`
 *     es el query que DESCUBRE al tenant (src/lib/api-keys.ts); con RLS encima
 *     devolvería cero filas y nadie podría autenticarse. Se compensa en la
 *     aplicación: todo acceso lleva `user_id` en el `where`.
 *   - memberships/organizations: `resolveMembership()` (src/lib/organizations.ts)
 *     traduce persona -> organización para toda request; su resultado ES el
 *     `app.owner_id`, así que no puede correr detrás de una política. Se compensa
 *     en la aplicación: todo acceso lleva `user_id`/`org_id`/`id` en el `where`.
 *   - invitations: aceptar una invitación es el query que DESCUBRE a qué org entra
 *     una persona que todavía no tiene ninguna (no hay `app.owner_id` que fijar).
 *     Se compensa en la aplicación: todo acceso lleva `org_id` en el `where`, salvo
 *     la lectura por `token_hash`, que ES la credencial (src/lib/invitations.ts).
 *   - rate_limits/platform_flags: son de la plataforma, no de nadie.
 *   - stripe_events: idempotencia del webhook de Stripe; corre sin sesión ni
 *     `app.owner_id` y el id de evento no es de ningún tenant.
 *   - _prisma_migrations: metadata de Prisma.
 */
const NON_TENANT_TABLES = new Set([
  "users",
  "sessions",
  "accounts",
  "verifications",
  "api_keys",
  "organizations",
  "memberships",
  "invitations",
  "rate_limits",
  "platform_flags",
  "stripe_events",
  "_prisma_migrations",
]);

/**
 * Modelo de tenant -> tabla física y columna de dueño. `Record<TenantModel, …>`
 * obliga en compilación a que cada modelo de TENANT_MODEL_FIELD tenga su fila
 * aquí (y a que no sobre ninguna); `checkRlsCoverage` comprueba en runtime que la
 * columna coincide con el campo de TENANT_MODEL_FIELD y que el conjunto de tablas
 * es exactamente el que tiene RLS en la base.
 *
 * Los nombres son constantes de este archivo: es lo único que se interpola en el
 * SQL crudo de abajo (los valores van siempre como parámetro).
 */
const TENANT_TABLES: Record<TenantModel, { table: string; column: string }> = {
  signal: { table: "signals", column: "owner_id" },
  signalCustomField: { table: "signal_custom_fields", column: "owner_id" },
  customFieldDefinition: { table: "custom_field_definitions", column: "owner_id" },
  category: { table: "categories", column: "owner_id" },
  semanticLink: { table: "semantic_links", column: "owner_id" },
  semanticCluster: { table: "semantic_clusters", column: "owner_id" },
  macroCluster: { table: "macro_clusters", column: "owner_id" },
  graphSnapshot: { table: "graph_snapshots", column: "owner_id" },
  graphSnapshotCluster: { table: "graph_snapshot_clusters", column: "owner_id" },
  graphSnapshotMember: { table: "graph_snapshot_members", column: "owner_id" },
  promptSetting: { table: "prompt_settings", column: "owner_id" },
  jobRun: { table: "job_runs", column: "owner_id" },
  userQuota: { table: "user_quotas", column: "owner_id" },
  usageEvent: { table: "usage_events", column: "owner_id" },
  signalFavorite: { table: "signal_favorites", column: "owner_id" },
};

const TENANT_ENTRIES = Object.entries(TENANT_TABLES) as Array<
  [TenantModel, { table: string; column: string }]
>;

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string) {
  console.log(`\n── ${title}`);
}

type CountRow = { count: number };

function firstCount(rows: CountRow[]): number {
  return Number(rows[0]?.count ?? -1);
}

/** `count(*)` de una tabla de tenant con un filtro opcional sobre su columna de dueño. */
async function countOwner(
  tx: TenantTx | typeof prisma,
  spec: { table: string; column: string },
  filter: { op: "=" | "<>"; ownerId: string } | null,
): Promise<number> {
  const where = filter ? ` WHERE "${spec.column}" ${filter.op} $1` : "";
  const sql = `SELECT count(*)::int AS count FROM "${spec.table}"${where}`;
  const rows = filter
    ? await tx.$queryRawUnsafe<CountRow[]>(sql, filter.ownerId)
    : await tx.$queryRawUnsafe<CountRow[]>(sql);
  return firstCount(rows);
}

/** Conteo por tabla de las filas de `ownerId`, visto con el bypass de plataforma. */
async function bankCounts(ownerId: string): Promise<Record<string, number>> {
  return withPlatformBypass(async (tx) => {
    const out: Record<string, number> = {};
    for (const [, spec] of TENANT_ENTRIES) {
      out[spec.table] = await countOwner(tx, spec, { op: "=", ownerId });
    }
    return out;
  });
}

function camelToSnake(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

// ---------------------------------------------------------------------------
// Siembra: una fila (o más) en CADA tabla de tenant
// ---------------------------------------------------------------------------

/**
 * Llena el banco de `orgId` con al menos una fila por tabla de TENANT_MODEL_FIELD.
 * `categories` y `user_quotas` ya las sembró `createOrganization`. Todo dentro de
 * `withOwner(orgId)`: si alguna tabla rechazara su propio dueño (WITH CHECK mal
 * escrito), esto revienta aquí.
 */
async function seedFullBank(orgId: string, label: string, userId: string): Promise<string[]> {
  return withOwner(orgId, async (tx) => {
    const mkItem = (n: number) =>
      tx.signal.create({
        data: {
          ownerId: orgId,
          url: `https://example.test/qa-tenant/${label}/${n}/${randomUUID()}`,
          domain: "example.test",
          source: "single",
          notes: `señal de prueba ${n} de ${label}`,
        },
        select: { id: true },
      });
    const item1 = await mkItem(1);
    const item2 = await mkItem(2);

    await tx.customFieldDefinition.create({ data: { ownerId: orgId, fieldKey: "qa_campo" } });
    await tx.signalCustomField.create({
      data: { ownerId: orgId, signalId: item1.id, fieldKey: "qa_campo", fieldValue: label },
    });
    await tx.semanticLink.create({
      data: { ownerId: orgId, itemAId: item1.id, itemBId: item2.id, score: 0.9 },
    });
    const macro = await tx.macroCluster.create({
      data: { ownerId: orgId, name: `QA macro ${label}`, summary: "qa", horizon: "H2" },
      select: { id: true },
    });
    const cluster = await tx.semanticCluster.create({
      data: {
        ownerId: orgId,
        name: `QA tema ${label}`,
        summary: "qa",
        membersHash: `qa-${label}-${randomUUID()}`,
        size: 2,
        macroClusterId: macro.id,
      },
      select: { id: true },
    });
    const snapshot = await tx.graphSnapshot.create({
      data: { ownerId: orgId, trigger: "qa", nodes: 2, links: 1, clustersAlive: 1, clustersDead: 0, orphans: 0 },
      select: { id: true },
    });
    await tx.graphSnapshotCluster.create({
      data: {
        ownerId: orgId,
        snapshotId: snapshot.id,
        clusterId: cluster.id,
        name: `QA tema ${label}`,
        size: 2,
        status: "alive",
        vitality: 1,
        velocity30d: 0,
      },
    });
    await tx.graphSnapshotMember.create({
      data: { ownerId: orgId, snapshotId: snapshot.id, itemId: item1.id, clusterId: cluster.id, vitality: 1 },
    });
    await tx.promptSetting.create({ data: { ownerId: orgId, key: `qa_${label}`, value: "qa" } });
    await tx.jobRun.create({ data: { ownerId: orgId, job: "fetch", status: "ok" } });
    await tx.usageEvent.create({ data: { ownerId: orgId, kind: "qa", units: 1 } });
    // Favorito de una persona de la org (la admin: el QA borra después a la
    // `member` y comprueba que el banco no cambia).
    await tx.signalFavorite.create({ data: { ownerId: orgId, userId, signalId: item1.id } });

    // Un cron real que corra mientras tanto despacharía jobs a este banco de
    // prueba. Se apaga el pipeline del tenant.
    await tx.userQuota.update({ where: { ownerId: orgId }, data: { pipelineEnabled: false } });

    return [item1.id, item2.id];
  });
}

// ---------------------------------------------------------------------------
// 1. RLS por tabla
// ---------------------------------------------------------------------------

/**
 * Para cada tabla de tenant, desde `withOwner(viewer)`:
 *   - raw: `owner <> viewer` cuenta 0 (no se ve NINGUNA fila ajena, ni de B ni de
 *     los bancos reales que haya en la base);
 *   - raw: `owner = viewer` cuenta ≥ 1 (la prueba tiene dientes: lo propio sí se ve);
 *   - ORM: `count({ where: { <campo>: other } })` cuenta 0;
 *   - raw: `DELETE … WHERE owner = other` afecta 0 filas.
 * Y sin contexto (prisma global, fuera de withOwner): `count(*)` = 0 en todas.
 */
async function checkRlsPerTable(viewer: string, other: string, label: string): Promise<void> {
  const leaks: string[] = [];
  const blind: string[] = [];
  const ormLeaks: string[] = [];
  const crossDeletes: string[] = [];

  await withOwner(viewer, async (tx) => {
    const delegates = tx as unknown as Record<
      string,
      { count: (args: { where: Record<string, string> }) => Promise<number> }
    >;
    for (const [model, spec] of TENANT_ENTRIES) {
      const foreign = await countOwner(tx, spec, { op: "<>", ownerId: viewer });
      if (foreign !== 0) leaks.push(`${spec.table}=${foreign}`);

      const own = await countOwner(tx, spec, { op: "=", ownerId: viewer });
      if (own < 1) blind.push(`${spec.table}=${own}`);

      const field = TENANT_MODEL_FIELD[model];
      const viaOrm = await delegates[model].count({ where: { [field]: other } });
      if (viaOrm !== 0) ormLeaks.push(`${model}=${viaOrm}`);
    }
  });

  // Los DELETE cruzados van en su propia transacción: si alguno afectara filas,
  // se reporta, pero la transacción se revierte lanzando para no destruir el
  // banco del otro tenant (son datos de prueba, pero igual).
  try {
    await withOwner(viewer, async (tx) => {
      for (const [, spec] of TENANT_ENTRIES) {
        const n = await tx.$executeRawUnsafe(
          `DELETE FROM "${spec.table}" WHERE "${spec.column}" = $1`,
          other,
        );
        if (n !== 0) crossDeletes.push(`${spec.table}=${n}`);
      }
      if (crossDeletes.length > 0) throw new Error("rollback: hubo DELETE cruzado");
    });
  } catch (error) {
    if (crossDeletes.length === 0) throw error;
  }

  const n = TENANT_ENTRIES.length;
  check(
    `withOwner(${label}) no ve NINGUNA fila ajena en las ${n} tablas de tenant (raw SQL)`,
    leaks.length === 0,
    leaks.join(", "),
  );
  check(
    `withOwner(${label}) sí ve sus propias filas en las ${n} tablas (la prueba tiene dientes)`,
    blind.length === 0,
    `sin filas propias: ${blind.join(", ")}`,
  );
  check(
    `withOwner(${label}) ORM count({ owner: otro }) = 0 en los ${n} modelos`,
    ormLeaks.length === 0,
    ormLeaks.join(", "),
  );
  check(
    `withOwner(${label}) DELETE de filas del otro tenant afecta 0 filas en las ${n} tablas`,
    crossDeletes.length === 0,
    crossDeletes.join(", "),
  );
}

async function checkNoContext(): Promise<void> {
  const visible: string[] = [];
  for (const [, spec] of TENANT_ENTRIES) {
    const n = await countOwner(prisma, spec, null);
    if (n !== 0) visible.push(`${spec.table}=${n}`);
  }
  check(
    `sin set_config (prisma directo) count(*) = 0 en las ${TENANT_ENTRIES.length} tablas de tenant — RLS activo`,
    visible.length === 0,
    `${visible.join(", ")}; ¿DATABASE_URL apunta a un rol con BYPASSRLS?`,
  );
}

// ---------------------------------------------------------------------------
// 4. Cobertura de RLS y FKs
// ---------------------------------------------------------------------------

/**
 * Compara el estado real de la base contra las listas del código.
 *
 * Se parten las tablas de `public` en dos por su `rowsecurity`: las que NO tienen
 * política tienen que ser exactamente `NON_TENANT_TABLES`, y las que sí,
 * exactamente las de `TENANT_TABLES` (= TENANT_MODEL_FIELD). Cualquier tabla nueva
 * cae en un lado o en el otro, y las dos direcciones fallan si no se declaró.
 */
async function checkRlsCoverage(): Promise<void> {
  const tablas = await prisma.$queryRaw<Array<{ tablename: string; rowsecurity: boolean }>>`
    SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public'
  `;

  const sinRls = tablas.filter((t) => !t.rowsecurity).map((t) => t.tablename).sort();
  const conRls = tablas.filter((t) => t.rowsecurity).map((t) => t.tablename).sort();

  const noDeclaradas = sinRls.filter((t) => !NON_TENANT_TABLES.has(t));
  check(
    "toda tabla sin RLS está declarada como excepción en NON_TENANT_TABLES",
    noDeclaradas.length === 0,
    `sin política y sin declarar: ${noDeclaradas.join(", ")}`,
  );

  const declaradasQueSiTienen = [...NON_TENANT_TABLES].filter((t) => conRls.includes(t));
  check(
    "ninguna excepción declarada tiene política de RLS (la lista no está obsoleta)",
    declaradasQueSiTienen.length === 0,
    `declaradas como excepción pero con política: ${declaradasQueSiTienen.join(", ")}`,
  );

  for (const t of ["api_keys", "organizations", "memberships", "invitations"]) {
    check(
      `${t} existe y está en la excepción documentada (descubre al tenant)`,
      sinRls.includes(t),
      tablas.some((x) => x.tablename === t)
        ? `${t} tiene RLS: la resolución de tenant devolvería cero filas`
        : `la tabla ${t} no existe; ¿falta correr la migración?`,
    );
  }

  // Columna declarada aquí == campo de TENANT_MODEL_FIELD.
  const columnMismatch = TENANT_ENTRIES.filter(
    ([model, spec]) => camelToSnake(TENANT_MODEL_FIELD[model]) !== spec.column,
  ).map(([model, spec]) => `${model}: ${TENANT_MODEL_FIELD[model]} vs ${spec.column}`);
  check(
    "la columna de dueño de cada tabla coincide con TENANT_MODEL_FIELD",
    columnMismatch.length === 0,
    columnMismatch.join(", "),
  );

  const esperadas = TENANT_ENTRIES.map(([, s]) => s.table).sort();
  const faltanRls = esperadas.filter((t) => !conRls.includes(t));
  const sobranRls = conRls.filter((t) => !esperadas.includes(t));
  check(
    "las tablas con RLS son EXACTAMENTE las de TENANT_MODEL_FIELD",
    faltanRls.length === 0 && sobranRls.length === 0,
    `de tenant sin RLS: [${faltanRls.join(", ")}]; con RLS sin estar en TENANT_MODEL_FIELD: [${sobranRls.join(", ")}]`,
  );

  // Cada tabla de tenant tiene una política que compara SU columna de dueño
  // contra app.owner_id, en USING y en WITH CHECK.
  const policies = await prisma.$queryRaw<
    Array<{ tablename: string; qual: string | null; with_check: string | null }>
  >`SELECT tablename, qual, with_check FROM pg_policies WHERE schemaname = 'public'`;
  const badPolicy: string[] = [];
  for (const [, spec] of TENANT_ENTRIES) {
    const mine = policies.filter((p) => p.tablename === spec.table);
    const ok = mine.some(
      (p) =>
        (p.qual ?? "").includes(spec.column) &&
        (p.qual ?? "").includes("app.owner_id") &&
        (p.with_check ?? "").includes(spec.column) &&
        (p.with_check ?? "").includes("app.owner_id"),
    );
    if (!ok) badPolicy.push(spec.table);
  }
  check(
    "cada tabla de tenant tiene política USING + WITH CHECK sobre su columna de dueño y app.owner_id",
    badPolicy.length === 0,
    `sin política correcta: ${badPolicy.join(", ")}`,
  );

  // FKs de dueño: todas a organizations(id) ON DELETE CASCADE; ninguna a users.
  const fks = await prisma.$queryRaw<
    Array<{ tbl: string; col: string; ref: string; deltype: string }>
  >`
    SELECT cl.relname AS tbl, a.attname AS col, rc.relname AS ref, c.confdeltype::text AS deltype
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    JOIN pg_class rc ON rc.oid = c.confrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND n.nspname = 'public'
  `;
  const noOrgFk: string[] = [];
  const stillUsers: string[] = [];
  for (const [, spec] of TENANT_ENTRIES) {
    const onOwner = fks.filter((f) => f.tbl === spec.table && f.col === spec.column);
    if (!onOwner.some((f) => f.ref === "organizations" && f.deltype === "c")) {
      noOrgFk.push(spec.table);
    }
    if (onOwner.some((f) => f.ref === "users")) stillUsers.push(spec.table);
  }
  check(
    "cada columna de dueño tiene FK a organizations(id) ON DELETE CASCADE",
    noOrgFk.length === 0,
    `sin esa FK: ${noOrgFk.join(", ")}`,
  );
  check(
    "ninguna columna de dueño sigue con FK a users(id)",
    stillUsers.length === 0,
    `todavía apuntan a users: ${stillUsers.join(", ")}`,
  );
}

// ---------------------------------------------------------------------------
// 5. Integridad de la migración
// ---------------------------------------------------------------------------

/**
 * Sobre TODA la base (no solo los fixtures), con el bypass de plataforma:
 *   - huérfanos: filas de tenant cuyo dueño no existe en `organizations` = 0;
 *     membresías cuya org o persona no existe = 0.
 *   - toda persona preexistente con datos tiene su org unipersonal: la migración
 *     dejó el banco de cada usuario con owner_id = su users.id, así que todo
 *     owner_id que TAMBIÉN es un users.id tiene que tener org con ese id y la
 *     membresía (user_id = id, org_id = id, role = 'org_admin'). Las orgs creadas
 *     después llevan un uuid propio y no entran en este conjunto.
 */
async function checkMigrationIntegrity(): Promise<void> {
  const orphans = await withPlatformBypass(async (tx) => {
    const out: string[] = [];
    for (const [, spec] of TENANT_ENTRIES) {
      const rows = await tx.$queryRawUnsafe<CountRow[]>(
        `SELECT count(*)::int AS count FROM "${spec.table}" t
         WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."${spec.column}")`,
      );
      const n = firstCount(rows);
      if (n !== 0) out.push(`${spec.table}=${n}`);
    }
    return out;
  });
  check(
    "cero huérfanos: todo owner_id de toda tabla de tenant existe en organizations",
    orphans.length === 0,
    orphans.join(", "),
  );

  const orphanMemberships = await prisma.$queryRaw<CountRow[]>`
    SELECT count(*)::int AS count FROM memberships m
    WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = m.org_id)
       OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = m.user_id)
  `;
  check(
    "cero membresías huérfanas (org o persona inexistente)",
    firstCount(orphanMemberships) === 0,
    `hay ${firstCount(orphanMemberships)}`,
  );

  const union = TENANT_ENTRIES.map(
    ([, spec]) => `SELECT DISTINCT "${spec.column}" AS id FROM "${spec.table}"`,
  ).join("\n      UNION\n      ");
  const sinOrgPropia = await withPlatformBypass((tx) =>
    tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT d.id FROM (
        ${union}
      ) d
      JOIN users u ON u.id = d.id
      WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = d.id)
         OR NOT EXISTS (
           SELECT 1 FROM memberships m
           WHERE m.user_id = d.id AND m.org_id = d.id AND m.role = 'org_admin'
         )
      LIMIT 20`,
    ),
  );
  check(
    "toda persona preexistente con datos tiene su org unipersonal (id = su id) con membresía org_admin",
    sinOrgPropia.length === 0,
    `sin org propia u org_admin: ${sinOrgPropia.map((r) => r.id).join(", ")}`,
  );
}

// ---------------------------------------------------------------------------
// 7. Endurecimiento: FKs compuestas, bypass por rol, señales PDF
// ---------------------------------------------------------------------------

const PLATFORM_ROLE = "t4f_platform";

/** `true` si el error es una violación de FK (Prisma P2003 o el 23503 de Postgres). */
function isFkViolation(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: unknown } | null;
  const text = `${String(e?.code ?? "")} ${String(e?.message ?? "")} ${JSON.stringify(e?.meta ?? "")}`;
  return /P2003|23503|foreign key/i.test(text);
}

/** Corre `fn` esperando que Postgres la rechace por FK. Devuelve el detalle si no. */
async function expectFkViolation(fn: () => Promise<unknown>): Promise<{ ok: boolean; detail: string }> {
  try {
    await fn();
    return { ok: false, detail: "se aceptó: la referencia cruzada entró" };
  } catch (error) {
    return isFkViolation(error)
      ? { ok: true, detail: "" }
      : { ok: false, detail: `falló, pero no por FK: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 7a. Desde withOwner(A), referencias a filas de B. RLS no las frena (el WITH
 * CHECK mira el owner_id de la fila NUEVA, que es A, y las FKs se validan sin
 * RLS): lo único que las frena es la FK compuesta. Que las mismas inserciones con
 * ids propios funcionen ya lo prueba `seedFullBank`.
 */
async function checkCompositeFks(A: string, B: string, itemsA: string[], itemsB: string[]): Promise<void> {
  const bRefs = await withPlatformBypass(async (tx) => ({
    cluster: await tx.semanticCluster.findFirst({ where: { ownerId: B }, select: { id: true } }),
    macro: await tx.macroCluster.findFirst({ where: { ownerId: B }, select: { id: true } }),
    snapshot: await tx.graphSnapshot.findFirst({ where: { ownerId: B }, select: { id: true } }),
  }));
  const aCluster = await withOwner(A, (tx) => tx.semanticCluster.findFirst({ select: { id: true } }));
  if (!bRefs.cluster || !bRefs.macro || !bRefs.snapshot || !aCluster) {
    check("7a: fixtures de B (tema, macro-tema, snapshot) y tema de A existen", false, JSON.stringify(bRefs));
    return;
  }

  const link = await expectFkViolation(() =>
    withOwner(A, (tx) =>
      tx.semanticLink.create({ data: { ownerId: A, itemAId: itemsA[0], itemBId: itemsB[0], score: 0.5 } }),
    ),
  );
  check("withOwner(A) no puede crear un semantic_link hacia una señal de B (FK compuesta)", link.ok, link.detail);

  const field = await expectFkViolation(() =>
    withOwner(A, (tx) =>
      tx.signalCustomField.create({
        data: { ownerId: A, signalId: itemsB[0], fieldKey: "qa_intruso", fieldValue: "x" },
      }),
    ),
  );
  check("withOwner(A) no puede colgar un custom field de una señal de B (FK compuesta)", field.ok, field.detail);

  const clusterRef = await expectFkViolation(() =>
    withOwner(A, (tx) =>
      tx.$executeRaw`UPDATE signals SET cluster_id = ${bRefs.cluster!.id} WHERE id = ${itemsA[0]} AND owner_id = ${A}`,
    ),
  );
  check("withOwner(A) no puede poner una señal suya en un tema de B (signals.cluster_id)", clusterRef.ok, clusterRef.detail);

  const macroRef = await expectFkViolation(() =>
    withOwner(A, (tx) =>
      tx.semanticCluster.updateMany({ where: { id: aCluster.id }, data: { macroClusterId: bRefs.macro!.id } }),
    ),
  );
  check("withOwner(A) no puede colgar un tema suyo de un macro-tema de B", macroRef.ok, macroRef.detail);

  const memberRef = await expectFkViolation(() =>
    withOwner(A, (tx) =>
      tx.graphSnapshotMember.create({
        data: { ownerId: A, snapshotId: bRefs.snapshot!.id, itemId: itemsA[1], vitality: 1 },
      }),
    ),
  );
  check("withOwner(A) no puede meter un snapshot member en un snapshot de B", memberRef.ok, memberRef.detail);

  // Catálogo: las 9 FKs compuestas, con su acción; ninguna de las viejas de una columna.
  const expected: Array<{ name: string; cols: string; ref: string; del: string; setcols: string | null }> = [
    { name: "signals_owner_id_cluster_id_fkey", cols: "owner_id,cluster_id", ref: "semantic_clusters", del: "n", setcols: "cluster_id" },
    { name: "semantic_links_owner_id_item_a_id_fkey", cols: "owner_id,item_a_id", ref: "signals", del: "c", setcols: null },
    { name: "semantic_links_owner_id_item_b_id_fkey", cols: "owner_id,item_b_id", ref: "signals", del: "c", setcols: null },
    { name: "semantic_clusters_owner_id_macro_cluster_id_fkey", cols: "owner_id,macro_cluster_id", ref: "macro_clusters", del: "n", setcols: "macro_cluster_id" },
    { name: "graph_snapshot_clusters_owner_id_snapshot_id_fkey", cols: "owner_id,snapshot_id", ref: "graph_snapshots", del: "c", setcols: null },
    { name: "graph_snapshot_clusters_owner_id_cluster_id_fkey", cols: "owner_id,cluster_id", ref: "semantic_clusters", del: "c", setcols: null },
    { name: "graph_snapshot_members_owner_id_snapshot_id_fkey", cols: "owner_id,snapshot_id", ref: "graph_snapshots", del: "c", setcols: null },
    { name: "signal_custom_fields_owner_id_signal_id_fkey", cols: "owner_id,signal_id", ref: "signals", del: "c", setcols: null },
    { name: "signal_favorites_owner_id_signal_id_fkey", cols: "owner_id,signal_id", ref: "signals", del: "c", setcols: null },
  ];
  const fks = await prisma.$queryRaw<
    Array<{ name: string; tbl: string; cols: string; ref: string; del: string; setcols: string | null }>
  >`
    SELECT c.conname::text AS name,
           c.conrelid::regclass::text AS tbl,
           (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS cols,
           c.confrelid::regclass::text AS ref,
           c.confdeltype::text AS del,
           (SELECT string_agg(a.attname::text, ',')
              FROM pg_attribute a
             WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.confdelsetcols)) AS setcols
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
  `;
  const wrong: string[] = [];
  for (const e of expected) {
    const got = fks.find((f) => f.name === e.name);
    if (!got) {
      wrong.push(`${e.name}: no existe`);
    } else if (
      got.cols !== e.cols ||
      got.ref !== e.ref ||
      got.del !== e.del ||
      (got.setcols ?? null) !== e.setcols
    ) {
      wrong.push(`${e.name}: ${JSON.stringify(got)}`);
    }
  }
  check(
    "las 9 FKs internas del banco son compuestas por dueño, con su ON DELETE (SET NULL solo de la columna hija)",
    wrong.length === 0,
    wrong.join("; "),
  );

  // FKs viejas de una sola columna (pre-hardening) y cualquier constraint que
  // conserve el prefijo de antes del RENAME (liked_items_* / liked_item_custom_fields_*).
  const legacy = [
    "signals_cluster_id_fkey",
    "semantic_links_item_a_id_fkey",
    "semantic_links_item_b_id_fkey",
    "semantic_clusters_macro_cluster_id_fkey",
    "graph_snapshot_clusters_snapshot_id_fkey",
    "graph_snapshot_clusters_cluster_id_fkey",
    "graph_snapshot_members_snapshot_id_fkey",
    "signal_custom_fields_signal_id_fkey",
  ]
    .filter((n) => fks.some((f) => f.name === n))
    .concat(fks.filter((f) => f.name.startsWith("liked_item")).map((f) => f.name));
  check("no queda ninguna FK interna vieja de una sola columna ni con prefijo liked_item", legacy.length === 0, legacy.join(", "));

  // Ninguna FK entre dos tablas de tenant puede ser de una sola columna: si
  // alguien agrega una nueva sin el owner_id, esto lo detecta.
  const tenantTables = new Set(TENANT_ENTRIES.map(([, spec]) => spec.table));
  const badSingle = fks
    .filter((f) => tenantTables.has(f.tbl) && tenantTables.has(f.ref) && !f.cols.split(",").includes("owner_id"))
    .map((f) => f.name);
  check(
    "toda FK entre tablas de tenant incluye owner_id (no hay referencias que puedan cruzar de banco)",
    badSingle.length === 0,
    badSingle.join(", "),
  );
}

/**
 * 7b. El GUC viejo ya no abre nada, y t4f_app no tiene a qué rol escalar.
 */
async function checkBypassClosed(A: string, B: string): Promise<void> {
  // Sin app.owner_id: el GUC solo no debe ver NADA.
  const blind = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const out: string[] = [];
    for (const [, spec] of TENANT_ENTRIES) {
      const n = await countOwner(tx, spec, null);
      if (n !== 0) out.push(`${spec.table}=${n}`);
    }
    return out;
  });
  check(
    `t4f_app + set_config('app.bypass_rls','on',true) sin app.owner_id ve 0 filas en las ${TENANT_ENTRIES.length} tablas`,
    blind.length === 0,
    blind.join(", "),
  );

  // Con app.owner_id = A + el GUC: solo lo de A, nada de B ni de nadie más.
  const leaks = await withOwner(A, async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const out: string[] = [];
    for (const [, spec] of TENANT_ENTRIES) {
      const n = await countOwner(tx, spec, { op: "<>", ownerId: A });
      if (n !== 0) out.push(`${spec.table}=${n}`);
    }
    const viaOrm = await tx.signal.count({ where: { ownerId: B } });
    if (viaOrm !== 0) out.push(`orm signals(B)=${viaOrm}`);
    return out;
  });
  check(
    `withOwner(A) + set_config('app.bypass_rls','on',true) no ve filas ajenas en las ${TENANT_ENTRIES.length} tablas`,
    leaks.length === 0,
    leaks.join(", "),
  );

  // t4f_app no puede convertirse en t4f_platform desde SQL: ni con SET ROLE ni con
  // set_config('role', …), que sí se puede llamar dentro de un SELECT.
  for (const [label, run] of [
    ["SET LOCAL ROLE t4f_platform", (tx: TenantTx) => tx.$executeRawUnsafe(`SET LOCAL ROLE ${PLATFORM_ROLE}`)],
    ["set_config('role','t4f_platform',true)", (tx: TenantTx) => tx.$queryRaw`SELECT set_config('role', ${PLATFORM_ROLE}, true)`],
  ] as const) {
    let escalated: string | null = null;
    try {
      escalated = await prisma.$transaction(async (tx) => {
        await run(tx);
        const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT current_user::text AS role`;
        return rows[0]?.role ?? "?";
      });
    } catch {
      escalated = null;
    }
    check(`t4f_app no puede hacer ${label}`, escalated === null, `quedó como ${escalated}`);
  }

  const [who] = await prisma.$queryRaw<Array<{ role: string; member: boolean }>>`
    SELECT current_user::text AS role, pg_has_role(current_user, ${PLATFORM_ROLE}, 'MEMBER') AS member
  `;
  check(
    "el rol del runtime (DATABASE_URL) no es t4f_platform ni miembro de él",
    who?.role !== PLATFORM_ROLE && who?.member === false,
    JSON.stringify(who),
  );

  const policies = await prisma.$queryRaw<
    Array<{ tablename: string; policyname: string; roles: string; qual: string | null; with_check: string | null }>
  >`SELECT tablename, policyname, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public'`;
  const stillGuc = policies
    .filter((p) => `${p.qual ?? ""} ${p.with_check ?? ""}`.includes("bypass_rls"))
    .map((p) => `${p.tablename}.${p.policyname}`);
  check("ninguna política acepta app.bypass_rls", stillGuc.length === 0, stillGuc.join(", "));

  const noPlatform = TENANT_ENTRIES.filter(
    ([, spec]) =>
      !policies.some(
        (p) => p.tablename === spec.table && p.policyname === "platform_bypass" && p.roles === `{${PLATFORM_ROLE}}`,
      ),
  ).map(([, spec]) => spec.table);
  check(
    "cada tabla de tenant tiene `platform_bypass` limitada al rol t4f_platform",
    noPlatform.length === 0,
    `sin ella: ${noPlatform.join(", ")}`,
  );
}

/** 7c. withPlatformBypass sigue viendo todo, y lo hace como t4f_platform. */
async function checkPlatformSeesAll(A: string, B: string): Promise<void> {
  const res = await withPlatformBypass(async (tx) => {
    const [who] = await tx.$queryRaw<Array<{ role: string }>>`SELECT current_user::text AS role`;
    const missing: string[] = [];
    for (const [, spec] of TENANT_ENTRIES) {
      const rows = await tx.$queryRawUnsafe<CountRow[]>(
        `SELECT count(DISTINCT "${spec.column}")::int AS count FROM "${spec.table}" WHERE "${spec.column}" IN ($1, $2)`,
        A,
        B,
      );
      if (firstCount(rows) !== 2) missing.push(`${spec.table}=${firstCount(rows)}`);
    }
    return { role: who?.role, missing };
  });
  check(`withPlatformBypass corre como ${PLATFORM_ROLE}`, res.role === PLATFORM_ROLE, `corre como ${res.role}`);
  check(
    `withPlatformBypass ve los bancos de A y de B en las ${TENANT_ENTRIES.length} tablas`,
    res.missing.length === 0,
    res.missing.join(", "),
  );
}

/**
 * 7d. Decisión de producto: ninguna señal cuyo enlace sea un PDF (en toda la base).
 * Mismo criterio que la migración. Los patrones van como PARÁMETRO: dentro de un
 * template literal `\.` se cocina a `.` y el regex cambiaría de significado.
 */
const PDF_URL_PATTERNS = [String.raw`\.pdf($|[?#])`, String.raw`[?&]format=pdf`];

async function checkNoPdfSignals(): Promise<void> {
  const [ext, fmt] = PDF_URL_PATTERNS;
  const rows = await withPlatformBypass((tx) =>
    tx.$queryRaw<CountRow[]>`
      SELECT count(*)::int AS count FROM signals
      WHERE url ~* ${ext}
         OR url ~* ${fmt}
    `,
  );
  check("cero señales con enlace PDF en toda la base", firstCount(rows) === 0, `hay ${firstCount(rows)}`);
}

// ---------------------------------------------------------------------------
// 8. Fase 3: X fuera, liked_items -> signals
// ---------------------------------------------------------------------------

/** Tablas que la migración `_signals` borró o renombró: no pueden seguir existiendo. */
const GONE_TABLES = ["x_auth_tokens", "ingestion_cursor", "liked_items", "liked_item_custom_fields"];

/** `true` si el error es una violación de unique (Prisma P2002 o el 23505 de Postgres). */
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: unknown } | null;
  const text = `${String(e?.code ?? "")} ${String(e?.message ?? "")} ${JSON.stringify(e?.meta ?? "")}`;
  return /P2002|23505|unique/i.test(text);
}

/** 8a. Lo que la migración borró ya no existe, ni con otro nombre. */
async function checkLegacyGone(): Promise<void> {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `;
  const still = GONE_TABLES.filter((t) => tables.some((x) => x.tablename === t));
  check(
    "no existen x_auth_tokens, ingestion_cursor, liked_items ni liked_item_custom_fields",
    still.length === 0,
    `siguen: ${still.join(", ")}`,
  );

  // Patrones como PARÁMETRO: dentro del template literal `\_` se cocinaría a `_`,
  // que en LIKE es un comodín.
  const legacyPrefix = String.raw`liked\_item%`;
  const oldNames = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT relname::text AS name FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relname LIKE ${legacyPrefix}
    UNION ALL
    SELECT conname::text FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND conname LIKE ${legacyPrefix}
  `;
  check(
    "ningún índice ni constraint conserva el prefijo liked_item (los nombres son los de Prisma)",
    oldNames.length === 0,
    oldNames.map((r) => r.name).join(", "),
  );

  const xPrefix = String.raw`x\_%`;
  const xCols = await prisma.$queryRaw<Array<{ column_name: string }>>`
    SELECT column_name::text AS column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_quotas' AND column_name LIKE ${xPrefix}
  `;
  check(
    "user_quotas no tiene columnas de cuota de X",
    xCols.length === 0,
    xCols.map((c) => c.column_name).join(", "),
  );

  const flag = await prisma.platformFlag.count({ where: { key: "x_credits_depleted" } });
  check("platform_flags no tiene el flag x_credits_depleted", flag === 0, `hay ${flag}`);
}

/** 8b. RLS ENABLE + FORCE y las dos políticas en las tablas renombradas. */
async function checkRenamedTablesRls(): Promise<void> {
  const rows = await prisma.$queryRaw<
    Array<{ relname: string; rls: boolean; forced: boolean }>
  >`
    SELECT relname::text AS relname, relrowsecurity AS rls, relforcerowsecurity AS forced
    FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relname IN ('signals', 'signal_custom_fields')
  `;
  const policies = await prisma.$queryRaw<
    Array<{ tablename: string; policyname: string; roles: string; qual: string | null }>
  >`
    SELECT tablename, policyname, roles::text AS roles, qual FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('signals', 'signal_custom_fields')
  `;
  for (const t of ["signals", "signal_custom_fields"]) {
    const row = rows.find((r) => r.relname === t);
    check(`${t} existe con ROW LEVEL SECURITY ENABLE + FORCE`, !!row?.rls && !!row?.forced, JSON.stringify(row ?? null));
    const mine = policies.filter((p) => p.tablename === t);
    check(
      `${t} tiene tenant_isolation (owner_id vs app.owner_id) y platform_bypass TO ${PLATFORM_ROLE}`,
      mine.some(
        (p) =>
          p.policyname === "tenant_isolation" &&
          (p.qual ?? "").includes("owner_id") &&
          (p.qual ?? "").includes("app.owner_id"),
      ) && mine.some((p) => p.policyname === "platform_bypass" && p.roles === `{${PLATFORM_ROLE}}`),
      JSON.stringify(mine.map((p) => `${p.policyname}:${p.roles}`)),
    );
  }
}

/**
 * 8c. La identidad de la señal es (owner_id, url). La misma URL dos veces en una
 * organización choca por unique; en otra organización entra (el unique es por
 * banco, no global: uno global filtraría existencia entre tenants).
 */
async function checkUrlIdentity(A: string, B: string): Promise<void> {
  const idx = await prisma.$queryRaw<Array<{ indexdef: string }>>`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'signals' AND indexname = 'signals_owner_id_url_key'
  `;
  const def = idx[0]?.indexdef ?? "";
  check(
    "existe el UNIQUE signals_owner_id_url_key sobre (owner_id, url)",
    /UNIQUE/i.test(def) && /\(owner_id, url\)/.test(def),
    def || "no existe",
  );

  const url = `https://example.test/qa-tenant/misma-url/${randomUUID()}`;
  const mk = (owner: string) =>
    withOwner(owner, (tx) =>
      tx.signal.create({
        data: { ownerId: owner, url, domain: "example.test", source: "single" },
        select: { id: true },
      }),
    );

  await mk(A);
  let dupError: unknown = null;
  try {
    await mk(A);
  } catch (error) {
    dupError = error;
  }
  check(
    "la misma URL dos veces en la misma org falla por unique (owner_id, url)",
    dupError !== null && isUniqueViolation(dupError),
    dupError ? String((dupError as Error).message ?? dupError) : "se aceptó el duplicado",
  );

  let otherOrgError: unknown = null;
  try {
    await mk(B);
  } catch (error) {
    otherOrgError = error;
  }
  check(
    "la misma URL en OTRA org entra sin problema (el unique es por banco)",
    otherOrgError === null,
    String(otherOrgError),
  );

  // Se borran para que los conteos por banco de las secciones siguientes no cambien.
  await withOwner(A, (tx) => tx.signal.deleteMany({ where: { url } }));
  await withOwner(B, (tx) => tx.signal.deleteMany({ where: { url } }));
}

/** 8d. added_by_user_id -> users(id) ON DELETE SET NULL (atribución, no propiedad). */
async function checkAddedByFk(): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ ref: string; del: string; cols: string }>>`
    SELECT c.confrelid::regclass::text AS ref,
           c.confdeltype::text AS del,
           (SELECT string_agg(a.attname::text, ',')
              FROM pg_attribute a
             WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) AS cols
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.conname = 'signals_added_by_user_id_fkey'
      AND c.conrelid = 'public.signals'::regclass
  `;
  const fk = rows[0];
  check(
    "signals_added_by_user_id_fkey -> users(id) ON DELETE SET NULL",
    fk?.ref === "users" && fk?.del === "n" && fk?.cols === "added_by_user_id",
    JSON.stringify(fk ?? null),
  );
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const fx = new QaFixtures("tenant");

  try {
    // ── Fixtures ───────────────────────────────────────────────────────────
    const orgA = await fx.createOrg("a");
    const orgB = await fx.createOrg("b");
    const A = orgA.orgId;
    const B = orgB.orgId;

    const memberA = await fx.createUser("a-member");
    await fx.addMember(A, memberA, "member");

    const itemsA = await seedFullBank(A, "a", orgA.adminUserId);
    const itemsB = await seedFullBank(B, "b", orgB.adminUserId);
    check(
      `cada tenant pudo llenar sus ${TENANT_ENTRIES.length} tablas dentro de withOwner`,
      itemsA.length === 2 && itemsB.length === 2,
    );

    // ── 0. createOrganization deja el banco listo ──────────────────────────
    section("createOrganization");
    check("el id de una org nueva no es el de su admin (el ownerId NO es un userId)", A !== orgA.adminUserId);
    const catsA = await withOwner(A, (tx) => tx.category.count());
    const catsB = await withOwner(B, (tx) => tx.category.count());
    check(
      "createOrganization sembró el catálogo de A",
      catsA === CATEGORIES.length,
      `A tiene ${catsA}, plantilla ${CATEGORIES.length}`,
    );
    check(
      "B ve solo su propio catálogo, no el de A",
      catsB === CATEGORIES.length,
      `B ve ${catsB}`,
    );
    const quotaA = await withOwner(A, (tx) => tx.userQuota.findUnique({ where: { ownerId: A } }));
    check("createOrganization sembró la cuota de la org", quotaA?.ownerId === A);

    // ── 1. RLS en TODAS las tablas de tenant ───────────────────────────────
    section("RLS por tabla");
    await checkRlsPerTable(A, B, "A");
    await checkRlsPerTable(B, A, "B");
    await checkNoContext();

    // ── 2. signals: las pruebas clásicas ───────────────────────────────────
    section("signals: lectura y escritura cruzada");
    const seenByA = await withOwner(A, (tx) => tx.signal.findMany({ select: { id: true } }));
    check(
      "withOwner(A).findMany devuelve exactamente las señales de A",
      seenByA.length === itemsA.length && seenByA.every((r) => itemsA.includes(r.id)),
      `devolvió ${seenByA.length}`,
    );

    const crossRead = await withOwner(A, (tx) =>
      tx.signal.findFirst({ where: { id: itemsB[0] }, select: { id: true } }),
    );
    check("withOwner(A) no puede leer la señal de B ni pidiéndola por id", crossRead === null);

    const crossReadTenantClient = await tenantClient(A).signal.findUnique({
      where: { id: itemsB[0] },
      select: { id: true },
    });
    check(
      "tenantClient(A).findUnique por id de B devuelve null (barrera de aplicación)",
      crossReadTenantClient === null,
    );

    const crossUpdate = await withOwner(A, (tx) =>
      tx.signal.updateMany({ where: { id: itemsB[0] }, data: { tldr: "intruso" } }),
    );
    check("withOwner(A) update de la señal de B afecta 0 filas", crossUpdate.count === 0, `afectó ${crossUpdate.count}`);

    let insertRejected = false;
    try {
      await withOwner(A, (tx) =>
        tx.signal.create({
          data: {
            ownerId: B,
            url: `https://example.test/qa-tenant/intruso/${randomUUID()}`,
            domain: "example.test",
            source: "single",
            notes: "señal plantada",
          },
        }),
      );
    } catch {
      insertRejected = true;
    }
    check("withOwner(A) no puede insertar una señal con owner_id de B (WITH CHECK)", insertRejected);

    let usageRejected = false;
    try {
      await withOwner(A, (tx) => tx.usageEvent.create({ data: { ownerId: B, kind: "qa-intruso", units: 1 } }));
    } catch {
      usageRejected = true;
    }
    check("withOwner(A) no puede cargarle un usage_event a B (WITH CHECK, ahora por owner_id)", usageRejected);

    const total = await withPlatformBypass((tx) =>
      tx.signal.count({ where: { ownerId: { in: [A, B] } } }),
    );
    check(
      "withPlatformBypass ve las señales de ambos tenants",
      total === itemsA.length + itemsB.length,
      `contó ${total}`,
    );

    // ── 7. Endurecimiento (isolation_hardening) ────────────────────────────
    section("FKs compuestas por dueño");
    await checkCompositeFks(A, B, itemsA, itemsB);
    section("Bypass de plataforma: rol, no GUC");
    await checkBypassClosed(A, B);
    await checkPlatformSeesAll(A, B);
    section("Señales con PDF");
    await checkNoPdfSignals();

    // ── 8. Fase 3 (migración _signals) ─────────────────────────────────────
    section("Fase 3: X fuera, liked_items -> signals");
    await checkLegacyGone();
    await checkRenamedTablesRls();
    await checkUrlIdentity(A, B);
    await checkAddedByFk();

    // ── 3. Membresía: persona -> organización ──────────────────────────────
    section("Membresía");
    const resAdminA = await resolveMembership(orgA.adminUserId);
    const resMemberA = await resolveMembership(memberA);
    check(
      "la admin de A resuelve { one, orgId: A, org_admin }",
      resAdminA.kind === "one" && resAdminA.orgId === A && resAdminA.orgRole === "org_admin",
      JSON.stringify(resAdminA),
    );
    check(
      "la segunda persona de A resuelve { one, orgId: A, member }",
      resMemberA.kind === "one" && resMemberA.orgId === A && resMemberA.orgRole === "member",
      JSON.stringify(resMemberA),
    );

    if (resAdminA.kind === "one" && resMemberA.kind === "one") {
      const bankAdmin = await withOwner(resAdminA.orgId, (tx) =>
        tx.signal.findMany({ select: { id: true }, orderBy: { id: "asc" } }),
      );
      const bankMember = await withOwner(resMemberA.orgId, (tx) =>
        tx.signal.findMany({ select: { id: true }, orderBy: { id: "asc" } }),
      );
      check(
        "las dos personas de A ven el MISMO banco (mismas señales)",
        JSON.stringify(bankAdmin) === JSON.stringify(bankMember) && bankAdmin.length === itemsA.length,
        `admin ve ${bankAdmin.length}, miembro ve ${bankMember.length}`,
      );
    }

    const resAdminB = await resolveMembership(orgB.adminUserId);
    check(
      "la admin de B resuelve B, no A",
      resAdminB.kind === "one" && resAdminB.orgId === B,
      JSON.stringify(resAdminB),
    );

    const loner = await fx.createUser("sin-org");
    const resLoner = await resolveMembership(loner);
    check("persona sin organización -> resolveMembership = none", resLoner.kind === "none", JSON.stringify(resLoner));
    check("resolveMembership('') = none (nunca resuelve sin persona)", (await resolveMembership("")).kind === "none");

    const twoOrgs = await fx.createUser("dos-orgs");
    await fx.addMember(A, twoOrgs, "member");
    await fx.addMember(B, twoOrgs, "member");
    const resTwo = await resolveMembership(twoOrgs);
    check(
      "persona con 2 membresías -> resolveMembership = many con las dos orgs",
      resTwo.kind === "many" && resTwo.orgIds.length === 2 && resTwo.orgIds.includes(A) && resTwo.orgIds.includes(B),
      JSON.stringify(resTwo),
    );
    check(
      "en el caso many NO se elige ninguna org (no hay orgId en el resultado)",
      !("orgId" in resTwo),
      JSON.stringify(resTwo),
    );

    let alreadyErr: unknown = null;
    const dupName = `QA tenant duplicada ${randomUUID()}`;
    try {
      await createOrganization({ name: dupName, adminUserId: orgA.adminUserId });
    } catch (error) {
      alreadyErr = error;
    }
    check(
      "createOrganization rechaza a una persona que ya tiene org (AlreadyInOrganizationError)",
      alreadyErr instanceof AlreadyInOrganizationError,
      String(alreadyErr),
    );
    const dupCreated = await prisma.organization.count({ where: { name: dupName } });
    check("…y no dejó una org a medias (la transacción se revirtió)", dupCreated === 0, `quedaron ${dupCreated}`);

    let unknownErr: unknown = null;
    try {
      await createOrganization({ name: "QA tenant fantasma", adminUserId: randomUUID() });
    } catch (error) {
      unknownErr = error;
    }
    check(
      "createOrganization rechaza a una persona inexistente (UnknownUserError)",
      unknownErr instanceof UnknownUserError,
      String(unknownErr),
    );

    const ghostOrg = randomUUID();
    let seedFailed = false;
    try {
      await seedTenant(ghostOrg);
    } catch {
      seedFailed = true;
    }
    check("seedTenant de una org inexistente falla (FK a organizations)", seedFailed);
    const ghostRows = await bankCounts(ghostOrg);
    check(
      "…y no dejó filas sueltas de esa org",
      Object.values(ghostRows).every((n) => n === 0),
      JSON.stringify(ghostRows),
    );

    // ── 6. Cascade ──────────────────────────────────────────────────────────
    section("Cascade");
    const orgX = await fx.createOrg("x");
    await seedFullBank(orgX.orgId, "x", orgX.adminUserId);
    const xBefore = await bankCounts(orgX.orgId);
    const aBefore = await bankCounts(A);
    check(
      `el banco de X tiene filas en las ${TENANT_ENTRIES.length} tablas antes de borrarla`,
      Object.values(xBefore).every((n) => n >= 1),
      JSON.stringify(xBefore),
    );

    await withPlatformBypass((tx) => tx.organization.delete({ where: { id: orgX.orgId } }));

    const xAfter = await bankCounts(orgX.orgId);
    const aAfter = await bankCounts(A);
    check(
      `borrar la org X se lleva su banco entero (0 filas en las ${TENANT_ENTRIES.length} tablas)`,
      Object.values(xAfter).every((n) => n === 0),
      JSON.stringify(xAfter),
    );
    check(
      "borrar la org X no toca el banco de A",
      JSON.stringify(aAfter) === JSON.stringify(aBefore),
      `antes ${JSON.stringify(aBefore)}, después ${JSON.stringify(aAfter)}`,
    );
    const xMemberships = await prisma.membership.count({ where: { orgId: orgX.orgId } });
    check("borrar la org X borra sus membresías", xMemberships === 0, `quedaron ${xMemberships}`);
    const xAdminStill = await prisma.user.count({ where: { id: orgX.adminUserId } });
    check("borrar la org X NO borra a su persona admin", xAdminStill === 1);
    check(
      "la ex-admin de X queda sin organización (none)",
      (await resolveMembership(orgX.adminUserId)).kind === "none",
    );

    // Al revés: borrar una persona no borra ningún banco.
    await withPlatformBypass((tx) => tx.user.delete({ where: { id: memberA } }));
    const aAfterPerson = await bankCounts(A);
    check(
      "borrar a una persona miembro no toca el banco de su org",
      JSON.stringify(aAfterPerson) === JSON.stringify(aBefore),
      `antes ${JSON.stringify(aBefore)}, después ${JSON.stringify(aAfterPerson)}`,
    );
    const resAdminAfter = await resolveMembership(orgA.adminUserId);
    check(
      "la admin de A sigue resolviendo A tras borrar al miembro",
      resAdminAfter.kind === "one" && resAdminAfter.orgId === A,
      JSON.stringify(resAdminAfter),
    );

    // ── 4. Cobertura ────────────────────────────────────────────────────────
    section("Cobertura de RLS y FKs");
    await checkRlsCoverage();

    // ── 5. Integridad de la migración ──────────────────────────────────────
    section("Integridad de la migración de organizaciones");
    await checkMigrationIntegrity();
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
