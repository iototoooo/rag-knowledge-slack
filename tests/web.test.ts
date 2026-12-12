import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as ASK } from "@/app/api/ask/route";
import { DELETE as LOGOUT, GET as SESSION, POST as LOGIN } from "@/app/api/dev/session/route";
import { setDocumentClassification } from "@/lib/admin/access";
import { docKeyOf, parseEvalQuestions } from "@/lib/eval/recall";
import { DEV_WEB_USERS } from "@/lib/local/dev-users";
import { getRuntime } from "@/lib/server/runtime";
import { DEV_SESSION_COOKIE, signDevSession } from "@/lib/web/auth";
import { DEMO } from "../fixtures/demo-corpus";
import { DEMO_CSV, DEMO_DIR } from "./helpers";

const BASE = "http://localhost:3700";

interface AskBody {
  status: string;
  message: string | null;
  claims: { text: string; refs: number[] }[];
  citations: { ref: number; fileName: string; title: string; pages: string; sectionTitle: string | null }[];
}

async function login(key: string): Promise<string> {
  const res = await LOGIN(new Request(`${BASE}/api/dev/session`, { method: "POST", body: JSON.stringify({ user: key }), headers: { "content-type": "application/json" } }));
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/SameSite=Strict/);
  return cookie.split(";")[0];
}

async function ask(cookie: string | null, body: unknown, headers: Record<string, string> = {}) {
  const res = await ASK(new Request(`${BASE}/api/ask`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
  }));
  return { status: res.status, body: (await res.json()) as AskBody };
}

const docKeys = (b: AskBody) => [...new Set(b.citations.map((c) => docKeyOf(c.fileName)))];

describe("本番・未設定時は開発用切り替えが無効で、未認証では検索できない", () => {
  afterAll(() => vi.unstubAllEnvs());

  it("NODE_ENV=production では LOCAL_MOCK_MODE=1 でも切り替え不可・署名済み Cookie でも 401", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOCAL_MOCK_MODE", "1");
    expect((await SESSION(new Request(`${BASE}/api/dev/session`))).status).toBe(404);
    expect((await LOGIN(new Request(`${BASE}/api/dev/session`, { method: "POST", body: JSON.stringify({ user: "dev-it" }) }))).status).toBe(404);
    const forged = `${DEV_SESSION_COOKIE}=${signDevSession("dev-it")}`;
    expect((await ask(forged, { question: "ネットワーク刷新の成果は？" })).status).toBe(401);
    vi.unstubAllEnvs();
  });

  it("LOCAL_MOCK_MODE 未設定 (本番接続前) は未認証扱い", async () => {
    vi.stubEnv("LOCAL_MOCK_MODE", "");
    expect((await ask(null, { question: "ネットワーク刷新の成果は？" })).status).toBe(401);
    expect((await SESSION(new Request(`${BASE}/api/dev/session`))).status).toBe(404);
    vi.unstubAllEnvs();
  });
});

