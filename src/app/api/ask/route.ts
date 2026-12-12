import { answerQuestion } from "@/lib/rag/answer";
import { formatPages } from "@/lib/rag/prompt";
import { getRuntime } from "@/lib/server/runtime";
import { authenticateWebUser, isSameOrigin } from "@/lib/web/auth";

const MAX_BODY_BYTES = 8 * 1024;

/**
 * Web 画面の質問 API。
 * 利用者はサーバー側の認証 (ローカルは署名付き開発セッション) からのみ決まり、
 * リクエスト本文は question 以外を読まない (部署・利用者 ID を本文で指定しても無視される)。
 */
export async function POST(request: Request): Promise<Response> {
  const user = authenticateWebUser(request);
  if (!user) return Response.json({ error: "unauthenticated", message: "ログインが必要です。" }, { status: 401 });
  if (!isSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return Response.json({ error: "unsupported_media_type" }, { status: 415 });
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return Response.json({ error: "payload_too_large" }, { status: 413 });
  let question: unknown;
  try {
    question = (JSON.parse(raw) as { question?: unknown } | null)?.question;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  let runtime;
  try {
    runtime = await getRuntime();
  } catch {
    return Response.json({ error: "server_misconfigured" }, { status: 500 });
  }
  if (!runtime) return Response.json({ error: "not_configured" }, { status: 503 });

  const r = await answerQuestion(runtime.answer, { kind: "web", userId: user.userId }, question);
  const body = {
    status: r.status,
    // 回答できなかった場合の案内文 (該当なし・入力エラー等)。回答時は claims / citations を表示する
    message: r.status === "answered" ? null : r.text,
    claims: r.claims,
    // 出典は検証済みの DB の値のみ (本文・文書 ID は返さない)
    citations: r.citations.map((c) => ({
      ref: c.ref, fileName: c.fileName, title: c.title, pages: formatPages(c), sectionTitle: c.sectionTitle,
    })),
  };
  const status = r.status === "error" ? 500 : r.status === "rejected" ? 400 : 200;
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
