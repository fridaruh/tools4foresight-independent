import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import { createOrganizationByAdminEmail, parseCreateOrganizationBody } from "@/lib/admin-service";
import { adminErrorResponse } from "../_errors";

/**
 * `POST /api/admin/organizations`: crea una organización (solo platform_admin).
 * Body: { name, focus?, adminEmail, billing?: "stripe"|"manual" }.
 * 201 { ok, organization: { orgId, name, focus, billing } }.
 * Errores: 400 (validación), 404 `user_not_found`, 409 `already_in_organization`.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;

  const body = await request.json().catch(() => null);
  try {
    const input = parseCreateOrganizationBody(body);
    const organization = await createOrganizationByAdminEmail(input);
    return NextResponse.json({ ok: true, organization }, { status: 201 });
  } catch (error) {
    return adminErrorResponse(error);
  }
}
