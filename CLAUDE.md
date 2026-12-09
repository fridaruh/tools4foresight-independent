# CLAUDE.md — Reglas del repo tools4foresight

Decisiones de arquitectura que cada feature debe respetar.

## 1. Todo query a tablas tenant lleva ownerId

**El tenant es la organización.** `owner_id` es el id de una fila de `organizations`, no de `users`. Las personas entran al banco de su organización por `memberships` (rol `org_admin` | `member`). En una ruta el ownerId es **`user.orgId`** (de `requireUserApi()` / `requireUserPage()`), nunca `user.userId`; con API key es `key.ownerId` (= `key.orgId`). `userId` es solo la identidad de la persona (sesiones, API keys, perfil). Ver `src/lib/organizations.ts` y `src/lib/require-user.ts`.

Cada tabla con `owner_id` está protegida por RLS (Row-Level Security) en Postgres. Además, existe una barrera de aplicación (`tenantClient`) que inyecta el `ownerId` en los queries ORM.

**Raw SQL va dentro de `withOwner`:**

```typescript
// ✓ Correcto
const items = await withOwner(user.orgId, (tx) =>
  tx.$queryRaw`SELECT id FROM signals WHERE owner_id = ${user.orgId} AND publish_status = 'published'`
);

// ✗ Incorrecto — raw SQL fuera de withOwner devuelve 0 filas
const items = await prisma.$queryRaw`SELECT * FROM signals WHERE id = '123'`;
```

**Prisma ORM:** usa `tenantClient(ownerId)` para queries automatizadas:

```typescript
import { tenantClient } from "@/lib/tenant-db";

const tx = tenantClient(user.orgId);
const items = await tx.signal.findMany({
  where: { publishStatus: "published" },
});
// El tenantClient ya inyecta owner_id = orgId en el WHERE
```

**Modelos de tenant** (columna de dueño = id de organización):

- signal, signalCustomField, customFieldDefinition
- category, semanticLink, semanticCluster, macroCluster
- graphSnapshot, graphSnapshotCluster, graphSnapshotMember
- promptSetting, jobRun, userQuota, usageEvent (`owner_id`)
- signalFavorite (`owner_id` + `user_id`: favoritos por persona; todo query lleva también el `userId`, ver `src/lib/favorites.ts`)

Ver `src/lib/tenant-db.ts` → `TENANT_MODEL_FIELD`.

**Tablas SIN RLS, y por qué:** `users`, `sessions`, `accounts`, `verifications`,
`api_keys`, `organizations`, `memberships`, `invitations`, `rate_limits`, `platform_flags`, `stripe_events`.

`api_keys` es la excepción que hay que entender antes de tocarla: `resolveApiKey()`
(`src/lib/api-keys.ts`) es **el query que descubre quién es el tenant** cuando la
credencial es un `Bearer` y no una cookie. Corre antes de que exista un
`app.owner_id` que fijar, así que con una política de RLS encima devolvería cero
filas siempre y nadie podría autenticarse contra `/api/public/v1` ni contra el MCP —
exactamente el mismo argumento circular que ya aplica a las tablas de better-auth.

La compensación no es opcional: **todo** acceso a `api_keys` usa el `prisma` global
(no `tenantClient`, que no la conoce) y lleva `userId` en el `where`, sin excepción.
La única lectura sin `userId` es la del `keyHash`, y ese hash ES la credencial.
`scripts/qa-tenant-isolation.ts` verifica que la lista de tablas sin política sea
exactamente la declarada, para que ninguna excepción sea un hueco silencioso.

**FKs internas del banco: compuestas por dueño.** Toda FK entre tablas de tenant es
`(owner_id, <col>) REFERENCES <tabla>(owner_id, id)` (sobre un `UNIQUE (owner_id, id)`
en la referenciada), así que Postgres rechaza una referencia a una fila de otra
organización aunque el id exista: las FKs se validan sin RLS y antes eran el hueco.
Para columnas nullable la acción es `ON DELETE SET NULL (<col>)` — nunca `SET NULL`
a secas, que anularía `owner_id`. Prisma avisa "SetNull con campo requerido" en esas
dos relaciones: es esperado. Una FK nueva entre tablas de tenant sigue el mismo patrón
(ver migración `20261208000000_isolation_hardening`). Excepción deliberada:
`graph_snapshot_members.item_id` / `cluster_id` no tienen FK (el snapshot es historia y
sobrevive al borrado de la señal).

