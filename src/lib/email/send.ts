/**
 * Salida única de los correos transaccionales (invitación, magic link,
 * recuperación de contraseña, verificación de correo). Las alertas a la plataforma (src/lib/alerts.ts)
 * tienen su propio camino con dedupe.
 *
 *   - Sin `RESEND_API_KEY`: NO se manda nada; se loguea (sin el enlace, que es una
 *     credencial) y se devuelve `{ sent: false, reason: "not_configured" }`. Nunca
 *     lanza: quien llama decide qué decirle a la persona.
 *   - Con key: Resend. Un error de Resend se devuelve como `{ sent: false,
 *     reason: "provider_error" }`, tampoco lanza.
 *   - Tests/QA: `setEmailTransport(fn)` reemplaza el envío (captura en memoria) y
 *     `setEmailTransport(null)` lo restaura.
 *
 * Resend se instancia al mandar, no al importar: este módulo se evalúa en build
 * time y el constructor revienta sin key.
 */
import { Resend } from "resend";
import { emailFrom } from "@/lib/email-from";

export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
};

export type SendEmailResult =
  | { sent: true; id: string | null }
  | { sent: false; reason: "not_configured" | "provider_error" };

export type EmailTransport = (email: OutgoingEmail & { from: string }) => Promise<SendEmailResult>;

let overrideTransport: EmailTransport | null = null;

/** Solo para tests/QA. `null` vuelve al transporte real. */
export function setEmailTransport(transport: EmailTransport | null): void {
  overrideTransport = transport;
}

export async function sendEmail(email: OutgoingEmail): Promise<SendEmailResult> {
  const message = { ...email, from: emailFrom() };
  if (overrideTransport) return overrideTransport(message);

  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn(`[email] RESEND_API_KEY no está configurado: no se mandó "${email.subject}"`);
    return { sent: false, reason: "not_configured" };
  }

  try {
    const { data, error } = await new Resend(key).emails.send(message);
    if (error) {
      console.error(`[email] Resend rechazó "${email.subject}":`, error.message);
      return { sent: false, reason: "provider_error" };
    }
    return { sent: true, id: data?.id ?? null };
  } catch (error) {
    console.error(`[email] fallo al mandar "${email.subject}":`, error);
    return { sent: false, reason: "provider_error" };
  }
}
