import type { Database } from "@/lib/db/types";
import { answerQuestion, ERROR_TEXT, type AnswerDeps } from "@/lib/rag/answer";
import { SlackApiError, type SlackClient } from "./client";
import { claimJobs, markJobDone, markJobFailed, saveAnswerText, saveThinkingTs, type QueueJob } from "./queue";
import { withSlackRetry, type RetryOptions } from "./retry";

export const THINKING_TEXT = "考え中です… :hourglass_flowing_sand:";

export interface WorkerDeps {
  db: Database;
  slack: SlackClient;
  answer: AnswerDeps;
  retry?: Partial<RetryOptions>;
}

export interface WorkerSummary {
  processed: number;
  done: number;
  retried: number;
  failed: number;
}

async function processJob(deps: WorkerDeps, job: QueueJob): Promise<void> {
  const send = <T>(fn: () => Promise<T>) => withSlackRetry(fn, deps.retry);

  // 1. 「考え中」(再試行時は送信済みなら再送しない)
  let thinkingTs = job.thinkingTs;
  if (!thinkingTs) {
    thinkingTs = (await send(() => deps.slack.postMessage({ channel: job.channelId, text: THINKING_TEXT, threadTs: job.replyThreadTs }))).ts;
    await deps.db.asService((q) => saveThinkingTs(q, job.id, thinkingTs!));
  }

  // 2. 回答生成 (生成済みなら再利用: 送信失敗の再試行で LLM を再実行しない)
  let text = job.answerText;
  if (text === null) {
    const result = await answerQuestion(
      deps.answer,
      {
        kind: "slack", teamId: job.teamId, slackUserId: job.slackUserId, channelId: job.channelId,
        channelType: job.channelType, threadTs: job.replyThreadTs, eventId: job.eventId,
      },
      job.question,
    );
    text = result.text;
    await deps.db.asService((q) => saveAnswerText(q, job.id, text!));
  }

  // 3. 「考え中」を最終回答に差し替え。差し替え不能なら新規投稿
  try {
    await send(() => deps.slack.updateMessage({ channel: job.channelId, ts: thinkingTs!, text: text! }));
  } catch (e) {
    if (e instanceof SlackApiError && !e.retryable) {
      await send(() => deps.slack.postMessage({ channel: job.channelId, text: text!, threadTs: job.replyThreadTs }));
    } else throw e;
  }
}

/**
 * キューから取り出して処理する。ACK とは分離され、次のいずれかから呼ばれる:
 *  - 受信ルートの after() (即時処理のきっかけ。ベストエフォート)
 *  - /api/slack/worker (Cron。取りこぼし・再試行の回収)
 */
export async function processSlackQueue(deps: WorkerDeps, limit = 5): Promise<WorkerSummary> {
  const jobs = await deps.db.asService((q) => claimJobs(q, limit));
  const summary: WorkerSummary = { processed: jobs.length, done: 0, retried: 0, failed: 0 };
  for (const job of jobs) {
    try {
      await processJob(deps, job);
      await deps.db.asService((q) => markJobDone(q, job.id));
      summary.done++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const outcome = await deps.db.asService((q) => markJobFailed(q, job, msg));
      if (outcome === "failed") {
        summary.failed++;
        // 最終失敗は利用者に知らせる (これも失敗しうるので握りつぶす)
        await deps.slack.postMessage({ channel: job.channelId, text: ERROR_TEXT, threadTs: job.replyThreadTs }).catch(() => undefined);
      } else summary.retried++;
    }
  }
  return summary;
}