**Acceso cross-tenant = `withPlatformBypass(fn)`, y es un ROL, no un GUC.** Las
políticas ya NO aceptan `app.bypass_rls`; `set_config('app.bypass_rls','on',true)` no
hace nada. Ver todos los bancos solo es posible como el rol `t4f_platform` (política
`platform_bypass ... TO t4f_platform`), al que `withPlatformBypass` se conecta con su
propia credencial, `PLATFORM_DATABASE_URL` (crear con `npm run db:app-role`). `t4f_app`
NO es miembro de `t4f_platform` — no lo hagas miembro nunca (con la membresía, cualquier
SQL podría hacer `SET ROLE` y saltarse RLS). Lo que esto NO cubre: quien controle el
proceso tiene las dos credenciales; y todo lo que corre dentro de `withPlatformBypass`
ve todos los bancos, así que ahí nunca va SQL armado con input del usuario. Usos
legítimos: crear/sembrar una org, panel/scripts de plataforma, dispatcher de crons.
Una tabla de tenant nueva necesita las DOS políticas (`tenant_isolation` y
`platform_bypass`).

`memberships` y `organizations` siguen el mismo argumento: `resolveMembership()`
(`src/lib/organizations.ts`) es el query que traduce persona → organización para
TODA request (cookie o `Bearer`); su resultado ES el `app.owner_id`, así que no
puede correr detrás de una política. Compensación: todo acceso usa el `prisma`
global y lleva `userId`/`orgId` (o el `id` de la org) en el `where`, sin excepción;
la única lectura amplia de `organizations` es el listado del panel de plataforma
(`platform_admin`). Si una persona tiene 0 o más de 1 membresía, la resolución NO
elige: los guards responden 403 `no_organization` / 409 `multiple_organizations`.
Las organizaciones las crea solo la platform admin con `createOrganization()`; un
registro nuevo no tiene banco: entra a una organización aceptando una invitación.

`invitations` (`src/lib/invitations.ts`) sigue el mismo argumento: aceptar una
invitación es el query que descubre a qué organización entra una persona que
todavía no tiene ninguna, así que no hay `app.owner_id` que fijar. Compensación:
todo acceso usa el `prisma` global y lleva `orgId` en el `where`; la única lectura
sin `orgId` es por `tokenHash` (SHA-256 del token de 32 bytes), y ese hash ES la
credencial. Invitan: `org_admin` a su org y `platform_admin` a cualquiera
(`assertCanManageInvitations`). Por enlace siempre se entra como `member`; por
correo, solo con sesión de ESE email. Aceptar bloquea la fila de la persona
(`FOR UPDATE`) para sostener "una org por persona".

**Alta por invitación sin correo** (`POST /api/invitations/claim`,
`src/lib/invitation-claim.ts`): quien abre una invitación `kind=email` pendiente
SIN sesión ve en `/invitacion/[token]` un formulario (nombre + contraseña; el
email sale de la invitación, nunca del body). Crea la cuenta con
`emailVerified = true`, acepta la invitación y abre sesión, sin depender de que
salga el correo de verificación (Resend). Es seguro porque ese enlace es de un
uso, caduca en 7 días, está atado a UNA dirección y solo se guarda su hash: tenerlo
sustituye a abrir el correo. `kind=link` NO sirve aquí (`not_claimable`). Si ya hay
cuenta verificada con ese email -> 409 `account_exists` (entra por /login); si hay
una sin verificar, se descartan su credencial y sesiones (mismo criterio
anti pre-secuestro que el magic link). La ruta está fuera del matcher del proxy y
lleva rate limit por IP y por hash del token.

`stripe_events` (idempotencia del webhook de Stripe, `src/lib/billing/service.ts`) es
de plataforma y no lleva RLS por el mismo argumento circular: el webhook corre sin
sesión ni `app.owner_id` y el id de evento no pertenece a ningún tenant. La
facturación de una org vive en columnas de `organizations` (`billing_status`,
`stripe_customer_id`, …); su acceso usa el `prisma` global con el `id` de la org (o el
`stripe_customer_id`, único) en el `where`. Hoy el estado solo se muestra, no bloquea:
el gate futuro es `orgBillingState(org).allowsAccess` (`src/lib/billing/state.ts`).

## 2. No mantener transacciones abiertas durante llamadas LLM/HTTP

Las transacciones de Postgres (especialmente con el pooler de Neon) tienen timeout y limitan concurrencia. Una llamada a un LLM (Ollama, Claude, OpenAI) o el fetch de un artículo puede tardar segundos.

**Patrón:**

```typescript
// ✓ Correcto: datos dentro de la transacción, LLM fuera
const items = await withOwner(userId, (tx) =>
  tx.signal.findMany({ take: 10 })
);

for (const item of items) {
  const foresight = await generateForesight(item); // LLM fuera
  await withOwner(userId, (tx) =>
    tx.signal.update({
      where: { id: item.id },
      data: { foresight },
    })
  );
}

// ✗ Incorrecto: LLM dentro de la transacción
const result = await withOwner(userId, async (tx) => {
  const items = await tx.signal.findMany();
  return Promise.all(
    items.map(async (item) => {
      const foresight = await generateForesight(item); // ← MAL
      return tx.signal.update(/* ... */);
    })
  );
});
```

