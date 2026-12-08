-- Fase 3 (parte 1): X sale por completo y `liked_items` pasa a ser `signals`.
--
-- Qué hace, en este orden:
--
--   A. Borra todo lo de X: las tablas `x_auth_tokens` e `ingestion_cursor` (con sus
--      políticas y FKs), los campos de cuota de X en `user_quotas` y el flag global
--      `x_credits_depleted` (+ su marca de dedupe de alertas). Lo histórico de
--      telemetría (`usage_events` con kind 'x_page' / provider 'x') y las filas de
--      `job_runs` con job 'ingest' SE QUEDAN: son registro de costo y de corridas.
--   B. Transforma los datos de `liked_items` al modelo de señal:
--        url      = content_url si existe y no está vacío; si no, tweet_url,
--                   con esquema y host en minúsculas (como `new URL()` en las altas
--                   nuevas; path, query y usuario no se tocan)
--        domain   = host de url, en minúsculas y sin `www.`
--        notes    = tweet_text, SOLO para source 'x_like' (en las manuales
--                   tweet_text es la URL misma: no aporta nada)
--        added_at = coalesce(liked_at, detected_at, created_at), leído como UTC
--        source   = 'single' para todas (single | list | csv desde ahora)
--      y FALLA (RAISE EXCEPTION) si hay URLs vacías, hosts no derivables o
--      duplicados (owner_id, url). No fusiona nada: decidir qué señal sobrevive a
--      un duplicado no es trabajo de una migración.
--   C. Renombra columnas (content_* -> title/description/image_url/
--      article_published_at), borra las columnas de X y renombra la tabla a
--      `signals`. `liked_item_custom_fields` pasa a `signal_custom_fields` y su
--      `liked_item_id` a `signal_id`.
--   D. Pone los nombres de índices y constraints que espera Prisma
--      (`signals_*`, `signal_custom_fields_*`), crea los nuevos
--      (unique (owner_id, url), (owner_id, added_at DESC), FK added_by_user_id).
--   E. Re-afirma RLS, políticas y GRANTs en las dos tablas renombradas y verifica
--      el resultado antes del COMMIT.
--
-- Qué sobrevive a un RENAME en Postgres y qué no (por qué la sección E):
--   - `ALTER TABLE … RENAME TO` y `RENAME COLUMN` NO tocan el OID de la tabla ni
--     el attnum de las columnas. Todo lo que cuelga de ellos sobrevive intacto:
--     índices, PK/UNIQUE, FKs entrantes y salientes (semantic_links ->
--     signals(owner_id, id) incluida), políticas de RLS (sus expresiones guardan
--     la columna por número), los flags ENABLE/FORCE ROW LEVEL SECURITY y los
--     GRANT (la ACL vive en pg_class).
--   - Lo que NO cambia solo son los NOMBRES de índices y constraints: seguirían
--     diciendo `liked_items_pkey`, `liked_item_custom_fields_liked_item_id_…`, y
--     Prisma los vería como drift. Eso se arregla en D.
--   - Aun así, en E se vuelven a escribir políticas, flags de RLS y GRANTs (todo
--     idempotente) y después se COMPRUEBAN contra el catálogo: si algo no quedó
--     como debe, la migración falla y no se aplica nada.
--
-- Rol que debe correrla: el dueño (neondb_owner, por DIRECT_URL), con BYPASSRLS.
-- Con un rol sin BYPASSRLS el UPDATE de datos y la detección de duplicados verían
-- CERO filas (no hay app.owner_id) y pasarían "en verde" sin haber mirado nada.
--
-- Atómica: BEGIN/COMMIT explícitos (Prisma manda el script entero como un solo
-- query multi-statement). Si algo falla, no queda nada a medias.

BEGIN;

