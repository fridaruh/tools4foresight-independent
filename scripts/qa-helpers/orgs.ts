/**
 * Fixtures de organización para los scripts de QA.
 *
 * Desde la Fase 1 "Organizaciones" el tenant es la ORGANIZACIÓN: `owner_id` es un
 * `organizations.id` y las FKs de dueño apuntan a `organizations(id)`. Un QA que
 * cree un usuario y llame `seedTenant(userId)` revienta por FK — no existe una
 * organización con ese id. Este módulo es la forma única de montar un tenant de
 * prueba: persona -> `createOrganization()` (org + membresía `org_admin` + cuota y
 * categorías en una transacción), igual que lo hace la platform admin.
 *
 * Limpieza: borrar a una persona YA NO borra ningún banco (solo su membresía,
 * sesiones, cuentas y API keys). Por eso `cleanup()` borra primero las
 * ORGANIZACIONES creadas (el cascade de `organizations(id)` se lleva el banco y
 * las membresías) y después las personas. Todo lo que se crea aquí lleva prefijo
 * reconocible: email `qa-<scope>-<label>-<uuid>@tools4foresight.test` y nombre de
 * org `QA <scope> <label>`.
 *
 * Uso:
 *   const fx = new QaFixtures("quota");
 *   try {
 *     const { orgId, adminUserId } = await fx.createOrg("a");
 *     const memberId = await fx.createUser("a-member");
 *     await fx.addMember(orgId, memberId);
 *     // ... withOwner(orgId, …)
 *   } finally {
 *     await fx.cleanup();
 *   }
 */
import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { withPlatformBypass } from "../../src/lib/tenant-db";
import { createOrganization, type OrgRole } from "../../src/lib/organizations";

export type QaOrg = {
  /** El ownerId de todo: lo que va a `withOwner` / `tenantClient`. */
  orgId: string;
  /** La persona que quedó como `org_admin`. NO es un ownerId. */
  adminUserId: string;
};

export class QaFixtures {
  private readonly userIds: string[] = [];
  private readonly orgIds: string[] = [];

  /** `scope` va en el email y en el nombre de la org para reconocer los restos. */
  constructor(private readonly scope: string) {}

  /** Una persona sin organización (el estado de un registro nuevo). */
  async createUser(label: string, opts: { role?: "user" | "platform_admin"; emailVerified?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    // `users` no tiene RLS; el bypass no hace falta, pero mantiene el patrón de
    // "las escrituras de fixtures van por el canal de plataforma".
    await withPlatformBypass((tx) =>
      tx.user.create({
        data: {
          id,
          name: `QA ${this.scope} ${label}`,
          email: `qa-${this.scope}-${label}-${id}@tools4foresight.test`,
          role: opts.role ?? "user",
          // Aceptar invitaciones exige correo verificado: los fixtures lo están salvo que el caso diga lo contrario.
          emailVerified: opts.emailVerified ?? true,
        },
      }),
    );
    this.userIds.push(id);
    return id;
  }

  /** Registra para limpieza un usuario creado por otro camino (p. ej. signUpEmail). */
  trackUser(userId: string): void {
    this.userIds.push(userId);
  }

  /** Registra para limpieza una org creada por otro camino. */
  trackOrg(orgId: string): void {
    this.orgIds.push(orgId);
  }

  /**
   * Persona nueva + organización con esa persona como `org_admin`, con el banco
   * sembrado (cuota + catálogo de categorías) por `createOrganization`.
   */
  async createOrg(label: string, opts: { focus?: string; adminUserId?: string } = {}): Promise<QaOrg> {
    const adminUserId = opts.adminUserId ?? (await this.createUser(`${label}-admin`));
    const org = await createOrganization({
      name: `QA ${this.scope} ${label}`,
      focus: opts.focus ?? null,
      adminUserId,
    });
    this.orgIds.push(org.orgId);
    return { orgId: org.orgId, adminUserId };
  }

  /**
   * Agrega una membresía directa. `createOrganization` se niega a dar una segunda
   * membresía; aquí no hay ese chequeo a propósito, para poder fabricar el estado
   * `many` que los guards tienen que rechazar.
   */
  async addMember(orgId: string, userId: string, role: OrgRole = "member"): Promise<void> {
    await prisma.membership.create({ data: { orgId, userId, role } });
  }

  /**
   * Borra todo lo creado: primero las organizaciones (cascade: banco completo y
   * membresías), después las personas. Si falla, lanza: un QA que deja basura en
   * la base no está verde.
   */
  async cleanup(): Promise<void> {
    if (this.orgIds.length > 0) {
      await withPlatformBypass(
        (tx) => tx.organization.deleteMany({ where: { id: { in: this.orgIds } } }),
        { timeoutMs: 60_000 },
      );
    }
    if (this.userIds.length > 0) {
      await withPlatformBypass((tx) => tx.user.deleteMany({ where: { id: { in: this.userIds } } }));
    }
    console.log(
      `\n[cleanup] ${this.orgIds.length} organización(es) y ${this.userIds.length} persona(s) de prueba borradas`,
    );
  }
}
