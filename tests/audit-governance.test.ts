import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeDepartment, setDocumentClassification, grantDepartment } from "@/lib/admin/access";
import type { LocalDatabase } from "@/lib/db/local";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { runIngestion } from "@/lib/ingest/run";
import { linkSlackUser, seedUser } from "@/lib/local/seed";
import { answerQuestion } from "@/lib/rag/answer";
import { EvidenceMockGenerator } from "@/lib/rag/evidence";
import { DEMO } from "../fixtures/demo-corpus";
import { DEMO_DIR, newDb, uid } from "./helpers";

const embedder = new HashingEmbedder();
const TEAM = "T0AUDIT01";
const Q = DEMO.itCostQuestion;

let db: LocalDatabase;
let secret: string;
const itUser = uid();
const itLead = uid();

beforeAll(async () => {
  ({ db, secret } = await newDb());
  await runIngestion(db, new LocalFolderConnector(DEMO_DIR), embedder);
  await seedUser(db, { id: itUser, email: "it@example.invalid", departments: [{ department: "it" }] });
  await seedUser(db, { id: itLead, email: "it-lead@example.invalid", departments: [{ department: "it", maxConfidentiality: 3 }] });
  await linkSlackUser(db, TEAM, "U0AUD0001", itUser);
});
afterAll(async () => db?.close());

const deps = () => ({ db, jwtSecret: secret, embedder, generator: new EvidenceMockGenerator() });
const slackReq = (threadTs: string | null = null, eventId = `Ev${Math.random()}`) => ({
  kind: "slack" as const, teamId: TEAM, slackUserId: "U0AUD0001", channelId: "C0AUD0001",
  channelType: threadTs ? ("thread" as const) : ("mention" as const), threadTs, eventId,
});
const logById = (id: number) =>
  db.asService((q) => q.query<Record<string, unknown>>("select * from public.query_logs where id = $1", [id])).then((r) => r.rows[0]);
const doc3Id = () =>
  db.asService((q) => q.query<{ id: string }>("select id from public.documents where file_name like 'demo-doc3%'")).then((r) => r.rows[0].id);

describe("監査ログの記録内容", () => {
  it("誰が・いつ・どの権限で・どのチャネルから・どの文書/チャンクを参照し・成功したか", async () => {
    const r = await answerQuestion(deps(), slackReq(null, "EvAUDIT01"), Q);
    expect(r.status).toBe("answered");
    const log = await logById(r.logId);
    expect(log).toMatchObject({
      user_id: itUser, slack_team_id: TEAM, slack_user_id: "U0AUD0001", slack_channel_id: "C0AUD0001", slack_event_id: "EvAUDIT01",
      channel_type: "mention", result_status: "answered", model: "local-evidence-mock", error_code: null,
      access_snapshot: [{ department: "it", maxConfidentiality: 2 }],
    });
    expect(log.created_at).toBeInstanceOf(Date);
    expect((log.retrieved_document_ids as string[])).toContain(await doc3Id());
    expect((log.retrieved_chunk_ids as number[]).length).toBeGreaterThan(0);
    expect((log.cited_chunk_ids as number[]).every((c) => (log.retrieved_chunk_ids as number[]).includes(c))).toBe(true);
    expect(typeof log.latency_ms).toBe("number");
    // 回答本文や文書本文はログに保存しない
    expect(JSON.stringify(log)).not.toMatch(DEMO.itCostFigures);
  });

  it("失敗 (不正入力) も記録する", async () => {
    const r = await answerQuestion(deps(), slackReq(), "<@U0BOT0001>");
    expect(await logById(r.logId)).toMatchObject({ result_status: "rejected", error_code: "invalid_question", user_id: itUser });
  });

  it("監査ログ・キュー・会話履歴は利用者 (authenticated) も anon も読めない", async () => {
    const { mintUserToken } = await import("@/lib/auth/user-token");
    const token = await mintUserToken(itLead, secret);
    for (const t of ["query_logs", "slack_event_queue", "conversation_turns", "slack_user_links", "ingestion_runs", "ingestion_log"]) {
      await expect(db.asUser(token, (q) => q.query(`select * from public.${t}`))).rejects.toThrow(/permission denied/);
      await expect(db.pg.transaction(async (tx) => { await tx.exec("set local role anon"); return tx.query(`select * from public.${t}`); })).rejects.toThrow(/permission denied/);
    }
  });
});

