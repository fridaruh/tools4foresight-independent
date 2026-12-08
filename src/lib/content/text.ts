import { MAX_BODY_CHARS } from "./types";

export function normalizeWs(s: string): string {
  return s.replace(/[ ​]/g, " ").replace(/\s+/g, " ").trim();
}

/** Texto en párrafos separados por línea en blanco, sin espacios sobrantes. */
export function normalizeParagraphs(paragraphs: string[]): string {
  return paragraphs.map(normalizeWs).filter(Boolean).join("\n\n");
}

/**
 * Recorta a `max` caracteres en límite de párrafo. Si el primer párrafo ya excede el
 * máximo (o cortar dejaría menos de la mitad), corta en límite de oración/palabra.
 */
export function trimToParagraphBoundary(text: string, max = MAX_BODY_CHARS): string {
  if (text.length <= max) return text;
  const window = text.slice(0, max);
  const para = window.lastIndexOf("\n\n");
  if (para >= max * 0.5) return window.slice(0, para).trimEnd();
  const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "));
  if (sentence >= max * 0.5) return window.slice(0, sentence + 1).trimEnd();
  if (para > 0) return window.slice(0, para).trimEnd();
  const space = window.lastIndexOf(" ");
  return (space > 0 ? window.slice(0, space) : window).trimEnd();
}

const CHALLENGE_TEXT =
  /just a moment|attention required|checking your browser|verify(ing)? you are (a )?human|are you a robot|unusual traffic|enable javascript and cookies|captcha|access denied|request blocked|ddos protection/i;

/** ¿Texto corto que en realidad es una página de desafío / captcha? */
export function looksLikeChallengeText(text: string): boolean {
  return text.length < 2000 && CHALLENGE_TEXT.test(text.slice(0, 1200));
}
