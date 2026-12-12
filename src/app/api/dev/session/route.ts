import { DEV_WEB_USERS, findDevWebUser } from "@/lib/local/dev-users";
import { authenticateWebUser, isDevLoginEnabled, isSameOrigin, sessionCookie, signDevSession } from "@/lib/web/auth";

/**
 * ローカル開発専用: 固定テスト利用者の切り替え。本番ビルド・LOCAL_MOCK_MODE≠1 では 404。
 * 受け付けるのは固定一覧の key のみ。部署名などの自由入力は受け付けない。
 */
const notFound = () => Response.json({ error: "not_found" }, { status: 404 });
const noStore = { "cache-control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  if (!isDevLoginEnabled()) return notFound();
  const current = authenticateWebUser(request);
  return Response.json(
    { users: DEV_WEB_USERS.map((u) => ({ key: u.key, label: u.label })), current: current?.key ?? null },
    { headers: noStore },
  );
}

export async function POST(request: Request): Promise<Response> {
  if (!isDevLoginEnabled()) return notFound();
  if (!isSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  let body: { user?: unknown } | null = null;
  try {
    body = (await request.json()) as { user?: unknown } | null;
  } catch {
    /* 下で拒否 */
  }
  const user = findDevWebUser(body?.user);
  if (!user) return Response.json({ error: "unknown_user" }, { status: 400 });
  return Response.json({ current: user.key }, { headers: { ...noStore, "set-cookie": sessionCookie(signDevSession(user.key)) } });
}

export async function DELETE(request: Request): Promise<Response> {
  if (!isDevLoginEnabled()) return notFound();
  if (!isSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  return Response.json({ current: null }, { headers: { ...noStore, "set-cookie": sessionCookie(null) } });
}
