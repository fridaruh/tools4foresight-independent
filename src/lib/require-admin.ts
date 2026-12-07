/**
 * @deprecated El módulo se llama ahora `require-user`. Ya no hay un rol "admin"
 * que decida qué señales se ven: el banco es de la organización y todo miembro lo
 * ve completo. El rol que administra una organización es `org_admin`
 * (`requireOrgAdmin*`) y el de la plataforma es `platform_admin`
 * (`requirePlatformAdmin*`). Este archivo solo re-exporta para no romper imports
 * viejos; migrar a `@/lib/require-user`.
 */
export * from "@/lib/require-user";
