-- Endurecimiento del aislamiento por tenant (después de la Fase 1 "Organizaciones").
--
-- Tres cambios, en este orden:
--
--   A. Borra las señales cuyo enlace es un PDF (decisión de producto) y marca el
--      grafo de las orgs afectadas como sucio. Va PRIMERO: así las FKs nuevas se
--      validan sobre el banco ya limpio.
--   B. FKs compuestas por dueño. Hasta ahora una FK interna del banco (p. ej.
--      semantic_links.item_a_id -> liked_items.id) solo exigía que la fila
--      referenciada EXISTIERA, no que fuera de la misma organización: Postgres
--      valida las FKs sin pasar por RLS, así que una referencia cruzada entre
--      tenants era perfectamente insertable (y, al borrar una org, la cascada
--      podía cruzar de banco). Ahora cada FK interna es
--          (owner_id, <col>) REFERENCES <tabla>(owner_id, id)
--      con un UNIQUE (owner_id, id) en la tabla referenciada.
--   C. Cierra `app.bypass_rls`. Cualquier SQL que corriera como t4f_app podía
--      hacer `set_config('app.bypass_rls','on',true)` —incluso desde dentro de un
--      SELECT inyectado— y las políticas lo aceptaban. Ahora las políticas ya no
--      miran ese GUC; el acceso de plataforma es un ROL aparte (`t4f_platform`) con
--      su propia credencial (PLATFORM_DATABASE_URL) y una política explícita
--      `platform_bypass ... TO t4f_platform`. t4f_app NO es miembro de
--      t4f_platform: no puede hacer SET ROLE hacia él. Ver src/lib/tenant-db.ts.
--
-- Rol que debe correrla: el dueño (neondb_owner, por DIRECT_URL). Necesita
-- BYPASSRLS (para ver y borrar las señales PDF de todos los tenants) y CREATEROLE
-- (para crear `t4f_platform`). La migración lo comprueba y falla si no.
--
-- Requiere Postgres 16+: `ON DELETE SET NULL (col)` es de PG15 y
-- `GRANT ... WITH INHERIT FALSE` de PG16. Neon corre PG16/17. Se comprueba abajo.
--
-- Atómica: BEGIN/COMMIT explícitos (Prisma manda el script entero en un solo
-- query multi-statement). Si algo falla —incluida la detección de referencias
-- cruzadas—, no queda nada a medias: tampoco el borrado de PDFs.

BEGIN;

-- Toma locks fuertes (DROP/CREATE POLICY = ACCESS EXCLUSIVE en las 16 tablas de
-- tenant, ADD FOREIGN KEY, CREATE INDEX) y los retiene hasta el COMMIT. Si una
-- transacción larga de la app (el job de grafo llega a 120 s) tiene alguna de esas
-- tablas, mejor fallar rápido y reintentar que quedar en cola bloqueando a todas
-- las requests que lleguen detrás.
SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------
-- 0. Precondiciones
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION 'isolation_hardening requiere Postgres 16+ (ON DELETE SET NULL (col), GRANT ... WITH INHERIT FALSE); este servidor es %',
      current_setting('server_version');
  END IF;

  -- Con un rol sin BYPASSRLS el DELETE de PDFs y la detección de referencias
  -- cruzadas verían CERO filas (no hay app.owner_id) y pasarían "en verde" sin
  -- haber mirado nada. Mejor fallar.
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolbypassrls OR rolsuper)
  ) THEN
    RAISE EXCEPTION 'isolation_hardening debe correrla el rol dueño (neondb_owner, DIRECT_URL), con BYPASSRLS; current_user = %',
      current_user;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- A. Señales con PDF: fuera del banco