## 3. Jobs implementan JobFn y corren por tenant

Cada job (fetch, categorize, pestel, tags, analyze, embed, graph) exporta una función que cumple el contrato `JobFn`:

```typescript
export const fetchContent: JobFn = async (ctx: JobContext): Promise<JobResult> => {
  const { ownerId, budgetMs, startedAt, runId, trigger } = ctx;

  if (budgetExceeded(ctx)) {
    return { ok: true, processed: 0, remaining: 0, stoppedOnBudget: true };
  }

  // Trabajo del job...
  // Todo acceso a datos de tenant: withOwner(ownerId, ...) o tenantClient(ownerId)

  return {
    ok: true,
    processed: itemsProcessed,
    remaining: itemsRemaining,
    stoppedOnBudget: false,
  };
};
```

**El dispatcher** (`src/lib/jobs/dispatcher.ts`) enumera tenants y lanza `/api/jobs/<job>/run?owner=…` — el job nunca elige para sí mismo sobre qué tenant trabajar.

## 4. Keys de proveedor: globales de plataforma, nunca por usuario

Ollama, Anthropic, TypeSafe, OpenAI y Jina se usan con **keys globales de la plataforma**, en las variables de entorno de Vercel (`OLLAMA_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `JINA_API_KEY`, ...). Nunca una key por usuario (sin BYOK, nada en `user_secrets`): el costo va incluido en la suscripción y se **mide** en `usage_events`, por organización.

Por eso toda llamada a un proveedor se registra con `recordProviderCall` / `recordProviderCalls` (`src/lib/telemetry.ts`): una fila por intento facturado (también los fallidos), con proveedor, modelo, operación, tokens (incluidos los de caché) y latencia. El costo en USD no se guarda: `costUsd()` (`src/lib/pricing.ts`) lo calcula al leer, así que un modelo nuevo necesita su tarifa en `PRICES`. El registro abre su propia transacción corta, nunca lanza, y **nunca se hace dentro de una transacción** (ver regla 2).

```typescript
// ✓ Correcto: key global, llamada fuera de transacción, una fila por intento
const apiKey = process.env.ANTHROPIC_API_KEY; // env de Vercel, no por usuario
const response = await client.beta.messages.create({ /* ... */ });
await recordProviderCalls(claudeUsageCalls(response, model, base, latencyMs, "ok"));

// ✗ Incorrecto: key leída de la base por usuario, o registro dentro del withOwner
const apiKey = await getUserSecret(userId, "anthropic");
await withOwner(ownerId, async (tx) => {
  const response = await client.messages.create({ /* ... */ }); // LLM dentro de la tx
  await recordProviderCall({ /* ... */ }); // y el registro, anidado
});
```

Ver `src/lib/claude.ts` y `src/lib/ollama.ts` para las implementaciones.

## 5. Correr `npm run qa` antes de commitear cambios en jobs o schema

QA unificado ejecuta todos los tests:

```bash
npm run qa
```

Debe estar 100% verde antes de mergear.

- `qa:tenant` — aislamiento RLS
- `qa:quota` — cuota atómica
- `qa:graph` — grafo por tenant
- `qa:jobs` — jobs aceptados
- `qa:dispatch` — dispatcher
- `qa:ui` — UI smoke
- `qa:cats` — categorías
- `qa:invitations` — invitaciones (correo/enlace, una org por persona, quién invita)

## 6. Next.js 16: leer `node_modules/next/dist/docs` antes de usar APIs

Next.js 16 tiene breaking changes respecto a versiones anteriores. Las convenciones, APIs y file structure pueden diferir de los datos de entrenamiento.

Antes de usar cualquier API de Next (App Router, middleware, server components, route handlers, etc.):

```bash
# Leer la documentación oficial en el node_modules
cat node_modules/next/dist/docs/[tema]

# O en el browser: https://nextjs.org/docs
```

Comunes en este proyecto:

- `next/navigation` — `useRouter`, `usePathname`, `useSearchParams`
- Route handlers (`src/app/api/*/route.ts`) — `NextRequest`, `NextResponse`
- Server Components — por defecto, async components
- Middleware — `middleware.ts` en el root de `src/app`

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Otras notas

- **Database:** Neon (Postgres + pgvector). `DATABASE_URL` usa rol `t4f_app` (sin BYPASSRLS); `DIRECT_URL` usa owner.
- **Auth:** better-auth. Session en cookies, user context via `requireUserApi()` / `requireUserPage()`.
- **Schema changes:** Migrations con Prisma. En CI corre contra un branch de Neon, nunca contra prod.
- **Roles:** `user` (defecto) vs `platform_admin` (Frida, solo `/admin`).
- **Secrets:** AES-256-GCM con versioning (`v1.` prefix). Ver `src/lib/token-crypto.ts`.
- **Rate limits:** tabla `rate_limits` en Postgres (INSERT ... ON CONFLICT).
