import { describe, expect, it } from "vitest";
import { invitationEmail, magicLinkEmail, resetPasswordEmail, verifyEmailEmail } from "@/lib/email/templates";
import { cleanSubject, escapeHtml } from "@/lib/email/layout";

const URL_WITH_QUERY = "https://app.test/api/auth/x?token=abc&callbackURL=%2F";

describe("plantillas de correo", () => {
  it("magic link: español, enlace escapado en el HTML y en claro en el texto", () => {
    const newAcc = magicLinkEmail({ url: URL_WITH_QUERY, isNewAccount: true, expiresInMinutes: 10 });
    const existing = magicLinkEmail({ url: URL_WITH_QUERY, isNewAccount: false, expiresInMinutes: 10 });
    expect(newAcc.subject).toBe("Crea tu cuenta en tools4foresight");
    expect(existing.subject).toBe("Tu enlace de acceso a tools4foresight");
    expect(newAcc.html).toContain('lang="es"');
    expect(newAcc.html).toContain("token=abc&amp;callbackURL");
    expect(newAcc.text).toContain(URL_WITH_QUERY);
    expect(newAcc.text).toContain("10 minutos");
  });

  it("verificación de correo: español, 24 horas, enlace escapado en HTML y en claro en texto", () => {
    const mail = verifyEmailEmail({ url: URL_WITH_QUERY, expiresInHours: 24 });
    expect(mail.subject).toBe("Confirma tu correo en tools4foresight");
    expect(mail.html).toContain('lang="es"');
    expect(mail.html).toContain("token=abc&amp;callbackURL");
    expect(mail.html).toContain("Confirmar correo");
    expect(mail.text).toContain(URL_WITH_QUERY);
    expect(mail.text).toContain("24 horas");
  });

  it("recuperación de contraseña", () => {
    const mail = resetPasswordEmail({ url: URL_WITH_QUERY, expiresInMinutes: 60 });
    expect(mail.subject).toContain("Restablece tu contraseña");
    expect(mail.text).toContain("60 minutos");
    expect(mail.html).toContain("Elegir contraseña");
  });

  it("invitación: nombra org, quien invita, rol y email; escapa lo que escribió el usuario", () => {
    const mail = invitationEmail({
      url: "https://app.test/invitacion/tok",
      orgName: 'Acme <script>alert("x")</script>\r\nBcc: evil@x.com',
      inviterName: "Ana & Co",
      role: "org_admin",
      email: "bea@acme.test",
      expiresInDays: 7,
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
    expect(mail.html).toContain("Ana &amp; Co");
    expect(mail.text).toContain("bea@acme.test");
    expect(mail.text).toContain("administradora o administrador");
    expect(mail.text).toContain("7 días");
    expect(mail.text).toContain("https://app.test/invitacion/tok");

    const member = invitationEmail({
      url: "https://app.test/invitacion/tok",
      orgName: "Acme",
      inviterName: null,
      role: "member",
      email: "bea@acme.test",
      expiresInDays: 7,
    });
    expect(member.subject).toBe("Invitación a Acme en tools4foresight");
    expect(member.text).toContain("Te invitaron a unirte a Acme");
  });

  it("helpers", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(cleanSubject("a\r\n  b")).toBe("a b");
  });
});
