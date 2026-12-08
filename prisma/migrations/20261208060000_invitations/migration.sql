-- Invitaciones a una organización (src/lib/invitations.ts).
--
-- Dos tipos en una tabla:
--   email -> para UNA dirección, un solo uso (max_uses = 1), expira a los 7 días,
--            rol elegible (member | org_admin). Aceptar exige sesión con ESE email.
--   link  -> enlace reutilizable hasta max_uses (NULL = sin tope) o expires_at,
--            revocable; entra siempre como `member`.
-- Del token (32 bytes aleatorios, base64url) solo se guarda su SHA-256 en hex.
--
-- SIN RLS, a propósito (mismo argumento que organizations / memberships / api_keys):
-- aceptar una invitación es el query que DESCUBRE a qué organización va a entrar una
-- persona que todavía no tiene ninguna; corre antes de que exista un `app.owner_id`
-- que fijar, y con una política encima devolvería cero filas. Compensación de
-- aplicación: todo acceso usa el `prisma` global y lleva `org_id` en el `where`; la
-- única lectura sin `org_id` es por `token_hash`, y ese hash ES la credencial.
-- Declarada en NON_TENANT_TABLES de scripts/qa-tenant-isolation.ts y en CLAUDE.md §1.
--
-- Idempotente: IF [NOT] EXISTS / DROP CONSTRAINT IF EXISTS en cada paso.

CREATE TABLE IF NOT EXISTS "invitations" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "email" TEXT,
    "role" TEXT NOT NULL DEFAULT 'member',
    "token_hash" TEXT NOT NULL,
    "max_uses" INTEGER,
    "uses" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_by_user_id" TEXT,
    "accepted_by_user_id" TEXT,
    "accepted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "invitations_token_hash_key" ON "invitations"("token_hash");
CREATE INDEX IF NOT EXISTS "invitations_org_id_created_at_idx" ON "invitations"("org_id", "created_at");
CREATE INDEX IF NOT EXISTS "invitations_org_id_email_idx" ON "invitations"("org_id", "email");

-- Dominio (Prisma no modela CHECK; no lo reporta como drift).
ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_kind_check";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_kind_check"
  CHECK ("kind" IN ('email', 'link'));

ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_role_check";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_role_check"
  CHECK ("role" IN ('org_admin', 'member'));

-- Forma de cada tipo: correo = una dirección y un uso; enlace = sin dirección y
-- siempre `member` (un enlace que circula nunca da administración).
ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_kind_shape_check";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_kind_shape_check"
  CHECK (
    ("kind" = 'email' AND "email" IS NOT NULL AND "max_uses" = 1)
    OR ("kind" = 'link' AND "email" IS NULL AND "role" = 'member')
  );

ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_uses_check";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_uses_check"
  CHECK ("uses" >= 0 AND ("max_uses" IS NULL OR ("max_uses" >= 1 AND "uses" <= "max_uses")));

-- FKs: borrar la organización se lleva sus invitaciones; borrar a una persona solo
-- deja la atribución en NULL.
ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_org_id_fkey";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_created_by_user_id_fkey";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_created_by_user_id_fkey"
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitations_accepted_by_user_id_fkey";
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_accepted_by_user_id_fkey"
  FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Privilegios (igual que memberships). Sin RLS: no se habilita ni se crea política.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "invitations" TO t4f_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_platform') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "invitations" TO t4f_platform;
  END IF;
END
$$;
