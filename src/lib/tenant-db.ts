/**
 * Aislamiento por tenant: las dos barreras.
 *
 * EL TENANT ES LA ORGANIZACIÓN (Fase 1 "Organizaciones"). `owner_id` —y el
 * `ownerId` que reciben `withOwner()` / `tenantClient()`— es un
 * `organizations.id`, NO un `users.id`. En una ruta sale de `user.orgId`
 * (src/lib/require-user.ts) o, con API key, de `key.ownerId` / `key.orgId`
 * (src/lib/public-api-auth.ts). Pasar un `userId` aquí es un bug: para las orgs
 * migradas coincide por casualidad (org unipersonal con id = id del usuario) y
 * para cualquier miembro nuevo apunta a un banco que no existe.
 *
 * ┌─ Barrera 1 (Postgres) ─ RLS ─────────────────────────────────────────────┐
 * │ Cada tabla de tenant tiene una política que compara su columna de dueño   │
 * │ contra `current_setting('app.owner_id')`. Ese setting lo fija `withOwner`  │
 * │ y SOLO vive dentro de una transacción.                                     │
 * └───────────────────────────────────────────────────────────────────────────┘
 * ┌─ Barrera 2 (aplicación) ─ tenantClient ──────────────────────────────────┐
 * │ Una extensión de Prisma que inyecta el campo de dueño en el `where` y el   │
 * │ `data` de todas las operaciones de los modelos de tenant, para que un      │
 * │ query mal escrito falle en vacío en vez de leer de más.                    │
 * └───────────────────────────────────────────────────────────────────────────┘
 *
 * REGLA DURA — raw SQL:
 *   Todo `$queryRaw` / `$executeRaw` sobre tablas de tenant DEBE ir DENTRO de
 *   `withOwner()`. La extensión de Prisma no puede reescribir SQL crudo; lo único
 *   que protege esos queries es la política de RLS, y la política solo ve el
 *   `app.owner_id` que puso `withOwner`. Fuera de `withOwner`, un `$queryRaw`
 *   devuelve **cero filas** (no un error): es fácil confundirlo con "no hay datos".
 *
 * REGLA DURA — el pooler de Neon:
 *   DATABASE_URL apunta al pooler (pgbouncer, transaction mode). Ahí una conexión
 *   se recicla entre requests, así que `set_config(..., false)` (nivel sesión) es
 *   inservible y además peligroso: el contexto de un usuario podría filtrarse a la
 *   request de otro. Por eso `withOwner` usa siempre `set_config(..., true)`
 *   (LOCAL a la transacción), que sí funciona a través del pooler.
 *   Consecuencia: **toda lectura de tenant** —jobs, route handlers y páginas
 *   (Server Components)— pasa por `withOwner()` o por `tenantClient()`.
 *   `tenantClient()` no fija el contexto de Postgres; filtra en la aplicación, así
 *   que sirve para queries de Prisma sueltas pero NO habilita raw SQL.
 *
 * TABLAS SIN RLS, Y POR QUÉ (revisión de seguridad, PLAN 5.4):
 *   - `users`, `sessions`, `accounts`, `verifications`: son de better-auth y por
 *     PERSONA, no por tenant. `sessions`/`accounts` tienen `user_id`, pero
 *     ponerles una política sería circular: `getSession()` corre ANTES de que
 *     exista un `app.owner_id` que fijar — es justamente el query que descubre
 *     quién es la persona. Se
 *     acceden solo a través de better-auth (`auth.api.*`) o, en los tres puntos
 *     que lo necesitan (`/api/perfil`, `/api/perfil/password`, `/perfil`),
 *     con un `where` que siempre lleva el `userId` de la sesión.
 *   - `api_keys`: mismo argumento circular, un piso más abajo. `resolveApiKey()`
 *     (src/lib/api-keys.ts) es EL query que descubre quién es el tenant cuando la
 *     credencial es un `Bearer` y no una cookie: corre antes de que exista un
 *     `app.owner_id` que fijar, así que con la política encima devolvería cero
 *     filas siempre y nadie podría autenticarse contra `/api/public/v1` ni contra
 *     el MCP. A cambio, TODO acceso a `api_keys` lleva el `userId` en el `where`
 *     (crear, listar, revocar, tocar `lastUsedAt`); la única lectura sin `userId`
 *     es la del `keyHash`, y ese hash ES la credencial. La clave es por PERSONA;
 *     el tenant sale de su membresía (siguiente punto).
 *   - `memberships`: el mismo argumento circular, aplicado a TODA request.
 *     `resolveMembership()` (src/lib/organizations.ts) es el query que traduce
 *     persona -> organización, tanto para la cookie (require-user.ts) como para el
 *     `Bearer` (api-keys.ts): corre antes de que exista un `app.owner_id`, porque
 *     su resultado ES el `app.owner_id`. Compensación: todo acceso usa el `prisma`
 *     global y lleva `userId` u `orgId` en el `where`, sin excepción.
 *   - `organizations`: la ficha del tenant (nombre, enfoque, facturación), no su
 *     contenido. Se lee junto con la membresía y la lista la platform admin. Todo
 *     acceso lleva el `id` de la org en el `where`, salvo el listado del panel de
 *     plataforma (platform_admin).
 *   - `rate_limits`, `platform_flags`: no son de tenant, son de la plataforma.
 *     No guardan nada de nadie (un contador por IP/email, un flag global).
 *   - `_prisma_migrations`: metadata de Prisma.
 * Toda tabla del BANCO (`owner_id`, o `user_id` en las dos tablas legadas de X)
 * sí tiene política — la lista
 * es exactamente `TENANT_MODEL_FIELD` de abajo, y `scripts/qa-tenant-isolation.ts`
 * la verifica contra la DB en cada corrida de `npm run qa` comparando ambos
 * conjuntos: si una tabla nueva se olvida de su política, o si alguien agrega una
 * excepción sin declararla, el QA falla. La lista de excepciones de arriba está
 * escrita ahí (`NON_TENANT_TABLES`) para que ninguna sea un hueco silencioso.
 *
 * Nota sobre el rol de la base: el runtime se conecta como `t4f_app`, que NO tiene
 * BYPASSRLS. Si alguien apunta DATABASE_URL a `neondb_owner` (que en Neon sí tiene
 * BYPASSRLS y no se le puede quitar), la barrera 1 desaparece en silencio.
 * Ver scripts/setup-app-role.ts y scripts/qa-tenant-isolation.ts.
 *
 * ACCESO DE PLATAFORMA (cross-tenant) — `withPlatformBypass`:
 *   No es un GUC. Hasta la migración `_isolation_hardening` las políticas
 *   aceptaban `app.bypass_rls = 'on'`, y cualquier SQL que corriera como t4f_app
 *   (un `$queryRawUnsafe` mal armado, una inyección DENTRO de una expresión:
 *   `set_config()` es una función) podía fijarlo y leer todos los bancos. Ahora:
 *     - `tenant_isolation` compara solo contra `app.owner_id`;
 *     - la política `platform_bypass ... TO t4f_platform` es la única que deja ver
 *       todo, y vale solo para el rol `t4f_platform`;
 *     - `withPlatformBypass` abre su transacción en un pool APARTE, autenticado
 *       como t4f_platform con su propia credencial (PLATFORM_DATABASE_URL);
 *     - t4f_app NO es miembro de t4f_platform: `SET ROLE` y
 *       `set_config('role', …)` fallan con "permission denied".
 *
 *   Modelo de amenaza, sin adornos:
 *     ✓ Cierra: SQL arbitrario ejecutado como t4f_app —inyección, raw SQL mal
 *       escrito, un `set_config` olvidado— ya no puede salir de su tenant. No hay
 *       GUC, rol ni función a la que t4f_app pueda escalar desde SQL.
 *     ✗ NO cierra: quien controle el PROCESO (RCE, dependencia comprometida, leer
 *       variables de entorno de Vercel) tiene PLATFORM_DATABASE_URL igual que
 *       DATABASE_URL y ve todo. Separar credenciales no protege de eso; lo que
 *       protege es que ninguna ruta de usuario final ejecute SQL de usuario con
 *       el cliente de plataforma.
 *     ✗ NO cierra: un bug DENTRO de un callback de `withPlatformBypass` (p. ej.
 *       un raw SQL inyectable en el panel de admin) corre con privilegios de
 *       plataforma. Por eso la lista de usos legítimos de abajo es corta.
 *   Alternativa descartada: `SET LOCAL ROLE t4f_platform` con t4f_app como
 *   miembro. Es compatible con el pooler y no pide otra credencial, pero
 *   cualquier SQL de t4f_app puede hacer lo mismo (incluso
 *   `SELECT set_config('role','t4f_platform',true)` dentro de un SELECT): sería
 *   el mismo agujero del GUC con otro nombre.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { prisma } from "@/lib/prisma";
import { PrismaClient, type Prisma } from "@/generated/prisma/client";

/** El cliente que recibe el callback de `withOwner`: un `tx` de Prisma. */
export type TenantTx = Prisma.TransactionClient;

