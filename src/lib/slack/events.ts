import { z } from "zod";

/**
 * Slack Events API のうち、本ボットが扱うもの:
 *  - app_mention       … チャンネルでのメンション
 *  - message (im)      … DM
 *  - thread_ts あり    … スレッドでの追加質問 (会話文脈は次工程で thread_ts 単位に管理)
 * 部署・権限に関わる情報はイベントから一切取らない (user / team の ID のみ)。
 */
const eventSchema = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  user: z.string().regex(/^[UW][A-Z0-9]{2,20}$/).optional(),
  text: z.string().max(4000).optional(),
  channel: z.string().regex(/^[CDG][A-Z0-9]{2,20}$/).optional(),
  channel_type: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
});

const envelopeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("url_verification"), challenge: z.string().min(1).max(200) }),
  z.object({
    type: z.literal("event_callback"),
    team_id: z.string().regex(/^T[A-Z0-9]{2,20}$/),
    event_id: z.string().min(1).max(64),
    event: eventSchema,
  }),
]);

export type ParsedSlackPayload =
  | { kind: "url_verification"; challenge: string }
  | {
      kind: "question";
      eventId: string;
      teamId: string;
      slackUserId: string;
      channelId: string;
      channelType: "mention" | "dm" | "thread";
      text: string;
      /** 返信先スレッド (スレッド外メンションは元メッセージの ts を起点にする) */
      replyThreadTs: string | null;
    }
  | { kind: "ignored"; reason: string }
  | { kind: "invalid"; reason: string };

export function parseSlackPayload(rawBody: string, allowedTeamId: string | null): ParsedSlackPayload {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { kind: "invalid", reason: "malformed json" };
  }
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) {
    const type = (json as { type?: unknown } | null)?.type;
    return typeof type === "string" && type !== "url_verification" && type !== "event_callback"
      ? { kind: "ignored", reason: `unsupported envelope: ${type}` }
      : { kind: "invalid", reason: "schema mismatch" };
  }
  const p = parsed.data;
  if (p.type === "url_verification") return { kind: "url_verification", challenge: p.challenge };

  // 許可したワークスペース以外からのイベントは拒否 (他ワークスペースの同一ユーザーIDによる偽装対策)
  if (allowedTeamId && p.team_id !== allowedTeamId) return { kind: "invalid", reason: "team not allowed" };

  const e = p.event;
  if (e.bot_id || e.subtype) return { kind: "ignored", reason: "bot or subtype message" };
  if (!e.user || !e.channel || typeof e.text !== "string") return { kind: "ignored", reason: "missing fields" };

  const isDm = e.type === "message" && e.channel_type === "im";
  if (e.type !== "app_mention" && !isDm) return { kind: "ignored", reason: `unsupported event: ${e.type}` };

  return {
    kind: "question",
    eventId: p.event_id,
    teamId: p.team_id,
    slackUserId: e.user,
    channelId: e.channel,
    channelType: e.thread_ts ? "thread" : isDm ? "dm" : "mention",
    text: e.text,
    replyThreadTs: e.thread_ts ?? (isDm ? null : (e.ts ?? null)),
  };
}
