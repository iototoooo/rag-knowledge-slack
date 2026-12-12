import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { MatchedChunk } from "@/lib/db/repository";
import { buildPrompt } from "./prompt";

/** 生成モデルの出力形式。evidence は参考文書からの逐語引用 (サーバー側で照合する) */
export const AnswerDraftSchema = z.object({
  status: z.enum(["answered", "no_answer"]),
  claims: z.array(
    z.object({
      text: z.string(),
      citations: z.array(z.number().int()),
      evidence: z.string(),
    }),
  ),
});
export type AnswerDraft = z.infer<typeof AnswerDraftSchema>;

export interface GenerationInput {
  question: string;
  /** 同じスレッド・同じ利用者の過去の質問 (新しい順ではなく古い順) */
  history: string[];
  /** RLS + 所属再照合済みの参考文書のみ */
  chunks: MatchedChunk[];
}

/** 回答生成の差し替え口 (実 Claude / モック) */
export interface AnswerGenerator {
  readonly model: string;
  generate(input: GenerationInput): Promise<AnswerDraft>;
}

/** API の使用量 (課金計算用)。キャッシュは使わないため入力・出力のみ */
export interface GenerationUsage {
  inputTokens: number;
  outputTokens: number;
}

export class GenerationError extends Error {
  /** 応答が返った後の失敗 (拒否・出力切れ等) は課金済みなので使用量を持つ。通信失敗等では undefined */
  constructor(message: string, readonly code: string, readonly usage?: GenerationUsage) {
    super(message);
  }
}

/**
 * サーバー側フォールバック (拒否時に別モデルで再生成) が無いモデル。
 * Claude Haiku 5.5 は fallbacks を付けても拒否はそのまま返り (配列形式は 400)、付ける意味がないため送らない。
 */
const MODELS_WITHOUT_SERVER_FALLBACK = new Set(["claude-haiku-5-5"]);

/** テストで差し替えられるよう、使う SDK メソッドだけを型にする */
export interface ClaudeClientLike {
  beta: { messages: { parse: Anthropic["beta"]["messages"]["parse"] } };
}

/**
 * Claude による回答生成 (構造化出力)。この工程では呼び出さない (LLM_PROVIDER=claude かつ API キー設定時のみ生成)。
 * - モデルは必ず明示指定する (既定値なし)。高価格モデルが暗黙に使われることを防ぐ
 * - 出力上限 maxTokens で 1 回あたりの出力費用の上限を固定する
 * - 拒否 (stop_reason=refusal) 時の server-side fallback (fallbacks: "default") は対応モデルのみ付ける。
 *   フォールバックが働いた場合、再生成分はフォールバック先モデルの単価で加算課金される。
 *   Haiku 5.5 には無いので付けない (拒否はそのままエラー)
 * - SDK の自動再試行 (429/5xx) は maxRetries で指定 (既定 2)。評価スクリプトは 0 にして追加課金を防ぐ
 */
export class ClaudeAnswerGenerator implements AnswerGenerator {
  readonly model: string;
  private readonly client: ClaudeClientLike;

  private readonly maxTokens: number;

  constructor(opts: { model: string; maxTokens?: number; client?: ClaudeClientLike; apiKey?: string; maxRetries?: number }) {
    if (!opts.model?.trim()) throw new Error("Claude model must be specified explicitly");
    this.model = opts.model.trim();
    this.maxTokens = opts.maxTokens ?? 4000;
    this.client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, maxRetries: opts.maxRetries ?? 2, timeout: 60_000 });
  }

  async generate(input: GenerationInput): Promise<AnswerDraft> {
    return (await this.generateWithUsage(input)).draft;
  }

  /** 1 回だけ API を呼び、回答と使用量を返す (評価スクリプトの費用計算用) */
  async generateWithUsage(input: GenerationInput): Promise<{ draft: AnswerDraft; usage: GenerationUsage }> {
    const prompt = buildPrompt(input.question, input.chunks, input.history);
    const fallback = MODELS_WITHOUT_SERVER_FALLBACK.has(this.model)
      ? {}
      : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: this.maxTokens,
      ...fallback,
      // 思考は既定 (adaptive)。思考トークンも max_tokens に含まれるため effort を low に抑える
      output_config: { effort: "low", format: betaZodOutputFormat(AnswerDraftSchema) },
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
    });
    const usage: GenerationUsage = { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
    if (response.stop_reason === "refusal") throw new GenerationError("model refused", "refusal", usage);
    if (response.stop_reason === "max_tokens") throw new GenerationError("output truncated", "max_tokens", usage);
    const parsed = AnswerDraftSchema.safeParse(response.parsed_output);
    if (!parsed.success) throw new GenerationError("unparseable output", "invalid_output", usage);
    return { draft: parsed.data, usage };
  }
}
