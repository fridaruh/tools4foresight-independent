-- Verificación de correo obligatoria para el registro con contraseña
-- (better-auth requireEmailVerification). Las cuentas que ya existen se marcan
-- como verificadas para no dejar fuera a nadie: la app no tiene personas externas
-- activas y las cuentas previas se crearon por magic link, invitación o a mano.
-- `users` no tiene RLS.
UPDATE "users" SET "email_verified" = true WHERE "email_verified" = false;
