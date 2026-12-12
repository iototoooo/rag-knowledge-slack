import { getMyAccess, matchChunks, type AccessGrant, type MatchedChunk } from "@/lib/db/repository";
import type { Database } from "@/lib/db/types";
import type { Embedder } from "@/lib/embedding/embedder";

export interface SearchOptions {
  topK: number;
  /** これ未満の類似度はノイズとして除外。ローカル埋め込みでは「該当なし」の判定には使えない (本番モデルで再調整) */
  minSimilarity: number;
}

export const DEFAULT_SEARCH_OPTIONS: SearchOptions = { topK: 5, minSimilarity: 0.05 };

/** 多層防御: RLS 通過後の結果を、利用者自身の所属情報で再検証する */
export function filterByAccess(chunks: MatchedChunk[], access: AccessGrant[]): MatchedChunk[] {
  return chunks.filter((c) =>
    access.some((a) => a.department === c.department && a.maxConfidentiality >= c.confidentiality),
  );
}

/**
 * 利用者コンテキスト (authenticated + RLS) で検索する。service_role は使わない。
 * ここで返したチャンクだけが Claude に渡る参考文書になる。
 */
export async function searchAsUser(
  db: Database,
  userToken: string,
  question: string,
  embedder: Embedder,
  opts: SearchOptions = DEFAULT_SEARCH_OPTIONS,
): Promise<{ chunks: MatchedChunk[]; access: AccessGrant[] }> {
  const [vec] = await embedder.embed([question], "query");
  return db.asUser(userToken, async (q) => {
    const chunks = await matchChunks(q, vec, opts.topK, opts.minSimilarity);
    const access = await getMyAccess(q);
    return { chunks: filterByAccess(chunks, access), access };
  });
}
