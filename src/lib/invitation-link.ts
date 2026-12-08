/**
 * Forma del enlace de invitación, sin `node:crypto`: lo importan componentes de
 * cliente (pegar un enlace en /sin-organizacion). El token son 32 bytes en
 * base64url = 43 caracteres.
 */

/** Ruta pública de la invitación; el token va en el path. */
export const INVITATION_PATH = "/invitacion";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

/**
 * Lo que alguien pega: el enlace completo (`https://…/invitacion/<token>`, con o
 * sin query) o el token solo. Devuelve el token o null si no tiene forma válida.
 */
export function parseInvitationInput(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (isWellFormedToken(value)) return value;
  const match = value.match(/\/invitacion\/([A-Za-z0-9_-]+)/);
  if (match && isWellFormedToken(match[1])) return match[1];
  return null;
}

export function invitationUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${INVITATION_PATH}/${token}`;
}