/** Tope por defecto de una transacción de tenant. Los jobs largos suben el suyo. */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_WAIT_MS = 10_000;

export type WithOwnerOptions = {
  /** Tope de la transacción. Un job de grafo puede necesitar 120_000. */
  timeoutMs?: number;
  /** Cuánto esperar por una conexión del pool antes de fallar. */
  maxWaitMs?: number;
};

/**
 * Corre `fn` dentro de una transacción con `app.owner_id = ownerId`.
 *
 * Todo lo que pase por `tx` —incluido `tx.$queryRaw`— queda acotado al tenant por
 * las políticas de RLS. Es la única forma segura de correr SQL crudo.
 *
 *   const items = await withOwner(user.orgId, (tx) =>
 *     tx.$queryRaw`SELECT id FROM liked_items WHERE publish_status = 'published'`
 *   );
 */
export async function withOwner<T>(
  ownerId: string,
  fn: (tx: TenantTx) => Promise<T>,
  opts: WithOwnerOptions = {},
): Promise<T> {
  assertOwnerId(ownerId);
  return prisma.$transaction(
    async (tx) => {
      // Parametrizado ($executeRaw, no Unsafe): el ownerId viene de una sesión,
      // pero interpolarlo a mano en SQL sería una inyección esperando a pasar.
      // El tercer argumento `true` = LOCAL: se descarta al cerrar la transacción.
      await tx.$executeRaw`SELECT set_config('app.owner_id', ${ownerId}, true)`;
      return fn(tx);
    },
    {
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxWait: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
    },
  );
}

