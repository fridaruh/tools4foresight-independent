/**
 * Reportes de consumo (Fase 2 "Telemetría"). SOLO para la platform admin.
 *
 * Todo corre dentro de `withPlatformBypass` porque cruza tenants. Se agrega en SQL
 * (por owner_id, provider, model, operation y DÍA) y el costo se calcula AL LEER
 * con `costUsd` sobre esos grupos: la tarifa depende de la fecha, por eso el día
 * es parte del grupo y se costea con la fecha de ese día (00:00 UTC).
 * Los días y los límites de mes son UTC.
 *
 * Definiciones (las mismas que muestra la UI):
 *  - Costo = suma de `costUsd` de los grupos con tarifa. Los grupos SIN tarifa
 *    (`costUsd` null) nunca entran al costo ni se pierden: van aparte en
 *    `untariffed` (llamadas y tokens, desglosado por proveedor/modelo).
 *  - Señales procesadas = `count(distinct signal_id)` con al menos un evento ese
 *    mes (eventos sin signal_id no cuentan).
 *  - Señales publicadas en el mes = liked_items con `publish_status='published'`
 *    y `published_at` dentro del mes.
 *  - Señales descartadas = de las procesadas ese mes, las que HOY tienen
 *    `enrich_discarded = true` (el schema no tiene estado 'discarded' ni fecha de
 *    descarte). "No publicadas" = procesadas que hoy no están publicadas.
 *  - Costo por señal publicada = costo total del mes / señales publicadas en el
 *    mes (null si no hubo publicadas). El numerador incluye lo gastado en señales
 *    que no se publicaron: es el costo real de producir una publicada.
 */
import { Prisma } from "@/generated/prisma/client";
import { withPlatformBypass, type TenantTx } from "@/lib/tenant-db";
import { costUsd } from "@/lib/pricing";
import { ORG_MONTHLY_COST_ALERT_USD } from "@/lib/telemetry-config";

export const TREND_DAYS = 30;

type CostArgs = Parameters<typeof costUsd>[0];

export type MonthRange = { month: string; start: Date; end: Date };

export function parseMonth(month: string): MonthRange {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) throw new Error(`Mes inválido: ${month} (se espera YYYY-MM)`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  return { month, start: new Date(Date.UTC(y, mo - 1, 1)), end: new Date(Date.UTC(y, mo, 1)) };
}

export function currentMonth(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

type GroupRow = {
  owner_id: string;
  provider: string | null;
  model: string | null;
  operation: string | null;
  signal_id: string | null;
  day: Date;
  calls: number;
  errors: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
};

type Costed = GroupRow & { cost: number | null };

function costRow(r: GroupRow): Costed {
  const cost = costUsd({
    provider: r.provider as CostArgs["provider"],
    model: r.model as CostArgs["model"],
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    cacheReadTokens: r.cache_read,
    cacheWriteTokens: r.cache_write,
    createdAt: r.day,
  } as CostArgs);
  return { ...r, cost };
}

export type Untariffed = {
  calls: number;
  tokensIn: number;
  tokensOut: number;
  /** "proveedor / modelo" -> llamadas, para ver qué falta en pricing.ts. */
  by: Array<{ provider: string; model: string; calls: number; tokensIn: number; tokensOut: number }>;
};

type Bucket = { cost: number; calls: number; errors: number; tokensIn: number; tokensOut: number };
const emptyBucket = (): Bucket => ({ cost: 0, calls: 0, errors: 0, tokensIn: 0, tokensOut: 0 });

function add(b: Bucket, r: Costed) {
  b.cost += r.cost ?? 0;
  b.calls += r.calls;
  b.errors += r.errors;
  b.tokensIn += r.tokens_in;
  b.tokensOut += r.tokens_out;
}

function untariffedOf(rows: Costed[]): Untariffed {
  const map = new Map<string, Untariffed["by"][number]>();
  for (const r of rows) {
    if (r.cost !== null) continue;
    const provider = r.provider ?? "(sin proveedor)";
    const model = r.model ?? "(sin modelo)";
    const k = `${provider}\u0000${model}`;
    const e = map.get(k) ?? { provider, model, calls: 0, tokensIn: 0, tokensOut: 0 };
    e.calls += r.calls;
    e.tokensIn += r.tokens_in;
    e.tokensOut += r.tokens_out;
    map.set(k, e);
  }
  const by = [...map.values()].sort((a, b) => b.calls - a.calls);
  return {
    calls: by.reduce((s, e) => s + e.calls, 0),
    tokensIn: by.reduce((s, e) => s + e.tokensIn, 0),
    tokensOut: by.reduce((s, e) => s + e.tokensOut, 0),
    by,
  };
}

function groupBy(rows: Costed[], key: (r: Costed) => string) {
  const m = new Map<string, Bucket>();
  for (const r of rows) {
    const k = key(r);
    const b = m.get(k) ?? emptyBucket();
    add(b, r);
    m.set(k, b);
  }
  return [...m.entries()]
    .map(([k, b]) => ({ key: k, ...b }))
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls);
}