-- RENAME / DROP COLUMN / DROP POLICY toman ACCESS EXCLUSIVE en signals y en las
-- tablas tocadas. Si una transacción larga de la app (el job de grafo llega a
-- 120 s) tiene alguna, mejor fallar rápido y reintentar que dejar en cola a todas
-- las requests que lleguen detrás.
SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------
-- 0. Precondiciones
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolbypassrls OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'signals debe correrla el rol dueño (neondb_owner, DIRECT_URL), con BYPASSRLS; current_user = %',
      current_user;
  END IF;

  IF to_regclass('public.liked_items') IS NULL THEN
    RAISE EXCEPTION 'signals: no existe la tabla liked_items (¿la migración ya se aplicó a mano?)';
  END IF;
  IF to_regclass('public.signals') IS NOT NULL THEN
    RAISE EXCEPTION 'signals: ya existe una tabla signals; revisar a mano antes de migrar';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- A. Fuera X
-- ---------------------------------------------------------------------------
-- DROP TABLE se lleva sus índices, FKs, políticas y GRANTs. Ninguna otra tabla
-- tiene FK hacia estas dos.

DROP TABLE IF EXISTS "x_auth_tokens";
DROP TABLE IF EXISTS "ingestion_cursor";

ALTER TABLE "user_quotas"
  DROP COLUMN IF EXISTS "x_pages_per_day",
  DROP COLUMN IF EXISTS "x_backfill_pages",
  DROP COLUMN IF EXISTS "x_backfill_months",
  DROP COLUMN IF EXISTS "x_pages_used_today";

DELETE FROM "platform_flags"
WHERE "key" IN ('x_credits_depleted', 'alert:x_credits_depleted:lastSentAt');

-- ---------------------------------------------------------------------------
-- B. Datos: de like de X a señal
-- ---------------------------------------------------------------------------

ALTER TABLE "liked_items"
  ADD COLUMN "url"              TEXT,
  ADD COLUMN "domain"           TEXT,
  ADD COLUMN "added_at"         TIMESTAMPTZ(3),
  ADD COLUMN "added_by_user_id" TEXT,
  ADD COLUMN "notes"            TEXT,
  ADD COLUMN "body_text"        TEXT;

-- Un solo UPDATE: todas las expresiones leen la fila VIEJA, así que `notes` se
-- decide con el `source` anterior aunque en la misma sentencia pase a 'single'.
-- Las columnas TIMESTAMP(3) de Prisma guardan UTC sin zona: `AT TIME ZONE 'UTC'`
-- las convierte a timestamptz sin mover el instante.
UPDATE "liked_items"
SET "url"      = COALESCE(NULLIF(btrim("content_url"), ''), btrim("tweet_url")),
    "notes"    = CASE WHEN "source" = 'x_like' THEN NULLIF(btrim("tweet_text"), '') END,
    "added_at" = COALESCE("liked_at", "detected_at", "created_at") AT TIME ZONE 'UTC',
    "source"   = 'single';

-- Esquema y host en minúsculas, igual que `new URL()` en las altas nuevas
-- (`normalizeLinkUrl`, src/lib/signal-input.ts): sin esto `https://Example.com/a`
-- migrada y `https://example.com/a` agregada después serían dos señales distintas y
-- la dedupe por (owner_id, url) no las vería. SOLO esquema y host: path, query y
-- fragmento distinguen mayúsculas, y el usuario (`user@`) también se conserva. Una
-- URL sin forma `esquema://host` se queda tal cual (si además no tiene host
-- derivable, la detecta el chequeo de abajo).
UPDATE "liked_items" AS li
SET "url" = lower(x.m[1]) || COALESCE(x.m[2], '') || lower(x.m[3]) || x.m[4]
FROM (
  SELECT "id", regexp_match("url", '^([A-Za-z][A-Za-z0-9+.-]*://)([^/?#@]*@)?([^/?#]*)(.*)$') AS m
  FROM "liked_items"
) AS x
WHERE x."id" = li."id" AND x.m IS NOT NULL;