-- ---------------------------------------------------------------------------
-- Criterio: `content_url` o `tweet_url` termina en .pdf (antes de ?/#) o lleva
-- `format=pdf` en la query. Al momento de escribir esto: 178 de 927, todas
-- `published`, en 2 orgs.
--
-- Cascadas (FKs vigentes en este punto, ON DELETE CASCADE):
--   - semantic_links (item_a_id / item_b_id)
--   - liked_item_custom_fields (liked_item_id)
-- NO caen, a propósito: `graph_snapshot_members` (no tiene FK a liked_items: es
-- historia, ver sección B) y el `last_member_ids` de semantic_clusters (lo
-- reescribe la próxima corrida del grafo). Por eso se marca `graph_dirty_at`.

CREATE TEMP TABLE _pdf_signals ON COMMIT DROP AS
SELECT id, owner_id
FROM liked_items
WHERE content_url ~* '\.pdf($|[?#])'
   OR content_url ~* '[?&]format=pdf'
   OR tweet_url   ~* '\.pdf($|[?#])'
   OR tweet_url   ~* '[?&]format=pdf';

UPDATE user_quotas q
SET graph_dirty_at = now()
WHERE q.owner_id IN (SELECT DISTINCT owner_id FROM _pdf_signals);

DO $$
DECLARE
  n_items int;
  n_orgs  int;
BEGIN
  SELECT count(*), count(DISTINCT owner_id) INTO n_items, n_orgs FROM _pdf_signals;
  DELETE FROM liked_items li USING _pdf_signals p WHERE li.id = p.id;
  RAISE NOTICE 'isolation_hardening: % señales con PDF borradas en % organizaciones (grafo marcado sucio)', n_items, n_orgs;
END
$$;

-- ---------------------------------------------------------------------------
-- B. FKs compuestas por dueño
-- ---------------------------------------------------------------------------
--
-- Referencias internas del banco que pasan a exigir "misma organización":
--
--   hijo.columna                         -> padre               ON DELETE
--   liked_items.cluster_id               -> semantic_clusters   SET NULL (cluster_id)
--   semantic_links.item_a_id             -> liked_items         CASCADE
--   semantic_links.item_b_id             -> liked_items         CASCADE
--   semantic_clusters.macro_cluster_id   -> macro_clusters      SET NULL (macro_cluster_id)
--   graph_snapshot_clusters.snapshot_id  -> graph_snapshots     CASCADE
--   graph_snapshot_clusters.cluster_id   -> semantic_clusters   CASCADE
--   graph_snapshot_members.snapshot_id   -> graph_snapshots     CASCADE
--   liked_item_custom_fields.liked_item_id -> liked_items       CASCADE
--
-- `SET NULL (col)` (PG15+) anula SOLO esa columna. Un `SET NULL` a secas sobre una
-- FK compuesta anularía también owner_id (NOT NULL) y el borrado del padre
-- fallaría; justo lo que pasaría con macro_clusters, que el grafo borra y
-- recrea en cada corrida.
--
-- Sin FK, a propósito:
--   - graph_snapshot_members.item_id / cluster_id: un snapshot es una FOTO
--     histórica. Si la señal se borra, la fila de la foto se conserva (el endpoint
--     de snapshots ya cruza contra liked_items para saber si existe HOY). Una FK
--     con CASCADE reescribiría la historia y SET NULL rompería la PK
--     (snapshot_id, item_id). Lo que sí queda garantizado es que la fila es del
--     mismo dueño que su snapshot.
--   - liked_item_custom_fields.field_key -> custom_field_definitions: hoy no hay
--     FK (la relación es por clave de texto) y esta migración no la inventa.
--   - liked_items.category -> categories.name: ídem (texto libre por diseño).
--
-- ON UPDATE CASCADE se conserva como estaba (convención de Prisma).

-- B.1 Detectar referencias cruzadas que YA existan. Si hay alguna, la migración
-- FALLA y no toca nada: borrar en silencio datos de un tenant por un bug de otro
-- no es una decisión que deba tomar una migración.
DO $$
DECLARE
  r record;
  n int;
  report text := '';
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('liked_items',              'cluster_id',       'semantic_clusters'),
      ('semantic_links',           'item_a_id',        'liked_items'),
      ('semantic_links',           'item_b_id',        'liked_items'),
      ('semantic_clusters',        'macro_cluster_id', 'macro_clusters'),
      ('graph_snapshot_clusters',  'snapshot_id',      'graph_snapshots'),
      ('graph_snapshot_clusters',  'cluster_id',       'semantic_clusters'),
      ('graph_snapshot_members',   'snapshot_id',      'graph_snapshots'),
      ('liked_item_custom_fields', 'liked_item_id',    'liked_items')
    ) AS v(child, col, parent)
  LOOP
    -- La referencia existe (la FK vieja lo garantiza) pero el padre es de otra
    -- organización. También cuenta una referencia colgante, por si alguna FK vieja
    -- se hubiera creado NOT VALID o desactivado a mano.
    EXECUTE format(
      'SELECT count(*) FROM %I c
         LEFT JOIN %I p ON p.id = c.%I
        WHERE c.%I IS NOT NULL
          AND (p.id IS NULL OR p.owner_id IS DISTINCT FROM c.owner_id)',
      r.child, r.parent, r.col, r.col)
    INTO n;
    IF n > 0 THEN
      report := report || format(E'\n  %s.%s -> %s: %s fila(s)', r.child, r.col, r.parent, n);
    END IF;
  END LOOP;

  IF report <> '' THEN
    RAISE EXCEPTION 'isolation_hardening: hay referencias entre organizaciones distintas (o colgantes); revisarlas a mano antes de migrar:%', report
      USING HINT = 'Ej.: SELECT c.* FROM semantic_links c JOIN liked_items p ON p.id = c.item_a_id WHERE p.owner_id <> c.owner_id;';
  END IF;
