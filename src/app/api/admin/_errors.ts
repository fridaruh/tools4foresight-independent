import { NextResponse } from "next/server";
import { AdminServiceError } from "@/lib/admin-service";

/** AdminServiceError -> `{ ok:false, error, code }` con su status; lo demás se relanza. */
export function adminErrorResponse(error: unknown): NextResponse {
  if (error instanceof AdminServiceError) {
    return NextResponse.json(
      { ok: false, error: error.message, code: error.code },
      { status: error.status },
    );
  }
  throw error;
}
