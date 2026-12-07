/**
 * Lógica del panel `/admin`, extraída de la página y de las routes para poder
 * probarla sin HTTP (ver scripts/qa-admin.ts) y para que ninguna de las dos
 * reimplemente las mismas queries.
 *
 * El tenant es la ORGANIZACIÓN: `ownerId` de las tablas del banco = `organizations.id`.
 * El panel lista organizaciones (no personas).
 *
 * `getAdminOverview` y `updateTenantQuota` reciben `tx` (un `TenantTx`): el caller
 * abre SIEMPRE `withPlatformBypass` (leer "todas las orgs" es cross-tenant).
 *
 * Las funciones de organización/membresía (`updateOrganization`, `addMember`,
 * ...) usan el `prisma` global: `organizations` y `memberships` no tienen RLS
 * (ver src/lib/organizations.ts) y todas llevan el `orgId` (y `userId` cuando
 * aplica) en el `where`. La única lectura sin id es el listado del overview
 * (platform_admin).
 *
 * Sin N+1: el overview sale de un puñado de queries agregadas, nunca una por org.
 */
import { prisma } from "@/lib/prisma";
import type { TenantTx } from "@/lib/tenant-db";
import {
  AlreadyInOrganizationError,
  createOrganization,
  normalizeOrgRole,
  type OrgBilling,
  type OrgRole,
} from "@/lib/organizations";

export class AdminServiceError extends Error {
  status: number;
  /** Código estable para que la UI/QA distingan casos sin parsear el mensaje. */
  code: string;
  constructor(message: string, status: number, code = "bad_request") {
    super(message);
    this.name = "AdminServiceError";
    this.status = status;
    this.code = code;
  }
}

/** Cuánto para atrás cuenta "actividad reciente" / "uso reciente". */
const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const USAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export type TenantUsageBreakdown = {
  /** UsageEvent kind=x_page: páginas de X leídas en los últimos 30 días. */
  xPageCalls: number;
  /** UsageEvent kind=ollama_call: llamadas a Ollama (categorizar/PESTEL/analizar). */
  ollamaCalls: number;
  /** UsageEvent kind=openai_embed: embeddings del grafo. */
  openaiEmbed: { calls: number; tokensIn: number; tokensOut: number };
};

export type TenantLastJobRun = {
  job: string;
  status: string;
  at: Date;
} | null;

export type AdminOrgMember = {
  userId: string;
  name: string;
  email: string;
  role: OrgRole;
};

export type AdminTenantRow = {
  /** id de la organización = ownerId del banco. */
  orgId: string;
  name: string;
  focus: string | null;
  billing: OrgBilling;
  createdAt: Date;
  members: AdminOrgMember[];
  xConnected: boolean;
  xUsername: string | null;
  itemsTotal: number;
  itemsPublished: number;
  lastJobRun: TenantLastJobRun;
  pipelineEnabled: boolean;
  quota: {
    xPagesPerDay: number;
    xBackfillPages: number;
    xBackfillMonths: number;
    analyzeItemsPerDay: number;
  } | null;
  usage30d: TenantUsageBreakdown;
};

export type AdminTotals = {
  tenants: number;
  /** Organizaciones con al menos un JobRun status=ok en los últimos 7 días. */
  active7d: number;
  /** Suma de UsageEvent kind=x_page, units, de hoy (00:00 UTC en adelante). */
  xPagesToday: number;
  /** Suma de tokens (in+out) de UsageEvent kind=openai_embed, últimos 30 días. */
  openaiTokens30d: number;
};

export type AdminOverview = {
  totals: AdminTotals;
  tenants: AdminTenantRow[];
};

function emptyUsage(): TenantUsageBreakdown {
  return {
    xPageCalls: 0,
    ollamaCalls: 0,
    openaiEmbed: { calls: 0, tokensIn: 0, tokensOut: 0 },
  };
}

function todayStartUtc(): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function normalizeBilling(raw: unknown): OrgBilling {
  return raw === "stripe" ? "stripe" : "manual";
}

/**
 * Todo lo que pinta `/admin`: la lista de organizaciones con su uso agregado y
 * los totales de cabecera.
 */
