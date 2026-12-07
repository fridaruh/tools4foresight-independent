import { NextRequest, NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import { addMember, parseAddMemberBody } from "@/lib/admin-service";
import { adminErrorResponse } from "../../../_errors";

/**
 * `POST /api/admin/organizations/[id]/members`: agrega a una persona existente.
 * Body: { email, role?: "org_admin"|"member" (default member) }.
 * 201 { ok, member: { userId, name, email, role } }.
 * Errores: 400, 404 `organization_not_found` | `user_not_found`,
 * 409 `already_in_organization` (una org por persona).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;

  const { id } = await params;
  const body = await request.json().catch(() => null);
  try {
    const { email, role } = parseAddMemberBody(body);
    const member = await addMember(id, email, role);
    return NextResponse.json({ ok: true, member }, { status: 201 });
  } catch (error) {
    return adminErrorResponse(error);
  }
}
