/**
 * `from` de /login y /registro: solo rutas internas. `//evil.com` y `/\evil.com`
 * empiezan con "/" pero el navegador los trata como otro origen.
 */
export function safeInternalPath(from: unknown, fallback = "/"): string {
  if (typeof from !== "string") return fallback;
  if (!from.startsWith("/") || from.startsWith("//") || from.startsWith("/\\")) return fallback;
  return from;
}

/** Un email de query string, solo si tiene forma de email (prellenar formularios). */
export function prefillEmail(raw: unknown): string {
  return typeof raw === "string" && /^[^\s@]+@[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

/**
 * `callbackURL` del correo de verificación: /verificar-correo, que redirige a `from`
 * (validado) tras abrir el enlace, o explica el error si el enlace ya no sirve.
 */
export function verifyEmailCallback(from: unknown): string {
  const target = safeInternalPath(from);
  return target === "/" ? "/verificar-correo" : `/verificar-correo?from=${encodeURIComponent(target)}`;
}
