import { timingSafeEqual } from "node:crypto";
import { getRuntime } from "@/lib/server/runtime";
import { processSlackQueue } from "@/lib/slack/worker";

/**
 * キュー処理のワーカー起動口 (Cron 用)。after() の取りこぼし・再試行待ちジョブを回収する。
 * Authorization: Bearer <CRON_SECRET> 必須。
 */
function authorized(request: Request, secret: string | null): boolean {
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function handle(request: Request): Promise<Response> {
  let runtime;
  try {
    runtime = await getRuntime();
  } catch {
    return Response.json({ error: "server misconfigured" }, { status: 500 });
  }
  if (!runtime) return Response.json({ error: "worker is not configured" }, { status: 503 });
  if (!authorized(request, runtime.cronSecret)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const summary = await processSlackQueue(runtime.worker, 10);
  return Response.json(summary);
}

export const GET = handle;
export const POST = handle;
