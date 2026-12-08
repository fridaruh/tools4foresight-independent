import { assertSafeUrl, BlockedUrlError } from "./ssrf";

export const BOT_UA = "tools4foresight-bot/1.0 (+https://individual.tools4foresight.com)";
export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export class FetchError extends Error {
  constructor(
    public kind: "timeout" | "aborted" | "network" | "redirects" | "too_large" | "blocked_url",
    message: string,
  ) {
    super(message);
    this.name = "FetchError";
  }
}

export type SafeResponse = {
  status: number;
  headers: Headers;
  finalUrl: string;
  body: Uint8Array;
  /** El stream se cortó al llegar al límite de tamaño. */
  truncated: boolean;
};

export function isPdfContentType(ct: string | null | undefined): boolean {
  return !!ct && /application\/(x-)?pdf/i.test(ct);
}

function limitFor(headers: Headers, url: string): number {
  return isPdfContentType(headers.get("content-type")) || /\.pdf($|[?#])/i.test(url)
    ? MAX_PDF_BYTES
    : MAX_HTML_BYTES;
}

async function readCapped(res: Response, limit: number): Promise<{ body: Uint8Array; truncated: boolean }> {
  if (!res.body) return { body: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const body = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    body.set(c, o);
    o += c.byteLength;
  }
  return { body, truncated };
}

/**
 * fetch con: SSRF validado en cada salto, redirects manuales (máx 5), timeout total del
 * intento (incluye leer el cuerpo) y tope de bytes (2 MB HTML / 15 MB PDF; `maxBytes`
 * lo fuerza). Lanza `FetchError` / `BlockedUrlError`.
 */
export async function safeFetch(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; maxBytes?: number },
): Promise<SafeResponse> {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, opts.timeoutMs));
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const safe = await assertSafeUrl(current);
      const res = await fetch(safe.toString(), {
        method: "GET",
        redirect: "manual",
        signal,
        headers: opts.headers,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel().catch(() => {});
        current = new URL(res.headers.get("location")!, safe).toString();
        continue;
      }
      const limit = opts.maxBytes ?? limitFor(res.headers, safe.toString());
      const declared = Number(res.headers.get("content-length"));
      if (limit === MAX_PDF_BYTES && Number.isFinite(declared) && declared > limit) {
        await res.body?.cancel().catch(() => {});
        throw new FetchError("too_large", `content-length ${declared} > ${limit}`);
      }
      const { body, truncated } = await readCapped(res, limit);
      return { status: res.status, headers: res.headers, finalUrl: safe.toString(), body, truncated };
    }
    throw new FetchError("redirects", `más de ${MAX_REDIRECTS} redirects`);
  } catch (err) {
    if (err instanceof FetchError || err instanceof BlockedUrlError) throw err;
    if (opts.signal?.aborted) throw new FetchError("aborted", "abortado por el caller");
    if (timeoutSignal.aborted) throw new FetchError("timeout", `timeout ${opts.timeoutMs}ms`);
    throw new FetchError("network", err instanceof Error ? err.message : String(err));
  }
}

export function decodeBody(body: Uint8Array, contentType: string | null): string {
  const sniff = () =>
    new TextDecoder("latin1").decode(body.subarray(0, 2048)).match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  const charset = (contentType?.match(/charset=["']?([\w-]+)/i)?.[1] ?? sniff())?.toLowerCase();
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}
