import type { MatchedChunk } from "@/lib/db/repository";
import type { AnswerDraft, AnswerGenerator, GenerationInput } from "./generation";

/**
 * 根拠判定 (ローカル・モック用)。
 *  - 「関連性」= ベクトル検索の類似度 (検索段階)。無関係な文書にも値が付く
 *  - 「根拠」  = 質問の焦点語 (固有の内容語) が参考文書の本文に実際に書かれているか
 * 実運用では Claude が根拠の有無を判断し、サーバーが引用 (evidence) を照合する。
 * このモックはその流れを API なしで検証するための決定的な代用品。
 */

/** 質問の言い回し・文書種別など、どの質問にも現れる汎用語 (焦点語から除外) */
const GENERIC_TERMS = new Set([
  "何", "どれ", "どこ", "どの", "いつ", "誰", "いくら",
  "提案", "提案書", "報告", "報告書", "資料", "文書", "案件", "内容", "情報", "記載", "検索", "一覧", "全て",
]);

const CONTENT_TERM = /^[\p{Script=Han}\p{Script=Katakana}ー0-9a-z.%]+$/u;
const KATAKANA = /^[\p{Script=Katakana}ー]+$/u;
const segmenter = new Intl.Segmenter("ja", { granularity: "word" });

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

/** 質問の焦点語を抽出 (カタカナの分割断片は結合し、汎用語・1文字語・かな混じり語は除く) */
export function focusTerms(question: string): string[] {
  const words = [...segmenter.segment(question.normalize("NFKC").toLowerCase())]
    .filter((s) => s.isWordLike)
    .map((s) => s.segment);
  const merged: string[] = [];
  for (const w of words) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && KATAKANA.test(prev) && KATAKANA.test(w)) merged[merged.length - 1] = prev + w;
    else merged.push(w);
  }
  return [...new Set(merged.filter((w) => w.length >= 2 && CONTENT_TERM.test(w) && !GENERIC_TERMS.has(w)))];
}

export function splitSentences(content: string): string[] {
  return content
    .split(/\n|(?<=。)/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
}

export interface EvidenceAssessment {
  terms: string[];
  foundTerms: string[];
  coverage: number;
  sentences: { chunkIndex: number; sentence: string; matched: string[] }[];
}

export function assessEvidence(terms: string[], chunks: MatchedChunk[]): EvidenceAssessment {
  // 焦点語の出現確認は文書名・節名も含めるが、引用 (evidence) に使うのは本文の文のみ
  const haystack = chunks.map((c) => norm(`${c.title}\n${c.sectionTitle ?? ""}\n${c.content}`)).join("\n");
  const foundTerms = terms.filter((t) => haystack.includes(norm(t)));
  const sentences = chunks.flatMap((c, chunkIndex) =>
    splitSentences(c.content).map((sentence) => ({
      chunkIndex,
      sentence,
      matched: terms.filter((t) => norm(sentence).includes(norm(t))),
    })),
  );
  return { terms, foundTerms, coverage: terms.length ? foundTerms.length / terms.length : 0, sentences };
}

/** 焦点語の過半が参考文書に書かれていなければ「根拠なし」 */
export const MIN_EVIDENCE_COVERAGE = 0.5;
const MAX_CLAIMS = 3;

export class EvidenceMockGenerator implements AnswerGenerator {
  readonly model = "local-evidence-mock";

  async generate(input: GenerationInput): Promise<AnswerDraft> {
    // 追加質問で焦点語がない場合 (例:「それはいつ?」) のみ、同じ利用者の直前の質問から補う
    let terms = focusTerms(input.question);
    if (terms.length === 0) terms = input.history.length ? focusTerms(input.history[input.history.length - 1]) : [];
    const a = assessEvidence(terms, input.chunks);
    if (terms.length === 0 || a.coverage <= MIN_EVIDENCE_COVERAGE) return { status: "no_answer", claims: [] };

    const picked = a.sentences
      .filter((s) => s.matched.length > 0)
      .sort((x, y) => y.matched.length - x.matched.length || x.chunkIndex - y.chunkIndex)
      .slice(0, MAX_CLAIMS);
    if (picked.length === 0) return { status: "no_answer", claims: [] };
    return {
      status: "answered",
      claims: picked.map((s) => ({ text: s.sentence, citations: [s.chunkIndex + 1], evidence: s.sentence })),
    };
  }
}
