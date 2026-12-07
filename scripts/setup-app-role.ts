/**
 * Crea (o re-sincroniza) los DOS roles de Postgres con los que corre la app:
 *
 *   t4f_app       -> DATABASE_URL           runtime normal (withOwner / tenantClient)
 *   t4f_platform  -> PLATFORM_DATABASE_URL  solo withPlatformBypass()
 *
 * Por qué hace falta un rol aparte para la app, si la migración `_rls` ya usa FORCE
 * ROW LEVEL SECURITY: en Neon el rol `neondb_owner` viene con el atributo
 * BYPASSRLS y el control plane no deja quitarlo (`ALTER ROLE ... NOBYPASSRLS` ->
 * "permission denied to alter role"). BYPASSRLS le gana a FORCE, así que si la app
 * se conecta como `neondb_owner` las políticas no aplican nunca y el aislamiento
 * vuelve a depender solo del código. Con `t4f_app` (NOBYPASSRLS) las políticas sí
 * muerden.
 *
 * Por qué un SEGUNDO rol para la plataforma (migración `_isolation_hardening`):
 * antes el acceso cross-tenant era un GUC (`app.bypass_rls`) que cualquier SQL de
 * t4f_app podía fijar con set_config(). Ahora es la política `platform_bypass ...
 * TO t4f_platform`, y solo se llega a ese rol con SU credencial. t4f_app NO debe
 * ser miembro de t4f_platform (ni SET ROLE ni set_config('role', …)): este script
 * lo revoca si lo encuentra. t4f_platform tampoco lleva BYPASSRLS: lo que ve de más
 * lo declara la política, no un atributo.
 *
 *   Migraciones -> DIRECT_URL             (neondb_owner, unpooled)
 *   Runtime     -> DATABASE_URL           (t4f_app, pooled)
 *   Plataforma  -> PLATFORM_DATABASE_URL  (t4f_platform, pooled)
 *
 * Uso:
 *   npx tsx scripts/setup-app-role.ts                    # crea lo que falte
 *   npx tsx scripts/setup-app-role.ts --rotate           # además rota la de t4f_app
 *   npx tsx scripts/setup-app-role.ts --rotate-platform  # además rota la de t4f_platform
 *
 * La migración `_isolation_hardening` crea `t4f_platform` como NOLOGIN (para poder
 * escribir la política); la primera corrida de este script le pone LOGIN y
 * contraseña. Imprime las URLs que hay que dejar en .env / Vercel. No las escribe
 * solo: rotar una contraseña sin actualizar el entorno tira la app.
 */
import "dotenv/config";
import crypto from "node:crypto";
import { Client } from "pg";

const APP_ROLE = "t4f_app";
const PLATFORM_ROLE = "t4f_platform";

function strongPassword(): string {
  // Neon rechaza contraseñas débiles desde el control plane, de ahí el sufijo.
  // Solo [A-Za-z0-9_-] + "_Aa9!": se puede interpolar entre comillas simples.
  return `t4f_${crypto.randomBytes(24).toString("base64url")}_Aa9!`;
}

type RoleRow = { rolbypassrls: boolean; rolcanlogin: boolean };

/**
 * Crea `role` (LOGIN NOBYPASSRLS) si no existe; si existe, le quita BYPASSRLS, le
 * pone LOGIN si no lo tenía (lo crea así la migración) y rota la contraseña si se
 * pidió. Devuelve la contraseña nueva, o null si no cambió.
 */
async function ensureLoginRole(admin: Client, role: string, rotate: boolean): Promise<string | null> {
  const existing = await admin.query<RoleRow>(
    "SELECT rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = $1",
    [role],
  );

  if (existing.rowCount === 0) {
    const password = strongPassword();
    await admin.query(`CREATE ROLE ${role} LOGIN NOBYPASSRLS PASSWORD '${password}'`);
    console.log(`[ok] rol ${role} creado`);
    return password;
  }

  const row = existing.rows[0];
  console.log(`[ok] rol ${role} ya existía (bypassrls=${row.rolbypassrls}, login=${row.rolcanlogin})`);
  if (row.rolbypassrls) {
    await admin.query(`ALTER ROLE ${role} NOBYPASSRLS`);
    console.log(`[ok] ${role} pasado a NOBYPASSRLS`);
  }
  if (!row.rolcanlogin || rotate) {
    const password = strongPassword();
    await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD '${password}'`);
    console.log(`[ok] ${role}: ${row.rolcanlogin ? "contraseña rotada" : "LOGIN habilitado con contraseña nueva"}`);
    return password;
  }
  return null;
}

/** Privilegios de tabla para `role`, sobre lo que existe y lo que creen las migraciones futuras. */
async function grantTablePrivileges(admin: Client, role: string): Promise<void> {
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  await admin.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
  );
  await admin.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`);
  console.log(`[ok] privilegios de ${role} otorgados (incluye default privileges para tablas futuras)`);
}

function pooledUrl(role: string, password: string, directUrl: string): string {
  // El host pooled sale de la DATABASE_URL actual si ya apunta a Neon; si no,
  // se deriva de DIRECT_URL agregando "-pooler" al host.
  const base = new URL(process.env.DATABASE_URL ?? directUrl);
  if (!base.hostname.includes("-pooler")) {
    base.hostname = base.hostname.replace(/^([^.]+)\./, "$1-pooler.");
  }
  base.username = role;
  base.password = password;
  return base.toString();
}

async function main() {
  const rotateApp = process.argv.includes("--rotate");
  const rotatePlatform = process.argv.includes("--rotate-platform");
  const directUrl = process.env.DIRECT_URL;
  if (!directUrl) throw new Error("Falta DIRECT_URL (rol dueño, conexión unpooled)");

  const admin = new Client({ connectionString: directUrl });
  await admin.connect();

  const appPassword = await ensureLoginRole(admin, APP_ROLE, rotateApp);
  const platformPassword = await ensureLoginRole(admin, PLATFORM_ROLE, rotatePlatform);

  // Idempotente: las migraciones `_rls` / `_isolation_hardening` hacen lo mismo,
  // pero los roles pueden crearse después de haber migrado.
  await grantTablePrivileges(admin, APP_ROLE);
  await grantTablePrivileges(admin, PLATFORM_ROLE);

  // t4f_app NUNCA miembro de t4f_platform: con la membresía podría hacer
  // SET ROLE t4f_platform (o set_config('role', …)) y saltarse RLS, y con INHERIT
  // la política `platform_bypass ... TO t4f_platform` le aplicaría sin más.
  const member = await admin.query<{ m: boolean }>("SELECT pg_has_role($1, $2, 'MEMBER') AS m", [
    APP_ROLE,
    PLATFORM_ROLE,
  ]);
  if (member.rows[0]?.m) {
    await admin.query(`REVOKE ${PLATFORM_ROLE} FROM ${APP_ROLE}`);
    console.log(`[ok] ${APP_ROLE} ya no es miembro de ${PLATFORM_ROLE}`);
  }

  await admin.end();

  if (appPassword) {
    console.log("\nDATABASE_URL (pooled, rol de la app) — pégala en .env y en Vercel:\n");
    console.log(pooledUrl(APP_ROLE, appPassword, directUrl));
  }
  if (platformPassword) {
    console.log("\nPLATFORM_DATABASE_URL (pooled, rol de plataforma) — pégala en .env y en Vercel:\n");
    console.log(pooledUrl(PLATFORM_ROLE, platformPassword, directUrl));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
