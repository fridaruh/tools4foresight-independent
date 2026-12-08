import { BlockedUrlError } from "./ssrf";
import { BOT_UA, BROWSER_UA, decodeBody, FetchError, isPdfContentType, safeFetch, type SafeResponse } from "./http";
import { evaluateHtml } from "./html";
import { extractPdf, looksLikePdf } from "./pdf";
import { looksLikeChallengeText, trimToParagraphBoundary } from "./text";
import { MIN_CHARS, type Attempt, type AttemptStatus, type ContentResult, type Via } from "./types";

type Success = Extract<ContentResult, { ok: true }>;
/** Resultado de un eslabón: el intento y, si sirvió, el contenido. */
export type StepOutcome = { attempt: Attempt; content?: Omit<Success, "attempts"> };

export const TIMEOUTS: Record<Via, number> = { direct: 10_000, wayback: 15_000, jina: 20_000 };

export function statusFromHttp(code: number): AttemptStatus | null {
  if (code >= 200 && code < 300) return null;
  if (code === 404 || code === 410) return "not_found";
  if (code === 402) return "paywall";
  if (code === 401 || code === 403 || code === 429) return "blocked";
  return "error";
}

/** Traduce una excepción de red/SSRF a un intento fallido. */
export function attemptFromError(via: Via, err: unknown, t0: number): Attempt {
  const latencyMs = Date.now() - t0;
  if (err instanceof BlockedUrlError) return { via, status: "error", latencyMs, detail: `ssrf:${err.message}` };
  if (err instanceof FetchError) {
    return { via, status: err.kind === "timeout" ? "timeout" : "error", latencyMs, detail: err.kind === "timeout" ? err.message : `${err.kind}: ${err.message}` };
  }
  return { via, status: "error", latencyMs, detail: err instanceof Error ? err.message : String(err) };
}

/**
 * Evalúa bytes de una respuesta 2xx (HTML o PDF) con las reglas comunes: extracción,
 * detección de desafío/paywall y umbral de 800. Lo usan el fetch directo y Wayback.
 */
export async function evaluateBody(
  via: Via,
  res: SafeResponse,
  pageUrl: string,
  t0: number,
): Promise<StepOutcome> {
  const ct = res.headers.get("content-type");
  const isPdf = isPdfContentType(ct) || looksLikePdf(res.body);
  const mk = (a: Partial<Attempt> & { status: AttemptStatus }): Attempt => ({
    via,
    httpStatus: res.status,
    latencyMs: Date.now() - t0,
    ...a,
  });

  if (isPdf) {
    if (res.truncated) return { attempt: mk({ status: "error", detail: "pdf_too_large" }) };
    try {
      const pdf = await extractPdf(res.body);
      if (pdf.text.length < MIN_CHARS) {
        return { attempt: mk({ status: "insufficient", chars: pdf.text.length, detail: "pdf sin texto suficiente (¿escaneado?)" }) };
      }
      return {
        attempt: mk({ status: "ok", chars: pdf.text.length }),
        content: {
          ok: true, via, finalUrl: pageUrl, title: pdf.title, description: null, imageUrl: null,
          articlePublishedAt: null, bodyText: trimToParagraphBoundary(pdf.text), contentType: "pdf",
        },
      };
    } catch (err) {
      return { attempt: mk({ status: "error", detail: `pdf: ${err instanceof Error ? err.message : String(err)}` }) };
    }
  }

  if (ct && !/html|xml|text\/plain/i.test(ct)) {
    return { attempt: mk({ status: "error", detail: `content-type no soportado: ${ct}` }) };
  }
  const html = decodeBody(res.body, ct);
  const ev = evaluateHtml(html, pageUrl);
  const attempt = mk({ status: ev.status, chars: ev.text.length, detail: ev.detail });
  if (ev.status !== "ok") return { attempt };
  return {
    attempt,
    content: {
      ok: true, via, finalUrl: pageUrl, title: ev.title, description: ev.description, imageUrl: ev.imageUrl,
      articlePublishedAt: ev.articlePublishedAt, bodyText: trimToParagraphBoundary(ev.text), contentType: "html",
    },
  };
}

export async function fetchDirect(url: string, timeoutMs: number, signal?: AbortSignal): Promise<StepOutcome> {
  const t0 = Date.now();
  try {
    const res = await safeFetch(url, {
      timeoutMs,
      signal,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-MX,es;q=0.9,en;q=0.8",
      },
    });
    if (res.headers.get("cf-mitigated")?.toLowerCase() === "challenge") {
      return { attempt: { via: "direct", status: "blocked", httpStatus: res.status, latencyMs: Date.now() - t0, detail: "cf-mitigated: challenge" } };
    }
    const bad = statusFromHttp(res.status);
    if (bad) return { attempt: { via: "direct", status: bad, httpStatus: res.status, latencyMs: Date.now() - t0 } };
    return await evaluateBody("direct", res, res.finalUrl, t0);
  } catch (err) {
    return { attempt: attemptFromError("direct", err, t0) };
  }
}

