import type { Chunk, TextBlock } from "./types";

export interface ChunkOptions {
  /** 1チャンクの最大文字数 (日本語 1文字 ≒ 1トークン強) */
  maxChars: number;
  /** 長い節を分割するときの重なり文字数 */
  overlapChars: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxChars: 600, overlapChars: 80 };

/** 見出しのない冒頭部分に付ける節名 */
export const PREAMBLE_SECTION = "(冒頭)";

interface Section {
  title: string;
  lines: { text: string; page: number | null }[];
}

/** 見出し単位に節を作る。見出しの前の本文や、見出しが全くない文書の本文も失わない。 */
export function splitSections(blocks: TextBlock[], fallbackTitle: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  const hasHeadings = blocks.some((b) => b.kind === "heading");
  for (const block of blocks) {
    if (block.kind === "heading") {
      // 本文のない見出し (連続見出し) は後段の filter で落ち、次の見出しが節名になる
      current = { title: block.text, lines: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { title: hasHeadings ? PREAMBLE_SECTION : fallbackTitle, lines: [] };
      sections.push(current);
    }
    current.lines.push({ text: block.text, page: block.page });
  }
  return sections.filter((s) => s.lines.length > 0);
}

/** 長いテキストを文・行境界優先で maxChars 以下に分割 (overlap 付き) */
export function splitLongText(text: string, opts: ChunkOptions): string[] {
  if (text.length <= opts.maxChars) return [text];
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + opts.maxChars, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const minCut = Math.floor(opts.maxChars * 0.5);
      let cut = -1;
      for (const sep of ["\n", "。", "！", "？", ". ", "、"]) {
        const idx = window.lastIndexOf(sep);
        if (idx >= minCut) {
          cut = idx + sep.length;
          break;
        }
      }
      if (cut > 0) end = start + cut;
    }
    pieces.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - opts.overlapChars, start + 1);
  }
  return pieces.filter((p) => p.length > 0);
}

export function chunkBlocks(
  blocks: TextBlock[],
  fallbackTitle: string,
  opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS,
): Chunk[] {
  if (opts.overlapChars >= opts.maxChars) throw new Error("overlapChars must be < maxChars");
  const chunks: Chunk[] = [];
  for (const section of splitSections(blocks, fallbackTitle)) {
    // 行ごとのページを保持したまま、長さ上限で行をまとめる
    let buf: { text: string; page: number | null }[] = [];
    let len = 0;
    const flush = () => {
      if (buf.length === 0) return;
      const body = buf.map((l) => l.text).join("\n");
      const pages = buf.map((l) => l.page).filter((p): p is number => p !== null);
      for (const piece of splitLongText(body, opts)) {
        chunks.push({
          chunkIndex: chunks.length,
          sectionTitle: section.title,
          pageStart: pages.length ? Math.min(...pages) : null,
          pageEnd: pages.length ? Math.max(...pages) : null,
          content: piece,
        });
      }
      buf = [];
      len = 0;
    };
    for (const line of section.lines) {
      if (len > 0 && len + line.text.length + 1 > opts.maxChars) flush();
      buf.push(line);
      len += line.text.length + 1;
    }
    flush();
  }
  return chunks;
}
