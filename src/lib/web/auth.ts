import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { findDevWebUser, type DevWebUser } from "@/lib/local/dev-users";

/**
 * Web 画面の利用者認証。
 *  - 本番 (NODE_ENV=production) または LOCAL_MOCK_MODE≠1: 認証手段は未実装 (SSO は次工程) のため常に未認証 = 検索不可
 *  - ローカル開発: 固定テスト利用者を選ぶと、サーバーが署名した Cookie を発行し、以後その利用者として扱う
 * Cookie には利用者 key と発行時刻だけを入れ、部署などの権限情報は入れない (権限は毎回 DB から取得)。
 */
export const DEV_SESSION_COOKIE = "dev_session";
const MAX_AGE_SECONDS = 8 * 60 * 60;

export function isDevLoginEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV !== "production" && env.LOCAL_MOCK_MODE === "1";
}

// 署名鍵はプロセス内で生成し保存しない (再起動でセッションは失効)
const g = globalThis as unknown as { __ragDevSessionKey?: Buffer };
const key = () => (g.__ragDevSessionKey ??= randomBytes(32));
const mac = (payload: string) => createHmac("sha256", key()).update(payload).digest("base64url");

export function signDevSession(userKey: string, issuedAtSec = Math.floor(Date.now() / 1000)): string {
  const payload = `${userKey}.${issuedAtSec}`;
  return `${payload}.${mac(payload)}`;
}

export function verifyDevSession(value: string | null, nowSec = Math.floor(Date.now() / 1000)): DevWebUser | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [userKey, iat, sig] = parts;
  const expected = Buffer.from(mac(`${userKey}.${iat}`));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const issued = Number(iat);
  if (!Number.isInteger(issued) || issued > nowSec + 60 || nowSec - issued > MAX_AGE_SECONDS) return null;
  return findDevWebUser(userKey);
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function sessionCookie(value: string | null): string {
  const base = `${DEV_SESSION_COOKIE}=${value ? encodeURIComponent(value) : ""}; Path=/; HttpOnly; SameSite=Strict`;
  return value ? `${base}; Max-Age=${MAX_AGE_SECONDS}` : `${base}; Max-Age=0`;
}

/** 認証済みの社内ユーザー。未認証なら null (呼び出し側で 401) */
export function authenticateWebUser(request: Request): DevWebUser | null {
  if (!isDevLoginEnabled()) return null;
  return verifyDevSession(readCookie(request, DEV_SESSION_COOKIE));
}

/** 別オリジンからの状態変更リクエストを拒否 (Cookie の SameSite=Strict と併用) */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin === null || origin === new URL(request.url).origin;
}