export async function getAdminOverview(tx: TenantTx): Promise<AdminOverview> {
  const now = new Date();
  const activeCutoff = new Date(now.getTime() - ACTIVE_WINDOW_MS);
  const usageCutoff = new Date(now.getTime() - USAGE_WINDOW_MS);
  const todayStart = todayStartUtc();

  const [
    orgs,
    itemCounts,
    publishedCounts,
    lastJobRuns,
    activeOwners,
    usage30d,
    xPagesTodayAgg,
  ] = await Promise.all([
    tx.organization.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        focus: true,
        billing: true,
        createdAt: true,
        memberships: {
          orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
          select: {
            role: true,
            user: { select: { id: true, name: true, email: true } },
          },
        },
        xAuthToken: { select: { xUsername: true } },
        quota: {
          select: {
            xPagesPerDay: true,
            xBackfillPages: true,
            xBackfillMonths: true,
            analyzeItemsPerDay: true,
            pipelineEnabled: true,
          },
        },
      },
    }),
    tx.likedItem.groupBy({ by: ["ownerId"], _count: { _all: true } }),
    tx.likedItem.groupBy({
      by: ["ownerId"],
      where: { publishStatus: "published" },
      _count: { _all: true },
    }),
    // `findMany` con `distinct` sobre `ownerId`, ordenado por `startedAt` desc:
    // el JobRun más reciente de cada org, sin una query por org.
    tx.jobRun.findMany({
      distinct: ["ownerId"],
      orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
      select: { ownerId: true, job: true, status: true, startedAt: true, createdAt: true },
    }),
    tx.jobRun.findMany({
      where: { status: "ok", startedAt: { gte: activeCutoff } },
      distinct: ["ownerId"],
      select: { ownerId: true },
    }),
    tx.usageEvent.groupBy({
      by: ["ownerId", "kind"],
      where: { createdAt: { gte: usageCutoff } },
      _count: { _all: true },
      _sum: { tokensIn: true, tokensOut: true },
    }),
    tx.usageEvent.aggregate({
      where: { kind: "x_page", createdAt: { gte: todayStart } },
      _sum: { units: true },
    }),
  ]);

  const itemsByOwner = new Map(itemCounts.map((r) => [r.ownerId, r._count._all]));
  const publishedByOwner = new Map(publishedCounts.map((r) => [r.ownerId, r._count._all]));
  const lastJobRunByOwner = new Map(
    lastJobRuns.map((r) => [r.ownerId, { job: r.job, status: r.status, at: r.startedAt ?? r.createdAt }]),
  );
  const activeOwnerIds = new Set(activeOwners.map((r) => r.ownerId));

  const usageByOwner = new Map<string, TenantUsageBreakdown>();
  let openaiTokens30d = 0;
  for (const row of usage30d) {
    const usage = usageByOwner.get(row.ownerId) ?? emptyUsage();
    const count = row._count._all;
    const tokensIn = row._sum.tokensIn ?? 0;
    const tokensOut = row._sum.tokensOut ?? 0;

    if (row.kind === "x_page") usage.xPageCalls += count;
    else if (row.kind === "ollama_call") usage.ollamaCalls += count;
    else if (row.kind === "openai_embed") {
      usage.openaiEmbed.calls += count;
      usage.openaiEmbed.tokensIn += tokensIn;
      usage.openaiEmbed.tokensOut += tokensOut;
      openaiTokens30d += tokensIn + tokensOut;
    }
    usageByOwner.set(row.ownerId, usage);
  }

  const tenants: AdminTenantRow[] = orgs.map((o) => ({
    orgId: o.id,
    name: o.name,
    focus: o.focus,
    billing: normalizeBilling(o.billing),
    createdAt: o.createdAt,
    members: o.memberships.map((m) => ({
      userId: m.user.id,
      name: m.user.name,
      email: m.user.email,
      role: normalizeOrgRole(m.role),
    })),
    xConnected: o.xAuthToken !== null,
    xUsername: o.xAuthToken?.xUsername ?? null,
    itemsTotal: itemsByOwner.get(o.id) ?? 0,
    itemsPublished: publishedByOwner.get(o.id) ?? 0,
    lastJobRun: lastJobRunByOwner.get(o.id) ?? null,
    pipelineEnabled: o.quota?.pipelineEnabled ?? false,
    quota: o.quota
      ? {
          xPagesPerDay: o.quota.xPagesPerDay,
          xBackfillPages: o.quota.xBackfillPages,
          xBackfillMonths: o.quota.xBackfillMonths,
          analyzeItemsPerDay: o.quota.analyzeItemsPerDay,
        }
      : null,
    usage30d: usageByOwner.get(o.id) ?? emptyUsage(),
  }));

  const totals: AdminTotals = {
    tenants: orgs.length,
    active7d: activeOwnerIds.size,
    xPagesToday: xPagesTodayAgg._sum.units ?? 0,
    openaiTokens30d,
  };

  return { totals, tenants };
}

// --- Organizaciones y miembros ----------------------------------------------

const MAX_NAME = 120;
const MAX_FOCUS = 4000;

export function parseBilling(raw: unknown): OrgBilling {
  if (raw === "stripe" || raw === "manual") return raw;
  throw new AdminServiceError("billing debe ser 'stripe' o 'manual'", 400, "invalid_billing");
}

export function parseOrgRole(raw: unknown): OrgRole {
  if (raw === "org_admin" || raw === "member") return raw;
  throw new AdminServiceError("role debe ser 'org_admin' o 'member'", 400, "invalid_role");
}

