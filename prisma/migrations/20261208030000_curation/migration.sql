-- Curaduría automática con Jev (TypeSafe AI): la IA decide publicar o descartar.
--
-- Agrega a `signals`:
--   curation_source  TEXT        NULL | 'jev' | 'manual' (CHECK abajo). Quién tomó la
--                                última decisión. 'manual' gana: Jev nunca reevalúa.
--   discarded_at     TIMESTAMPTZ cuándo se descartó (Jev o a mano).
--   curated_at       TIMESTAMPTZ cuándo se tomó la última decisión.
--   curation_detail  JSONB       respuesta de Jev (choice, confidence, score, scores, model).
-- e índice (owner_id, discarded_at) para "descartadas en el mes" (telemetry-report.ts).
--
-- RLS y GRANTs NO se tocan, y no hace falta:
--   - Las políticas `tenant_isolation` / `platform_bypass` de signals son por FILA
--     (owner_id = app.owner_id); no enumeran columnas, así que cubren las nuevas.
--   - Los GRANT de t4f_app y t4f_platform son a nivel de TABLA (SELECT/INSERT/
--     UPDATE/DELETE ON signals), no por columna: incluyen las columnas nuevas.
--   - ADD COLUMN no cambia el OID de la tabla ni los flags ENABLE/FORCE RLS.
--   La sección final lo COMPRUEBA contra el catálogo y aborta si algo no quedó.
--
-- Backfill: lo que hoy está publicado o descartado fue decisión humana (de Frida),
-- así que queda curation_source = 'manual' y Jev no lo reevalúa. curated_at =
-- published_at en las publicadas. discarded_at queda NULL en los descartes viejos:
-- no hay fecha real que recuperar (updated_at se movió con las migraciones de Fase 3)
-- y una fecha inventada contaminaría "descartadas en el mes".
-- Las pendientes no descartadas quedan con curation_source NULL: Jev las evalúa en
-- la siguiente corrida de `curate` / `analyze` si ya tienen categoría, impacto y
-- "por qué importa".
--
-- Rol: el dueño (neondb_owner, DIRECT_URL), con BYPASSRLS. Con t4f_app el UPDATE
-- del backfill vería CERO filas (no hay app.owner_id) y pasaría "en verde".

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolbypassrls OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'curation debe correrla el rol dueño (neondb_owner, DIRECT_URL), con BYPASSRLS; current_user = %',
      current_user;
  END IF;
END
$$;

ALTER TABLE "signals"
  ADD COLUMN "curation_source" TEXT,
  ADD COLUMN "discarded_at"    TIMESTAMPTZ(3),
  ADD COLUMN "curated_at"      TIMESTAMPTZ(3),
  ADD COLUMN "curation_detail" JSONB;

-- Prisma no modela CHECK constraints y no los reporta como drift.
ALTER TABLE "signals"
  ADD CONSTRAINT "signals_curation_source_check"
  CHECK ("curation_source" IS NULL OR "curation_source" IN ('jev', 'manual'));

CREATE INDEX "signals_owner_id_discarded_at_idx" ON "signals"("owner_id", "discarded_at");

-- Backfill: decisiones humanas previas.
UPDATE "signals"
SET "curation_source" = 'manual',
    "curated_at" = CASE WHEN "publish_status" = 'published' THEN "published_at" ELSE NULL END
WHERE "publish_status" = 'published' OR "enrich_discarded" = true;

-- Verificación: RLS, políticas y privilegios de signals siguen como estaban.
DO $$
DECLARE
  priv text;
  problems text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.signals'::regclass
                 AND relrowsecurity AND relforcerowsecurity) THEN
    problems := problems || E'\n  signals sin ENABLE+FORCE ROW LEVEL SECURITY';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'signals'
                 AND policyname = 'tenant_isolation') THEN
    problems := problems || E'\n  signals sin política tenant_isolation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'signals'
                 AND policyname = 'platform_bypass') THEN
    problems := problems || E'\n  signals sin política platform_bypass';
  END IF;
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_platform')
       AND NOT has_table_privilege('t4f_platform', 'public.signals', priv) THEN
      problems := problems || format(E'\n  t4f_platform sin %s sobre signals', priv);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
       AND NOT has_table_privilege('t4f_app', 'public.signals', priv) THEN
      problems := problems || format(E'\n  t4f_app sin %s sobre signals', priv);
    END IF;
  END LOOP;
  -- Privilegio por COLUMNA (lo que de verdad usa la app sobre las columnas nuevas).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
     AND NOT has_column_privilege('t4f_app', 'public.signals', 'curation_source', 'UPDATE') THEN
    problems := problems || E'\n  t4f_app sin UPDATE sobre signals.curation_source';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'curation: verificación falló:%', problems;
  END IF;
END
$$;

COMMIT;
