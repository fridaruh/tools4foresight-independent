import { NextResponse } from "next/server";
import { requirePlatformAdminApi } from "@/lib/require-user";
import {
  BillingError,
  getOrgBillingView,
  parseManualBillingPatch,
  setManualBilling,
} from "@/lib/billing/service";

type Ctx = { params: Promise<{ orgId: string }> };

function fail(error: unknown): NextResponse {
  if (error instanceof BillingError) {
    return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
  }
  console.error("billing/admin:", error);
  return NextResponse.json({ ok: false, error: "Error interno" }, { status: 500 });
}

function serialize(view: NonNullable<Awaited<ReturnType<typeof getOrgBillingView>>>) {
  return { ...view, until: view.until ? view.until.toISOString() : null };
}

/** Estado de facturación de una organización (platform_admin). */
export async function GET(_request: Request, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = await params;
  const view = await getOrgBillingView(orgId);
  if (!view) return NextResponse.json({ ok: false, error: "Organización no encontrada" }, { status: 404 });
  return NextResponse.json({ ok: true, billing: serialize(view) });
}

/** Marca estado y "pagado hasta" de una organización en modo manual (platform_admin). */
export async function PATCH(request: Request, { params }: Ctx) {
  const admin = await requirePlatformAdminApi();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = await params;
  try {
    const patch = parseManualBillingPatch(await request.json().catch(() => null));
    const view = await setManualBilling(orgId, patch);
    return NextResponse.json({ ok: true, billing: serialize(view) });
  } catch (error) {
    return fail(error);
  }
}