END
$$;

-- B.2 UNIQUE (owner_id, id) en cada tabla referenciada. Redundante como unicidad
-- (id ya es PK); existe para que una FK pueda apuntar a (owner_id, id). Nombres =
-- convención de Prisma para @@unique([ownerId, id]).
CREATE UNIQUE INDEX IF NOT EXISTS "liked_items_owner_id_id_key"       ON "liked_items"("owner_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "semantic_clusters_owner_id_id_key" ON "semantic_clusters"("owner_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "macro_clusters_owner_id_id_key"    ON "macro_clusters"("owner_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "graph_snapshots_owner_id_id_key"   ON "graph_snapshots"("owner_id", "id");

-- B.3 Reemplazar las FKs de una columna por las compuestas. Nombres viejos
-- (<tabla>_<col>_fkey) y nuevos (<tabla>_owner_id_<col>_fkey) son los de Prisma.
-- DROP ... IF EXISTS en ambos para que re-ejecutar a mano no falle.

ALTER TABLE "liked_items" DROP CONSTRAINT IF EXISTS "liked_items_cluster_id_fkey";
ALTER TABLE "liked_items" DROP CONSTRAINT IF EXISTS "liked_items_owner_id_cluster_id_fkey";
ALTER TABLE "liked_items" ADD CONSTRAINT "liked_items_owner_id_cluster_id_fkey"
  FOREIGN KEY ("owner_id", "cluster_id") REFERENCES "semantic_clusters"("owner_id", "id")
  ON DELETE SET NULL ("cluster_id") ON UPDATE CASCADE;

ALTER TABLE "semantic_links" DROP CONSTRAINT IF EXISTS "semantic_links_item_a_id_fkey";
ALTER TABLE "semantic_links" DROP CONSTRAINT IF EXISTS "semantic_links_owner_id_item_a_id_fkey";
ALTER TABLE "semantic_links" ADD CONSTRAINT "semantic_links_owner_id_item_a_id_fkey"
  FOREIGN KEY ("owner_id", "item_a_id") REFERENCES "liked_items"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "semantic_links" DROP CONSTRAINT IF EXISTS "semantic_links_item_b_id_fkey";
ALTER TABLE "semantic_links" DROP CONSTRAINT IF EXISTS "semantic_links_owner_id_item_b_id_fkey";
ALTER TABLE "semantic_links" ADD CONSTRAINT "semantic_links_owner_id_item_b_id_fkey"
  FOREIGN KEY ("owner_id", "item_b_id") REFERENCES "liked_items"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "semantic_clusters" DROP CONSTRAINT IF EXISTS "semantic_clusters_macro_cluster_id_fkey";
ALTER TABLE "semantic_clusters" DROP CONSTRAINT IF EXISTS "semantic_clusters_owner_id_macro_cluster_id_fkey";
ALTER TABLE "semantic_clusters" ADD CONSTRAINT "semantic_clusters_owner_id_macro_cluster_id_fkey"
  FOREIGN KEY ("owner_id", "macro_cluster_id") REFERENCES "macro_clusters"("owner_id", "id")
  ON DELETE SET NULL ("macro_cluster_id") ON UPDATE CASCADE;

ALTER TABLE "graph_snapshot_clusters" DROP CONSTRAINT IF EXISTS "graph_snapshot_clusters_snapshot_id_fkey";
ALTER TABLE "graph_snapshot_clusters" DROP CONSTRAINT IF EXISTS "graph_snapshot_clusters_owner_id_snapshot_id_fkey";
ALTER TABLE "graph_snapshot_clusters" ADD CONSTRAINT "graph_snapshot_clusters_owner_id_snapshot_id_fkey"
  FOREIGN KEY ("owner_id", "snapshot_id") REFERENCES "graph_snapshots"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "graph_snapshot_clusters" DROP CONSTRAINT IF EXISTS "graph_snapshot_clusters_cluster_id_fkey";
ALTER TABLE "graph_snapshot_clusters" DROP CONSTRAINT IF EXISTS "graph_snapshot_clusters_owner_id_cluster_id_fkey";
ALTER TABLE "graph_snapshot_clusters" ADD CONSTRAINT "graph_snapshot_clusters_owner_id_cluster_id_fkey"
  FOREIGN KEY ("owner_id", "cluster_id") REFERENCES "semantic_clusters"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "graph_snapshot_members" DROP CONSTRAINT IF EXISTS "graph_snapshot_members_snapshot_id_fkey";
ALTER TABLE "graph_snapshot_members" DROP CONSTRAINT IF EXISTS "graph_snapshot_members_owner_id_snapshot_id_fkey";
ALTER TABLE "graph_snapshot_members" ADD CONSTRAINT "graph_snapshot_members_owner_id_snapshot_id_fkey"
  FOREIGN KEY ("owner_id", "snapshot_id") REFERENCES "graph_snapshots"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "liked_item_custom_fields" DROP CONSTRAINT IF EXISTS "liked_item_custom_fields_liked_item_id_fkey";
ALTER TABLE "liked_item_custom_fields" DROP CONSTRAINT IF EXISTS "liked_item_custom_fields_owner_id_liked_item_id_fkey";
ALTER TABLE "liked_item_custom_fields" ADD CONSTRAINT "liked_item_custom_fields_owner_id_liked_item_id_fkey"
  FOREIGN KEY ("owner_id", "liked_item_id") REFERENCES "liked_items"("owner_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Índices del lado hijo: no hacen falta nuevos. Cada FK compuesta tiene ya un
-- índice que empieza por su columna no-owner (cluster_id, item_b_id,
-- macro_cluster_id, (snapshot_id, …), (liked_item_id, …)) o por
-- (owner_id, item_a_id); el borrado del padre no recorre el hijo entero.

-- ---------------------------------------------------------------------------
-- C. Bypass de plataforma: de un GUC a un rol con credencial propia
-- ---------------------------------------------------------------------------
--
-- Antes: `... OR current_setting('app.bypass_rls', true) = 'on'` en cada política.
-- Cualquiera que ejecutara SQL como t4f_app (un raw SQL mal armado, una
-- inyección dentro de una expresión) podía fijar ese GUC con set_config() y
-- ver/escribir todos los bancos.
--
-- Ahora:
--   - la política `tenant_isolation` compara SOLO contra app.owner_id;
--   - una segunda política permisiva `platform_bypass` vale únicamente para el
--     rol `t4f_platform` (USING true / WITH CHECK true);
--   - `t4f_platform` es un rol de LOGIN aparte (contraseña la pone
--     scripts/setup-app-role.ts) y withPlatformBypass() abre SU propio pool con
--     PLATFORM_DATABASE_URL. t4f_app NO es miembro: ni SET ROLE ni
--     set_config('role', ...) le sirven.
--
-- Por qué una política explícita y no el atributo BYPASSRLS: no depende de que
-- el control plane de Neon deje crear roles BYPASSRLS, y deja escrito en
-- pg_policies exactamente qué rol ve todo. Las tablas sin RLS (users,
-- organizations, …) solo necesitan los GRANT.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_platform') THEN
    -- NOLOGIN hasta que setup-app-role.ts le ponga contraseña y LOGIN.
    CREATE ROLE t4f_platform NOLOGIN NOBYPASSRLS;
  END IF;

  -- Cinturón: si t4f_app hubiera quedado como miembro de t4f_platform (a mano),
  -- podría hacer SET ROLE y, con INHERIT, la política `TO t4f_platform` le
  -- aplicaría directamente. Se revoca.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
     AND pg_has_role('t4f_app', 't4f_platform', 'MEMBER') THEN
    REVOKE t4f_platform FROM t4f_app;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO t4f_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO t4f_platform;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO t4f_platform;
-- Tablas que creen migraciones futuras (las crea el dueño, que corre esto).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO t4f_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO t4f_platform;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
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
      -- Legado de X: la columna sigue siendo user_id, el valor es el id de la org.
      ('x_auth_tokens',            'user_id'),
      ('ingestion_cursor',         'user_id')
    ) AS v(tbl, col)
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', r.tbl);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', r.tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (%I = current_setting(''app.owner_id'', true))
         WITH CHECK (%I = current_setting(''app.owner_id'', true))',
      r.tbl, r.col, r.col);

    EXECUTE format('DROP POLICY IF EXISTS platform_bypass ON %I', r.tbl);
    EXECUTE format(
      'CREATE POLICY platform_bypass ON %I FOR ALL TO t4f_platform
         USING (true) WITH CHECK (true)',
      r.tbl);
  END LOOP;

  -- Ninguna política del schema puede seguir aceptando el GUC viejo (por si
  -- alguna tabla se creó a mano con el patrón anterior y no está en la lista).
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND (coalesce(qual, '') LIKE '%bypass_rls%' OR coalesce(with_check, '') LIKE '%bypass_rls%')
  ) THEN
    RAISE EXCEPTION 'isolation_hardening: queda alguna política que acepta app.bypass_rls: %',
      (SELECT string_agg(tablename || '.' || policyname, ', ') FROM pg_policies
        WHERE schemaname = 'public'
          AND (coalesce(qual, '') LIKE '%bypass_rls%' OR coalesce(with_check, '') LIKE '%bypass_rls%'));
  END IF;
END
$$;

COMMIT;
