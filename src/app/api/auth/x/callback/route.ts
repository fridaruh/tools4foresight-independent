import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { encryptToken } from "@/lib/token-crypto";
import { exchangeCodeForTokens, fetchAuthenticatedXUser, verifyOAuthState } from "@/lib/x-oauth";
import { getSessionUser } from "@/lib/require-user";
import { withOwner, withPlatformBypass } from "@/lib/tenant-db";

export async function GET(request: NextRequest) {
  // La conexion con X queda atada al usuario de la sesion: sin sesion no hay
  // tenant al cual guardarle el token.
  const sessionUser = await getSessionUser();
  if (!sessionUser) {
    return NextResponse.redirect(new URL("/login?from=%2Fconexion", request.url));
  }

  // Conectar X es administrar el banco: solo org_admin. La conexión (y su token)
  // pertenecen a la organización: en las tablas legado de X, `userId` guarda orgId.
  if (sessionUser.orgRole !== "org_admin") {
    return NextResponse.redirect(new URL("/conexion?x_error=no_admin", request.url));
  }
  const orgId = sessionUser.orgId;

  const searchParams = request.nextUrl.searchParams;
  const error = searchParams.get("error");
  if (error) {
    return NextResponse.json({ error: `X rechazo la autorizacion: ${error}` }, { status: 400 });
  }

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  if (!code || !state) {
    return NextResponse.json({ error: "Faltan code o state en el callback" }, { status: 400 });
  }

  // El state va firmado (HMAC-SHA256 con AUTH_SECRET) y lleva el userId de quien
  // arrancó el login (fase 2.1): si la firma no cuadra, pasaron más de 10
  // minutos, o el userId no es el de la sesión actual, se corta acá. Esto
  // reemplaza la comparación contra una cookie `x_oauth_state` — el estado ya
  // no necesita guardarse en ningún lado para poder verificarse.
  if (!verifyOAuthState(state, sessionUser.userId)) {
    return NextResponse.redirect(new URL("/conexion?x_error=state", request.url));
  }

  const cookieStore = await cookies();
  const codeVerifier = cookieStore.get("x_oauth_code_verifier")?.value;
  if (!codeVerifier) {
    return NextResponse.redirect(new URL("/conexion?x_error=state", request.url));
  }
  cookieStore.delete("x_oauth_code_verifier");

  // El intercambio y el /users/me van dentro del try: los errores de X traen el
  // cuerpo crudo de su respuesta y no tienen por qué llegar al navegador. Se
  // loguean del lado del servidor (sin el code ni el verifier, que ya se
  // consumieron) y el usuario ve un `?x_error=` genérico.
  let tokens: Awaited<ReturnType<typeof exchangeCodeForTokens>>;
  let xUserId: string;
  let xUsername: string;
  try {
    tokens = await exchangeCodeForTokens({ code, codeVerifier });
    const me = await fetchAuthenticatedXUser(tokens.access_token);
    xUserId = me.id;
    xUsername = me.username;
  } catch (error) {
    console.error("[x-oauth] falló el callback de X:", (error as Error).message);
    return NextResponse.redirect(new URL("/conexion?x_error=intercambio", request.url));
  }

  if (!tokens.refresh_token) {
    return NextResponse.redirect(new URL("/conexion?x_error=sin_refresh", request.url));
  }

  const expiresAt = new Date(Date.now() + tokens.expires_in * 1000);
  const accessToken = encryptToken(tokens.access_token);
  const refreshToken = encryptToken(tokens.refresh_token);

  // Una cuenta de X no puede alimentar dos bancos: el chequeo necesita ver
  // TODOS los tenants, de ahi el bypass acotado a esta lectura.
  const takenByAnother = await withPlatformBypass((tx) =>
    tx.xAuthToken.findFirst({
      where: { xUserId, userId: { not: orgId } },
      select: { id: true },
    }),
  );
  if (takenByAnother) {
    return NextResponse.redirect(new URL("/conexion?x_error=cuenta_ya_conectada", request.url));
  }

  await withOwner(orgId, async (tx) => {
    await tx.xAuthToken.upsert({
      where: { userId: orgId },
      create: {
        userId: orgId,
        xUserId,
        xUsername,
        accessToken,
        refreshToken,
        expiresAt,
      },
      update: { xUsername, accessToken, refreshToken, expiresAt },
    });

    // El cursor de ingesta es 1:1 con el usuario; se crea vacío si es la
    // primera vez que conecta X, así que la primera corrida de ingest-likes ya
    // lo encuentra listo en vez de tener que sembrarlo ella misma.
    await tx.ingestionCursor.upsert({
      where: { userId: orgId },
      update: {},
      create: { userId: orgId },
    });
  });

  return NextResponse.redirect(new URL("/conexion?x_connected=1", request.url));
}