function parseEmail(raw: unknown): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) {
    throw new AdminServiceError("Falta un email válido", 400, "invalid_email");
  }
  return email;
}

function parseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new AdminServiceError("El nombre no puede ir vacío", 400, "invalid_name");
  if (name.length > MAX_NAME) {
    throw new AdminServiceError(`El nombre no puede pasar de ${MAX_NAME} caracteres`, 400, "invalid_name");
  }
  return name;
}

function parseFocus(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new AdminServiceError("focus debe ser texto", 400, "invalid_focus");
  const focus = raw.trim();
  if (focus.length > MAX_FOCUS) {
    throw new AdminServiceError(`El enfoque no puede pasar de ${MAX_FOCUS} caracteres`, 400, "invalid_focus");
  }
  return focus || null;
}

/** Busca a una persona por email (global, case-insensitive). Error claro si no existe. */
async function findUserByEmail(email: string): Promise<{ id: string; name: string; email: string }> {
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, name: true, email: true },
  });
  if (!user) {
    throw new AdminServiceError(
      "Esa persona debe registrarse primero: no existe una cuenta con ese email.",
      404,
      "user_not_found",
    );
  }
  return user;
}

function alreadyInOrg(): AdminServiceError {
  return new AdminServiceError(
    "Esa persona ya pertenece a una organización. Hoy cada persona pertenece a una sola.",
    409,
    "already_in_organization",
  );
}

export type CreateOrganizationBody = {
  name: string;
  focus: string | null;
  adminEmail: string;
  billing: OrgBilling;
};

/** Valida el body de `POST /api/admin/organizations`. */
export function parseCreateOrganizationBody(body: unknown): CreateOrganizationBody {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    name: parseName(b.name),
    focus: parseFocus(b.focus),
    adminEmail: parseEmail(b.adminEmail),
    billing: b.billing === undefined ? "manual" : parseBilling(b.billing),
  };
}

/**
 * Crea la organización y deja como primer `org_admin` a la persona con ese email.
 * La persona tiene que existir (si no: 404 `user_not_found`) y no tener ya una
 * organización (409 `already_in_organization`).
 */
export async function createOrganizationByAdminEmail(input: CreateOrganizationBody) {
  const user = await findUserByEmail(input.adminEmail);
  try {
    return await createOrganization({
      name: input.name,
      focus: input.focus,
      adminUserId: user.id,
      billing: input.billing,
    });
  } catch (error) {
    if (error instanceof AlreadyInOrganizationError) throw alreadyInOrg();
    throw error;
  }
}

export type OrganizationPatch = Partial<{ name: string; focus: string | null; billing: OrgBilling }>;

/** Valida el body de `PATCH /api/admin/organizations/[id]`. */
export function parseOrganizationPatch(body: unknown): OrganizationPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: OrganizationPatch = {};
  if (b.name !== undefined) patch.name = parseName(b.name);
  if (b.focus !== undefined) patch.focus = parseFocus(b.focus);
  if (b.billing !== undefined) patch.billing = parseBilling(b.billing);
  if (Object.keys(patch).length === 0) throw new AdminServiceError("Nada que actualizar", 400);
  return patch;
}

/** Edita nombre / enfoque / billing de una organización. 404 si no existe. */
export async function updateOrganization(orgId: string, patch: OrganizationPatch) {
  const updated = await prisma.organization.updateMany({ where: { id: orgId }, data: patch });
  if (updated.count === 0) {
    throw new AdminServiceError("La organización no existe", 404, "organization_not_found");
  }
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, name: true, focus: true, billing: true },
  });
  if (!org) throw new AdminServiceError("La organización no existe", 404, "organization_not_found");
  return { orgId: org.id, name: org.name, focus: org.focus, billing: normalizeBilling(org.billing) };
}

/** Valida el body de `POST .../members`. */
export function parseAddMemberBody(body: unknown): { email: string; role: OrgRole } {
  const b = (body ?? {}) as Record<string, unknown>;
  return { email: parseEmail(b.email), role: b.role === undefined ? "member" : parseOrgRole(b.role) };
}

/**
 * Agrega a una persona EXISTENTE (por email) a la organización. "Una org por
 * persona": si ya tiene cualquier membresía (en esta o en otra) -> 409.
 */
export async function addMember(orgId: string, email: string, role: OrgRole): Promise<AdminOrgMember> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new AdminServiceError("La organización no existe", 404, "organization_not_found");

  const user = await findUserByEmail(email);
  const existing = await prisma.membership.findFirst({
    where: { userId: user.id },
    select: { id: true },
  });
  if (existing) throw alreadyInOrg();

  await prisma.membership.create({ data: { userId: user.id, orgId, role } });
  return { userId: user.id, name: user.name, email: user.email, role };
}