export async function fetchWayback(url: string, timeoutMs: number, signal?: AbortSignal): Promise<StepOutcome> {
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  const headers = { "User-Agent": BOT_UA, Accept: "*/*" };
  const left = () => Math.max(1, deadline - Date.now());
  try {
    const api = await safeFetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, {
      headers: { ...headers, Accept: "application/json" }, timeoutMs: left(), signal, maxBytes: 256 * 1024,
    });
    const bad = statusFromHttp(api.status);
    if (bad) {
      // 429 y demás: sin reintentos, se reporta y se sigue la cadena.
      return { attempt: { via: "wayback", status: bad, httpStatus: api.status, latencyMs: Date.now() - t0, detail: "availability api" } };
    }
    let closest: { status?: string; timestamp?: string; available?: boolean } | undefined;
    try {
      closest = JSON.parse(decodeBody(api.body, "application/json"))?.archived_snapshots?.closest;
    } catch {
      return { attempt: { via: "wayback", status: "error", httpStatus: api.status, latencyMs: Date.now() - t0, detail: "availability api: JSON inválido" } };
    }
    if (!closest || closest.status !== "200" || !closest.timestamp || !/^\d{4,14}$/.test(closest.timestamp)) {
      return { attempt: { via: "wayback", status: "no_snapshot", httpStatus: api.status, latencyMs: Date.now() - t0 } };
    }
    // `id_` devuelve los bytes originales, sin la barra ni la reescritura de links de Wayback.
    const snap = await safeFetch(`https://web.archive.org/web/${closest.timestamp}id_/${url}`, {
      headers, timeoutMs: left(), signal,
    });
    const snapBad = statusFromHttp(snap.status);
    if (snapBad) {
      return { attempt: { via: "wayback", status: snapBad, httpStatus: snap.status, latencyMs: Date.now() - t0, detail: `snapshot ${closest.timestamp}` } };
    }
    const out = await evaluateBody("wayback", snap, url, t0);
    out.attempt.detail = [out.attempt.detail, `snapshot ${closest.timestamp}`].filter(Boolean).join("; ");
    return out;
  } catch (err) {
    return { attempt: attemptFromError("wayback", err, t0) };
  }
}

type JinaJson = { code?: number; data?: { title?: string; description?: string; content?: string; url?: string; publishedTime?: string; usage?: { tokens?: number } }; name?: string; message?: string };

export async function fetchJina(url: string, timeoutMs: number, signal?: AbortSignal): Promise<StepOutcome> {
  const t0 = Date.now();
  const key = process.env.JINA_API_KEY;
  if (!key) return { attempt: { via: "jina", status: "skipped", latencyMs: 0, detail: "sin JINA_API_KEY" } };
  try {
    const res = await safeFetch(`https://r.jina.ai/${url}`, {
      timeoutMs, signal, maxBytes: 2 * 1024 * 1024,
      headers: {
        "User-Agent": BOT_UA,
        Authorization: `Bearer ${key}`,
        // JSON trae title/content/usage.tokens; "text" evita la sintaxis markdown de links.
        Accept: "application/json",
        "X-Return-Format": "text",
        "X-Retain-Images": "none",
      },
    });
    const ct = res.headers.get("content-type");
    const raw = decodeBody(res.body, ct);
    let json: JinaJson | null = null;
    try { json = JSON.parse(raw) as JinaJson; } catch { /* respuesta de texto plano */ }
    const tokens = json?.data?.usage?.tokens;
    const mk = (a: Partial<Attempt> & { status: AttemptStatus }): Attempt => ({
      via: "jina", httpStatus: res.status, latencyMs: Date.now() - t0, ...(typeof tokens === "number" ? { tokens } : {}), ...a,
    });

    const bad = statusFromHttp(res.status);
    if (bad) return { attempt: mk({ status: bad, detail: json?.name ?? json?.message?.slice(0, 120) }) };

    const content = (json ? json.data?.content ?? "" : raw).trim();
    // Jina devuelve 200 con el error del sitio destino en el cuerpo.
    const upstream = content.match(/^Warning: Target URL returned error (\d{3})/i);
    if (upstream) {
      const s = statusFromHttp(Number(upstream[1])) ?? "error";
      return { attempt: mk({ status: s, detail: `destino respondió ${upstream[1]}` }) };
    }
    if (looksLikeChallengeText(content)) return { attempt: mk({ status: "blocked", chars: content.length, detail: "captcha/desafío en el contenido" }) };
    if (content.length < MIN_CHARS) return { attempt: mk({ status: "insufficient", chars: content.length }) };

    const published = json?.data?.publishedTime && !Number.isNaN(Date.parse(json.data.publishedTime)) ? new Date(json.data.publishedTime) : null;
    return {
      attempt: mk({ status: "ok", chars: content.length }),
      content: {
        ok: true, via: "jina", finalUrl: json?.data?.url || url,
        title: json?.data?.title?.trim() || null, description: json?.data?.description?.trim() || null, imageUrl: null,
        articlePublishedAt: published, bodyText: trimToParagraphBoundary(content), contentType: /\.pdf($|[?#])/i.test(url) ? "pdf" : "html",
      },
    };
  } catch (err) {
    return { attempt: attemptFromError("jina", err, t0) };
  }
}
