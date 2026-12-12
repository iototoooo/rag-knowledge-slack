import type { Database } from "@/lib/db/types";
import { parseSlackPayload } from "./events";
import { enqueueSlackEvent } from "./queue";
import { verifySlackSignature } from "./verify";

const MAX_BODY_BYTES = 64 * 1024;

export interface SlackIngressDeps {
  signingSecret: string;
  allowedTeamId: string | null;
  db: Database;
  /** ACK 後の処理起動 (Next.js では after())。キューが正であり、これはきっかけにすぎない */
  scheduleProcessing: () => void;
  nowSeconds?: () => number;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

/**
 * Slack Events API の受信。ここでは重い処理をしない:
 *   生ボディで署名検証 → 入力検証 → キューへ永続化 (失敗なら 500 = Slack が再送) → 200 ACK
 * 質問処理はワーカー (processSlackQueue) が行う。
 */
export async function handleSlackEvent(request: Request, deps: SlackIngressDeps): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return json({ error: "payload too large" }, 413);

  const sig = verifySlackSignature({
    signingSecret: deps.signingSecret,
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    rawBody,
    nowSeconds: deps.nowSeconds?.(),
  });
  if (!sig.ok) return json({ error: "invalid signature" }, 401);

  const payload = parseSlackPayload(rawBody, deps.allowedTeamId);
  switch (payload.kind) {
    case "url_verification":
      return json({ challenge: payload.challenge });
    case "invalid":
      return json({ error: "invalid payload" }, 400);
    case "ignored":
      return new Response(null, { status: 200 });
    case "question": {
      let outcome: "enqueued" | "duplicate";
      try {
        outcome = await deps.db.asService((q) =>
          enqueueSlackEvent(q, {
            eventId: payload.eventId,
            teamId: payload.teamId,
            slackUserId: payload.slackUserId,
            channelId: payload.channelId,
            channelType: payload.channelType,
            replyThreadTs: payload.replyThreadTs,
            question: payload.text.slice(0, 4000),
          }),
        );
      } catch {
        // 永続化できなければ成功応答を返さない (Slack の再送に任せる)
        return json({ error: "temporarily unavailable" }, 500);
      }
      if (outcome === "enqueued") deps.scheduleProcessing();
      return new Response(null, { status: 200, headers: { "x-queue-result": outcome } });
    }
  }
}
