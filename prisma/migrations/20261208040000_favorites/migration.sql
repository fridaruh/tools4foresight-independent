-- Favoritos por persona: tabla `signal_favorites` (/senales/favoritos, /api/favoritos).
--
-- Qué es:
--   Una fila = "esta persona guardó esta señal del banco de su organización".
--     owner_id   organización (el tenant, como en toda tabla del banco)
--     user_id    la persona que la guardó
--     signal_id  la señal
--     created_at cuándo la guardó
--   PK (owner_id, user_id, signal_id): guardar dos veces es la misma fila.
--
-- Es TABLA DE TENANT, con lo que eso exige (CLAUDE.md §1):
--   - RLS ENABLE + FORCE, con las DOS políticas: `tenant_isolation` (owner_id =
--     app.owner_id) y `platform_bypass ... TO t4f_platform`.
--   - GRANTs a t4f_app y t4f_platform, igual que las demás.
--   - owner_id -> organizations(id) ON DELETE CASCADE (borrar la org borra el banco).
--   - FK INTERNA COMPUESTA por dueño: (owner_id, signal_id) -> signals(owner_id, id)
--     ON DELETE CASCADE. Postgres rechaza un favorito que apunte a una señal de
--     otra organización aunque el id exista (las FKs se validan sin RLS), y borrar
--     la señal se lleva sus favoritos. Destino: `signals_owner_id_id_key`.
--   - user_id -> users(id) ON DELETE CASCADE: `users` no es tabla de tenant, FK
--     simple. Borrar a la persona se lleva sus favoritos; la señal se queda.
--
-- RLS aísla ORGANIZACIONES, no personas: dentro de un mismo banco dos personas ven
-- las filas de la otra a nivel de Postgres. El aislamiento entre personas es de la
-- aplicación: todo query (src/lib/favorites.ts) lleva `user_id` de la sesión además
-- del owner. scripts/qa-favorites.ts lo verifica.
--
-- Rol que debe correrla: el dueño (neondb_owner, DIRECT_URL). No toca datos, pero
-- los GRANT y las políticas TO t4f_platform los tiene que emitir el dueño.
--
-- Atómica: BEGIN/COMMIT explícitos; la sección final COMPRUEBA el resultado contra
-- el catálogo y aborta si algo no quedó.

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolbypassrls OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'favorites debe correrla el rol dueño (neondb_owner, DIRECT_URL), con BYPASSRLS; current_user = %',
      current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_platform') THEN
    RAISE EXCEPTION 'favorites: no existe el rol t4f_platform (correr `npm run db:app-role` y la migración _isolation_hardening antes)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'signals'
                 AND indexname = 'signals_owner_id_id_key') THEN
    RAISE EXCEPTION 'favorites: falta signals_owner_id_id_key (destino de la FK compuesta)';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Tabla, índices y FKs
-- ---------------------------------------------------------------------------

CREATE TABLE "signal_favorites" (
    "owner_id"   TEXT NOT NULL,
    "user_id"    TEXT NOT NULL,
    "signal_id"  TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signal_favorites_pkey" PRIMARY KEY ("owner_id", "user_id", "signal_id")
);

-- "Mis favoritos, los más nuevos primero".
CREATE INDEX "signal_favorites_owner_id_user_id_created_at_idx"
  ON "signal_favorites"("owner_id", "user_id", "created_at" DESC);
-- Para el CASCADE desde signals (la PK empieza por user_id después de owner_id).
CREATE INDEX "signal_favorites_owner_id_signal_id_idx" ON "signal_favorites"("owner_id", "signal_id");
-- Para el CASCADE desde users.
CREATE INDEX "signal_favorites_user_id_idx" ON "signal_favorites"("user_id");

ALTER TABLE "signal_favorites" ADD CONSTRAINT "signal_favorites_owner_id_fkey"
  FOREIGN KEY ("owner_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "signal_favorites" ADD CONSTRAINT "signal_favorites_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "signal_favorites" ADD CONSTRAINT "signal_favorites_owner_id_signal_id_fkey"
  FOREIGN KEY ("owner_id", "signal_id") REFERENCES "signals"("owner_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- RLS, políticas y GRANTs (mismo patrón que _isolation_hardening / _signals)
-- ---------------------------------------------------------------------------

ALTER TABLE "signal_favorites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "signal_favorites" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "signal_favorites"
  USING ("owner_id" = current_setting('app.owner_id', true))
  WITH CHECK ("owner_id" = current_setting('app.owner_id', true));

CREATE POLICY platform_bypass ON "signal_favorites" FOR ALL TO t4f_platform
  USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON "signal_favorites" TO t4f_platform;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "signal_favorites" TO t4f_app;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Verificación (si algo no quedó, nada se aplica)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  priv text;
  r record;
  problems text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.signal_favorites'::regclass
                 AND relrowsecurity AND relforcerowsecurity) THEN
    problems := problems || E'\n  signal_favorites sin ENABLE+FORCE ROW LEVEL SECURITY';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'signal_favorites'
                 AND policyname = 'tenant_isolation'
                 AND qual LIKE '%owner_id%app.owner_id%' AND with_check LIKE '%owner_id%app.owner_id%') THEN
    problems := problems || E'\n  signal_favorites sin tenant_isolation sobre owner_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'signal_favorites'
                 AND policyname = 'platform_bypass' AND roles = '{t4f_platform}') THEN
    problems := problems || E'\n  signal_favorites sin platform_bypass TO t4f_platform';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'signal_favorites'
             AND (coalesce(qual, '') LIKE '%bypass_rls%' OR coalesce(with_check, '') LIKE '%bypass_rls%')) THEN
    problems := problems || E'\n  signal_favorites tiene una política que menciona bypass_rls';
  END IF;

  -- has_table_privilege con lista separada por comas devuelve true si tiene
  -- CUALQUIERA; se pregunta privilegio por privilegio.
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT has_table_privilege('t4f_platform', 'public.signal_favorites', priv) THEN
      problems := problems || format(E'\n  t4f_platform sin %s sobre signal_favorites', priv);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
       AND NOT has_table_privilege('t4f_app', 'public.signal_favorites', priv) THEN
      problems := problems || format(E'\n  t4f_app sin %s sobre signal_favorites', priv);
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('signal_favorites_owner_id_fkey',           'owner_id',           'organizations', 'c'),
      ('signal_favorites_user_id_fkey',            'user_id',            'users',         'c'),
      ('signal_favorites_owner_id_signal_id_fkey', 'owner_id,signal_id', 'signals',       'c')
    ) AS v(name, cols, ref, del)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.conname = r.name
        AND c.conrelid = 'public.signal_favorites'::regclass
        AND c.confrelid = format('public.%I', r.ref)::regclass
        AND c.confdeltype::text = r.del
        AND (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
               FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) = r.cols
    ) THEN
      problems := problems || format(E'\n  falta o está mal la FK %s', r.name);
    END IF;
  END LOOP;

  IF problems <> '' THEN
    RAISE EXCEPTION 'favorites: el resultado no quedó como debe:%', problems;
  END IF;
END
$$;

COMMIT;
