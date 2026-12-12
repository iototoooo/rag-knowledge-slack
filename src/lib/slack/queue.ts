import type { Queryable } from "@/lib/db/types";

/** Slack イベントキュー (service_role 専用テーブル) */
export interface QueuedEvent {
  eventId: string;
  teamId: string;
  slackUserId: string;
  channelId: string;
  channelType: "mention" | "dm" | "thread";
  replyThreadTs: string | null;
  question: string;
}

export interface QueueJob extends QueuedEvent {
  id: number;
  attempts: number;
  thinkingTs: string | null;
  answerText: string | null;
}

export const MAX_JOB_ATTEMPTS = 5;
const LOCK_SECONDS = 120;

/** ACK 前に永続化。event_id 重複なら 'duplicate' (Slack の再送を含む) */
export async function enqueueSlackEvent(q: Queryable, e: QueuedEvent): Promise<"enqueued" | "duplicate"> {
  const r = await q.query<{ id: number }>(
    `insert into public.slack_event_queue
       (event_id, slack_team_id, slack_user_id, channel_id, channel_type, reply_thread_ts, question)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (event_id) do nothing returning id`,
    [e.eventId, e.teamId, e.slackUserId, e.channelId, e.channelType, e.replyThreadTs, e.question],
  );
  return r.rows.length ? "enqueued" : "duplicate";
}

/**
 * 処理可能なジョブを取得してロックする。
 * pending、または処理中のまま停止したもの (locked_until 超過) を対象にし、skip locked で並行ワーカーの二重処理を防ぐ。
 */
export async function claimJobs(q: Queryable, limit: number): Promise<QueueJob[]> {
  const r = await q.query<{
    id: string | number; event_id: string; slack_team_id: string; slack_user_id: string; channel_id: string;
    channel_type: QueueJob["channelType"]; reply_thread_ts: string | null; question: string; attempts: number;
    thinking_ts: string | null; answer_text: string | null;
  }>(
    `update public.slack_event_queue set status = 'processing', attempts = attempts + 1,
            locked_until = now() + make_interval(secs => $2), updated_at = now()
     where id in (
       select id from public.slack_event_queue
       where (status = 'pending' and next_attempt_at <= now())
          or (status = 'processing' and locked_until < now())
       order by id limit $1 for update skip locked
     ) returning *`,
    [limit, LOCK_SECONDS],
  );
  return r.rows
    .map((x) => ({
      id: Number(x.id), eventId: x.event_id, teamId: x.slack_team_id, slackUserId: x.slack_user_id,
      channelId: x.channel_id, channelType: x.channel_type, replyThreadTs: x.reply_thread_ts, question: x.question,
      attempts: x.attempts, thinkingTs: x.thinking_ts, answerText: x.answer_text,
    }))
    .sort((a, b) => a.id - b.id);
}

export async function saveThinkingTs(q: Queryable, id: number, ts: string): Promise<void> {
  await q.query("update public.slack_event_queue set thinking_ts = $2, updated_at = now() where id = $1", [id, ts]);
}

export async function saveAnswerText(q: Queryable, id: number, text: string): Promise<void> {
  await q.query("update public.slack_event_queue set answer_text = $2, updated_at = now() where id = $1", [id, text]);
}

/** 完了時は質問・回答本文を消去 (キューに機密情報を残さない。監査は query_logs で行う) */
export async function markJobDone(q: Queryable, id: number): Promise<void> {
  await q.query(
    `update public.slack_event_queue set status = 'done', locked_until = null, answer_text = null,
            question = '', last_error = null, updated_at = now() where id = $1`,
    [id],
  );
}

export async function markJobFailed(q: Queryable, job: QueueJob, error: string): Promise<"retry" | "failed"> {
  const final = job.attempts >= MAX_JOB_ATTEMPTS;
  const delaySec = Math.min(2 ** job.attempts * 5, 600);
  await q.query(
    `update public.slack_event_queue
     set status = $2, locked_until = null, last_error = $3,
         next_attempt_at = now() + make_interval(secs => $4), updated_at = now()
     where id = $1`,
    [job.id, final ? "failed" : "pending", error.slice(0, 500), delaySec],
  );
  return final ? "failed" : "retry";
}
