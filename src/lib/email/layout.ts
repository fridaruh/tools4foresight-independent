// Esqueleto común de los correos transaccionales (invitación, magic link,
// recuperación de contraseña, verificación de correo), vestido de AI The New Sexy (DESIGN.md /
// DESIGN_TOKENS.md): Base White de fondo, card blanca con borde negro de 1px,
// kicker mono naranja, botón negro, radio cero, sin sombras. Todo va en tablas con
// estilos inline porque los clientes de correo (Gmail, Outlook) ignoran <style> y
// CSS moderno; las fuentes de marca no existen en email, así que cada stack declara
// su fallback web-safe.
//
// Módulo PURO (sin imports de servidor): lo prueban los tests de vitest.

const ORANGE = "#ff4d00";
const INK = "#0a0a0a";
const CANVAS = "#f7f7f5";
const SURFACE = "#ffffff";
const INK_SUBTLE = "#63635f";
const INK_TERTIARY = "#8a8a85";

// Cuerpo en Inter (--font-sans); títulos en Inter Tight (--font-display).
const SANS = "'Inter','Helvetica Neue',Helvetica,Arial,sans-serif";
const DISPLAY = "'Inter Tight','Helvetica Neue',Helvetica,Arial,sans-serif";
const MONO = "'IBM Plex Mono','Courier New',Courier,monospace";

// 11px uppercase con tracking: el equivalente inline de .label-mono.
const LABEL_MONO = `font-family:${MONO};font-size:11px;line-height:16px;letter-spacing:1.5px;text-transform:uppercase;`;

/** Escapa texto para HTML (contenido y atributos). Todo lo variable pasa por aquí. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Un asunto nunca lleva saltos de línea (los metería un nombre de org malicioso). */
export function cleanSubject(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export type EmailLayoutInput = {
  /** Kicker mono naranja, p. ej. "acceso / tools4foresight". */
  kicker: string;
  heading: string;
  /** Párrafos en TEXTO PLANO (se escapan). */
  paragraphs: string[];
  cta: { label: string; url: string };
  /** Línea mono bajo el botón: expiración, usos. */
  note: string;
  /** Pie: por qué te llega este correo. Texto plano. */
  footer: string;
};

export function renderEmail(input: EmailLayoutInput): { html: string; text: string } {
  const safeUrl = escapeHtml(input.cta.url);
  const paragraphs = input.paragraphs
    .map(
      (p, i) =>
        `<p style="margin:0 0 ${i === input.paragraphs.length - 1 ? 28 : 14}px;font-family:${SANS};font-size:15px;line-height:23px;color:${INK_SUBTLE};">${escapeHtml(p)}</p>`,
    )
    .join("\n  ");

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background-color:${CANVAS};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${CANVAS};">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:560px;max-width:100%;">

<tr><td style="padding:0 4px 10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td align="left" style="${LABEL_MONO}color:${INK_TERTIARY};">+</td>
<td align="right" style="${LABEL_MONO}color:${INK_TERTIARY};">+</td>
</tr></table>
</td></tr>

<tr><td style="background-color:${SURFACE};border:1px solid ${INK};padding:36px 32px;">
  <p style="margin:0 0 18px;${LABEL_MONO}color:${ORANGE};">${escapeHtml(input.kicker)}</p>
  <h1 style="margin:0 0 14px;font-family:${DISPLAY};font-size:26px;line-height:30px;font-weight:700;letter-spacing:-0.5px;text-transform:uppercase;color:${INK};">${escapeHtml(input.heading)}</h1>
  ${paragraphs}

  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
  <td style="background-color:${INK};border:1px solid ${INK};">
    <a href="${safeUrl}" style="display:inline-block;padding:15px 30px;${LABEL_MONO}color:#f7f7f5;text-decoration:none;">${escapeHtml(input.cta.label)} &#8594;</a>
  </td>
  </tr></table>

  <p style="margin:16px 0 0;${LABEL_MONO}color:${INK_TERTIARY};letter-spacing:0.5px;text-transform:none;">${escapeHtml(input.note)}</p>

  <hr style="margin:28px 0 20px;border:0;border-top:1px solid #dcdcd7;">
  <p style="margin:0 0 6px;${LABEL_MONO}color:${INK_TERTIARY};">si el botón no funciona</p>
  <p style="margin:0;font-family:${MONO};font-size:11px;line-height:17px;color:${INK_SUBTLE};word-break:break-all;">
    <a href="${safeUrl}" style="color:${INK_SUBTLE};text-decoration:underline;">${safeUrl}</a>
  </p>
</td></tr>

<tr><td style="padding:18px 4px 0;">
  <p style="margin:0 0 6px;${LABEL_MONO}color:${INK_TERTIARY};">tools4foresight · señales del futuro, desclasificadas</p>
  <p style="margin:0;font-family:${SANS};font-size:12px;line-height:18px;color:${INK_TERTIARY};">${escapeHtml(input.footer)}</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    input.heading.toUpperCase(),
    "",
    ...input.paragraphs.flatMap((p) => [p, ""]),
    `${input.cta.label}: ${input.cta.url}`,
    "",
    input.note,
    "",
    input.footer,
    "tools4foresight",
  ].join("\n");

  return { html, text };
}