-- Host en minúsculas, sin usuario/puerto y sin `www.` (mismo criterio que
-- `domainOf()` en src/lib/signal-input.ts).
UPDATE "liked_items"
SET "domain" = regexp_replace(
  substring(lower("url") from '^[a-z][a-z0-9+.-]*://(?:[^/?#@]*@)?([^/?#:]+)'),
  '^www\.', '');

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(format('%s (owner %s): %L', id, owner_id, url), E'\n  ')
  INTO bad
  FROM (
    SELECT id, owner_id, url FROM "liked_items"
    WHERE "url" IS NULL OR "url" = '' OR "domain" IS NULL OR "domain" = ''
    LIMIT 50
  ) b;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'signals: hay señales sin URL o con un host que no se puede derivar; corregirlas a mano antes de migrar:%', E'\n  ' || bad;
  END IF;

  -- Antes del UNIQUE y DESPUÉS de normalizar el host: un duplicado (owner_id, url)
  -- —incluidos los que solo difieren en mayúsculas del host— hace FALLAR la
  -- migración. No se fusiona ni se borra nada en silencio.
  SELECT string_agg(format('owner %s, %s señales con %L', owner_id, n, url), E'\n  ')
  INTO bad
  FROM (
    SELECT owner_id, url, count(*) AS n FROM "liked_items"
    GROUP BY owner_id, url HAVING count(*) > 1
    ORDER BY count(*) DESC
    LIMIT 50
  ) d;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'signals: hay URLs duplicadas dentro de una misma organización; resolverlas a mano antes de migrar:%', E'\n  ' || bad
      -- La migración entera se revierte, así que la pista consulta la tabla vieja
      -- con las mismas expresiones que calculan y normalizan `url` arriba.
      USING HINT = 'SELECT owner_id, COALESCE(lower(m[1]) || COALESCE(m[2], '''') || lower(m[3]) || m[4], raw) AS url, array_agg(id) FROM (SELECT id, owner_id, raw, regexp_match(raw, ''^([A-Za-z][A-Za-z0-9+.-]*://)([^/?#@]*@)?([^/?#]*)(.*)$'') AS m FROM (SELECT id, owner_id, COALESCE(NULLIF(btrim(content_url), ''''), btrim(tweet_url)) AS raw FROM liked_items) r) n GROUP BY 1, 2 HAVING count(*) > 1;';
  END IF;
END
$$;

ALTER TABLE "liked_items" ALTER COLUMN "url" SET NOT NULL;
ALTER TABLE "liked_items" ALTER COLUMN "domain" SET NOT NULL;
ALTER TABLE "liked_items" ALTER COLUMN "added_at" SET NOT NULL;
ALTER TABLE "liked_items" ALTER COLUMN "added_at" SET DEFAULT CURRENT_TIMESTAMP;
-- El default viejo era 'x_like'. Desde ahora el camino de entrada es explícito.
ALTER TABLE "liked_items" ALTER COLUMN "source" DROP DEFAULT;

-- ---------------------------------------------------------------------------
-- C. Columnas y tablas
-- ---------------------------------------------------------------------------

ALTER TABLE "liked_items" RENAME COLUMN "content_title"        TO "title";
ALTER TABLE "liked_items" RENAME COLUMN "content_description"  TO "description";
ALTER TABLE "liked_items" RENAME COLUMN "content_image_url"    TO "image_url";
-- `published_at` ya existe y es OTRA cosa (cuándo se publicó en el banco); la
-- fecha del artículo pasa a `article_published_at` para que no haya ambigüedad.
ALTER TABLE "liked_items" RENAME COLUMN "content_published_at" TO "article_published_at";

-- Se llevan consigo `liked_items_owner_id_tweet_id_key` y
-- `liked_items_owner_id_liked_at_idx`.
ALTER TABLE "liked_items"
  DROP COLUMN "tweet_id",
  DROP COLUMN "tweet_text",
  DROP COLUMN "tweet_url",
  DROP COLUMN "author_handle",
  DROP COLUMN "author_name",
  DROP COLUMN "media_urls",
  DROP COLUMN "tweet_created_at",
  DROP COLUMN "detected_at",
  DROP COLUMN "liked_at",
  DROP COLUMN "liked_at_source",
  DROP COLUMN "like_rank",
  DROP COLUMN "content_url";

ALTER TABLE "liked_items" RENAME TO "signals";

