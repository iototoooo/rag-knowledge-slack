import { jwtVerify, SignJWT } from "jose";

/**
 * 利用者コンテキスト用の短命JWT。
 * サーバーが「Slack署名検証 → slack_user_links で社内ユーザー解決」した後にだけ発行する。
 * DB (RLS) は sub (= 社内ユーザーID) しか参照しないため、部署などの任意クレームを足しても権限は変わらない。
 * 本番では Supabase の JWT secret で署名し、authenticated ロールとして DB に接続する。
 */
const ISSUER = "rag-knowledge-slack";
const AUDIENCE = "authenticated";
const MAX_TTL_SECONDS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AuthError extends Error {}

function keyFrom(secret: string): Uint8Array {
  if (!secret || secret.length < 32) throw new AuthError("jwt secret must be at least 32 characters");
  return new TextEncoder().encode(secret);
}

export async function mintUserToken(userId: string, secret: string, ttlSeconds = 60): Promise<string> {
  if (!UUID_RE.test(userId)) throw new AuthError("invalid user id");
  const ttl = Math.min(Math.max(1, ttlSeconds), MAX_TTL_SECONDS);
  return new SignJWT({ role: "authenticated" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ttl}s`)
    .sign(keyFrom(secret));
}

export interface VerifiedUser {
  userId: string;
}

export async function verifyUserToken(token: string, secret: string): Promise<VerifiedUser> {
  try {
    const { payload } = await jwtVerify(token, keyFrom(secret), {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (payload.role !== "authenticated" || typeof payload.sub !== "string" || !UUID_RE.test(payload.sub)) {
      throw new AuthError("invalid claims");
    }
    return { userId: payload.sub };
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError("invalid token");
  }
}
