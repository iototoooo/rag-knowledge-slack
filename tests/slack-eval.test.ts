import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/slack/events/route";
import { POST as WORKER } from "@/app/api/slack/worker/route";
import { loadServerConfig } from "@/lib/config";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { docKeyOf, parseCsv, parseEvalQuestions, recallAtK, reciprocalRank } from "@/lib/eval/recall";
import { parseSlackPayload } from "@/lib/slack/events";
import { computeSlackSignature, verifySlackSignature } from "@/lib/slack/verify";
import { DEMO_CSV, hasMaterial, MATERIAL_CSV } from "./helpers";

const SECRET = "test-signing-secret-0123456789";

describe("Slack 署名検証", () => {
  const body = '{"type":"event_callback"}';
  const now = 1_700_000_000;
  const ts = String(now);
  const sig = computeSlackSignature(SECRET, ts, body);

  it("正しい署名は通す", () => {
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts, signature: sig, rawBody: body, nowSeconds: now })).toEqual({ ok: true });
  });
  it("本文改ざん・別シークレット・ヘッダ欠落・古いリクエストは拒否", () => {
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts, signature: sig, rawBody: body + " ", nowSeconds: now }).ok).toBe(false);
    expect(verifySlackSignature({ signingSecret: "other-secret-000000", timestamp: ts, signature: sig, rawBody: body, nowSeconds: now }).ok).toBe(false);
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: null, signature: sig, rawBody: body, nowSeconds: now })).toEqual({ ok: false, reason: "missing" });
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts, signature: sig, rawBody: body, nowSeconds: now + 301 })).toEqual({ ok: false, reason: "stale" });
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: "abc", signature: sig, rawBody: body, nowSeconds: now }).ok).toBe(false);
    expect(verifySlackSignature({ signingSecret: SECRET, timestamp: ts, signature: "v0=short", rawBody: body, nowSeconds: now })).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("Slack イベント解析", () => {
  const envelope = (event: Record<string, unknown>, team = "T0TEST01") =>
    JSON.stringify({ type: "event_callback", team_id: team, event_id: "Ev01", event });

  it("メンション・DM・スレッド追加質問を区別する", () => {
    expect(parseSlackPayload(envelope({ type: "app_mention", user: "U0001", channel: "C0001", text: "<@UBOT> 質問", ts: "1.1" }), null))
      .toMatchObject({ kind: "question", channelType: "mention", replyThreadTs: "1.1", slackUserId: "U0001" });
    expect(parseSlackPayload(envelope({ type: "message", channel_type: "im", user: "U0001", channel: "D0001", text: "質問", ts: "1.2" }), null))
      .toMatchObject({ kind: "question", channelType: "dm", replyThreadTs: null });
    expect(parseSlackPayload(envelope({ type: "app_mention", user: "U0001", channel: "C0001", text: "追加", ts: "1.3", thread_ts: "1.1" }), null))
      .toMatchObject({ kind: "question", channelType: "thread", replyThreadTs: "1.1" });
  });

  it("ボット発言・編集等の subtype・対象外イベントは無視", () => {
    expect(parseSlackPayload(envelope({ type: "message", channel_type: "im", bot_id: "B1", user: "U0001", channel: "D0001", text: "x" }), null).kind).toBe("ignored");
    expect(parseSlackPayload(envelope({ type: "message", subtype: "message_changed", channel_type: "im", channel: "D0001" }), null).kind).toBe("ignored");
    expect(parseSlackPayload(envelope({ type: "message", channel_type: "channel", user: "U0001", channel: "C0001", text: "x" }), null).kind).toBe("ignored");
  });

  it("不正 JSON・不正 ID・許可外ワークスペースは invalid", () => {
    expect(parseSlackPayload("{", null).kind).toBe("invalid");
    expect(parseSlackPayload(envelope({ type: "app_mention", user: "bad-id", channel: "C0001", text: "x" }), null).kind).toBe("invalid");
    expect(parseSlackPayload(envelope({ type: "app_mention", user: "U0001", channel: "C0001", text: "x" }, "T0OTHER1"), "T0TEST01")).toEqual({ kind: "invalid", reason: "team not allowed" });
  });

  it("url_verification", () => {
    expect(parseSlackPayload('{"type":"url_verification","challenge":"abc"}', null)).toEqual({ kind: "url_verification", challenge: "abc" });
  });
});

