/**
 * Barrera SSRF: las URLs las escriben empresas, así que antes de cada petición
 * (y tras cada redirect) se resuelve el DNS y se rechaza todo lo que no sea
 * internet público.
 *
 * Limitación conocida: entre nuestra resolución y la de `fetch` hay una ventana
 * (DNS rebinding). Cerrarla exige fijar la IP en el socket (dispatcher de undici
 * con `lookup` propio); `fetch` global no lo permite. Se acepta el riesgo porque
 * el proceso corre en funciones serverless sin red interna sensible, y porque los
 * metadatos de nube (169.254.169.254) se bloquean por IP literal y por DNS.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

// [base, prefixLength]
const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "este" host
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local + metadata de nube
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reservado + broadcast
];

export function isPrivateIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // ante la duda, bloquear
  return V4_BLOCKED.some(([base, bits]) => {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

/** Expande una IPv6 a 8 grupos de 16 bits, o null si no parsea. */
function parseIpv6(ip: string): number[] | null {
  let s = ip.split("%")[0].toLowerCase();
  // Forma con IPv4 al final (::ffff:1.2.3.4)
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    s = s.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

export function isPrivateIpv6(ip: string): boolean {
  const g = parseIpv6(ip);
  if (!g) return true;
  const [a, b, c, d, e, f, h, i] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && i === 1) return true; // ::1
  // IPv4 mapeada (::ffff:a.b.c.d) o compatible (::a.b.c.d): se valora la v4.
  const embedV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return isPrivateIpv4(embedV4(h, i));
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) return isPrivateIpv4(embedV4(h, i));
  // NAT64 64:ff9b::/96
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return isPrivateIpv4(embedV4(h, i));
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 (incluye fd00::/8)
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentación
  if (a === 0x2002) return isPrivateIpv4(embedV4(b, c)); // 6to4
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v === 6) return isPrivateIpv6(ip);
  return true;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

/**
 * Valida esquema y destino. Lanza `BlockedUrlError` si no es seguro; devuelve la URL parseada.
 * Resuelve el DNS y exige que TODAS las direcciones sean públicas.
 */
export async function assertSafeUrl(raw: string | URL): Promise<URL> {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    throw new BlockedUrlError("url_invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedUrlError(`scheme_not_allowed:${url.protocol}`);
  }
  if (url.username || url.password) throw new BlockedUrlError("credentials_in_url");

  // URL.hostname deja los IPv6 entre corchetes.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new BlockedUrlError("url_invalid");
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new BlockedUrlError("private_host");
  }

  if (isIP(host)) {
    if (isPrivateIp(host)) throw new BlockedUrlError("private_ip");
    return url;
  }

  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new BlockedUrlError("dns_failed");
  }
  if (addrs.length === 0) throw new BlockedUrlError("dns_failed");
  if (addrs.some((a) => isPrivateIp(a.address))) throw new BlockedUrlError("private_ip");
  return url;
}

// Punto de extensión (decisión pendiente): robots.txt. Si se decide respetarlo, el
// lugar es `retrieveContent` en index.ts, ANTES del intento "direct": consultar
// robots.txt del host con assertSafeUrl+safeFetch, cachearlo y devolver el intento
// como "blocked" (detail "robots") sin pedir la página. Wayback y Jina no lo necesitan.