// ---------------------------------------------------------------------------
// withPlatformBypass: el cliente de plataforma (rol t4f_platform)
// ---------------------------------------------------------------------------

/** El único rol al que la política `platform_bypass` le deja ver todos los bancos. */
const PLATFORM_ROLE = "t4f_platform";

/**
 * Pool chico: el acceso de plataforma es poco frecuente (crons, panel de admin,
 * crear una org) y en serverless cada instancia abre el suyo.
 */
const PLATFORM_POOL_MAX = 3;

const globalForPlatform = globalThis as unknown as {
  platformPrisma?: PrismaClient;
  platformRoleChecked?: boolean;
};

/**
 * Cliente de Prisma autenticado como `t4f_platform` (PLATFORM_DATABASE_URL).
 * Perezoso: un proceso que nunca llama a `withPlatformBypass` no abre el pool ni
 * exige la variable. Privado a este módulo a propósito: la única puerta es
 * `withPlatformBypass`.
 */
function platformPrisma(): PrismaClient {
  if (globalForPlatform.platformPrisma) return globalForPlatform.platformPrisma;

  const connectionString = process.env.PLATFORM_DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "withPlatformBypass: falta PLATFORM_DATABASE_URL (rol t4f_platform, host pooled). " +
        "Créalo con `npm run db:app-role` y ponlo en .env / Vercel.",
    );
  }
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString, max: PLATFORM_POOL_MAX }),
  });
  // Se cachea también en producción (a diferencia de `prisma`): no hay HMR que
  // proteger, pero sí evitar abrir un pool por llamada.
  globalForPlatform.platformPrisma = client;
  return client;
}

