-- Facturación por organización (Fase 5: suscripción).
--
-- La suscripción es de la ORGANIZACIÓN y la paga su org_admin; incluye los tokens.
-- Dos modos (`organizations.billing`): 'stripe' (Checkout + Customer Portal + webhook)
-- o 'manual' (se factura por fuera; la platform admin marca estado y "pagado hasta").
--
-- Agrega a `organizations` (SIN RLS, ver CLAUDE.md §1: todo acceso lleva id/orgId en el where):
--   billing_status         active|trialing|past_due|canceled|manual_active|manual_expired
--   stripe_customer_id     UNIQUE (un customer de Stripe pertenece a una sola org)
--   stripe_subscription_id
--   current_period_end     modo stripe: fin del periodo/prueba en curso
--   cancel_at_period_end   modo stripe: cancelación programada
--   paid_until             modo manual: "pagado hasta"
--   billing_event_at       `created` del último evento de Stripe aplicado
-- y crea `stripe_events(id, type, processed_at)`: idempotencia del webhook. Es tabla de
-- PLATAFORMA sin RLS (el webhook corre sin sesión ni app.owner_id; el id de evento no es
-- de ningún tenant). Los GRANT a t4f_app / t4f_platform llegan por ALTER DEFAULT
-- PRIVILEGES (migraciones rls e isolation_hardening); abajo se COMPRUEBAN.
--
-- Sin bloqueo de acceso: esto solo registra el estado. `orgBillingState()`
-- (src/lib/billing/state.ts) queda listo para usarse de gate cuando se decida.
--
-- Backfill: toda organización existente queda billing='manual', manual_active, sin fecha
-- (cobertura sin vencimiento hasta que la platform admin diga otra cosa).
--
-- Rol: el dueño (DIRECT_URL).

ALTER TABLE "organizations"
  ADD COLUMN "billing_status"          TEXT         NOT NULL DEFAULT 'manual_active',
  ADD COLUMN "stripe_customer_id"      TEXT,
  ADD COLUMN "stripe_subscription_id"  TEXT,
  ADD COLUMN "current_period_end"      TIMESTAMP(3),
  ADD COLUMN "cancel_at_period_end"    BOOLEAN      NOT NULL DEFAULT false,
  ADD COLUMN "paid_until"              TIMESTAMP(3),
  ADD COLUMN "billing_event_at"        TIMESTAMP(3);

ALTER TABLE "organizations"
  ADD CONSTRAINT "organizations_billing_status_check"
  CHECK ("billing_status" IN ('active','trialing','past_due','canceled','manual_active','manual_expired'));

CREATE UNIQUE INDEX "organizations_stripe_customer_id_key" ON "organizations" ("stripe_customer_id");

UPDATE "organizations" SET "billing" = 'manual', "billing_status" = 'manual_active';

CREATE TABLE "stripe_events" (
  "id"           TEXT         NOT NULL,
  "type"         TEXT         NOT NULL,
  "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stripe_events_pkey" PRIMARY KEY ("id")
);

-- Verificación: sin RLS (es de plataforma) y con permisos para los dos roles de la app.
DO $$
DECLARE
  rls boolean;
BEGIN
  SELECT relrowsecurity INTO rls FROM pg_class WHERE oid = 'public.stripe_events'::regclass;
  IF rls THEN
    RAISE EXCEPTION 'stripe_events no debe tener RLS (tabla de plataforma)';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_app')
     AND NOT has_table_privilege('t4f_app', 'public.stripe_events', 'INSERT') THEN
    RAISE EXCEPTION 't4f_app no tiene INSERT sobre stripe_events';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 't4f_platform')
     AND NOT has_table_privilege('t4f_platform', 'public.stripe_events', 'INSERT') THEN
    RAISE EXCEPTION 't4f_platform no tiene INSERT sobre stripe_events';
  END IF;
END $$;
