import { describe, expect, it } from "vitest";
import { loadServerConfig } from "@/lib/config";
import type { MatchedChunk } from "@/lib/db/repository";
import { assessEvidence, EvidenceMockGenerator, focusTerms } from "@/lib/rag/evidence";
import { ClaudeAnswerGenerator, GenerationError, type ClaudeClientLike } from "@/lib/rag/generation";
import { createAnswerGenerator } from "@/lib/rag/generator-factory";
import { renderAnswer, verifyAnswer } from "@/lib/rag/verify-answer";

const chunk = (i: number, content: string, over: Partial<MatchedChunk> = {}): MatchedChunk => ({
  chunkId: 100 + i, documentId: `doc-${i}`, fileName: `file${i}.pdf`, title: `文書${i}`, department: "it", confidentiality: 2,
  sectionTitle: `${i}. 節`, pageStart: i, pageEnd: i, content, similarity: 0.3, ...over,
});

const chunks = [
  chunk(1, "認証基盤は Keycloak を導入した。\n拠点間の専用線は SD-WAN へ切り替えた。"),
  chunk(2, "回線費用は月額260万円→182万円(30%削減)", { pageStart: 2, pageEnd: 3, sectionTitle: null }),
];

describe("回答と出典の対応検証", () => {
  it("正しい引用は採用し、使われた文書だけを出典として番号を振り直す", () => {
    const v = verifyAnswer(
      { status: "answered", claims: [{ text: "回線費用は月額260万円→182万円で30%削減 [2]", citations: [2], evidence: "月額260万円→182万円(30%削減)" }] },
      chunks,
    );
    expect(v.status).toBe("answered");
    expect(v.claims).toEqual([{ text: "回線費用は月額260万円→182万円で30%削減", refs: [1] }]);
    expect(v.citations).toMatchObject([{ ref: 1, chunkId: 102, fileName: "file2.pdf", pageStart: 2, pageEnd: 3 }]);
    expect(renderAnswer(v)).toContain("[1] file2.pdf p.2-3");
  });

  it.each([
    ["範囲外の出典番号 (架空の出典)", { text: "x を使用", citations: [3], evidence: "認証基盤は Keycloak を導入した" }, "invalid_citation"],
    ["出典なし", { text: "x を使用", citations: [], evidence: "認証基盤は Keycloak を導入した" }, "no_citation"],
    ["引用が本文に存在しない", { text: "OpenLDAP を使用", citations: [1], evidence: "認証基盤は OpenLDAP を導入した" }, "evidence_not_found"],
    ["引用元と別の文書を出典にした", { text: "30%削減", citations: [1], evidence: "月額260万円→182万円(30%削減)" }, "evidence_not_found"],
    ["本文にない数値を主張", { text: "費用は50%削減", citations: [2], evidence: "月額260万円→182万円(30%削減)" }, "unsupported_number"],
    ["参考文書以外のファイル名", { text: "詳細は secret-plan.docx 参照", citations: [1], evidence: "認証基盤は Keycloak を導入した" }, "unknown_source"],
  ] as const)("%s は不採用", (_name, claim, reason) => {
    const v = verifyAnswer({ status: "answered", claims: [{ ...claim, citations: [...claim.citations] }] }, chunks);
    expect(v.status).toBe("no_answer");
    expect(v.rejected[0].reason).toBe(reason);
  });

  it("no_answer はそのまま該当なし", () => {
    expect(verifyAnswer({ status: "no_answer", claims: [] }, chunks)).toMatchObject({ status: "no_answer", citations: [] });
  });
});

describe("根拠判定 (関連性と根拠の区別)", () => {
  it("焦点語の抽出: 汎用語・かな混じり語を除き、分割されたカタカナ語を結合する", () => {
    expect(focusTerms("ネットワーク刷新で回線コストはいくら減った？")).toEqual(["ネットワーク", "刷新", "回線", "コスト"]);
    expect(focusTerms("どの資料に記載がありますか")).toEqual([]);
  });

  it("類似度が付いていても、質問の焦点語が本文になければ回答しない (教材外の一般例)", async () => {
    const gen = new EvidenceMockGenerator();
    for (const q of ["量子コンピュータの導入事例は？", "医薬品の治験データ管理について", "ブロックチェーン基盤の構築費用は？"]) {
      expect((await gen.generate({ question: q, history: [], chunks })).status).toBe("no_answer");
    }
    const ok = await gen.generate({ question: "導入した認証基盤は？", history: [], chunks });
    expect(ok.status).toBe("answered");
    expect(verifyAnswer(ok, chunks).status).toBe("answered");
  });

  it("焦点語の網羅率を返す", () => {
    const a = assessEvidence(["回線", "費用", "医療"], chunks);
    expect(a.foundTerms).toEqual(["回線", "費用"]);
    expect(a.coverage).toBeCloseTo(2 / 3);
  });

  it("焦点語のない追加質問は、同じ利用者の直前の質問から焦点語を補う", async () => {
    const gen = new EvidenceMockGenerator();
    expect((await gen.generate({ question: "それはいくら？", history: [], chunks })).status).toBe("no_answer");
    expect((await gen.generate({ question: "それはいくら？", history: ["回線費用は？"], chunks })).status).toBe("answered");
  });
});

