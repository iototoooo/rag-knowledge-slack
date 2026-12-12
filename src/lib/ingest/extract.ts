import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { normalizeText, stripMarkdownInline } from "./normalize";
import type { ExtractedDocument, FileType, TextBlock } from "./types";

export class UnsupportedFileError extends Error {}

/** 1ファイルあたりの上限 (月次取り込みの暴走防止) */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function detectFileType(fileName: string): FileType {
  const ext = fileName.toLowerCase().split(".").pop();
  if (ext === "pdf" || ext === "docx" || ext === "md") return ext;
  // .doc / .pptx / 画像 (OCR) は対象外 (pptx は Phase 2)
  throw new UnsupportedFileError(`unsupported file type: ${fileName}`);
}

/**
 * PDF の見出し推定: 「1. 概要」「2.3 結果」「第2章 …」「■ …」のような短い行。
 * 文末 (。) で終わる行や長い行は本文扱い。
 */
const PDF_HEADING_RE = /^(?:\d{1,2}(?:\.\d{1,2})*[.．)]\s*\S|\d{1,2}(?:\.\d{1,2})+\s+\S|第[0-9一二三四五六七八九十]+[章節]|[■◆●]\s*\S)/;

export function looksLikeHeading(line: string): boolean {
  if (line.length === 0 || line.length > 40) return false;
  if (/[。、,]$/.test(line)) return false;
  // 「3.5億円」のような数値始まりの本文を除外: 「数字.」の直後が数字なら見出しではない
  if (/^\d+\.\d/.test(line) && !/^\d+(?:\.\d+)+\.?\s/.test(line)) return false;
  return PDF_HEADING_RE.test(line);
}

export async function extractPdf(data: Uint8Array): Promise<ExtractedDocument> {
  const pdf = await getDocumentProxy(data);
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const blocks: TextBlock[] = [];
  text.forEach((pageText, i) => {
    const page = i + 1;
    for (const line of normalizeText(pageText).split("\n")) {
      if (!line) continue;
      blocks.push(
        looksLikeHeading(line)
          ? { kind: "heading", text: line, page, level: 2 }
          : { kind: "paragraph", text: line, page },
      );
    }
  });
  return { fileType: "pdf", blocks, pageCount: totalPages };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Word: mammoth で HTML 化し、h1〜h6 を見出し、p/li を本文として扱う */
export async function extractDocx(data: Uint8Array): Promise<ExtractedDocument> {
  const { value: html } = await mammoth.convertToHtml({ buffer: Buffer.from(data) });
  const blocks: TextBlock[] = [];
  const re = /<(h[1-6]|p|li)[^>]*>([\s\S]*?)<\/\1>/g;
  for (const m of html.matchAll(re)) {
    const tag = m[1];
    const text = normalizeText(decodeEntities(m[2].replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "")));
    if (!text) continue;
    if (tag.startsWith("h")) {
      blocks.push({ kind: "heading", text, page: null, level: Number(tag[1]) });
    } else {
      blocks.push({ kind: "paragraph", text, page: null });
    }
  }
  return { fileType: "docx", blocks, pageCount: null };
}

/** Markdown (教材の対照用) */
export function extractMarkdown(source: string): ExtractedDocument {
  const blocks: TextBlock[] = [];
  for (const raw of normalizeText(source).split("\n")) {
    if (!raw) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (h) {
      blocks.push({ kind: "heading", text: stripMarkdownInline(h[2]), page: null, level: h[1].length });
    } else {
      const text = stripMarkdownInline(raw);
      if (text) blocks.push({ kind: "paragraph", text, page: null });
    }
  }
  return { fileType: "md", blocks, pageCount: null };
}

export async function extractDocument(fileName: string, data: Uint8Array): Promise<ExtractedDocument> {
  if (data.byteLength > MAX_FILE_BYTES) throw new UnsupportedFileError(`file too large: ${fileName}`);
  const type = detectFileType(fileName);
  switch (type) {
    case "pdf":
      return extractPdf(data);
    case "docx":
      return extractDocx(data);
    case "md":
      return extractMarkdown(new TextDecoder("utf-8").decode(data));
  }
}