const num = (v: unknown) => Number(v ?? 0);

function normalize(r: Record<string, unknown>): GroupRow {
  return {
    owner_id: r.owner_id as string,
    provider: (r.provider as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    operation: (r.operation as string | null) ?? null,
    signal_id: (r.signal_id as string | null) ?? null,
    day: r.day as Date,
    calls: num(r.calls),
    errors: num(r.errors),
    tokens_in: num(r.tokens_in),
    tokens_out: num(r.tokens_out),
    cache_read: num(r.cache_read),
    cache_write: num(r.cache_write),
  };
}

const AGG = Prisma.sql`
  count(*)::float8 AS calls,
  (count(*) FILTER (WHERE status = 'error'))::float8 AS errors,
  coalesce(sum(tokens_in), 0)::float8 AS tokens_in,
  coalesce(sum(tokens_out), 0)::float8 AS tokens_out,
  coalesce(sum(cache_read_tokens), 0)::float8 AS cache_read,
  coalesce(sum(cache_write_tokens), 0)::float8 AS cache_write`;

// ---------------------------------------------------------------------------
// Plataforma
// ---------------------------------------------------------------------------

export type PlatformMonthReport = {
  month: string;
  alertUsd: number;
  totalCostUsd: number;
  totalCalls: number;
  totalErrors: number;
  untariffed: Untariffed;
  byProvider: Array<{ provider: string } & Bucket>;
  orgs: Array<{
    orgId: string;
    name: string;
    costUsd: number;
    tokensIn: number;
    tokensOut: number;
    calls: number;
    signalsProcessed: number;
    overAlert: boolean;
  }>;
};

export async function getPlatformMonth(month: string): Promise<PlatformMonthReport> {
  const { start, end } = parseMonth(month);
  return withPlatformBypass(async (tx) => {
    const raw = await tx.$queryRaw<Array<Record<string, unknown>>>`
      SELECT owner_id, provider, model,
             (created_at AT TIME ZONE 'UTC')::date AS day,
             ${AGG}
      FROM usage_events
      WHERE provider IS NOT NULL AND created_at >= ${start} AND created_at < ${end}
      GROUP BY owner_id, provider, model, (created_at AT TIME ZONE 'UTC')::date`;
    const sig = await tx.$queryRaw<Array<{ owner_id: string; n: number }>>`
      SELECT owner_id, count(DISTINCT signal_id)::float8 AS n
      FROM usage_events
      WHERE provider IS NOT NULL AND created_at >= ${start} AND created_at < ${end} AND signal_id IS NOT NULL
      GROUP BY owner_id`;
    const orgsList = await tx.organization.findMany({ select: { id: true, name: true } });

    const rows = raw.map((r) => costRow(normalize(r)));
    const names = new Map(orgsList.map((o) => [o.id, o.name]));
    const signals = new Map(sig.map((s) => [s.owner_id, num(s.n)]));

    const total = emptyBucket();
    rows.forEach((r) => add(total, r));

    const orgs = groupBy(rows, (r) => r.owner_id).map((b) => ({
      orgId: b.key,
      name: names.get(b.key) ?? "(organización borrada)",
      costUsd: b.cost,
      tokensIn: b.tokensIn,
      tokensOut: b.tokensOut,
      calls: b.calls,
      signalsProcessed: signals.get(b.key) ?? 0,
      overAlert: b.cost > ORG_MONTHLY_COST_ALERT_USD,
    }));

    return {
      month,
      alertUsd: ORG_MONTHLY_COST_ALERT_USD,
      totalCostUsd: total.cost,
      totalCalls: total.calls,
      totalErrors: total.errors,
      untariffed: untariffedOf(rows),
      byProvider: groupBy(rows, (r) => r.provider ?? "(sin proveedor)").map(({ key, ...b }) => ({
        provider: key,
        ...b,
      })),
      orgs,
    };
  });
}

// ---------------------------------------------------------------------------
// Organización
// ---------------------------------------------------------------------------

export type OrgMonthReport = {
  month: string;
  orgId: string;
  orgName: string | null;
  alertUsd: number;
  overAlert: boolean;
  costUsd: number;
  calls: number;
  errors: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  untariffed: Untariffed;
  byProvider: Array<{ provider: string } & Bucket>;
  byOperation: Array<{ operation: string } & Bucket>;
  signalsProcessed: number;
  signalsPublished: number;
  /** Procesadas este mes que hoy tienen enrich_discarded = true. */
  signalsDiscarded: number;
  /** Procesadas este mes que hoy no están publicadas (incluye las descartadas). */
  signalsNotPublished: number;
  costPerPublishedUsd: number | null;
  trend: Array<{ day: string; costUsd: number }>;
  topSignals: Array<{
    signalId: string;
    title: string | null;
    domain: string | null;
    deleted: boolean;
    costUsd: number;
    calls: number;
  }>;
};

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export async function getOrgMonth(orgId: string, month: string, now = new Date()): Promise<OrgMonthReport> {
  const { start, end } = parseMonth(month);
  // Tendencia: 30 días terminando hoy (mes en curso) o el último día del mes.
  const lastDayExclusive = now < end && now >= start ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)) : end;
  const trendStart = new Date(lastDayExclusive.getTime() - TREND_DAYS * 86_400_000);
  const from = trendStart < start ? trendStart : start;

  return withPlatformBypass(async (tx: TenantTx) => {
    const raw = await tx.$queryRaw<Array<Record<string, unknown>>>`
      SELECT owner_id, provider, model, operation,
             (created_at AT TIME ZONE 'UTC')::date AS day,
             ${AGG}
      FROM usage_events
      WHERE provider IS NOT NULL AND owner_id = ${orgId} AND created_at >= ${from} AND created_at < ${end}
      GROUP BY owner_id, provider, model, operation, (created_at AT TIME ZONE 'UTC')::date`;
    const perSignal = await tx.$queryRaw<Array<Record<string, unknown>>>`
      SELECT owner_id, signal_id, provider, model,
             (created_at AT TIME ZONE 'UTC')::date AS day,
             ${AGG}
      FROM usage_events
      WHERE provider IS NOT NULL AND owner_id = ${orgId} AND signal_id IS NOT NULL
        AND created_at >= ${start} AND created_at < ${end}
      GROUP BY owner_id, signal_id, provider, model, (created_at AT TIME ZONE 'UTC')::date`;
    const processedRows = await tx.$queryRaw<Array<{ signal_id: string }>>`
      SELECT DISTINCT signal_id FROM usage_events
      WHERE provider IS NOT NULL AND owner_id = ${orgId} AND signal_id IS NOT NULL
        AND created_at >= ${start} AND created_at < ${end}`;
    const processedIds = processedRows.map((r) => r.signal_id);

    const org = await tx.organization.findUnique({ where: { id: orgId }, select: { name: true } });
    const signalsPublished = await tx.likedItem.count({
      where: { ownerId: orgId, publishStatus: "published", publishedAt: { gte: start, lt: end } },
    });
    const processedItems = processedIds.length
      ? await tx.likedItem.findMany({
          where: { ownerId: orgId, id: { in: processedIds } },
          select: { id: true, publishStatus: true, enrichDiscarded: true },
        })
      : [];
    // Un id con eventos pero sin fila = señal borrada: cuenta como no publicada.
    const signalsDiscarded = processedItems.filter((i) => i.enrichDiscarded).length;
    const publishedNow = processedItems.filter((i) => i.publishStatus === "published").length;

    const all = raw.map((r) => costRow(normalize(r)));
    const inMonth = all.filter((r) => r.day >= start && r.day < end);

    const total = emptyBucket();
    let cacheRead = 0;
    let cacheWrite = 0;
    for (const r of inMonth) {
      add(total, r);
      cacheRead += r.cache_read;
      cacheWrite += r.cache_write;
    }

    // Tendencia: un punto por día, sin huecos.
    const perDay = new Map<string, number>();
    for (const r of all) {
      if (r.day >= trendStart && r.day < lastDayExclusive) {
        perDay.set(dayKey(r.day), (perDay.get(dayKey(r.day)) ?? 0) + (r.cost ?? 0));
      }
    }
    const trend: OrgMonthReport["trend"] = [];
    for (let i = 0; i < TREND_DAYS; i++) {
      const k = dayKey(new Date(trendStart.getTime() + i * 86_400_000));
      trend.push({ day: k, costUsd: perDay.get(k) ?? 0 });
    }

    // Top 10 señales por costo.
    const bySignal = new Map<string, { cost: number; calls: number }>();
    for (const r of perSignal.map((x) => costRow({ ...normalize(x), operation: null }))) {
      const e = bySignal.get(r.signal_id as string) ?? { cost: 0, calls: 0 };
      e.cost += r.cost ?? 0;
      e.calls += r.calls;
      bySignal.set(r.signal_id as string, e);
    }
    const top = [...bySignal.entries()]
      .sort((a, b) => b[1].cost - a[1].cost || b[1].calls - a[1].calls)
      .slice(0, 10);
    const topItems = top.length
      ? await tx.likedItem.findMany({
          where: { ownerId: orgId, id: { in: top.map(([id]) => id) } },
          select: { id: true, contentTitle: true, tweetText: true, contentUrl: true, authorHandle: true },
        })
      : [];
    const itemById = new Map(topItems.map((i) => [i.id, i]));

    const costPerPublishedUsd = signalsPublished > 0 ? total.cost / signalsPublished : null;

    return {
      month,
      orgId,
      orgName: org?.name ?? null,
      alertUsd: ORG_MONTHLY_COST_ALERT_USD,
      overAlert: total.cost > ORG_MONTHLY_COST_ALERT_USD,
      costUsd: total.cost,
      calls: total.calls,
      errors: total.errors,
      tokensIn: total.tokensIn,
      tokensOut: total.tokensOut,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      untariffed: untariffedOf(inMonth),
      byProvider: groupBy(inMonth, (r) => r.provider ?? "(sin proveedor)").map(({ key, ...b }) => ({
        provider: key,
        ...b,
      })),
      byOperation: groupBy(inMonth, (r) => r.operation ?? "other").map(({ key, ...b }) => ({
        operation: key,
        ...b,
      })),
      signalsProcessed: processedIds.length,
      signalsPublished,
      signalsDiscarded,
      signalsNotPublished: processedIds.length - publishedNow,
      costPerPublishedUsd,
      trend,
      topSignals: top.map(([id, e]) => {
        const item = itemById.get(id);
        return {
          signalId: id,
          title: item ? (item.contentTitle ?? item.tweetText.slice(0, 120)) : null,
          domain: item ? (hostOf(item.contentUrl) ?? item.authorHandle) : null,
          deleted: !item,
          costUsd: e.cost,
          calls: e.calls,
        };
      }),
    };
  });
}
