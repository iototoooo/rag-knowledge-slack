import type { Confidentiality, Department } from "@/lib/domain";

export type FileType = "pdf" | "docx" | "md";

/** 抽出結果の1ブロック。heading はWord/Markdownの見出し、PDFは推定見出し */
export interface TextBlock {
  kind: "heading" | "paragraph";
  text: string;
  /** 1始まり。Word はページ概念がないため null */
  page: number | null;
  /** 見出しレベル (1=最上位) */
  level?: number;
}

export interface ExtractedDocument {
  fileType: FileType;
  blocks: TextBlock[];
  pageCount: number | null;
}

export interface DocumentMetadata {
  title: string;
  department: Department;
  confidentiality: Confidentiality;
  createdYear: number | null;
  clientName: string | null;
}

export interface Chunk {
  chunkIndex: number;
  sectionTitle: string;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
}
