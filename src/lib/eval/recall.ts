/** テスト質問CSV (番号,質問,正解文書,正解の根拠,種別) の読み込みと Recall@K 計算 */
import { readdirSync } from "node:fs";
import path from "node:path";

/** 文書キー: ファイル名先頭の「<接頭辞>-doc<番号>」 (例: demo-doc1-logistics.pdf → demo-doc1) */
const DOC_KEY = /[a-z0-9]+-doc\d+/gi;

export interface EvalQuestion {
  id: number;
  question: string;
  /** 正解文書キー (例: demo-doc1)。該当なし・RLS検証は空 */
  expectedDocKeys: string[];
  rationale: string;
  category: "answerable" | "no_answer" | "rls";
  label: string;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function parseEvalQuestions(csv: string): EvalQuestion[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header || header[0] !== "番号" || header[1] !== "質問") throw new Error("unexpected CSV header");
  return rows.map((r) => {
    const label = r[4] ?? "";
    const keys = [...new Set((r[2] ?? "").match(DOC_KEY) ?? [])];
    const category: EvalQuestion["category"] = label.includes("RLS") ? "rls" : keys.length === 0 ? "no_answer" : "answerable";
    return { id: Number(r[0]), question: r[1], expectedDocKeys: keys, rationale: r[3] ?? "", category, label };
  });
}

/** ファイル名 → 文書キー ("demo-doc1-logistics.pdf" → "demo-doc1") */
export function docKeyOf(fileName: string): string {
  return /^([a-z0-9]+-doc\d+)/i.exec(fileName)?.[1] ?? fileName;
}

/** 評価データのフォルダから質問 CSV (フォルダ内にちょうど 1 つ) を探す。無い・複数ある場合は null */
export function findQuestionsCsv(dir: string): string | null {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv"));
  } catch {
    return null;
  }
  return files.length === 1 ? path.join(dir, files[0]) : null;
}

/**
 * Recall@K: 上位 K チャンク (= Claude に渡す参考文書と同じ単位) に含まれる正解文書の割合。
 * 複数文書が正解の質問 (横断検索) は 見つかった数 / 正解数。
 */
export function recallAtK(retrievedFileNames: string[], expectedKeys: string[], k: number): number {
  if (expectedKeys.length === 0) throw new Error("recall is undefined without expected documents");
  const found = new Set(retrievedFileNames.slice(0, k).map(docKeyOf));
  return expectedKeys.filter((key) => found.has(key)).length / expectedKeys.length;
}

export function reciprocalRank(retrievedFileNames: string[], expectedKeys: string[]): number {
  const idx = retrievedFileNames.map(docKeyOf).findIndex((key) => expectedKeys.includes(key));
  return idx < 0 ? 0 : 1 / (idx + 1);
}
