import { consumeRateLimit, type RateLimitState } from "@/lib/rate-limit";
import type { PublicApiKey } from "@/lib/public-api-auth";

/**
 * Rate limit de la API pública.
 *
 * El origen de este código llevaba el contador en un `Map` en memoria por
 * instancia serverless y tenía anotada la deuda de que el límite era best-effort
 * entre instancias. Aquí esa deuda está saldada de gratis: el contador vive en la
 * tabla `rate_limits` de Postgres (src/lib/rate-limit.ts), así que es **global** —
 * la misma persona golpeando desde tres lambdas distintas comparte bucket. Por eso
 * tampoco hace falta el Map paralelo que el origen mantenía solo para poder mandar
 * `X-RateLimit-Remaining`: esos números salen del mismo contador que tomó la
 * decisión (`consumeRateLimit` los devuelve), y no pueden desincronizarse.
 *
 * DOS buckets por request, en serie: el de la PERSONA y el de la ORGANIZACIÓN.
 *
 * Por qué no uno solo (decisión tomada al pasar el tenant de persona a org):
 *   - Solo por org (`ownerId`): es el costo compartido —un solo banco, una sola
 *     base—, pero una persona con un agente en bucle agotaría el cupo de todas
 *     las demás de su organización. Un member podría tumbarle la API a su admin.
 *   - Solo por clave (`keyId`): cada persona tiene hasta 10 claves activas y
 *     revoca/crea sin límite (src/lib/api-keys.ts); su cuota real sería 10x, o
 *     ilimitada rotando. Inservible.
 *   - Solo por persona (`userId`): resuelve las dos cosas de arriba, pero deja
 *     el costo total de la org sin techo (sube lineal con el número de personas).
 *
 * Así que: la persona tiene su cupo (120/min, 10/min caro) — el mismo que antes
 * tenía todo el banco, así que el uso individual no cambia —, y la organización
 * tiene un techo agregado más alto (600/min, 30/min caro) que acota el costo del
 * banco sin que una sola persona pueda alcanzarlo: el techo personal es menor que
 * el de la org. El bucket es `userId`, no `keyId`, por la razón de rotación.
 *
 * Orden: primero la persona. Si ella ya está limitada, NO se descuenta del bucket
 * de la org — sus reintentos en 429 no deben comerse el cupo de los demás.
 */
const PERSON_NORMAL = { windowMs: 60_000, max: 120 };
const PERSON_EXPENSIVE = { windowMs: 60_000, max: 10 };
const ORG_NORMAL = { windowMs: 60_000, max: 600 };
const ORG_EXPENSIVE = { windowMs: 60_000, max: 30 };

export type PublicRateLimitResult =
  | { limited: false; headers: Record<string, string> }
  | { limited: true; headers: Record<string, string>; retryAfterSeconds: number };

/** Claves de bucket. Exportadas para que el QA pueda limpiarlas sin duplicar el formato. */
export function publicRateLimitBuckets(
  key: Pick<PublicApiKey, "userId" | "orgId">,
  expensive: boolean,
): { person: string; org: string } {
  const tier = expensive ? ":expensive" : "";
  return {
    person: `public${tier}:user:${key.userId}`,
    org: `public${tier}:org:${key.orgId}`,
  };
}

function headersFor(state: RateLimitState): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(state.limit),
    "X-RateLimit-Remaining": String(state.remaining),
    "X-RateLimit-Reset": String(state.resetSeconds),
  };
}

/**
 * Cuenta la request contra los dos buckets. `expensive` usa los buckets reducidos
 * para endpoints que hacen mucho más trabajo por request (`/graph`,
 * `/snapshots/[id]`); son buckets aparte de los normales, no se descuentan de ellos.
 *
 * Las cabeceras `X-RateLimit-*` reflejan el bucket que está más cerca de cortar
 * (el de menor `remaining`): es el que el cliente tiene que respetar.
 */
export async function checkPublicRateLimit(
  key: PublicApiKey,
  options?: { expensive?: boolean },
): Promise<PublicRateLimitResult> {
  const expensive = options?.expensive === true;
  const buckets = publicRateLimitBuckets(key, expensive);

  const person = await consumeRateLimit(buckets.person, expensive ? PERSON_EXPENSIVE : PERSON_NORMAL);
  if (person.limited) {
    return {
      limited: true,
      headers: headersFor(person),
      retryAfterSeconds: Math.max(1, person.resetSeconds),
    };
  }

  const org = await consumeRateLimit(buckets.org, expensive ? ORG_EXPENSIVE : ORG_NORMAL);
  if (org.limited) {
    return { limited: true, headers: headersFor(org), retryAfterSeconds: Math.max(1, org.resetSeconds) };
  }

  const tighter = org.remaining < person.remaining ? org : person;
  return { limited: false, headers: headersFor(tighter) };
}
