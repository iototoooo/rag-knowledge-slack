import { after } from "next/server";
import { getRuntime } from "@/lib/server/runtime";
import { handleSlackEvent } from "@/lib/slack/handler";
import { processSlackQueue } from "@/lib/slack/worker";

/**
 * Slack Events API 受信口: 署名検証 → キュー永続化 → 即時 ACK。
 * 質問処理は after() でワーカーを起動 (ベストエフォート)。取りこぼしは /api/slack/worker (Cron) が回収する。
 */
export async function POST(request: Request): Promise<Response> {
  let runtime;
  try {
    runtime = await getRuntime();
  } catch {
    return Response.json({ error: "server misconfigured" }, { status: 500 });
  }
  if (!runtime) return Response.json({ error: "slack integration is not configured" }, { status: 503 });
  const rt = runtime;
  return handleSlackEvent(request, {
    signingSecret: rt.signingSecret,
    allowedTeamId: rt.allowedTeamId,
    db: rt.db,
    scheduleProcessing: () =>
      after(async () => {
        try {
          await processSlackQueue(rt.worker);
        } catch (e) {
          console.error("slack worker failed", e instanceof Error ? e.message : e);
        }
      }),
  });
}
