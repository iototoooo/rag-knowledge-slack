/**
 * PDF由来のテキストには康熙部首 (例: "⾏" U+2F8F) などの互換文字が混ざるため NFKC で正規化する。
 * 改行は段落構造の手がかりとして保持し、行内の連続空白のみ詰める。
 */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\t 　 ]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Markdown 装飾を最小限除去 (強調・引用・リスト記号) */
export function stripMarkdownInline(line: string): string {
  return line
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}
