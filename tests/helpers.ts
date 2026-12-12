import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Document, HeadingLevel, Packer, Paragraph } from "docx";
import { createLocalDatabase, type LocalDatabase } from "@/lib/db/local";
import { findQuestionsCsv } from "@/lib/eval/recall";
import { DEMO_QUESTIONS_FILE, writeDemoCorpus } from "../fixtures/demo-corpus";

/** 公開用の自作サンプル (架空の PDF 4 件 + 質問 CSV)。テストファイルごとに一時フォルダへ生成する */
export const DEMO_DIR = writeDemoCorpus(mkdtempSync(path.join(tmpdir(), "rag-demo-")));
export const DEMO_CSV = path.join(DEMO_DIR, DEMO_QUESTIONS_FILE);

/** 教材 (Git 管理外・ローカルのみ)。無い環境では教材を使うテストをスキップ */
export const MATERIAL_DIR = path.resolve("data/samples");
export const MATERIAL_CSV = findQuestionsCsv(MATERIAL_DIR);
export const hasMaterial = MATERIAL_CSV !== null;

export function newSecret(): string {
  return randomBytes(32).toString("hex");
}

export async function newDb(): Promise<{ db: LocalDatabase; secret: string }> {
  const secret = newSecret();
  return { db: await createLocalDatabase({ jwtSecret: secret }), secret };
}

export const uid = () => randomUUID();

/** テスト用 Word 文書を生成 (教材に Word が無いため、架空内容のフィクスチャを都度生成) */
export async function makeDocx(
  items: ({ h: string; level?: 1 | 2 } | { p: string })[],
): Promise<Uint8Array> {
  const levels = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2 } as const;
  const doc = new Document({
    sections: [
      {
        children: items.map((it) =>
          "h" in it ? new Paragraph({ text: it.h, heading: levels[it.level ?? 2] }) : new Paragraph({ text: it.p }),
        ),
      },
    ],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}
