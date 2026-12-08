import { vi } from "vitest";

export type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

/** Reemplaza fetch global; cada ruta devuelve una Response o undefined para pasar a la siguiente. */
export function mockFetch(...routes: Route[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    for (const r of routes) {
      const res = await r(url, init);
      if (res) return res;
    }
    return new Response("unrouted", { status: 599 });
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn };
}

export const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });

export const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

export const startsWith = (prefix: string) => (url: string) => url.startsWith(prefix);