ALTER TABLE "liked_item_custom_fields" RENAME COLUMN "liked_item_id" TO "signal_id";
ALTER TABLE "liked_item_custom_fields" RENAME TO "signal_custom_fields";

ALTER TABLE "signals" DROP CONSTRAINT IF EXISTS "signals_source_check";
ALTER TABLE "signals" ADD CONSTRAINT "signals_source_check"
  CHECK ("source" IN ('single', 'list', 'csv'));

-- ---------------------------------------------------------------------------
-- D. Nombres de índices y constraints (convención de Prisma)
-- ---------------------------------------------------------------------------
-- Genérico a propósito: renombra TODO lo que siga con el prefijo viejo (PK,
-- UNIQUE, FKs, índices sueltos y, en PG18, los NOT NULL con nombre), así que un
-- índice creado a mano que no conozcamos tampoco queda con nombre viejo.
--   liked_items_<resto>                -> signals_<resto>
--   liked_item_custom_fields_<resto>   -> signal_custom_fields_<resto>
--   …y dentro de <resto>, liked_item_id -> signal_id
-- Primero los constraints (renombrar un PK/UNIQUE renombra su índice), después
-- los índices que no respaldan ningún constraint.

DO $$
DECLARE
  r record;
  new_name text;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, c.conname::text AS name
    FROM pg_constraint c
    WHERE c.conrelid IN ('public.signals'::regclass, 'public.signal_custom_fields'::regclass)
      AND (c.conname LIKE 'liked\_items\_%' OR c.conname LIKE 'liked\_item\_custom\_fields\_%')
  LOOP
    new_name := replace(
      regexp_replace(r.name, '^liked_item_custom_fields_|^liked_items_', ''),
      'liked_item_id', 'signal_id');
    new_name := CASE WHEN r.name LIKE 'liked\_items\_%' THEN 'signals_' ELSE 'signal_custom_fields_' END || new_name;
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', r.tbl, r.name, new_name);
  END LOOP;

  FOR r IN
    SELECT i.indexrelid::regclass::text AS name, ic.relname::text AS bare
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    WHERE i.indrelid IN ('public.signals'::regclass, 'public.signal_custom_fields'::regclass)
      AND (ic.relname LIKE 'liked\_items\_%' OR ic.relname LIKE 'liked\_item\_custom\_fields\_%')
  LOOP
    new_name := replace(
      regexp_replace(r.bare, '^liked_item_custom_fields_|^liked_items_', ''),
      'liked_item_id', 'signal_id');
    new_name := CASE WHEN r.bare LIKE 'liked\_items\_%' THEN 'signals_' ELSE 'signal_custom_fields_' END || new_name;
    EXECUTE format('ALTER INDEX %I RENAME TO %I', r.bare, new_name);
  END LOOP;
END
$$;

-- Identidad de la señal dentro de la organización.
CREATE UNIQUE INDEX "signals_owner_id_url_key" ON "signals"("owner_id", "url");
-- Reemplaza a liked_items_owner_id_liked_at_idx: la UI ordena por addedAt.
CREATE INDEX "signals_owner_id_added_at_idx" ON "signals"("owner_id", "added_at" DESC);
-- Para que borrar una persona (ON DELETE SET NULL) no recorra signals entera.
CREATE INDEX "signals_added_by_user_id_idx" ON "signals"("added_by_user_id");

-- `users` NO es tabla de tenant: FK simple. Borrar a la persona no borra la
-- señal (es de la organización): solo pierde la atribución.
ALTER TABLE "signals" ADD CONSTRAINT "signals_added_by_user_id_fkey"
  FOREIGN KEY ("added_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- E. RLS, políticas y GRANTs (re-afirmados; ver cabecera)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['signals', 'signal_custom_fields'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING ("owner_id" = current_setting(''app.owner_id'', true))
         WITH CHECK ("owner_id" = current_setting(''app.owner_id'', true))',
      t);

    EXECUTE format('DROP POLICY IF EXISTS platform_bypass ON %I', t);
    EXECUTE format(
      'CREATE POLICY platform_bypass ON %I FOR ALL TO t4f_platform
         USING (true) WITH CHECK (true)',
      t);

    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO t4f_platform', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO t4f_app', t);
    END IF;
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- F. Verificación (si algo no quedó, nada se aplica)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  t text;
  priv text;
  r record;
  problems text := '';
