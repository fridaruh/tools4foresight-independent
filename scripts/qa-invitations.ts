/**
 * QA de invitaciones a organizaciones (src/lib/invitations.ts).
 *
 *   npm run qa:invitations
 *
 * Contra la base real (DATABASE_URL = t4f_app), con fixtures `qa-invite-…`. El
 * envío de correo se reemplaza por un transporte en memoria (`setEmailTransport`):
 * nunca sale un correo de verdad. Comprueba:
 *
 *   1. Quién invita: org_admin a su org sí; org_admin a OTRA org no; member no;
 *      platform_admin a cualquiera.
 *   2. Por correo (aceptar exige correo verificado -> email_not_verified): se guarda solo el hash (32 bytes -> 43 chars base64url); el
 *      correo lleva el enlace; aceptar con el email correcto crea la membresía con
 *      el rol elegido; con otro email -> wrong_email; reuso -> already_used.
 *   3. Expirada -> expired; revocada -> revoked (y revocar es por org: el id de una
 *      invitación de otra org da not_found).
 *   4. Re-invitar al mismo email revoca la pendiente anterior.
 *   5. Enlace: entra siempre como member; tope de usos -> exhausted; revocable.
 *   6. Una org por persona: quien ya tiene org -> already_in_other_organization y
 *      no se crea la segunda membresía; ya miembro -> already_member.
 *   7. Concurrencia: N aceptaciones simultáneas de un enlace con tope K dejan
 *      exactamente K membresías nuevas; dos invitaciones de orgs distintas
 *      aceptadas a la vez por la misma persona dejan UNA membresía.
 *   8. Sin RESEND_API_KEY `sendEmail` no manda, no lanza y lo dice.
 *   9. La tabla `invitations` existe, no tiene RLS y tiene el CHECK de forma.
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { setEmailTransport, sendEmail, type OutgoingEmail } from "../src/lib/email/send";
import {
  acceptInvitation,
  createEmailInvitation,
  createLinkInvitation,
  getInvitationPreview,
  hashInvitationToken,
  InvitationError,
  listInvitations,
  revokeInvitation,
  type InviteActor,
} from "../src/lib/invitations";
import { QaFixtures } from "./qa-helpers/orgs";

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function expectCode(name: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(name, false, "no lanzó");
  } catch (error) {
    check(
      name,
      error instanceof InvitationError && error.code === code,
      error instanceof InvitationError ? `code=${error.code}` : String(error),
    );
  }
}

const BASE = "https://qa.tools4foresight.test";
const outbox: OutgoingEmail[] = [];

function tokenFromUrl(url: string): string {
  const m = url.match(/\/invitacion\/([A-Za-z0-9_-]+)$/);
  if (!m) throw new Error(`URL sin token: ${url}`);
  return m[1];
}

function lastTokenTo(email: string): string {
  const mail = [...outbox].reverse().find((m) => m.to === email);
  if (!mail) throw new Error(`no hay correo para ${email}`);
  const m = mail.text.match(/\/invitacion\/([A-Za-z0-9_-]{43})/);
  if (!m) throw new Error("el correo no trae el enlace");
  return m[1];
}

async function userEmail(userId: string): Promise<string> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  return u.email;
}

async function membershipsOf(userId: string) {
  return prisma.membership.findMany({ where: { userId }, select: { orgId: true, role: true } });
}

async function main() {
  setEmailTransport(async (m) => {
    outbox.push(m);
    return { sent: true, id: `qa-${outbox.length}` };
  });

  const fx = new QaFixtures("invite");
  try {
    const A = await fx.createOrg("a");
    const B = await fx.createOrg("b");
    const memberA = await fx.createUser("a-member");
    await fx.addMember(A.orgId, memberA, "member");
    const platform = await fx.createUser("platform", { role: "platform_admin" });

    const adminA: InviteActor = { userId: A.adminUserId, platformRole: "user", orgId: A.orgId, orgRole: "org_admin" };
    const memberActor: InviteActor = { userId: memberA, platformRole: "user", orgId: A.orgId, orgRole: "member" };
    const platformActor: InviteActor = { userId: platform, platformRole: "platform_admin", orgId: null, orgRole: null };

    // --- 1. Quién invita --------------------------------------------------------
    await expectCode("org_admin NO puede invitar a otra organización", "forbidden", () =>
      createEmailInvitation({ actor: adminA, orgId: B.orgId, email: "x@qa.test", role: "member", baseUrl: BASE }),
    );
    await expectCode("org_admin NO puede crear enlace para otra organización", "forbidden", () =>
      createLinkInvitation({ actor: adminA, orgId: B.orgId, maxUses: 1, expiresInDays: 1, baseUrl: BASE }),
    );
    await expectCode("org_admin NO puede listar invitaciones de otra organización", "forbidden", () =>
      listInvitations(adminA, B.orgId),
    );
    await expectCode("member NO puede invitar (ni a su propia org)", "forbidden", () =>
      createEmailInvitation({ actor: memberActor, orgId: A.orgId, email: "x@qa.test", role: "member", baseUrl: BASE }),
    );
    await expectCode("member NO puede crear enlaces", "forbidden", () =>
      createLinkInvitation({ actor: memberActor, orgId: A.orgId, maxUses: 1, expiresInDays: 1, baseUrl: BASE }),
    );

    // --- 2. Por correo --------------------------------------------------------------
    const invitee = await fx.createUser("invitee");
    const inviteeEmail = await userEmail(invitee);
    const before = outbox.length;
    const emailInv = await createEmailInvitation({
      actor: adminA,
      orgId: A.orgId,
      email: inviteeEmail.toUpperCase(),
      role: "org_admin",
      baseUrl: BASE,
    });
    check("invitación por correo creada y el correo 'salió' por el transporte", emailInv.email.sent && outbox.length === before + 1);
    check("con correo enviado no se devuelve enlace de respaldo", emailInv.fallbackUrl === null);
    const tokenEmail = lastTokenTo(inviteeEmail);
    const mail = outbox[outbox.length - 1];
    check("el correo es en español y nombra a la organización", /Invitación a QA invite a/.test(mail.subject) && mail.html.includes("lang=\"es\""));
    const row = await prisma.invitation.findUniqueOrThrow({ where: { id: emailInv.invitation.id } });
    check("solo se guarda el hash del token (sha256 hex), nunca el token", row.tokenHash === hashInvitationToken(tokenEmail) && row.tokenHash.length === 64 && !JSON.stringify(row).includes(tokenEmail));
    check("token de 32 bytes (43 chars base64url)", tokenEmail.length === 43);
    check("email guardado en minúsculas, max_uses=1, expira en ~7 días", row.email === inviteeEmail.toLowerCase() && row.maxUses === 1 && Math.abs(row.expiresAt.getTime() - Date.now() - 7 * 864e5) < 60_000);

    const preview = await getInvitationPreview(tokenEmail);
    check("preview: vigente, de la org A, rol org_admin", preview.found && preview.status === "pending" && preview.orgId === A.orgId && preview.role === "org_admin");

    const wrong = await fx.createUser("wrong-email");
    await expectCode("aceptar por correo con OTRO email -> wrong_email", "wrong_email", () =>
      acceptInvitation({ token: tokenEmail, userId: wrong }),
    );
    check("…y no creó membresía", (await membershipsOf(wrong)).length === 0);

    // Correo sin verificar (registro con contraseña con un correo ajeno): no entra.
    const unverified = await fx.createUser("unverified", { emailVerified: false });
    const unverifiedEmail = await userEmail(unverified);
    await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: unverifiedEmail, role: "member", baseUrl: BASE });
    await expectCode("aceptar con el correo invitado SIN verificar -> email_not_verified", "email_not_verified", () =>
      acceptInvitation({ token: lastTokenTo(unverifiedEmail), userId: unverified }),
    );
    check("…y no creó membresía", (await membershipsOf(unverified)).length === 0);
    await prisma.user.update({ where: { id: unverified }, data: { emailVerified: true } });
    await acceptInvitation({ token: lastTokenTo(unverifiedEmail), userId: unverified });
    check("verificado el correo, la misma invitación sí se acepta", (await membershipsOf(unverified)).length === 1);

    const accepted = await acceptInvitation({ token: tokenEmail, userId: invitee });
    const inviteeMs = await membershipsOf(invitee);
    check("aceptar con el email correcto crea la membresía con el rol elegido", accepted.orgId === A.orgId && inviteeMs.length === 1 && inviteeMs[0].role === "org_admin");
    const rowAfter = await prisma.invitation.findUniqueOrThrow({ where: { id: emailInv.invitation.id } });
    check("queda registrada quién la aceptó y cuándo", rowAfter.acceptedByUserId === invitee && rowAfter.acceptedAt !== null && rowAfter.uses === 1);

    const other = await fx.createUser("reuse");
    await expectCode("reusar una invitación por correo -> already_used", "already_used", () =>
      acceptInvitation({ token: tokenEmail, userId: other }),
    );
    await expectCode("token mal formado -> invalid_token", "invalid_token", () => acceptInvitation({ token: "abc", userId: other }));
    await expectCode("token bien formado pero inexistente -> not_found", "not_found", () =>
      acceptInvitation({ token: "A".repeat(43), userId: other }),
    );

    // --- 3. Expirada y revocada ----------------------------------------------------
    const expUser = await fx.createUser("expired");
    const expEmail = await userEmail(expUser);
    const expInv = await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: expEmail, role: "member", baseUrl: BASE });
    await prisma.invitation.updateMany({ where: { id: expInv.invitation.id, orgId: A.orgId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectCode("invitación expirada -> expired", "expired", () => acceptInvitation({ token: lastTokenTo(expEmail), userId: expUser }));

    const revUser = await fx.createUser("revoked");
    const revEmail = await userEmail(revUser);
    const revInv = await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: revEmail, role: "member", baseUrl: BASE });
    await expectCode("revocar con el orgId de OTRA org -> not_found (revocar es por org)", "not_found", () =>
      revokeInvitation(platformActor, B.orgId, revInv.invitation.id),
    );
    await revokeInvitation(adminA, A.orgId, revInv.invitation.id);
    await expectCode("invitación revocada -> revoked", "revoked", () => acceptInvitation({ token: lastTokenTo(revEmail), userId: revUser }));
    check("…y no creó membresía", (await membershipsOf(revUser)).length === 0);

    // --- 4. Re-invitar revoca la pendiente anterior ---------------------------------
    const reUser = await fx.createUser("reinvite");
    const reEmail = await userEmail(reUser);
    await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: reEmail, role: "member", baseUrl: BASE });
    const firstToken = lastTokenTo(reEmail);
    await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: reEmail, role: "member", baseUrl: BASE });
    const secondToken = lastTokenTo(reEmail);
    await expectCode("re-invitar revoca la invitación anterior al mismo email", "revoked", () =>
      acceptInvitation({ token: firstToken, userId: reUser }),
    );
    const reAccepted = await acceptInvitation({ token: secondToken, userId: reUser });
    check("…y la nueva sí sirve", reAccepted.orgId === A.orgId);
    await expectCode("invitar por correo a alguien que ya es miembro -> already_member", "already_member", () =>
      createEmailInvitation({ actor: adminA, orgId: A.orgId, email: reEmail, role: "member", baseUrl: BASE }),
    );

    // --- 5. Enlace ------------------------------------------------------------------
    const link = await createLinkInvitation({ actor: platformActor, orgId: B.orgId, maxUses: 2, expiresInDays: 3, baseUrl: BASE });
    check("platform_admin puede crear un enlace para cualquier org", link.invitation.kind === "link" && link.invitation.role === "member");
    const linkToken = tokenFromUrl(link.url);
    const l1 = await fx.createUser("link-1");
    const l2 = await fx.createUser("link-2");
    const l3 = await fx.createUser("link-3");
    await acceptInvitation({ token: linkToken, userId: l1 });
    await acceptInvitation({ token: linkToken, userId: l2 });
    const l1ms = await membershipsOf(l1);
    check("por enlace se entra como member (cualquier email)", l1ms.length === 1 && l1ms[0].orgId === B.orgId && l1ms[0].role === "member");
    await expectCode("enlace con tope de 2 usos: el tercero -> exhausted", "exhausted", () => acceptInvitation({ token: linkToken, userId: l3 }));
    check("…y el tercero no quedó en la org", (await membershipsOf(l3)).length === 0);

    const link2 = await createLinkInvitation({ actor: adminA, orgId: A.orgId, maxUses: null, expiresInDays: undefined, baseUrl: BASE });
    const link2Row = await prisma.invitation.findUniqueOrThrow({ where: { id: link2.invitation.id } });
    check("enlace sin tope (max_uses NULL) y vigencia por defecto de 14 días", link2Row.maxUses === null && Math.abs(link2Row.expiresAt.getTime() - Date.now() - 14 * 864e5) < 60_000);
    await revokeInvitation(adminA, A.orgId, link2.invitation.id);
    await expectCode("enlace revocado -> revoked", "revoked", () => acceptInvitation({ token: tokenFromUrl(link2.url), userId: l3 }));
    await expectCode("tope de usos inválido -> invalid_max_uses", "invalid_max_uses", () =>
      createLinkInvitation({ actor: adminA, orgId: A.orgId, maxUses: 0, expiresInDays: 1, baseUrl: BASE }),
    );
    const dbRejectsAdminLink = await prisma.invitation
      .create({ data: { orgId: A.orgId, kind: "link", role: "org_admin", tokenHash: `qa-${Date.now()}`, maxUses: 1, expiresAt: new Date(Date.now() + 864e5) } })
      .then(() => false)
      .catch(() => true);
    check("la base rechaza un enlace con rol org_admin (CHECK de forma)", dbRejectsAdminLink);

    // --- 6. Una org por persona ------------------------------------------------------
    const link3 = await createLinkInvitation({ actor: adminA, orgId: A.orgId, maxUses: 5, expiresInDays: 1, baseUrl: BASE });
    await expectCode("quien ya pertenece a OTRA org -> already_in_other_organization", "already_in_other_organization", () =>
      acceptInvitation({ token: tokenFromUrl(link3.url), userId: l1 }),
    );
    const l1after = await membershipsOf(l1);
    check("…y no se le creó una segunda membresía", l1after.length === 1 && l1after[0].orgId === B.orgId);
    await expectCode("quien ya es miembro de ESA org -> already_member", "already_member", () =>
      acceptInvitation({ token: tokenFromUrl(link3.url), userId: memberA }),
    );
    const link3Row = await prisma.invitation.findUniqueOrThrow({ where: { id: link3.invitation.id } });
    check("los rechazos no consumen usos del enlace", link3Row.uses === 0);

    // --- 7. Concurrencia ---------------------------------------------------------------
    const race = await createLinkInvitation({ actor: adminA, orgId: A.orgId, maxUses: 3, expiresInDays: 1, baseUrl: BASE });
    const racers = await Promise.all(Array.from({ length: 6 }, (_, i) => fx.createUser(`race-${i}`)));
    const results = await Promise.allSettled(racers.map((u) => acceptInvitation({ token: tokenFromUrl(race.url), userId: u })));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const raceRow = await prisma.invitation.findUniqueOrThrow({ where: { id: race.invitation.id } });
    check("6 aceptaciones simultáneas de un enlace con tope 3 -> exactamente 3 entran", ok === 3 && raceRow.uses === 3, `ok=${ok} uses=${raceRow.uses}`);

    const twoOrgs = await fx.createUser("two-orgs");
    const linkA = await createLinkInvitation({ actor: adminA, orgId: A.orgId, maxUses: 1, expiresInDays: 1, baseUrl: BASE });
    const linkB = await createLinkInvitation({ actor: platformActor, orgId: B.orgId, maxUses: 1, expiresInDays: 1, baseUrl: BASE });
    await Promise.allSettled([
      acceptInvitation({ token: tokenFromUrl(linkA.url), userId: twoOrgs }),
      acceptInvitation({ token: tokenFromUrl(linkB.url), userId: twoOrgs }),
    ]);
    check("dos invitaciones de orgs distintas a la vez -> UNA sola membresía", (await membershipsOf(twoOrgs)).length === 1);

    // --- 8. Sin Resend no se manda nada -------------------------------------------------
    setEmailTransport(null);
    const savedKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    try {
      const res = await sendEmail({ to: "nadie@qa.test", subject: "qa", html: "<p>qa</p>", text: "qa" });
      check("sin RESEND_API_KEY sendEmail no manda, no lanza y devuelve not_configured", !res.sent && res.reason === "not_configured");
      const noMailUser = await fx.createUser("no-mail");
      const noMail = await createEmailInvitation({ actor: adminA, orgId: A.orgId, email: await userEmail(noMailUser), role: "member", baseUrl: BASE });
      check("sin Resend la invitación se crea y devuelve el enlace de respaldo", !noMail.email.sent && typeof noMail.fallbackUrl === "string" && noMail.fallbackUrl.startsWith(`${BASE}/invitacion/`));
    } finally {
      if (savedKey !== undefined) process.env.RESEND_API_KEY = savedKey;
    }

    // --- 9. Esquema -----------------------------------------------------------------------
    const t = await prisma.$queryRaw<Array<{ rowsecurity: boolean }>>`
      SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'invitations'`;
    check("la tabla invitations existe y NO tiene RLS (excepción documentada)", t.length === 1 && t[0].rowsecurity === false);
    const listed = await listInvitations(adminA, A.orgId);
    check("listar devuelve solo invitaciones de la org pedida", listed.length > 0 && listed.every((i) => i.kind === "email" || i.kind === "link") && !listed.some((i) => i.id === link.invitation.id));
  } finally {
    setEmailTransport(null);
    await fx.cleanup(); // las invitaciones caen por cascade con sus organizaciones
    await prisma.$disconnect();
  }

  console.log(failures === 0 ? "\nqa:invitations OK" : `\nqa:invitations: ${failures} fallo(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
