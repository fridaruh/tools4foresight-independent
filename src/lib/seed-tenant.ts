/**
 * Siembra el banco (tenant) de una organización recién creada.
 *
 * Desde la Fase 1 de Organizaciones el tenant es la ORGANIZACIÓN, no el usuario:
 * `ownerId` aquí es un `organizations.id`. Esta función ya NO se llama al
 * registrarse una persona (un registro sin membresía no tiene banco); la llama
 * `createOrganization()` de src/lib/organizations.ts, dentro de su misma
 * transacción.
 *
 * Qué deja listo:
 *   - `UserQuota` (nombre histórico; es la cuota de la org) con los límites
 *     default del plan (backfill 3 meses / 3 páginas, 2 páginas de X al día, 150
 *     items de análisis al día).
 *   - El catálogo de categorías: una copia por organización de la plantilla
 *     genérica de src/config/categories.ts, editable desde /categorias.
 *
 * Lo que NO siembra: `PromptSetting`. Esa tabla guarda solo overrides; sin fila
 * rige el default de src/lib/analysis-prompts.ts, y sembrar copias vacías haría que
 * un cambio en el default nunca llegue a las organizaciones existentes.
 *
 * Es idempotente (`skipDuplicates` + `upsert`): si alguien lo re-corre sobre una
 * org vieja, no duplica nada.
 */
import { CATEGORIES } from "@/config/categories";
import { withPlatformBypass, type TenantTx } from "@/lib/tenant-db";

/** Cuándo se reinician los contadores diarios de la cuota. */
function nextWindowReset(from: Date = new Date()): Date {
  const reset = new Date(from);
  reset.setUTCHours(0, 0, 0, 0);
  reset.setUTCDate(reset.getUTCDate() + 1);
  return reset;
}

/**
 * Siembra cuota + categorías de `ownerId` (un id de organización) usando un `tx`
 * que el caller ya abrió con permiso de escritura sobre ese tenant
 * (`withPlatformBypass` o `withOwner(ownerId, …)`).
 */
export async function seedTenantTx(tx: TenantTx, ownerId: string): Promise<void> {
  if (!ownerId) throw new Error("seedTenant: falta ownerId (id de organización)");

  await tx.userQuota.upsert({
    where: { ownerId },
    create: { ownerId, windowResetAt: nextWindowReset() },
    update: {},
  });

  await tx.category.createMany({
    data: CATEGORIES.map((category, index) => ({
      ownerId,
      name: category.name,
      description: category.description,
      examples: category.examples,
      position: index,
      isFallback: category.isFallback ?? false,
    })),
    skipDuplicates: true,
  });
}

/**
 * Igual que `seedTenantTx`, abriendo su propia transacción con
 * `withPlatformBypass` (no hay sesión de la cual sacar `app.owner_id`). La
 * organización `ownerId` tiene que existir ya: las FKs de dueño apuntan a
 * `organizations(id)`.
 */
export async function seedTenant(ownerId: string): Promise<void> {
  await withPlatformBypass((tx) => seedTenantTx(tx, ownerId));
}
