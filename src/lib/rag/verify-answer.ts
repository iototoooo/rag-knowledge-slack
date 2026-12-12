import type { MatchedChunk } from "@/lib/db/repository";
import type { AnswerDraft } from "./generation";
import { formatPages, type Citation } from "./prompt";

/**
 * 生成結果の検証。モデルの出力をそのまま信用しない。
 *  1. citations は渡した参考文書の番号 (1..N) のみ有効。範囲外 = 架空の出典 → その主張を不採用
 *  2. evidence (逐語引用) が、引用元として挙げた文書本文に実在すること
 *  3. 主張に含まれる数値が、引用元の本文に存在すること (数値の捏造防止)
 *  4. 主張に参考文書以外のファイル名が書かれていないこと
 * 出典の表示はモデルの文章からではなく、検証済みの番号から DB の値 (ファイル名・ページ・節名) で組み立てる。
 */
export type RejectReason = "no_citation" | "invalid_citation" | "evidence_not_found" | "unsupported_number" | "unknown_source" | "empty";

export interface VerifiedAnswer {
  status: "answered" | "no_answer";
  claims: { text: string; refs: number[] }[];
  citations: Citation[];
  rejected: { text: string; reason: RejectReason }[];
}

const compact = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").replace(/[「」『』"']/g, "");
const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
const FILE_RE = /[\w\-.]+\.(?:pdf|docx?|pptx?|xlsx?|md)\b/gi;

function verifyClaim(
  claim: AnswerDraft["claims"][number],
  chunks: MatchedChunk[],
): { ok: true; text: string; refs: number[] } | { ok: false; reason: RejectReason; text: string } {
  const text = claim.text.replace(/\[\d+\]/g, "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, reason: "empty", text };
  const refs = [...new Set(claim.citations)];
  if (refs.length === 0) return { ok: false, reason: "no_citation", text };
  if (refs.some((r) => !Number.isInteger(r) || r < 1 || r > chunks.length)) return { ok: false, reason: "invalid_citation", text };

  const cited = refs.map((r) => chunks[r - 1]);
  const citedBody = compact(cited.map((c) => c.content).join("\n"));
  const evidence = compact(claim.evidence);
  if (evidence.length < 4 || !cited.some((c) => compact(c.content).includes(evidence))) {
    return { ok: false, reason: "evidence_not_found", text };
  }
  for (const n of text.normalize("NFKC").match(NUMBER_RE) ?? []) {
    if (!citedBody.includes(n)) return { ok: false, reason: "unsupported_number", text };
  }
  const allowedFiles = new Set(chunks.map((c) => c.fileName.toLowerCase()));
  if ((text.match(FILE_RE) ?? []).some((f) => !allowedFiles.has(f.toLowerCase()))) {
    return { ok: false, reason: "unknown_source", text };
  }
  return { ok: true, text, refs };
}

export function verifyAnswer(draft: AnswerDraft, chunks: MatchedChunk[]): VerifiedAnswer {
  if (draft.status === "no_answer") return { status: "no_answer", claims: [], citations: [], rejected: [] };
  const rejected: VerifiedAnswer["rejected"] = [];
  const accepted: { text: string; refs: number[] }[] = [];
  for (const claim of draft.claims) {
    const r = verifyClaim(claim, chunks);
    if (r.ok) accepted.push({ text: r.text, refs: r.refs });
    else rejected.push({ text: r.text, reason: r.reason });
  }
  if (accepted.length === 0) return { status: "no_answer", claims: [], citations: [], rejected };

  // 使われた参考文書だけを出典にし、出現順に 1.. と振り直す
  const renumber = new Map<number, number>();
  for (const c of accepted) for (const r of c.refs) if (!renumber.has(r)) renumber.set(r, renumber.size + 1);
  const citations: Citation[] = [...renumber.entries()].map(([orig, ref]) => {
    const c = chunks[orig - 1];
    return {
      ref, chunkId: c.chunkId, documentId: c.documentId, fileName: c.fileName, title: c.title,
      sectionTitle: c.sectionTitle, pageStart: c.pageStart, pageEnd: c.pageEnd,
    };
  });
  return {
    status: "answered",
    claims: accepted.map((c) => ({ text: c.text, refs: c.refs.map((r) => renumber.get(r)!) })),
    citations,
    rejected,
  };
}

export function formatCitation(c: Citation): string {
  const pages = formatPages(c);
  return `[${c.ref}] ${c.fileName}${pages ? ` ${pages}` : ""}${c.sectionTitle ? ` 「${c.sectionTitle}」` : ""}`;
}

export function renderAnswer(v: VerifiedAnswer): string {
  const body = v.claims.map((c) => `・${c.text} ${c.refs.map((r) => `[${r}]`).join("")}`).join("\n");
  return `${body}\n\n出典:\n${v.citations.map(formatCitation).join("\n")}`;
}
