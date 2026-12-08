import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";
import { magicLink } from "better-auth/plugins/magic-link";
import { prisma } from "@/lib/prisma";
import { magicLinkEmail, resetPasswordEmail, verifyEmailEmail } from "@/lib/email/templates";
import { sendEmail } from "@/lib/email/send";

// Los correos salen por src/lib/email/send.ts: instancia Resend solo al mandar
// (este archivo se evalúa en build time) y, sin RESEND_API_KEY, loguea en vez de
// mandar. Correo transaccional SOLO: magic link, recuperación, verificación de correo e invitaciones.

// Signup abierto: verificar el magic link (o registrarse con contraseña) de un
// email desconocido crea la cuenta con role "user". Desde la Fase 1 de
// Organizaciones eso crea solo a la PERSONA, sin banco: el banco es de una
// organización, las organizaciones las crea la platform admin
// (src/lib/organizations.ts -> createOrganization) y una persona sin membresía
// no ve ningún banco (los guards de require-user.ts la mandan a
// NO_ORGANIZATION_PATH). `input: false` impide que el cliente mande `role`, así
// que nadie se auto-asigna "platform_admin".
//
// Organizaciones: tablas Prisma propias, NO el plugin `organization` de
// better-auth — la justificación está en la cabecera de src/lib/organizations.ts.
const MAGIC_LINK_EXPIRY_MINUTES = 10;
/** "¿Olvidaste tu contraseña?" (/recuperar -> correo -> /restablecer): una hora. */
const RESET_PASSWORD_EXPIRY_MINUTES = 60;
/** Verificación de correo del registro con contraseña: 24 horas. */
const VERIFY_EMAIL_EXPIRY_HOURS = 24;

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  secret: process.env.AUTH_SECRET,
  // Registro con contraseña además del magic link:
  // el hash vive en accounts.password, columna que better-auth ya pedía. El
  // signup sigue abierto igual que con el magic link; el rol lo fija el
  // additionalField de abajo (input: false), así que nadie se auto-asigna admin.
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    // Sin correo verificado NO hay sesión por contraseña: sign-in/email responde 403
    // EMAIL_NOT_VERIFIED y sign-up/email no abre sesión (y responde igual exista o
    // no el email). Cierra el hueco de registrar con contraseña el correo de otra
    // persona. Magic link y recuperación de contraseña ya prueban posesión del
    // inbox y marcan `emailVerified` (ver abajo). Sin RESEND_API_KEY el correo no
    // sale (se loguea): en local hay que marcar `email_verified = true` a mano.
    requireEmailVerification: true,
    // Recuperación: POST /api/auth/request-password-reset manda el correo (misma
    // respuesta exista o no la cuenta) y el enlace pasa por
    // /api/auth/reset-password/:token -> /restablecer?token=… Sirve también para
    // quien entró solo con magic link: si no hay credencial, better-auth la crea.
    resetPasswordTokenExpiresIn: RESET_PASSWORD_EXPIRY_MINUTES * 60,
    // Cambiar la contraseña por correo cierra TODAS las sesiones: si alguien más
    // tenía una (o había creado la cuenta con este email sin verificarlo), queda fuera.
    revokeSessionsOnPasswordReset: true,
    async sendResetPassword({ user, url }) {
      const { subject, html, text } = resetPasswordEmail({
        url,
        expiresInMinutes: RESET_PASSWORD_EXPIRY_MINUTES,
      });
      await sendEmail({ to: user.email, subject, html, text });
    },
    // Abrir el enlace del correo prueba que el inbox es suyo.
    async onPasswordReset({ user }) {
      await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    },
  },
  emailVerification: {
    // El registro manda el correo solo; el reenvío es POST /api/auth/send-verification-email
    // (con freno en [...all]/route.ts). El enlace pasa por /api/auth/verify-email, marca
    // el correo y abre sesión (autoSignIn) antes de redirigir al callbackURL.
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    expiresIn: VERIFY_EMAIL_EXPIRY_HOURS * 60 * 60,
    async sendVerificationEmail({ user, url }) {
      const { subject, html, text } = verifyEmailEmail({
        url,
        expiresInHours: VERIFY_EMAIL_EXPIRY_HOURS,
      });
      await sendEmail({ to: user.email, subject, html, text });
    },
  },
  user: {
    // El cambio de email de /perfil NO usa el endpoint changeEmail de
    // better-auth: para cuentas con email verificado (magic link) exigiría un
    // flujo de verificación que no existe aquí. Se actualiza directo en la DB
    // (ver /api/perfil), con chequeo de unicidad propio.
    additionalFields: {
      role: {
        type: "string",
        required: true,
        defaultValue: "user",
        input: false,
      },
    },
  },
  plugins: [
    magicLink({
      disableSignUp: false,
      expiresIn: MAGIC_LINK_EXPIRY_MINUTES * 60,
      async sendMagicLink({ email, url }) {
        // Solo decide el copy del correo (entrar vs crear cuenta); la respuesta
        // HTTP del formulario sigue siendo identica exista o no la cuenta.
        const existing = await prisma.user.findUnique({
          where: { email },
          select: { id: true, emailVerified: true },
        });
        // Pre-secuestro: si alguien registró con contraseña un correo que NO es suyo
        // (cuenta sin verificar) y la dueña real entra después por magic link, el
        // enlace marcaría el correo como verificado dejando viva la contraseña del
        // intruso. Una cuenta sin verificar no puede tener sesión por contraseña, así
        // que descartar su credencial y sesiones no le quita nada a nadie; la persona
        // legítima elige contraseña por /recuperar si la quiere.
        if (existing && !existing.emailVerified) {
          await prisma.account.deleteMany({ where: { userId: existing.id, providerId: "credential" } });
          await prisma.session.deleteMany({ where: { userId: existing.id } });
        }
        const { subject, html, text } = magicLinkEmail({
          url,
          isNewAccount: existing === null,
          expiresInMinutes: MAGIC_LINK_EXPIRY_MINUTES,
        });
        await sendEmail({ to: email, subject, html, text });
      },
    }),
    nextCookies(),
  ],
});
