// Plantillas de los CUATRO correos transaccionales de la app — y no hay más: nada
// de mailing. Invitación a una organización, magic link, recuperación de
// contraseña y verificación de correo. Puras (sin imports de servidor): las prueban los tests de vitest.
import { cleanSubject, renderEmail } from "@/lib/email/layout";

export type RenderedEmail = { subject: string; html: string; text: string };

// --- Magic link ---------------------------------------------------------------

export type MagicLinkEmailInput = {
  url: string;
  // Con signup abierto el mismo correo sirve para entrar y para crear la cuenta;
  // el copy cambia según exista ya el email. Esto solo lo ve el dueño del inbox,
  // así que no rompe la anti-enumeración del formulario.
  isNewAccount: boolean;
  expiresInMinutes: number;
};

export function magicLinkEmail({ url, isNewAccount, expiresInMinutes }: MagicLinkEmailInput): RenderedEmail {
  const heading = isNewAccount ? "Crea tu cuenta" : "Entra al banco";
  const { html, text } = renderEmail({
    kicker: isNewAccount ? "alta / tools4foresight" : "acceso / tools4foresight",
    heading,
    paragraphs: [
      isNewAccount
        ? "Pediste acceso a tools4foresight con este correo. Confirma tu email con el botón y tu cuenta queda creada; sin contraseña, este enlace es tu llave."
        : "Pediste entrar a tools4foresight. Usa el botón y sigues donde te quedaste; sin contraseña, este enlace es tu llave.",
    ],
    cta: { label: isNewAccount ? "Crear mi cuenta" : "Entrar", url },
    note: `el enlace expira en ${expiresInMinutes} minutos · un solo uso`,
    footer: `Recibes este correo porque alguien pidió ${isNewAccount ? "crear una cuenta" : "un enlace de acceso"} con esta dirección. Si no fuiste tú, ignóralo: nadie entra sin este enlace.`,
  });
  return {
    subject: isNewAccount ? "Crea tu cuenta en tools4foresight" : "Tu enlace de acceso a tools4foresight",
    html,
    text,
  };
}

// --- Recuperación de contraseña -------------------------------------------------

export type ResetPasswordEmailInput = { url: string; expiresInMinutes: number };

export function resetPasswordEmail({ url, expiresInMinutes }: ResetPasswordEmailInput): RenderedEmail {
  const { html, text } = renderEmail({
    kicker: "contraseña / tools4foresight",
    heading: "Crea una contraseña nueva",
    paragraphs: [
      "Pediste restablecer la contraseña de tu cuenta. Usa el botón para elegir una nueva; al guardarla se cierran las sesiones abiertas.",
    ],
    cta: { label: "Elegir contraseña", url },
    note: `el enlace expira en ${expiresInMinutes} minutos · un solo uso`,
    footer:
      "Recibes este correo porque alguien pidió restablecer la contraseña de esta dirección. Si no fuiste tú, ignóralo: tu contraseña no cambia.",
  });
  return { subject: "Restablece tu contraseña de tools4foresight", html, text };
}

// --- Invitación a una organización ---------------------------------------------

export type InvitationEmailInput = {
  url: string;
  orgName: string;
  /** Nombre de quien invita (o null si no se conoce). */
  inviterName: string | null;
  role: "org_admin" | "member";
  /** El correo invitado: aceptar exige entrar con ESTA dirección. */
  email: string;
  expiresInDays: number;
};

export function invitationEmail(input: InvitationEmailInput): RenderedEmail {
  const orgName = input.orgName.trim() || "una organización";
  const who = input.inviterName?.trim();
  const roleText =
    input.role === "org_admin"
      ? "como administradora o administrador (podrás invitar y gestionar miembros)"
      : "como miembro";
  const { html, text } = renderEmail({
    kicker: "invitación / tools4foresight",
    heading: "Te invitaron a un banco de señales",
    paragraphs: [
      `${who ? `${who} te invitó` : "Te invitaron"} a unirte a ${orgName} en tools4foresight, ${roleText}.`,
      `Para aceptar, entra o crea tu cuenta con este mismo correo (${input.email}).`,
    ],
    cta: { label: "Ver invitación", url: input.url },
    note: `la invitación expira en ${input.expiresInDays} días · un solo uso`,
    footer:
      "Recibes este correo porque alguien de esa organización escribió tu dirección. Si no esperabas la invitación, ignórala: nadie entra sin aceptarla.",
  });
  return { subject: cleanSubject(`Invitación a ${orgName} en tools4foresight`), html, text };
}

// --- Verificación de correo ------------------------------------------------------

export type VerifyEmailInput = { url: string; expiresInHours: number };

/** Registro con contraseña: probar que el inbox es de quien se registró. */
export function verifyEmailEmail({ url, expiresInHours }: VerifyEmailInput): RenderedEmail {
  const { html, text } = renderEmail({
    kicker: "verificación / tools4foresight",
    heading: "Confirma tu correo",
    paragraphs: [
      "Creaste una cuenta en tools4foresight con esta dirección. Confirma que el correo es tuyo con el botón y entras directo; hasta entonces no podrás iniciar sesión con tu contraseña.",
    ],
    cta: { label: "Confirmar correo", url },
    note: `el enlace expira en ${expiresInHours} horas`,
    footer:
      "Recibes este correo porque alguien se registró con esta dirección. Si no fuiste tú, ignóralo: sin confirmar, la cuenta no se puede usar.",
  });
  return { subject: "Confirma tu correo en tools4foresight", html, text };
}