async function requireMembership(orgId: string, userId: string) {
  const m = await prisma.membership.findFirst({
    where: { orgId, userId },
    select: { id: true, role: true },
  });
  if (!m) throw new AdminServiceError("Esa persona no es miembro de la organización", 404, "membership_not_found");
  return m;
}

/** Una organización no puede quedarse sin ningún org_admin. */
async function assertNotLastAdmin(orgId: string, membershipId: string) {
  const otherAdmins = await prisma.membership.count({
    where: { orgId, role: "org_admin", id: { not: membershipId } },
  });
  if (otherAdmins === 0) {
    throw new AdminServiceError(
      "Es el último org_admin: nombra a otro antes de cambiarlo o quitarlo.",
      409,
      "last_org_admin",
    );
  }
}

export async function setMemberRole(orgId: string, userId: string, role: OrgRole): Promise<void> {
  const m = await requireMembership(orgId, userId);
  if (m.role === "org_admin" && role !== "org_admin") await assertNotLastAdmin(orgId, m.id);
  await prisma.membership.updateMany({ where: { id: m.id, orgId, userId }, data: { role } });
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  const m = await requireMembership(orgId, userId);
  if (m.role === "org_admin") await assertNotLastAdmin(orgId, m.id);
  await prisma.membership.deleteMany({ where: { id: m.id, orgId, userId } });
}

// --- Cuota ------------------------------------------------------------------

export type TenantQuotaPatch = Partial<{
  xPagesPerDay: number;
  xBackfillPages: number;
  xBackfillMonths: number;
  analyzeItemsPerDay: number;
  pipelineEnabled: boolean;
}>;

function isFiniteNonNegativeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && Number.isInteger(n) && n >= 0;
}

/** Valida el body de `PATCH /api/admin/tenants/[id]` y descarta lo que no cuadra. */
export function parseTenantQuotaPatch(body: unknown): TenantQuotaPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: TenantQuotaPatch = {};

  if (b.xPagesPerDay !== undefined) {
    if (!isFiniteNonNegativeInt(b.xPagesPerDay)) {
      throw new AdminServiceError("xPagesPerDay debe ser un entero ≥ 0", 400);
    }
    patch.xPagesPerDay = b.xPagesPerDay;
  }
  if (b.xBackfillPages !== undefined) {
    if (!isFiniteNonNegativeInt(b.xBackfillPages)) {
      throw new AdminServiceError("xBackfillPages debe ser un entero ≥ 0", 400);
    }
    patch.xBackfillPages = b.xBackfillPages;
  }
  if (b.xBackfillMonths !== undefined) {
    if (!isFiniteNonNegativeInt(b.xBackfillMonths)) {
      throw new AdminServiceError("xBackfillMonths debe ser un entero ≥ 0", 400);
    }
    patch.xBackfillMonths = b.xBackfillMonths;
  }
  if (b.analyzeItemsPerDay !== undefined) {
    if (!isFiniteNonNegativeInt(b.analyzeItemsPerDay)) {
      throw new AdminServiceError("analyzeItemsPerDay debe ser un entero ≥ 0", 400);
    }
    patch.analyzeItemsPerDay = b.analyzeItemsPerDay;
  }
  if (b.pipelineEnabled !== undefined) {
    if (typeof b.pipelineEnabled !== "boolean") {
      throw new AdminServiceError("pipelineEnabled debe ser boolean", 400);
    }
    patch.pipelineEnabled = b.pipelineEnabled;
  }

  if (Object.keys(patch).length === 0) {
    throw new AdminServiceError("Nada que actualizar", 400);
  }

  return patch;
}

/**
 * Edita la `UserQuota` de una organización desde el panel de plataforma. 404 si el
 * tenant no existe o todavía no tiene fila de cuota (no debería pasar:
 * `seedTenant` la crea al alta, pero una cuenta sembrada a mano podría no
 * tenerla).
 */
export async function updateTenantQuota(
  tx: TenantTx,
  orgId: string,
  patch: TenantQuotaPatch,
): Promise<AdminTenantRow["quota"] & { pipelineEnabled: boolean }> {
  const updated = await tx.userQuota.updateMany({ where: { ownerId: orgId }, data: patch });
  if (updated.count === 0) {
    throw new AdminServiceError("No hay cuota para esta organización", 404);
  }
  const quota = await tx.userQuota.findUnique({ where: { ownerId: orgId } });
  if (!quota) throw new AdminServiceError("No hay cuota para esta organización", 404);

  return {
    xPagesPerDay: quota.xPagesPerDay,
    xBackfillPages: quota.xBackfillPages,
    xBackfillMonths: quota.xBackfillMonths,
    analyzeItemsPerDay: quota.analyzeItemsPerDay,
    pipelineEnabled: quota.pipelineEnabled,
  };
}