describe("Claude 生成器 (実 API は呼ばない: 偽クライアントで要求内容だけ検証)", () => {
  const fake = (response: Record<string, unknown>) => {
    const calls: Record<string, unknown>[] = [];
    const client = {
      beta: { messages: { parse: async (params: Record<string, unknown>) => (calls.push(params), { usage: { input_tokens: 1200, output_tokens: 300 }, ...response }) } },
    } as unknown as ClaudeClientLike;
    return { client, calls };
  };

  it("参考文書・構造化出力・拒否時フォールバックを指定し、結果を検証用の形で返す", async () => {
    const draft = { status: "answered", claims: [{ text: "t", citations: [1], evidence: "e" }] };
    const { client, calls } = fake({ stop_reason: "end_turn", parsed_output: draft });
    const g = new ClaudeAnswerGenerator({ client, model: "claude-test-model", maxTokens: 1500 });
    expect(await g.generate({ question: "Q", history: [], chunks })).toEqual(draft);
    const p = calls[0] as { model: string; fallbacks: string; system: string; messages: { content: string }[]; output_config: { format: unknown } };
    expect(p.model).toBe("claude-test-model");
    expect((calls[0] as { max_tokens: number }).max_tokens).toBe(1500);
    expect(p.fallbacks).toBe("default");
    expect(p.output_config.format).toBeTruthy();
    expect(p.messages[0].content).toContain("file1.pdf");
    expect(p.messages[0].content).toContain("file2.pdf");
  });

  it("Haiku 5.5 にはサーバー側フォールバックが無いので fallbacks を送らず、使用量を返す", async () => {
    const draft = { status: "no_answer", claims: [] };
    const { client, calls } = fake({ stop_reason: "end_turn", parsed_output: draft });
    const g = new ClaudeAnswerGenerator({ client, model: "claude-haiku-5-5", maxTokens: 4000, maxRetries: 0 });
    expect(await g.generateWithUsage({ question: "Q", history: [], chunks })).toEqual({ draft, usage: { inputTokens: 1200, outputTokens: 300 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("fallbacks");
    expect(calls[0]).not.toHaveProperty("betas");
    expect((calls[0] as { output_config: { effort: string } }).output_config.effort).toBe("low");
  });

  it("応答後の失敗 (出力切れ・拒否) は課金済みの使用量をエラーに持たせる", async () => {
    const g = new ClaudeAnswerGenerator({ model: "claude-haiku-5-5", client: fake({ stop_reason: "max_tokens", parsed_output: null }).client });
    const err = await g.generate({ question: "Q", history: [], chunks }).catch((e) => e);
    expect(err).toBeInstanceOf(GenerationError);
    expect(err.code).toBe("max_tokens");
    expect(err.usage).toEqual({ inputTokens: 1200, outputTokens: 300 });
  });

  it("拒否・出力不正はエラー (回答に使わない)", async () => {
    await expect(new ClaudeAnswerGenerator({ model: "m", client: fake({ stop_reason: "refusal", parsed_output: null }).client }).generate({ question: "Q", history: [], chunks }))
      .rejects.toBeInstanceOf(GenerationError);
    await expect(new ClaudeAnswerGenerator({ model: "m", client: fake({ stop_reason: "end_turn", parsed_output: { status: "x" } }).client }).generate({ question: "Q", history: [], chunks }))
      .rejects.toThrow(/unparseable/);
  });

  it("既定はモック。claude はキーとモデルの明示が必須、ローカルモックモードでは設定エラー", () => {
    expect(createAnswerGenerator({}).model).toBe("local-evidence-mock");
    expect(() => createAnswerGenerator({ LLM_PROVIDER: "claude" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => createAnswerGenerator({ LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "dummy" })).toThrow(/CLAUDE_MODEL/);
    expect(() => createAnswerGenerator({ LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "dummy", CLAUDE_MODEL: "m", CLAUDE_MAX_TOKENS: "999999" })).toThrow(/CLAUDE_MAX_TOKENS/);
    expect(createAnswerGenerator({ LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "dummy", CLAUDE_MODEL: "claude-haiku-5-5" }).model).toBe("claude-haiku-5-5");
    expect(() => new ClaudeAnswerGenerator({ model: " " })).toThrow(/explicitly/);
    expect(() => createAnswerGenerator({ LLM_PROVIDER: "other" })).toThrow();
    expect(() => loadServerConfig({ LOCAL_MOCK_MODE: "1", SLACK_SIGNING_SECRET: "x".repeat(20), LLM_PROVIDER: "claude" })).toThrow(/LLM_PROVIDER/);
  });
});
