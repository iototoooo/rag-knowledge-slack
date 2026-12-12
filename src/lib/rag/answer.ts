import { mintUserToken } from "@/lib/auth/user-token";
import { NO_EVIDENCE_MESSAGE, NO_RESULT_MESSAGE } from "@/lib/domain";
import {
  insertQueryLog, loadThreadHistory, resolveSlackUser, saveThreadTurn,
  type AccessGrant, type QueryLogEntry, type ThreadKey,
} from "@/lib/db/repository";
import type { Database } from "@/lib/db/types";
import type { Embedder } from "@/lib/embedding/embedder";
import { focusTerms } from "./evidence";
import { GenerationError, type AnswerGenerator } from "./generation";
import type { Citation } from "./prompt";
import { validateQuestion } from "./question";
import { DEFAULT_SEARCH_OPTIONS, searchAsUser, type SearchOptions } from "./search";
import { renderAnswer, verifyAnswer, type VerifiedAnswer } from "./verify-answer";

export type Requester =
  | {
      kind: "slack";
      teamId: string;
      slackUserId: string;
      channelId: string;
      channelType: "mention" | "dm" | "thread";
      /** 会話のスレッド (メンションは元メッセージの ts、スレッド内はその thread_ts)。DM 直下は null */
      threadTs: string | null;
      eventId?: string;
    }
  /** local: スクリプト・テスト用 / web: Web 画面 (サーバー側で認証済みの社内ユーザー ID のみ) */
  | { kind: "local" | "web"; userId: string };

export interface AnswerResult {
  status: QueryLogEntry["resultStatus"];
  text: string;
  /** 検証を通過した主張 (refs は citations の ref)。回答できなかった場合は空 */
  claims: VerifiedAnswer["claims"];
  citations: Citation[];
  rejectedClaims: VerifiedAnswer["rejected"];
  logId: number;
}

export interface AnswerDeps {
  db: Database;
  jwtSecret: string;
  embedder: Embedder;
  generator: AnswerGenerator;
  searchOptions?: SearchOptions;
  now?: () => number;
}

export const UNLINKED_TEXT = "Slackアカウントが社内ユーザーと連携されていないため検索できません。管理者に連携を依頼してください。";
export const ERROR_TEXT = "エラーが発生しました。時間をおいて再度お試しください。";

/** 追加質問で焦点語が少ない場合だけ、同じ利用者の直前の質問を検索語に補う */
export function retrievalQuery(question: string, history: string[]): string {
  if (history.length === 0 || focusTerms(question).length >= 2) return question;
  return `${history[history.length - 1]} ${question}`;
}

/**
 * 質問 → 利用者解決 → (スレッド履歴: 同一利用者のみ) → RLS付き検索 → 0件なら即「見つかりませんでした」
 * → 回答生成 → 出典・引用の検証 → 根拠がなければ「該当情報なし」 → 監査ログ。
 * 部署は Slack の入力から一切受け取らない。
 */
export async function answerQuestion(deps: AnswerDeps, requester: Requester, rawQuestion: unknown): Promise<AnswerResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const slack = requester.kind === "slack" ? requester : null;
  const threadKey: ThreadKey | null =
    slack && slack.threadTs ? { teamId: slack.teamId, channelId: slack.channelId, threadTs: slack.threadTs } : null;
  let access: AccessGrant[] = [];

  const log = (e: Omit<QueryLogEntry, "slackTeamId" | "slackUserId" | "slackChannelId" | "slackEventId" | "channelType" | "threadTs" | "latencyMs" | "accessSnapshot">) =>
    deps.db.asService((q) =>
      insertQueryLog(q, {
        slackTeamId: slack?.teamId ?? null,
        slackUserId: slack?.slackUserId ?? null,
        slackChannelId: slack?.channelId ?? null,
        slackEventId: slack?.eventId ?? null,
        channelType: requester.kind === "slack" ? requester.channelType : requester.kind,
        threadTs: slack?.threadTs ?? null,
        accessSnapshot: access,
        latencyMs: now() - started,
        ...e,
      }),
    );
  const empty = { retrievedDocumentIds: [], retrievedChunkIds: [], citedChunkIds: [], topSimilarity: null, model: null };

  const v = validateQuestion(rawQuestion);
  const questionForLog = typeof rawQuestion === "string" ? rawQuestion.slice(0, 2000) : "";

  const userId =
    requester.kind !== "slack"
      ? requester.userId
      : await deps.db.asService((q) => resolveSlackUser(q, requester.teamId, requester.slackUserId));

  if (!userId) {
    const logId = await log({ userId: null, question: questionForLog, resultStatus: "rejected", errorCode: "unlinked_user", ...empty });
    return { status: "rejected", text: UNLINKED_TEXT, claims: [], citations: [], rejectedClaims: [], logId };
  }
  if (!v.ok) {
    const logId = await log({ userId, question: questionForLog, resultStatus: "rejected", errorCode: "invalid_question", ...empty });
    return { status: "rejected", text: v.error, claims: [], citations: [], rejectedClaims: [], logId };
  }

  try {
    const history = threadKey ? await deps.db.asService((q) => loadThreadHistory(q, threadKey, userId)) : [];
    const token = await mintUserToken(userId, deps.jwtSecret, 60);
    const found = await searchAsUser(deps.db, token, retrievalQuery(v.question, history), deps.embedder, deps.searchOptions ?? DEFAULT_SEARCH_OPTIONS);
    access = found.access;
    const { chunks } = found;
    const retrieved = {
      retrievedDocumentIds: [...new Set(chunks.map((c) => c.documentId))],
      retrievedChunkIds: chunks.map((c) => c.chunkId),
      topSimilarity: chunks[0]?.similarity ?? null,
    };
    const remember = async (status: string) => {
      if (threadKey) await deps.db.asService((q) => saveThreadTurn(q, threadKey, userId, v.question, status));
    };

    if (chunks.length === 0) {
      // 参考文書がなければ生成モデルを呼ばない (ハルシネーション防止 + コスト削減)
      await remember("no_result");
      const logId = await log({ userId, question: v.question, resultStatus: "no_result", errorCode: null, ...empty, ...retrieved });
      return { status: "no_result", text: NO_RESULT_MESSAGE, claims: [], citations: [], rejectedClaims: [], logId };
    }

    const draft = await deps.generator.generate({ question: v.question, history, chunks });
    const verified = verifyAnswer(draft, chunks);
    const status = verified.status === "answered" ? "answered" : "no_answer";
    await remember(status);
    const logId = await log({
      userId, question: v.question, resultStatus: status, model: deps.generator.model, errorCode: null,
      citedChunkIds: verified.citations.map((c) => c.chunkId), ...retrieved,
    });
    return {
      status,
      text: status === "answered" ? renderAnswer(verified) : NO_EVIDENCE_MESSAGE,
      claims: status === "answered" ? verified.claims : [],
      citations: verified.citations,
      rejectedClaims: verified.rejected,
      logId,
    };
  } catch (e) {
    const code = e instanceof GenerationError ? `generation_${e.code}` : "internal_error";
    const logId = await log({ userId, question: v.question, resultStatus: "error", errorCode: code, ...empty });
    return { status: "error", text: ERROR_TEXT, claims: [], citations: [], rejectedClaims: [], logId };
  }
}
