-- Fase 2 "Telemetría": usage_events pasa de contador a registro de costo por llamada.
--
-- Solo agrega columnas e índices. La RLS de usage_events (migración `_rls`, política
-- por owner_id) es por FILA y no enumera columnas, así que no hay que tocarla; los
-- GRANTs de t4f_app son a nivel de tabla (SELECT/INSERT/UPDATE/DELETE), por lo que
-- tampoco cubren columnas una a una. Las columnas nuevas son nullable (salvo
-- `status`, con default) para no romper filas viejas.
-- `signal_id` y `job_run_id` SIN FK a propósito: el evento sobrevive al borrado de
-- la señal o de la corrida.

ALTER TABLE "usage_events"
  ADD COLUMN "provider"           TEXT,
  ADD COLUMN "model"              TEXT,
  ADD COLUMN "operation"          TEXT,
  ADD COLUMN "signal_id"          TEXT,
  ADD COLUMN "job_run_id"         TEXT,
  ADD COLUMN "cache_read_tokens"  INTEGER,
  ADD COLUMN "cache_write_tokens" INTEGER,
  ADD COLUMN "latency_ms"         INTEGER,
  ADD COLUMN "status"             TEXT NOT NULL DEFAULT 'ok';

-- (owner_id, created_at desc) ya existe como usage_events_owner_id_created_at_idx.
CREATE INDEX "usage_events_owner_id_signal_id_idx" ON "usage_events"("owner_id", "signal_id");
CREATE INDEX "usage_events_created_at_idx" ON "usage_events"("created_at");