BEGIN
  IF to_regclass('public.x_auth_tokens') IS NOT NULL OR to_regclass('public.ingestion_cursor') IS NOT NULL THEN
    problems := problems || E'\n  quedan tablas de X';
  END IF;
  IF to_regclass('public.liked_items') IS NOT NULL OR to_regclass('public.liked_item_custom_fields') IS NOT NULL THEN
    problems := problems || E'\n  quedan tablas con el nombre viejo';
  END IF;

  FOREACH t IN ARRAY ARRAY['signals', 'signal_custom_fields'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = format('public.%I', t)::regclass
                   AND relrowsecurity AND relforcerowsecurity) THEN
      problems := problems || format(E'\n  %s sin ENABLE+FORCE ROW LEVEL SECURITY', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t
                   AND policyname = 'tenant_isolation'
                   AND qual LIKE '%owner_id%app.owner_id%' AND with_check LIKE '%owner_id%app.owner_id%') THEN
      problems := problems || format(E'\n  %s sin tenant_isolation sobre owner_id', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t
                   AND policyname = 'platform_bypass' AND roles = '{t4f_platform}') THEN
      problems := problems || format(E'\n  %s sin platform_bypass TO t4f_platform', t);
    END IF;
    -- has_table_privilege con una lista separada por comas devuelve true si tiene
    -- CUALQUIERA; se pregunta privilegio por privilegio.
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF NOT has_table_privilege('t4f_platform', format('public.%I', t), priv) THEN
        problems := problems || format(E'\n  t4f_platform sin %s sobre %s', priv, t);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
         AND NOT has_table_privilege('t4f_app', format('public.%I', t), priv) THEN
        problems := problems || format(E'\n  t4f_app sin %s sobre %s', priv, t);
      END IF;
    END LOOP;
  END LOOP;

  -- Las FKs compuestas por dueño que apuntan a / salen de signals siguen ahí y
  -- con las columnas y acciones de `_isolation_hardening`.
  FOR r IN
    SELECT * FROM (VALUES
      ('signals_owner_id_cluster_id_fkey',            'signals',              'owner_id,cluster_id', 'semantic_clusters', 'n'),
      ('semantic_links_owner_id_item_a_id_fkey',      'semantic_links',       'owner_id,item_a_id',  'signals',           'c'),
      ('semantic_links_owner_id_item_b_id_fkey',      'semantic_links',       'owner_id,item_b_id',  'signals',           'c'),
      ('signal_custom_fields_owner_id_signal_id_fkey','signal_custom_fields', 'owner_id,signal_id',  'signals',           'c'),
      ('signals_owner_id_fkey',                       'signals',              'owner_id',            'organizations',     'c'),
      ('signal_custom_fields_owner_id_fkey',          'signal_custom_fields', 'owner_id',            'organizations',     'c'),
      ('signals_added_by_user_id_fkey',               'signals',              'added_by_user_id',    'users',             'n')
    ) AS v(name, tbl, cols, ref, del)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.conname = r.name
        AND c.conrelid = format('public.%I', r.tbl)::regclass
        AND c.confrelid = format('public.%I', r.ref)::regclass
        AND c.confdeltype::text = r.del
        AND (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
               FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) = r.cols
    ) THEN
      problems := problems || format(E'\n  falta o está mal la FK %s', r.name);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'signals' AND indexname = 'signals_owner_id_id_key')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'signals' AND indexname = 'signals_owner_id_url_key')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'signals' AND indexname = 'signals_pkey') THEN
    problems := problems || E'\n  faltan signals_pkey / signals_owner_id_id_key / signals_owner_id_url_key';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname LIKE 'liked\_item%')
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname LIKE 'liked\_item%') THEN
    problems := problems || E'\n  queda algún índice o constraint con prefijo liked_item';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'signals: el resultado no quedó como debe:%', problems;
  END IF;
END
$$;

COMMIT;
