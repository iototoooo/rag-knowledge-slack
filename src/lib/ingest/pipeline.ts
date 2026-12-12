import { createHash } from "node:crypto";
import type { Embedder } from "@/lib/embedding/embedder";
import { chunkBlocks, DEFAULT_CHUNK_OPTIONS, type ChunkOptions } from "./chunker";
import { detectFileType, extractDocument } from "./extract";
import { extractMetadata, type SourceMetadataHints } from "./metadata";
import type { Chunk, DocumentMetadata, FileType } from "./types";

export interface PreparedDocument {
  fileType: FileType;
  metadata: DocumentMetadata;
  contentHash: string;
  pageCount: number | null;
  chunks: (Chunk & { embedding: number[] })[];
}

export type PrepareResult = { ok: true; doc: PreparedDocument } | { ok: false; reason: string };

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 埋め込み用テキスト: 文書名と節名を前置して文脈を補う (保存する content は本文のみ) */
export function embeddingText(title: string, chunk: Chunk): string {
  return `${title}\n${chunk.sectionTitle}\n${chunk.content}`;
}

export async function prepareDocument(input: {
  fileName: string;
  data: Uint8Array;
  hints?: SourceMetadataHints;
  embedder: Embedder;
  chunkOptions?: ChunkOptions;
}): Promise<PrepareResult> {
  detectFileType(input.fileName);
  const extracted = await extractDocument(input.fileName, input.data);
  if (extracted.blocks.length === 0) {
    // 画像のみの PDF 等 (OCR は対象外)
    return { ok: false, reason: "no extractable text" };
  }
  const meta = extractMetadata(extracted, input.fileName, input.hints);
  if (!meta.ok) return meta;

  const chunks = chunkBlocks(extracted.blocks, meta.metadata.title, input.chunkOptions ?? DEFAULT_CHUNK_OPTIONS);
  const vectors = await input.embedder.embed(
    chunks.map((c) => embeddingText(meta.metadata.title, c)),
    "passage",
  );
  return {
    ok: true,
    doc: {
      fileType: extracted.fileType,
      metadata: meta.metadata,
      contentHash: sha256Hex(input.data),
      pageCount: extracted.pageCount,
      chunks: chunks.map((c, i) => ({ ...c, embedding: vectors[i] })),
    },
  };
}
