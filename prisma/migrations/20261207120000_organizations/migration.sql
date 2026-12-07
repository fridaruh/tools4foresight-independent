-- Fase 1 "Organizaciones": el tenant deja de ser el usuario y pasa a ser la
-- organización.
--
-- Qué cambia y qué NO:
--   - `owner_id` conserva su nombre en todas las tablas de tenant y las políticas
--     de RLS siguen comparándolo contra `app.owner_id`; lo único que cambia es a
--     qué apunta: `organizations(id)` en vez de `users(id)`.
--   - Cada usuario existente se convierte en una organización unipersonal CON EL
--     MISMO ID (`organizations.id = users.id`) y una membresía `org_admin`. Así
--     ninguna fila del pipeline cambia de `owner_id`: solo se reapuntan las FKs.
--   - `user_quotas.user_id` y `usage_events.user_id` pasan a llamarse `owner_id`:
--     son por tenant, no por persona.
--   - `x_auth_tokens` / `ingestion_cursor` (legado de X, se borran en la Fase 3)
--     conservan la columna `user_id`, pero su FK pasa a `organizations(id)`: el
--     valor es el id de la organización.
--   - `sessions`, `accounts`, `api_keys` siguen siendo por persona (`user_id` ->
--     `users`). No se tocan.
--
-- `organizations` y `memberships` NO llevan RLS, a propósito: `memberships` es el
-- query que descubre el tenant de una sesión o de una API key (el mismo argumento
-- circular que `api_keys`), y `organizations` es la ficha que lee la plataforma.
-- Compensación de aplicación: todo acceso lleva `user_id`/`org_id`/`id` en el
-- `where` (src/lib/organizations.ts). Ambas están declaradas en
-- `NON_TENANT_TABLES` de scripts/qa-tenant-isolation.ts.
--
-- Idempotente-segura: cada paso usa IF [NOT] EXISTS / ON CONFLICT, de modo que si
-- se re-ejecuta a mano (o tras un fallo parcial) no duplica ni rompe nada. El
-- orden importa: las organizaciones se crean ANTES de reapuntar las FKs, porque
-- la FK nueva valida todas las filas existentes al crearse.

-- ---------------------------------------------------------------------------
-- 1. Tablas nuevas
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "organizations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "focus" TEXT,
    "billing" TEXT NOT NULL DEFAULT 'manual',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "memberships" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- Unique (user_id, org_id) y NO unique(user_id): el modelo admite varias
-- membresías por persona a futuro; hoy la app exige exactamente una al resolver.
CREATE UNIQUE INDEX IF NOT EXISTS "memberships_user_id_org_id_key" ON "memberships"("user_id", "org_id");
CREATE INDEX IF NOT EXISTS "memberships_org_id_idx" ON "memberships"("org_id");

-- Dominio de los campos "enum" guardados como texto (el resto del schema también
-- usa String). Prisma no modela CHECK constraints y no los reporta como drift.
ALTER TABLE "organizations" DROP CONSTRAINT IF EXISTS "organizations_billing_check";
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_billing_check"
  CHECK ("billing" IN ('stripe', 'manual'));

ALTER TABLE "memberships" DROP CONSTRAINT IF EXISTS "memberships_role_check";
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_role_check"
  CHECK ("role" IN ('org_admin', 'member'));

ALTER TABLE "memberships" DROP CONSTRAINT IF EXISTS "memberships_user_id_fkey";
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "memberships" DROP CONSTRAINT IF EXISTS "memberships_org_id_fkey";
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- 2. Datos: una organización unipersonal por usuario, con id = users.id
-- ---------------------------------------------------------------------------

-- Nombre de la org = nombre de la persona (o su email si el nombre está vacío);
-- la platform admin lo puede renombrar después. `focus` queda NULL: lo llena ella.
INSERT INTO "organizations" ("id", "name", "focus", "billing", "created_at", "updated_at")
SELECT u."id",
       COALESCE(NULLIF(btrim(u."name"), ''), u."email"),
       NULL,
       'manual',
       u."created_at",
       CURRENT_TIMESTAMP
FROM "users" u
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "memberships" ("id", "user_id", "org_id", "role", "created_at", "updated_at")
SELECT gen_random_uuid()::text, u."id", u."id", 'org_admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "users" u
ON CONFLICT ("user_id", "org_id") DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. user_quotas / usage_events: user_id -> owner_id (por tenant, no por persona)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'user_quotas' AND column_name = 'user_id') THEN
    ALTER TABLE "user_quotas" RENAME COLUMN "user_id" TO "owner_id";
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'usage_events' AND column_name = 'user_id') THEN
    ALTER TABLE "usage_events" RENAME COLUMN "user_id" TO "owner_id";
  END IF;
END
$$;

-- Nombre de índice que espera Prisma para @@index([ownerId, createdAt]).
ALTER INDEX IF EXISTS "usage_events_user_id_created_at_idx" RENAME TO "usage_events_owner_id_created_at_idx";

-- Las FKs viejas se llaman *_user_id_fkey; Prisma espera *_owner_id_fkey.
ALTER TABLE "user_quotas" DROP CONSTRAINT IF EXISTS "user_quotas_user_id_fkey";
ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_user_id_fkey";

-- Las políticas guardan la columna por número (sobreviven al RENAME), pero se
-- recrean explícitas para que `\d+` y pg_policies digan `owner_id` y nadie se
-- confunda al leerlas.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_quotas', 'usage_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($pol$
      CREATE POLICY tenant_isolation ON %I
        USING (
          "owner_id" = current_setting('app.owner_id', true)
          OR current_setting('app.bypass_rls', true) = 'on'
        )
        WITH CHECK (
          "owner_id" = current_setting('app.owner_id', true)
          OR current_setting('app.bypass_rls', true) = 'on'
        )
    $pol$, t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Reapuntar FKs de dueño: users(id) -> organizations(id)
-- ---------------------------------------------------------------------------
-- Mismo nombre de constraint (convención de Prisma <tabla>_<columna>_fkey), mismo
-- ON DELETE CASCADE: borrar la ORGANIZACIÓN borra su banco. Borrar una persona ya
-- no borra ningún banco (solo su membresía, sesiones, cuentas y API keys).

DO $$
DECLARE
  -- tabla -> columna de dueño
  fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('liked_items',              'owner_id'),
      ('liked_item_custom_fields', 'owner_id'),
      ('custom_field_definitions', 'owner_id'),
      ('categories',               'owner_id'),
      ('semantic_links',           'owner_id'),
      ('semantic_clusters',        'owner_id'),
      ('macro_clusters',           'owner_id'),
      ('graph_snapshots',          'owner_id'),
      ('graph_snapshot_clusters',  'owner_id'),
      ('graph_snapshot_members',   'owner_id'),
      ('prompt_settings',          'owner_id'),
      ('job_runs',                 'owner_id'),
      ('user_quotas',              'owner_id'),
      ('usage_events',             'owner_id'),
      -- Legado de X: conserva `user_id`, pero el valor es el id de la org.
      ('x_auth_tokens',            'user_id'),
      ('ingestion_cursor',         'user_id')
    ) AS v(tbl, col)
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I',
                   fk.tbl, fk.tbl || '_' || fk.col || '_fkey');
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE',
      fk.tbl, fk.tbl || '_' || fk.col || '_fkey', fk.col);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 5. Privilegios del rol de la app (igual que `_rls` y `_api_keys`)
-- ---------------------------------------------------------------------------
-- Sin RLS en estas dos tablas: no se habilita ni se crea política (ver cabecera).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "organizations" TO t4f_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "memberships" TO t4f_app;
  END IF;
END
$$;
