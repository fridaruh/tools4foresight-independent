import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import { parseOrganizationPatch, updateOrganization } from "@/lib/admin-service";
import { adminErrorResponse } from "../../_errors";

/**
 * `PATCH /api/admin/organizations/[id]`: edita enfoque / billing / nombre.
 * Body: al menos uno de { focus: string|null, billing: "stripe"|"manual", name }.
 * 200 { ok, organization }. Errores: 400, 404 `organization_not_found`.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;

  const { id } = await params;
  const body = await request.json().catch(() => null);
  try {
    const organization = await updateOrganization(id, parseOrganizationPatch(body));
    return NextResponse.json({ ok: true, organization });
  } catch (error) {
    return adminErrorResponse(error);
  }
}