describe("文書の機密度・部署変更の即時反映", () => {
  it("極秘に変更した文書は、同じスレッドの再質問でも検索・回答に使われない", async () => {
    const thread = "1700009999.000100";
    const before = await answerQuestion(deps(), slackReq(thread), Q);
    expect(before.citations.some((c) => c.fileName.startsWith("demo-doc3"))).toBe(true);

    await setDocumentClassification(db, await doc3Id(), { confidentiality: 3 });
    const after = await answerQuestion(deps(), slackReq(thread), Q);
    expect(after.citations.some((c) => c.fileName.startsWith("demo-doc3"))).toBe(false);
    expect(after.text).not.toMatch(DEMO.itCostFigures);
    const log = await logById(after.logId);
    expect(log.retrieved_document_ids as string[]).not.toContain(await doc3Id());

    // 上限3を明示付与された利用者には見える
    const lead = await answerQuestion(deps(), { kind: "local", userId: itLead }, Q);
    expect(lead.citations.some((c) => c.fileName.startsWith("demo-doc3"))).toBe(true);
    await setDocumentClassification(db, await doc3Id(), { confidentiality: 2 });
  });

  it("文書の部署変更・利用者の所属解除も即時反映", async () => {
    await setDocumentClassification(db, await doc3Id(), { department: "strategy" });
    expect((await answerQuestion(deps(), slackReq(), Q)).citations.some((c) => c.fileName.startsWith("demo-doc3"))).toBe(false);
    await setDocumentClassification(db, await doc3Id(), { department: "it" });
    expect((await answerQuestion(deps(), slackReq(), Q)).citations.some((c) => c.fileName.startsWith("demo-doc3"))).toBe(true);
    await revokeDepartment(db, itUser, "it");
    const r = await answerQuestion(deps(), slackReq(), Q);
    expect(r.status).toBe("no_result");
    expect(await logById(r.logId)).toMatchObject({ access_snapshot: [] });
    await grantDepartment(db, itUser, "it", 2, "test");
  });
});

describe("強い権限 (service_role) の利用箇所と SQL 関数の権限点検", () => {
  const read = (p: string) => readFileSync(path.resolve(p), "utf8");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const full = path.join(dir, f);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });

  it("利用者向け検索 (searchAsUser) は asUser のみを使い、asService を使わない", () => {
    const src = read("src/lib/rag/search.ts");
    expect(src).toContain("db.asUser(");
    expect(src).not.toContain("asService");
  });

  it("検索・回答・Slack のモジュールは管理処理 (src/lib/admin) を import しない", () => {
    for (const f of [...walk("src/lib/rag"), ...walk("src/lib/slack"), ...walk("src/app")]) {
      expect(read(f), f).not.toMatch(/@\/lib\/admin/);
    }
  });

  it("asService の呼び出しは、利用者解決・監査ログ・履歴・キュー・取り込み・管理処理に限られる", () => {
    const allowed = new Set([
      "src/lib/rag/answer.ts", "src/lib/slack/worker.ts", "src/lib/slack/handler.ts", "src/lib/ingest/run.ts",
      "src/lib/admin/access.ts", "src/lib/local/seed.ts", "src/lib/local/runtime.ts", "src/lib/db/local.ts", "src/lib/db/types.ts",
    ]);
    const users = walk("src").filter((f) => read(f).includes("asService")).map((f) => path.relative(process.cwd(), f).replace(/\\/g, "/"));
    expect(users.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it("security definer 関数は app.can_read のみ。検索関数は invoker で anon/public は実行不可", async () => {
    const { db: d } = await newDb();
    try {
      const defs = await d.pg.query<{ fn: string }>(
        `select n.nspname || '.' || p.proname as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where p.prosecdef and n.nspname in ('public', 'app') order by 1`,
      );
      expect(defs.rows.map((r) => r.fn)).toEqual(["app.can_read"]);
      const priv = await d.pg.query<{ anon: boolean; auth: boolean; invoker: boolean }>(
        `select has_function_privilege('anon', 'public.match_document_chunks(extensions.vector, integer, real)', 'execute') as anon,
                has_function_privilege('authenticated', 'public.match_document_chunks(extensions.vector, integer, real)', 'execute') as auth,
                not p.prosecdef as invoker
         from pg_proc p where p.proname = 'match_document_chunks'`,
      );
      expect(priv.rows[0]).toEqual({ anon: false, auth: true, invoker: true });
      const canRead = await d.pg.query<{ anon: boolean }>(
        "select has_function_privilege('anon', 'app.can_read(text, smallint)', 'execute') as anon",
      );
      expect(canRead.rows[0].anon).toBe(false);
    } finally {
      await d.close();
    }
  });
});
