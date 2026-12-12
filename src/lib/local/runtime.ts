import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ServerConfig } from "@/lib/config";
import { createLocalDatabase } from "@/lib/db/local";
import type { Department } from "@/lib/domain";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { runIngestion } from "@/lib/ingest/run";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { createAnswerGenerator } from "@/lib/rag/generator-factory";
import type { AppRuntime } from "@/lib/server/runtime";
import { MockSlackClient } from "@/lib/slack/client";
import { DEV_WEB_USERS } from "./dev-users";
import { linkSlackUser, seedUser } from "./seed";

/** ローカルモック用の架空 Slack 利用者 (実在の個人・ワークスペースではない) */
export const LOCAL_TEAM_ID = "T0LOCAL01";
export const LOCAL_DEMO_USERS: { slackUserId: string; userId: string; departments: Department[] }[] = [
  { slackUserId: "U0HR00001", userId: "00000000-0000-4000-8000-000000000001", departments: ["hr"] },
  { slackUserId: "U0IT00001", userId: "00000000-0000-4000-8000-000000000002", departments: ["it"] },
  { slackUserId: "U0ST00001", userId: "00000000-0000-4000-8000-000000000003", departments: ["strategy", "sales"] },
];

async function build(cfg: ServerConfig): Promise<AppRuntime> {
  const jwtSecret = randomBytes(32).toString("hex"); // プロセス内のみ・保存しない
  const db = await createLocalDatabase({ jwtSecret });
  const embedder = new HashingEmbedder();
  // 取り込むフォルダ: SAMPLES_DIR (E2E は公開用の自作データを指定)、未指定なら教材の data/samples
  const samples = path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.SAMPLES_DIR || "data/samples");
  await runIngestion(db, new LocalFolderConnector(samples), embedder);
  for (const u of LOCAL_DEMO_USERS) {
    await seedUser(db, { id: u.userId, email: `${u.slackUserId.toLowerCase()}@example.invalid`, departments: u.departments.map((department) => ({ department })) });
    await linkSlackUser(db, LOCAL_TEAM_ID, u.slackUserId, u.userId);
  }
  for (const u of DEV_WEB_USERS) {
    await seedUser(db, { id: u.userId, email: `${u.key}@example.invalid`, departments: u.departments.map((department) => ({ department })) });
  }
  // 送信内容はファイルに追記 (E2E が観測する)。実 Slack には送らない
  const outbox = path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.SLACK_MOCK_OUTBOX ?? ".local/slack-outbox.jsonl");
  mkdirSync(path.dirname(outbox), { recursive: true });
  const answer = { db, jwtSecret, embedder, generator: createAnswerGenerator({ LLM_PROVIDER: "mock" }) };
  const slack = new MockSlackClient((m) => appendFileSync(outbox, JSON.stringify(m) + "\n", "utf8"));
  return {
    signingSecret: cfg.SLACK_SIGNING_SECRET!,
    allowedTeamId: cfg.SLACK_ALLOWED_TEAM_ID ?? LOCAL_TEAM_ID,
    cronSecret: cfg.CRON_SECRET ?? null,
    db,
    worker: { db, slack, answer },
    answer,
  };
}

const g = globalThis as unknown as { __ragLocalRuntime?: Promise<AppRuntime> };

export function getLocalRuntime(cfg: ServerConfig): Promise<AppRuntime> {
  g.__ragLocalRuntime ??= build(cfg);
  return g.__ragLocalRuntime;
}
