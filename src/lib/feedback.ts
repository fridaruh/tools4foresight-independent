/**
 * Buzón de comentarios: lo que cualquier persona con sesión manda desde el
 * FeedbackBox llega por correo a la platform admin (ADMIN_ALERT_EMAIL, vía
 * Resend). NO se guarda en la base: es un canal de salida, no un registro; así
 * no hay tabla de plataforma nueva que proteger ni que documentar como excepción
 * de RLS. Sin RESEND_API_KEY (o sin ADMIN_ALERT_EMAIL) solo se loguea.
 *
 * `sendAdminAlert` (alerts.ts) no sirve aquí: dedupea por `kind` a 24 h y deja
 * un flag en `platform_flags`, que es lo contrario de lo que quiere un buzón
 * (cada comentario cuenta, y no hay nada que recordar). Se reusa de ahí el
 * patrón: Resend instanciado al mandar, `emailFrom()`, nunca lanzar.
 */
import { Resend } from "resend";
import { emailFrom } from "@/lib/email-from";

export const MAX_FEEDBACK_CHARS = 2000;
const MAX_PATH_CHARS = 200;
/** 5 comentarios por persona por hora: un buzón, no un chat. */
export const FEEDBACK_RATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 5 };

export type FeedbackInput = { message: string; path: string | null };

/** Valida el cuerpo crudo del POST. `error` es un mensaje listo para mostrar. */
export function parseFeedbackBody(
  body: unknown,
): { ok: true; value: FeedbackInput } | { ok: false; error: string } {
  const raw = (body ?? {}) as { message?: unknown; path?: unknown };
  const message = typeof raw.message === "string" ? raw.message.trim() : "";
  if (!message) return { ok: false, error: "Escribe algo primero" };
  if (message.length > MAX_FEEDBACK_CHARS) {
    return { ok: false, error: `Máximo ${MAX_FEEDBACK_CHARS} caracteres` };
  }
  const path =
    typeof raw.path === "string" && raw.path.startsWith("/")
      ? raw.path.slice(0, MAX_PATH_CHARS)
      : null;
  return { ok: true, value: { message, path } };
}

export type FeedbackContext = {
  personName: string;
  personEmail: string;
  orgName: string | null;
  orgRole: string | null;
  path: string | null;
};

/** Asunto y cuerpo de texto plano del correo a la platform admin. */
export function formatFeedbackEmail(
  input: FeedbackInput,
  ctx: FeedbackContext,
): { subject: string; body: string } {
  const who = ctx.personName ? `${ctx.personName} <${ctx.personEmail}>` : ctx.personEmail;
  const org = ctx.orgName ? `${ctx.orgName}${ctx.orgRole ? ` (${ctx.orgRole})` : ""}` : "sin organización";
  const subject = `Comentario de ${ctx.personName || ctx.personEmail}${ctx.orgName ? ` · ${ctx.orgName}` : ""}`;
  const body = [
    `Persona: ${who}`,
    `Organización: ${org}`,
    `Página: ${ctx.path ?? "—"}`,
    "",
    input.message,
  ].join("\n");
  return { subject, body };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** `true` si el correo salió; `false` si solo se logueó o falló. Nunca lanza. */
export async function sendFeedbackEmail(
  input: FeedbackInput,
  ctx: FeedbackContext,
): Promise<boolean> {
  const { subject, body } = formatFeedbackEmail(input, ctx);
  const key = process.env.RESEND_API_KEY;
  const to = process.env.ADMIN_ALERT_EMAIL;
  if (!key || !to) {
    console.warn(`[feedback] sin RESEND_API_KEY o ADMIN_ALERT_EMAIL, solo log — ${subject}\n${body}`);
    return false;
  }
  try {
    await new Resend(key).emails.send({
      from: emailFrom(),
      to,
      replyTo: ctx.personEmail,
      subject: `[tools4foresight] ${subject}`,
      html: `<pre style="font-family:monospace;white-space:pre-wrap;">${escapeHtml(body)}</pre>`,
      text: body,
    });
    return true;
  } catch (error) {
    console.warn("[feedback] no se pudo mandar el correo", error);
    return false;
  }
}
