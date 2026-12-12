import { parseConfidentiality, parseDepartment } from "@/lib/domain";
import type { DocumentMetadata, ExtractedDocument } from "./types";

/**
 * メタデータの優先順位:
 *   1. 取り込み元が提供する値 (本番: SharePoint の列 = 部署/機密度/作成年/客先)
 *   2. 文書冒頭のヘッダ行 「部署: 戦略 / 客先: 物流会社E / 作成: 2025年 / 機密度: 社外秘」
 * 部署・機密度が確定できない文書は取り込まない (fail closed)。
 */
export interface SourceMetadataHints {
  title?: string;
  department?: string;
  confidentiality?: string;
  createdYear?: number | string;
  clientName?: string;
}

export type MetadataResult =
  | { ok: true; metadata: DocumentMetadata }
  | { ok: false; reason: string };

const HEADER_SCAN_BLOCKS = 8;

/** 「キー: 値 / キー: 値」形式の行を解析 */
export function parseHeaderLine(line: string): Record<string, string> | null {
  if (!/部署\s*[:：]/.test(line)) return null;
  const fields: Record<string, string> = {};
  for (const part of line.split(/\s*[/／|｜]\s*/)) {
    const m = /^\s*([^:：]+?)\s*[:：]\s*(.+?)\s*$/.exec(part);
    if (m) fields[m[1]] = m[2];
  }
  return fields;
}

function parseYear(raw: string | number | undefined): number | null | "invalid" {
  if (raw === undefined || raw === "") return null;
  const m = /(\d{4})/.exec(String(raw).normalize("NFKC"));
  if (!m) return "invalid";
  const y = Number(m[1]);
  return y >= 1990 && y <= 2100 ? y : "invalid";
}

export function extractMetadata(
  doc: ExtractedDocument,
  fileName: string,
  hints: SourceMetadataHints = {},
): MetadataResult {
  const head = doc.blocks.slice(0, HEADER_SCAN_BLOCKS);
  let header: Record<string, string> = {};
  for (const b of head) {
    const parsed = parseHeaderLine(b.text);
    if (parsed) {
      header = parsed;
      break;
    }
  }

  const title =
    hints.title?.trim() ||
    head.find((b) => !parseHeaderLine(b.text))?.text.trim() ||
    fileName.replace(/\.[^.]+$/, "");

  const rawDept = hints.department ?? header["部署"];
  if (!rawDept) return { ok: false, reason: "department missing" };
  const department = parseDepartment(rawDept);
  if (!department) return { ok: false, reason: `unknown department: ${rawDept}` };

  const rawConf = hints.confidentiality ?? header["機密度"];
  if (!rawConf) return { ok: false, reason: "confidentiality missing" };
  const confidentiality = parseConfidentiality(rawConf);
  if (!confidentiality) return { ok: false, reason: `unknown confidentiality: ${rawConf}` };

  const year = parseYear(hints.createdYear ?? header["作成"] ?? header["作成年"]);
  if (year === "invalid") return { ok: false, reason: "invalid created year" };

  const clientName = (hints.clientName ?? header["客先"] ?? "").trim() || null;

  return {
    ok: true,
    metadata: { title: title.slice(0, 300), department, confidentiality, createdYear: year, clientName },
  };
}
