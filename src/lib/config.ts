import { z } from "zod";

/**
 * サーバー設定。値はすべて環境変数から読み、コードや Git に秘密情報を置かない。
 * この工程では Slack / Supabase / Claude には接続しない。LOCAL_MOCK_MODE=1 のときだけローカルモック環境で動作する。
 */
const schema = z
  .object({
    SLACK_SIGNING_SECRET: z.string().min(16).optional(),
    SLACK_ALLOWED_TEAM_ID: z.string().regex(/^T[A-Z0-9]{2,20}$/).optional(),
    CRON_SECRET: z.string().min(16).optional(),
    LOCAL_MOCK_MODE: z.enum(["0", "1"]).optional(),
    LLM_PROVIDER: z.enum(["mock", "claude"]).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.LOCAL_MOCK_MODE === "1" && !c.SLACK_SIGNING_SECRET) {
      ctx.addIssue({ code: "custom", path: ["SLACK_SIGNING_SECRET"], message: "required in local mock mode" });
    }
    if (c.LOCAL_MOCK_MODE === "1" && c.LLM_PROVIDER === "claude") {
      // ローカルモックで有料 API を呼ばないための安全装置
      ctx.addIssue({ code: "custom", path: ["LLM_PROVIDER"], message: "claude is not allowed in local mock mode" });
    }
  });

export type ServerConfig = z.infer<typeof schema>;

export function loadServerConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const pick = (k: string) => env[k] || undefined;
  const r = schema.safeParse({
    SLACK_SIGNING_SECRET: pick("SLACK_SIGNING_SECRET"),
    SLACK_ALLOWED_TEAM_ID: pick("SLACK_ALLOWED_TEAM_ID"),
    CRON_SECRET: pick("CRON_SECRET"),
    LOCAL_MOCK_MODE: pick("LOCAL_MOCK_MODE"),
    LLM_PROVIDER: pick("LLM_PROVIDER"),
  });
  if (!r.success) throw new Error(`invalid server config: ${r.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  return r.data;
}