describe("Slack ルートハンドラ (送信なし)", () => {
  const call = async (body: string, headers: Record<string, string>) =>
    POST(new Request("http://localhost/api/slack/events", { method: "POST", body, headers }));

  it("ローカルモック以外 (本番接続は次工程) では 503", async () => {
    delete process.env.LOCAL_MOCK_MODE;
    expect((await call("{}", {})).status).toBe(503);
  });

  it("ワーカー起動口も未設定なら 503", async () => {
    const res = await WORKER(new Request("http://localhost/api/slack/worker", { method: "POST" }));
    expect(res.status).toBe(503);
  });

  it("設定値の検証", () => {
    expect(() => loadServerConfig({ SLACK_ALLOWED_TEAM_ID: "bad" })).toThrow();
    expect(() => loadServerConfig({ LOCAL_MOCK_MODE: "1" })).toThrow(/SLACK_SIGNING_SECRET/);
    expect(loadServerConfig({})).toEqual({});
  });
});

describe("Recall@K 評価", () => {
  it("CSV (引用符・改行) を解析できる", () => {
    expect(parseCsv('a,"b,c","d""e"\r\n1,2,3\n')).toEqual([["a", "b,c", 'd"e'], ["1", "2", "3"]]);
  });

  it("Recall@K / RR の計算", () => {
    const files = ["demo-doc1-x.pdf", "demo-doc3-y.pdf", "demo-doc1-x.pdf"];
    expect(recallAtK(files, ["demo-doc1", "demo-doc3", "demo-doc4"], 5)).toBeCloseTo(2 / 3);
    expect(recallAtK(files, ["demo-doc3"], 1)).toBe(0);
    expect(reciprocalRank(files, ["demo-doc3"])).toBe(0.5);
    expect(docKeyOf("demo-doc12-z.pdf")).toBe("demo-doc12");
    expect(docKeyOf("xyz-doc2-y.pdf")).toBe("xyz-doc2");
    expect(docKeyOf("notes.pdf")).toBe("notes.pdf");
    expect(() => recallAtK(files, [], 5)).toThrow();
  });

  it("自作サンプルの12問を 該当あり9 / 該当なし2 / RLS1 に分類する", async () => {
    const qs = parseEvalQuestions(await readFile(DEMO_CSV, "utf8"));
    expect(qs).toHaveLength(12);
    expect(qs.filter((q) => q.category === "answerable")).toHaveLength(9);
    expect(qs.filter((q) => q.category === "no_answer").map((q) => q.id)).toEqual([10, 11]);
    expect(qs.filter((q) => q.category === "rls").map((q) => q.id)).toEqual([12]);
    expect(qs.find((q) => q.id === 9)?.expectedDocKeys).toEqual(["demo-doc1", "demo-doc3", "demo-doc4"]);
    expect(qs.find((q) => q.id === 1)?.rationale).toContain("8,000万円"); // 引用符内のカンマ
    expect(qs.find((q) => q.id === 12)?.label).toContain("RLS");
  });

  it.skipIf(!hasMaterial)("教材 (ローカルのみ) の12問も同じ分類で読める", async () => {
    const qs = parseEvalQuestions(await readFile(MATERIAL_CSV!, "utf8"));
    expect(qs).toHaveLength(12);
    expect(qs.filter((q) => q.category === "answerable")).toHaveLength(9);
    expect(qs.filter((q) => q.category === "no_answer")).toHaveLength(2);
    expect(qs.filter((q) => q.category === "rls")).toHaveLength(1);
    expect(qs.filter((q) => q.category === "answerable").every((q) => q.expectedDocKeys.length > 0)).toBe(true);
  });

  it("ローカル埋め込みは決定的で正規化済み", () => {
    const e = new HashingEmbedder();
    const a = e.embedOne("ネットワーク刷新");
    expect(a).toEqual(e.embedOne("ネットワーク刷新"));
    expect(Math.hypot(...a)).toBeCloseTo(1);
    expect(e.embedOne("").every((x) => x === 0)).toBe(true);
  });
});