/**
 * Corre `fn` en una transacción como `t4f_platform`: ve y escribe en TODOS los
 * tenants (política `platform_bypass`). No fija `app.owner_id`.
 *
 * Usos legítimos, y ninguno más:
 *   - crear y sembrar una organización (src/lib/organizations.ts ->
 *     createOrganization / seed-tenant.ts), cuando todavía no hay tenant que fijar;
 *   - el panel de plataforma / los scripts de operación (platform_admin, Fase 5);
 *   - el dispatcher de crons, para enumerar tenants elegibles;
 *   - chequeos puntuales que por definición cruzan tenants (p. ej. "¿esta cuenta
 *     de X ya está conectada a otra org?" en el callback de X).
 *
 * Nunca para servir el banco de un usuario final, y nunca con SQL armado a partir
 * de input del usuario: todo lo que corre aquí adentro ve todos los bancos.
 *
 * La primera llamada de cada proceso comprueba que la conexión sea realmente
 * `t4f_platform`: si PLATFORM_DATABASE_URL apuntara a t4f_app no vería nada (y
 * fallaría en silencio, p. ej. el dispatcher sin tenants); si apuntara al dueño
 * (`neondb_owner`, BYPASSRLS) funcionaría con más privilegios de los necesarios.
 * Los dos casos son un error de configuración y se rechazan.
 */
