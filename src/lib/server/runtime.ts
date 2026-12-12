import { loadServerConfig } from "@/lib/config";
import type { Database } from "@/lib/db/types";
import type { AnswerDeps } from "@/lib/rag/answer";
import type { WorkerDeps } from "@/lib/slack/worker";

export interface AppRuntime {
  signingSecret: string;
  allowedTeamId: string | null;
  cronSecret: string | null;
  db: Database;
  worker: WorkerDeps;
  /** Web 画面・Slack 共通の回答処理 */
  answer: AnswerDeps;
}

/**
 * 実行環境の組み立て。
 *  - LOCAL_MOCK_MODE=1 (開発時のみ): PGlite + 教材取り込み + モック Slack + モック生成
 *  - それ以外: 本番用の DB 接続・Slack 送信は次工程で実装するため null (= 503 を返す)
 */
export async function getRuntime(): Promise<AppRuntime | null> {
  const cfg = loadServerConfig();
  if (cfg.LOCAL_MOCK_MODE !== "1") return null;
  if (process.env.NODE_ENV === "production") throw new Error("LOCAL_MOCK_MODE must not be used in production");
  const { getLocalRuntime } = await import("@/lib/local/runtime");
  return getLocalRuntime(cfg);
}
