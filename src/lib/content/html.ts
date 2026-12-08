/**
 * Extracción HTML: @mozilla/readability sobre el DOM de linkedom (sin jsdom en runtime)
 * y metadatos por regex sobre el HTML crudo (lógica heredada del antiguo src/lib/content-fetch.ts, ya borrado).
 */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { MIN_CHARS } from "./types";
import { looksLikeChallengeText, normalizeParagraphs, normalizeWs } from "./text";

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;|&lt;|&gt;|&quot;|&#x27;|&#39;|&apos;|&nbsp;/g, (entity) => HTML_ENTITIES[entity])
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function extractMetaContent(html: string, property: string): string | null {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${property}["']`, "i"),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return decodeHtmlEntities(match[1]);
  }
  return null;
}

function extractTitleTag(html: string): string | null {
  const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return match?.[1] ? decodeHtmlEntities(match[1]).trim() : null;
}

/**
 * Fecha de publicación del contenido, no de cuando lo detectamos: la mayoría de
 * los sitios (sobre todo .gob.mx) no traen `article:published_time`, así que se
 * intentan varias fuentes en orden de confianza antes de rendirse.
 */
export function extractPublishedDate(html: string): Date | null {
  const metaCandidates = [
    "article:published_time",
    "og:article:published_time",
    "datePublished",
    "date",
    "publish-date",
    "publishdate",
    "pubdate",
    "sailthru.date",
    "parsely-pub-date",
    "article.published",
    "dc.date",
    "dc.date.issued",
    "og:updated_time",
    "article:modified_time",
  ];
  for (const name of metaCandidates) {
    const raw = extractMetaContent(html, name);
    if (raw && !Number.isNaN(Date.parse(raw))) return new Date(raw);
  }

  const itemprop = html.match(
    /<[^>]+itemprop=["']datePublished["'][^>]*content=["']([^"']*)["']/i,
  );
  if (itemprop?.[1] && !Number.isNaN(Date.parse(itemprop[1]))) return new Date(itemprop[1]);

  const ldJsonBlocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of ldJsonBlocks) {
    const match = block[1].match(/"datePublished"\s*:\s*"([^"]+)"/);
    if (match?.[1] && !Number.isNaN(Date.parse(match[1]))) return new Date(match[1]);
  }

  // <time datetime> como último recurso: a veces es la fecha del comentario más reciente.
  const time = html.match(/<time[^>]+datetime=["']([^"']+)["']/i);
  if (time?.[1] && !Number.isNaN(Date.parse(time[1]))) return new Date(time[1]);

  return null;
}

function resolveUrl(maybeRelative: string | null, base: string): string | null {
  if (!maybeRelative) return null;
  try {
    return new URL(maybeRelative, base).toString();
  } catch {
    return null;
  }
}

/** ¿Algún JSON-LD declara `isAccessibleForFree: false`? */
function hasPaywallJsonLd(html: string): boolean {
  const blocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  const walk = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(walk);
    if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      const v = o.isAccessibleForFree;
      if (v === false || (typeof v === "string" && v.toLowerCase() === "false")) return true;
      return Object.values(o).some(walk);
    }
    return false;
  };
  for (const b of blocks) {
    try {
      if (walk(JSON.parse(b[1]))) return true;
    } catch {
      if (/"isAccessibleForFree"\s*:\s*"?false"?/i.test(b[1])) return true;
    }
  }
  return false;
}

const CHALLENGE_TITLE = /^(just a moment|attention required|access denied|one more step|please wait|checking your browser|are you a robot|robot or human|verify you are human)/i;
const CHALLENGE_MARKUP =
  /cf-browser-verification|cf-chl-|challenge-platform|_cf_chl_opt|g-recaptcha|h-captcha|hcaptcha|cf-turnstile|px-captcha|captcha-delivery|datadome/i;

const BLOCKS = "p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,figcaption,dd,dt,td,th";

// Texto corto de paywall: por debajo de esto un `isAccessibleForFree:false` descarta la página.
const PAYWALL_MAX_CHARS = 2500;

function textFromHtmlFragment(fragment: string): string {
  const { document } = parseHTML(`<html><body>${fragment}</body></html>`);
  const leaves = [...document.querySelectorAll(BLOCKS)].filter((el) => !el.querySelector(BLOCKS));
  const paragraphs = leaves.map((el) => el.textContent ?? "");
  const text = normalizeParagraphs(paragraphs);
  return text || normalizeWs(document.body?.textContent ?? "");
}

/** Alternativa cuando Readability no devuelve nada: body sin cromo de navegación. */
function fallbackText(html: string): string {
  const { document } = parseHTML(html);
  for (const el of document.querySelectorAll("script,style,noscript,nav,header,footer,aside,form,svg,iframe")) {
    el.remove();
  }
  const root = document.querySelector("main,article") ?? document.body;
  if (!root) return "";
  return textFromHtmlFragment(root.innerHTML);
}

export type HtmlEvaluation = {
  status: "ok" | "blocked" | "paywall" | "insufficient";
  detail?: string;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  articlePublishedAt: Date | null;
  /** Texto limpio completo (sin recortar). */
  text: string;
};

/** Extrae y clasifica un HTML. `baseUrl` resuelve URLs relativas (og:image). */
export function evaluateHtml(html: string, baseUrl: string): HtmlEvaluation {
  const metaTitle = extractMetaContent(html, "og:title") ?? extractTitleTag(html);
  const description = extractMetaContent(html, "og:description") ?? extractMetaContent(html, "description");
  const imageUrl = resolveUrl(extractMetaContent(html, "og:image"), baseUrl);
  const articlePublishedAt = extractPublishedDate(html);

  let text = "";
  let readabilityTitle: string | null = null;
  try {
    const { document } = parseHTML(html);
    const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
    if (article?.content) {
      text = textFromHtmlFragment(article.content);
      readabilityTitle = article.title?.trim() || null;
    }
  } catch {
    // Readability falló sobre este DOM: se cae a la alternativa.
  }
  if (text.length < MIN_CHARS) {
    // Readability a veces descarta de más (páginas cortas, layouts raros): se prueba el fallback
    // y se queda el más largo.
    try {
      const alt = fallbackText(html);
      if (alt.length > text.length) text = alt;
    } catch {
      /* sin texto */
    }
  }

  const title = metaTitle ?? readabilityTitle;
  const base = { title, description, imageUrl, articlePublishedAt, text };

  const markupChallenge = CHALLENGE_MARKUP.test(html);
  if ((title && CHALLENGE_TITLE.test(title.trim())) || (text.length < MIN_CHARS && markupChallenge) || looksLikeChallengeText(text)) {
    return { ...base, status: "blocked", detail: "challenge" };
  }
  if (text.length < PAYWALL_MAX_CHARS && hasPaywallJsonLd(html)) {
    return { ...base, status: "paywall", detail: "json-ld isAccessibleForFree=false" };
  }
  if (text.length < MIN_CHARS) return { ...base, status: "insufficient", detail: `${text.length} chars` };
  return { ...base, status: "ok" };
}