export async function withPlatformBypass<T>(
  fn: (tx: TenantTx) => Promise<T>,
  opts: WithOwnerOptions = {},
): Promise<T> {
  return platformPrisma().$transaction(
    async (tx) => {
      if (!globalForPlatform.platformRoleChecked) {
        const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT current_user::text AS role`;
        const role = rows[0]?.role;
        if (role !== PLATFORM_ROLE) {
          throw new Error(
            `withPlatformBypass: PLATFORM_DATABASE_URL se conecta como "${role}", no como "${PLATFORM_ROLE}"`,
          );
        }
        globalForPlatform.platformRoleChecked = true;
      }
      return fn(tx);
    },
    {
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxWait: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
    },
  );
}

function assertOwnerId(ownerId: string): void {
  if (typeof ownerId !== "string" || ownerId.trim() === "") {
    throw new Error("withOwner: ownerId vacío — nunca correr un query de tenant sin dueño");
  }
}

// ---------------------------------------------------------------------------
// tenantClient: la barrera de aplicación
// ---------------------------------------------------------------------------

/**
 * Modelo de Prisma -> nombre del campo que guarda al dueño (= id de ORGANIZACIÓN).
 * Si agregas un modelo de tenant al schema, agrégalo AQUÍ y a la migración de RLS.
 *
 * `ingestionCursor` / `xAuthToken` son legado de X (se borran en la Fase 3):
 * conservan la columna `user_id` por no invertir en ellas, pero su valor es el id
 * de la organización (FK a `organizations`), igual que `owner_id` en el resto.
 * `organizations` y `memberships` NO están aquí: no llevan RLS (ver cabecera).
 */
export const TENANT_MODEL_FIELD = {
  likedItem: "ownerId",
  likedItemCustomField: "ownerId",
  customFieldDefinition: "ownerId",
  category: "ownerId",
  semanticLink: "ownerId",
  semanticCluster: "ownerId",
  macroCluster: "ownerId",
  graphSnapshot: "ownerId",
  graphSnapshotCluster: "ownerId",
  graphSnapshotMember: "ownerId",
  promptSetting: "ownerId",
  jobRun: "ownerId",
  ingestionCursor: "userId",
  xAuthToken: "userId",
  userQuota: "ownerId",
  usageEvent: "ownerId",
} as const;

export type TenantModel = keyof typeof TENANT_MODEL_FIELD;

const TENANT_MODELS = Object.keys(TENANT_MODEL_FIELD) as TenantModel[];

function isTenantModel(model: string | undefined): model is TenantModel {
  return model !== undefined && (TENANT_MODELS as string[]).includes(model);
}

type AnyArgs = Record<string, unknown>;

function withOwnerWhere(args: AnyArgs, field: string, ownerId: string): AnyArgs {
  const where = (args.where as AnyArgs | undefined) ?? {};
  return { ...args, where: { ...where, [field]: ownerId } };
}

function withOwnerData(args: AnyArgs, field: string, ownerId: string): AnyArgs {
  const data = args.data;
  if (Array.isArray(data)) {
    return { ...args, data: data.map((row) => ({ ...(row as AnyArgs), [field]: ownerId })) };
  }
  if (data && typeof data === "object") {
    return { ...args, data: { ...(data as AnyArgs), [field]: ownerId } };
  }
  return args;
}

/**
 * Un cliente de Prisma "atado" a un tenant.
 *
 * - `create` / `createMany` / `upsert.create`: escriben el dueño, no hay forma de
 *   crear una fila ajena aunque el caller se olvide.
 * - `findMany` / `findFirst` / `count` / `update*` / `delete*` / `aggregate`:
 *   agregan el dueño al `where`.
 * - `findUnique` / `findUniqueOrThrow` se reescriben a `findFirst` /
 *   `findFirstOrThrow`: un `findUnique` no admite filtros extra, así que buscar
 *   por id sin poder exigir el dueño sería exactamente el bug que queremos evitar.
 *
 * Lo que NO hace: fijar `app.owner_id`. Para raw SQL usa `withOwner()`.
 */
export function tenantClient(ownerId: string) {
  assertOwnerId(ownerId);

  return prisma.$extends({
    name: "tenant-scope",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const modelKey = model ? model.charAt(0).toLowerCase() + model.slice(1) : undefined;
          if (!isTenantModel(modelKey)) return query(args);

          const field = TENANT_MODEL_FIELD[modelKey];
          const a = (args ?? {}) as AnyArgs;

          // findUnique no admite filtros fuera de la clave única, así que no hay
          // forma de exigirle el dueño: lo degradamos a findFirst, que sí.
          if (operation === "findUnique" || operation === "findUniqueOrThrow") {
            const op = operation === "findUnique" ? "findFirst" : "findFirstOrThrow";
            const delegates = prisma as unknown as Record<
              string,
              Record<string, (x: unknown) => Promise<unknown>>
            >;
            return delegates[modelKey][op](withOwnerWhere(a, field, ownerId));
          }

          let next: AnyArgs = a;
          switch (operation) {
            case "create":
            case "createMany":
            case "createManyAndReturn":
              next = withOwnerData(a, field, ownerId);
              break;

            case "upsert":
              next = withOwnerData(withOwnerWhere(a, field, ownerId), field, ownerId);
              break;

            case "findFirst":
            case "findFirstOrThrow":
            case "findMany":
            case "count":
            case "aggregate":
            case "groupBy":
            case "update":
            case "updateMany":
            case "updateManyAndReturn":
            case "delete":
            case "deleteMany":
              next = withOwnerWhere(a, field, ownerId);
              break;

            default:
              // $queryRaw y compañía no pasan por aquí (no tienen `model`); si
              // apareciera una operación nueva, mejor dejarla intacta que romperla.
              next = a;
          }

          return query(next as Parameters<typeof query>[0]);
        },
      },
    },
  });
}

export type TenantClient = ReturnType<typeof tenantClient>;