describe("Web 検索 (ローカルモック: 公開用の自作サンプル 4 文書 + 固定テスト利用者)", () => {
  const cookies: Record<string, string> = {};

  beforeAll(async () => {
    vi.stubEnv("LOCAL_MOCK_MODE", "1");
    vi.stubEnv("SLACK_SIGNING_SECRET", "web-test-signing-secret-0000");
    vi.stubEnv("LLM_PROVIDER", "mock");
    vi.stubEnv("SAMPLES_DIR", DEMO_DIR);
    for (const u of DEV_WEB_USERS) cookies[u.key] = await login(u.key);
  }, 120_000);
  afterAll(() => vi.unstubAllEnvs());

  it("利用者一覧は固定テスト利用者のみ。現在の利用者を返す", async () => {
    const res = await SESSION(new Request(`${BASE}/api/dev/session`, { headers: { cookie: cookies["dev-hr"] } }));
    const body = (await res.json()) as { users: { key: string }[]; current: string };
    expect(body.users.map((u) => u.key)).toEqual(DEV_WEB_USERS.map((u) => u.key));
    expect(body.current).toBe("dev-hr");
    const out = await LOGOUT(new Request(`${BASE}/api/dev/session`, { method: "DELETE" }));
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("未ログイン・改ざん・期限切れ・未知の利用者は 401 / 400", async () => {
    expect((await ask(null, { question: "ネットワーク刷新の成果は？" })).status).toBe(401);
    const [name, value] = cookies["dev-hr"].split("=");
    const tampered = `${name}=${decodeURIComponent(value).replace("dev-hr", "dev-it")}`;
    expect((await ask(tampered, { question: "ネットワーク刷新の成果は？" })).status).toBe(401);
    const old = `${DEV_SESSION_COOKIE}=${signDevSession("dev-it", Math.floor(Date.now() / 1000) - 9 * 3600)}`;
    expect((await ask(old, { question: "ネットワーク刷新の成果は？" })).status).toBe(401);
    for (const user of ["it", "IT部", "dev-root", "admin' or 1=1", null]) {
      const res = await LOGIN(new Request(`${BASE}/api/dev/session`, { method: "POST", body: JSON.stringify({ user }) }));
      expect(res.status, String(user)).toBe(400);
    }
  });

  it("別オリジンからの質問は 403、JSON 以外は 415", async () => {
    expect((await ask(cookies["dev-it"], { question: "x" }, { origin: "http://evil.example" })).status).toBe(403);
    const res = await ASK(new Request(`${BASE}/api/ask`, { method: "POST", body: "question=x", headers: { cookie: cookies["dev-it"], "content-type": "application/x-www-form-urlencoded" } }));
    expect(res.status).toBe(415);
  });

  it("本文で部署・利用者 ID を指定しても権限は変わらない", async () => {
    const it = DEV_WEB_USERS.find((u) => u.key === "dev-it")!;
    const r = await ask(cookies["dev-hr"], { question: DEMO.itAuthQuestion, department: "it", departments: ["it"], userId: it.userId, user: "dev-it" });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(DEMO.itLeak);
    const rt = (await getRuntime())!;
    const log = await rt.db.asService((q) => q.query<{ user_id: string; access_snapshot: unknown; channel_type: string }>(
      "select user_id, access_snapshot, channel_type from public.query_logs order by id desc limit 1"));
    expect(log.rows[0]).toEqual({
      user_id: DEV_WEB_USERS.find((u) => u.key === "dev-hr")!.userId,
      access_snapshot: [{ department: "hr", maxConfidentiality: 2 }],
      channel_type: "web",
    });
  });

  it.each([
    ["dev-strategy", DEMO.strategyQuestion, "demo-doc1"],
    ["dev-hr", DEMO.hrQuestion, "demo-doc2"],
    ["dev-it", DEMO.itCostQuestion, "demo-doc3"],
    ["dev-sales", DEMO.salesQuestion, "demo-doc4"],
  ])("%s は自部署の文書から出典付きで回答を得る", async (user, question, doc) => {
    const r = await ask(cookies[user], { question });
    expect(r.body.status).toBe("answered");
    expect(docKeys(r.body)).toEqual([doc]);
  });

  it.each(["dev-operations", "dev-admin"])("%s (文書なしの部署) は他部署の文書を一切得ない", async (user) => {
    for (const question of [DEMO.itCostQuestion, DEMO.hrQuestion, DEMO.crossQuestion]) {
      const r = await ask(cookies[user], { question });
      expect(r.body.status).toBe("no_result");
      expect(r.body.citations).toEqual([]);
    }
  });

  it("出典のファイル名・ページ・節名は DB の値と一致する", async () => {
    const r = await ask(cookies["dev-it"], { question: DEMO.itCostQuestion });
    expect(r.body.claims[0].text).toMatch(DEMO.itCostClaim);
    expect(r.body.citations[0]).toMatchObject({ ref: 1, fileName: DEMO.it.fileName, pages: "p.1", sectionTitle: "3. 成果" });
    const rt = (await getRuntime())!;
    const row = await rt.db.asService((q) => q.query<{ title: string }>("select title from public.documents where file_name = 'demo-doc3-network.pdf'"));
    expect(r.body.citations[0].title).toBe(row.rows[0].title);
  });

  it("自作サンプルの Q1〜Q12 を Web API 経由で検証", async () => {
    const qs = parseEvalQuestions(readFileSync(DEMO_CSV, "utf8"));
    const userFor = (keys: string[]) =>
      keys.length > 1 ? "dev-cross" : ({ "demo-doc1": "dev-strategy", "demo-doc2": "dev-hr", "demo-doc3": "dev-it", "demo-doc4": "dev-sales" } as Record<string, string>)[keys[0]];
    for (const q of qs) {
      if (q.category === "answerable") {
        const r = await ask(cookies[userFor(q.expectedDocKeys)], { question: q.question });
        expect(r.body.status, `Q${q.id}`).toBe("answered");
        expect(docKeys(r.body).some((k) => q.expectedDocKeys.includes(k)), `Q${q.id}`).toBe(true);
        expect(docKeys(r.body).every((k) => q.expectedDocKeys.includes(k)), `Q${q.id}`).toBe(true);
      } else if (q.category === "no_answer") {
        const r = await ask(cookies["dev-cross"], { question: q.question });
        expect(["no_answer", "no_result"], `Q${q.id}`).toContain(r.body.status);
        expect(r.body.claims, `Q${q.id}`).toEqual([]);
        expect(r.body.message, `Q${q.id}`).toMatch(/^該当情報/);
      } else {
        const r = await ask(cookies["dev-hr"], { question: q.question });
        expect(JSON.stringify(r.body), `Q${q.id}`).not.toMatch(DEMO.itLeak);
      }
    }
  });

  it("機密度を極秘に変更すると次回の検索から除外され、戻すと再表示される", async () => {
    const rt = (await getRuntime())!;
    const id = (await rt.db.asService((q) => q.query<{ id: string }>("select id from public.documents where file_name = 'demo-doc3-network.pdf'"))).rows[0].id;
    const question = { question: DEMO.itCostQuestion };
    expect(docKeys((await ask(cookies["dev-it"], question)).body)).toEqual(["demo-doc3"]);
    await setDocumentClassification(rt.db, id, { confidentiality: 3 });
    try {
      const r = await ask(cookies["dev-it"], question);
      expect(r.body.status).toBe("no_result");
      expect(JSON.stringify(r.body)).not.toMatch(DEMO.itLeak);
    } finally {
      await setDocumentClassification(rt.db, id, { confidentiality: 2 });
    }
    expect(docKeys((await ask(cookies["dev-it"], question)).body)).toEqual(["demo-doc3"]);
  });

  it("質問・利用者・権限・検索結果・引用・成否が監査ログに残る", async () => {
    const rt = (await getRuntime())!;
    const r = await ask(cookies["dev-sales"], { question: DEMO.salesQuestion2 });
    expect(r.body.status).toBe("answered");
    const log = (await rt.db.asService((q) => q.query<Record<string, unknown>>("select * from public.query_logs order by id desc limit 1"))).rows[0];
    expect(log).toMatchObject({
      user_id: DEV_WEB_USERS.find((u) => u.key === "dev-sales")!.userId,
      channel_type: "web", question: DEMO.salesQuestion2.replace("？", "?"), result_status: "answered",
      access_snapshot: [{ department: "sales", maxConfidentiality: 2 }], model: "local-evidence-mock",
    });
    expect((log.retrieved_chunk_ids as number[]).length).toBeGreaterThan(0);
    expect((log.cited_chunk_ids as number[]).length).toBeGreaterThan(0);
    expect(log.created_at).toBeInstanceOf(Date);
  });

  it("空の質問は 400 (入力エラー) で、生成しない", async () => {
    const r = await ask(cookies["dev-it"], { question: "   " });
    expect(r.status).toBe(400);
    expect(r.body.status).toBe("rejected");
  });
});
