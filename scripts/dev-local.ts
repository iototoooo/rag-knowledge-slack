/**
 * ローカルモックモードで next dev を起動する (ポート 3700)。
 * 署名シークレット等は起動ごとに乱数で生成し、保存しない。外部サービスには接続しない。
 *   npm run dev:local              … 教材 (data/samples) を取り込んで起動
 *   npm run dev:local -- --demo    … 公開用の自作サンプルを .local/demo-samples に生成して起動 (教材がない場合)
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { writeDemoCorpus } from "../fixtures/demo-corpus";

const demoDir = process.argv.includes("--demo") ? writeDemoCorpus(path.resolve(".local/demo-samples")) : null;

const env = {
  ...process.env,
  LOCAL_MOCK_MODE: "1",
  LLM_PROVIDER: "mock",
  SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET || randomBytes(24).toString("hex"),
  SLACK_ALLOWED_TEAM_ID: process.env.SLACK_ALLOWED_TEAM_ID || "T0LOCAL01",
  CRON_SECRET: process.env.CRON_SECRET || randomBytes(24).toString("hex"),
  NEXT_TELEMETRY_DISABLED: "1",
  ...(demoDir ? { SAMPLES_DIR: demoDir } : {}),
};
const child = spawn("npx next dev -p 3700", { shell: true, stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
