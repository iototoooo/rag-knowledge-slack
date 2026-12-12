import { EvidenceMockGenerator } from "./evidence";
import { ClaudeAnswerGenerator, type AnswerGenerator } from "./generation";

/**
 * 回答生成の切り替え。既定はモック (API を呼ばない)。
 *   LLM_PROVIDER=mock   … EvidenceMockGenerator (既定)
 *   LLM_PROVIDER=claude … ClaudeAnswerGenerator。ANTHROPIC_API_KEY と CLAUDE_MODEL の両方が必須
 *                          (モデルの既定値は持たない: 高価格モデルを暗黙に呼ばないため)
 *   CLAUDE_MAX_TOKENS    … 1 回あたりの出力上限 (既定 4000)
 */
export function createAnswerGenerator(env: Record<string, string | undefined> = process.env): AnswerGenerator {
  const provider = (env.LLM_PROVIDER ?? "mock").trim();
  if (provider === "mock") return new EvidenceMockGenerator();
  if (provider === "claude") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("LLM_PROVIDER=claude requires ANTHROPIC_API_KEY");
    if (!env.CLAUDE_MODEL?.trim()) throw new Error("LLM_PROVIDER=claude requires CLAUDE_MODEL (no default model)");
    const maxTokens = env.CLAUDE_MAX_TOKENS ? Number(env.CLAUDE_MAX_TOKENS) : undefined;
    if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens >= 256 && maxTokens <= 16000)) {
      throw new Error("CLAUDE_MAX_TOKENS must be an integer between 256 and 16000");
    }
    return new ClaudeAnswerGenerator({ apiKey: env.ANTHROPIC_API_KEY, model: env.CLAUDE_MODEL, maxTokens });
  }
  throw new Error(`unknown LLM_PROVIDER: ${provider}`);
}
