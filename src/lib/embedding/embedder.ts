/**
 * 埋め込みの差し替え口。
 * - ローカル/テスト: HashingEmbedder (外部通信なし・無料・決定的)
 * - 本番候補: multilingual-e5-small 等の 384 次元モデル (DB の vector(384) と一致させる)
 *   ※ 有料 Embedding API はこの工程では呼ばない。
 */
export interface Embedder {
  readonly name: string;
  readonly dimensions: number;
  embed(texts: string[], kind: "query" | "passage"): Promise<number[][]>;
}

export const EMBEDDING_DIMENSIONS = 384;

const HAS_HIRAGANA = /[぀-ゟ]/;

/** FNV-1a 32bit */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * 文字 bigram + 英数字語のハッシュ特徴量 (signed hashing trick, sublinear TF, L2 正規化)。
 * ひらがなを含む bigram (助詞・語尾との境界) は除外して内容語を重視する。
 * 意味的な言い換え (例: 費用 ⇔ コスト) は扱えないため、精度評価は本番モデルで再測定が必要。
 */
export function hashingFeatures(text: string): Map<string, number> {
  const norm = text.normalize("NFKC").toLowerCase();
  const tf = new Map<string, number>();
  const add = (k: string, w = 1) => tf.set(k, (tf.get(k) ?? 0) + w);

  for (const word of norm.match(/[a-z0-9]+(?:[.'][a-z0-9]+)*/g) ?? []) {
    if (word.length >= 2 || /\d/.test(word)) add(`w:${word}`, 1.5);
  }
  // 英数字・空白・記号で区切った非ASCII連続部から bigram
  for (const run of norm.split(/[\sa-z0-9\p{P}\p{S}]+/u)) {
    if (run.length === 1) add(`u:${run}`);
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!HAS_HIRAGANA.test(bg)) add(`b:${bg}`);
    }
  }
  return tf;
}

export class HashingEmbedder implements Embedder {
  readonly name = "local-hashing-bigram-v2";
  constructor(readonly dimensions: number = EMBEDDING_DIMENSIONS) {}

  embedOne(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    for (const [feat, count] of hashingFeatures(text)) {
      const h = hash(feat);
      const sign = h & 0x80000000 ? -1 : 1;
      v[h % this.dimensions] += sign * (1 + Math.log(count));
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return norm === 0 ? v : v.map((x) => x / norm);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }
}

/** pgvector のテキスト表現 */
export function toVectorLiteral(v: number[]): string {
  if (v.some((x) => !Number.isFinite(x))) throw new Error("embedding contains non-finite values");
  return `[${v.map((x) => Number(x.toFixed(6))).join(",")}]`;
}
