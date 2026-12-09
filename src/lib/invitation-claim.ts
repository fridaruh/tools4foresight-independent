/**
 * Alta por invitación SIN correo de verificación (POST /api/invitations/claim).
 *
 * Por qué existe: el registro normal (/registro) exige verificar el correo
 * (`requireEmailVerification` en src/lib/auth.ts) y aceptar una invitación también
 * (`acceptInvitation`). Si el proveedor de correo falla, nadie nuevo puede entrar.
 *
 * Por qué es seguro: solo aplica a invitaciones `kind=email` pendientes. Esas son de
 * UN uso, caducan en 7 días, están atadas a UNA dirección y el token solo se
 * guarda como hash. El email sale SIEMPRE de la invitación, nunca del body: tener el
 * enlace (que pasó quien invitó, por correo o a mano) sustituye a abrir el correo de
 * verificación. Las de `kind=link` NO sirven aquí (no están acotadas a un correo).
 *
 * Cuentas existentes con ese email:
 *   - verificada: no se toca (409 `account_exists`); entra por /login y acepta.
 *   - sin verificar: mismo criterio anti pre-secuestro que el magic link de
 *     auth.ts — se descartan su credencial y sus sesiones (una cuenta sin verificar
 *     no puede tener sesión por contraseña) y queda la contraseña nueva.
 */
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  acceptInvitation,
  assertClaimable,
  getInvitationPreview,
  InvitationError,
  isWellFormedToken,
  parseClaimInput,
  type AcceptedInvitation,
} from "@/lib/invitations";

export async function claimInvitation(input: { token: unknown; body: unknown }): Promise<AcceptedInvitation> {
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (!isWellFormedToken(token)) {
    throw new InvitationError("invalid_token", "Ese enlace de invitación no es válido.");
  }
  const { name, password } = parseClaimInput(input.body);

  const preview = await getInvitationPreview(token);
  if (!preview.found) throw new InvitationError("not_found", "Esa invitación no existe.");
  const email = assertClaimable(preview);

  const ctx = await auth.$context;
  const passwordHash = await ctx.password.hash(password);

  const existing = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true, emailVerified: true },
  });
  if (existing?.emailVerified) {
    throw new InvitationError(
      "account_exists",
      `Ya existe una cuenta con ${email}. Entra con tu contraseña y acepta la invitación.`,
    );
  }

  let userId: string;
  if (existing) {
    userId = existing.id;
    await prisma.$transaction([
      prisma.account.deleteMany({ where: { userId, providerId: "credential" } }),
      prisma.session.deleteMany({ where: { userId } }),
      prisma.user.update({ where: { id: userId }, data: { name, emailVerified: true } }),
    ]);
  } else {
    const created = await ctx.internalAdapter.createUser({ email, name, emailVerified: true, role: "user" });
    userId = created.id;
  }
  await ctx.internalAdapter.linkAccount({
    userId,
    providerId: "credential",
    accountId: userId,
    password: passwordHash,
  });

  // Si aceptar falla (p. ej. ya pertenece a otra org) la cuenta queda creada y el
  // enlace sigue pendiente: reintentar no duplica nada (la cuenta ya está verificada
  // y responde `account_exists`; entra por /login).
  const accepted = await acceptInvitation({ token, userId });

  // Abre sesión: el plugin nextCookies pone la cookie en la respuesta.
  await auth.api.signInEmail({ body: { email: existing?.email ?? email, password }, headers: await headers() });
  return accepted;
}
